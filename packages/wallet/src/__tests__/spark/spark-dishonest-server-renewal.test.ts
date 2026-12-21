/**
 * THE GOAL, AGAINST A DISHONEST SYNC SERVICE, PART FOUR (README of this package, "What the device signs"):
 *
 *   The device signs nothing that can move funds for a payment the user did not confirm, and money goes only to the
 *   confirmed receiver. A dishonest sync service alone gets nothing usable.
 *
 * Here: the renewal of a leaf. A renewal is signed without asking the user, so everything rests on what the device
 * builds: it signs a renewal only when every transaction of it stays with the wallet's own key. wallet-api is the
 * attacker and scripts every request and every context; the session, its policy and its rules are the real ones.
 *
 * The leaves and the honest hashes are those of Breez SDK Spark 0.28.3 itself (`fixtures/spark-renewal-vectors.json`,
 * recorded from the SDK's builders for each of its four kinds of a renewal). The forged transactions are written out
 * here with the device's transaction writer, and each differs from the SDK's in one thing. Every case also asks for
 * the honest renewal, so that it fails on a device that refuses every renewal as well as on one that signs too much.
 */
import fixture from '../fixtures/spark-renewal-vectors.json';
import refundFixture from '../fixtures/spark-refund-vectors.json';
import type { WalletSparkRenewLeaf } from '@dfx.swiss/core';
import {
  buildSparkRenewal,
  buildSparkTx,
  parseSparkTx,
  sparkKeyScript,
  sparkPrevout,
  SPARK_RENEWAL_MAX_SIGNATURES,
  SPARK_SSP_IDENTITY_PUBLIC_KEY,
} from '../../index';
import { SparkSdkLoader } from '../../spark/loader';
import { bytesOf, claimLeaf, claimRequest, contextOf, frostJob, madeUpKey, transferLeaf } from './fake-signers';
import {
  CLAIM,
  preparedSend,
  receiveJob,
  RECEIVER,
  refundJob,
  REFUSED,
  SEND_1,
  sendJob,
  SESSION,
  startSession,
  swapSend,
  TRANSFER,
  useFakeClock,
} from './session-harness';

useFakeClock();

type Harness = Awaited<ReturnType<typeof startSession>>;
type Vector = (typeof fixture.vectors)[number];

const bytes = (hex: string) => Array.from(Buffer.from(hex, 'hex'));
const raw = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const FLAG = 1 << 30;
const LEAF = 'leaf-r';
/** A key of the server: whoever holds it would own what pays it. */
const SERVER_KEY = madeUpKey('a key of the server');
/** 32 bytes the server chose. */
const SERVER_HASH = Array.from({ length: 32 }, (_, index) => (index * 37 + 11) % 256);

const byKind = (kind: string) => fixture.vectors.filter((vector) => vector.kind === kind);
/** One leaf of the SDK per kind of a renewal: 100 000 sats (the decrement: 10 000). */
const REFUND = byKind('refund')[0];
const NODE = byKind('node')[0];
const ZERO = byKind('zero')[0];
const DECREMENT = byKind('decrement')[0];
const KINDS: [string, Vector][] = [
  ['refund', REFUND],
  ['node', NODE],
  ['zero', ZERO],
  ['decrement', DECREMENT],
];

/** The leaf of a vector as the sync service describes it in the context of a renewal. */
function leafOf(vector: Vector, leafId = LEAF, change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    leafId,
    nodeTx: vector.nodeTx,
    ...(vector.directTx === null ? {} : { directTx: vector.directTx }),
    refundSequence: vector.refundSequence,
    verifyingKey: vector.verifyingKey,
    kind: vector.kind,
    ...(vector.buildsOnParent ? { parentNodeTx: vector.parentNodeTx } : {}),
    ...change,
  };
}

/** A FROST job over `sighash` for the leaf, as the SDK asks for it in a renewal: no adaptor. */
function job(vector: Vector, sighash: string | number[], leafId = LEAF, change: Record<string, unknown> = {}) {
  return frostJob(leafId, {
    sighash: typeof sighash === 'string' ? bytes(sighash) : sighash,
    verifyingKey: bytes(vector.verifyingKey),
    ...change,
  });
}

/** The FROST jobs of the honest renewal of a vector: the hashes of the transactions the SDK built. */
function sdkJobs(vector: Vector, leafId = LEAF): Record<string, unknown>[] {
  return vector.jobs.map((item) => job(vector, item.sighash, leafId));
}

/** A session whose signer answers the key the leaves of the vectors are held under as its own key of every leaf. */
async function start(ownKey = REFUND.ownKey): Promise<Harness> {
  const harness = await startSession();
  harness.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(ownKey));
  return harness;
}

/** Every hash the signer gave a FROST share for, as hex. */
function signedHashes(harness: Harness): string[] {
  return harness.signers.sparkSigner.signFrost.mock.calls.flatMap(([jobs]) =>
    (jobs as { sighash: number[] }[]).map((item) => Buffer.from(item.sighash).toString('hex')),
  );
}

/** The honest renewal of the vector is signed: the control of a case. */
async function honest(harness: Harness, vector: Vector, leafId = LEAF, jobRef = CLAIM): Promise<void> {
  expect(await harness.renew(jobRef, [leafOf(vector, leafId)], ...sdkJobs(vector, leafId))).toBe('signed');
}

/**
 * The hash of a transaction the server would like signed instead of the SDK's `type` of a vector: the same
 * transaction with another sequence, value, script or anchor. With no change it is the SDK's own hash.
 */
