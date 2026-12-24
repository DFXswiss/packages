import { schnorr } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { concatBytes, equalBytes } from './bytes';
import { WaystoneError } from './errors';
import { p2mrLeafHash, p2mrRootFromControlBlock, p2mrWitnessProgram, TAPSCRIPT_LEAF_VERSION, taggedHash } from './p2mr';
import { RawTx, u32le, u64le, varBytes } from './transaction';

/**
 * Signature message and witness check of a P2MR script path spend. The signature message is the one of BIP-341 with
 * the BIP-342 extension (`ext_flag` 1, `key_version` 0), exactly as BIP-360 ("Common Signature Message
 * Construction") prescribes. The witness check follows BIP-360 "Script Validation" step by step, but executes only one
 * script: `OP_PUSHBYTES_32 <x-only key> OP_CHECKSIG` under leaf version 0xc0. Every other leaf version and every
 * other script is refused (`unsupported-leaf-version`, `unsupported-script`) instead of judged: the experiment has no
 * general tapscript interpreter, and BIP-360 would leave an unknown leaf version unencumbered.
 */

/** One spent output: its value and scriptPubKey. */
export interface P2mrPrevout {
  amount: bigint;
  script: Uint8Array;
}

/** The first rule of BIP-360 "Script Validation" (or of the one supported script) that a witness breaks. */
export type P2mrSpendError =
  | 'not-p2mr-output'
  | 'empty-witness'
  | 'fewer-than-two-witness-elements'
  | 'annex-with-fewer-than-two-remaining-elements'
  | 'invalid-control-block-size'
  | 'invalid-control-byte'
  | 'witness-program-mismatch'
  | 'unsupported-leaf-version'
  | 'unsupported-script'
  | 'missing-signature'
  | 'invalid-hash-type'
  | 'invalid-signature'
  // Offline Waystone demo and Waystone v2: a key-type flag the leaf does not know.
  | 'unknown-key-flag'
  // Waystone v2 only: a witness other than exactly `[signature, script, c3]`.
  | 'invalid-witness-structure';

export type P2mrSpendCheck =
  | { valid: true; leafVersion: number; merkleRoot: Uint8Array }
  | { valid: false; error: P2mrSpendError; leafVersion?: number; merkleRoot?: Uint8Array };

/** The hash types BIP-341 defines: DEFAULT, ALL, NONE, SINGLE, each but DEFAULT also with ANYONECANPAY. */
export const VALID_HASH_TYPES: readonly number[] = Object.freeze([0x00, 0x01, 0x02, 0x03, 0x81, 0x82, 0x83]);

const ANNEX_TAG = 0x50;
const SIGHASH_NONE = 0x02;
const SIGHASH_SINGLE = 0x03;
const SIGHASH_ANYONECANPAY = 0x80;

/** The parts a signature message of a P2MR script path spend depends on. */
export interface P2mrSigMsgInput {
  tx: RawTx;
  inputIndex: number;
  prevouts: readonly P2mrPrevout[];
  hashType: number;
  /** The tapleaf hash of the executed leaf. */
  leafHash: Uint8Array;
  annex?: Uint8Array;
  /** `key_version` of the BIP-342 extension: 0 for BIP-342; the offline Waystone demo puts its assumed flag here. */
  keyVersion?: number;
}

/**
 * `0x00 || SigMsg(hash_type, ext_flag = 1) || ext` (the input of `hash_TapSighash`). Throws `p2mr-invalid-hash-type` for
 * an undefined hash type and for SIGHASH_SINGLE without an output at the input's index, as BIP-341 fails both.
 */
