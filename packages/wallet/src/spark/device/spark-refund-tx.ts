import { schnorr } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { p2tr } from '@scure/btc-signer';
import { concatBytes, hexToBytes } from '../../util/bytes';
import { WalletError } from '../../util/errors';

/**
 * The refund transactions of a Spark leaf, built on the device, and the hashes their signatures sign.
 *
 * A FROST share of the device signs 32 bytes: the BIP341 signature hash of a transaction that spends the leaf. The
 * device does not take that hash from a request. It builds the transaction itself, byte for byte as Breez SDK Spark
 * 0.28.3 builds it (`crates/spark/src/utils/transactions.rs`, `utils/htlc_transactions.rs`, `core/constants.rs` and
 * `bitcoin/service.rs` at tag 0.28.3, commit `a2732768`), from the bytes of the leaf's node transaction and from data
 * it checked itself, and computes the hash. `src/__tests__/spark/spark-refund-tx.test.ts` compares every transaction
 * and hash with vectors recorded from the SDK's own builders.
 *
 * Every transaction here has version 3, lock time 0 and exactly one input, output 0 of the transaction it spends.
 * The hash is the one of a key-path spend with `SIGHASH_DEFAULT`; it commits to the outpoint, to the value and the
 * script of the spent output, to the sequence and to every output. So a share over a hash built from false leaf data
 * spends nothing: no existing output accepts it.
 */

/** The refunds a leaf has, by what they spend and with which sequence: the names of the SDK's `RefundTransactions`. */
export type SparkRefundVariant = 'cpfp' | 'direct' | 'directFromCpfp';

/** A transaction the device built, and the hash a key-path signature of its input signs. */
export interface SparkBuiltTx {
  /** The unsigned transaction, as the SDK serializes it. */
  tx: Uint8Array;
  /** The BIP341 signature hash of input 0 (`SIGHASH_DEFAULT`), 32 bytes. */
  sighash: Uint8Array;
}

export interface SparkRefundTx extends SparkBuiltTx {
  variant: SparkRefundVariant;
}

export interface SparkTxInput {
  /** The id of the spent transaction in the byte order of the serialization. */
  txid: Uint8Array;
  vout: number;
  sequence: number;
}

export interface SparkTxOutput {
  value: bigint;
  script: Uint8Array;
}

/** A transaction read from its bytes, as far as the device needs it. */
export interface SparkParsedTx {
  version: number;
  inputs: SparkTxInput[];
  outputs: SparkTxOutput[];
  lockTime: number;
  /** The transaction id in the byte order of a serialized outpoint: double SHA-256 of the bytes without witness. */
  txid: Uint8Array;
}

/** Version and lock time of every Spark transaction (`create_spark_tx`). */
const SPARK_TX_VERSION = 3;
const SPARK_TX_LOCK_TIME = 0;
/** The fee a direct refund leaves to the miner: 191 vbytes at 5 sat (`DEFAULT_FEE_SATS`). */
export const SPARK_DIRECT_FEE_SATS = BigInt(955);
/** The pay-to-anchor output of a cpfp transaction: no value, script `OP_1 <4e73>`. */
const ANCHOR_SCRIPT = hexToBytes('51024e73');
/** Blocks a refund counts down per transfer, and the offsets of its variants (`core/constants.rs`). */
const TIME_LOCK_INTERVAL = 100;
const DIRECT_TIME_LOCK_OFFSET = 50;
const HTLC_TIME_LOCK_OFFSET = 70;
const DIRECT_HTLC_TIME_LOCK_OFFSET = 85;
const TIMELOCK_MASK = 0xffff;
const SPARK_SEQUENCE_FLAG = 1 << 30;
/** The internal key of an HTLC output, which nobody can sign for (`UNSPENDABLE_PUBKEY`, without its parity byte). */
const HTLC_INTERNAL_KEY = hexToBytes('50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0');
/**
 * The sequence-lock leaf of an HTLC begins `<2160> OP_CHECKSEQUENCEVERIFY OP_DROP`: 2160 blocks
 * (`LIGHTNING_HTLC_TIME_LOCK`) as a script number, then the two opcodes, then the push of a 32-byte key.
 */
const HTLC_SEQUENCE_LOCK_PREFIX = hexToBytes('027008b27520');
/** `OP_SHA256 <push 32>`, `OP_EQUALVERIFY <push 32>` and `OP_CHECKSIG`. */
const OP_SHA256_PUSH32 = hexToBytes('a820');
const OP_EQUALVERIFY_PUSH32 = hexToBytes('8820');
const OP_CHECKSIG = hexToBytes('ac');

