/**
 * THE TRANSACTIONS OF A RENEWAL (README of this package, section "Renewal rule"):
 *
 *   The device builds every transaction of a leaf renewal itself, byte for byte as Breez SDK Spark 0.28.3 does, and
 *   signs only their hashes. Every node transaction pays the script it spends, the leaf's own; every refund pays the
 *   wallet's own key of the leaf.
 *
 * The expected transactions and hashes are the SDK's own: `fixtures/spark-renewal-vectors.json` is recorded from the
 * SDK's builders at tag 0.28.3 (with a test module of the SDK, see its provenance), for each of the four kinds of a renewal, and
 * `fixtures/spark-renewal-live-vectors.json` holds two renewals of the kind `zero` the SDK made on a local Spark
 * network. The second part checks what the builder refuses, with transactions written out in the test.
 */
import { p2tr } from '@scure/btc-signer';
import type { WalletSparkRenewKind, WalletSparkRenewLeaf } from '@dfx.swiss/core';
import fixture from '../fixtures/spark-renewal-vectors.json';
import live from '../fixtures/spark-renewal-live-vectors.json';
import {
  buildSparkNodeTxs,
  buildSparkRenewal,
  parseSparkTx,
  SPARK_DECREMENT_MIN_TIMELOCK,
  SPARK_DIRECT_FEE_SATS,
  SPARK_INITIAL_SEQUENCES,
  SPARK_NODE_RENEWAL_TIMELOCK,
  SPARK_ZERO_SEQUENCES,
  sparkClaimSequences,
  sparkRenewalSighashes,
  SparkSighashError,
  sparkTimelock,
  sparkTransferSequences,
} from '../../index';
import type { SparkRefundSequences, SparkRenewalTx } from '../../index';
import { madeUpKey } from './fake-signers';

type Vector = (typeof fixture.vectors)[number];

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const bytes = (text: string) => Uint8Array.from(Buffer.from(text, 'hex'));
const FLAG = 1 << 30;
const ANCHOR = '51024e73';

/** The leaf of a vector as the sync service describes it in the context of a renewal. */
function leafOf(vector: Vector, change: Record<string, unknown> = {}): WalletSparkRenewLeaf {
  const parent = vector.buildsOnParent ? { parentNodeTx: vector.parentNodeTx } : {};
  return {
    leafId: 'leaf',
    nodeTx: vector.nodeTx,
    ...(vector.directTx === null ? {} : { directTx: vector.directTx }),
    refundSequence: vector.refundSequence,
    verifyingKey: vector.verifyingKey,
    kind: vector.kind as WalletSparkRenewKind,
    ...parent,
    ...change,
  } as WalletSparkRenewLeaf;
}

function taproot(publicKey: string): string {
  return hex(p2tr(bytes(publicKey).subarray(1)).script);
}

function mismatch(build: () => unknown): string | undefined {
  try {
    build();
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(SparkSighashError);
    return (error as SparkSighashError).mismatch;
  }
}

const KINDS: WalletSparkRenewKind[] = ['refund', 'node', 'zero', 'decrement'];
const byKind = (kind: string) => fixture.vectors.filter((vector) => vector.kind === kind);

describe('the vectors of the SDK', () => {
  it('are recorded from Breez SDK Spark 0.28.3, for each of its four kinds of a renewal', () => {
    expect(fixture.provenance).toMatchObject({ tag: '0.28.3', commit: 'a273276885f94cdc52366b9c85993648cd1d7445' });
    expect(fixture.vectors).toHaveLength(35);
    expect(KINDS.map((kind) => byKind(kind).length)).toEqual([12, 7, 6, 10]);
    // The kind is the arm the SDK itself took for the leaf (`RenewalArm::for_leaf`).
    const arms = { refund: 'Refund', node: 'Node', zero: 'ZeroTimelock', decrement: 'DecrementRefund' };
    for (const vector of fixture.vectors) {
      expect(vector.arm).toBe(arms[vector.kind as WalletSparkRenewKind]);
      expect(vector.buildsOnParent).toBe(vector.kind === 'refund' || vector.kind === 'node');
      expect(vector.needsRenewal).toBe(true);
    }
  });
});