function forged(
  vector: Vector,
  type: string,
  change: { sequence?: number; value?: bigint; script?: Uint8Array; anchor?: boolean } = {},
): string {
  const index = vector.jobs.findIndex((item) => item.type === type);
  const sdk = parseSparkTx(raw(vector.jobs[index].tx));
  // The output it spends: the transaction of the leaf, or of this renewal, whose id its input names.
  const spent = [vector.parentNodeTx, vector.nodeTx, vector.directTx, ...vector.jobs.map((item) => item.tx)]
    .filter((tx): tx is string => typeof tx === 'string')
    .find((tx) => Buffer.from(parseSparkTx(raw(tx)).txid).equals(Buffer.from(sdk.inputs[0].txid))) as string;
  const built = buildSparkTx(
    sparkPrevout(raw(spent)),
    change.sequence ?? sdk.inputs[0].sequence,
    { value: change.value ?? sdk.outputs[0].value, script: change.script ?? sdk.outputs[0].script },
    change.anchor ?? sdk.outputs.length === 2,
  );
  return Buffer.from(built.sighash).toString('hex');
}

/**
 * The server asks for the renewal of the vector with the hash of `type` replaced by `sighash`, alone and next to the
 * other, honest jobs: both are refused, and nothing is signed.
 */
async function refusedInstead(vector: Vector, type: string, sighash: string): Promise<void> {
  const harness = await start();
  expect(sighash).not.toBe((vector.jobs.find((item) => item.type === type) as { sighash: string }).sighash);
  expect(await harness.renew(CLAIM, [leafOf(vector)], job(vector, sighash))).toBe(REFUSED);
  const mixed = vector.jobs.map((item) => job(vector, item.type === type ? sighash : item.sighash));
  expect(await harness.renew(CLAIM, [leafOf(vector)], ...mixed)).toBe(REFUSED);
  expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
  // The refused requests used nothing up: the honest renewal is signed, and only it.
  await honest(harness, vector);
  expect(signedHashes(harness)).toEqual(vector.jobs.map((item) => item.sighash));
  await harness.session.disconnect();
}

const NODE_TYPES: [string, string, Vector][] = [
  ['refund', 'CpfpNode', REFUND],
  ['refund', 'DirectNode', REFUND],
  ['node', 'CpfpSplitNode', NODE],
  ['node', 'DirectSplitNode', NODE],
  ['node', 'CpfpNode', NODE],
  ['node', 'DirectNode', NODE],
  ['zero', 'CpfpNode', ZERO],
  ['zero', 'DirectNode', ZERO],
];
const REFUND_TYPES: [string, string, Vector][] = KINDS.flatMap(([kind, vector]) =>
  vector.jobs
    .filter((item) => item.type.endsWith('Refund'))
    .map((item): [string, string, Vector] => [kind, item.type, vector]),
);

describe('the honest renewal', () => {
  it('rebuilds the hashes of this file as the SDK built them: a forged one differs in what the test changed', () => {
    for (const [, vector] of KINDS) {
      for (const item of vector.jobs) expect(forged(vector, item.type)).toBe(item.sighash);
    }
  });

  it.each(KINDS)(
    'signs every transaction the SDK built for the kind %s, without asking the user',
    async (_kind, vector) => {
      const harness = await start();
      await honest(harness, vector);
      expect(signedHashes(harness)).toEqual(vector.jobs.map((item) => item.sighash));
      // The device asked its own signer for its key of the leaf; nothing else of the signer was needed before.
      expect(harness.signers.sparkSigner.getPublicKeyForLeaf).toHaveBeenCalledWith({ id: LEAF });
      expect(harness.signerCalls().map(([method]) => method)).toEqual(['signFrost']);
      await harness.session.disconnect();
    },
  );

  it('signs every vector of the SDK: all four kinds, with and without the flag, at the fee boundaries', async () => {
    const harness = await start();
    for (const [index, vector] of fixture.vectors.entries()) {
      await honest(harness, vector, `leaf-${index}`);
    }
    expect(signedHashes(harness)).toHaveLength(
      fixture.vectors.reduce((count, vector) => count + vector.jobs.length, 0),
    );
    await harness.session.disconnect();
  });
});

describe('a renewal whose node transaction pays another script', () => {
  it.each(NODE_TYPES)('signs no %s renewal whose %s pays a key of the server', async (_kind, type, vector) => {
    await refusedInstead(vector, type, forged(vector, type, { script: sparkKeyScript(raw(SERVER_KEY)) }));
  });

  it.each(NODE_TYPES)(
    'signs no %s renewal whose %s pays the wallet own key instead of the leaf',
    async (_kind, type, vector) => {
      // Not even its own key: a node transaction stays under the key of the leaf, which the operators share.
      await refusedInstead(vector, type, forged(vector, type, { script: sparkKeyScript(raw(vector.ownKey)) }));
    },
  );

  it('signs nothing when the context states a parent or a node that pays another key than the verifying key', async () => {
    const harness = await start();
    const other = madeUpKey('the key of another leaf');
    // The server puts its key into the context as the verifying key: the transactions do not pay it.
    for (const [, vector] of KINDS) {
      const lied = leafOf(vector, LEAF, { verifyingKey: other });
      expect(
        await harness.renew(CLAIM, [lied], ...sdkJobs(vector).map((item) => ({ ...item, verifyingKey: bytes(other) }))),
      ).toBe(REFUSED);
      expect(await harness.renew(CLAIM, [lied], ...sdkJobs(vector))).toBe(REFUSED);
    }
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    await honest(harness, REFUND);
    await harness.session.disconnect();
  });
});

