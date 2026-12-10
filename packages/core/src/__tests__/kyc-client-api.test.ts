import { DfxApiClient, DfxHttpClient, KycClientApi } from '../index';
import type {
  ClientPaymentQuery,
  PaymentSummary,
  PaymentSummaryBreakdown,
  PaymentSummaryBucket,
  PaymentSummaryCurrency,
  PaymentSummaryDays,
  PaymentSummaryGranularity,
  PaymentSummaryQuery,
} from '../index';

function createMockHttpClient(result: unknown) {
  const request = jest.fn().mockResolvedValue(result);
  return { http: { request } as unknown as DfxHttpClient, request };
}

describe('KycClientApi', () => {
  const from = new Date('2026-12-01T10:15:30.000Z');
  const to = new Date('2026-12-03T18:45:00.000Z');
  const payments = [{ uid: 'payment-uid', dfxReference: 1234 }];
  const summaryCurrency: PaymentSummaryCurrency = 'CHF';
  const summaryDays: PaymentSummaryDays[] = [30, 90, 365];
  const summaryGranularity: PaymentSummaryGranularity = 'week';
  const assetBreakdown: PaymentSummaryBreakdown = { key: 'BTC', volume: '1000.00', transactions: 2 };
  const summaryBucket: PaymentSummaryBucket = {
    from: from.toISOString(),
    to: to.toISOString(),
    volume: { buy: '1000.00', sell: '234.50', total: '1234.50' },
    transactions: { buy: 2, sell: 1, swap: 1, total: 4 },
  };
  const summaryQuery: PaymentSummaryQuery = {
    days: 90,
    currency: summaryCurrency,
    granularity: summaryGranularity,
  };
  const summary: PaymentSummary = {
    from: from.toISOString(),
    to: to.toISOString(),
    currency: summaryCurrency,
    granularity: summaryGranularity,
    volume: '1234.50',
    transactions: 4,
    averageVolume: '308.63',
    incompleteAmounts: 1,
    assets: [assetBreakdown],
    fiats: [{ key: 'CHF', volume: '1234.50', transactions: 4, currency: 'CHF' }],
    blockchains: [{ key: 'Bitcoin', volume: '1000.00', transactions: 2 }],
    paymentMethods: [{ key: 'Bank', volume: '234.50', transactions: 2 }],
    buckets: [summaryBucket],
  };

  const cases: Array<[string, ClientPaymentQuery | undefined, string]> = [
    ['without a query', undefined, 'kyc/client/payments'],
    ['with an empty query', {}, 'kyc/client/payments'],
    ['with only from', { from }, `kyc/client/payments?from=${encodeURIComponent(from.toISOString())}`],
    ['with only to', { to }, `kyc/client/payments?to=${encodeURIComponent(to.toISOString())}`],
    ['with only limit', { limit: 25 }, 'kyc/client/payments?limit=25'],
    [
      'with all query parameters',
      { from, to, limit: 100 },
      `kyc/client/payments?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(
        to.toISOString(),
      )}&limit=100`,
    ],
  ];

  it.each(cases)('gets payments %s', async (_name, query, expectedUrl) => {
    const { http, request } = createMockHttpClient(payments);
    const api = new KycClientApi(http);

    await expect(api.getPayments('company-token', query)).resolves.toEqual(payments);
    expect(request).toHaveBeenCalledWith({
      url: expectedUrl,
      method: 'GET',
      version: 'v2',
      token: 'company-token',
    });
  });

  it.each([undefined, null, ''])('rejects a missing company token (%p) without making a request', async (token) => {
    const http = new DfxHttpClient({
      apiUrl: 'https://api.dfx.swiss/v1',
      fetchFn: jest.fn() as unknown as typeof fetch,
    });
    http.setToken('user-session-token');
    const request = jest.spyOn(http, 'request');
    const api = new KycClientApi(http);

    await expect(api.getPayments(token as unknown as string)).rejects.toThrow('No company token provided');
    expect(http.getToken()).toBe('user-session-token');
    expect(request).not.toHaveBeenCalled();
  });

  it('gets the payment summary from v2 with every required query parameter and the explicit token', async () => {
    const { http, request } = createMockHttpClient(summary);
    const api = new KycClientApi(http);

    await expect(api.getPaymentSummary('company-token', summaryQuery)).resolves.toEqual(summary);
    expect(request).toHaveBeenCalledWith({
      url: 'kyc/client/payments/summary?days=90&currency=CHF&granularity=week',
      method: 'GET',
      version: 'v2',
      token: 'company-token',
    });
  });

  it.each(summaryDays)('requests the exact %i-day payment summary period', async (days) => {
    const { http, request } = createMockHttpClient(summary);
    const api = new KycClientApi(http);

    await api.getPaymentSummary('company-token', { ...summaryQuery, days });

    expect(request).toHaveBeenCalledWith({
      url: `kyc/client/payments/summary?days=${days}&currency=CHF&granularity=week`,
      method: 'GET',
      version: 'v2',
      token: 'company-token',
    });
  });

  it.each([undefined, null, ''])(
    'rejects a missing company token for the payment summary (%p) without making a request',
    async (token) => {
      const { http, request } = createMockHttpClient(summary);
      const api = new KycClientApi(http);

      await expect(api.getPaymentSummary(token as unknown as string, summaryQuery)).rejects.toThrow(
        'No company token provided',
      );
      expect(request).not.toHaveBeenCalled();
    },
  );

  it('is exposed by DfxApiClient', () => {
    const client = new DfxApiClient({ fetchFn: jest.fn() as unknown as typeof fetch });

    expect(client.kycClient).toBeInstanceOf(KycClientApi);
  });
});