describe('buildSparkRenewal: every transaction and every hash of the SDK', () => {
  it.each(fixture.vectors.map((vector): [string, Vector] => [vector.name, vector]))('%s', (_name, vector) => {
    const built = buildSparkRenewal(leafOf(vector), bytes(vector.ownKey));
    // A decrement re-signs the refunds the leaf has: the SDK asks for all three, or for fewer, never for others.
    const expected = vector.jobs.map((job) => [job.type, job.tx, job.sighash]);
    const all = built.map((item) => [item.job, hex(item.tx), hex(item.sighash)]);
    if (vector.kind === 'decrement') {
      for (const job of expected) expect(all).toContainEqual(job);
      expect(all.length).toBeGreaterThanOrEqual(expected.length);
    } else {
      expect(all).toEqual(expected);
    }
  });

  it.each([
    ['refund', ['CpfpNode', 'DirectNode', 'CpfpRefund', 'DirectRefund', 'DirectFromCpfpRefund']],
    [
      'node',
      [
        'CpfpSplitNode',
        'DirectSplitNode',
        'CpfpNode',
        'DirectNode',
        'CpfpRefund',
        'DirectRefund',
        'DirectFromCpfpRefund',
      ],
    ],
    ['zero', ['CpfpNode', 'DirectNode', 'CpfpRefund', 'DirectFromCpfpRefund']],
  ])('builds for the kind %s exactly the transactions the SDK signs, in its order', (kind, jobs) => {
    for (const vector of byKind(kind)) {
      expect(vector.jobs.map((job) => job.type)).toEqual(jobs);
      expect(buildSparkRenewal(leafOf(vector), bytes(vector.ownKey)).map((item) => item.job)).toEqual(jobs);
    }
  });

  it('builds for a decrement the refunds the leaf can have: on the direct transaction only when it has one', () => {
    for (const vector of byKind('decrement')) {
      const jobs = buildSparkRenewal(leafOf(vector), bytes(vector.ownKey)).map((item) => item.job);
      expect(jobs).toEqual(
        vector.directTx === null
          ? ['CpfpRefund', 'DirectFromCpfpRefund']
          : ['CpfpRefund', 'DirectRefund', 'DirectFromCpfpRefund'],
      );
    }
  });
});

describe('buildSparkRenewal: the renewals the SDK made on a local Spark network', () => {
  type Live = (typeof live.vectors)[number];
  /** The leaf as the receiving wallet held it: its refund is the sender's, one step of 100 blocks lower. */
  const liveLeaf = (vector: Live): WalletSparkRenewLeaf => {
    const sender = parseSparkTx(bytes(vector.senderRefundTx)).inputs[0].sequence;
    const claimed = sparkClaimSequences((sparkTransferSequences(sender, false) as SparkRefundSequences).cpfp);
    return {
      leafId: vector.leafId,
      nodeTx: vector.nodeTx,
      ...(vector.directTx === null ? {} : { directTx: vector.directTx }),
      refundSequence: (claimed as SparkRefundSequences).cpfp,
      verifyingKey: vector.verifyingKey,
      kind: 'zero',
    };
  };
  const txid = (tx: string | Uint8Array) => hex(parseSparkTx(typeof tx === 'string' ? bytes(tx) : tx).txid);
  const STORED = {
    CpfpNode: 'nodeTx',
    DirectNode: 'directTx',
    CpfpRefund: 'refundTx',
    DirectFromCpfpRefund: 'directFromCpfpRefundTx',
  } as const;

  it('are two renewals of the kind zero, of a leaf whose refund timelock ran down to 100, one with a direct transaction', () => {
    expect(live.vectors.map((vector) => [vector.kind, vector.directTx === null])).toEqual([
      ['zero', true],
      ['zero', false],
    ]);
    for (const vector of live.vectors) {
      const leaf = liveLeaf(vector);
      expect(leaf.refundSequence).toBe(100);
      expect(sparkTimelock(parseSparkTx(bytes(vector.nodeTx)).inputs[0].sequence)).toBe(0);
      expect(vector.jobs.map((job) => job.job)).toEqual([
        'CpfpNode',
        'DirectNode',
        'CpfpRefund',
        'DirectFromCpfpRefund',
      ]);
    }
  });

  it.each(live.vectors.map((vector): [string, Live] => [vector.name, vector]))(
    'builds every hash the SDK asked for, and the transactions it stored: %s',
    (_name, vector) => {
      const built = buildSparkRenewal(liveLeaf(vector), bytes(vector.ownKey));
      expect(built.map((item) => [item.job, hex(item.sighash)])).toEqual(
        vector.jobs.map((job) => [job.job, job.sighash]),
      );
      // The SDK stored the renewed leaf with exactly these transactions, signed: the same ids.
      for (const item of built)
        expect(txid(item.tx)).toBe(txid(vector.stored[STORED[item.job as keyof typeof STORED]]));
      // Both refunds pay the wallet's own key of the leaf, and both node transactions the leaf's script.
      for (const item of built) {
        const script = hex(parseSparkTx(item.tx).outputs[0].script);
        expect(script).toBe(taproot(item.job.endsWith('Refund') ? vector.ownKey : vector.verifyingKey));
      }
    },
  );

  it('builds other refunds for any other key: the two refunds of the SDK belong to the own key of the leaf alone', () => {
    for (const vector of live.vectors) {
      for (const key of [vector.verifyingKey, madeUpKey('another key')]) {
        const built = buildSparkRenewal(liveLeaf(vector), bytes(key)).map((item) => hex(item.sighash));
        const sdk = vector.jobs.map((job) => job.sighash);
        expect(built.slice(0, 2)).toEqual(sdk.slice(0, 2));
        expect(built.slice(2).some((hash) => sdk.includes(hash))).toBe(false);
      }
    }
  });
});

