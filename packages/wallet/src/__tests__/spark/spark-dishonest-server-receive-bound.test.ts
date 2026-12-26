/**
 * THE PREIMAGES OF A RECEIVE, AGAINST A DISHONEST SYNC SERVICE (README of this package, "Receiving"):
 *
 *   One receive the user started gets a bounded number of preimages: the device's signer is asked for the preimage
 *   shares of a receive (`prepareLightningReceive`) at most `SPARK_MAX_RECEIVE_PREPARATIONS` times, counted before
 *   each call, whatever the signer then answers.
 *
 * Each call makes a fresh preimage on the device and sends its shares to the operators, and each answered payment
 * hash is kept for the receive. Without a bound a sync service could ask any number of times for one receive the
 * user started. wallet-api is the attacker and scripts every request; the session and its policy are the real ones,
 * and one case runs the signer of the real SDK 0.28.3.
 */
import { decideSignRequest, SPARK_MAX_RECEIVE_PREPARATIONS } from '../../index';
import type { WalletSparkCreateReceiveRequest } from '@dfx.swiss/core';
import { SparkSdkLoader } from '../../spark/loader';
import { invoiceFor } from './bolt11-vectors';
import { OPERATOR_RECIPIENTS, OPERATOR_THRESHOLD } from './fake-signers';
import {
  flush,
  receiveJob,
  receiveRow,
  REFUSED,
  sendJob,
  signRequest,
  startSession,
  useFakeClock,
} from './session-harness';

useFakeClock();

type Harness = Awaited<ReturnType<typeof startSession>>;

const BOLT11: WalletSparkCreateReceiveRequest = { method: 'bolt11', amountSats: 1000 };
const PREPARE = [{ operatorRecipients: OPERATOR_RECIPIENTS, threshold: OPERATOR_THRESHOLD }];

/** The payment hash of the `index`-th preparation the fake signer answers: a fresh one each time. */
const hashOf = (index: number) => index.toString(16).padStart(2, '0').repeat(32);

/** A session whose fake signer answers each preparation with a fresh payment hash, as the SDK's signer does. */
async function start(): Promise<Harness> {
  const harness = await startSession();
  let calls = 0;
  harness.signers.sparkSigner.prepareLightningReceive.mockImplementation(async () => ({
    paymentHash: Array.from(Buffer.from(hashOf(++calls), 'hex')),
    operatorPreimagePackages: [],
  }));
  return harness;
}

/**
 * The user starts the BOLT11 receive `id`; wallet-api stores it and answers it as not ready until `ready` is called
 * with the invoice it then shows. Returns that function and the promise of the receive (its rejection caught).
 */
async function startReceive(harness: Harness, id: string) {
  harness.api.sparkCreateReceive.mockResolvedValueOnce(receiveRow(id, { status: 'requested', paymentRequest: null }));
  harness.api.sparkReceive.mockImplementation(async (rowId: string) =>
    receiveRow(rowId, { status: 'requested', paymentRequest: null }),
  );
  const receiving = harness.session.receive(BOLT11).then(
    (row) => row,
    (error: unknown) => error,
  );
  await flush();
  const ready = async (paymentRequest: string) => {
    harness.api.sparkReceive.mockImplementation(async (rowId: string) => receiveRow(rowId, { paymentRequest }));
    await jest.advanceTimersByTimeAsync(1_000);
    return receiving;
  };
  return { ready, receiving };
}

const prepared = (harness: Harness) => harness.signers.sparkSigner.prepareLightningReceive.mock.calls.length;

