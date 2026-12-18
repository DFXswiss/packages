import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/abstract/utils';
import { p521 } from '@noble/curves/p521';
import { sha256 } from '@noble/hashes/sha2';
import { shake256 } from '@noble/hashes/sha3';
import { randomBytes } from '@noble/hashes/utils';
import { concatBytes, utf8ToBytes } from '../bytes';
import { WaystoneError } from '../errors';

/**
 * EXPERIMENTAL DEMO, NOT A STANDARD. A Schnorr signature over secp521r1 (P-521) shaped like BIP-340, for the offline
 * Waystone signing demo only. The Waystone proposal names "a secp521r1 Schnorr-based signature scheme with 66 byte
 * pubkeys and 131 byte signatures" but specifies it nowhere, so every choice below is an assumption of this demo
 * (`WAYSTONE_DEMO_ASSUMPTIONS`) and may differ from whatever is standardised later. Signatures made here are not
 * expected to interoperate with anything, and nothing here is fit for real funds.
 *
 * - Public key: the 66-byte big-endian x coordinate of a point with even y (x-only, as BIP-340).
 * - Signature: `r` (x of R, 521 bits) and `s` (521 bits) packed into 1042 bits, big-endian in 131 bytes (the top 6 bits
 *   are zero).
 * - Hashes: `SHAKE256(SHA256(tag) || SHA256(tag) || data)` with 98 bytes of output, reduced modulo n (a wide reduction,
 *   so nonce and challenge have no usable bias); tags `WaystoneDemo/P521/aux`, `/nonce`, `/challenge`.
 * - Signing, verification and the even-y rules follow BIP-340 step by step with these sizes and hashes.
 */

const CURVE = p521.CURVE;
const Point = p521.ProjectivePoint;
const N = CURVE.n;
const P_FIELD = CURVE.Fp.ORDER;
const MASK_521 = (1n << 521n) - 1n;

export const P521_DEMO_PUBLIC_KEY_BYTES = 66;
export const P521_DEMO_SIGNATURE_BYTES = 131;
export const P521_DEMO_SECRET_KEY_BYTES = 66;

function taggedShake(tag: string, ...data: Uint8Array[]): bigint {
  const tagHash = sha256(utf8ToBytes(tag));
  return bytesToNumberBE(shake256(concatBytes(tagHash, tagHash, ...data), { dkLen: 98 }));
}

function bytes66(value: bigint): Uint8Array {
  return numberToBytesBE(value, 66);
}

function hasEvenY(point: InstanceType<typeof Point>): boolean {
  return (point.toAffine().y & 1n) === 0n;
}

/** The point with x coordinate `x` and even y, or undefined when there is none. */
function liftX(x: bigint): InstanceType<typeof Point> | undefined {
  if (x >= P_FIELD) return undefined;
  try {
    return Point.fromHex(concatBytes(Uint8Array.of(0x02), bytes66(x)));
  } catch {
    return undefined;
  }
}

function multiply(point: InstanceType<typeof Point>, scalar: bigint): InstanceType<typeof Point> {
  return scalar === 0n ? Point.ZERO : point.multiplyUnsafe(scalar);
}

function secretScalar(secretKey: Uint8Array): bigint {
  if (secretKey.length !== P521_DEMO_SECRET_KEY_BYTES) throw new WaystoneError('p521-demo-invalid-key');
  const d = bytesToNumberBE(secretKey);
  if (d === 0n || d >= N) throw new WaystoneError('p521-demo-invalid-key');
  return d;
}

/** A fresh secret key from the CSPRNG (a scalar in [1, n-1], 66 bytes). */
export function p521DemoRandomSecretKey(): Uint8Array {
  return bytes66(bytesToNumberBE(p521.utils.randomPrivateKey()));
}

/** The 66-byte x-only public key of a secret key. */
export function p521DemoPublicKey(secretKey: Uint8Array): Uint8Array {
  return bytes66(Point.BASE.multiply(secretScalar(secretKey)).toAffine().x);
}

/** Packs `r` and `s` (each below 2^521) into 131 bytes. */
export function packP521DemoSignature(r: bigint, s: bigint): Uint8Array {
  return numberToBytesBE((r << 521n) | s, P521_DEMO_SIGNATURE_BYTES);
}

/**
 * The nonce scalar of a nonce hash: the hash reduced modulo n, refused (`p521-demo-nonce`) when that is zero, as BIP-340
 * fails a zero nonce. Internal to the package (not exported from its root); `p521DemoSign` calls it.
 */
export function p521DemoNonceScalar(nonceHash: bigint): bigint {
  const k = nonceHash % N;
  if (k === 0n) throw new WaystoneError('p521-demo-nonce');
  return k;
}

/** Signs a 32-byte message; `auxRand` defaults to fresh randomness. */
export function p521DemoSign(message: Uint8Array, secretKey: Uint8Array, auxRand?: Uint8Array): Uint8Array {
  if (message.length !== 32) throw new WaystoneError('p521-demo-invalid-message');
  const aux = auxRand ?? randomBytes(32);
  if (aux.length !== 32) throw new WaystoneError('p521-demo-invalid-aux');
  const dPrime = secretScalar(secretKey);
  const publicPoint = Point.BASE.multiply(dPrime);
  const d = hasEvenY(publicPoint) ? dPrime : N - dPrime;
  const px = bytes66(publicPoint.toAffine().x);
  const t = bytes66(d ^ (taggedShake('WaystoneDemo/P521/aux', aux) & MASK_521));
  const kPrime = p521DemoNonceScalar(taggedShake('WaystoneDemo/P521/nonce', t, px, message));
  const noncePoint = Point.BASE.multiply(kPrime);
  const k = hasEvenY(noncePoint) ? kPrime : N - kPrime;
  const r = noncePoint.toAffine().x;
  const e = taggedShake('WaystoneDemo/P521/challenge', bytes66(r), px, message) % N;
  return packP521DemoSignature(r, (k + e * d) % N);
}

/** Verifies a 131-byte demo signature of a 32-byte message under a 66-byte x-only key. Never throws. */
export function p521DemoVerify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  if (signature.length !== P521_DEMO_SIGNATURE_BYTES || message.length !== 32) return false;
  if (publicKey.length !== P521_DEMO_PUBLIC_KEY_BYTES) return false;
  const packed = bytesToNumberBE(signature);
  if (packed >> 1042n !== 0n) return false;
  const r = packed >> 521n;
  const s = packed & MASK_521;
  const publicPoint = liftX(bytesToNumberBE(publicKey));
  if (!publicPoint || r >= P_FIELD || s >= N) return false;
  const e = taggedShake('WaystoneDemo/P521/challenge', bytes66(r), publicKey, message) % N;
  const point = multiply(Point.BASE, s).add(multiply(publicPoint, e).negate());
  if (point.equals(Point.ZERO)) return false;
  return hasEvenY(point) && point.toAffine().x === r;
}