describe('buildSparkRenewal: where the value goes', () => {
  const built = (vector: Vector): (SparkRenewalTx & { parsed: ReturnType<typeof parseSparkTx> })[] =>
    buildSparkRenewal(leafOf(vector), bytes(vector.ownKey)).map((item) => ({ ...item, parsed: parseSparkTx(item.tx) }));

  it('pays every node transaction to the script of the leaf, and every refund to the own key of the leaf', () => {
    for (const vector of fixture.vectors) {
      const leafScript = taproot(vector.verifyingKey);
      const ownScript = taproot(vector.ownKey);
      for (const item of built(vector)) {
        const [first, ...rest] = item.parsed.outputs;
        expect(hex(first.script)).toBe(item.job.endsWith('Refund') ? ownScript : leafScript);
        // Besides it at most the anchor, which carries no value.
        expect(rest.map((output) => [hex(output.script), output.value])).toEqual(
          item.job.startsWith('Cpfp') ? [[ANCHOR, BigInt(0)]] : [],
        );
        expect(item.parsed.inputs).toHaveLength(1);
      }
    }
  });

  it('keeps the value: a cpfp transaction pays what it spends, a direct one 955 sats less, and nothing else leaves', () => {
    expect(SPARK_DIRECT_FEE_SATS).toBe(BigInt(955));
    const lessFee = (value: bigint) => (value > BigInt(955) ? value - BigInt(955) : value);
    for (const vector of fixture.vectors) {
      const value = BigInt(vector.value);
      const paid = Object.fromEntries(built(vector).map((item) => [item.job, item.parsed.outputs[0].value]));
      const directNode = vector.kind === 'decrement' ? lessFee(value) : paid.DirectNode;
      if (vector.kind !== 'decrement') {
        expect(paid.CpfpNode).toBe(value);
        expect(paid.DirectNode).toBe(lessFee(value));
      }
      if (vector.kind === 'node') {
        expect(paid.CpfpSplitNode).toBe(value);
        expect(paid.DirectSplitNode).toBe(lessFee(value));
      }
      expect(paid.CpfpRefund).toBe(value);
      expect(paid.DirectFromCpfpRefund).toBe(lessFee(value));
      if (paid.DirectRefund !== undefined) expect(paid.DirectRefund).toBe(lessFee(directNode));
    }
  });

  it('spends only outputs of the leaf: the parent, the split node, the node, each at output 0', () => {
    for (const vector of fixture.vectors) {
      const items = built(vector);
      const txid = (job: string) => hex((items.find((item) => item.job === job) as (typeof items)[number]).parsed.txid);
      const spends = Object.fromEntries(
        items.map((item) => [item.job, [hex(item.parsed.inputs[0].txid), item.parsed.inputs[0].vout]]),
      );
      const parent = hex(parseSparkTx(bytes(vector.parentNodeTx)).txid);
      const node = hex(parseSparkTx(bytes(vector.nodeTx)).txid);
      if (vector.kind === 'refund') {
        expect(spends.CpfpNode).toEqual([parent, 0]);
        expect(spends.DirectNode).toEqual([parent, 0]);
      }
      if (vector.kind === 'node') {
        expect(spends.CpfpSplitNode).toEqual([parent, 0]);
        expect(spends.DirectSplitNode).toEqual([parent, 0]);
        expect(spends.CpfpNode).toEqual([txid('CpfpSplitNode'), 0]);
        expect(spends.DirectNode).toEqual([txid('CpfpSplitNode'), 0]);
      }
      if (vector.kind === 'zero') {
        expect(spends.CpfpNode).toEqual([node, 0]);
        expect(spends.DirectNode).toEqual([node, 0]);
      }
      const refunded = vector.kind === 'decrement' ? node : txid('CpfpNode');
      expect(spends.CpfpRefund).toEqual([refunded, 0]);
      expect(spends.DirectFromCpfpRefund).toEqual([refunded, 0]);
      if (spends.DirectRefund) {
        const direct =
          vector.kind === 'decrement' ? hex(parseSparkTx(bytes(vector.directTx as string)).txid) : txid('DirectNode');
        expect(spends.DirectRefund).toEqual([direct, 0]);
      }
    }
  });

  it('moves the timelocks only as the SDK does: one step down, to zero, or back to the initial value', () => {
    expect(SPARK_INITIAL_SEQUENCES).toEqual({ cpfp: 2000, direct: 2050 });
    expect(SPARK_ZERO_SEQUENCES).toEqual({ cpfp: 0, direct: 50 });
    for (const vector of fixture.vectors) {
      const sequence = Object.fromEntries(built(vector).map((item) => [item.job, item.parsed.inputs[0].sequence]));
      const node = parseSparkTx(bytes(vector.nodeTx)).inputs[0].sequence;
      const flag = node & FLAG;
      if (vector.kind === 'refund') {
        // One step of 100 blocks lower than the node transaction is, with its flag; the direct one 50 above.
        expect(sequence.CpfpNode).toBe(node - 100);
        expect(sequence.DirectNode).toBe(node - 50);
        expect((sequence.CpfpNode & 0xffff) < (node & 0xffff)).toBe(true);
      }
      if (vector.kind === 'node') {
        expect([sequence.CpfpSplitNode, sequence.DirectSplitNode]).toEqual([0, 50]);
        expect([sequence.CpfpNode, sequence.DirectNode]).toEqual([2000, 2050]);
      }
      if (vector.kind === 'zero') expect([sequence.CpfpNode, sequence.DirectNode]).toEqual([0, 50]);
      if (vector.kind === 'decrement') {
        // The step at or below one interval lower than the refund is, with its flag.
        const refund = vector.refundSequence & 0xffff;
        const next = refund - 100 - ((refund - 100) % 100);
        expect(sequence.CpfpRefund).toBe((vector.refundSequence & FLAG) | next);
        expect(sequence.DirectFromCpfpRefund).toBe((vector.refundSequence & FLAG) | (next + 50));
        expect(next).toBeLessThan(refund);
        expect(next).toBeGreaterThanOrEqual(SPARK_DECREMENT_MIN_TIMELOCK - 100);
      } else {
        expect([sequence.CpfpRefund, sequence.DirectFromCpfpRefund]).toEqual([2000, 2050]);
        expect(flag === 0 || flag === FLAG).toBe(true);
      }
    }
  });
});

