const mockGetAuthToken = jest.fn();
const mockSetAuthToken = jest.fn();

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (fn: unknown) => fn,
  useMemo: (factory: () => unknown) => factory(),
}));

jest.mock('../contexts/auth.context', () => ({
  useAuthContext: () => ({ getAuthToken: mockGetAuthToken, setAuthToken: mockSetAuthToken }),
}));

import * as ApiHook from '../hooks/api.hook';
import { useKycClient } from '../index';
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

const originalFetch = globalThis.fetch;
const mockFetch = jest.fn();
const summaryFrom = '2026-12-01T10:15:30.000Z';
const summaryTo = '2026-12-03T18:45:00.000Z';
const summaryCurrency: PaymentSummaryCurrency = 'CHF';
const summaryDays: PaymentSummaryDays[] = [30, 90, 365];
const summaryGranularity: PaymentSummaryGranularity = 'week';
const assetBreakdown: PaymentSummaryBreakdown = { key: 'BTC', volume: '1000.00', transactions: 2 };
const summaryBucket: PaymentSummaryBucket = {
  from: summaryFrom,
  to: summaryTo,
  volume: { buy: '1000.00', sell: '234.50', total: '1234.50' },
  transactions: { buy: 2, sell: 1, swap: 1, total: 4 },
};
const summaryQuery: PaymentSummaryQuery = {
  days: 90,
  currency: summaryCurrency,
  granularity: summaryGranularity,
};
const summary: PaymentSummary = {
  from: summaryFrom,
  to: summaryTo,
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

beforeEach(() => {
  jest.restoreAllMocks();
  mockGetAuthToken.mockReset().mockReturnValue('user-session-token');
  mockSetAuthToken.mockReset();
  mockFetch.mockReset();
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

function mockApiCall() {
  const call = jest.fn();
  jest.spyOn(ApiHook, 'useApi').mockReturnValue({ defaultUrl: 'https://api.dfx.swiss/v1', call });
  return call;
}

describe('useKycClient call configuration', () => {
  it('requests an encoded company challenge without a session token', async () => {
    const call = mockApiCall().mockResolvedValue({ challenge: 'challenge-uuid' });

    await expect(useKycClient().getCompanyChallenge('company address&key')).resolves.toBe('challenge-uuid');
    expect(call).toHaveBeenCalledWith({
      url: 'auth/challenge?address=company%20address%26key',
      method: 'GET',
      token: false,
    });
  });

  it('signs in without an undefined key and includes a provided key', async () => {
    const call = mockApiCall().mockResolvedValue({ accessToken: 'company-token' });
    const client = useKycClient();

    await expect(client.signInCompany('company-address', 'company-signature')).resolves.toEqual({
      accessToken: 'company-token',
    });
    await client.signInCompany('company-address', 'company-signature', 'company-key');

    expect(call.mock.calls).toStrictEqual([
      [
        {
          url: 'auth/signIn',
          method: 'POST',
          data: { address: 'company-address', signature: 'company-signature' },
          token: false,
        },
      ],
      [
        {
          url: 'auth/signIn',
          method: 'POST',
          data: { address: 'company-address', signature: 'company-signature', key: 'company-key' },
          token: false,
        },
      ],
    ]);
  });

  it('gets payments from v2 with the explicit token and optional query', async () => {
    const payments = [{ uid: 'payment-uid', dfxReference: 1234 }];
    const call = mockApiCall().mockResolvedValue(payments);
    const client = useKycClient();
    const from = new Date('2026-12-01T10:15:30.000Z');
    const to = new Date('2026-12-03T18:45:00.000Z');
    const query: ClientPaymentQuery = { from, to, limit: 100 };

    await expect(client.getPayments('company-token')).resolves.toEqual(payments);
    await client.getPayments('company-token', query);

    expect(call.mock.calls).toStrictEqual([
      [
        {
          url: 'kyc/client/payments',
          method: 'GET',
          version: 'v2',
          token: 'company-token',
          skipAuthHandling: true,
        },
      ],
      [
        {
          url: 'kyc/client/payments?from=2026-12-01T10%3A15%3A30.000Z&to=2026-12-03T18%3A45%3A00.000Z&limit=100',
          method: 'GET',
          version: 'v2',
          token: 'company-token',
          skipAuthHandling: true,
        },
      ],
    ]);
  });

  it.each([undefined, null, ''])('rejects a missing company token (%p) without making a call', async (token) => {
    const call = mockApiCall();

    await expect(useKycClient().getPayments(token as unknown as string)).rejects.toThrow('No company token provided');
    expect(call).not.toHaveBeenCalled();
  });

  it('gets the payment summary from v2 with every query parameter and isolated auth handling', async () => {
    const call = mockApiCall().mockResolvedValue(summary);

    await expect(useKycClient().getPaymentSummary('company-token', summaryQuery)).resolves.toEqual(summary);
    expect(call).toHaveBeenCalledWith({
      url: 'kyc/client/payments/summary?days=90&currency=CHF&granularity=week',
      method: 'GET',
      version: 'v2',
      token: 'company-token',
      skipAuthHandling: true,
    });
  });

  it.each(summaryDays)('requests the exact %i-day payment summary period', async (days) => {
    const call = mockApiCall().mockResolvedValue(summary);

    await useKycClient().getPaymentSummary('company-token', { ...summaryQuery, days });

    expect(call).toHaveBeenCalledWith({
      url: `kyc/client/payments/summary?days=${days}&currency=CHF&granularity=week`,
      method: 'GET',
      version: 'v2',
      token: 'company-token',
      skipAuthHandling: true,
    });
  });

  it.each([undefined, null, ''])(
    'rejects a missing company token for the payment summary (%p) without making a call',
    async (token) => {
      const call = mockApiCall();

      await expect(useKycClient().getPaymentSummary(token as unknown as string, summaryQuery)).rejects.toThrow(
        'No company token provided',
      );
      expect(call).not.toHaveBeenCalled();
    },
  );
});

describe('useKycClient token isolation', () => {
  it('does not store the company access token after sign-in', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ accessToken: 'company-token' }),
    });

    await expect(useKycClient().signInCompany('company-address', 'company-signature')).resolves.toEqual({
      accessToken: 'company-token',
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockGetAuthToken).not.toHaveBeenCalled();
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });

  it('does not clear the user session or retry when payment access is unauthorized', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: async () => ({ statusCode: 401, message: 'Invalid credentials' }),
    });

    await expect(useKycClient().getPayments('company-token')).rejects.toMatchObject({ statusCode: 401 });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });

  it('passes payment summary errors through without clearing the user session or retrying', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: async () => ({ statusCode: 401, message: 'Invalid credentials' }),
    });

    await expect(useKycClient().getPaymentSummary('company-token', summaryQuery)).rejects.toMatchObject({
      statusCode: 401,
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });
});