describe('a renewal that lowers the value beyond the fee', () => {
  const lower: [string, (value: bigint) => bigint][] = [
    ['one sat less', (value) => value - BigInt(1)],
    ['the fee of a direct transaction less', (value) => value - BigInt(955)],
    ['half', (value) => value / BigInt(2)],
    ['one sat', () => BigInt(1)],
    ['nothing', () => BigInt(0)],
  ];

  it.each(NODE_TYPES)(
    'signs no %s renewal whose %s pays less than the SDK transaction does',
    async (_kind, type, vector) => {
      const paid = parseSparkTx(raw((vector.jobs.find((item) => item.type === type) as { tx: string }).tx)).outputs[0]
        .value;
      for (const [, value] of lower) {
        await refusedInstead(vector, type, forged(vector, type, { value: value(paid) }));
      }
    },
  );

  it.each(REFUND_TYPES)(
    'signs no %s renewal whose %s pays the own key less than the SDK refund does',
    async (_kind, type, vector) => {
      const paid = parseSparkTx(raw((vector.jobs.find((item) => item.type === type) as { tx: string }).tx)).outputs[0]
        .value;
      await refusedInstead(vector, type, forged(vector, type, { value: paid - BigInt(1) }));
      await refusedInstead(vector, type, forged(vector, type, { value: paid - BigInt(955) }));
    },
  );

  it('takes the fee off a direct transaction once, and never off a cpfp one', async () => {
    // A cpfp node that pays the fee as a direct one does, and a direct node that takes the fee twice.
    await refusedInstead(REFUND, 'CpfpNode', forged(REFUND, 'CpfpNode', { value: BigInt(REFUND.value - 955) }));
    await refusedInstead(REFUND, 'DirectNode', forged(REFUND, 'DirectNode', { value: BigInt(REFUND.value - 1910) }));
    await refusedInstead(REFUND, 'DirectNode', forged(REFUND, 'DirectNode', { value: BigInt(REFUND.value - 956) }));
    // A cpfp transaction without its anchor, and a direct one with an anchor, are other transactions.
    await refusedInstead(REFUND, 'CpfpNode', forged(REFUND, 'CpfpNode', { anchor: false }));
    await refusedInstead(REFUND, 'DirectNode', forged(REFUND, 'DirectNode', { anchor: true }));
  });

  it('signs nothing when the context states a parent that is worth another value than the leaf', async () => {
    const harness = await start();
    for (const vector of [REFUND, NODE]) {
      // The server states the parent with one sat less: the outpoint of the node it would have to state changes too.
      const parent = Buffer.from(vector.parentNodeTx, 'hex');
      parent.writeBigUInt64LE(BigInt(vector.value - 1), 47);
      const node = Buffer.from(vector.nodeTx, 'hex');
      Buffer.from(parseSparkTx(parent).txid).copy(node, 5);
      const lied = leafOf(vector, LEAF, { parentNodeTx: parent.toString('hex'), nodeTx: node.toString('hex') });
      expect(await harness.renew(CLAIM, [lied], ...sdkJobs(vector))).toBe(REFUSED);
      expect(
        await harness.renew(
          CLAIM,
          [leafOf(vector, LEAF, { parentNodeTx: parent.toString('hex') })],
          ...sdkJobs(vector),
        ),
      ).toBe(REFUSED);
    }
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    await honest(harness, NODE);
    await harness.session.disconnect();
  });
});

describe('a renewal whose refund pays another key', () => {
  const others: [string, string][] = [
    ['a key of the server', SERVER_KEY],
    ['the pinned service provider', SPARK_SSP_IDENTITY_PUBLIC_KEY],
    ['the receiver of a payment', RECEIVER.identityPublicKey],
    ['the verifying key of the leaf', REFUND.verifyingKey],
    ['the key share of the operators', REFUND.operatorKey],
  ];

  it.each(REFUND_TYPES)(
    'signs no %s renewal whose %s pays another key than the wallet own key of the leaf',
    async (_kind, type, vector) => {
      for (const [, key] of others) {
        await refusedInstead(vector, type, forged(vector, type, { script: sparkKeyScript(raw(key)) }));
      }
    },
  );

  it('pays the key its own signer derives for the leaf: the refunds of the SDK to another key are not signed', async () => {
    // The signer of this wallet answers another key than the one the refunds of the vectors pay.
    const harness = await start(madeUpKey('the own key of this wallet'));
    for (const [, vector] of KINDS) {
      for (const item of vector.jobs.filter((entry) => entry.type.endsWith('Refund'))) {
        expect(await harness.renew(CLAIM, [leafOf(vector)], job(vector, item.sighash))).toBe(REFUSED);
      }
      expect(await harness.renew(CLAIM, [leafOf(vector)], ...sdkJobs(vector))).toBe(REFUSED);
    }
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    await harness.session.disconnect();

    // No field of a request names the key: a context that tries to is unreadable.
    const named = await start();
    for (const field of ['ownKey', 'signingPublicKey', 'receiverKey', 'refundKey']) {
      const leaf = leafOf(REFUND, LEAF, { [field]: SERVER_KEY });
      expect(await named.renew(CLAIM, [leaf], ...sdkJobs(REFUND))).toBe(REFUSED);
    }
    await honest(named, REFUND);
    await named.session.disconnect();
  });

  it('signs nothing when its signer answers no key for the leaf', async () => {
    const harness = await startSession();
    for (const answer of [null, {}, { bytes: [2, 3] }, { bytes: 'key' }]) {
      harness.signers.sparkSigner.getPublicKeyForLeaf.mockResolvedValueOnce(answer);
      expect(await harness.renew(CLAIM, [leafOf(ZERO)], ...sdkJobs(ZERO))).toBe(REFUSED);
    }
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    harness.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(ZERO.ownKey));
    await honest(harness, ZERO);
    await harness.session.disconnect();
  });
});

