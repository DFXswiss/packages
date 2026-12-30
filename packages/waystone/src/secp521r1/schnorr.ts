import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/abstract/utils';
import { p521 } from '@noble/curves/p521';
import { sha256 } from '@noble/hashes/sha2';
import { randomBytes } from '@noble/hashes/utils';
import { concatBytes, utf8ToBytes, wipe } from '../bytes';
import { WaystoneError } from '../errors';
import { taggedHash } from '../tagged-hash';

/**
 * Schnorr signatures for secp521r1 as the draft pinned in `WAYSTONE_SPECS.secp521r1` defines them. Not BIP 340 on
 * another curve: public keys and R keep the parity of Y, nothing is negated, and the first byte of every encoding is a
 * header (bit 0: bit 520 of X, bit 1: parity of Y, bit 2: bit 520 of the scalar, bit 3: a point, bit 4: a scalar).
 *
 * Checked against every published vector of the draft (`__tests__/secp521r1.test.ts`).
 */

export const SECP521R1_SECRET_KEY_BYTES = 66;
export const SECP521R1_PUBLIC_KEY_BYTES = 66;
export const SECP521R1_SIGNATURE_BYTES = 131;

const Point = p521.ProjectivePoint;
type CurvePoint = InstanceType<typeof Point>;
const { Fp, a: A, b: B, n: N } = p521.CURVE;

const HEADER_X = 0x01;
const HEADER_Y = 0x02;
const HEADER_SCALAR_TOP = 0x04;
const HEADER_POINT = 0x08;
const HEADER_SCALAR = 0x10;
const BIT_520 = 1n << 520n;
const MASK_520 = BIT_520 - 1n;
const MASK_521 = (1n << 521n) - 1n;

/** A customizable extendable-output function: `length` bytes for a tag and an input. */
export type Cxof = (tag: string, message: Uint8Array, length: number) => Uint8Array;

/** `xSHA256` of the draft: tagged SHA-256 of `len(message) || message || i` for i = 0, 1, ..., cut to `length`. */
export const xsha256: Cxof = (tag, message, length) => {
  const u32be = (value: number) => numberToBytesBE(value, 4);
  const prefix = concatBytes(u32be(message.length), message);
  const blocks = Array.from({ length: Math.ceil(length / 32) }, (_, i) => taggedHash(tag, prefix, u32be(i)));
  return concatBytes(...blocks).slice(0, length);
};

/** The 66-byte encoding of a point other than infinity. */
export function pointToBytes(point: CurvePoint): Uint8Array {
  const { x, y } = point.toAffine();
  const header = HEADER_POINT | (y & 1n ? HEADER_Y : 0) | (x & BIT_520 ? HEADER_X : 0);
  return concatBytes(Uint8Array.of(header), numberToBytesBE(x & MASK_520, 65));
}

/** The point of a 66-byte encoding, or undefined when it encodes none. X = 0 is a point of this curve. */
export function pointFromBytes(bytes: Uint8Array): CurvePoint | undefined {
  if (bytes.length !== SECP521R1_PUBLIC_KEY_BYTES || (bytes[0] & ~(HEADER_X | HEADER_Y)) !== HEADER_POINT) {
    return undefined;
  }
  const x = (bytes[0] & HEADER_X ? BIT_520 : 0n) | bytesToNumberBE(bytes.subarray(1));
  if (x >= Fp.ORDER) return undefined;
  let y: bigint;
  try {
    y = Fp.sqrt(Fp.add(Fp.mul(Fp.add(Fp.sqr(x), A), x), B));
  } catch {
    return undefined;
  }
  const odd = (bytes[0] & HEADER_Y) !== 0;
  return Point.fromAffine({ x, y: ((y & 1n) === 1n) === odd ? y : Fp.neg(y) });
}

/** The 66-byte encoding of a scalar below 2^521. */
function scalarToBytes(value: bigint): Uint8Array {
  const header = HEADER_SCALAR | (value & BIT_520 ? HEADER_SCALAR_TOP : 0);
  return concatBytes(Uint8Array.of(header), numberToBytesBE(value & MASK_520, 65));
}

function scalarFromBytes(header: number, bytes: Uint8Array): bigint | undefined {
  if ((header & ~HEADER_SCALAR_TOP) !== HEADER_SCALAR) return undefined;
  const value = (header & HEADER_SCALAR_TOP ? BIT_520 : 0n) | bytesToNumberBE(bytes);
  return value < N ? value : undefined;
}

function secretScalar(secretKey: Uint8Array): bigint {
  const d =
    secretKey instanceof Uint8Array && secretKey.length === SECP521R1_SECRET_KEY_BYTES
      ? scalarFromBytes(secretKey[0], secretKey.subarray(1))
      : undefined;
  if (!d) throw new WaystoneError('secp521r1-invalid-key');
  return d;
}

