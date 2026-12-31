import { numberToBytesBE } from '@noble/curves/abstract/utils';
import { concatBytes, wipe } from '../bytes';
import { taggedHash } from '../tagged-hash';

/**
 * `xSHA256` of the draft pinned in `WAYSTONE_SPECS.secp521r1`: tagged SHA-256 of `len(message) || message || i` for
 * i = 0, 1, ..., cut to `length`. The nonce function of `secp521r1Sign`. The draft lets a signer choose another one; this
 * package offers no such choice, because a weak one gives the secret key away.
 */
export function xsha256(tag: string, message: Uint8Array, length: number): Uint8Array {
  const prefix = concatBytes(numberToBytesBE(message.length, 4), message);
  const output = new Uint8Array(length);
  for (let index = 0; index * 32 < length; index++) {
    const block = taggedHash(tag, prefix, numberToBytesBE(index, 4));
    output.set(block.subarray(0, length - index * 32), index * 32);
    wipe(block);
  }
  wipe(prefix);
  return output;
}
