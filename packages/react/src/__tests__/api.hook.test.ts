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

import { useApi } from '../hooks/api.hook';
import { CallConfig, useApi as useApiFromRoot } from '../index';

// The headers option is public API: a consumer types it through the package root.
const typedThroughRoot: Pick<CallConfig, 'headers'> = { headers: { 'Idempotency-Key': 'typed-through-root-01' } };
void typedThroughRoot;

// The stored session and its refresh, as the API issues them: JWTs of the same account.
const jwtOf = (claims: Record<string, unknown>) =>
  `header.${Buffer.from(JSON.stringify(claims)).toString('base64').replace(/=+$/, '')}.signature`;
const storedSession = jwtOf({ account: 7, exp: 1 });
const refreshedSession = jwtOf({ account: 7, exp: 2 });

describe('useApi', () => {
  const originalFetch = globalThis.fetch;
  const mockFetch = jest.fn();

  beforeEach(() => {
    mockGetAuthToken.mockReset();
    mockSetAuthToken.mockReset();
    mockFetch.mockReset();

    mockGetAuthToken.mockReturnValue('stored-session');
    mockFetch.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: async () => ({ statusCode: 401, message: 'Invalid or expired code' }),
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  it('does not retry or clear the stored session on 401 for a call without a token', async () => {
    const api = useApi();

    await expect(
      api.call({ url: 'auth/mail/code', method: 'POST', data: { secret: 's', code: '123456' }, token: false }),
    ).rejects.toMatchObject({ statusCode: 401 });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const init = mockFetch.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe('');
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });

  it('clears the stored session on 401 for a call with the stored token', async () => {
    const api = useApi();

    await expect(api.call({ url: 'user', method: 'GET' })).rejects.toMatchObject({ statusCode: 401 });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const init = mockFetch.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer stored-session');
    expect(mockSetAuthToken).toHaveBeenCalledTimes(1);
    expect(mockSetAuthToken).toHaveBeenCalledWith(undefined);
  });

  it('does not resend a 401 request without a token when a parallel request already cleared the session', async () => {
    mockGetAuthToken.mockReturnValueOnce('stored-session').mockReturnValue(undefined);
    const api = useApi();

    await expect(api.call({ url: 'user', method: 'GET' })).rejects.toMatchObject({ statusCode: 401 });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const init = mockFetch.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer stored-session');
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });

  it('retries a 401 request once with the new token when the session was refreshed in the meantime', async () => {
    mockGetAuthToken.mockReturnValueOnce(storedSession).mockReturnValue(refreshedSession);
    mockFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        json: async () => ({ statusCode: 401, message: 'Unauthorized' }),
      })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ id: 1 }) });
    const api = useApi();

    await expect(api.call({ url: 'user', method: 'GET' })).resolves.toEqual({ id: 1 });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    const firstInit = mockFetch.mock.calls[0][1] as RequestInit;
    const retryInit = mockFetch.mock.calls[1][1] as RequestInit;
    expect((firstInit.headers as Record<string, string>).Authorization).toBe(`Bearer ${storedSession}`);
    expect((retryInit.headers as Record<string, string>).Authorization).toBe(`Bearer ${refreshedSession}`);
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });

  describe('headers of a call', () => {
    beforeEach(() => {
      mockFetch.mockResolvedValue({ ok: true, status: 201, json: async () => ({ id: 7 }) });
    });

    it('sends the headers of the call next to its own', async () => {
      const api = useApiFromRoot();

      await expect(
        api.call({
          url: 'fiatBalance/buy',
          method: 'POST',
          data: { amount: 1 },
          headers: { 'Idempotency-Key': '0b7e2a51-5f4e-4c1b-9d6a-3f1e8c2d4b7a' },
        }),
      ).resolves.toEqual({ id: 7 });

      const init = mockFetch.mock.calls[0][1] as RequestInit;
      expect(init.headers).toEqual({
        'Idempotency-Key': '0b7e2a51-5f4e-4c1b-9d6a-3f1e8c2d4b7a',
        'Content-Type': 'application/json',
        Authorization: 'Bearer stored-session',
      });
      expect(init.body).toBe(JSON.stringify({ amount: 1 }));
    });

    it('never lets a header of the call replace Authorization or Content-Type, in any case', async () => {
      const api = useApiFromRoot();

      await api.call({
        url: 'fiatBalance/payout',
        method: 'POST',
        data: {},
        headers: {
          authorization: 'Bearer other',
          'CONTENT-TYPE': 'text/plain',
          Authorization: 'Bearer other',
          'Idempotency-Key': 'key-of-the-payout-0001',
        },
      });

      const init = mockFetch.mock.calls[0][1] as RequestInit;
      expect(init.headers).toEqual({
        'Idempotency-Key': 'key-of-the-payout-0001',
        'Content-Type': 'application/json',
        Authorization: 'Bearer stored-session',
      });
    });

    it('sends only its own headers when the call has none', async () => {
      const api = useApiFromRoot();

      await api.call({ url: 'user', method: 'GET', noJson: true, token: false });

      const init = mockFetch.mock.calls[0][1] as RequestInit;
      expect(init.headers).toEqual({ Authorization: '' });
    });

    it('keeps the headers of the call when a 401 is retried with the refreshed token', async () => {
      mockGetAuthToken.mockReturnValueOnce(storedSession).mockReturnValue(refreshedSession);
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        json: async () => ({ statusCode: 401, message: 'Unauthorized' }),
      });
      const api = useApiFromRoot();

      await api.call({
        url: 'fiatBalance/buy',
        method: 'POST',
        data: {},
        headers: { 'Idempotency-Key': 'same-key-0123456789' },
      });

      expect(mockFetch).toHaveBeenCalledTimes(2);
      const retryInit = mockFetch.mock.calls[1][1] as RequestInit;
      expect((retryInit.headers as Record<string, string>)['Idempotency-Key']).toBe('same-key-0123456789');
      expect((retryInit.headers as Record<string, string>).Authorization).toBe(`Bearer ${refreshedSession}`);
    });
  });
});