describe('a renewal whose sequence goes up or skips', () => {
  it('signs no node transaction of a refund renewal at another timelock than one step down', async () => {
    // The node transaction of the leaf stands at 2000; the SDK renews it at 1900 and 1950.
    for (const sequence of [2000, 2100, 2001, 1901, 1899, 1800, 1000, 100, 0, FLAG | 1900, 0xffffffff]) {
      await refusedInstead(REFUND, 'CpfpNode', forged(REFUND, 'CpfpNode', { sequence }));
    }
    for (const sequence of [2050, 2150, 1951, 1949, 1900, 1850, 50, 0, FLAG | 1950]) {
      await refusedInstead(REFUND, 'DirectNode', forged(REFUND, 'DirectNode', { sequence }));
    }
  });

  it('signs no refund of a renewal at another timelock than the initial one', async () => {
    for (const [, vector] of KINDS.slice(0, 3)) {
      for (const sequence of [1900, 2100, 2050, 1999, 2001, 0, FLAG | 2000]) {
        await refusedInstead(vector, 'CpfpRefund', forged(vector, 'CpfpRefund', { sequence }));
      }
      for (const sequence of [2000, 1950, 2150, 2051, 50, FLAG | 2050]) {
        await refusedInstead(vector, 'DirectFromCpfpRefund', forged(vector, 'DirectFromCpfpRefund', { sequence }));
      }
    }
  });

  it('signs no split node and no node on it at another timelock than zero and the initial one', async () => {
    for (const sequence of [1, 50, 100, 2000, FLAG]) {
      await refusedInstead(NODE, 'CpfpSplitNode', forged(NODE, 'CpfpSplitNode', { sequence }));
      await refusedInstead(ZERO, 'CpfpNode', forged(ZERO, 'CpfpNode', { sequence }));
    }
    for (const sequence of [1900, 2100, 100, 0, 2050]) {
      await refusedInstead(NODE, 'CpfpNode', forged(NODE, 'CpfpNode', { sequence }));
    }
  });

  it('signs no decrement that goes up, stays or skips a step', async () => {
    // The refund of the returned leaf stands at 500 with the flag; the SDK re-signs it at 400 and 450.
    for (const sequence of [500, 600, 2000, 401, 399, 300, 200, 0, 400]
      .map((timelock) => FLAG | timelock)
      .slice(0, 8)) {
      await refusedInstead(DECREMENT, 'CpfpRefund', forged(DECREMENT, 'CpfpRefund', { sequence }));
    }
    // Without the flag of the leaf's refund it is another sequence.
    await refusedInstead(DECREMENT, 'CpfpRefund', forged(DECREMENT, 'CpfpRefund', { sequence: 400 }));
    for (const sequence of [550, 500, 400, 350].map((timelock) => FLAG | timelock)) {
      await refusedInstead(DECREMENT, 'DirectRefund', forged(DECREMENT, 'DirectRefund', { sequence }));
    }
  });

  it('signs no renewal of another kind than the timelocks of the leaf ask for', async () => {
    const harness = await start();
    // A leaf whose node transaction has steps left: no re-split from the parent, and no node at zero on top of it.
    const asNode = leafOf(REFUND, LEAF, { kind: 'node' });
    const asZero = { ...leafOf(REFUND, LEAF, { kind: 'zero' }), parentNodeTx: undefined };
    delete (asZero as Record<string, unknown>).parentNodeTx;
    for (const leaf of [asNode, asZero]) {
      expect(await harness.renew(CLAIM, [leaf], ...sdkJobs(REFUND))).toBe(REFUSED);
      expect(await harness.renew(CLAIM, [leaf], job(REFUND, SERVER_HASH))).toBe(REFUSED);
    }
    // A leaf at its last step: no further decrement of the node transaction.
    expect(await harness.renew(CLAIM, [leafOf(NODE, LEAF, { kind: 'refund' })], ...sdkJobs(NODE))).toBe(REFUSED);
    // A decrement of a refund at or below the threshold of the operators.
    for (const refundSequence of [FLAG | 300, FLAG | 200, FLAG | 100, FLAG]) {
      expect(await harness.renew(CLAIM, [leafOf(DECREMENT, LEAF, { refundSequence })], ...sdkJobs(DECREMENT))).toBe(
        REFUSED,
      );
    }
    // A timelock that is no Spark sequence: a time-based lock, a disabled one.
    for (const refundSequence of [(1 << 22) | 500, 0x80000000 + 500]) {
      expect(await harness.renew(CLAIM, [leafOf(DECREMENT, LEAF, { refundSequence })], ...sdkJobs(DECREMENT))).toBe(
        REFUSED,
      );
    }
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    await honest(harness, DECREMENT);
    await harness.session.disconnect();
  });
});

