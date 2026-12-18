/**
 * THE RENEWAL RULE (README of this package, section "Renewal rule"):
 *
 *   The device signs the renewal of a leaf only when it has itself built every transaction of it and each stays with
 *   the wallet's own key; each hash once, without a confirmation of the user, in a sync or in a send of this device
 *   (also before the user confirmed it: the SDK renews the leaves of a package while it prepares it).
 *
 * The tests run the real `SparkDeviceSession` with its policy and rule; wallet-api and the SDK's signer are fakes.
 * The leaves and hashes are those of Breez SDK Spark 0.28.3 (`fixtures/spark-renewal-vectors.json`). What a dishonest
 * sync service tries with a renewal is in `spark-dishonest-server-renewal.test.ts`, the transactions themselves in
 * `spark-renewal.test.ts`.
 */
import fixture from '../fixtures/spark-renewal-vectors.json';
import live from '../fixtures/spark-renewal-live-vectors.json';
import type { WalletSparkRenewLeaf } from '@dfx.swiss/core';
import {
  buildSparkRenewal,
  parseSparkTx,
  SPARK_MAX_RENEWED_SIGHASHES,
  SPARK_RENEWAL_MAX_SIGNATURES,
  sparkClaimSequences,
  sparkTransferSequences,
} from '../../index';
import type { SparkRefundSequences } from '../../index';
import { apiError, bytesOf, frostJob, katKeys, transferLeaf } from './fake-signers';
import {
  CLAIM,
  flush,
  otherKeys,
  preparedSend,
  receiveJob,
  REFUSED,
  SEND_1,
  sendJob,
  signRequest,
  startSession,
  swapSend,
  useFakeClock,
} from './session-harness';

useFakeClock();

type Harness = Awaited<ReturnType<typeof startSession>>;
type Vector = (typeof fixture.vectors)[number];

const bytes = (hex: string) => Array.from(Buffer.from(hex, 'hex'));
const byKind = (kind: string) => fixture.vectors.filter((vector) => vector.kind === kind);
const REFUND = byKind('refund')[0];
const NODE = byKind('node')[0];
const ZERO = byKind('zero')[0];
const DECREMENT = byKind('decrement')[0];

function leafOf(vector: Vector, leafId = 'leaf-r', change: Record<string, unknown> = {}): Record<string, unknown> {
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

function sdkJobs(vector: Vector, leafId = 'leaf-r'): Record<string, unknown>[] {
  return vector.jobs.map((item) =>
    frostJob(leafId, { sighash: bytes(item.sighash), verifyingKey: bytes(vector.verifyingKey) }),
  );
}

/** A session whose signer answers the key the leaves of the vectors are held under as its own key of every leaf. */
async function start(): Promise<Harness> {
  const harness = await startSession();
  harness.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(REFUND.ownKey));
  return harness;
}

const renewal = (harness: Harness, vector: Vector, job = CLAIM, leafId = 'leaf-r') =>
  harness.renew(job, [leafOf(vector, leafId)], ...sdkJobs(vector, leafId));

/** A live vector's leaf as the receiving wallet held it: the sender's refund timelock, one step of 100 blocks lower. */
function liveLeaf(vector: (typeof live.vectors)[number]): Record<string, unknown> {
  const sender = parseSparkTx(Uint8Array.from(Buffer.from(vector.senderRefundTx, 'hex'))).inputs[0].sequence;
  const next = sparkTransferSequences(sender, false) as SparkRefundSequences;
  return {
    leafId: vector.leafId,
    nodeTx: vector.nodeTx,
    ...(vector.directTx === null ? {} : { directTx: vector.directTx }),
    refundSequence: (sparkClaimSequences(next.cpfp) as SparkRefundSequences).cpfp,
    verifyingKey: vector.verifyingKey,
    kind: vector.kind,
  };
}

