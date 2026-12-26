import { schnorr } from '@noble/curves/secp256k1';
import { concatBytes, equalBytes, utf8ToBytes } from '../bytes';
import { p521DemoPublicKey, p521DemoSign, p521DemoVerify } from '../demo/p521-schnorr';
import { WaystoneError } from '../errors';
import { p2mrAddress, p2mrLeafHash, p2mrScriptPubKey, p2mrTree, type P2mrLeaf } from '../p2mr';
import {
  checkP2mrWitness,
  p2mrSigHash,
  type P2mrLeafExecutor,
  type P2mrPrevout,
  type P2mrSpendCheck,
} from '../p2mr-spend';
import {
  SHRINCS_PUBLIC_KEY_BYTES,
  SHRINCS_SECRET_KEY_BYTES,
  SHRINCS_STATELESS_SIGNATURE_BYTES,
  type Shrincs,
} from '../shrincs/shrincs';
import type { RawTx } from '../transaction';

/**
 * DFX test network v2 (Waystone v2): the one key type of the network, secp256k1 + secp521r1 + SHRINCS. EXPERIMENTAL
 * ENCODING OF THE DFX TEST NETWORK, NOT BITCOIN CONSENSUS. The node patch (`harness/regtest-node`) enforces exactly the
 * same rules; `__tests__/fixtures/waystone-v2-triple-kat.json` is the shared known-answer file for wallet-api and the
 * app.
 *
 * - P2MR output (BIP 360, `bcrt1z`) of a single leaf, leaf version 0xc2, control block `c3` (no Merkle path).
 * - Leaf script, 150 bytes: `4c 93 a7 || x-only secp256k1 (32) || x-only secp521r1 (66) || SHRINCS (48) || ac`, i.e.
 *   one OP_PUSHDATA1 of 147 bytes (the key-type flag 0xa7 and the three keys), then OP_CHECKSIG.
 * - Witness, exactly three elements: `[signature, script, c3]`, no annex.
 * - Signature, 5973 bytes: `BIP-340 (64) || secp521r1 Schnorr (131) || SHRINCS stateless (5777) || 01`. The first two
 *   sign the BIP-341/342 signature hash with SIGHASH_ALL and `key_version` 0xa7. SHRINCS (BIP 363 0.2.0, stateless
 *   only) signs `sighash (32) || BIP-340 signature (64) || secp521r1 signature (131)` with the context
 *   `DFX/Waystone/v2`, so it binds both other signatures. All three must be valid; there is no other path.
 */

export const WAYSTONE_TRIPLE_KEY_TYPE = 'secp256k1+secp521r1+shrincs' as const;
export type WaystoneTripleKeyType = typeof WAYSTONE_TRIPLE_KEY_TYPE;
/** The key-type flag in the script, also `key_version` of the signature hash. */
export const WAYSTONE_TRIPLE_FLAG = 0xa7;
export const WAYSTONE_TRIPLE_LEAF_VERSION = 0xc2;
/** The control block of the single leaf: the leaf version with the low bit set. */
export const WAYSTONE_TRIPLE_CONTROL_BLOCK_HEX = 'c3';
export const WAYSTONE_TRIPLE_HASH_TYPE = 0x01;
/** The SHRINCS context of every Waystone v2 signature (ASCII). */
export const WAYSTONE_TRIPLE_SHRINCS_CONTEXT = 'DFX/Waystone/v2';
export const WAYSTONE_TRIPLE_SECP256K1_SIGNATURE_BYTES = 64;
export const WAYSTONE_TRIPLE_SECP521R1_SIGNATURE_BYTES = 131;
/** Flag and the three keys: 1 + 32 + 66 + 48. */
export const WAYSTONE_TRIPLE_PUSH_BYTES = 147;
export const WAYSTONE_TRIPLE_SCRIPT_BYTES = 150;
/** The witness signature with its hash type: 64 + 131 + 5777 + 1. */
export const WAYSTONE_TRIPLE_SIGNATURE_BYTES = 5973;
/** The most inputs a Waystone v2 transaction of the wallet spends. */
export const WAYSTONE_TRIPLE_MAX_INPUTS = 8;

const CONTEXT = utf8ToBytes(WAYSTONE_TRIPLE_SHRINCS_CONTEXT);
const SCRIPT_PREFIX = Uint8Array.of(0x4c, WAYSTONE_TRIPLE_PUSH_BYTES, WAYSTONE_TRIPLE_FLAG);
const K1_END = 3 + 32;
const P521_END = K1_END + 66;
const SHRINCS_END = P521_END + SHRINCS_PUBLIC_KEY_BYTES;
const SIG_K1_END = WAYSTONE_TRIPLE_SECP256K1_SIGNATURE_BYTES;
const SIG_P521_END = SIG_K1_END + WAYSTONE_TRIPLE_SECP521R1_SIGNATURE_BYTES;

