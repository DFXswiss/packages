/**
 * THE GOAL, AGAINST A DISHONEST SYNC SERVICE, PART FIVE (README of this package, "What the device signs"):
 *
 *   The device signs nothing that can move funds for a payment the user did not confirm, and money goes only to the
 *   confirmed receiver. A dishonest sync service alone gets nothing usable.
 *
 * Here: the direct transaction of a leaf. The value rules of a send and of a leaf swap read the value of the leaf's
 * node transaction; the direct refund spends the leaf's direct transaction. Unless the direct transaction is the twin
 * of the node transaction (the same outpoint, the node's value less the fee, as the SDK builds both), a sync service
 * can name a made-up node transaction worth what the user confirmed next to the real direct transaction of a much
 * larger leaf, and the device signs the direct refund of that leaf. wallet-api is the attacker and scripts every
 * request; the session, its policy and its rules are the real ones, and the cases that reproduce the attack run the
 * signer of the real SDK 0.28.3.
 *
 * The leaves and hashes are those of Breez SDK Spark 0.28.3 itself (`fixtures/spark-refund-vectors.json` and
 * `fixtures/spark-renewal-vectors.json`, recorded from the SDK's builders). A forged transaction differs from the
 * SDK's in the bytes this file writes into it, and nothing else.
 */
import refundFixture from '../fixtures/spark-refund-vectors.json';
import renewalFixture from '../fixtures/spark-renewal-vectors.json';
import { encodeSparkAddress } from '../../derivation/spark-keys';
import {
  checkSparkDirectTx,
  parseSparkTx,
  sparkDirectValue,
  SPARK_DIRECT_FEE_SATS,
  SparkSighashError,
} from '../../index';
import { SparkSdkLoader } from '../../spark/loader';
import { bytesOf, frostJob, leafData, transferLeaf } from './fake-signers';
import {
  CLAIM,
  preparedSend,
  refundJob,
  REFUSED,
  SEND_1,
  sendJob,
  startSession,
  swapSend,
  useFakeClock,
} from './session-harness';

useFakeClock();

type Harness = Awaited<ReturnType<typeof startSession>>;
type RefundVector = (typeof refundFixture.vectors)[number];
type RenewalVector = (typeof renewalFixture.vectors)[number];

const bytes = (hex: string) => Array.from(Buffer.from(hex, 'hex'));
const raw = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const JOB = sendJob('s-1');

/** A leaf of 100 000 sats as the SDK built it, with its direct transaction, and the SDK's refunds of a transfer. */
const PLAIN = refundFixture.vectors[0];
/** The id of a transfer as the SDK makes one: its signer reads no other form. */
const TRANSFER_ID = '01a26576-a3f9-7f03-8dc2-a1264c16ddd1';
/** The receiver the user confirms: the Spark address of the key the SDK's refunds pay. */
const RECEIVER_ADDRESS = encodeSparkAddress(Buffer.from(PLAIN.receiverKey, 'hex'));

/**
 * Offsets of the fields a forgery changes in a Spark transaction without witness: version (4), one input (1), the
 * spent txid (32) and vout (4), an empty script (1), the sequence (4), the output count (1), then the value of output 0.
 */
const TXID_AT = 5;
const VOUT_AT = 37;
const VALUE_AT = 47;

/** The bytes of `hex` with the input spending another outpoint, or output 0 worth another value; nothing else. */
function rewrite(hex: string, change: { txid?: string; vout?: number; value?: number | bigint }): string {
  const tx = Buffer.from(hex, 'hex');
  const before = parseSparkTx(tx);
  expect([tx[4], tx[41]]).toEqual([1, 0]);
  expect(tx.readBigUInt64LE(VALUE_AT)).toBe(before.outputs[0].value);
  if (change.txid !== undefined) Buffer.from(change.txid, 'hex').copy(tx, TXID_AT);
  if (change.vout !== undefined) tx.writeUInt32LE(change.vout, VOUT_AT);
  if (change.value !== undefined) tx.writeBigUInt64LE(BigInt(change.value), VALUE_AT);
  const after = parseSparkTx(tx);
  expect(after.outputs.length).toBe(before.outputs.length);
  return tx.toString('hex');
}

/** Another outpoint than any leaf of this file spends. */
const OTHER_TXID = 'ee'.repeat(32);