describe('renewal rule: which requests are renewals', () => {
  it('signs a renewal in a sync, and in a send the user confirmed, with or without a swap', async () => {
    const harness = await start();
    expect(await renewal(harness, REFUND)).toBe('signed');
    await harness.openSwap(swapSend(SEND_1, 1000));
    expect(await renewal(harness, NODE, sendJob('s-1'), 'leaf-n')).toBe('signed');
    expect(harness.signers.sparkSigner.signFrost).toHaveBeenCalledTimes(2);
    // The signer was given the request as it came: the jobs of the renewal, and nothing of its context.
    expect(harness.signers.sparkSigner.signFrost.mock.calls[0]).toEqual([sdkJobs(REFUND)]);
    await harness.session.disconnect();
  });

  it('gives its signer the time the request has left to answer the key of a leaf, as for every call', async () => {
    const harness = await start();
    harness.signers.sparkSigner.getPublicKeyForLeaf.mockReturnValue(new Promise(() => undefined));
    // The device's own signer does not answer its key of the leaf: the request is refused, the session goes on.
    const request = signRequest({
      ...CLAIM,
      method: 'signFrost',
      request: { args: [sdkJobs(ZERO)], context: { purpose: 'renew', leaves: [leafOf(ZERO)] } },
    });
    await harness.deliver([request]);
    expect(harness.api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(11_000);
    await flush();
    expect(harness.outcome(request)).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    harness.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(ZERO.ownKey));
    expect(await renewal(harness, ZERO)).toBe('signed');
    await harness.session.disconnect();
  });

  it('asks its signer for the key of every leaf of the context, and signs the leaves of one request together', async () => {
    const harness = await start();
    const leaves = [leafOf(REFUND, 'leaf-a'), leafOf(ZERO, 'leaf-b'), leafOf(DECREMENT, 'leaf-c')];
    const jobs = [...sdkJobs(REFUND, 'leaf-a'), ...sdkJobs(ZERO, 'leaf-b'), ...sdkJobs(DECREMENT, 'leaf-c')];
    expect(await harness.renew(CLAIM, leaves, ...jobs)).toBe('signed');
    expect(harness.signers.sparkSigner.getPublicKeyForLeaf.mock.calls.map(([leaf]) => leaf)).toEqual([
      { id: 'leaf-a' },
      { id: 'leaf-b' },
      { id: 'leaf-c' },
    ]);
    // A leaf of the context whose hashes the request does not ask for costs nothing; one it asks for must be there.
    expect(
      await harness.renew(CLAIM, [leafOf(NODE, 'leaf-d'), leafOf(ZERO, 'leaf-e')], ...sdkJobs(NODE, 'leaf-d')),
    ).toBe('signed');
    expect(await harness.renew(CLAIM, [leafOf(NODE, 'leaf-f')], ...sdkJobs(ZERO, 'leaf-g'))).toBe(REFUSED);
    await harness.session.disconnect();
  });

  it('refuses a renewal in a receive and in a send this device does not know', async () => {
    const harness = await start();
    await harness.openReceive('r-1');
    expect(await renewal(harness, REFUND, receiveJob('r-1'))).toBe(REFUSED);
    expect(await renewal(harness, REFUND, sendJob('s-made-up'))).toBe(REFUSED);
    // Neither asked the signer for anything: not for a key, and not for a share.
    expect(harness.signers.sparkSigner.getPublicKeyForLeaf).not.toHaveBeenCalled();
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    expect(await renewal(harness, REFUND)).toBe('signed');
    await harness.session.disconnect();
  });

  it('signs a renewal in a send of this device the user has not confirmed yet: the SDK renews while it prepares', async () => {
    const harness = await start();
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])]);
    for (const vector of [REFUND, NODE, ZERO, DECREMENT]) {
      expect(await renewal(harness, vector, sendJob('s-1'), `leaf-${vector.kind}`)).toBe('signed');
    }
    // Only the renewal: every other request of the send waits for the user's yes, a share without a context too.
    expect(await harness.frost(sendJob('s-1'), ...sdkJobs(REFUND, 'leaf-refund'))).toBe(REFUSED);
    expect(await harness.transfer(sendJob('s-1'), [transferLeaf('leaf-p')])).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).toHaveBeenCalledTimes(4);
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('signs the zero renewal Breez SDK 0.28.3 made on a local Spark network, in a sync and before a send is confirmed', async () => {
    for (const vector of live.vectors) {
      const harness = await startSession();
      harness.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(vector.ownKey));
      const jobs = vector.jobs.map((item) =>
        frostJob(vector.leafId, { sighash: bytes(item.sighash), verifyingKey: bytes(vector.verifyingKey) }),
      );
      // The send whose package the sync service prepares: the SDK selects the leaf, finds its refund timelock at 100
      // and renews it first, all before the user sees the package.
      await harness.openSend([preparedSend(SEND_1, [transferLeaf(vector.leafId)])]);
      expect(await harness.renew(sendJob('s-1'), [liveLeaf(vector)], ...jobs)).toBe('signed');
      expect(await harness.renew(CLAIM, [liveLeaf(vector)], ...jobs)).toBe('signed');
      expect(harness.signers.sparkSigner.signFrost.mock.calls).toEqual([[jobs], [jobs]]);
      // The refunds of the renewal stay with the wallet's own key: refunds the SDK built for another key are refused.
      harness.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(vector.verifyingKey));
      expect(await harness.renew(sendJob('s-1'), [liveLeaf(vector)], ...jobs)).toBe(REFUSED);
      await harness.session.disconnect();
    }
  });

  it('refuses a request whose signer fails, and one whose answer wallet-api does not take', async () => {
    const harness = await start();
    harness.signers.sparkSigner.signFrost.mockRejectedValueOnce(new Error('the signer failed'));
    expect(await renewal(harness, REFUND)).toBe('refused: invalid-request');
    harness.api.sparkAnswerSignRequest.mockRejectedValueOnce(apiError('SparkAnswerTooLarge', 413));
    expect(await renewal(harness, ZERO, CLAIM, 'leaf-z')).toBe('refused: answer-too-large');
    // Both were given to the signer and count as one signature each: the SDK's next attempt is signed.
    expect(await renewal(harness, REFUND)).toBe('signed');
    expect(await renewal(harness, ZERO, CLAIM, 'leaf-z')).toBe('signed');
    expect(harness.signers.sparkSigner.signFrost).toHaveBeenCalledTimes(4);
    await harness.session.disconnect();
  });

  it('refuses a renewal when its own signer answers no key of the leaf: the refunds then pay no key in its place', async () => {
    const harness = await start();
    // What a dishonest sync service would ask for: the renewal with refunds to the leaf's verifying key, a key the
    // operators hold a share of, in place of the wallet's own key.
    const toVerifyingKey = buildSparkRenewal(
      leafOf(REFUND) as unknown as WalletSparkRenewLeaf,
      Uint8Array.from(Buffer.from(REFUND.verifyingKey, 'hex')),
    ).map((item) =>
      frostJob('leaf-r', { sighash: Array.from(item.sighash), verifyingKey: bytes(REFUND.verifyingKey) }),
    );
    for (const answer of [null, {}, { bytes: 'no bytes' }, { bytes: [] }]) {
      harness.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => answer);
      expect(await harness.renew(CLAIM, [leafOf(REFUND)], ...toVerifyingKey)).toBe(REFUSED);
      expect(await renewal(harness, REFUND)).toBe(REFUSED);
    }
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    harness.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(REFUND.ownKey));
    expect(await renewal(harness, REFUND)).toBe('signed');
    await harness.session.disconnect();
  });
});

