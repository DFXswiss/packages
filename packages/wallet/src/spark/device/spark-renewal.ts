import { decodeWalletSparkRenewContext } from '@dfx.swiss/core';
import type { WalletSparkRenewLeaf } from '@dfx.swiss/core';
import { bytesToHex, hexToBytes } from '../../util/bytes';
import {
  buildSparkNodeTxs,
  buildSparkRefunds,
  parseSparkTx,
  SPARK_INITIAL_SEQUENCES,
  SPARK_ZERO_SEQUENCES,
  sparkClaimSequences,
  sparkKeyScript,
  sparkTimelock,
  sparkTransferSequences,
} from './spark-refund-tx';
import type { SparkBuiltTx, SparkParsedTx, SparkRefundSequences, SparkRefundTx } from './spark-refund-tx';
import { checkSparkDirectTx, SparkSighashError } from './spark-sighash-rule';
import type { SparkExpectedSighash } from './spark-sighash-rule';

/**
 * The renewal rule (owner decision D of 2026-12-15; README of this package, section "Renewal rule"): **the device
 * signs the renewal of a leaf only when it has itself built every transaction of it and each of them stays with the
 * wallet's own key.** No output goes to another receiver, and the value does not change but for the fee the SDK
 * takes off a direct transaction. A renewal moves nothing, so it needs no confirmation of the user.
 *
 * Breez SDK Spark 0.28.3 renews a leaf in one of four ways (`RenewalArm`, `crates/spark/src/services/
 * timelock_manager.rs`, commit `a2732768`), each a single `signFrost` call. The device builds the transactions of the
 * kind the request's context names, byte for byte as the SDK does, from the bytes of the leaf and of its parent:
 *
 * | Kind        | Node transactions the device builds                                                  | Refunds, each paying the wallet's own key of the leaf |
 * | ----------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------- |
 * | `refund`    | node and direct node on output 0 of the parent, one step of 100 blocks lower         | cpfp, direct, direct-from-cpfp at 2000 and 2050       |
 * | `node`      | split node and direct split node on the parent at 0 and 50; node and direct node on  | cpfp, direct, direct-from-cpfp at 2000 and 2050       |
 * |             | the split node at 2000 and 2050                                                      |                                                       |
 * | `zero`      | node and direct node on output 0 of the leaf's own node transaction, at 0 and 50     | cpfp and direct-from-cpfp at 2000 and 2050            |
 * | `decrement` | none: the node transactions stay                                                     | the refunds on them, one step of 100 blocks lower     |
 *
 * Every node transaction pays the script of the output it spends, and that script must be the taproot script of the
 * leaf's verifying key; a cpfp transaction pays the whole value, a direct one the value less 955 sats. Every refund
 * pays the taproot script of the key the device's own signer derives for the leaf id. `spark-renewal-vectors.json`
 * holds the transactions and hashes of the SDK for every kind; `spark-renewal.test.ts` compares every byte.
 */

/** The transactions of a renewal by the names of the SDK's signing jobs (`SigningJobType`). */
export type SparkRenewalJob =
  | 'CpfpSplitNode'
  | 'DirectSplitNode'
  | 'CpfpNode'
  | 'DirectNode'
  | 'CpfpRefund'
  | 'DirectRefund'
  | 'DirectFromCpfpRefund';

/** One transaction of a renewal the device built, and the hash a key-path signature of its input signs. */
export interface SparkRenewalTx extends SparkBuiltTx {
  job: SparkRenewalJob;
}

/** A node transaction's timelock at or below which the SDK re-splits the leaf from its parent (`needs_node_tx_renewed`). */
export const SPARK_NODE_RENEWAL_TIMELOCK = 100;
/**
 * The refund timelock a returned leaf must be above for the decrement (`OPERATOR_RENEW_TIMELOCK_THRESHOLD`): at or
 * below it the operators refuse a decrement, and the SDK takes one of the other kinds.
 */
export const SPARK_DECREMENT_MIN_TIMELOCK = 300;

const REFUND_JOBS: Readonly<Record<SparkRefundTx['variant'], SparkRenewalJob>> = {
  cpfp: 'CpfpRefund',
  direct: 'DirectRefund',
  directFromCpfp: 'DirectFromCpfpRefund',
};