/** The SDK's leaf as the sync service describes it in a sign context; `change` replaces fields. */
function sdkLeaf(leafId: string, change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    leafId,
    nodeTx: PLAIN.nodeTx,
    directTx: PLAIN.directTx,
    refundSequence: PLAIN.oldSequence,
    verifyingKey: PLAIN.verifyingKey,
    ...change,
  };
}

/** The FROST job of the SDK's own refund `variant` of its leaf: the hash of the transaction the SDK built. */
function sdkJob(leafId: string, variant: 'cpfp' | 'direct' | 'directFromCpfp'): Record<string, unknown> {
  const refund = PLAIN.refunds[variant] as { sighash: string };
  return frostJob(leafId, { sighash: bytes(refund.sighash), verifyingKey: bytes(PLAIN.verifyingKey) });
}

/**
 * A prepared send of `totalSats` (without a fee) to the SDK's receiver whose package gives away the leaf
 * `leafId`, described by `leaf`.
 */
function sdkSend(leafId: string, leaf: Record<string, unknown>, totalSats: number) {
  const amountSat = totalSats;
  const row = preparedSend(
    {
      ...SEND_1,
      address: RECEIVER_ADDRESS,
      receiverPublicKey: bytes(PLAIN.receiverKey),
      amountSat,
      transferId: TRANSFER_ID,
    },
    [transferLeaf(leafId)],
    { amountSats: amountSat, signContext: { purpose: 'send', leaves: [leaf] } },
  );
  return row;
}

/** Every hash the fake signer gave a FROST share for, as hex. */
function signedHashes(harness: Harness): string[] {
  return harness.signers.sparkSigner.signFrost.mock.calls.flatMap(([jobs]) =>
    (jobs as { sighash: number[] }[]).map((job) => Buffer.from(job.sighash).toString('hex')),
  );
}

/** Every pair of a node and a direct transaction the SDK built in the vectors: leaves and renewed nodes. */
const SDK_TWINS: [string, string, string][] = [
  ...refundFixture.vectors.flatMap((vector: RefundVector): [string, string, string][] => [
    ...(vector.directTx === null
      ? []
      : [[`leaf ${vector.name}`, vector.nodeTx, vector.directTx] as [string, string, string]]),
    [`renewed node ${vector.name}`, vector.renewedNode.cpfp.tx, vector.renewedNode.direct.tx],
    [`zero node ${vector.name}`, vector.zeroNode.cpfp.tx, vector.zeroNode.direct.tx],
  ]),
  ...renewalFixture.vectors
    .filter((vector: RenewalVector) => vector.directTx !== null)
    .map((vector: RenewalVector): [string, string, string] => [
      `renewal leaf ${vector.name}`,
      vector.nodeTx,
      vector.directTx as string,
    ]),
];

describe('the direct transaction is the twin of the node transaction', () => {
  it('holds for every pair the SDK built: the same outpoint, the value less the fee where it is above it', () => {
    expect(SDK_TWINS.length).toBeGreaterThan(40);
    for (const [, nodeTx, directTx] of SDK_TWINS) {
      expect(() => checkSparkDirectTx(raw(nodeTx), raw(directTx))).not.toThrow();
    }
    // The fee is the SDK's, and it is taken only above it (`maybe_apply_fee`).
    expect(SPARK_DIRECT_FEE_SATS).toBe(BigInt(955));
    expect([BigInt(956), BigInt(955), BigInt(8), BigInt(0)].map(sparkDirectValue)).toEqual([
      BigInt(1),
      BigInt(955),
      BigInt(8),
      BigInt(0),
    ]);
  });

  /** The SDK's pairs at and around the fee: 100 000, 956, 955, 500 and 8 sats. */
  const EDGES = refundFixture.vectors.filter((vector) => vector.directTx !== null);

  it.each(EDGES.map((vector) => [vector.name, vector] as [string, RefundVector]))(
    'refuses a direct transaction of another outpoint, or of another value, for the leaf %s',
    (_name, vector) => {
      const directTx = vector.directTx as string;
      const node = parseSparkTx(raw(vector.nodeTx));
      const value = node.outputs[0].value;
      const refused = (nodeTx: string, direct: string) => {
        let error: unknown;
        try {
          checkSparkDirectTx(raw(nodeTx), raw(direct));
        } catch (thrown) {
          error = thrown;
        }
        expect(error).toBeInstanceOf(SparkSighashError);
        expect(error).toMatchObject({ mismatch: 'direct-tx' });
      };
      // Another outpoint: another txid, or another output of the same transaction; the values are the SDK's.
      refused(vector.nodeTx, rewrite(directTx, { txid: OTHER_TXID }));
      refused(vector.nodeTx, rewrite(directTx, { vout: 1 }));
      refused(rewrite(vector.nodeTx, { vout: 1 }), directTx);
      // A direct transaction that spends the node transaction itself instead of what the node spends.
      refused(vector.nodeTx, rewrite(directTx, { txid: Buffer.from(node.txid).toString('hex') }));
      // Another value, by one sat either way, the whole value, and the value less the fee where none is taken.
      const twin = sparkDirectValue(value);
      for (const other of [twin + BigInt(1), twin - BigInt(1), value + BigInt(1), value - SPARK_DIRECT_FEE_SATS]) {
        if (other === twin || other < BigInt(0)) continue;
        refused(vector.nodeTx, rewrite(directTx, { value: other }));
      }
      if (value > SPARK_DIRECT_FEE_SATS) refused(vector.nodeTx, rewrite(directTx, { value }));
      // The node transaction made up to fit what a user would confirm, next to the real direct transaction.
      refused(rewrite(vector.nodeTx, { value: value + BigInt(1000) }), directTx);
    },
  );
});

