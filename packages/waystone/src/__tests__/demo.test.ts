import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/abstract/utils';
import { p521 } from '@noble/curves/p521';
import { schnorr } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { shake256 } from '@noble/hashes/sha3';
import {
  WAYSTONE_DEMO_ASSUMPTIONS,
  WAYSTONE_DEMO_KEY_TYPES,
  WAYSTONE_DEMO_LEAF_VERSION,
  checkWaystoneDemoInput,
  p521DemoPublicKey,
  p521DemoSign,
  p521DemoVerify,
  parseWaystoneDemoLeaf,
  signWaystoneDemo,
  waystoneDemoLeafScript,
  type WaystoneDemoKeyType,
} from '../index';
import * as Index from '../index';
import { packP521DemoSignature, p521DemoNonceScalar, p521DemoRandomSecretKey } from '../demo/p521-schnorr';
import { syntheticRegtestSpend } from '../regtest-spend';
import type { P2mrLeafInput } from '../p2mr';
import { bytesToHex, concatBytes, utf8ToBytes } from '../bytes';
import { WaystoneError } from '../errors';

const N = p521.CURVE.n;
const P = p521.CURVE.Fp.ORDER;
const G = p521.ProjectivePoint.BASE;

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(WaystoneError);
    return (error as WaystoneError).code;
  }
  return undefined;
}

function message(label: string): Uint8Array {
  return sha256(utf8ToBytes(label));
}

describe('secp521r1 Schnorr of the demo (assumed scheme)', () => {
  it('round-trips for keys and nonces of both y parities', () => {
    const parities = new Set<bigint>();
    for (let i = 0; parities.size < 2 || i < 16; i++) {
      const secret = p521DemoRandomSecretKey();
      const publicKey = p521DemoPublicKey(secret);
      const msg = message(`round trip ${i}`);
      const signature = p521DemoSign(msg, secret);
      expect(publicKey).toHaveLength(66);
      expect(signature).toHaveLength(131);
      expect(p521DemoVerify(signature, msg, publicKey)).toBe(true);
      // Keys with an odd y are negated as in BIP-340; the nonce point's parity varies with every signature.
      parities.add(G.multiply(bytesToNumberBE(secret)).toAffine().y & 1n);
    }
    expect(parities.size).toBe(2);
  });

  it('is deterministic for fixed auxiliary randomness and differs for fresh randomness', () => {
    const secret = numberToBytesBE(12345678901234567890n, 66);
    const msg = message('deterministic');
    const a = p521DemoSign(msg, secret, new Uint8Array(32));
    expect(bytesToHex(p521DemoSign(msg, secret, new Uint8Array(32)))).toBe(bytesToHex(a));
    expect(bytesToHex(p521DemoSign(msg, secret))).not.toBe(bytesToHex(a));
  });

  it('refuses a zero nonce (k = 0) as BIP-340 does, and reduces every other nonce hash modulo n', () => {
    for (const zero of [0n, N, 7n * N]) {
      expect(code(() => p521DemoNonceScalar(zero))).toBe('p521-demo-nonce');
    }
    expect(p521DemoNonceScalar(1n)).toBe(1n);
    expect(p521DemoNonceScalar(N + 5n)).toBe(5n);
    expect(p521DemoNonceScalar((1n << 784n) - 1n)).toBe(((1n << 784n) - 1n) % N);
    // Not part of the package root: only the signer uses it.
    expect((Index as Record<string, unknown>).p521DemoNonceScalar).toBeUndefined();
  });

  it('refuses every changed input', () => {
    const secret = p521DemoRandomSecretKey();
    const publicKey = p521DemoPublicKey(secret);
    const msg = message('negative');
    const signature = p521DemoSign(msg, secret);
    expect(p521DemoVerify(signature, message('other'), publicKey)).toBe(false);
    expect(p521DemoVerify(signature, msg, p521DemoPublicKey(p521DemoRandomSecretKey()))).toBe(false);
    for (const index of [0, 10, 65, 66, 100, 130]) {
      const changed = signature.slice();
      changed[index] ^= 0x01;
      expect(p521DemoVerify(changed, msg, publicKey)).toBe(false);
    }
    expect(p521DemoVerify(signature.subarray(1), msg, publicKey)).toBe(false);
    expect(p521DemoVerify(concatBytes(signature, Uint8Array.of(0)), msg, publicKey)).toBe(false);
    expect(p521DemoVerify(signature, msg.subarray(1), publicKey)).toBe(false);
    expect(p521DemoVerify(signature, msg, publicKey.subarray(1))).toBe(false);
    const topBits = signature.slice();
    topBits[0] |= 0x80;
    expect(p521DemoVerify(topBits, msg, publicKey)).toBe(false);
    const packed = bytesToNumberBE(signature);
    const r = packed >> 521n;
    expect(p521DemoVerify(packP521DemoSignature(P, packed & ((1n << 521n) - 1n)), msg, publicKey)).toBe(false);
    expect(p521DemoVerify(packP521DemoSignature(r, N), msg, publicKey)).toBe(false);
    expect(p521DemoVerify(packP521DemoSignature(r, 0n), msg, publicKey)).toBe(false);
    expect(p521DemoVerify(signature, msg, numberToBytesBE(P, 66))).toBe(false);
    // An x coordinate without a point on the curve.
    const onCurve = (candidate: bigint) => {
      try {
        p521.ProjectivePoint.fromHex(concatBytes(Uint8Array.of(0x02), numberToBytesBE(candidate, 66)));
        return true;
      } catch {
        return false;
      }
    };
    let x = 1n;
    while (onCurve(x)) x++;
    expect(p521DemoVerify(signature, msg, numberToBytesBE(x, 66))).toBe(false);
  });

  it('refuses a signature whose R is the point at infinity or has an odd y', () => {
    const d = 987654321n;
    const point = G.multiply(d);
    const dEven = (point.toAffine().y & 1n) === 0n ? d : N - d;
    const publicKey = numberToBytesBE(point.toAffine().x, 66);
    const msg = message('crafted');
    const challenge = (r: bigint) => {
      // The challenge exactly as the scheme computes it.
      const tag = sha256(utf8ToBytes('WaystoneDemo/P521/challenge'));
      return (
        bytesToNumberBE(shake256(concatBytes(tag, tag, numberToBytesBE(r, 66), publicKey, msg), { dkLen: 98 })) % N
      );
    };
    const r = G.multiply(5n).toAffine().x;
    expect(p521DemoVerify(packP521DemoSignature(r, (challenge(r) * dEven) % N), msg, publicKey)).toBe(false);
    let k = 7n;
    while ((G.multiply(k).toAffine().y & 1n) === 0n) k++;
    const rOdd = G.multiply(k).toAffine().x;
    expect(p521DemoVerify(packP521DemoSignature(rOdd, (k + challenge(rOdd) * dEven) % N), msg, publicKey)).toBe(false);
  });

  it('refuses invalid keys, messages and auxiliary randomness when signing', () => {
    const msg = message('sign');
    expect(code(() => p521DemoSign(msg, new Uint8Array(66)))).toBe('p521-demo-invalid-key');
    expect(code(() => p521DemoSign(msg, numberToBytesBE(N, 66)))).toBe('p521-demo-invalid-key');
    expect(code(() => p521DemoSign(msg, new Uint8Array(32).fill(1)))).toBe('p521-demo-invalid-key');
    expect(code(() => p521DemoSign(msg.subarray(1), p521DemoRandomSecretKey()))).toBe('p521-demo-invalid-message');
    expect(code(() => p521DemoSign(msg, p521DemoRandomSecretKey(), new Uint8Array(31)))).toBe('p521-demo-invalid-aux');
  });
});

