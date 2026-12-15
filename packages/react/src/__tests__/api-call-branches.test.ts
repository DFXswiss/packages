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

import { ResponseType, useApi } from '../hooks/api.hook';

const mockFetch = jest.fn();
const originalFetch = globalThis.fetch;
const originalApiUrl = process.env.REACT_APP_API_URL;

function response(init: Record<string, unknown> = {}): unknown {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({ result: 1 }),
    text: async () => 'text',
    blob: async () => 'blob',
    headers: new Map([['content-type', 'application/pdf']]),
    ...init,
  };
}

function lastCall(): [string, RequestInit & { headers: Record<string, string> }] {
  return mockFetch.mock.calls[mockFetch.mock.calls.length - 1];
}

beforeEach(() => {
  delete process.env.REACT_APP_API_URL;
  mockGetAuthToken.mockReset().mockReturnValue('session');
  mockSetAuthToken.mockReset();
  mockFetch.mockReset().mockResolvedValue(response());
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  if (originalApiUrl === undefined) delete process.env.REACT_APP_API_URL;
  else process.env.REACT_APP_API_URL = originalApiUrl;
});

describe('useApi URL and request building', () => {
  it('uses the production API by default and the configured API when set', async () => {
    expect(useApi().defaultUrl).toBe('https://api.dfx.swiss/v1');

    process.env.REACT_APP_API_URL = 'https://dev.api.example/';
    const api = useApi();
    expect(api.defaultUrl).toBe('https://dev.api.example/v1');

    await api.call({ url: 'user', method: 'GET', version: 'v2' });
    expect(lastCall()[0]).toBe('https://dev.api.example/v2/user');
  });

  it('sends JSON with the stored session', async () => {
    await expect(useApi().call({ url: 'user', method: 'PUT', data: { a: 1 } })).resolves.toEqual({ result: 1 });
    const [url, init] = lastCall();
    expect(url).toBe('https://api.dfx.swiss/v1/user');
    expect(init).toEqual({
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer session' },
      body: '{"a":1}',
    });
  });

  it('sends a raw body with an explicit token and without one', async () => {
    const api = useApi();

    await api.call({ url: 'file', method: 'POST', data: 'raw', noJson: true, token: 'explicit' });
    expect(lastCall()[1]).toEqual({ method: 'POST', headers: { Authorization: 'Bearer explicit' }, body: 'raw' });

    mockGetAuthToken.mockReturnValue(undefined);
    await api.call({ url: 'public', method: 'GET' });
    expect(lastCall()[1].headers.Authorization).toBe('');
  });
});

