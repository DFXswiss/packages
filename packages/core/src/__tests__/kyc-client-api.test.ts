import { DfxApiClient } from '../client/DfxApiClient';
import { DfxHttpClient } from '../client/DfxHttpClient';
import { KycClientApi } from '../client/KycClientApi';
import { ClientPaymentQuery } from '../definitions/kyc-client';

function createMockHttpClient(result: unknown) {
  const request = jest.fn().mockResolvedValue(result);
  return { http: { request } as unknown as DfxHttpClient, request };
}

describe('KycClientApi', () => {
  const from = new Date('2026-12-01T10:15:30.000Z');
  const to = new Date('2026-12-03T18:45:00.000Z');
  const payments = [{ uid: 'payment-uid', dfxReference: 1234 }];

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

  it('is exposed by DfxApiClient', () => {
    const client = new DfxApiClient({ fetchFn: jest.fn() as unknown as typeof fetch });

    expect(client.kycClient).toBeInstanceOf(KycClientApi);
  });
});
