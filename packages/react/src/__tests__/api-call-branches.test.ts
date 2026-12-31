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

    // DestinationUnsupported keeps the reason why an EVM text cannot be paid; only text.
    for (const [reason, kept] of [
      ['nameNotSupported', 'nameNotSupported'],
      [7, undefined],
    ]) {
      mockFetch.mockResolvedValueOnce(
        response({ ok: false, status: 400, json: async () => ({ statusCode: 400, message: 'x', reason }) }),
      );
      const refused = { reason: kept, openCryptoPayId: undefined };
      await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject(refused);
    }
    // PaymentUnresolved keeps the OpenCryptoPay payment that is still being sent.
    mockFetch.mockResolvedValueOnce(
      response({
        ok: false,
        status: 409,
        json: async () => ({ statusCode: 409, message: 'x', code: 'PaymentUnresolved', openCryptoPayId: 'ocp-1' }),
      }),
    );
    await expect(api.call({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      openCryptoPayId: 'ocp-1',
      reason: undefined,
    });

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

  it.each<[string, number, unknown, true | undefined]>([
    ['a gateway answers 502 with the body of a refusal', 502, 400, true],
    ['a refusal names a server error', 400, 502, true],
    ['the body names the status as text', 400, '400', true],
    ['the body names null', 400, null, true],
    ['the body names the same status', 400, 400, undefined],
    ['the body names none', 400, undefined, undefined],
  ])(
    'keeps the status of the body, and beside it the one of the answer, when %s',
    async (_l, status, named, conflict) => {
      const json = async () => ({ statusCode: named, message: 'x', code: 'X' });
      mockFetch.mockResolvedValueOnce(response({ ok: false, status, json }));
      await expect(useApi().call({ url: 'a', method: 'POST' })).rejects.toMatchObject({
        statusCode: named ?? status,
        httpStatus: status,
        code: 'X',
        statusConflict: conflict,
      });
    },
  );
});

describe('useApi 401 handling', () => {
  const unauthorized = () =>
    response({ ok: false, status: 401, json: async () => ({ statusCode: 401, message: 'Unauthorized' }) });

  it('sends nothing again and keeps the session after a 401 whose body names a 502', async () => {
    const refreshed = token({ account: 1, exp: 2 });
    for (const current of [token({ account: 1, exp: 1 }), refreshed]) {
      mockFetch.mockClear();
      mockGetAuthToken.mockReturnValueOnce(token({ account: 1, exp: 1 })).mockReturnValue(current);
      const json = async () => ({ statusCode: 502, message: 'x' });
      mockFetch.mockResolvedValueOnce(response({ ok: false, status: 401, json }));
      const error = { statusCode: 502, httpStatus: 401 };
      await expect(useApi().call({ url: 'a', method: 'POST', data: { a: 1 } })).rejects.toMatchObject(error);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockSetAuthToken).not.toHaveBeenCalled();
    }
  });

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

  // A session token as the API issues it: a JWT whose claims name the account.
  const token = (claims: Record<string, unknown>) =>
    `header.${Buffer.from(JSON.stringify(claims)).toString('base64').replace(/=+$/, '')}.signature`;

  it('retries with a refreshed session of the same account', async () => {
    const refreshed = token({ account: 1, exp: 2 });
    mockGetAuthToken.mockReturnValueOnce(token({ account: 1, exp: 1 })).mockReturnValue(refreshed);
    mockFetch.mockResolvedValueOnce(unauthorized());
    await expect(useApi().call({ url: 'a', method: 'GET' })).resolves.toEqual({ result: 1 });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(lastCall()[1].headers.Authorization).toBe(`Bearer ${refreshed}`);
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });

  // The request was made for one account; a session of another account that signed in meanwhile never receives it.
  it.each([
    ['another account signed in meanwhile', token({ account: 1 }), token({ account: 2 })],
    ['the refused token names no account', token({ user: 1 }), token({ user: 1, exp: 2 })],
    ['the current token names no account', token({ account: 1 }), token({ user: 1 })],
    ['the refused token is no JWT', 'old', token({ account: 1 })],
    ['the current token is no JWT', token({ account: 1 }), 'new'],
  ])('does not send the call again when %s', async (_, refused, current) => {
    mockGetAuthToken.mockReturnValueOnce(refused).mockReturnValue(current);
    mockFetch.mockResolvedValueOnce(unauthorized());
    await expect(useApi().call({ url: 'a', method: 'GET' })).rejects.toMatchObject({ statusCode: 401 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });

  it('does not send a call made without a session again with a session that started meanwhile', async () => {
    mockGetAuthToken.mockReturnValueOnce(undefined).mockReturnValue(token({ account: 1 }));
    mockFetch.mockResolvedValueOnce(unauthorized());
    await expect(useApi().call({ url: 'a', method: 'GET' })).rejects.toMatchObject({ statusCode: 401 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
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
