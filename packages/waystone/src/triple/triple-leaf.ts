import { equalBytes } from '../bytes';
import { WaystoneError } from '../errors';
import {
  p2mrAddress,
  p2mrScriptPubKey,
  p2mrTree,
  WAYSCRIPT_LEAF_VERSION,
  type P2mrLeaf,
  type P2mrPrevout,
} from '../p2mr';
import { checkP2mrInput, type P2mrSpendCheck } from '../p2mr-spend';
import type { Shrincs } from '../shrincs/shrincs';
import type { RawTx } from '../transaction';
import { isWayscriptPublicKey, wayscriptChecksigScript } from '../wayscript/key-types';
import { signWayscriptInput, wayscriptPublicKeyOf } from '../wayscript/signature';

/**
 * The one output a wallet of the DFX test network v3 uses: key type 0x43 (secp256k1, secp521r1 and SHRINCS, all three
 * required) in a P2MR tree of a single Wayscript leaf. The rules are those of the BIP drafts (`WAYSTONE_SPECS`), which
 * are not active on Bitcoin; the coins of the test network have no value.
 *
 * - Public key, 147 bytes: `43 || secp256k1 (32) || secp521r1 (66) || SHRINCS (48)`.
 * - Leaf script, 150 bytes: `4c 93 || public key || ac`. Control block: `c2`, no Merkle path.
 * - Witness: `[signature, script, c2]`, no annex. Signature, 5973 bytes: `BIP 340 (64) || secp521r1 (131) || SHRINCS
 *   stateless (5777) || 01`.
 *
 * Consensus also accepts stateful SHRINCS signatures, other hash types and an annex; the wallet's own check does not.
 */

export const WAYSTONE_TRIPLE_KEY_TYPE = 'secp256k1+secp521r1+shrincs' as const;
export type WaystoneTripleKeyType = typeof WAYSTONE_TRIPLE_KEY_TYPE;
/** The key type byte of the Wayscript public key. */
export const WAYSTONE_TRIPLE_KEY_TYPE_BYTE = 0x43;
/** The control block of the single leaf. */
export const WAYSTONE_TRIPLE_CONTROL_BLOCK_HEX = 'c2';
/** SIGHASH_ALL. */
export const WAYSTONE_TRIPLE_HASH_TYPE = 0x01;
export const WAYSTONE_TRIPLE_PUBLIC_KEY_BYTES = 147;
export const WAYSTONE_TRIPLE_SCRIPT_BYTES = 150;
/** The witness signature with its hash type: 64 + 131 + 5777 + 1. */
export const WAYSTONE_TRIPLE_SIGNATURE_BYTES = 5973;
/** The most inputs a transaction of the wallet spends. */
export const WAYSTONE_TRIPLE_MAX_INPUTS = 8;

const CONTROL_BLOCK = Uint8Array.of(WAYSCRIPT_LEAF_VERSION);
/** The SHRINCS key is `pk_seed || sl_root || sf_root`, 16 bytes each, at the end of the public key. */
const SL_ROOT_START = WAYSTONE_TRIPLE_PUBLIC_KEY_BYTES - 32;

/** The three secret keys; the caller owns and wipes them. */
export interface WaystoneTripleSecretKeys {
  /** 32 bytes. */
  secp256k1SecretKey: Uint8Array;
  /** 66 bytes in the encoding of the secp521r1 draft (`secp521r1SecretKeyFromScalar`). */
  secp521r1SecretKey: Uint8Array;
  /** 82 bytes (`Shrincs.keygen`). */
  shrincsSecretKey: Uint8Array;
}

/**
 * Whether `publicKey` is a valid public key of key type 0x43 whose SHRINCS key can sign statelessly: a stateless root of
 * 16 zero bytes marks that component as disabled, and the wallet signs with no other.
 */
export function isWaystoneTriplePublicKey(publicKey: Uint8Array): boolean {
  return (
    isWayscriptPublicKey(publicKey) &&
    publicKey[0] === WAYSTONE_TRIPLE_KEY_TYPE_BYTE &&
    publicKey.subarray(SL_ROOT_START, SL_ROOT_START + 16).some((byte) => byte !== 0)
  );
}

/** The 147-byte public key of the secret keys; the SHRINCS public key comes from `Shrincs.keygen` with its secret. */
export function waystoneTriplePublicKey(
  keys: Pick<WaystoneTripleSecretKeys, 'secp256k1SecretKey' | 'secp521r1SecretKey'>,
  shrincsPublicKey: Uint8Array,
): Uint8Array {
  return wayscriptPublicKeyOf(
    WAYSTONE_TRIPLE_KEY_TYPE_BYTE,
    { secp256k1: keys.secp256k1SecretKey, secp521r1: keys.secp521r1SecretKey },
    shrincsPublicKey,
  );
}

