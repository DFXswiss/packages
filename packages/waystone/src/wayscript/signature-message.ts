import { sha256 } from '@noble/hashes/sha2';
import { concatBytes } from '../bytes';
import { WaystoneError } from '../errors';
import { p2mrAnnex, p2mrWitnessProgram, type P2mrPrevout } from '../p2mr';
import { taggedHash } from '../tagged-hash';
import { u32le, u64le, varBytes, type RawTx, type RawTxOutput } from '../transaction';

/**
 * The signature message of Wayscript: `m = hash_TapSighash(0x01 || msg)`. Compared with BIP 342 it starts with epoch
 * 0x01, commits to the annexes of every P2MR input (without SIGHASH_ANYONECANPAY), to the Merkle path beside the leaf,
 * and to the whole public key in place of the key version.
 */

/** ALL, NONE, SINGLE, each also with ANYONECANPAY. 0x00 (SIGHASH_DEFAULT) is not allowed. */
export const WAYSCRIPT_HASH_TYPES: readonly number[] = Object.freeze([0x01, 0x02, 0x03, 0x81, 0x82, 0x83]);

/** `codesep_pos` while no OP_CODESEPARATOR was executed. */
export const NO_CODE_SEPARATOR = 0xffffffff;

const EPOCH = 0x01;
const SIGHASH_ALL = 0x01;
const SIGHASH_SINGLE = 0x03;
const SIGHASH_ANYONECANPAY = 0x80;

export interface WayscriptSigMsgInput {
  tx: RawTx;
  inputIndex: number;
  /** The spent outputs of all inputs, in order. */
  prevouts: readonly P2mrPrevout[];
  hashType: number;
  /** The leaf hash of the executed leaf. */
  leafHash: Uint8Array;
  /** The control block; the message commits to the Merkle path after its first byte. */
  controlBlock: Uint8Array;
  /** The whole public key, key type byte included. */
  publicKey: Uint8Array;
  codeSeparatorPosition?: number;
  /**
   * The annex of every input (undefined: none). By default they are read from the witnesses of `tx`; a signer whose
   * transaction has no witnesses yet names every annex the final transaction will carry.
   */
  annexes?: readonly (Uint8Array | undefined)[];
}

/** Whether a hash type is allowed for this input: a defined one and, for SINGLE, with an output at the input's index. */
export function isWayscriptHashType(hashType: number, tx: RawTx, inputIndex: number): boolean {
  if (!WAYSCRIPT_HASH_TYPES.includes(hashType)) return false;
  return (hashType & 0x03) !== SIGHASH_SINGLE || inputIndex < tx.outputs.length;
}

/** The annex of every input as its witness carries it; only an input that spends a P2MR output has one. */
export function p2mrAnnexes(tx: RawTx, prevouts: readonly P2mrPrevout[]): (Uint8Array | undefined)[] {
  return tx.inputs.map((input, index) => p2mrAnnex(prevouts[index].script, input.witness));
}

function checkedAnnexes({ tx, prevouts, annexes }: WayscriptSigMsgInput): readonly (Uint8Array | undefined)[] {
  if (!annexes) return p2mrAnnexes(tx, prevouts);
  const valid = tx.inputs.every((_, index) => {
    const annex = annexes[index];
    return annex === undefined || (annex[0] === 0x50 && p2mrWitnessProgram(prevouts[index].script) !== undefined);
  });
  if (!valid || annexes.length !== tx.inputs.length) throw new WaystoneError('wayscript-invalid-annex');
  return annexes;
}

const serializeOutput = ({ amount, script }: RawTxOutput) => concatBytes(u64le(amount), varBytes(script));
const NO_ANNEX = new Uint8Array(0);

/** Throws unless the spent outputs match the transaction and input `inputIndex` exists and spends a P2MR output. */
export function checkInputReference(tx: RawTx, inputIndex: number, prevouts: readonly P2mrPrevout[]): void {
  if (prevouts.length !== tx.inputs.length) throw new WaystoneError('p2mr-invalid-prevouts');
  if (!Number.isInteger(inputIndex) || inputIndex < 0 || inputIndex >= tx.inputs.length) {
    throw new WaystoneError('p2mr-invalid-input-index');
  }
}

/** `0x01 || msg`, the input of `hash_TapSighash`. */
export function wayscriptSigMsg(input: WayscriptSigMsgInput): Uint8Array {
  const { tx, inputIndex, prevouts, hashType, leafHash, controlBlock, publicKey } = input;
  checkInputReference(tx, inputIndex, prevouts);
  if (!isWayscriptHashType(hashType, tx, inputIndex)) throw new WaystoneError('wayscript-invalid-hash-type');
  const annexes = checkedAnnexes(input);
  const annex = annexes[inputIndex];
  const outputType = hashType & 0x03;
  const anyoneCanPay = (hashType & SIGHASH_ANYONECANPAY) !== 0;

  const parts: Uint8Array[] = [Uint8Array.of(EPOCH, hashType), u32le(tx.version), u32le(tx.lockTime)];
  if (!anyoneCanPay) {
    parts.push(
      sha256(concatBytes(...tx.inputs.map(({ txid, vout }) => concatBytes(txid, u32le(vout))))),
      sha256(concatBytes(...prevouts.map(({ amount }) => u64le(amount)))),
      sha256(concatBytes(...prevouts.map(({ script }) => varBytes(script)))),
      sha256(concatBytes(...tx.inputs.map(({ sequence }) => u32le(sequence)))),
      sha256(concatBytes(...annexes.map((entry) => varBytes(entry ?? NO_ANNEX)))),
    );
  }
  if (outputType === SIGHASH_ALL) parts.push(sha256(concatBytes(...tx.outputs.map(serializeOutput))));
  parts.push(Uint8Array.of(annex ? 3 : 2));
  if (anyoneCanPay) {
    const { txid, vout, sequence } = tx.inputs[inputIndex];
    const { amount, script } = prevouts[inputIndex];
    parts.push(txid, u32le(vout), u64le(amount), varBytes(script), u32le(sequence));
    if (annex) parts.push(sha256(varBytes(annex)));
  } else {
    parts.push(u32le(inputIndex));
  }
  if (outputType === SIGHASH_SINGLE) parts.push(sha256(serializeOutput(tx.outputs[inputIndex])));
  parts.push(
    taggedHash('TapLeafPath', leafHash, controlBlock.subarray(1)),
    publicKey,
    u32le(input.codeSeparatorPosition ?? NO_CODE_SEPARATOR),
  );
  return concatBytes(...parts);
}

/** The 32-byte message the first component of a signature signs. */
export function wayscriptSigHash(input: WayscriptSigMsgInput): Uint8Array {
  return taggedHash('TapSighash', wayscriptSigMsg(input));
}