describe('buildSparkRenewal: what it refuses', () => {
  const REFUND = byKind('refund')[0];
  const NODE = byKind('node')[0];
  const ZERO = byKind('zero')[0];
  const DECREMENT = byKind('decrement')[0];
  const own = (vector: Vector) => bytes(vector.ownKey);
  const refused = (vector: Vector, change: Record<string, unknown>, key = own(vector)) =>
    mismatch(() => buildSparkRenewal(leafOf(vector, change), key));

  /** `tx` with the sequence of its one input replaced. */
  function withSequence(tx: string, sequence: number): string {
    const raw = Buffer.from(tx, 'hex');
    // version (4), input count (1), outpoint (36), script length (1), then the sequence.
    raw.writeUInt32LE(sequence >>> 0, 42);
    return raw.toString('hex');
  }

  /** `tx` with the value of its output 0 replaced. */
  function withValue(tx: string, value: number): string {
    const raw = Buffer.from(tx, 'hex');
    raw.writeBigUInt64LE(BigInt(value), 47);
    return raw.toString('hex');
  }

  /** `tx` with the script of its output 0 replaced by the taproot script of `publicKey`. */
  function withScript(tx: string, publicKey: string): string {
    const raw = Buffer.from(tx, 'hex');
    Buffer.from(taproot(publicKey), 'hex').copy(raw, 56);
    return raw.toString('hex');
  }

  it('reads the helpers of this test right: the bytes it changes are the sequence, the value and the script', () => {
    const parsed = parseSparkTx(bytes(withScript(withValue(withSequence(REFUND.nodeTx, 1234), 4321), REFUND.ownKey)));
    expect(parsed.inputs[0].sequence).toBe(1234);
    expect(parsed.outputs[0].value).toBe(BigInt(4321));
    expect(hex(parsed.outputs[0].script)).toBe(taproot(REFUND.ownKey));
  });

  it('builds nothing for a leaf whose transactions are not those of the verifying key', () => {
    const other = madeUpKey('another leaf');
    for (const vector of [REFUND, NODE, ZERO, DECREMENT]) {
      // Another verifying key than the one the node transaction pays.
      expect(refused(vector, { verifyingKey: other })).toBe('leaf-script');
      // A node transaction, or a direct transaction, that pays another key.
      expect(refused(vector, { nodeTx: withScript(vector.nodeTx, other) })).toBe('leaf-script');
      expect(refused(vector, { directTx: withScript(vector.directTx as string, other) })).toBe('leaf-script');
      // Bytes that are no transaction of a leaf, and a verifying key that is no point of the curve.
      expect(refused(vector, { nodeTx: '00' })).toBe('transaction');
      expect(refused(vector, { directTx: `${vector.nodeTx}00` })).toBe('transaction');
      expect(refused(vector, { verifyingKey: `02${'00'.repeat(32)}` })).toBe('transaction');
    }
    // A transaction with two inputs, and one without an output.
    const twoInputs = `0300000002${'11'.repeat(36)}0000000000${'22'.repeat(36)}000000000000${'00'.repeat(4)}`;
    expect(refused(ZERO, { nodeTx: twoInputs })).toBe('transaction');
    expect(refused(ZERO, { nodeTx: `0300000001${'11'.repeat(36)}00000000000000000000` })).toBe('transaction');
  });

  /** `tx` with a second input after its first one: the same transaction's output 1. */
  function withSecondInput(tx: string): string {
    const raw = Buffer.from(tx, 'hex');
    const second = Buffer.from(raw.subarray(5, 46));
    second.writeUInt32LE(1, 32);
    return Buffer.concat([raw.subarray(0, 4), Buffer.of(2), raw.subarray(5, 46), second, raw.subarray(46)]).toString(
      'hex',
    );
  }

  /** `tx` with one output per key, each worth what its output 0 is worth and paying the taproot script of the key. */
  function withOutputs(tx: string, keys: string[]): string {
    const raw = Buffer.from(tx, 'hex');
    const value = raw.subarray(47, 55);
    const outputs = keys.map((key) => Buffer.concat([value, Buffer.of(34), Buffer.from(taproot(key), 'hex')]));
    return Buffer.concat([
      raw.subarray(0, 46),
      Buffer.of(keys.length),
      ...outputs,
      raw.subarray(raw.length - 4),
    ]).toString('hex');
  }

  it('builds nothing from a leaf transaction with a second input, or whose output 0 is not the leaf, whatever else it pays', () => {
    const other = madeUpKey('another leaf');
    // The helpers change only what they name.
    const twice = parseSparkTx(bytes(withSecondInput(REFUND.nodeTx)));
    expect(twice.inputs.map((input) => input.vout)).toEqual([0, 1]);
    expect(hex(twice.outputs[0].script)).toBe(taproot(REFUND.verifyingKey));
    const paid = parseSparkTx(bytes(withOutputs(REFUND.nodeTx, [other, REFUND.verifyingKey])));
    expect(paid.inputs).toEqual(parseSparkTx(bytes(REFUND.nodeTx)).inputs);
    expect(paid.outputs.map((output) => [hex(output.script), output.value])).toEqual([
      [taproot(other), BigInt(REFUND.value)],
      [taproot(REFUND.verifyingKey), BigInt(REFUND.value)],
    ]);
    for (const vector of [REFUND, NODE, ZERO, DECREMENT]) {
      // A second input next to the leaf's own: refused, though output 0 pays the leaf.
      expect(refused(vector, { nodeTx: withSecondInput(vector.nodeTx) })).toBe('transaction');
      expect(refused(vector, { directTx: withSecondInput(vector.directTx as string) })).toBe('transaction');
      // Output 0 pays another key and output 1 the leaf's: output 0 is the one a renewal spends.
      expect(refused(vector, { nodeTx: withOutputs(vector.nodeTx, [other, vector.verifyingKey]) })).toBe('leaf-script');
      expect(refused(vector, { directTx: withOutputs(vector.directTx as string, [other, vector.verifyingKey]) })).toBe(
        'leaf-script',
      );
    }
    for (const vector of [REFUND, NODE]) {
      expect(refused(vector, { parentNodeTx: withSecondInput(vector.parentNodeTx) })).toBe('transaction');
      expect(refused(vector, { parentNodeTx: withOutputs(vector.parentNodeTx, [other, vector.verifyingKey]) })).toBe(
        'leaf-script',
      );
    }
  });

  it('builds nothing on a parent that is not the parent of the leaf, or not the leaf own output', () => {
    const other = madeUpKey('another leaf');
    for (const vector of [REFUND, NODE]) {
      // The parent of another leaf: its output 0 pays another key.
      expect(refused(vector, { parentNodeTx: withScript(vector.parentNodeTx, other) })).toBe('leaf-script');
      // A transaction that pays the leaf's key and is not the one the node transaction spends.
      expect(refused(vector, { parentNodeTx: withSequence(vector.parentNodeTx, 7) })).toBe('renew-parent');
      expect(refused(vector, { parentNodeTx: vector.nodeTx })).toBe('renew-parent');
      // The node transaction spends another output than 0 of the parent.
      const raw = Buffer.from(vector.nodeTx, 'hex');
      raw.writeUInt32LE(1, 37);
      // Its direct transaction spends the same output, as the twin must: only the parent tells them apart.
      const direct = Buffer.from(vector.directTx as string, 'hex');
      direct.writeUInt32LE(1, 37);
      expect(refused(vector, { nodeTx: raw.toString('hex'), directTx: direct.toString('hex') })).toBe('renew-parent');
      expect(refused(vector, { nodeTx: raw.toString('hex') })).toBe('direct-tx');
      expect(refused(vector, { parentNodeTx: '00' })).toBe('transaction');
    }
  });

  it('builds nothing that would change the value of the leaf: the parent is worth what the node pays', () => {
    for (const vector of [REFUND, NODE]) {
      const value = vector.value;
      // The parent as it would have to be for a node of another value: the outpoint changes with it.
      for (const other of [value + 1, value - 1, value - 955, value * 2]) {
        const parent = withValue(vector.parentNodeTx, other);
        const txid = parseSparkTx(bytes(parent)).txid;
        const node = Buffer.from(vector.nodeTx, 'hex');
        Buffer.from(txid).copy(node, 5);
        // The direct transaction as its twin: the same outpoint, and the node's value less the fee.
        const direct = Buffer.from(vector.directTx as string, 'hex');
        Buffer.from(txid).copy(direct, 5);
        const twin = (sats: number) => withValue(direct.toString('hex'), sats > 955 ? sats - 955 : sats);
        expect(refused(vector, { parentNodeTx: parent, nodeTx: node.toString('hex'), directTx: twin(value) })).toBe(
          'renew-value',
        );
        expect(
          refused(vector, {
            parentNodeTx: parent,
            nodeTx: withValue(node.toString('hex'), other),
            directTx: twin(other),
          }),
        ).toBeUndefined();
      }
    }
  });

  it('builds a renewal only of the kind the SDK takes for the timelocks of the leaf', () => {
    expect(SPARK_NODE_RENEWAL_TIMELOCK).toBe(100);
    expect(SPARK_DECREMENT_MIN_TIMELOCK).toBe(300);
    const kindAt = (kind: WalletSparkRenewKind, node: number) =>
      refused(REFUND, {
        kind,
        nodeTx: withSequence(REFUND.nodeTx, node),
        ...(kind === 'zero' ? { parentNodeTx: undefined } : {}),
      });
    for (const flag of [0, FLAG]) {
      // `refund`: the node transaction has a step left above the last one.
      expect(kindAt('refund', flag | 2000)).toBeUndefined();
      expect(kindAt('refund', flag | 101)).toBeUndefined();
      expect(kindAt('refund', flag | 100)).toBe('renew-kind');
      expect(kindAt('refund', flag | 1)).toBe('renew-kind');
      expect(kindAt('refund', flag)).toBe('renew-kind');
      // `node`: at 1 to 100.
      expect(kindAt('node', flag | 100)).toBeUndefined();
      expect(kindAt('node', flag | 1)).toBeUndefined();
      expect(kindAt('node', flag | 101)).toBe('renew-kind');
      expect(kindAt('node', flag | 2000)).toBe('renew-kind');
      expect(kindAt('node', flag)).toBe('renew-kind');
      // `zero`: at 0 only.
      expect(kindAt('zero', flag)).toBeUndefined();
      expect(kindAt('zero', flag | 1)).toBe('renew-kind');
      expect(kindAt('zero', flag | 100)).toBe('renew-kind');
      expect(kindAt('zero', flag | 2000)).toBe('renew-kind');
      // `decrement`: a refund above 300, whatever the node transaction's timelock.
      const decrement = (refundSequence: number) => refused(DECREMENT, { refundSequence });
      expect(decrement(flag | 301)).toBeUndefined();
      expect(decrement(flag | 2000)).toBeUndefined();
      expect(decrement(flag | 300)).toBe('renew-kind');
      expect(decrement(flag | 100)).toBe('renew-kind');
      expect(decrement(flag)).toBe('renew-kind');
    }
  });

  it('builds nothing from a timelock that is no Spark sequence', () => {
    for (const sequence of [1 << 22, (1 << 22) | 500, 0x80000000, 0xffffffff, (1 << 16) | 500, (1 << 29) | 500]) {
      expect(sparkTimelock(sequence)).toBeUndefined();
      expect(refused(REFUND, { nodeTx: withSequence(REFUND.nodeTx, sequence) })).toBe('sequence');
      expect(refused(ZERO, { nodeTx: withSequence(ZERO.nodeTx, sequence) })).toBe('sequence');
      for (const vector of [REFUND, NODE, ZERO, DECREMENT])
        expect(refused(vector, { refundSequence: sequence })).toBe('sequence');
    }
    expect(sparkTimelock(FLAG | 500)).toBe(500);
    expect(sparkTimelock(65535)).toBe(65535);
    expect(sparkTimelock(0)).toBe(0);
  });

  it('builds nothing without an own key of the leaf, and pays the key it is given', () => {
    for (const vector of [REFUND, NODE, ZERO, DECREMENT]) {
      expect(refused(vector, {}, new Uint8Array(0))).toBe('renew-own-key');
      expect(refused(vector, {}, bytes(`02${'00'.repeat(32)}`))).toBe('renew-own-key');
      expect(refused(vector, {}, bytes(vector.ownKey).subarray(1))).toBe('renew-own-key');
      // With another own key the refunds are other transactions: no hash of the SDK's refunds is among them.
      const other = madeUpKey('another wallet');
      const hashes = buildSparkRenewal(leafOf(vector), bytes(other)).map((item) => [item.job, hex(item.sighash)]);
      for (const job of vector.jobs) {
        if (job.type.endsWith('Refund')) expect(hashes).not.toContainEqual([job.type, job.sighash]);
        else expect(hashes).toContainEqual([job.type, job.sighash]);
      }
    }
  });
});