/** The three public keys of a Waystone v2 identity. */
export interface WaystoneTriplePublicKeys {
  /** x-only, 32 bytes. */
  secp256k1: Uint8Array;
  /** x-only (even y), 66 bytes. */
  secp521r1: Uint8Array;
  /** 48 bytes. */
  shrincs: Uint8Array;
}

/** The three secret keys; the caller owns and wipes them. */
export interface WaystoneTripleSecretKeys {
  secp256k1SecretKey: Uint8Array;
  secp521r1SecretKey: Uint8Array;
  /** The 82-byte SHRINCS secret key (`Shrincs.keygen`). */
  shrincsSecretKey: Uint8Array;
}

const hasLength = (value: unknown, length: number) => value instanceof Uint8Array && value.length === length;

function checkPublicKeys(keys: WaystoneTriplePublicKeys): void {
  const { secp256k1, secp521r1, shrincs } = keys ?? ({} as WaystoneTriplePublicKeys);
  if (!hasLength(secp256k1, 32) || !hasLength(secp521r1, 66) || !hasLength(shrincs, SHRINCS_PUBLIC_KEY_BYTES)) {
    throw new WaystoneError('waystone-triple-invalid-key');
  }
}

/** The 150-byte leaf script of the three keys. */
export function waystoneTripleLeafScript(keys: WaystoneTriplePublicKeys): Uint8Array {
  checkPublicKeys(keys);
  return concatBytes(SCRIPT_PREFIX, keys.secp256k1, keys.secp521r1, keys.shrincs, Uint8Array.of(0xac));
}

/** The three keys of a Waystone v2 leaf script, or undefined for any other script (also one byte more or less). */
export function parseWaystoneTripleLeaf(script: Uint8Array): WaystoneTriplePublicKeys | undefined {
  if (!(script instanceof Uint8Array) || script.length !== WAYSTONE_TRIPLE_SCRIPT_BYTES) return undefined;
  if (!equalBytes(script.subarray(0, 3), SCRIPT_PREFIX) || script[SHRINCS_END] !== 0xac) return undefined;
  return {
    secp256k1: script.slice(3, K1_END),
    secp521r1: script.slice(K1_END, P521_END),
    shrincs: script.slice(P521_END, SHRINCS_END),
  };
}

/** The public keys of the three secret keys (the SHRINCS public key comes from `Shrincs.keygen` with its secret). */
export function waystoneTriplePublicKeys(
  keys: Pick<WaystoneTripleSecretKeys, 'secp256k1SecretKey' | 'secp521r1SecretKey'>,
  shrincsPublicKey: Uint8Array,
): WaystoneTriplePublicKeys {
  const publicKeys = {
    secp256k1: schnorr.getPublicKey(keys.secp256k1SecretKey),
    secp521r1: p521DemoPublicKey(keys.secp521r1SecretKey),
    shrincs: shrincsPublicKey,
  };
  checkPublicKeys(publicKeys);
  return publicKeys;
}

export interface WaystoneTripleOutput {
  /** The single leaf with its control block `c3`. */
  leaf: P2mrLeaf;
  merkleRoot: Uint8Array;
  scriptPubKey: Uint8Array;
  /** The regtest address (`bcrt1z...`). */
  address: string;
}

/** The P2MR output of a single Waystone v2 leaf. */
export function waystoneTripleOutput(keys: WaystoneTriplePublicKeys): WaystoneTripleOutput {
  const tree = p2mrTree({ script: waystoneTripleLeafScript(keys), leafVersion: WAYSTONE_TRIPLE_LEAF_VERSION });
  return {
    leaf: tree.leaves[0],
    merkleRoot: tree.merkleRoot,
    scriptPubKey: p2mrScriptPubKey(tree.merkleRoot),
    address: p2mrAddress(tree.merkleRoot, 'regtest'),
  };
}

/** The message SHRINCS signs: the signature hash and both other signatures. */
export function waystoneTripleShrincsMessage(sigHash: Uint8Array, secp256k1Sig: Uint8Array, secp521r1Sig: Uint8Array) {
  return concatBytes(sigHash, secp256k1Sig, secp521r1Sig);
}

/** The signature hash of input `inputIndex` through the leaf `script`: SIGHASH_ALL, `key_version` 0xa7. */
export function waystoneTripleSigHash(
  tx: RawTx,
  inputIndex: number,
  prevouts: readonly P2mrPrevout[],
  script: Uint8Array,
): Uint8Array {
  return p2mrSigHash({
    tx,
    inputIndex,
    prevouts,
    hashType: WAYSTONE_TRIPLE_HASH_TYPE,
    keyVersion: WAYSTONE_TRIPLE_FLAG,
    leafHash: p2mrLeafHash(WAYSTONE_TRIPLE_LEAF_VERSION, script),
  });
}