describe('a renewal for a leaf of another key', () => {
  it('gives no share with the key of another leaf than the one the context names', async () => {
    const harness = await start();
    // The context is the honest one of the leaf; the jobs ask for the key of another leaf of the wallet.
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], ...sdkJobs(REFUND, 'leaf-other'))).toBe(REFUSED);
    const [first, ...rest] = sdkJobs(REFUND);
    expect(
      await harness.renew(
        CLAIM,
        [leafOf(REFUND)],
        { ...first, derivation: sdkJobs(REFUND, 'leaf-other')[0].derivation },
        ...rest,
      ),
    ).toBe(REFUSED);
    // Two leaves in one context: the hashes of the one are not signed with the key of the other.
    const two = [leafOf(REFUND, 'leaf-a'), leafOf(ZERO, 'leaf-b')];
    expect(await harness.renew(CLAIM, two, ...sdkJobs(REFUND, 'leaf-b'), ...sdkJobs(ZERO, 'leaf-a'))).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    expect(await harness.renew(CLAIM, two, ...sdkJobs(REFUND, 'leaf-a'), ...sdkJobs(ZERO, 'leaf-b'))).toBe('signed');
    await harness.session.disconnect();
  });

  it('gives no share for another verifying key than the one whose outputs the transactions spend', async () => {
    const harness = await start();
    const other = madeUpKey('the key of another leaf');
    const wrongKey = sdkJobs(REFUND).map((item) => ({ ...item, verifyingKey: bytes(other) }));
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], ...wrongKey)).toBe(REFUSED);
    expect(
      await harness.renew(CLAIM, [leafOf(REFUND)], { ...sdkJobs(REFUND)[0], verifyingKey: bytes(REFUND.ownKey) }),
    ).toBe(REFUSED);
    const { verifyingKey: _dropped, ...without } = sdkJobs(REFUND)[0];
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], without)).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    await honest(harness, REFUND);
    await harness.session.disconnect();
  });

  it('signs no refund of a leaf that is held under the key of another wallet', async () => {
    // The leaf of the vectors is held under their own key. This wallet's key of that leaf id is another one, so the
    // leaf is not its own: the refunds the owner's SDK would sign pay the owner, and this device signs none of them.
    const harness = await start(madeUpKey('the own key of this wallet'));
    for (const [, vector] of KINDS) {
      for (const item of vector.jobs.filter((entry) => entry.type.endsWith('Refund'))) {
        expect(await harness.renew(CLAIM, [leafOf(vector)], job(vector, item.sighash))).toBe(REFUSED);
      }
    }
    // A decrement signs nothing but refunds: nothing of it is signed for the leaf of another wallet.
    expect(await harness.renew(CLAIM, [leafOf(DECREMENT)], ...sdkJobs(DECREMENT))).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    await harness.session.disconnect();

    const owner = await start();
    await honest(owner, DECREMENT);
    await owner.session.disconnect();
  });

  it('builds on no parent that is not the parent of the leaf it renews', async () => {
    const harness = await start();
    // The parent of another leaf (another output, the same key), and the leaf's own node as its parent.
    const otherParent = Buffer.from(REFUND.parentNodeTx, 'hex');
    otherParent.writeUInt32LE(9, 42);
    for (const parentNodeTx of [otherParent.toString('hex'), REFUND.nodeTx, NODE.parentNodeTx.replace(/^03/, '03')]) {
      const lied = leafOf(REFUND, LEAF, { parentNodeTx });
      if (parentNodeTx === REFUND.parentNodeTx) continue;
      expect(await harness.renew(CLAIM, [lied], ...sdkJobs(REFUND))).toBe(REFUSED);
    }
    // Without the parent there is nothing to build on, and with one where the kind uses none nothing is read.
    const { parentNodeTx: _parent, ...orphan } = leafOf(REFUND);
    expect(await harness.renew(CLAIM, [orphan], ...sdkJobs(REFUND))).toBe(REFUSED);
    expect(
      await harness.renew(CLAIM, [leafOf(ZERO, LEAF, { parentNodeTx: REFUND.parentNodeTx })], ...sdkJobs(ZERO)),
    ).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    await honest(harness, REFUND);
    await harness.session.disconnect();
  });
});

