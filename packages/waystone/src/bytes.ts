import { bytesToHex, concatBytes, hexToBytes, isBytes, utf8ToBytes } from '@noble/hashes/utils';

export { bytesToHex, concatBytes, hexToBytes, isBytes, utf8ToBytes };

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
