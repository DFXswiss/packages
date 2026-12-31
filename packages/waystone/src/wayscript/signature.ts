import { schnorr } from '@noble/curves/secp256k1';
import { concatBytes, isBytes, utf8ToBytes } from '../bytes';
import { WaystoneError } from '../errors';
import { secp521r1PublicKey, secp521r1Sign, secp521r1Verify } from '../secp521r1/schnorr';
import type { Shrincs } from '../shrincs/shrincs';
import { taggedHash } from '../tagged-hash';
import {
  splitWayscriptKey,
  wayscriptKeyType,
  wayscriptPublicKey,
  type WayscriptKeyType,
  type WayscriptParts,
  type WayscriptScheme,
} from './key-types';
import { wayscriptSigHash, type WayscriptSigMsgInput } from './signature-message';

/**
 * Signatures of the seven key types. Each component after the first signs a message that commits to the message and the
 * signature before it: `m(i+1) = hash_TapCombine(m(i) || sig(i))`.
 */

/** The context of every SHRINCS signature in a Wayscript check (8 ASCII bytes). */
export const WAYSCRIPT_SHRINCS_CONTEXT = 'bitcoin0';
const SHRINCS_CONTEXT = utf8ToBytes(WAYSCRIPT_SHRINCS_CONTEXT);

const combine = (message: Uint8Array, signature: Uint8Array) => taggedHash('TapCombine', message, signature);

/**
 * Splits a signature without its hash type byte into its component signatures; undefined when it is too short, or too
 * long without a SHRINCS component. SHRINCS takes what remains.
 */
export function splitWayscriptSignature(keyType: WayscriptKeyType, body: Uint8Array): Uint8Array[] | undefined {
  const rest = body.length - keyType.fixedSignatureBytes;
  if (rest < 0 || (rest > 0 && !keyType.hasShrincs)) return undefined;
  let offset = 0;
  return keyType.components.map(({ signatureBytes }) =>
    body.subarray(offset, (offset += signatureBytes ?? body.length - offset)),
  );
}

function verifyComponent(
  scheme: WayscriptScheme,
  signature: Uint8Array,
  message: Uint8Array,
  key: Uint8Array,
  shrincs: Shrincs,
): boolean {
  if (scheme === 'secp256k1') return signature.length === 64 && schnorr.verify(signature, message, key);
  if (scheme === 'secp521r1') return secp521r1Verify(signature, message, key);
  return shrincs.verify(message, signature, SHRINCS_CONTEXT, key);
}

/**
 * Verifies component signatures over the message `m` under a public key of the right size, each on its own message.
 * SHRINCS accepts stateless and stateful signatures alike. Never throws; false for every malformed input.
 */
export function verifyWayscriptSignature(
  keyType: WayscriptKeyType,
  publicKey: Uint8Array,
  signatures: readonly Uint8Array[],
  m: Uint8Array,
  shrincs: Shrincs,
): boolean {
  if (![publicKey, m, ...signatures].every((bytes) => isBytes(bytes))) return false;
  if (publicKey.length !== keyType.publicKeyBytes || signatures.length !== keyType.components.length) return false;
  const keys = splitWayscriptKey(keyType, publicKey);
  let message = m;
  return keyType.components.every(({ scheme }, index) => {
    const valid = verifyComponent(scheme, signatures[index], message, keys[index], shrincs);
    message = combine(message, signatures[index]);
    return valid;
  });
}

/** The component secret keys of a key type: secp256k1 32 bytes, secp521r1 66 (encoded), SHRINCS 82. */
export type WayscriptSecretKeys = WayscriptParts;

function secretKey(keys: WayscriptSecretKeys, scheme: WayscriptScheme): Uint8Array {
  const key = keys[scheme];
  if (!isBytes(key)) throw new WaystoneError('wayscript-invalid-key');
  return key;
}

/**
 * The public key of a key type from its secret keys. SHRINCS key generation needs the seed, so its public key is given
 * (`Shrincs.keygen`).
 */
export function wayscriptPublicKeyOf(
  type: number,
  keys: Omit<WayscriptSecretKeys, 'shrincs'>,
  shrincsPublicKey?: Uint8Array,
): Uint8Array {
  const parts: WayscriptParts = { shrincs: shrincsPublicKey };
  const components = wayscriptKeyType(type)?.components ?? [];
  for (const { scheme } of components) {
    if (scheme === 'secp256k1') parts.secp256k1 = schnorr.getPublicKey(secretKey(keys, scheme));
    if (scheme === 'secp521r1') parts.secp521r1 = secp521r1PublicKey(secretKey(keys, scheme));
  }
  return wayscriptPublicKey(type, parts);
}

export interface WayscriptSigning extends WayscriptSigMsgInput {
  keys: WayscriptSecretKeys;
  shrincs: Shrincs;
  /** Auxiliary randomness of both elliptic-curve schemes; fresh randomness without it (vectors pass 32 zero bytes). */
  auxRand?: Uint8Array;
}

/**
 * The signature of one input under `publicKey`, hash type byte included. SHRINCS signs statelessly only: a stateful
 * counter must never be used twice, which a key that lives on several devices cannot guarantee. The function neither
 * makes nor keeps keys.
 */
export function signWayscriptInput({ keys, shrincs, auxRand, ...input }: WayscriptSigning): Uint8Array {
  const keyType = isBytes(input.publicKey) ? wayscriptKeyType(input.publicKey[0]) : undefined;
  if (!keyType || input.publicKey.length !== keyType.publicKeyBytes) throw new WaystoneError('wayscript-invalid-key');
  if (auxRand !== undefined && !isBytes(auxRand)) throw new WaystoneError('wayscript-invalid-aux');
  let message = wayscriptSigHash(input);
  const signatures = keyType.components.map(({ scheme }) => {
    const key = secretKey(keys, scheme);
    let signature: Uint8Array;
    if (scheme === 'secp256k1') signature = schnorr.sign(message, key, auxRand);
    else if (scheme === 'secp521r1') signature = secp521r1Sign(message, key, auxRand);
    else signature = shrincs.signStateless(message, SHRINCS_CONTEXT, key);
    message = combine(message, signature);
    return signature;
  });
  return concatBytes(...signatures, Uint8Array.of(input.hashType));
}