/** The 150-byte leaf script of a public key; `waystone-triple-invalid-key` for a key of another type or size. */
export function waystoneTripleLeafScript(publicKey: Uint8Array): Uint8Array {
  if (!isWaystoneTriplePublicKey(publicKey)) throw new WaystoneError('waystone-triple-invalid-key');
  return wayscriptChecksigScript(publicKey);
}

/** The public key of a leaf script of this key type, or undefined for any other script. */
export function parseWaystoneTripleLeaf(script: Uint8Array): Uint8Array | undefined {
  if (!(script instanceof Uint8Array) || script.length !== WAYSTONE_TRIPLE_SCRIPT_BYTES) return undefined;
  const publicKey = script.slice(2, 2 + WAYSTONE_TRIPLE_PUBLIC_KEY_BYTES);
  if (!isWaystoneTriplePublicKey(publicKey)) return undefined;
  return equalBytes(wayscriptChecksigScript(publicKey), script) ? publicKey : undefined;
}

export interface WaystoneTripleOutput {
  /** The single leaf with its control block `c2`. */
  leaf: P2mrLeaf;
  merkleRoot: Uint8Array;
  scriptPubKey: Uint8Array;
  /** The regtest address (`bcrt1z...`). */
  address: string;
}

/** The P2MR output of a single leaf of this key type. */
export function waystoneTripleOutput(publicKey: Uint8Array): WaystoneTripleOutput {
  const { leaves, merkleRoot } = p2mrTree({
    script: waystoneTripleLeafScript(publicKey),
    leafVersion: WAYSCRIPT_LEAF_VERSION,
  });
  return {
    leaf: leaves[0],
    merkleRoot,
    scriptPubKey: p2mrScriptPubKey(merkleRoot),
    address: p2mrAddress(merkleRoot, 'regtest'),
  };
}

export interface WaystoneTripleInputSigning {
  tx: RawTx;
  inputIndex: number;
  prevouts: readonly P2mrPrevout[];
  /** The leaf of the spent output (`waystoneTripleOutput`). */
  leaf: P2mrLeaf;
  keys: WaystoneTripleSecretKeys;
  shrincs: Shrincs;
  /** Auxiliary randomness of both elliptic-curve signatures; fresh randomness without it. */
  auxRand?: Uint8Array;
}

/**
 * The 5973-byte signature of one input with SIGHASH_ALL. SHRINCS signs statelessly and deterministically. The function
 * neither makes nor keeps keys. No input of the transaction may get an annex later: the signature commits to none.
 */
export function signWaystoneTripleInput(signing: WaystoneTripleInputSigning): Uint8Array {
  const { tx, inputIndex, prevouts, leaf, keys, shrincs, auxRand } = signing;
  const publicKey = parseWaystoneTripleLeaf(leaf.script);
  if (!publicKey) throw new WaystoneError('waystone-triple-invalid-script');
  return signWayscriptInput({
    tx,
    inputIndex,
    prevouts,
    hashType: WAYSTONE_TRIPLE_HASH_TYPE,
    leafHash: leaf.leafHash,
    controlBlock: leaf.controlBlock,
    publicKey,
    annexes: tx.inputs.map(() => undefined),
    keys: { secp256k1: keys.secp256k1SecretKey, secp521r1: keys.secp521r1SecretKey, shrincs: keys.shrincsSecretKey },
    shrincs,
    auxRand,
  });
}

/** The check of a wallet's own spend: a P2MR spend error, or a form the wallet never makes though consensus allows it. */
export type WaystoneTripleCheck = P2mrSpendCheck | { valid: false; error: 'invalid-witness-structure' };

/**
 * Checks a spend of this key type more strictly than consensus: every consensus rule (`checkP2mrInput`), and exactly
 * `[signature, script, c2]` with a leaf of key type 0x43, a signature of 5973 bytes (so SHRINCS is stateless) and
 * SIGHASH_ALL (`invalid-witness-structure` otherwise). It never throws for a malformed witness.
 */
export function checkWaystoneTripleInput(
  tx: RawTx,
  inputIndex: number,
  prevouts: readonly P2mrPrevout[],
  shrincs: Shrincs,
): WaystoneTripleCheck {
  const check = checkP2mrInput(tx, inputIndex, prevouts, shrincs);
  if (!check.valid) return check;
  const { witness } = tx.inputs[inputIndex];
  const [signature, script, controlBlock] = witness;
  const exact =
    witness.length === 3 &&
    equalBytes(controlBlock, CONTROL_BLOCK) &&
    signature.length === WAYSTONE_TRIPLE_SIGNATURE_BYTES &&
    signature[signature.length - 1] === WAYSTONE_TRIPLE_HASH_TYPE &&
    parseWaystoneTripleLeaf(script) !== undefined;
  return exact ? check : { valid: false, error: 'invalid-witness-structure' };
}
