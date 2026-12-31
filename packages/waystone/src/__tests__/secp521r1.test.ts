import { p521 } from '@noble/curves/p521';
import { shake128 } from '@noble/hashes/sha3';
import { cshake128 } from '@noble/hashes/sha3-addons';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { runInNewContext } from 'vm';
import {
  bytesToHex,
  hexToBytes,
  isSecp521r1PublicKey,
  secp521r1PublicKey,
  secp521r1SecretKey,
  secp521r1SecretKeyFromScalar,
  secp521r1Sign,
  secp521r1Verify,
  WAYSTONE_SPECS,
} from '../index';
import * as api from '../index';
import { concatBytes, utf8ToBytes } from '../bytes';
import { pointFromBytes, pointToBytes } from '../secp521r1/schnorr';
import * as xof from '../secp521r1/xof';
import { notBytes } from './helpers/not-bytes';

type NonceFunction = typeof xof.xsha256;
const { xsha256 } = xof;
/** Runs `use` with another internal nonce function, which no caller of the package can choose. */
function withNonceFunction<T>(nonceFunction: NonceFunction, use: () => T): T {
  const spy = jest.spyOn(xof, 'xsha256').mockImplementation(nonceFunction);
  try {
    return use();
  } finally {
    spy.mockRestore();
  }
}

/** The published vectors of the draft, unchanged; their SHA-256 is pinned in `WAYSTONE_SPECS`. */
const FIXTURES = join(__dirname, 'fixtures/secp521r1');
const rows = (name: string) =>
  readFileSync(join(FIXTURES, name), 'utf8')
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.split(','));
const upper = (bytes: Uint8Array) => bytesToHex(bytes).toUpperCase();
const invalidKey = expect.objectContaining({ code: 'secp521r1-invalid-key' });

/** The functions of the published vectors: xSHA256 and the alternatives the draft lets a signer use. */
const CXOFS: Record<string, NonceFunction> = {
  xSHA256: xsha256,
  cSHAKE128: (tag, message, dkLen) => cshake128(message, { dkLen, personalization: utf8ToBytes(tag) }),
  SHAKE128: (tag, message, dkLen) => {
    const block = new Uint8Array(168);
    block.set(concatBytes(Uint8Array.of(tag.length), utf8ToBytes(tag)));
    return shake128(concatBytes(block, message), { dkLen });
  },
};

describe('secp521r1 Schnorr signatures: the published vectors', () => {
  it.each(['test-vectors.csv', 'point-test-vectors.csv'] as const)('keeps %s as published', (name) => {
    const digest = createHash('sha256')
      .update(readFileSync(join(FIXTURES, name)))
      .digest('hex');
    expect(digest).toBe(WAYSTONE_SPECS.secp521r1.files[name]);
  });

  it('has every vector', () => {
    expect(rows('test-vectors.csv')).toHaveLength(103);
    expect(rows('point-test-vectors.csv')).toHaveLength(13);
  });

  it.each(rows('test-vectors.csv'))('vector %s', (_, secret, publicKey, cxof, aux, message, signature, result) => {
    if (!publicKey) {
      expect(() => secp521r1PublicKey(hexToBytes(secret))).toThrow(invalidKey);
      expect(() => secp521r1Sign(new Uint8Array(32), hexToBytes(secret))).toThrow(invalidKey);
      return;
    }
    if (secret) {
      expect(upper(secp521r1PublicKey(hexToBytes(secret)))).toBe(publicKey);
      const made = withNonceFunction(CXOFS[cxof], () =>
        secp521r1Sign(hexToBytes(message), hexToBytes(secret), hexToBytes(aux)),
      );
      expect(upper(made)).toBe(signature);
    }
    const valid = secp521r1Verify(hexToBytes(signature), hexToBytes(message), hexToBytes(publicKey));
    expect(valid).toBe(result === 'TRUE');
  });

  it.each(rows('point-test-vectors.csv'))('point vector %s', (_, encoded, x, y) => {
    const point = pointFromBytes(hexToBytes(encoded));
    expect(isSecp521r1PublicKey(hexToBytes(encoded))).toBe(x !== '');
    if (!x) return expect(point).toBeUndefined();
    expect(point?.toAffine()).toEqual({ x: BigInt(`0x${x}`), y: BigInt(`0x${y}`) });
    expect(upper(pointToBytes(point as NonNullable<typeof point>))).toBe(encoded);
  });
});

