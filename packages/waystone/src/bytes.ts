import {
  bytesToHex,
  concatBytes as concatNobleBytes,
  hexToBytes,
  isBytes as isNobleBytes,
  utf8ToBytes,
} from '@noble/hashes/utils';

export { bytesToHex, hexToBytes, utf8ToBytes };

/** Reads the type of a typed array from the array itself, of any realm; undefined for every other value. */
const typedArrayName = (
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag) as PropertyDescriptor
).get as (this: unknown) => string | undefined;

/**
 * Whether a value is a byte array, also one of another realm. Never throws. `isBytes` of noble alone goes by the
 * prototype and the name of the constructor: it takes other views with a forged one, and throws without any.
 */
export function isBytes(value: unknown): value is Uint8Array {
  try {
    return typedArrayName.call(value) === 'Uint8Array' && isNobleBytes(value);
  } catch {
    return false;
  }
}

/** Joins byte arrays; throws for anything else, whose wider values would be cut to a byte. */
export function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  if (!arrays.every((bytes) => isBytes(bytes))) throw new TypeError('Uint8Array expected');
  return concatNobleBytes(...arrays);
}

/** Zeroes byte arrays that held a secret. */
export function wipe(...arrays: Uint8Array[]): void {
  for (const bytes of arrays) bytes.fill(0);
}

/** Compares two byte arrays in time independent of the position of the first difference. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
