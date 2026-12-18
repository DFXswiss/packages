import { DfxHttpClient } from '../client/DfxHttpClient';
import {
  WalletApi,
  WalletApiUrl,
  type WalletSparkPayment,
  type WalletSparkPaymentDirection,
  type WalletSparkPaymentKind,
  type WalletSparkPayments,
  type WalletSparkPaymentsQuery,
  type WalletSparkPaymentStatus,
} from '../index';

/**
 * `GET /v1/wallet/spark/payments` as wallet-api answers it (its branch `feat/spark-payments-contract`, README "Spark
 * payments"): the history list of the Spark wallet, newest first, with closed sets for `direction`, `kind` and
 * `status` and every field always present. Imported through the package root.
 */
function createMockHttpClient(resolve?: unknown) {
  const request = jest.fn().mockImplementation(() => Promise.resolve(resolve));
  return { request } as unknown as DfxHttpClient & { request: jest.Mock };
}

function lastCall(mock: ReturnType<typeof createMockHttpClient>) {
  const calls = mock.request.mock.calls;
  return calls[calls.length - 1][0];
}

/** The example of wallet-api's README, and a received Spark transfer that is not final yet. */
const SENT: WalletSparkPayment = {
  id: '0193f0a1-7c5e-7d2a-9a41-5d3c6f0e8f2b',
  direction: 'out',
  kind: 'lightning',
  status: 'completed',
  amountSats: 2500,
  feeSats: 3,
  time: '2026-12-14T10:15:30.000Z',
  invoice: 'lnbc25u1pexample',
  address: null,
  description: 'tea',
};
const RECEIVED: WalletSparkPayment = {
  id: '0193f0a1-7c5e-7d2a-9a41-5d3c6f0e8f2c',
  direction: 'in',
  kind: 'spark',
  status: 'pending',
  amountSats: 1000,
  feeSats: 0,
  time: '2026-12-14T10:10:00.000Z',
  invoice: null,
  address: null,
  description: null,
};

describe('WalletApi.sparkPayments: the history list of the Spark wallet', () => {
  it('reads the list with the wallet session and answers the payments exactly as wallet-api sends them', async () => {
    const answer: WalletSparkPayments = { payments: [SENT, RECEIVED] };
    const mock = createMockHttpClient(answer);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');

    const result = await api.sparkPayments();

    expect(result).toBe(answer);
    expect(result.payments).toEqual([SENT, RECEIVED]);
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/payments', method: 'GET', token: 'wallet-token' });
    expect(WalletApiUrl.sparkPayments).toBe('wallet/spark/payments');
  });

  it('pages with offset and limit', async () => {
    const mock = createMockHttpClient({ payments: [] });
    const api = new WalletApi(mock);
    const query: WalletSparkPaymentsQuery = { offset: 100, limit: 50 };

    await expect(api.sparkPayments(query, 'other')).resolves.toEqual({ payments: [] });
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/payments?offset=100&limit=50', method: 'GET', token: 'other' });

    await api.sparkPayments({ offset: 0, limit: 1 }, 'other');
    expect(lastCall(mock).url).toBe('wallet/spark/payments?offset=0&limit=1');
    await api.sparkPayments({ limit: 100 }, 'other');
    expect(lastCall(mock).url).toBe('wallet/spark/payments?limit=100');
  });

  it('has every field of the contract, and the closed sets of direction, kind and status', () => {
    const fields = ['address', 'amountSats', 'description', 'direction', 'feeSats', 'id', 'invoice', 'kind', 'status'];
    expect(Object.keys(SENT).sort()).toEqual([...fields, 'time'].sort());
    expect(Object.keys(RECEIVED).sort()).toEqual([...fields, 'time'].sort());
    const directions: Record<WalletSparkPaymentDirection, true> = { in: true, out: true };
    const kinds: Record<WalletSparkPaymentKind, true> = { lightning: true, spark: true };
    const statuses: Record<WalletSparkPaymentStatus, true> = { pending: true, completed: true, failed: true };
    expect([Object.keys(directions), Object.keys(kinds), Object.keys(statuses)]).toEqual([
      ['in', 'out'],
      ['lightning', 'spark'],
      ['pending', 'completed', 'failed'],
    ]);
  });

  it('no longer has the fields of the former shape (checked by the compiler: this file is type-checked)', () => {
    // @ts-expect-error `method` is gone: `kind` names how the payment was made
    const method: string = SENT.method;
    // @ts-expect-error `paidAt` is gone: `time` is the time of the payment
    const paidAt: string = SENT.paidAt;
    // @ts-expect-error `details` is gone: `invoice`, `address` and `description` are fields of their own
    const details: unknown = SENT.details;
    // @ts-expect-error a direction outside the closed set
    const direction: WalletSparkPaymentDirection = 'send';
    expect([method, paidAt, details, direction]).toEqual([undefined, undefined, undefined, 'send']);
  });
});