describe('secp521r1 Schnorr signatures: keys and signing', () => {
  const scalar = (value: bigint) => hexToBytes(value.toString(16).padStart(132, '0'));
  const N = p521.CURVE.n;

  it('encodes a scalar as a secret key', () => {
    expect(bytesToHex(secp521r1SecretKeyFromScalar(scalar(1n)))).toBe(`10${'00'.repeat(64)}01`);
    const largest = secp521r1SecretKeyFromScalar(scalar(N - 1n));
    expect(largest[0]).toBe(0x14);
    // n - 1 is -1, so its public key is the generator with the other parity of Y.
    expect(secp521r1PublicKey(largest).subarray(1)).toEqual(
      secp521r1PublicKey(secp521r1SecretKeyFromScalar(scalar(1n))).subarray(1),
    );
    for (const bad of [scalar(0n), scalar(N), scalar(1n).subarray(1), 'key' as unknown as Uint8Array]) {
      expect(() => secp521r1SecretKeyFromScalar(bad)).toThrow(invalidKey);
    }
  });

  it('makes secret keys from random bytes modulo 2^521 and never reduces modulo the order', () => {
    expect(secp521r1SecretKey(scalar((0x7fn << 521n) | 5n))).toEqual(secp521r1SecretKeyFromScalar(scalar(5n)));
    for (const bad of [new Uint8Array(66), new Uint8Array(66).fill(0xff), new Uint8Array(65)]) {
      expect(() => secp521r1SecretKey(bad)).toThrow(invalidKey);
    }
    const [a, b] = [secp521r1SecretKey(), secp521r1SecretKey()];
    expect(a).not.toEqual(b);
    expect(isSecp521r1PublicKey(secp521r1PublicKey(a))).toBe(true);
  });

  it('signs with fresh randomness by default', () => {
    const secretKey = secp521r1SecretKey(scalar(7n));
    const message = utf8ToBytes('message');
    const [a, b] = [secp521r1Sign(message, secretKey), secp521r1Sign(message, secretKey)];
    expect(a).not.toEqual(b);
    for (const signature of [a, b]) {
      expect(secp521r1Verify(signature, message, secp521r1PublicKey(secretKey))).toBe(true);
    }
  });

  it('checks a signature whose scalar is zero like any other', () => {
    const secretKey = secp521r1SecretKey(scalar(7n));
    const message = new Uint8Array(32);
    const signature = secp521r1Sign(message, secretKey);
    signature[0] &= ~0x04;
    signature.fill(0, 66);
    expect(secp521r1Verify(signature, message, secp521r1PublicKey(secretKey))).toBe(false);
  });

  it('offers no way to replace the nonce function', () => {
    const secretKey = secp521r1SecretKey(scalar(7n));
    const [message, aux] = [new Uint8Array(32), new Uint8Array(32)];
    const weak = jest.fn(() => new Uint8Array(66).fill(1));
    const sign = secp521r1Sign as (...args: unknown[]) => Uint8Array;
    expect(sign(message, secretKey, aux, weak)).toEqual(secp521r1Sign(message, secretKey, aux));
    expect(weak).not.toHaveBeenCalled();
    expect(Object.keys(api)).not.toContain('xsha256');
  });

  it.each(['aux', 'nonce'])('signs nothing with a %s of another width than 66 bytes', (part) => {
    const secretKey = secp521r1SecretKey(scalar(7n));
    for (const width of [0, 1, 32, 65, 67, 132]) {
      const short: NonceFunction = (tag, message, length) => xsha256(tag, message, tag.endsWith(part) ? width : length);
      const sign = () => withNonceFunction(short, () => secp521r1Sign(new Uint8Array(32), secretKey));
      expect(sign).toThrow(expect.objectContaining({ code: 'secp521r1-nonce' }));
    }
  });

  it('signs nothing with a nonce that is zero or not below the order', () => {
    const secretKey = secp521r1SecretKey(scalar(7n));
    for (const nonce of [new Uint8Array(66), new Uint8Array(66).fill(0xff)]) {
      const fixed: NonceFunction = (tag, message, length) =>
        tag.endsWith('nonce') ? nonce.slice() : xsha256(tag, message, length);
      const sign = () => withNonceFunction(fixed, () => secp521r1Sign(new Uint8Array(32), secretKey));
      expect(sign).toThrow(expect.objectContaining({ code: 'secp521r1-nonce' }));
    }
  });

  it('uses only its own copies of message, key and auxiliary randomness, and leaves the arrays of the caller', () => {
    const inputs = () => [utf8ToBytes('pay 1'), secp521r1SecretKey(scalar(7n)), new Uint8Array(32).fill(3)] as const;
    const [message, secretKey, aux] = inputs();
    const expected = secp521r1Sign(message, secretKey, aux);
    expect([message, secretKey, aux]).toEqual([...inputs()]);
    // The arrays of the caller change right after the nonce is derived: the signature is still the one of the old bytes.
    const changing: NonceFunction = (tag, input, length) => {
      const output = xsha256(tag, input, length);
      if (tag.endsWith('nonce')) for (const bytes of [message, secretKey, aux]) bytes.fill(9);
      return output;
    };
    expect(withNonceFunction(changing, () => secp521r1Sign(message, secretKey, aux))).toEqual(expected);
    expect(message).toEqual(new Uint8Array(5).fill(9));
  });

  it('wipes the inputs and outputs of the nonce function, also when it signs nothing', () => {
    const seen: Uint8Array[] = [];
    const watching =
      (nonce?: Uint8Array): NonceFunction =>
      (tag, input, length) => {
        const output = nonce && tag.endsWith('nonce') ? nonce : xsha256(tag, input, length);
        seen.push(input, output);
        return output;
      };
    const secretKey = secp521r1SecretKey(scalar(7n));
    withNonceFunction(watching(), () => secp521r1Sign(new Uint8Array(32), secretKey));
    const refused = () =>
      withNonceFunction(watching(new Uint8Array(66).fill(0xff)), () => secp521r1Sign(secretKey, secretKey));
    expect(refused).toThrow(expect.objectContaining({ code: 'secp521r1-nonce' }));
    expect(seen).toHaveLength(8);
    for (const bytes of seen) expect(bytes.every((byte) => byte === 0)).toBe(true);
  });

  it('refuses malformed input', () => {
    const secretKey = secp521r1SecretKey(scalar(7n));
    const publicKey = secp521r1PublicKey(secretKey);
    expect(() => secp521r1PublicKey(secretKey.subarray(1))).toThrow(invalidKey);
    expect(() => secp521r1PublicKey('key' as unknown as Uint8Array)).toThrow(invalidKey);
    expect(() => secp521r1Sign(new Uint8Array(32), secretKey, new Uint8Array(31))).toThrow(
      expect.objectContaining({ code: 'secp521r1-invalid-aux' }),
    );
    const text = 'message' as unknown as Uint8Array;
    expect(() => secp521r1Sign(text, secretKey)).toThrow(
      expect.objectContaining({ code: 'secp521r1-invalid-message' }),
    );
    expect(() => secp521r1Sign(new Uint8Array(32), text)).toThrow(invalidKey);
    expect(() => secp521r1Sign(new Uint8Array(32), secretKey, text)).toThrow(
      expect.objectContaining({ code: 'secp521r1-invalid-aux' }),
    );
    expect(secp521r1Verify(new Uint8Array(130), new Uint8Array(32), publicKey)).toBe(false);
    const message = new Uint8Array(32);
    const signature = secp521r1Sign(message, secretKey);
    expect(secp521r1Verify(signature, message, publicKey)).toBe(true);
    // No bytes at all: false, nothing thrown. An array of the right length is none either.
    for (const other of [undefined, null, 'text', 131, Array.from(signature)] as unknown as Uint8Array[]) {
      expect(secp521r1Verify(other, message, publicKey)).toBe(false);
      expect(secp521r1Verify(signature, other, publicKey)).toBe(false);
      expect(secp521r1Verify(signature, message, other)).toBe(false);
    }
    expect(isSecp521r1PublicKey('key' as unknown as Uint8Array)).toBe(false);
    expect(isSecp521r1PublicKey(publicKey.subarray(1))).toBe(false);
  });

  it('refuses what only looks like a byte array, in every argument', () => {
    const message = new Uint8Array(32);
    const secretKey = secp521r1SecretKey(scalar(7n));
    const publicKey = secp521r1PublicKey(secretKey);
    const signature = secp521r1Sign(message, secretKey);
    const refusal = (call: () => unknown) => {
      try {
        return call();
      } catch (error) {
        return (error as { code?: string }).code;
      }
    };
    for (const length of [32, 66, 131]) {
      for (const [name, other] of notBytes(length)) {
        expect([name, refusal(() => secp521r1Sign(other, secretKey))]).toEqual([name, 'secp521r1-invalid-message']);
        expect([name, refusal(() => secp521r1Sign(message, other))]).toEqual([name, 'secp521r1-invalid-key']);
        expect([name, refusal(() => secp521r1Sign(message, secretKey, other))]).toEqual([
          name,
          'secp521r1-invalid-aux',
        ]);
        expect([name, refusal(() => secp521r1PublicKey(other))]).toEqual([name, 'secp521r1-invalid-key']);
        expect([name, refusal(() => secp521r1SecretKey(other))]).toEqual([name, 'secp521r1-invalid-key']);
        expect([name, secp521r1Verify(other, message, publicKey)]).toEqual([name, false]);
        expect([name, secp521r1Verify(signature, other, publicKey)]).toEqual([name, false]);
        expect([name, secp521r1Verify(signature, message, other)]).toEqual([name, false]);
        expect([name, isSecp521r1PublicKey(other)]).toEqual([name, false]);
      }
    }
  });

  it('takes the byte arrays of another realm, such as those of a frame', () => {
    const Foreign = runInNewContext('Uint8Array') as Uint8ArrayConstructor;
    const foreign = (bytes: Uint8Array) => Foreign.from(bytes);
    const message = new Uint8Array(32).fill(5);
    const aux = new Uint8Array(32).fill(6);
    const secretKey = secp521r1SecretKey(scalar(7n));
    const publicKey = secp521r1PublicKey(secretKey);
    const signature = secp521r1Sign(message, secretKey, aux);
    expect(foreign(message)).not.toBeInstanceOf(Uint8Array);
    expect(secp521r1PublicKey(foreign(secretKey))).toEqual(publicKey);
    expect(isSecp521r1PublicKey(foreign(publicKey))).toBe(true);
    expect(secp521r1Sign(foreign(message), foreign(secretKey), foreign(aux))).toEqual(signature);
    expect(secp521r1Verify(foreign(signature), foreign(message), foreign(publicKey))).toBe(true);
    expect(secp521r1Verify(foreign(signature), foreign(aux), foreign(publicKey))).toBe(false);
  });
});