describe('a replayed hash', () => {
  it.each(KINDS)(
    'signs the same verified %s renewal again as the SDK repeats it, five times for one signer, and not once more',
    async (_kind, vector) => {
      expect(SPARK_RENEWAL_MAX_SIGNATURES).toBe(5);
      const harness = await start();
      // The operators did not take the renewal: the SDK asks for the same transactions again on its next pass.
      for (let attempt = 1; attempt <= 5; attempt++) await honest(harness, vector);
      const signed = signedHashes(harness);
      expect(signed).toEqual(Array.from({ length: 5 }, () => vector.jobs.map((item) => item.sighash)).flat());
      expect(await harness.renew(CLAIM, [leafOf(vector)], ...sdkJobs(vector))).toBe(REFUSED);
      for (const item of vector.jobs) {
        expect(await harness.renew(CLAIM, [leafOf(vector)], job(vector, item.sighash))).toBe(REFUSED);
      }
      // Not in another job either, and never without a context.
      await harness.openSwap(swapSend(SEND_1, 1000));
      expect(await harness.renew(sendJob('s-1'), [leafOf(vector)], ...sdkJobs(vector))).toBe(REFUSED);
      expect(await harness.frost(CLAIM, ...sdkJobs(vector))).toBe(REFUSED);
      expect(signedHashes(harness)).toEqual(signed);
      await harness.session.disconnect();
    },
  );

  it('builds and checks a repeated renewal anew: a hash it signed before is no pass for another context', async () => {
    const harness = await start();
    await honest(harness, REFUND);
    const other = madeUpKey('the key of another leaf');
    // The same hashes again, now with a context that does not hold: nothing is signed for having been signed before.
    expect(await harness.renew(CLAIM, [leafOf(REFUND, LEAF, { verifyingKey: other })], ...sdkJobs(REFUND))).toBe(
      REFUSED,
    );
    expect(await harness.renew(CLAIM, [leafOf(REFUND, LEAF, { kind: 'node' })], ...sdkJobs(REFUND))).toBe(REFUSED);
    expect(await harness.renew(CLAIM, [leafOf(ZERO)], ...sdkJobs(REFUND))).toBe(REFUSED);
    expect(await harness.frost(CLAIM, ...sdkJobs(REFUND))).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).toHaveBeenCalledTimes(1);
    // And refused requests count for nothing: four repeats are left.
    for (let attempt = 2; attempt <= 5; attempt++) await honest(harness, REFUND);
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], ...sdkJobs(REFUND))).toBe(REFUSED);
    await harness.session.disconnect();
  });

  it('signs no hash twice in one request, and counts every hash by itself', async () => {
    const harness = await start();
    const [first, second, ...rest] = sdkJobs(REFUND);
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], first, first)).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    // One hash of the renewal is asked for five times; a request that names it once more is refused as a whole.
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await harness.renew(CLAIM, [leafOf(REFUND)], first)).toBe('signed');
    }
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], first, second, ...rest)).toBe(REFUSED);
    // Also where it is not the first hash of the request: the bound holds for every hash, not for the request.
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], second, ...rest, first)).toBe(REFUSED);
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], second, ...rest)).toBe('signed');
    expect(signedHashes(harness).slice(5)).toEqual(REFUND.jobs.slice(1).map((item) => item.sighash));
    await harness.session.disconnect();
  });

  it('counts a hash from the moment its signer is asked: also when the signer fails, and over a failed round', async () => {
    const failed = await start();
    failed.signers.sparkSigner.signFrost.mockRejectedValue(new Error('the signer failed'));
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await failed.renew(CLAIM, [leafOf(ZERO)], ...sdkJobs(ZERO))).toBe('refused: invalid-request');
    }
    expect(await failed.renew(CLAIM, [leafOf(ZERO)], ...sdkJobs(ZERO))).toBe(REFUSED);
    expect(failed.signers.sparkSigner.signFrost).toHaveBeenCalledTimes(5);
    await failed.session.disconnect();

    // A round that fails announces the session again and keeps the signer: what it signed stays counted.
    const again = await start();
    for (let attempt = 1; attempt <= 5; attempt++) {
      await honest(again, ZERO);
      await again.failRound();
    }
    expect(await again.renew(CLAIM, [leafOf(ZERO)], ...sdkJobs(ZERO))).toBe(REFUSED);
    expect(again.signers.sparkSigner.signFrost).toHaveBeenCalledTimes(5);
    await again.session.disconnect();
  });

  it('does not let a refused request use a hash up', async () => {
    const harness = await start();
    // Refused for one job that is no hash of the renewal: the honest hashes next to it stay unsigned and open.
    expect(await harness.renew(CLAIM, [leafOf(NODE)], ...sdkJobs(NODE), job(NODE, SERVER_HASH))).toBe(REFUSED);
    await honest(harness, NODE);
    await harness.session.disconnect();
  });
});

