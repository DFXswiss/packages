import { schnorr } from '@noble/curves/secp256k1';
import { concatBytes } from './bytes';

/** The tagged hash of BIP 340: `SHA256(SHA256(tag) || SHA256(tag) || messages)`. */
export function taggedHash(tag: string, ...messages: Uint8Array[]): Uint8Array {
  return schnorr.utils.taggedHash(tag, concatBytes(...messages));
}