describe('renewal rule: each hash a bounded number of times, for one signer', () => {
  /** Asks for the renewal until the signer has signed it as often as it may. */
  async function exhaust(harness: Harness, vector: Vector, leafId = 'leaf-r', from = 1): Promise<void> {
    for (let attempt = from; attempt <= SPARK_RENEWAL_MAX_SIGNATURES; attempt++) {
      expect(await renewal(harness, vector, CLAIM, leafId)).toBe('signed');
    }
  }

  it('signs a renewal five times, keeps the count over a failed round, and starts anew when the signer is closed', async () => {
    expect(SPARK_RENEWAL_MAX_SIGNATURES).toBe(5);
    const harness = await start();
    expect(await renewal(harness, DECREMENT)).toBe('signed');
    await harness.failRound();
    await exhaust(harness, DECREMENT, 'leaf-r', 2);
    expect(await renewal(harness, DECREMENT)).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).toHaveBeenCalledTimes(5);
    // The count is the hash's own: another leaf, and another renewal, are not touched by it.
    expect(await renewal(harness, DECREMENT, CLAIM, 'leaf-s')).toBe('signed');
    expect(await renewal(harness, ZERO)).toBe('signed');

    // A pause frees the signer: the one that follows has signed nothing.
    harness.env.show(false);
    await harness.idle();
    harness.env.show(true);
    await exhaust(harness, DECREMENT);
    expect(await renewal(harness, DECREMENT)).toBe(REFUSED);

    // So has the signer of a new connect, also the one of another key ring.
    await harness.reconnect(katKeys());
    await exhaust(harness, DECREMENT);
    expect(await renewal(harness, DECREMENT)).toBe(REFUSED);
    await harness.reconnect(otherKeys());
    harness.otherSigners.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(DECREMENT.ownKey));
    expect(await renewal(harness, DECREMENT)).toBe('signed');
    expect(harness.otherSigners.sparkSigner.signFrost).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it(`counts ${SPARK_MAX_RENEWED_SIGHASHES} hashes; beyond them the one signed longest ago is forgotten`, async () => {
    expect(SPARK_MAX_RENEWED_SIGHASHES).toBe(4096);
    const harness = await start();
    // The first leaf is signed as often as it may be.
    await exhaust(harness, DECREMENT, 'leaf-first');
    expect(await renewal(harness, DECREMENT, CLAIM, 'leaf-first')).toBe(REFUSED);
    // A decrement signs three hashes for a leaf; the hashes of a leaf are counted with its id.
    const perRequest = 48;
    const request = (round: number) => {
      const ids = Array.from({ length: perRequest }, (_, index) => `leaf-${round}-${index}`);
      return harness.renew(
        CLAIM,
        ids.map((id) => leafOf(DECREMENT, id)),
        ...ids.flatMap((id) => sdkJobs(DECREMENT, id)),
      );
    };
    const rounds = Math.ceil(SPARK_MAX_RENEWED_SIGHASHES / (perRequest * 3));
    for (let round = 0; round < rounds; round++) {
      expect(await request(round)).toBe('signed');
      if (round === 0) await exhaust(harness, DECREMENT, 'leaf-kept');
    }
    expect(rounds * perRequest * 3).toBeGreaterThan(SPARK_MAX_RENEWED_SIGHASHES);
    // The newest are still counted: four more times, and no sixth.
    for (let attempt = 2; attempt <= SPARK_RENEWAL_MAX_SIGNATURES; attempt++) {
      expect(await request(rounds - 1)).toBe('signed');
    }
    // A leaf signed as often as it may be after the first round is within the last 4096 hashes: still refused.
    expect(await renewal(harness, DECREMENT, CLAIM, 'leaf-kept')).toBe(REFUSED);
    expect(await request(rounds - 1)).toBe(REFUSED);
    expect(await renewal(harness, DECREMENT, CLAIM, `leaf-${rounds - 1}-47`)).toBe(REFUSED);
    // The count of the very first leaf has been dropped: it is signed again.
    expect(await renewal(harness, DECREMENT, CLAIM, 'leaf-first')).toBe('signed');
    await harness.session.disconnect();
  }, 60_000);
});