function invalid(message: string): WalletError {
  return new WalletError('spark-tx-invalid', message);
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function u64(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}

/** The length prefix of Bitcoin's serialization. Scripts and counts here stay below 2^16. */
function compactSize(value: number): Uint8Array {
  if (value < 0xfd) return Uint8Array.of(value);
  return Uint8Array.of(0xfd, value & 0xff, value >> 8);
}

function serializeOutput(output: SparkTxOutput): Uint8Array {
  return concatBytes(u64(output.value), compactSize(output.script.length), output.script);
}

/** Reads the bytes of a transaction front to back and refuses to read past their end. */
class Reader {
  private at = 0;

  constructor(private readonly bytes: Uint8Array) {}

  take(length: number): Uint8Array {
    if (this.at + length > this.bytes.length) throw invalid('The transaction ends too early');
    this.at += length;
    return this.bytes.subarray(this.at - length, this.at);
  }

  u8(): number {
    return this.take(1)[0];
  }

  u32(): number {
    const bytes = this.take(4);
    return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
  }

  u64(): bigint {
    const bytes = this.take(8);
    return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true);
  }

  /** A length prefix; lengths of 2^16 and more do not occur in a Spark transaction and are refused. */
  compactSize(): number {
    const first = this.u8();
    if (first < 0xfd) return first;
    if (first !== 0xfd) throw invalid('A length in the transaction is too large');
    const bytes = this.take(2);
    return bytes[0] | (bytes[1] << 8);
  }

  peek(): number | undefined {
    return this.bytes[this.at];
  }

  get done(): boolean {
    return this.at === this.bytes.length;
  }
}

/**
 * Reads a transaction from its bytes, with or without witness data. Throws `spark-tx-invalid` for bytes that are no
 * complete transaction or that go on after one. The transaction id is computed here, from the bytes; it is never
 * taken from a request.
 */
export function parseSparkTx(bytes: Uint8Array): SparkParsedTx {
  const reader = new Reader(bytes);
  const version = reader.u32();
  // A transaction with witness data has the marker 00 and the flag 01 where the number of inputs would stand.
  const segwit = reader.peek() === 0;
  if (segwit) {
    reader.u8();
    if (reader.u8() !== 1) throw invalid('The transaction has an unknown flag');
  }
  const inputs: SparkTxInput[] = [];
  const parts: Uint8Array[] = [u32(version)];
  const inputCount = reader.compactSize();
  parts.push(compactSize(inputCount));
  for (let index = 0; index < inputCount; index++) {
    const txid = reader.take(32);
    const vout = reader.u32();
    const script = reader.take(reader.compactSize());
    const sequence = reader.u32();
    inputs.push({ txid: Uint8Array.from(txid), vout, sequence });
    parts.push(txid, u32(vout), compactSize(script.length), script, u32(sequence));
  }
  const outputs: SparkTxOutput[] = [];
  const outputCount = reader.compactSize();
  parts.push(compactSize(outputCount));
  for (let index = 0; index < outputCount; index++) {
    const value = reader.u64();
    const script = Uint8Array.from(reader.take(reader.compactSize()));
    outputs.push({ value, script });
    parts.push(serializeOutput({ value, script }));
  }
  if (segwit) {
    for (let index = 0; index < inputCount; index++) {
      const items = reader.compactSize();
      for (let item = 0; item < items; item++) reader.take(reader.compactSize());
    }
  }
  const lockTime = reader.u32();
  if (!reader.done) throw invalid('Bytes follow the transaction');
  parts.push(u32(lockTime));
  return { version, inputs, outputs, lockTime, txid: sha256(sha256(concatBytes(...parts))) };
}

/**
 * The output a refund spends: output 0 of the leaf's node transaction (or of its direct transaction), read from the
 * bytes of that transaction. Only a transaction with exactly one input is one of a Spark leaf.
 */
export interface SparkPrevout {
  txid: Uint8Array;
  value: bigint;
  script: Uint8Array;
}

export function sparkPrevout(tx: Uint8Array): SparkPrevout {
  const parsed = parseSparkTx(tx);
  if (parsed.inputs.length !== 1) throw invalid('A transaction of a Spark leaf has exactly one input');
  if (parsed.outputs.length === 0) throw invalid('The transaction has no output');
  return { txid: parsed.txid, value: parsed.outputs[0].value, script: parsed.outputs[0].script };
}

/**
 * Builds the transaction that spends `prevout` with `sequence` into `output` (and, for a cpfp transaction, the
 * anchor), as `create_spark_tx` does, and computes the hash its signature signs (`sighash_from_tx`: BIP341, key path,
 * `SIGHASH_DEFAULT`, input 0).
 */