describe('useApi responses', () => {
  it('reads JSON, text and blob responses', async () => {
    const api = useApi();

    mockFetch.mockResolvedValueOnce(response({ json: () => Promise.reject(new Error('empty')) }));
    await expect(api.call({ url: 'a', method: 'GET', responseType: ResponseType.JSON })).resolves.toBeUndefined();

    await expect(api.call({ url: 'a', method: 'GET', responseType: ResponseType.TEXT })).resolves.toBe('text');

    await expect(api.call({ url: 'a', method: 'GET', responseType: ResponseType.BLOB })).resolves.toEqual({
      data: 'blob',
      headers: { 'content-type': 'application/pdf' },
    });

    const unknownType = 'xml' as unknown as ResponseType;
    await expect(api.call({ url: 'a', method: 'GET', responseType: unknownType })).rejects.toThrow('Unknown');
  });

  it('runs the special handling only on its status code', async () => {
    const api = useApi();
    const action = jest.fn();

    await api.call({ url: 'a', method: 'GET', specialHandling: { statusCode: 403, action } });
    expect(action).not.toHaveBeenCalled();

    mockFetch.mockResolvedValueOnce(response({ status: 403 }));
    await api.call({ url: 'a', method: 'GET', specialHandling: { statusCode: 403, action } });
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('turns network failures into status 0', async () => {
    const api = useApi();

    mockFetch.mockRejectedValueOnce(new Error('offline'));
    await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      statusCode: 0,
      message: 'Network error: offline',
    });

    mockFetch.mockRejectedValueOnce('aborted');
    await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      statusCode: 0,
      message: 'Network error: aborted',
    });
  });

  it('turns error responses into ApiException', async () => {
    const api = useApi();

    mockFetch.mockResolvedValueOnce(
      response({ ok: false, status: 400, json: async () => ({ statusCode: 400, message: 'bad', code: 'Bad' }) }),
    );
    await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      statusCode: 400,
      message: 'bad',
      code: 'Bad',
      retryable: undefined,
      prepareId: undefined,
      userMessage: undefined,
    });

    // A wallet-api refusal of the payment routes keeps its retry hint, its payment and its user sentence.
    mockFetch.mockResolvedValueOnce(
      response({
        ok: false,
        status: 409,
        json: async () => ({
          statusCode: 409,
          message: 'PaymentUnresolved',
          code: 'PaymentUnresolved',
          retryable: true,
          prepareId: 'p-1',
          userMessage: 'Another payment is being sent.',
        }),
      }),
    );
    await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      statusCode: 409,
      message: 'PaymentUnresolved',
      code: 'PaymentUnresolved',
      retryable: true,
      prepareId: 'p-1',
      userMessage: 'Another payment is being sent.',
    });
    // Fields of another type are not taken.
    mockFetch.mockResolvedValueOnce(
      response({
        ok: false,
        status: 409,
        json: async () => ({
          statusCode: 409,
          message: 'x',
          code: 'X',
          retryable: 'yes',
          prepareId: 1,
          userMessage: 2,
        }),
      }),
    );
    await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      retryable: undefined,
      prepareId: undefined,
      userMessage: undefined,
    });

    // FeeRateOutOfRange (feature customFeeRate of wallet-api) keeps the bounds of a custom fee rate, 0.1 sat/vB steps.
    mockFetch.mockResolvedValueOnce(
      response({
        ok: false,
        status: 422,
        json: async () => ({
          statusCode: 422,
          message: 'FeeRateOutOfRange',
          code: 'FeeRateOutOfRange',
          retryable: false,
          userMessage: 'Not possible.',
          min: 0.1,
          max: 12.5,
        }),
      }),
    );
    await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      code: 'FeeRateOutOfRange',
      min: 0.1,
      max: 12.5,
    });
    mockFetch.mockResolvedValueOnce(
      response({ ok: false, status: 422, json: async () => ({ statusCode: 422, message: 'x', min: '1', max: '9' }) }),
    );
    await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject({ min: undefined, max: undefined });

    // PaymentSpedUp (feature bitcoinSpeedUp of wallet-api) keeps the speed-up that is in a block instead; only text.
    mockFetch.mockResolvedValueOnce(
      response({
        ok: false,
        status: 409,
        json: async () => ({ statusCode: 409, message: 'PaymentSpedUp', code: 'PaymentSpedUp', replacedBy: 'ab12' }),
      }),
    );
    await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject({ replacedBy: 'ab12' });
    mockFetch.mockResolvedValueOnce(
      response({ ok: false, status: 409, json: async () => ({ statusCode: 409, message: 'x', replacedBy: 7 }) }),
    );
    await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject({ replacedBy: undefined });

    // A refusal to wait of wallet-api keeps its whole seconds; anything else under the name is not taken.
    mockFetch.mockResolvedValueOnce(
      response({
        ok: false,
        status: 429,
        json: async () => ({ statusCode: 429, message: 'x', code: 'EmailLoginRateLimited', retryAfter: 30 }),
      }),
    );
    await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      code: 'EmailLoginRateLimited',
      retryAfter: 30,
    });
    mockFetch.mockResolvedValueOnce(
      response({ ok: false, status: 503, json: async () => ({ statusCode: 503, message: 'x', retryAfter: 1.5 }) }),
    );
    await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject({ retryAfter: undefined });

    mockFetch.mockResolvedValueOnce(
      response({ ok: false, status: 502, statusText: 'Bad Gateway', json: () => Promise.reject(new Error('html')) }),
    );
    await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      statusCode: 502,
      message: 'Bad Gateway',
    });

    const bare = response({ ok: false, status: 500, statusText: undefined, json: async () => ({}) });
    mockFetch.mockResolvedValueOnce(bare);
    await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      statusCode: 500,
      message: 'Unknown error',
    });
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });
});

describe('useApi 401 handling', () => {
  const unauthorized = () =>
    response({ ok: false, status: 401, json: async () => ({ statusCode: 401, message: 'Unauthorized' }) });

  it('leaves the session alone when the call skips auth handling', async () => {
    mockFetch.mockResolvedValueOnce(unauthorized());
    await expect(useApi().call({ url: 'a', method: 'GET', skipAuthHandling: true })).rejects.toMatchObject({
      statusCode: 401,
    });
    expect(mockSetAuthToken).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('leaves the session alone for a call without a token', async () => {
    mockFetch.mockResolvedValueOnce(unauthorized());
    await expect(useApi().call({ url: 'a', method: 'GET', token: false })).rejects.toMatchObject({ statusCode: 401 });
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });

  it('clears the session when the rejected token is still the stored one', async () => {
    mockFetch.mockResolvedValueOnce(unauthorized());
    await expect(useApi().call({ url: 'a', method: 'GET' })).rejects.toMatchObject({ statusCode: 401 });
    expect(mockSetAuthToken).toHaveBeenCalledWith(undefined);
  });

  it('retries with a refreshed session', async () => {
    mockGetAuthToken.mockReturnValueOnce('old').mockReturnValue('new');
    mockFetch.mockResolvedValueOnce(unauthorized());
    await expect(useApi().call({ url: 'a', method: 'GET' })).resolves.toEqual({ result: 1 });
    expect(lastCall()[1].headers.Authorization).toBe('Bearer new');
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });

  it('gives up when the session was cleared in the meantime', async () => {
    mockGetAuthToken.mockReturnValueOnce('old').mockReturnValue(undefined);
    mockFetch.mockResolvedValueOnce(unauthorized());
    await expect(useApi().call({ url: 'a', method: 'GET' })).rejects.toMatchObject({ statusCode: 401 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });
});
