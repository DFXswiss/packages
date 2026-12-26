/**
 * THE PAYMENT REQUEST OF A RECEIVE (README of this package, "Receiving"):
 *
 *   The device hands the app only a payment request that is this wallet's own: a BOLT11 invoice with a payment hash
 *   its own signer made for that receive and with the amount the user asked for, or the wallet's own Spark address.
 *   wallet-api hands the payment request over; whoever pays another one pays someone else.
 *
 * The tests run the real `SparkDeviceSession`; wallet-api and the SDK's signer are fakes.
 */
import type { WalletSparkCreateReceiveRequest, WalletSparkReceive } from '@dfx.swiss/core';
import { SparkReceiveMismatchError } from '../../index';
import { invoiceFor, invoiceOf, paymentHashField, taggedField } from './bolt11-vectors';
import { FAKE_PAYMENT_HASH, KAT } from './fake-signers';
import { flush, NOW, OTHER, receiveJob, receiveRow, REFUSED, startSession, useFakeClock } from './session-harness';

useFakeClock();

type Harness = Awaited<ReturnType<typeof startSession>>;

/** The payment hash of an invoice the server made itself. */
const FOREIGN_HASH = 'e1'.repeat(32);
const BOLT11: WalletSparkCreateReceiveRequest = { method: 'bolt11', amountSats: 1000 };

/**
 * Runs `receive(request)` for the receive `id`: wallet-api stores it, the sync service asks the device for the
 * preimage shares (unless `ask` is false) and then answers the receive as ready with `ready`. Returns the row the
 * device handed out, or the error it threw.
 */
async function receive(
  harness: Harness,
  ready: Partial<WalletSparkReceive>,
  request: WalletSparkCreateReceiveRequest = BOLT11,
  { id = 'r-1', ask = true } = {},
): Promise<unknown> {
  const { api, session } = harness;
  const method = request.method;
  api.sparkCreateReceive.mockResolvedValueOnce(receiveRow(id, { method, status: 'requested', paymentRequest: null }));
  const receiving = session.receive(request).then(
    (row) => row,
    (error: unknown) => error,
  );
  await flush();
  if (ask) expect(await harness.lightningReceive(receiveJob(id))).toBe('signed');
  api.sparkReceive.mockResolvedValueOnce(receiveRow(id, { method, ...ready }));
  await jest.advanceTimersByTimeAsync(1_000);
  return receiving;
}

const mismatch = (what: string) => ({ code: 'spark-receive-mismatch', mismatch: what });