export function buildSparkTx(
  prevout: SparkPrevout,
  sequence: number,
  output: SparkTxOutput,
  anchor: boolean,
): SparkBuiltTx {
  const outputs = [output, ...(anchor ? [{ value: BigInt(0), script: ANCHOR_SCRIPT }] : [])];
  const serializedOutputs = concatBytes(...outputs.map(serializeOutput));
  const outpoint = concatBytes(prevout.txid, u32(0));
  const tx = concatBytes(
    u32(SPARK_TX_VERSION),
    compactSize(1),
    outpoint,
    compactSize(0),
    u32(sequence),
    compactSize(outputs.length),
    serializedOutputs,
    u32(SPARK_TX_LOCK_TIME),
  );
  const message = concatBytes(
    Uint8Array.of(0), // the epoch
    Uint8Array.of(0), // SIGHASH_DEFAULT
    u32(SPARK_TX_VERSION),
    u32(SPARK_TX_LOCK_TIME),
    sha256(outpoint),
    sha256(u64(prevout.value)),
    sha256(concatBytes(compactSize(prevout.script.length), prevout.script)),
    sha256(u32(sequence)),
    sha256(serializedOutputs),
    Uint8Array.of(0), // key path, no annex
    u32(0), // the input signed
  );
  return { tx, sighash: schnorr.utils.taggedHash('TapSighash', message) };
}

/** The x coordinate of a compressed public key (33 bytes), as taproot uses it. */
function xOnly(publicKey: Uint8Array): Uint8Array {
  if (publicKey.length !== 33 || (publicKey[0] !== 2 && publicKey[0] !== 3)) {
    throw invalid('Not a compressed public key');
  }
  return publicKey.subarray(1);
}

/**
 * The script a refund pays to `publicKey`, and the script of a leaf held under the verifying key `publicKey`: pay to
 * taproot of that key alone (`Address::p2tr(key, None)`, the key tweaked as BIP341 asks for a key without scripts).
 */
export function sparkKeyScript(publicKey: Uint8Array): Uint8Array {
  try {
    return p2tr(xOnly(publicKey)).script;
  } catch {
    throw invalid('Not a public key a refund can pay');
  }
}

/**
 * The script the refund of a Lightning payment pays (`create_htlc_taproot_address`): pay to taproot of a key nobody
 * can sign for, with two script leaves. Whoever shows the preimage of `paymentHash` and signs with `hashLockKey` (the
 * service provider) takes the output; after 2160 blocks `sequenceLockKey` (the sender) takes it back.
 */
export function sparkHtlcScript(
  paymentHash: Uint8Array,
  hashLockKey: Uint8Array,
  sequenceLockKey: Uint8Array,
): Uint8Array {
  if (paymentHash.length !== 32) throw invalid('A payment hash has 32 bytes');
  const hashLock = concatBytes(OP_SHA256_PUSH32, paymentHash, OP_EQUALVERIFY_PUSH32, xOnly(hashLockKey), OP_CHECKSIG);
  const sequenceLock = concatBytes(HTLC_SEQUENCE_LOCK_PREFIX, xOnly(sequenceLockKey), OP_CHECKSIG);
  // Two leaves of the same depth, as `TaprootBuilder::add_leaf(1, ..)` twice; the scripts are no standard ones.
  return p2tr(HTLC_INTERNAL_KEY, [{ script: hashLock }, { script: sequenceLock }], undefined, true).script;
}

/** The sequences of the cpfp refund and of the two direct refunds. */
export interface SparkRefundSequences {
  cpfp: number;
  direct: number;
}

function sequenceOf(timelock: number, flag: number): number | undefined {
  return timelock >= 0 && timelock <= TIMELOCK_MASK ? (flag | timelock) >>> 0 : undefined;
}

function sequencesOf(timelock: number, flag: number, cpfp: number, direct: number): SparkRefundSequences | undefined {
  const sequences = { cpfp: sequenceOf(timelock + cpfp, flag), direct: sequenceOf(timelock + direct, flag) };
  return timelock < 0 || sequences.cpfp === undefined || sequences.direct === undefined
    ? undefined
    : (sequences as SparkRefundSequences);
}

/** A sequence as a request may name it: a whole number of 32 bits. */
function checkedSequence(sequence: number): number {
  if (!Number.isInteger(sequence) || sequence < 0 || sequence > 0xffffffff) throw invalid('Not a sequence');
  return sequence;
}

/**
 * The sequences of the refunds a transfer signs, from the sequence `current` of the leaf's refund as it is: one step
 * of 100 blocks down (`next_sequence`), for a Lightning payment 70 and 85 blocks above that
 * (`next_lightning_htlc_sequence`). `undefined` when the timelock has no step left.
 */
export function sparkTransferSequences(current: number, htlc: boolean): SparkRefundSequences | undefined {
  const sequence = checkedSequence(current);
  const next = (sequence & TIMELOCK_MASK) - TIME_LOCK_INTERVAL;
  const flag = sequence & SPARK_SEQUENCE_FLAG;
  return htlc
    ? sequencesOf(next, flag, HTLC_TIME_LOCK_OFFSET, DIRECT_HTLC_TIME_LOCK_OFFSET)
    : sequencesOf(next, flag, 0, DIRECT_TIME_LOCK_OFFSET);
}