function refundJobs(refunds: SparkRefundTx[]): SparkRenewalTx[] {
  return refunds.map(({ variant, tx, sighash }) => ({ job: REFUND_JOBS[variant], tx, sighash }));
}

/** A transaction of a leaf read from its bytes: exactly one input, and an output 0 that pays `script`. */
function leafTx(bytes: Uint8Array, script: string): SparkParsedTx {
  let parsed: SparkParsedTx;
  try {
    parsed = parseSparkTx(bytes);
  } catch {
    throw new SparkSighashError('transaction');
  }
  if (parsed.inputs.length !== 1 || parsed.outputs.length === 0) throw new SparkSighashError('transaction');
  if (bytesToHex(parsed.outputs[0].script) !== script) throw new SparkSighashError('leaf-script');
  return parsed;
}

/** The timelock of a sequence of the leaf, or `sequence` for one that is no Spark sequence. */
function timelockOf(sequence: number): number {
  const timelock = sparkTimelock(sequence);
  if (timelock === undefined) throw new SparkSighashError('sequence');
  return timelock;
}

/**
 * Builds the transactions of the renewal of one leaf, in the order the SDK signs them, each with the hash its
 * signature signs. `ownKey` is the wallet's own public key of the leaf, which the caller asked its own signer for; it
 * is never taken from a request. Checked before anything is built, from the bytes alone:
 *
 * - the leaf's node transaction (and its direct transaction, when the context names one) has one input and pays the
 *   taproot script of the leaf's verifying key (`transaction`, `leaf-script`), and the direct transaction is the twin
 *   of the node transaction: the same outpoint, the node's value less the fee (`direct-tx`, `checkSparkDirectTx`);
 * - for the kinds that build on the parent: the parent's node transaction has one input, its output 0 pays that same
 *   script (`leaf-script`), the leaf's node transaction spends exactly that output (`renew-parent`), and both are
 *   worth the same (`renew-value`): the renewed leaf keeps its value;
 * - the timelocks of the leaf are Spark sequences (`sequence`), and the kind is the one the SDK takes for them
 *   (`renew-kind`): `zero` only for a node transaction at 0, `node` only for one at 1 to 100, `refund` only for one
 *   above 100, `decrement` only for a refund above 300. So a node transaction's timelock only goes one step down,
 *   to 0 or back to its initial value on a new split node, as the SDK does, and a decrement never goes below the
 *   step at or under 200.
 *
 * Throws {@link SparkSighashError}; nothing is expected then, and nothing is signed.
 */
