import { p521 } from '@noble/curves/p521';
import { shake128 } from '@noble/hashes/sha3';
import { cshake128 } from '@noble/hashes/sha3-addons';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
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
import { concatBytes, utf8ToBytes } from '../bytes';
import { pointFromBytes, pointToBytes, xsha256, type Cxof } from '../secp521r1/schnorr';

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

/** The alternative functions the draft lets a signer use. */
const CXOFS: Record<string, Cxof> = {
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
      const made = secp521r1Sign(hexToBytes(message), hexToBytes(secret), hexToBytes(aux), CXOFS[cxof]);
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

  it('refuses malformed input', () => {
    const secretKey = secp521r1SecretKey(scalar(7n));
    const publicKey = secp521r1PublicKey(secretKey);
    expect(() => secp521r1PublicKey(secretKey.subarray(1))).toThrow(invalidKey);
    expect(() => secp521r1PublicKey('key' as unknown as Uint8Array)).toThrow(invalidKey);
    expect(() => secp521r1Sign(new Uint8Array(32), secretKey, new Uint8Array(31))).toThrow(
      expect.objectContaining({ code: 'secp521r1-invalid-aux' }),
    );
    for (const nonce of [new Uint8Array(66), new Uint8Array(66).fill(0xff)]) {
      const cxof: Cxof = (tag, message, length) =>
        tag.endsWith('nonce') ? nonce.slice() : xsha256(tag, message, length);
      expect(() => secp521r1Sign(new Uint8Array(32), secretKey, new Uint8Array(32), cxof)).toThrow(
        expect.objectContaining({ code: 'secp521r1-nonce' }),
      );
    }
    expect(secp521r1Verify(new Uint8Array(130), new Uint8Array(32), publicKey)).toBe(false);
    expect(isSecp521r1PublicKey('key' as unknown as Uint8Array)).toBe(false);
    expect(isSecp521r1PublicKey(publicKey.subarray(1))).toBe(false);
  });
});