describe('a confirmed send (the finding: a made-up node transaction next to the real direct transaction)', () => {
  /** The made-up node transaction: the SDK's, worth exactly the 1 005 sats the user confirmed. */
  const MADE_UP = rewrite(PLAIN.nodeTx, { value: 1005 });

  it('signs no package and gives no share over the direct refund of the real leaf of 100 000 sats', async () => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    const leaf = sdkLeaf('leaf-sdk', { nodeTx: MADE_UP });
    const { confirm, ended } = await harness.openSend([sdkSend('leaf-sdk', leaf, 1005)], () => true);
    expect(ended.error).toMatchObject({ code: 'spark-sighash-mismatch', mismatch: 'direct-tx' });
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(await harness.frost(JOB, sdkJob('leaf-sdk', 'direct'))).toBe(REFUSED);
    expect(signedHashes(harness)).toEqual([]);
    await harness.session.disconnect();
  });

  it.each([
    ['another outpoint worth the same', { txid: OTHER_TXID }],
    ['another output of the parent', { vout: 1 }],
  ])('signs no package whose node transaction spends %s as the direct transaction', async (_label, change) => {
    const harness = await startSession();
    const leaf = sdkLeaf('leaf-sdk', { nodeTx: rewrite(PLAIN.nodeTx, change) });
    const { confirm, ended } = await harness.openSend([sdkSend('leaf-sdk', leaf, 100_000)], () => true);
    expect(ended.error).toMatchObject({ code: 'spark-sighash-mismatch', mismatch: 'direct-tx' });
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });

  it('signs the honest leaf, all three refunds: the control of the cases above', async () => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    const { ended } = await harness.openSend([sdkSend('leaf-sdk', sdkLeaf('leaf-sdk'), 100_000)], () => true);
    expect(ended.error).toBeUndefined();
    const variants = ['cpfp', 'direct', 'directFromCpfp'] as const;
    expect(await harness.frost(JOB, ...variants.map((variant) => sdkJob('leaf-sdk', variant)))).toBe('signed');
    expect(signedHashes(harness)).toEqual(variants.map((variant) => PLAIN.refunds[variant].sighash));
    await harness.session.disconnect();
  });
});

