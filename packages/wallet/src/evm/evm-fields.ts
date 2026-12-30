import { EvmAddress, toChecksumAddress } from '../derivation/evm-keys';
import { bytesToHex, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

/** Exclusive bounds of the integers of a transaction. */
export const UINT64_LIMIT = 1n << 64n;
export const UINT256_LIMIT = 1n << 256n;

/** Decimal digits of the largest 256-bit integer: a longer text is refused before it is parsed. */
const UINT256_DIGITS = 78;
/** `0x` and 64 hex digits. */
const UINT256_HEX_LENGTH = 66;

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

/** Call data: `0x` and lower-case hex digits of whole bytes. */
export function parseCallData(value: unknown): Uint8Array {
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