export function p2mrSigMsg({
  tx,
  inputIndex,
  prevouts,
  hashType,
  leafHash,
  annex,
  keyVersion = 0x00,
}: P2mrSigMsgInput): Uint8Array {
  if (!VALID_HASH_TYPES.includes(hashType)) throw new WaystoneError('p2mr-invalid-hash-type');
  if (prevouts.length !== tx.inputs.length) throw new WaystoneError('p2mr-invalid-prevouts');
  if (!Number.isInteger(inputIndex) || inputIndex < 0 || inputIndex >= tx.inputs.length) {
    throw new WaystoneError('p2mr-invalid-input-index');
  }
  const outputType = hashType === 0 ? 0x01 : hashType & 0x03;
  const anyoneCanPay = (hashType & SIGHASH_ANYONECANPAY) !== 0;
  if (outputType === SIGHASH_SINGLE && inputIndex >= tx.outputs.length)
    throw new WaystoneError('p2mr-invalid-hash-type');

  const parts: Uint8Array[] = [Uint8Array.of(0x00, hashType), u32le(tx.version), u32le(tx.lockTime)];
  if (!anyoneCanPay) {
    parts.push(
      sha256(concatBytes(...tx.inputs.map((input) => concatBytes(input.txid, u32le(input.vout))))),
      sha256(concatBytes(...prevouts.map((prevout) => u64le(prevout.amount)))),
      sha256(concatBytes(...prevouts.map((prevout) => varBytes(prevout.script)))),
      sha256(concatBytes(...tx.inputs.map((input) => u32le(input.sequence)))),
    );
  }
  if (outputType !== SIGHASH_NONE && outputType !== SIGHASH_SINGLE) {
    parts.push(
      sha256(concatBytes(...tx.outputs.map((output) => concatBytes(u64le(output.amount), varBytes(output.script))))),
    );
  }
  parts.push(Uint8Array.of(2 + (annex ? 1 : 0)));
  if (anyoneCanPay) {
    const input = tx.inputs[inputIndex];
    const prevout = prevouts[inputIndex];
    parts.push(input.txid, u32le(input.vout), u64le(prevout.amount), varBytes(prevout.script), u32le(input.sequence));
  } else {
    parts.push(u32le(inputIndex));
  }
  if (annex) parts.push(sha256(varBytes(annex)));
  if (outputType === SIGHASH_SINGLE) {
    const output = tx.outputs[inputIndex];
    parts.push(sha256(concatBytes(u64le(output.amount), varBytes(output.script))));
  }
  parts.push(leafHash, Uint8Array.of(keyVersion), u32le(0xffffffff));
  return concatBytes(...parts);
}

/** `hash_TapSighash` of {@link p2mrSigMsg}: the 32-byte message a BIP-340 signature of this input signs. */
export function p2mrSigHash(input: P2mrSigMsgInput): Uint8Array {
  return taggedHash('TapSighash', p2mrSigMsg(input));
}

/** Whether `script` is exactly `OP_PUSHBYTES_32 <32 bytes> OP_CHECKSIG`; then its x-only key. */
export function checksigLeafKey(script: Uint8Array): Uint8Array | undefined {
  if (script.length !== 34 || script[0] !== 0x20 || script[33] !== 0xac) return undefined;
  return script.slice(1, 33);
}

/** `<key> OP_CHECKSIG` for an x-only key. */
export function checksigLeafScript(xOnlyKey: Uint8Array): Uint8Array {
  if (xOnlyKey.length !== 32) throw new WaystoneError('p2mr-invalid-key');
  return concatBytes(Uint8Array.of(0x20), xOnlyKey, Uint8Array.of(0xac));
}

function fail(error: P2mrSpendError, leafVersion?: number, merkleRoot?: Uint8Array): P2mrSpendCheck {
  return { valid: false, error, leafVersion, merkleRoot };
}

/** What a leaf executor gets once the BIP-360 checks of the witness structure and the Merkle path passed. */
export interface P2mrLeafExecution {
  leafVersion: number;
  script: Uint8Array;
  /** The initial stack: the witness without script, control block and annex. */
  stack: Uint8Array[];
  /** The signature hash of this input for a hash type and key version; undefined where BIP-341 fails it. */
  sigHash(hashType: number, keyVersion: number): Uint8Array | undefined;
}

/** Executes the revealed leaf; answers undefined on success, else the first rule broken. */
export type P2mrLeafExecutor = (execution: P2mrLeafExecution) => P2mrSpendError | undefined;