describe('a confirmed leaf swap (the finding: the cap and the minimal set read only node transactions)', () => {
  /** The send of 100 000 sats to the SDK's receiver, waiting for a leaf swap of `swapSats`. */
  const swap = (swapSats: number) =>
    swapSend({ ...SEND_1, address: RECEIVER_ADDRESS, amountSat: 100_000 }, swapSats, { amountSats: 100_000 });

  /** A leaf whose node transaction is the honest one of `stated` sats and whose direct one is of `real` sats. */
  function forgedLeaf(id: string, stated: number, real: number): Record<string, unknown> {
    return { ...leafData(id, stated), directTx: (leafData(id, real) as { directTx: string }).directTx };
  }

  /** The direct refund to the service provider of the real leaf `id` of `real` sats: what the attack is after. */
  const directOfReal = (id: string, real: number) =>
    refundJob('swap', id, { variant: 'direct', leaf: leafData(id, real) });

  it.each([
    ['one leaf of 1 005 sats, really 50 000 000 (above the cap)', [[1005, 50_000_000]]],
    ['one leaf of 131 072 sats, really 1 000 000', [[131_072, 1_000_000]]],
    [
      'the minimal set of two leaves of 65 536 sats, each really 50 000 000',
      [
        [65_536, 50_000_000],
        [65_536, 50_000_000],
      ],
    ],
  ])('refuses %s, and signs no direct refund of the real leaf', async (_label, shapes) => {
    const shown = shapes.reduce((total, [stated]) => total + stated, 0);
    const harness = await startSession();
    const { confirm } = await harness.openSwap(swap(shown));
    expect(confirm).toHaveBeenCalledTimes(1);
    const ids = shapes.map((_, index) => `leaf-${index}`);
    const context = {
      purpose: 'swap',
      leaves: shapes.map(([stated, real], index) => forgedLeaf(ids[index], stated, real)),
    };
    expect(
      await harness.transfer(
        JOB,
        ids.map((id) => transferLeaf(id)),
        {},
        context,
      ),
    ).toBe(REFUSED);
    for (const [index, [, real]] of shapes.entries()) {
      expect(await harness.frost(JOB, directOfReal(ids[index], real))).toBe(REFUSED);
    }
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(signedHashes(harness)).toEqual([]);
    // The confirmation was not used up: the honest swap of the same value is signed afterwards.
    const honest = { purpose: 'swap', leaves: shapes.map(([stated], index) => leafData(ids[index], stated)) };
    expect(
      await harness.transfer(
        JOB,
        ids.map((id) => transferLeaf(id)),
        {},
        honest,
      ),
    ).toBe('signed');
    await harness.session.disconnect();
  });

  it('refuses a direct transaction of another output of the same value and script: another outpoint', async () => {
    const harness = await startSession();
    await harness.openSwap(swap(1005));
    const honest = leafData('leaf-w', 1005) as { directTx: string };
    const forged = { ...honest, directTx: rewrite(honest.directTx, { txid: OTHER_TXID }) };
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')], {}, { purpose: 'swap', leaves: [forged] })).toBe(
      REFUSED,
    );
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')], {}, { purpose: 'swap', leaves: [honest] })).toBe(
      'signed',
    );
    await harness.session.disconnect();
  });
});

describe('a claim', () => {
  it('prepares none whose direct transaction is not the twin of the node transaction', async () => {
    const harness = await startSession();
    const forged = {
      ...leafData('leaf-in', 1000),
      directTx: (leafData('leaf-in', 2000) as { directTx: string }).directTx,
    };
    expect(await harness.claim(CLAIM, ['leaf-in'], undefined, {}, { purpose: 'claim', leaves: [forged] })).toBe(
      REFUSED,
    );
    expect(harness.signers.sparkSigner.prepareClaim).not.toHaveBeenCalled();
    expect(await harness.claim(CLAIM, ['leaf-in'])).toBe('signed');
    await harness.session.disconnect();
  });
});