export function buildSparkRenewal(leaf: WalletSparkRenewLeaf, ownKey: Uint8Array): SparkRenewalTx[] {
  let leafScript: string;
  try {
    leafScript = bytesToHex(sparkKeyScript(hexToBytes(leaf.verifyingKey)));
  } catch {
    throw new SparkSighashError('transaction');
  }
  let script: Uint8Array;
  try {
    script = sparkKeyScript(ownKey);
  } catch {
    throw new SparkSighashError('renew-own-key');
  }

  const nodeTx = hexToBytes(leaf.nodeTx);
  const node = leafTx(nodeTx, leafScript);
  const directTx = leaf.directTx === undefined ? undefined : hexToBytes(leaf.directTx);
  if (directTx) {
    leafTx(directTx, leafScript);
    checkSparkDirectTx(nodeTx, directTx);
  }
  const nodeTimelock = timelockOf(node.inputs[0].sequence);
  const refundTimelock = timelockOf(leaf.refundSequence);

  if (leaf.kind === 'decrement') {
    // `decrement_refund_signing_jobs`: the refunds the leaf has, on its node transactions as they are, at the step
    // at or below one interval lower (`current_sequence(enforce_timelock(next_sequence(..)))`).
    if (refundTimelock <= SPARK_DECREMENT_MIN_TIMELOCK) throw new SparkSighashError('renew-kind');
    const next = sparkTransferSequences(leaf.refundSequence, false) as SparkRefundSequences;
    const sequences = sparkClaimSequences(next.cpfp) as SparkRefundSequences;
    return refundJobs(buildSparkRefunds({ nodeTx, directTx, sequences, script }));
  }

  if (leaf.kind === 'zero') {
    // `renew_zero_timelock`: a node on the leaf's own node transaction, and the refunds on it. The SDK signs no
    // direct refund here.
    if (nodeTimelock !== 0) throw new SparkSighashError('renew-kind');
    const nodes = buildSparkNodeTxs(nodeTx, SPARK_ZERO_SEQUENCES);
    return [
      { job: 'CpfpNode', ...nodes.cpfp },
      { job: 'DirectNode', ...nodes.direct },
      ...refundJobs(buildSparkRefunds({ nodeTx: nodes.cpfp.tx, sequences: SPARK_INITIAL_SEQUENCES, script })),
    ];
  }

  // The two kinds that build on the parent: the new node transaction spends the output the leaf's node transaction
  // spends today, which must be the leaf's own.
  const parentNodeTx = hexToBytes(leaf.parentNodeTx as string);
  const parent = leafTx(parentNodeTx, leafScript);
  const spent = node.inputs[0];
  if (bytesToHex(spent.txid) !== bytesToHex(parent.txid) || spent.vout !== 0) {
    throw new SparkSighashError('renew-parent');
  }
  if (parent.outputs[0].value !== node.outputs[0].value) throw new SparkSighashError('renew-value');

  const built: SparkRenewalTx[] = [];
  let base = parentNodeTx;
  let sequences: SparkRefundSequences;
  if (leaf.kind === 'node') {
    // `renew_node`: a split node on the parent at timelock 0, and the node again on that split node.
    if (nodeTimelock === 0 || nodeTimelock > SPARK_NODE_RENEWAL_TIMELOCK) throw new SparkSighashError('renew-kind');
    const split = buildSparkNodeTxs(parentNodeTx, SPARK_ZERO_SEQUENCES);
    built.push({ job: 'CpfpSplitNode', ...split.cpfp }, { job: 'DirectSplitNode', ...split.direct });
    base = split.cpfp.tx;
    sequences = SPARK_INITIAL_SEQUENCES;
  } else {
    // `renew_refund`: the node again on the parent, one step lower (`create_decremented_timelock_node_txs`).
    if (nodeTimelock <= SPARK_NODE_RENEWAL_TIMELOCK) throw new SparkSighashError('renew-kind');
    sequences = sparkTransferSequences(node.inputs[0].sequence, false) as SparkRefundSequences;
  }
  const nodes = buildSparkNodeTxs(base, sequences);
  built.push({ job: 'CpfpNode', ...nodes.cpfp }, { job: 'DirectNode', ...nodes.direct });
  const refunds = buildSparkRefunds({
    nodeTx: nodes.cpfp.tx,
    directTx: nodes.direct.tx,
    sequences: SPARK_INITIAL_SEQUENCES,
    script,
  });
  return [...built, ...refundJobs(refunds)];
}

/**
 * The hashes a `signFrost` request may sign as a renewal: those of the transactions the device builds for the leaves
 * of its context (`request.context`, untrusted and read strictly with `decodeWalletSparkRenewContext`), and no
 * other. `ownKey` answers the wallet's own public key of a leaf, from the device's own signer. Each hash belongs to
 * the leaf id its key is derived from and to the leaf's verifying key, the key of the output it spends; none is one
 * with an adaptor. Throws {@link SparkSighashError} (`context` for a context the device cannot read).
 */
export function sparkRenewalSighashes(request: {
  context: unknown;
  ownKey: (leaf: WalletSparkRenewLeaf) => Uint8Array;
}): SparkExpectedSighash[] {
  const context = decodeWalletSparkRenewContext(request.context);
  if (!context) throw new SparkSighashError('context');
  return context.leaves.flatMap((leaf) =>
    buildSparkRenewal(leaf, request.ownKey(leaf)).map((built) => ({
      leafId: leaf.leafId,
      sighash: bytesToHex(built.sighash),
      verifyingKey: leaf.verifyingKey,
      adaptor: false,
    })),
  );
}