describe('offline Waystone signing demo', () => {
  it.each(['secp521r1', 'secp256k1+secp521r1'] as WaystoneDemoKeyType[])(
    'signs and checks a synthetic regtest spend with %s and refuses every changed witness',
    (keyType) => {
      const k1 = schnorr.utils.randomPrivateKey();
      const p521Key = p521DemoRandomSecretKey();
      const report = signWaystoneDemo({ keyType, secp256k1SecretKey: k1, secp521r1SecretKey: p521Key });
      const info = WAYSTONE_DEMO_KEY_TYPES[keyType];
      expect(report).toMatchObject({
        label: 'experimental-offline-demo',
        interoperable: false,
        consensus: false,
        broadcast: false,
        network: 'regtest',
        keyType,
        flag: info.flag,
        leafVersion: 0xc2,
        publicKeyBytes: info.publicKeyBytes,
        signatureBytes: info.signatureBytes,
        check: { valid: true },
      });
      expect(report.address).toMatch(/^bcrt1z/);
      expect(report.witness[0]).toHaveLength((info.signatureBytes + 1) * 2);
      expect(report.assumptions).toBe(WAYSTONE_DEMO_ASSUMPTIONS);
      const expected: Record<string, string> = {
        'tampered secp256k1 signature': 'invalid-signature',
        'tampered secp521r1 signature': 'invalid-signature',
        'other hash type': 'invalid-signature',
        'truncated signature': 'invalid-signature',
        'tampered Merkle path': 'witness-program-mismatch',
      };
      expect(report.negatives.length).toBe(keyType === 'secp521r1' ? 4 : 5);
      for (const negative of report.negatives) {
        expect(negative).toEqual({ name: negative.name, valid: false, error: expected[negative.name] });
      }
      // The demo neither keeps nor changes the caller's keys.
      expect(k1.some((byte) => byte !== 0)).toBe(true);
      expect(report.witness.join('')).not.toContain(bytesToHex(p521Key));
    },
  );

  it('refuses unknown key types', () => {
    const keys = { secp256k1SecretKey: new Uint8Array(32).fill(1), secp521r1SecretKey: p521DemoRandomSecretKey() };
    expect(code(() => signWaystoneDemo({ ...keys, keyType: 'shrincs' as WaystoneDemoKeyType }))).toBe(
      'waystone-demo-invalid-key-type',
    );
  });

  it('builds and parses only the demo leaf template', () => {
    const key = p521DemoPublicKey(p521DemoRandomSecretKey());
    const single = waystoneDemoLeafScript('secp521r1', key);
    expect(single[0]).toBe(67);
    expect(parseWaystoneDemoLeaf(single)).toEqual({ flag: 0xa1, keyData: key });
    const hybridKey = concatBytes(new Uint8Array(32).fill(2), key);
    const hybrid = waystoneDemoLeafScript('secp256k1+secp521r1', hybridKey);
    expect([hybrid[0], hybrid[1]]).toEqual([0x4c, 99]);
    expect(parseWaystoneDemoLeaf(hybrid)).toEqual({ flag: 0xa3, keyData: hybridKey });
    expect(code(() => waystoneDemoLeafScript('secp521r1', key.subarray(1)))).toBe('waystone-demo-invalid-key');
    for (const script of [
      Uint8Array.of(0xac),
      Uint8Array.of(0x4c, 0xac),
      Uint8Array.of(0x00, 0xac),
      single.subarray(0, -1),
      Uint8Array.of(...single.subarray(0, -1), 0xad),
    ]) {
      expect(parseWaystoneDemoLeaf(script)).toBeUndefined();
    }
  });

  describe('demo leaf execution', () => {
    const secret = p521DemoRandomSecretKey();
    const key = p521DemoPublicKey(secret);
    const flag = WAYSTONE_DEMO_KEY_TYPES.secp521r1.flag;

    function check(leaf: P2mrLeafInput, makeStack: (sigHash: Uint8Array) => Uint8Array[], outputs = true) {
      const spend = syntheticRegtestSpend([leaf, { script: Uint8Array.of(0x51), leafVersion: 0xc2 }], 0x01, flag);
      const tree = spend.tree.leaves[0];
      const tx = { ...spend.tx, outputs: outputs ? spend.tx.outputs : [] };
      tx.inputs = [{ ...tx.inputs[0], witness: [...makeStack(spend.sigHash), tree.script, tree.controlBlock] }];
      return checkWaystoneDemoInput(tx, 0, spend.prevouts);
    }
    const demoLeaf = { script: waystoneDemoLeafScript('secp521r1', key), leafVersion: WAYSTONE_DEMO_LEAF_VERSION };
    const sign = (sigHash: Uint8Array, hashType = 0x01) =>
      concatBytes(p521DemoSign(sigHash, secret), Uint8Array.of(hashType));

    it('accepts a valid witness', () => {
      expect(check(demoLeaf, (h) => [sign(h)])).toMatchObject({ valid: true, leafVersion: 0xc2 });
    });

    it.each([
      [
        'another leaf version',
        { ...demoLeaf, leafVersion: 0xc0 },
        (h: Uint8Array) => [sign(h)],
        'unsupported-leaf-version',
      ],
      [
        'no demo template',
        { script: Uint8Array.of(0x51), leafVersion: 0xc2 },
        (h: Uint8Array) => [sign(h)],
        'unsupported-script',
      ],
      [
        'an unknown flag',
        { script: concatBytes(Uint8Array.of(67, 0xa5), key, Uint8Array.of(0xac)), leafVersion: 0xc2 },
        (h: Uint8Array) => [sign(h)],
        'unknown-key-flag',
      ],
      [
        'key data of another length',
        { script: concatBytes(Uint8Array.of(33, flag), key.subarray(0, 32), Uint8Array.of(0xac)), leafVersion: 0xc2 },
        (h: Uint8Array) => [sign(h)],
        'unsupported-script',
      ],
      ['two stack elements', demoLeaf, (h: Uint8Array) => [sign(h), sign(h)], 'unsupported-script'],
      ['no signature', demoLeaf, () => [], 'missing-signature'],
      ['an empty signature', demoLeaf, () => [new Uint8Array(0)], 'missing-signature'],
      ['SIGHASH_DEFAULT', demoLeaf, (h: Uint8Array) => [sign(h, 0x00)], 'invalid-hash-type'],
      ['an undefined hash type', demoLeaf, (h: Uint8Array) => [sign(h, 0x04)], 'invalid-hash-type'],
    ])('refuses %s', (_name, leaf, makeStack, error) => {
      expect(check(leaf as P2mrLeafInput, makeStack)).toMatchObject({ valid: false, error });
    });

    it('refuses SIGHASH_SINGLE without an output at the input index', () => {
      expect(check(demoLeaf, (h) => [sign(h, 0x03)], false)).toMatchObject({
        valid: false,
        error: 'invalid-hash-type',
      });
    });
  });
});