describe('one receive the user started', () => {
  it('gets the preimage shares of at most three preparations, not 200 (the finding)', async () => {
    const harness = await start();
    const { ready } = await startReceive(harness, 'r-1');
    const outcomes: string[] = [];
    for (let index = 0; index < 200; index++) outcomes.push(await harness.lightningReceive(receiveJob('r-1')));
    expect(prepared(harness)).toBe(3);
    expect(outcomes.slice(0, 3)).toEqual(['signed', 'signed', 'signed']);
    expect(outcomes.slice(3)).toEqual(Array(197).fill(REFUSED));
    // The invoice of one of the three hashes is this wallet's own.
    expect(await ready(invoiceFor(hashOf(3)))).toMatchObject({ id: 'r-1', paymentRequest: invoiceFor(hashOf(3)) });
    await harness.session.disconnect();
  });

  it('gets no more of them when the server asks in one poll', async () => {
    const harness = await start();
    const { ready } = await startReceive(harness, 'r-1');
    const requests = Array.from({ length: 50 }, () =>
      signRequest({ ...receiveJob('r-1'), method: 'prepareLightningReceive', request: { args: PREPARE } }),
    );
    await harness.deliver(requests);
    expect(requests.map(harness.outcome)).toEqual([
      ...Array(SPARK_MAX_RECEIVE_PREPARATIONS).fill('signed'),
      ...Array(50 - SPARK_MAX_RECEIVE_PREPARATIONS).fill(REFUSED),
    ]);
    expect(prepared(harness)).toBe(3);
    // A hash the signer never answered is no hash of this receive.
    expect(await ready(invoiceFor(hashOf(4)))).toMatchObject({
      code: 'spark-receive-mismatch',
      mismatch: 'payment-hash',
    });
    await harness.session.disconnect();
  });

  it('counts a preparation before the signer is asked: one that failed is used up as well', async () => {
    const harness = await start();
    await startReceive(harness, 'r-1');
    harness.signers.sparkSigner.prepareLightningReceive
      .mockRejectedValueOnce(new Error('signer failed'))
      .mockRejectedValueOnce(new Error('signer failed'));
    expect(await harness.lightningReceive(receiveJob('r-1'))).toBe('refused: invalid-request');
    expect(await harness.lightningReceive(receiveJob('r-1'))).toBe('refused: invalid-request');
    expect(await harness.lightningReceive(receiveJob('r-1'))).toBe('signed');
    expect(await harness.lightningReceive(receiveJob('r-1'))).toBe(REFUSED);
    expect(prepared(harness)).toBe(3);
    await harness.session.disconnect();
  });

  it('uses nothing up with a request the device refuses: other operators, another job, a public key', async () => {
    const harness = await start();
    const { ready } = await startReceive(harness, 'r-1');
    const job = receiveJob('r-1');
    for (let index = 0; index < 5; index++) {
      const threshold = [{ operatorRecipients: OPERATOR_RECIPIENTS, threshold: OPERATOR_THRESHOLD + 1 }];
      expect(await harness.ask(job, 'prepareLightningReceive', threshold)).toBe(REFUSED);
      expect(await harness.ask(sendJob('s-9'), 'prepareLightningReceive', PREPARE)).toBe(REFUSED);
      expect(await harness.ask(job, 'getIdentityPublicKey', [])).toBe('signed');
    }
    expect(prepared(harness)).toBe(0);
    for (let index = 0; index < 3; index++) expect(await harness.lightningReceive(job)).toBe('signed');
    expect(await harness.lightningReceive(job)).toBe(REFUSED);
    expect(await ready(invoiceFor(hashOf(1)))).toMatchObject({ id: 'r-1' });
    await harness.session.disconnect();
  });

  it('bounds each receive on its own: a second receive gets its own three', async () => {
    const harness = await start();
    await startReceive(harness, 'r-1');
    for (let index = 0; index < 4; index++) await harness.lightningReceive(receiveJob('r-1'));
    await startReceive(harness, 'r-2');
    const outcomes: string[] = [];
    for (let index = 0; index < 4; index++) outcomes.push(await harness.lightningReceive(receiveJob('r-2')));
    expect(outcomes).toEqual(['signed', 'signed', 'signed', REFUSED]);
    expect(prepared(harness)).toBe(6);
    await harness.session.disconnect();
  });
});

describe('the policy', () => {
  const decide = (preparations?: number) =>
    decideSignRequest(
      { ...receiveJob('r-1'), signer: 'spark', method: 'prepareLightningReceive', args: PREPARE },
      {
        receives: new Map([['r-1', { method: 'bolt11', ...(preparations === undefined ? {} : { preparations }) }]]),
        sends: new Set<string>(),
      },
    );

  it('allows a preparation below the bound, and refuses one at it or above', () => {
    expect(SPARK_MAX_RECEIVE_PREPARATIONS).toBe(3);
    expect(decide()).toEqual({ allow: true });
    for (const count of [0, 1, 2]) expect(decide(count)).toEqual({ allow: true });
    for (const count of [3, 4, 200]) {
      expect(decide(count)).toEqual({ allow: false, code: 'policy', reason: 'receive-prepared' });
    }
  });
});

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

  it('answers three fresh preimages for one receive and refuses the fourth', async () => {
    const harness = await startSession({ session: { loader: new SparkSdkLoader(async () => sdk as never) } });
    await startReceive(harness, 'r-1');
    const outcomes: string[] = [];
    for (let index = 0; index < 6; index++) outcomes.push(await harness.lightningReceive(receiveJob('r-1')));
    expect(outcomes).toEqual(['signed', 'signed', 'signed', REFUSED, REFUSED, REFUSED]);
    const hashes = harness.api.sparkAnswerSignRequest.mock.calls.map(([, body]) =>
      JSON.stringify((body as { answer: { paymentHash: unknown } }).answer.paymentHash),
    );
    expect(new Set(hashes).size).toBe(3);
    await harness.session.disconnect();
  });
});