/**
 * The sequences of the refunds a claim signs: the timelock of the leaf's refund as it is, rounded down to a step of
 * 100 blocks (`current_sequence(enforce_timelock(..))`). `undefined` when the direct offset does not fit.
 */
export function sparkClaimSequences(current: number): SparkRefundSequences | undefined {
  const sequence = checkedSequence(current);
  const timelock = sequence & TIMELOCK_MASK;
  return sequencesOf(
    timelock - (timelock % TIME_LOCK_INTERVAL),
    sequence & SPARK_SEQUENCE_FLAG,
    0,
    DIRECT_TIME_LOCK_OFFSET,
  );
}

/**
 * The timelocks a renewal resets a transaction to (`initial_timelock_sequence`): 2000 blocks, the direct variant 50
 * blocks above, without the Spark flag.
 */
export const SPARK_INITIAL_SEQUENCES: Readonly<SparkRefundSequences> = Object.freeze({ cpfp: 2000, direct: 2050 });

/** The timelocks of a node transaction that waits for nothing (`initial_zero_timelock_sequence`): 0, and 50. */
export const SPARK_ZERO_SEQUENCES: Readonly<SparkRefundSequences> = Object.freeze({ cpfp: 0, direct: 50 });

/**
 * The timelock of a sequence as Spark writes one (`to_sequence`): the low 16 bits, a number of blocks, with or
 * without the Spark flag and with no other bit set. `undefined` for any other sequence: a disabled or time-based
 * lock, or bits the SDK never sets.
 */
export function sparkTimelock(sequence: number): number | undefined {
  const checked = checkedSequence(sequence);
  return (checked & ~(TIMELOCK_MASK | SPARK_SEQUENCE_FLAG)) === 0 ? checked & TIMELOCK_MASK : undefined;
}

/**
 * What a direct transaction pays: the value it spends less the fee of 955 sats (`DEFAULT_FEE_SATS`), or all of it
 * when it is not above the fee (`maybe_apply_fee`).
 */
export function sparkDirectValue(value: bigint): bigint {
  return value > SPARK_DIRECT_FEE_SATS ? value - SPARK_DIRECT_FEE_SATS : value;
}

/** The two node transactions a renewal builds on an output: the names of the SDK's `NodeTransactions`. */
export interface SparkNodeTxs {
  cpfp: SparkBuiltTx;
  direct: SparkBuiltTx;
}

/**
 * The node transactions that spend output 0 of `parentTx` (`create_node_txs` with `vout` 0), each with the hash its
 * signature signs. Both pay the script of the output they spend, and nothing else:
 *
 * - `cpfp` has the cpfp sequence, pays the whole value and carries the anchor;
 * - `direct` has the direct sequence and pays the value less the fee, without an anchor.
 */
export function buildSparkNodeTxs(parentTx: Uint8Array, sequences: SparkRefundSequences): SparkNodeTxs {
  const parent = sparkPrevout(parentTx);
  const { value, script } = parent;
  return {
    cpfp: buildSparkTx(parent, sequences.cpfp, { value, script }, true),
    direct: buildSparkTx(parent, sequences.direct, { value: sparkDirectValue(value), script }, false),
  };
}

/**
 * The refunds of one leaf that pay `script` (`create_refund_txs`, `create_lightning_htlc_refund_txs`), each with the
 * hash its signature signs:
 *
 * - `cpfp` spends the node transaction with the cpfp sequence, pays the whole value and carries the anchor;
 * - `direct` spends the direct transaction with the direct sequence and pays its value less the fee; a leaf without
 *   a direct transaction has none;
 * - `directFromCpfp` spends the node transaction with the direct sequence and pays its value less the fee.
 */
export function buildSparkRefunds(leaf: {
  nodeTx: Uint8Array;
  directTx?: Uint8Array;
  sequences: SparkRefundSequences;
  script: Uint8Array;
}): SparkRefundTx[] {
  const { sequences, script } = leaf;
  const node = sparkPrevout(leaf.nodeTx);
  const refunds: SparkRefundTx[] = [
    { variant: 'cpfp', ...buildSparkTx(node, sequences.cpfp, { value: node.value, script }, true) },
  ];
  if (leaf.directTx !== undefined) {
    const direct = sparkPrevout(leaf.directTx);
    refunds.push({
      variant: 'direct',
      ...buildSparkTx(direct, sequences.direct, { value: sparkDirectValue(direct.value), script }, false),
    });
  }
  refunds.push({
    variant: 'directFromCpfp',
    ...buildSparkTx(node, sequences.direct, { value: sparkDirectValue(node.value), script }, false),
  });
  return refunds;
}