describe('a BOLT11 receive shows only the invoice of its own payment hash and amount', () => {
  it('refuses an invoice with a payment hash the device did not make, and hands out the one with its own', async () => {
    const harness = await startSession();
    // The server shows the payer an invoice of its own: the payment would go to whoever holds its preimage.
    const forged = await receive(harness, { paymentRequest: invoiceFor(FOREIGN_HASH) });
    expect(forged).toBeInstanceOf(SparkReceiveMismatchError);
    expect(forged).toMatchObject(mismatch('payment-hash'));

    const own = invoiceFor(FAKE_PAYMENT_HASH);
    expect(await receive(harness, { paymentRequest: own }, BOLT11, { id: 'r-2' })).toMatchObject({
      id: 'r-2',
      paymentRequest: own,
    });
    await harness.session.disconnect();
  });

  it('refuses an invoice that is shown without the device having made a payment hash for the receive', async () => {
    const harness = await startSession();
    const row = { paymentRequest: invoiceFor(FAKE_PAYMENT_HASH) };
    expect(await receive(harness, row, BOLT11, { ask: false })).toMatchObject(mismatch('payment-hash'));
    expect(harness.signers.sparkSigner.prepareLightningReceive).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('counts a payment hash only for the receive it was made for', async () => {
    const harness = await startSession();
    const first = '11'.repeat(32);
    const second = '22'.repeat(32);
    const answer = (hash: string) => ({
      paymentHash: Array.from(Buffer.from(hash, 'hex')),
      operatorPreimagePackages: [],
    });
    harness.signers.sparkSigner.prepareLightningReceive
      .mockResolvedValueOnce(answer(first))
      .mockResolvedValueOnce(answer(second));
    expect(await receive(harness, { paymentRequest: invoiceFor(first) })).toMatchObject({ id: 'r-1' });
    // The invoice of the first receive is not the invoice of the second.
    expect(await receive(harness, { paymentRequest: invoiceFor(first) }, BOLT11, { id: 'r-2' })).toMatchObject(
      mismatch('payment-hash'),
    );
    await harness.session.disconnect();
  });

  it('counts it only for that receive also while another receive of this device waits for its invoice', async () => {
    const harness = await startSession();
    const { api, session } = harness;
    const hash = '33'.repeat(32);
    harness.signers.sparkSigner.prepareLightningReceive.mockResolvedValueOnce({
      paymentHash: Array.from(Buffer.from(hash, 'hex')),
      operatorPreimagePackages: [],
    });
    const waiting = (id: string) => receiveRow(id, { status: 'requested', paymentRequest: null });
    // Two receives are open; the signer makes a payment hash for the first one only.
    api.sparkCreateReceive.mockResolvedValueOnce(waiting('r-1')).mockResolvedValueOnce(waiting('r-2'));
    api.sparkReceive.mockImplementation(async (id: string) => waiting(id));
    const results = ['r-1', 'r-2'].map(() => session.receive(BOLT11).catch((error: unknown) => error));
    await flush();
    expect(await harness.lightningReceive(receiveJob('r-1'))).toBe('signed');
    // Both are answered with the invoice of that hash.
    api.sparkReceive.mockImplementation(async (id: string) => receiveRow(id, { paymentRequest: invoiceFor(hash) }));
    await jest.advanceTimersByTimeAsync(1_000);
    expect(await results[0]).toMatchObject({ id: 'r-1' });
    expect(await results[1]).toMatchObject(mismatch('payment-hash'));
    await session.disconnect();
  });

  it('learns no payment hash from an answer of the signer that carries none', async () => {
    const harness = await startSession();
    harness.signers.sparkSigner.prepareLightningReceive
      .mockResolvedValueOnce({ operatorPreimagePackages: [] })
      .mockResolvedValueOnce({ paymentHash: 'not bytes', operatorPreimagePackages: [] })
      .mockResolvedValueOnce(null);
    for (const id of ['r-1', 'r-2', 'r-3']) {
      expect(await receive(harness, { paymentRequest: invoiceFor(FAKE_PAYMENT_HASH) }, BOLT11, { id })).toMatchObject(
        mismatch('payment-hash'),
      );
    }
    await harness.session.disconnect();
  });

  it.each([
    ['twice the amount', BOLT11, 'lnbc20u'],
    ['one millisatoshi more', BOLT11, 'lnbc10000010p'],
    ['no amount, where the user asked for one', BOLT11, 'lnbc'],
    ['an amount, where the user asked for none', { method: 'bolt11' as const }, 'lnbc10u'],
  ])('refuses an invoice of its own payment hash with %s', async (_label, request, prefix) => {
    const harness = await startSession();
    const row = { paymentRequest: invoiceFor(FAKE_PAYMENT_HASH, prefix) };
    expect(await receive(harness, row, request)).toMatchObject(mismatch('amount'));
    await harness.session.disconnect();
  });

  it('hands out an invoice without amount when the user asked for none', async () => {
    const harness = await startSession();
    const row = { paymentRequest: invoiceFor(FAKE_PAYMENT_HASH, 'lnbc') };
    expect(await receive(harness, row, { method: 'bolt11' })).toMatchObject({
      id: 'r-1',
      paymentRequest: row.paymentRequest,
    });
    // The amount is compared in millisatoshis: 1000 sats written as 10000000 pico-bitcoin is the same amount.
    const pico = { paymentRequest: invoiceFor(FAKE_PAYMENT_HASH, 'lnbc10000000p') };
    expect(await receive(harness, pico, BOLT11, { id: 'r-2' })).toMatchObject({ id: 'r-2' });
    await harness.session.disconnect();
  });

  it.each([
    ['no payment request', null, 'payment-request'],
    ['text that is no invoice', 'lnbc1example', 'payment-request'],
    ['an invoice of the other network', invoiceFor(FAKE_PAYMENT_HASH, 'lnbcrt10u'), 'payment-request'],
    ['a Spark address', KAT.spark.address, 'payment-request'],
    ['an invoice without a payment hash', invoiceOf('lnbc10u', taggedField(13, [1, 2, 3])), 'payment-hash'],
    [
      'an invoice with two payment hashes, its own first',
      invoiceOf('lnbc10u', paymentHashField(FAKE_PAYMENT_HASH), paymentHashField(FOREIGN_HASH)),
      'payment-hash',
    ],
    [
      'an invoice with two payment hashes, its own last',
      invoiceOf('lnbc10u', paymentHashField(FOREIGN_HASH), paymentHashField(FAKE_PAYMENT_HASH)),
      'payment-hash',
    ],
  ])('refuses %s', async (_label, paymentRequest, what) => {
    const harness = await startSession();
    expect(await receive(harness, { paymentRequest })).toMatchObject(mismatch(what));
    await harness.session.disconnect();
  });

  it('signs nothing more for a receive whose invoice it refused', async () => {
    const harness = await startSession();
    expect(await receive(harness, { paymentRequest: invoiceFor(FOREIGN_HASH) })).toMatchObject(
      mismatch('payment-hash'),
    );
    expect(await harness.lightningReceive(receiveJob('r-1'))).toBe(REFUSED);
    expect(harness.signers.sparkSigner.prepareLightningReceive).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });
});

describe('a Spark-address receive shows only the address of this wallet', () => {
  const ADDRESS: WalletSparkCreateReceiveRequest = { method: 'sparkAddress' };

  it('refuses the address of another wallet and hands out its own, without any signature', async () => {
    const harness = await startSession();
    const options = { ask: false };
    expect(await receive(harness, { paymentRequest: OTHER.spark.address }, ADDRESS, options)).toMatchObject(
      mismatch('address'),
    );
    expect(await receive(harness, { paymentRequest: null }, ADDRESS, options)).toMatchObject(
      mismatch('payment-request'),
    );
    // An invoice is no address, also one of the device's own payment hash.
    expect(await receive(harness, { paymentRequest: invoiceFor(FAKE_PAYMENT_HASH) }, ADDRESS, options)).toMatchObject(
      mismatch('address'),
    );
    expect(
      await receive(harness, { paymentRequest: KAT.spark.address }, ADDRESS, { id: 'r-2', ask: false }),
    ).toMatchObject({
      id: 'r-2',
      paymentRequest: KAT.spark.address,
    });
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });
});

describe('following a receive this session checked', () => {
  const expiry = { invoiceExpiresAt: new Date(NOW + 600_000).toISOString(), paid: false };

  it('hands on no row that shows another payment request than the checked one', async () => {
    const harness = await startSession();
    const own = invoiceFor(FAKE_PAYMENT_HASH);
    expect(await receive(harness, { paymentRequest: own })).toMatchObject({ id: 'r-1' });

    const onUpdate = jest.fn();
    // The first read shows the checked invoice, the second one another.
    harness.api.sparkReceive
      .mockResolvedValueOnce(receiveRow('r-1', { paymentRequest: own, ...expiry }))
      .mockResolvedValueOnce(receiveRow('r-1', { paymentRequest: invoiceFor(FOREIGN_HASH), ...expiry }));
    const following = harness.session.followReceive('r-1', { onUpdate }).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(await following).toMatchObject(mismatch('payment-request'));
    expect(onUpdate).toHaveBeenCalledTimes(1);

    // Also on the first read.
    harness.api.sparkReceive.mockResolvedValueOnce(receiveRow('r-1', { paymentRequest: null, ...expiry }));
    expect(await harness.session.followReceive('r-1', { onUpdate }).catch((error: unknown) => error)).toMatchObject(
      mismatch('payment-request'),
    );
    expect(onUpdate).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });
});