/** The one leaf `checkP2mrInput` executes: `<x-only key> OP_CHECKSIG` under BIP-342 (leaf version 0xc0). */
export const executeTapscriptChecksig: P2mrLeafExecutor = ({ leafVersion, script, stack, sigHash }) => {
  if (leafVersion !== TAPSCRIPT_LEAF_VERSION) return 'unsupported-leaf-version';
  const key = checksigLeafKey(script);
  if (!key) return 'unsupported-script';
  // `<key> OP_CHECKSIG` consumes one stack element and BIP-342 requires exactly one element at the end.
  if (stack.length > 1) return 'unsupported-script';
  const signature = stack[0];
  if (!signature || signature.length === 0) return 'missing-signature';
  if (signature.length !== 64 && signature.length !== 65) return 'invalid-signature';
  const hashType = signature.length === 65 ? signature[64] : 0x00;
  if (signature.length === 65 && (hashType === 0x00 || !VALID_HASH_TYPES.includes(hashType))) {
    return 'invalid-hash-type';
  }
  const message = sigHash(hashType, 0x00);
  if (!message) return 'invalid-hash-type';
  return schnorr.verify(signature.subarray(0, 64), message, key) ? undefined : 'invalid-signature';
};

/**
 * Checks the witness of input `inputIndex` of `tx` against its prevout by BIP-360 "Script Validation" (see the module
 * comment for the scripts it executes). It never throws for a malformed witness; it answers the first rule broken.
 */
export function checkP2mrInput(tx: RawTx, inputIndex: number, prevouts: readonly P2mrPrevout[]): P2mrSpendCheck {
  return checkP2mrWitness(tx, inputIndex, prevouts, executeTapscriptChecksig);
}

/**
 * The BIP-360 checks of a P2MR witness (structure, annex, control block, Merkle path), then `execute` for the revealed
 * leaf. `checkP2mrInput` passes the BIP-342 CHECKSIG executor; the offline Waystone demo passes its own.
 */
export function checkP2mrWitness(
  tx: RawTx,
  inputIndex: number,
  prevouts: readonly P2mrPrevout[],
  execute: P2mrLeafExecutor,
): P2mrSpendCheck {
  if (prevouts.length !== tx.inputs.length) throw new WaystoneError('p2mr-invalid-prevouts');
  if (!Number.isInteger(inputIndex) || inputIndex < 0 || inputIndex >= tx.inputs.length) {
    throw new WaystoneError('p2mr-invalid-input-index');
  }
  const program = p2mrWitnessProgram(prevouts[inputIndex].script);
  if (!program) return fail('not-p2mr-output');

  const stack = [...tx.inputs[inputIndex].witness];
  if (stack.length === 0) return fail('empty-witness');
  if (stack.length < 2) return fail('fewer-than-two-witness-elements');
  const last = stack[stack.length - 1];
  const hasAnnex = last.length > 0 && last[0] === ANNEX_TAG;
  if (hasAnnex && stack.length === 2) return fail('annex-with-fewer-than-two-remaining-elements');
  const annex = hasAnnex ? stack.pop() : undefined;

  const controlBlock = stack.pop() as Uint8Array;
  const script = stack.pop() as Uint8Array;
  const merkleRoot = p2mrRootFromControlBlock(controlBlock, script);
  if (!merkleRoot) return fail('invalid-control-block-size');
  const leafVersion = controlBlock[0] & 0xfe;
  if ((controlBlock[0] & 1) !== 1) return fail('invalid-control-byte', leafVersion, merkleRoot);
  if (!equalBytes(merkleRoot, program)) return fail('witness-program-mismatch', leafVersion, merkleRoot);

  const leafHash = p2mrLeafHash(leafVersion, script);
  const sigHash = (hashType: number, keyVersion: number): Uint8Array | undefined => {
    try {
      return p2mrSigHash({ tx, inputIndex, prevouts, hashType, leafHash, annex, keyVersion });
    } catch {
      return undefined;
    }
  };
  const error = execute({ leafVersion, script, stack, sigHash });
  return error ? fail(error, leafVersion, merkleRoot) : { valid: true, leafVersion, merkleRoot };
}

/**
 * The BIP-340 signature of a `<key> OP_CHECKSIG` leaf: 64 bytes for SIGHASH_DEFAULT, else 65 with the hash type.
 * `auxRand` defaults to fresh randomness; known-answer tests pass 32 zero bytes as BIP-360's vectors do.
 */
export function signP2mrChecksigLeaf(
  sigHashInput: P2mrSigMsgInput,
  privateKey: Uint8Array,
  auxRand?: Uint8Array,
): Uint8Array {
  const signature = schnorr.sign(p2mrSigHash(sigHashInput), privateKey, auxRand);
  return sigHashInput.hashType === 0x00 ? signature : concatBytes(signature, Uint8Array.of(sigHashInput.hashType));
}
