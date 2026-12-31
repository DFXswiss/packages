import { secp256k1 } from '@noble/curves/secp256k1';
import { concatBytes } from '../bytes';
import { WaystoneError } from '../errors';
import { isSecp521r1PublicKey, SECP521R1_PUBLIC_KEY_BYTES, SECP521R1_SIGNATURE_BYTES } from '../secp521r1/schnorr';
import { SHRINCS_PUBLIC_KEY_BYTES } from '../shrincs/shrincs';

/**
 * The key types of Wayscript. A public key is a key type byte followed by the keys of its components. Each scheme has a
 * bit in the key type byte; the components stand from the lowest bit to the highest, in keys and in signatures.
 */

export type WayscriptScheme = 'secp256k1' | 'secp521r1' | 'shrincs';

export interface WayscriptComponent {
  scheme: WayscriptScheme;
  bit: number;
  keyBytes: number;
  /** Undefined for SHRINCS, whose signatures vary in size. */
  signatureBytes?: number;
  /** What a check subtracts from the signature budget; undefined for SHRINCS, which costs its signature's size. */
  cost?: number;
}

/** The three schemes in component order. */
export const WAYSCRIPT_COMPONENTS: readonly WayscriptComponent[] = Object.freeze([
  Object.freeze({ scheme: 'secp256k1' as const, bit: 0x01, keyBytes: 32, signatureBytes: 64, cost: 50 }),
  Object.freeze({
    scheme: 'secp521r1' as const,
    bit: 0x02,
    keyBytes: SECP521R1_PUBLIC_KEY_BYTES,
    signatureBytes: SECP521R1_SIGNATURE_BYTES,
    cost: 131,
  }),
  Object.freeze({ scheme: 'shrincs' as const, bit: 0x40, keyBytes: SHRINCS_PUBLIC_KEY_BYTES }),
]);

export interface WayscriptKeyType {
  /** The key type byte. */
  type: number;
  /** The names of the components joined with `+`, e.g. `secp256k1+secp521r1+shrincs`. */
  name: string;
  components: readonly WayscriptComponent[];
  /** The size of a public key, key type byte included. */
  publicKeyBytes: number;
  /** The size of all components' signatures but SHRINCS's. */
  fixedSignatureBytes: number;
  /** The cost of all components but SHRINCS. */
  fixedCost: number;
  hasShrincs: boolean;
}

const sum = (values: readonly (number | undefined)[]) =>
  values.reduce<number>((total, value) => total + (value ?? 0), 0);

function define(type: number): WayscriptKeyType {
  const components = Object.freeze(WAYSCRIPT_COMPONENTS.filter(({ bit }) => type & bit));
  return Object.freeze({
    type,
    name: components.map(({ scheme }) => scheme).join('+'),
    components,
    publicKeyBytes: 1 + sum(components.map(({ keyBytes }) => keyBytes)),
    fixedSignatureBytes: sum(components.map(({ signatureBytes }) => signatureBytes)),
    fixedCost: sum(components.map(({ cost }) => cost)),
    hasShrincs: components.some(({ scheme }) => scheme === 'shrincs'),
  });
}

/** The seven defined key types: every combination of the three schemes. */
export const WAYSCRIPT_KEY_TYPES: readonly WayscriptKeyType[] = Object.freeze(
  [0x01, 0x02, 0x03, 0x40, 0x41, 0x42, 0x43].map(define),
);

/** The defined key type of a key type byte, or undefined for an unknown one (0x00 and every byte with another bit). */
export function wayscriptKeyType(type: number): WayscriptKeyType | undefined {
  return WAYSCRIPT_KEY_TYPES.find((entry) => entry.type === type);
}

/**
 * What a non-empty signature of `signatureBytes` bytes (hash type byte included) costs under a key type byte. An unknown
 * key type costs 0. The cost of a SHRINCS component is what remains of the signature, so it can be zero or negative.
 */
export function wayscriptSignatureCost(type: number, signatureBytes: number): number {
  const keyType = wayscriptKeyType(type);
  if (!keyType) return 0;
  return keyType.fixedCost + (keyType.hasShrincs ? signatureBytes - 1 - keyType.fixedSignatureBytes : 0);
}

/** Component public keys, component secret keys or component signatures by scheme. */
export type WayscriptParts = Partial<Record<WayscriptScheme, Uint8Array>>;

/** Splits the key data of a defined key type (the public key after its first byte) into its component keys. */
export function splitWayscriptKey(keyType: WayscriptKeyType, publicKey: Uint8Array): Uint8Array[] {
  let offset = 1;
  return keyType.components.map(({ keyBytes }) => publicKey.subarray(offset, (offset += keyBytes)));
}

function isComponentKey(scheme: WayscriptScheme, key: Uint8Array): boolean {
  if (scheme === 'shrincs') return true;
  if (scheme === 'secp521r1') return isSecp521r1PublicKey(key);
  try {
    secp256k1.ProjectivePoint.fromHex(concatBytes(Uint8Array.of(0x02), key));
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `publicKey` is one a wallet may put into a script: a defined key type, the exact size and curve points that
 * exist. Consensus is laxer (an unknown key type accepts any signature), so never fund a key that fails this check.
 */
export function isWayscriptPublicKey(publicKey: Uint8Array): boolean {
  if (!(publicKey instanceof Uint8Array)) return false;
  const keyType = wayscriptKeyType(publicKey[0]);
  if (!keyType || publicKey.length !== keyType.publicKeyBytes) return false;
  const keys = splitWayscriptKey(keyType, publicKey);
  return keyType.components.every(({ scheme }, index) => isComponentKey(scheme, keys[index]));
}

/** The public key of a defined key type from its component public keys; `wayscript-invalid-key` for anything else. */
export function wayscriptPublicKey(type: number, keys: WayscriptParts): Uint8Array {
  const keyType = wayscriptKeyType(type);
  if (!keyType) throw new WaystoneError('wayscript-invalid-key');
  const parts = keyType.components.map(({ scheme, keyBytes }) => {
    const key = keys[scheme];
    if (!(key instanceof Uint8Array) || key.length !== keyBytes) throw new WaystoneError('wayscript-invalid-key');
    return key;
  });
  const publicKey = concatBytes(Uint8Array.of(type), ...parts);
  if (!isWayscriptPublicKey(publicKey)) throw new WaystoneError('wayscript-invalid-key');
  return publicKey;
}

/** `<publicKey> OP_CHECKSIG`, the leaf script of a single key. */
export function wayscriptChecksigScript(publicKey: Uint8Array): Uint8Array {
  if (!isWayscriptPublicKey(publicKey)) throw new WaystoneError('wayscript-invalid-key');
  // Every defined key is at most 147 bytes: a direct push up to 75 bytes, else OP_PUSHDATA1.
  const push = publicKey.length <= 75 ? [publicKey.length] : [0x4c, publicKey.length];
  return concatBytes(Uint8Array.from(push), publicKey, Uint8Array.of(0xac));
}