/** What {@link signWaystoneTripleInput} signs. */
export interface WaystoneTripleInputSigning {
  tx: RawTx;
  inputIndex: number;
  prevouts: readonly P2mrPrevout[];
  /** The revealed leaf script (150 bytes). */
  script: Uint8Array;
  keys: WaystoneTripleSecretKeys;
  shrincs: Shrincs;
  /** BIP-340 auxiliary randomness; fresh randomness without it (tests pass 32 zero bytes). */
  auxRand?: Uint8Array;
}

/**
 * The 5973-byte witness signature of one input (module comment). Synchronous; it neither makes nor keeps keys. SHRINCS
 * signs deterministically (BIP 363 without `opt_rand`).
 */
export function signWaystoneTripleInput({
  tx,
  inputIndex,
  prevouts,
  script,
  keys,
  shrincs,
  auxRand,
}: WaystoneTripleInputSigning): Uint8Array {
  if (!parseWaystoneTripleLeaf(script)) throw new WaystoneError('waystone-triple-invalid-script');
  if (!hasLength(keys.shrincsSecretKey, SHRINCS_SECRET_KEY_BYTES))
    throw new WaystoneError('waystone-triple-invalid-key');
  const sigHash = waystoneTripleSigHash(tx, inputIndex, prevouts, script);
  const secp256k1Sig = schnorr.sign(sigHash, keys.secp256k1SecretKey, auxRand);
  const secp521r1Sig = p521DemoSign(sigHash, keys.secp521r1SecretKey, auxRand);
  const shrincsSig = shrincs.signStateless(
    waystoneTripleShrincsMessage(sigHash, secp256k1Sig, secp521r1Sig),
    CONTEXT,
    keys.shrincsSecretKey,
  );
  return concatBytes(secp256k1Sig, secp521r1Sig, shrincsSig, Uint8Array.of(WAYSTONE_TRIPLE_HASH_TYPE));
}

/** The executor of a Waystone v2 leaf for `checkP2mrWitness`, verifying SHRINCS with `shrincs`. */
export function waystoneTripleLeafExecutor(shrincs: Shrincs): P2mrLeafExecutor {
  return ({ leafVersion, script, stack, sigHash }) => {
    if (leafVersion !== WAYSTONE_TRIPLE_LEAF_VERSION) return 'unsupported-leaf-version';
    if (
      script.length === WAYSTONE_TRIPLE_SCRIPT_BYTES &&
      script[0] === 0x4c &&
      script[1] === WAYSTONE_TRIPLE_PUSH_BYTES
    ) {
      if (script[2] !== WAYSTONE_TRIPLE_FLAG) return 'unknown-key-flag';
    }
    const keys = parseWaystoneTripleLeaf(script);
    if (!keys) return 'unsupported-script';
    if (stack.length !== 1) return 'unsupported-script';
    const signature = stack[0];
    if (signature.length === 0) return 'missing-signature';
    if (signature.length !== WAYSTONE_TRIPLE_SIGNATURE_BYTES) return 'invalid-signature';
    if (signature[signature.length - 1] !== WAYSTONE_TRIPLE_HASH_TYPE) return 'invalid-hash-type';
    const message = sigHash(WAYSTONE_TRIPLE_HASH_TYPE, WAYSTONE_TRIPLE_FLAG) as Uint8Array;
    const secp256k1Sig = signature.subarray(0, SIG_K1_END);
    const secp521r1Sig = signature.subarray(SIG_K1_END, SIG_P521_END);
    const shrincsSig = signature.subarray(SIG_P521_END, SIG_P521_END + SHRINCS_STATELESS_SIGNATURE_BYTES);
    const valid =
      // The stateless path only: indicator byte 255 (BIP 363 FXMSS_HEIGHT).
      shrincsSig[0] === 0xff &&
      schnorr.verify(secp256k1Sig, message, keys.secp256k1) &&
      p521DemoVerify(secp521r1Sig, message, keys.secp521r1) &&
      shrincs.verify(
        waystoneTripleShrincsMessage(message, secp256k1Sig, secp521r1Sig),
        shrincsSig,
        CONTEXT,
        keys.shrincs,
      );
    return valid ? undefined : 'invalid-signature';
  };
}

/**
 * Checks the witness of a Waystone v2 input exactly: three elements (no annex), the control block `c3`, then BIP-360
 * "Script Validation" and the leaf (module comment). It never throws for a malformed witness.
 */
export function checkWaystoneTripleInput(
  tx: RawTx,
  inputIndex: number,
  prevouts: readonly P2mrPrevout[],
  shrincs: Shrincs,
): P2mrSpendCheck {
  const witness = tx.inputs[inputIndex]?.witness;
  if (witness && (witness.length !== 3 || witness[2].length !== 1 || witness[2][0] !== 0xc3)) {
    return { valid: false, error: 'invalid-witness-structure' };
  }
  return checkP2mrWitness(tx, inputIndex, prevouts, waystoneTripleLeafExecutor(shrincs));
}