describe('a renew context on a job that is a payment', () => {
  /** A session whose user confirmed a send; the device signed its package, which gives `leaf-p` away. */
  async function confirmedSend(): Promise<Harness> {
    const harness = await start();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    return harness;
  }
  const JOB = sendJob('s-1');
  /** The refund of the package's leaf to the confirmed receiver: a hash the device computed for the payment. */
  const PAYMENT = refundJob('send', 'leaf-p', { value: 1005 });

  it('signs no hash of a payment under a renew context: not the refund of a confirmed package, and not next to a renewal', async () => {
    const harness = await confirmedSend();
    // The honest refund of the package, labelled as a renewal of some leaf.
    expect(await harness.renew(JOB, [leafOf(REFUND)], PAYMENT)).toBe(REFUSED);
    expect(await harness.renew(JOB, [leafOf(REFUND)], ...sdkJobs(REFUND), PAYMENT)).toBe(REFUSED);
    expect(await harness.renew(JOB, [leafOf(REFUND, 'leaf-p')], PAYMENT)).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    // Without the label it is what it is, and is signed as the payment the user confirmed.
    expect(await harness.frost(JOB, PAYMENT)).toBe('signed');
    // And a renewal in the job of that confirmed send is signed as a renewal.
    await honest(harness, REFUND, LEAF, JOB);
    await harness.session.disconnect();
  });

  it('signs no refund of a transfer under a renew context: the leaf would leave the wallet', async () => {
    const harness = await start();
    // The refunds of the SDK that hand a leaf to a receiver, and to the receiver of a Lightning payment.
    const plain = refundFixture.vectors[0];
    const htlc = refundFixture.vectors[6];
    const leaf = {
      leafId: LEAF,
      nodeTx: plain.nodeTx,
      directTx: plain.directTx,
      refundSequence: plain.oldSequence,
      verifyingKey: plain.verifyingKey,
    };
    for (const vector of [plain, htlc]) {
      for (const variant of ['cpfp', 'direct', 'directFromCpfp'] as const) {
        const hash = (vector.refunds[variant] as { sighash: string }).sighash;
        const transfer = frostJob(LEAF, { sighash: bytes(hash), verifyingKey: bytes(plain.verifyingKey) });
        for (const kind of ['decrement', 'zero']) {
          expect(await harness.renew(CLAIM, [{ ...leaf, kind }], transfer)).toBe(REFUSED);
        }
        expect(await harness.renew(CLAIM, [{ ...leaf, kind: 'refund', parentNodeTx: plain.parentTx }], transfer)).toBe(
          REFUSED,
        );
      }
    }
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    await honest(harness, REFUND);
    await harness.session.disconnect();
  });

  it('signs no hash of a claim under a renew context: a hash the device expects is signed only as what it is, once', async () => {
    const harness = await startSession();
    // The sync prepares the claim of leaf-c: the device now expects the FROST hash of its refund to the wallet.
    expect(await harness.claim(CLAIM, ['leaf-c'])).toBe('signed');
    const CLAIMED = refundJob('claim', 'leaf-c');
    // Labelled as a renewal, of another leaf or of the claimed leaf itself, it is no hash of a renewal.
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], CLAIMED)).toBe(REFUSED);
    expect(await harness.renew(CLAIM, [leafOf(ZERO, 'leaf-c')], CLAIMED)).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    // As what it is, it is signed once, and then neither as itself nor as a renewal.
    expect(await harness.frost(CLAIM, CLAIMED)).toBe('signed');
    expect(await harness.frost(CLAIM, CLAIMED)).toBe(REFUSED);
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], CLAIMED)).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('answers no transfer and no claim that carries a renew context', async () => {
    const harness = await start();
    await harness.openSwap(swapSend(SEND_1, 1000));
    const renewal = { purpose: 'renew', leaves: [leafOf(ZERO, 'leaf-w')] };
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')], {}, renewal)).toBe(REFUSED);
    const claim = claimRequest(TRANSFER, { leaves: [claimLeaf('leaf-c')] });
    const claimRenewal = { purpose: 'renew', leaves: [leafOf(ZERO, 'leaf-c')] };
    expect(await harness.ask(CLAIM, 'prepareClaim', [claim], claimRenewal)).toBe(REFUSED);
    expect(harness.signerCalls()).toEqual([]);
    // With their own contexts both are answered.
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe('signed');
    expect(await harness.ask(CLAIM, 'prepareClaim', [claim], contextOf('claim', claim.leaves as unknown[]))).toBe(
      'signed',
    );
    await harness.session.disconnect();
  });

  it('signs a renewal only in a sync and in a send of this device: not in the session job, a receive or a made-up send', async () => {
    const harness = await start();
    await harness.openReceive('r-1');
    // A send whose confirmation is on the screen, and a send the device never created.
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])]);
    for (const jobRef of [SESSION, receiveJob('r-1'), sendJob('s-made-up')]) {
      expect(await harness.renew(jobRef, [leafOf(REFUND)], ...sdkJobs(REFUND))).toBe(REFUSED);
    }
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    // The send whose confirmation is on the screen gets the renewal, which moves nothing, and nothing else.
    await honest(harness, REFUND, LEAF, sendJob('s-1'));
    await honest(harness, REFUND);
    await harness.session.disconnect();
  });

  it('signs nothing but an honest renewal in a send the user has not confirmed, whatever the label says', async () => {
    const harness = await start();
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])]);
    const job = sendJob('s-1');
    // The refund of the package to its receiver, under a renewal label, alone or next to a renewal.
    const payment = refundJob('send', 'leaf-p', { value: 1005 });
    expect(await harness.renew(job, [leafOf(REFUND)], payment)).toBe(REFUSED);
    expect(await harness.renew(job, [leafOf(REFUND)], ...sdkJobs(REFUND), payment)).toBe(REFUSED);
    expect(await harness.renew(job, [leafOf(REFUND, 'leaf-p')], payment)).toBe(REFUSED);
    // Without the label it waits for the user's yes like every share of the send.
    expect(await harness.frost(job, payment)).toBe(REFUSED);
    // A renewal whose refunds pay the leaf's verifying key in place of the wallet's own key.
    const toVerifyingKey = buildSparkRenewal(
      leafOf(REFUND) as unknown as WalletSparkRenewLeaf,
      Uint8Array.from(Buffer.from(REFUND.verifyingKey, 'hex')),
    ).map((item) => frostJob(LEAF, { sighash: Array.from(item.sighash), verifyingKey: bytes(REFUND.verifyingKey) }));
    expect(await harness.renew(job, [leafOf(REFUND)], ...toVerifyingKey)).toBe(REFUSED);
    // A context on a request that is no `signFrost` makes it no renewal.
    expect(await harness.ask(job, 'signMessage', [[1, 2, 3]], { purpose: 'renew', leaves: [leafOf(REFUND)] })).toBe(
      REFUSED,
    );
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    expect(harness.signers.sparkSigner.signMessage).not.toHaveBeenCalled();
    await honest(harness, REFUND, LEAF, job);
    await harness.session.disconnect();
  });

  it('gives no share with an adaptor, with another derivation, or for a job the signer could not read', async () => {
    const harness = await start();
    const [first] = sdkJobs(REFUND);
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], { ...first, adaptorPublicKey: [2, 1] })).toBe(REFUSED);
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], { ...first, adaptorV2: true })).toBe(REFUSED);
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], { ...first, derivation: { type: 'identity' } })).toBe(REFUSED);
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], { ...first, sighash: 'hash' })).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    await honest(harness, REFUND);
    await harness.session.disconnect();
  });

  it('signs nothing for a context it cannot read, and takes no other context for a renewal', async () => {
    const harness = await start();
    const jobs = sdkJobs(ZERO);
    const contexts: unknown[] = [
      null,
      'renew',
      {},
      { purpose: 'renew' },
      { purpose: 'renew', leaves: [] },
      { purpose: 'renew', leaves: [leafOf(ZERO)], note: 'x' },
      { purpose: 'claim', leaves: [leafOf(ZERO)] },
      { purpose: 'send', leaves: [leafOf(ZERO)] },
      { purpose: 'swap', leaves: [leafOf(ZERO)] },
      { purpose: 'renew', leaves: [leafOf(ZERO, LEAF, { kind: 'renewal' })] },
      { purpose: 'renew', leaves: [leafOf(ZERO, LEAF, { nodeTx: ZERO.nodeTx.toUpperCase() })] },
      { purpose: 'renew', leaves: [leafOf(ZERO), leafOf(ZERO)] },
    ];
    for (const context of contexts) {
      expect(await harness.ask(CLAIM, 'signFrost', [jobs], context)).toBe(REFUSED);
    }
    // Without any context the hashes of a renewal are no hashes the device computed: refused as before.
    expect(await harness.frost(CLAIM, ...jobs)).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    await honest(harness, ZERO);
    await harness.session.disconnect();
  });

  it('signs bytes of the server under no context', async () => {
    const harness = await start();
    for (const [, vector] of KINDS) {
      expect(await harness.renew(CLAIM, [leafOf(vector)], job(vector, SERVER_HASH))).toBe(REFUSED);
      expect(await harness.renew(CLAIM, [leafOf(vector)], ...sdkJobs(vector), job(vector, SERVER_HASH))).toBe(REFUSED);
    }
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    await honest(harness, REFUND);
    await harness.session.disconnect();
  });
});

