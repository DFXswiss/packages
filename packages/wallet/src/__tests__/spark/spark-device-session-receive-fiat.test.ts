/**
 * AN INVOICE ASKED FOR IN FIAT (README of this package, "Receiving"):
 *
 *   The user may ask for an invoice in fiat. wallet-api converts the amount to sats with its current price and the
 *   invoice asks for those sats. The device hands the invoice out only when wallet-api's answer carries the fiat
 *   amount the user entered, a price of its currency, sats that are that amount at that price (the check of a send in
 *   fiat), and an invoice of exactly those sats. A Spark address takes no amount in fiat, and an invoice not both.
 *
 * The tests run the real `SparkDeviceSession`; wallet-api and the SDK's signer are fakes.
 */
import type { WalletSparkCreateReceiveRequest, WalletSparkReceive } from '@dfx.swiss/core';
import { SparkReceiveMismatchError } from '../../index';
import { invoiceFor } from './bolt11-vectors';
import { FAKE_PAYMENT_HASH } from './fake-signers';
import { flush, receiveJob, receiveRow, startSession, useFakeClock } from './session-harness';

useFakeClock();

type Harness = Awaited<ReturnType<typeof startSession>>;

const FIAT = { amount: '10.50', currency: 'chf' as const };
const IN_FIAT: WalletSparkCreateReceiveRequest = { method: 'bolt11', amountFiat: FIAT };
const PRICE = 72514.31;
// 10.50 CHF at 72514.31 CHF per bitcoin, rounded up as wallet-api does.
const SATS = 14480;
const RATE = { currency: 'chf', price: PRICE, time: '2026-12-17T10:00:00.000Z' };
/** wallet-api's answer to a request in fiat: the converted sats, the amount and the price. */
const CONVERTED: Partial<WalletSparkReceive> = { amountSats: SATS, amountFiat: FIAT, rate: RATE };
/** An invoice of the device's own payment hash for exactly SATS (one sat is ten nano-bitcoin). */
const OWN = invoiceFor(FAKE_PAYMENT_HASH, `lnbc${SATS * 10}n`);

/** As in spark-device-session-receive-check.test.ts: the receive `id` answered as ready with `ready`. */
async function receive(
  harness: Harness,
  ready: Partial<WalletSparkReceive>,
  request: WalletSparkCreateReceiveRequest = IN_FIAT,
): Promise<unknown> {
  const { api, session } = harness;
  api.sparkCreateReceive.mockResolvedValueOnce(
    receiveRow('r-1', { method: request.method, status: 'requested', paymentRequest: null }),
  );
  const receiving = session.receive(request).then(
    (row) => row,
    (error: unknown) => error,
  );
  await flush();
  expect(await harness.lightningReceive(receiveJob('r-1'))).toBe('signed');
  api.sparkReceive.mockResolvedValueOnce(receiveRow('r-1', { method: request.method, ...ready }));
  await jest.advanceTimersByTimeAsync(1_000);
  return receiving;
}

const mismatch = (what: string) => ({ code: 'spark-receive-mismatch', mismatch: what });

describe('an invoice asked for in fiat', () => {
  it('asks wallet-api with the fiat amount and hands out the invoice of the converted sats', async () => {
    const harness = await startSession();
    expect(await receive(harness, { ...CONVERTED, paymentRequest: OWN })).toMatchObject({
      id: 'r-1',
      paymentRequest: OWN,
      amountSats: SATS,
      amountFiat: FIAT,
    });
    expect(harness.api.sparkCreateReceive).toHaveBeenCalledWith(IN_FIAT, expect.anything());
    await harness.session.disconnect();
  });

  it.each([
    ['another fiat amount', { ...CONVERTED, amountFiat: { amount: '1.05', currency: 'chf' } }],
    ['another currency', { ...CONVERTED, amountFiat: { ...FIAT, currency: 'eur' } }],
    ['no fiat amount', { ...CONVERTED, amountFiat: null }],
    ['no price', { ...CONVERTED, rate: null }],
    ['a price of another currency', { ...CONVERTED, rate: { ...RATE, currency: 'eur' } }],
    ['half the sats of the amount at its price', { ...CONVERTED, amountSats: SATS / 2 }],
    ['no sats', { ...CONVERTED, amountSats: null }],
    ['a wallet-api that answers no fiat at all', { amountSats: SATS }],
  ])('refuses an answer with %s, also when the invoice asks for its sats', async (_label, answer) => {
    const harness = await startSession();
    const sats = typeof answer.amountSats === 'number' ? answer.amountSats : SATS;
    const row = { ...answer, paymentRequest: invoiceFor(FAKE_PAYMENT_HASH, `lnbc${sats * 10}n`) };
    const refused = await receive(harness, row);
    expect(refused).toBeInstanceOf(SparkReceiveMismatchError);
    expect(refused).toMatchObject(mismatch('fiat'));
    await harness.session.disconnect();
  });

  it('refuses an answer for another fiat amount that fits its own price and sats', async () => {
    const harness = await startSession();
    // 1.05 CHF at the same price, rounded up: a whole answer that is right for an amount the user did not enter.
    const other = { amountSats: 1448, amountFiat: { amount: '1.05', currency: 'chf' as const }, rate: RATE };
    const row = { ...other, paymentRequest: invoiceFor(FAKE_PAYMENT_HASH, 'lnbc14480n') };
    expect(await receive(harness, row)).toMatchObject(mismatch('fiat'));
    await harness.session.disconnect();
  });

  it('refuses an invoice that asks for other sats than the converted ones', async () => {
    const harness = await startSession();
    const row = { ...CONVERTED, paymentRequest: invoiceFor(FAKE_PAYMENT_HASH, `lnbc${(SATS + 1) * 10}n`) };
    expect(await receive(harness, row)).toMatchObject(mismatch('amount'));
    const none = { ...CONVERTED, paymentRequest: invoiceFor(FAKE_PAYMENT_HASH, 'lnbc') };
    expect(await receive(harness, none)).toMatchObject(mismatch('amount'));
    await harness.session.disconnect();
  });

  it.each([
    ['for the Spark address', { method: 'sparkAddress' as const, amountFiat: FIAT }],
    ['together with an amount in sats', { method: 'bolt11' as const, amountSats: 1000, amountFiat: FIAT }],
    ['that is malformed', { method: 'bolt11' as const, amountFiat: { amount: '10.505', currency: 'chf' as const } }],
  ])('refuses an amount in fiat %s before it asks wallet-api', async (_label, request) => {
    const harness = await startSession();
    await expect(harness.session.receive(request)).rejects.toMatchObject({ code: 'spark-amount-invalid' });
    expect(harness.api.sparkCreateReceive).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });
});