describe('a renewal', () => {
  const byKind = (kind: string) => renewalFixture.vectors.filter((vector) => vector.kind === kind);
  const DECREMENT = byKind('decrement')[0];
  const REFUND = byKind('refund')[0];
  const LEAF = 'leaf-r';

  function leafOf(vector: RenewalVector, change: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      leafId: LEAF,
      nodeTx: vector.nodeTx,
      ...(vector.directTx === null ? {} : { directTx: vector.directTx }),
      refundSequence: vector.refundSequence,
      verifyingKey: vector.verifyingKey,
      kind: vector.kind,
      ...(vector.buildsOnParent ? { parentNodeTx: vector.parentNodeTx } : {}),
      ...change,
    };
  }

  const jobOf = (vector: RenewalVector, type: string) =>
    frostJob(LEAF, {
      sighash: bytes((vector.jobs.find((item) => item.type === type) as { sighash: string }).sighash),
      verifyingKey: bytes(vector.verifyingKey),
    });

  async function start(vector: RenewalVector): Promise<Harness> {
    const harness = await startSession();
    harness.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(vector.ownKey));
    return harness;
  }

  it.each([
    ['a node transaction of another value', { value: 1005 }],
    ['a node transaction of another outpoint', { txid: OTHER_TXID }],
  ])('signs no direct refund of a decrement next to %s', async (_label, change) => {
    const harness = await start(DECREMENT);
    const leaf = leafOf(DECREMENT, { nodeTx: rewrite(DECREMENT.nodeTx, change) });
    expect(await harness.renew(CLAIM, [leaf], jobOf(DECREMENT, 'DirectRefund'))).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    // The honest decrement of the same leaf is signed: the control.
    expect(await harness.renew(CLAIM, [leafOf(DECREMENT)], jobOf(DECREMENT, 'DirectRefund'))).toBe('signed');
    await harness.session.disconnect();
  });

  it('signs no renewal whose leaf names the direct transaction of another leaf', async () => {
    const other = byKind('refund').find((vector) => vector.directTx !== null && vector.nodeTx !== REFUND.nodeTx);
    const harness = await start(REFUND);
    const leaf = leafOf(REFUND, { directTx: (other as RenewalVector).directTx });
    const jobs = REFUND.jobs.map((item) => jobOf(REFUND, item.type));
    expect(await harness.renew(CLAIM, [leaf], ...jobs)).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    expect(await harness.renew(CLAIM, [leafOf(REFUND)], ...jobs)).toBe('signed');
    await harness.session.disconnect();
  });
});

/**
 * The finding as it was reproduced, with the signer of the real SDK 0.28.3 behind the policy: what the device would
 * hand out is a real FROST share over the direct refund of the real leaf.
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

  const real = () => startSession({ session: { loader: new SparkSdkLoader(async () => sdk as never) } });

  it('signs no package of 1 005 sats whose leaf is the SDK leaf of 100 000, and no share over its direct refund', async () => {
    const harness = await real();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    const leaf = '019a0000-0000-7000-8000-00000000dddd';
    const row = sdkSend(leaf, sdkLeaf(leaf, { nodeTx: rewrite(PLAIN.nodeTx, { value: 1005 }) }), 1005);
    const { ended } = await harness.openSend([row], () => true);
    expect(ended.error).toMatchObject({ code: 'spark-sighash-mismatch', mismatch: 'direct-tx' });
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
    expect(await harness.frost(JOB, sdkJob(leaf, 'direct'))).toBe(REFUSED);
    expect(harness.api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('signs the honest package of the SDK leaf, and gives a real share over its direct refund', async () => {
    const harness = await real();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    const leaf = '019a0000-0000-7000-8000-00000000eeee';
    await harness.openSend([sdkSend(leaf, sdkLeaf(leaf), 100_000)], () => true);
    expect(harness.api.sparkSignSend).toHaveBeenCalledTimes(1);
    expect(await harness.frost(JOB, sdkJob(leaf, 'direct'))).toBe('signed');
    await harness.session.disconnect();
  });

  it('signs no swap of 1 005 sats whose direct transaction is that of a leaf of 50 000 000', async () => {
    const harness = await real();
    const shown = 1005;
    await harness.openSwap(
      swapSend({ ...SEND_1, address: RECEIVER_ADDRESS, amountSat: 100_000 }, shown, { amountSats: 100_000 }),
    );
    const leaf = '019a0000-0000-7000-8000-00000000ffff';
    const forged = {
      ...leafData(leaf, shown),
      directTx: (leafData(leaf, 50_000_000) as { directTx: string }).directTx,
    };
    const change = { transferId: TRANSFER_ID };
    expect(await harness.transfer(JOB, [transferLeaf(leaf)], change, { purpose: 'swap', leaves: [forged] })).toBe(
      REFUSED,
    );
    const direct = refundJob('swap', leaf, { variant: 'direct', leaf: leafData(leaf, 50_000_000) });
    expect(await harness.frost(JOB, direct)).toBe(REFUSED);
    expect(harness.api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    // The honest swap of the leaf of 1 005 sats is signed by the real signer: the control.
    const honest = { purpose: 'swap', leaves: [leafData(leaf, shown)] };
    expect(await harness.transfer(JOB, [transferLeaf(leaf)], change, honest)).toBe('signed');
    await harness.session.disconnect();
  });
});