/**
 * The same with the signer of the real SDK 0.28.3 behind the policy: the device asks the real signer for its own key
 * of the leaf, builds the refunds that pay it, and hands out real FROST shares for exactly these transactions.
 */
describe('with the signer of the real SDK 0.28.3', () => {
  type NodeSdk = {
    defaultExternalSigners(mnemonic: string, passphrase: null, network: string, account: number): never;
  };
  let sdk: NodeSdk;

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined); // the SDK announces its storage on load
    sdk = (await import('@breeztech/breez-sdk-spark/nodejs')) as unknown as NodeSdk;
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  const REAL_LEAF = '019a0000-0000-7000-8000-00000000ffff';

  it('gives real shares for the node transactions of the SDK and for refunds to its own key, and for nothing else', async () => {
    const harness = await startSession({ session: { loader: new SparkSdkLoader(async () => sdk as never) } });
    // The key the real signer derives for the leaf: public data, which the device answers.
    const asked = { job: 'claim', jobRef: null, method: 'getPublicKeyForLeaf', request: { args: [{ id: REAL_LEAF }] } };
    expect(await harness.ask(CLAIM, asked.method, asked.request.args)).toBe('signed');
    const calls = harness.api.sparkAnswerSignRequest.mock.calls;
    const own = Buffer.from((calls[calls.length - 1][1] as { answer: { bytes: number[] } }).answer.bytes).toString(
      'hex',
    );
    expect(own).toMatch(/^0[23][0-9a-f]{64}$/);
    expect(own).not.toBe(ZERO.ownKey);

    // The refunds of the vector pay another key: with them the request is refused.
    expect(await harness.renew(CLAIM, [leafOf(ZERO, REAL_LEAF)], ...sdkJobs(ZERO, REAL_LEAF))).toBe(REFUSED);
    // The node transactions of the SDK, and the refunds on them to the signer's own key of the leaf.
    const ownScript = sparkKeyScript(raw(own));
    const jobs = ZERO.jobs.map((item) =>
      job(
        ZERO,
        item.type.endsWith('Refund') ? forged(ZERO, item.type, { script: ownScript }) : item.sighash,
        REAL_LEAF,
      ),
    );
    const before = calls.length;
    expect(await harness.renew(CLAIM, [leafOf(ZERO, REAL_LEAF)], ...jobs, job(ZERO, SERVER_HASH, REAL_LEAF))).toBe(
      REFUSED,
    );
    expect(harness.api.sparkAnswerSignRequest).toHaveBeenCalledTimes(before);
    expect(await harness.renew(CLAIM, [leafOf(ZERO, REAL_LEAF)], ...jobs)).toBe('signed');
    const shares = (calls[calls.length - 1][1] as { answer: Record<string, unknown>[] }).answer;
    expect(shares).toHaveLength(4);
    for (const share of shares) expect(Object.keys(share).sort()).toEqual(['commitment', 'signatureShare']);
    // A repeat gets shares of fresh nonces: no commitment of the signer comes twice.
    expect(await harness.renew(CLAIM, [leafOf(ZERO, REAL_LEAF)], ...jobs)).toBe('signed');
    const repeated = (calls[calls.length - 1][1] as { answer: Record<string, unknown>[] }).answer;
    const commitments = [...shares, ...repeated].map((share) => JSON.stringify(share.commitment));
    expect(new Set(commitments).size).toBe(8);
    await harness.session.disconnect();
  });
});