function challenge(noncePoint: Uint8Array, publicKey: Uint8Array, message: Uint8Array): bigint {
  return bytesToNumberBE(taggedHash('secp521r1-schnorr/challenge', noncePoint, publicKey, message));
}

/** 66 bytes read as an integer modulo 2^521, refused when it is 0 or not below the order (never reduced modulo n). */
function scalarOfUniformBytes(bytes: Uint8Array, code: string): bigint {
  const value = bytesToNumberBE(bytes) & MASK_521;
  if (value === 0n || value >= N) throw new WaystoneError(code);
  return value;
}

/**
 * The encoded secret key (66 bytes) of 66 uniformly random bytes; `secp521r1-invalid-key` for the negligible share of
 * inputs that give none. Without an argument the bytes come from the CSPRNG.
 */
export function secp521r1SecretKey(random?: Uint8Array): Uint8Array {
  const bytes = random ?? randomBytes(SECP521R1_SECRET_KEY_BYTES);
  if (bytes.length !== SECP521R1_SECRET_KEY_BYTES) throw new WaystoneError('secp521r1-invalid-key');
  return scalarToBytes(scalarOfUniformBytes(bytes, 'secp521r1-invalid-key'));
}

/** The encoded secret key of a scalar in [1, n-1] given as 66 big-endian bytes. */
export function secp521r1SecretKeyFromScalar(scalar: Uint8Array): Uint8Array {
  if (!(scalar instanceof Uint8Array) || scalar.length !== SECP521R1_SECRET_KEY_BYTES) {
    throw new WaystoneError('secp521r1-invalid-key');
  }
  const value = bytesToNumberBE(scalar);
  if (value === 0n || value >= N) throw new WaystoneError('secp521r1-invalid-key');
  return scalarToBytes(value);
}

/** The 66-byte public key of an encoded secret key. */
export function secp521r1PublicKey(secretKey: Uint8Array): Uint8Array {
  return pointToBytes(Point.BASE.multiply(secretScalar(secretKey)));
}

/** Whether `publicKey` encodes a point of the curve. */
export function isSecp521r1PublicKey(publicKey: Uint8Array): boolean {
  return publicKey instanceof Uint8Array && pointFromBytes(publicKey) !== undefined;
}

/**
 * The 131-byte signature of a message. `auxRand` (32 bytes) defaults to fresh randomness. `cxof` derives the nonce;
 * the draft leaves it to the signer, and verification does not depend on it.
 */
export function secp521r1Sign(
  message: Uint8Array,
  secretKey: Uint8Array,
  auxRand: Uint8Array = randomBytes(32),
  cxof: Cxof = xsha256,
): Uint8Array {
  const d = secretScalar(secretKey);
  if (auxRand.length !== 32) throw new WaystoneError('secp521r1-invalid-aux');
  const publicKey = pointToBytes(Point.BASE.multiply(d));
  const masked = numberToBytesBE(d, 66);
  cxof('secp521r1-schnorr/aux', concatBytes(auxRand, publicKey), 66).forEach((byte, i) => (masked[i] ^= byte));
  const nonce = cxof('secp521r1-schnorr/nonce', concatBytes(masked, publicKey, message), 66);
  try {
    const k = scalarOfUniformBytes(nonce, 'secp521r1-nonce');
    const noncePoint = pointToBytes(Point.BASE.multiply(k));
    const s = scalarToBytes((k + challenge(noncePoint, publicKey, message) * d) % N);
    const signature = concatBytes(Uint8Array.of(noncePoint[0] | s[0]), noncePoint.subarray(1), s.subarray(1));
    /* istanbul ignore next -- unreachable without a computation fault, which the draft wants caught before it leaks d */
    if (!secp521r1Verify(signature, message, publicKey)) throw new WaystoneError('secp521r1-sign-failed');
    return signature;
  } finally {
    wipe(masked, nonce);
  }
}

/** Verifies a signature: `s * G = R + e * P`. Never throws; false for every malformed input. */
export function secp521r1Verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  if (signature.length !== SECP521R1_SIGNATURE_BYTES) return false;
  const pointBits = HEADER_POINT | HEADER_X | HEADER_Y;
  const p = pointFromBytes(publicKey);
  const encodedR = concatBytes(Uint8Array.of(signature[0] & pointBits), signature.subarray(1, 66));
  const r = pointFromBytes(encodedR);
  const s = scalarFromBytes(signature[0] & ~pointBits, signature.subarray(66));
  if (!p || !r || s === undefined) return false;
  const multiply = (point: CurvePoint, scalar: bigint) => (scalar === 0n ? Point.ZERO : point.multiplyUnsafe(scalar));
  return multiply(Point.BASE, s).equals(r.add(multiply(p, challenge(encodedR, publicKey, message))));
}
