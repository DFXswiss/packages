import { EvmAddress, toChecksumAddress } from '../derivation/evm-keys';
import { bytesToHex, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

/** Exclusive bounds of the integers of a transaction. The nonce 2^64-1 itself is invalid (EIP-2681). */
export const NONCE_LIMIT = (1n << 64n) - 1n;
export const UINT256_LIMIT = 1n << 256n;

/**
 * The longest call data that is decoded at all, checked before the text is searched or copied: a selector and 32
 * argument words. No allowed call is nearly that long; the rest is room for later entries of `EVM_CALLS`, each of which
 * still fixes its exact length.
 */
export const MAX_CALL_DATA_BYTES = 4 + 32 * 32;

/** Decimal digits of the largest 256-bit integer: a longer text is refused before it is parsed. */
const UINT256_DIGITS = 78;
/** `0x` and 64 hex digits. */
const UINT256_HEX_LENGTH = 66;

// How a given object is read, the same for an intent, its asset, a prepared transaction and a server answer: every field
// the package knows is read exactly once, from the object itself, into a value of its own. A getter, an inherited or a
// hidden (non-enumerable) property therefore counts like any other, and what is checked is what is signed, whatever the
// object answers later.

/**
 * Runs code that touches a given object. Its getters and proxy traps are foreign code: whatever they throw becomes
 * `evm-unreadable-input`, and neither their error nor its message goes on, for it may show a value of the object.
 */
export function reading<T>(read: () => T): T {
  try {
    return read();
  } catch {
    throw new WalletError('evm-unreadable-input', 'The given object cannot be read');
  }
}

/** An object with fields: neither null nor a list, a text or any other value. */
export function isObject(given: unknown): given is object {
  return typeof given === 'object' && given !== null && !reading(() => Array.isArray(given));
}

/** Reads each of `names` once. */
export function readFields<Name extends string>(given: object, names: readonly Name[]): Record<Name, unknown> {
  const source = given as Record<Name, unknown>;
  return reading(() => Object.fromEntries(names.map((name) => [name, source[name]]))) as Record<Name, unknown>;
}

/**
 * Refuses a field that does not belong to `what`: one of the fields that were `read` but is not `allowed` here, and any
 * other own enumerable one with a text as its name and a value other than undefined. An unknown field that is inherited,
 * hidden or named by a symbol is not looked for; nothing ever reads it. The message never shows a name the package does
 * not know.
 */
export function checkFields(
  given: object,
  read: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  what: string,
): void {
  const known = Object.keys(read);
  const misplaced = known.find((name) => read[name] !== undefined && !allowed.includes(name));
  if (misplaced) throw new WalletError('evm-unexpected-field', `${misplaced} is no field of ${what}`);
  const others = given as Record<string, unknown>;
  if (reading(() => Object.keys(given).some((name) => !known.includes(name) && others[name] !== undefined))) {
    throw new WalletError('evm-unexpected-field', `There is an unknown field in ${what}`);
  }
}

/**
 * A JSON-RPC quantity: `0x`, lower-case hex digits, no leading zero, and `0x0` for zero. Numbers, bigints, decimal
 * texts, upper-case digits and padded texts are refused, so every value has exactly one spelling.
 */
export function parseQuantity(value: unknown, field: string, limit: bigint = UINT256_LIMIT): bigint {
  if (typeof value !== 'string' || value.length > UINT256_HEX_LENGTH || !/^0x(0|[1-9a-f][0-9a-f]*)$/.test(value)) {
    throw new WalletError('evm-invalid-quantity', `${field} is not a canonical 0x hex quantity`);
  }
  const quantity = BigInt(value);
  if (quantity >= limit) throw new WalletError('evm-invalid-quantity', `${field} is out of range`);
  return quantity;
}

/** A field of the caller that has to be a text, such as an id or a hash. The message never shows the value. */
export function readText(value: unknown): string {
  if (typeof value !== 'string') throw new WalletError('evm-invalid-intent', 'A field that has to be a text is none');
  return value;
}

/** An amount the user confirmed: a bigint or a decimal text without sign, leading zeros or separators. */
export function parseAmount(value: unknown, field: string): bigint {
  const isDecimal = typeof value === 'string' && value.length <= UINT256_DIGITS && /^(0|[1-9][0-9]*)$/.test(value);
  if (typeof value !== 'bigint' && !isDecimal) {
    throw new WalletError('evm-invalid-intent', `${field} is neither a bigint nor a decimal integer`);
  }
  const amount = BigInt(value as bigint | string);
  if (amount < 0n || amount >= UINT256_LIMIT) throw new WalletError('evm-invalid-intent', `${field} is out of range`);
  return amount;
}

/** An address in EIP-55 spelling. All lower case is accepted; mixed case must carry the right checksum. */
export function parseEvmAddress(value: unknown, field: string): EvmAddress {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new WalletError('evm-invalid-address', `${field} is not a 0x-prefixed 20-byte address`);
  }
  const address = toChecksumAddress(value);
  if (value !== address && value !== value.toLowerCase()) {
    throw new WalletError('evm-invalid-address', `${field} has a wrong EIP-55 checksum`);
  }
  return address;
}

/** Call data: `0x` and lower-case hex digits of whole bytes, at most `MAX_CALL_DATA_BYTES`. */
export function parseCallData(value: unknown): Uint8Array {
  if (typeof value === 'string' && value.length > 2 + 2 * MAX_CALL_DATA_BYTES) {
    throw new WalletError('evm-invalid-call-data', `data is longer than ${MAX_CALL_DATA_BYTES} bytes`);
  }
  if (typeof value !== 'string' || !/^0x(?:[0-9a-f]{2})*$/.test(value)) {
    throw new WalletError('evm-invalid-call-data', 'data is not 0x-prefixed lower-case hex');
  }
  return hexToBytes(value.slice(2));
}

/** The shortest big-endian bytes of a non-negative integer; zero is the empty string, as RLP integers are written. */
export function integerBytes(value: bigint): Uint8Array {
  if (value === 0n) return new Uint8Array();
  const hex = value.toString(16);
  return hexToBytes(hex.length % 2 === 0 ? hex : `0${hex}`);
}

/** The integer of big-endian bytes of any length, also padded ones; no bytes are zero. */
export function bytesInteger(bytes: Uint8Array): bigint {
  return BigInt(`0x0${bytesToHex(bytes)}`);
}