describe('buildSparkNodeTxs', () => {
  it('builds the node transactions of the SDK on the parent: the same script, the value, and for the direct one the fee', () => {
    const vector = byKind('refund')[0];
    const { cpfp, direct } = buildSparkNodeTxs(bytes(vector.parentNodeTx), { cpfp: 1900, direct: 1950 });
    expect([hex(cpfp.tx), hex(cpfp.sighash)]).toEqual([vector.jobs[0].tx, vector.jobs[0].sighash]);
    expect([hex(direct.tx), hex(direct.sighash)]).toEqual([vector.jobs[1].tx, vector.jobs[1].sighash]);
    expect(() => buildSparkNodeTxs(bytes('00'), SPARK_ZERO_SEQUENCES)).toThrow();
  });
});

describe('sparkRenewalSighashes', () => {
  const vectors = [byKind('refund')[0], byKind('node')[1], byKind('zero')[0], byKind('decrement')[0]];
  const context = (leaves: unknown[]) => ({ purpose: 'renew', leaves });

  it('answers the hashes of every leaf of the context, each for its leaf id and its verifying key, none with an adaptor', () => {
    const leaves = vectors.map((vector, index) => leafOf(vector, { leafId: `leaf-${index}` }));
    const keys = new Map(leaves.map((leaf, index) => [leaf.leafId, bytes(vectors[index].ownKey)]));
    const asked: string[] = [];
    const expected = sparkRenewalSighashes({
      context: context(leaves),
      ownKey: (leaf) => {
        asked.push(leaf.leafId);
        return keys.get(leaf.leafId) as Uint8Array;
      },
    });
    expect(asked).toEqual(['leaf-0', 'leaf-1', 'leaf-2', 'leaf-3']);
    expect(expected.every((entry) => entry.adaptor === false)).toBe(true);
    vectors.forEach((vector, index) => {
      const own = expected.filter((entry) => entry.leafId === `leaf-${index}`);
      expect(own.map((entry) => entry.verifyingKey)).toEqual(own.map(() => vector.verifyingKey));
      for (const job of vector.jobs) expect(own.map((entry) => entry.sighash)).toContain(job.sighash);
    });
    expect(expected).toHaveLength(5 + 7 + 4 + 3);
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['the context of a claim', { purpose: 'claim', leaves: [{ ...leafOf(byKind('zero')[0]), kind: undefined }] }],
    [
      'a context of the purpose send with the leaves of a renewal',
      { purpose: 'send', leaves: [leafOf(byKind('zero')[0])] },
    ],
    ['a renewal without leaves', { purpose: 'renew', leaves: [] }],
    [
      'a leaf of a kind that builds on the parent, without the parent',
      context([{ ...leafOf(byKind('zero')[0]), kind: 'refund' }]),
    ],
    ['a leaf with a parent it does not build on', context([{ ...leafOf(byKind('refund')[0]), kind: 'zero' }])],
    ['an unknown field', { ...context([leafOf(byKind('zero')[0])]), job: 'claim' }],
  ])('reads no hashes from %s', (_label, value) => {
    const ownKey = jest.fn(() => bytes(byKind('zero')[0].ownKey));
    expect(mismatch(() => sparkRenewalSighashes({ context: value, ownKey }))).toBe('context');
    expect(ownKey).not.toHaveBeenCalled();
  });

  it('answers nothing when one leaf of several cannot be built', () => {
    const good = leafOf(byKind('zero')[0], { leafId: 'good' });
    const bad = leafOf(byKind('zero')[0], { leafId: 'bad', verifyingKey: madeUpKey('another leaf') });
    const ownKey = () => bytes(byKind('zero')[0].ownKey);
    expect(mismatch(() => sparkRenewalSighashes({ context: context([good, bad]), ownKey }))).toBe('leaf-script');
    expect(mismatch(() => sparkRenewalSighashes({ context: context([bad, good]), ownKey }))).toBe('leaf-script');
    expect(sparkRenewalSighashes({ context: context([good]), ownKey })).toHaveLength(4);
  });
});
