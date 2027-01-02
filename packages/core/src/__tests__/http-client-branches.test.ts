import { ApiException, DfxHttpClient, ResponseType } from '../index';

type FetchMock = jest.Mock<Promise<unknown>, [string, RequestInit]>;

function response(init: Partial<Record<string, unknown>> = {}): unknown {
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

function client(fetchFn: FetchMock, apiUrl = 'https://api.example/v1/'): DfxHttpClient {
  return new DfxHttpClient({ apiUrl, fetchFn: fetchFn as unknown as typeof fetch });
}

function lastInit(fetchFn: FetchMock): RequestInit & { headers: Record<string, string> } {
  return fetchFn.mock.calls[fetchFn.mock.calls.length - 1][1] as RequestInit & { headers: Record<string, string> };
}

describe('DfxHttpClient', () => {
  it('falls back to the global fetch', async () => {
    const original = globalThis.fetch;
    const fetchFn = jest.fn().mockResolvedValue(response());
    globalThis.fetch = fetchFn as unknown as typeof fetch;
    try {
      const http = new DfxHttpClient({ apiUrl: 'https://api.example' });
      await expect(http.request({ url: 'x', method: 'GET' })).resolves.toEqual({ result: 1 });
      expect(fetchFn).toHaveBeenCalledWith('https://api.example/v1/x', expect.anything());
    } finally {
      globalThis.fetch = original;
    }
  });

  it('derives the base URL and the default version from the API URL', async () => {
    const fetchFn: FetchMock = jest.fn().mockResolvedValue(response());
    const http = client(fetchFn, 'https://api.example/v2/');
    expect(http.getApiUrl()).toBe('https://api.example/v2');
    expect(http.getBaseUrl()).toBe('https://api.example');

    await http.request({ url: 'buy', method: 'GET' });
    expect(fetchFn.mock.calls[0][0]).toBe('https://api.example/v2/buy');

    await http.request({ url: 'buy', method: 'GET', version: 'v3' });
    expect(fetchFn.mock.calls[1][0]).toBe('https://api.example/v3/buy');

    const plain = client(fetchFn, 'https://api.example');
    await plain.request({ url: '/sell', method: 'GET' });
    expect(fetchFn.mock.calls[2][0]).toBe('https://api.example/v1/sell');
  });

  it('sends the stored token, an explicit token or none', async () => {
    const fetchFn: FetchMock = jest.fn().mockResolvedValue(response());
    const http = client(fetchFn);

    await http.request({ url: 'a', method: 'GET' });
    expect(lastInit(fetchFn).headers.Authorization).toBeUndefined();

    http.setToken('stored');
    expect(http.getToken()).toBe('stored');
    await http.request({ url: 'a', method: 'GET' });
    expect(lastInit(fetchFn).headers.Authorization).toBe('Bearer stored');

    await http.request({ url: 'a', method: 'GET', token: 'explicit' });
    expect(lastInit(fetchFn).headers.Authorization).toBe('Bearer explicit');

    await http.request({ url: 'a', method: 'GET', token: false });
    expect(lastInit(fetchFn).headers.Authorization).toBeUndefined();
  });

  it('builds JSON, raw and empty bodies with extra headers', async () => {
    const fetchFn: FetchMock = jest.fn().mockResolvedValue(response());
    const http = client(fetchFn);

    await http.request({ url: 'a', method: 'POST', data: { a: 1 }, headers: { 'X-Extra': 'y' } });
    expect(lastInit(fetchFn)).toEqual({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Extra': 'y' },
      body: '{"a":1}',
    });

    const form = 'raw-body';
    await http.request({ url: 'a', method: 'PUT', data: form, noJson: true });
    expect(lastInit(fetchFn)).toEqual({ method: 'PUT', headers: {}, body: form });

    await http.request({ url: 'a', method: 'DELETE' });
    expect(lastInit(fetchFn).body).toBeUndefined();
  });

  it('requests absolute URLs as given', async () => {
    const fetchFn: FetchMock = jest.fn().mockResolvedValue(response());
    await client(fetchFn).requestAbsolute({ url: 'https://kyc.example/step', method: 'GET' });
    expect(fetchFn.mock.calls[0][0]).toBe('https://kyc.example/step');
  });

  it('reads JSON, text and blob responses', async () => {
    const fetchFn: FetchMock = jest.fn();
    const http = client(fetchFn);

    fetchFn.mockResolvedValueOnce(response({ json: () => Promise.reject(new Error('empty')) }));
    await expect(http.request({ url: 'a', method: 'GET', responseType: ResponseType.JSON })).resolves.toBeUndefined();

    fetchFn.mockResolvedValueOnce(response());
    await expect(http.request({ url: 'a', method: 'GET', responseType: ResponseType.TEXT })).resolves.toBe('text');

    fetchFn.mockResolvedValueOnce(response());
    await expect(http.request({ url: 'a', method: 'GET', responseType: ResponseType.BLOB })).resolves.toEqual({
      data: 'blob',
      headers: { 'content-type': 'application/pdf' },
    });

    fetchFn.mockResolvedValueOnce(response());
    const unknownType = 'xml' as unknown as ResponseType;
    const unknownCall = http.request({ url: 'a', method: 'GET', responseType: unknownType });
    await expect(unknownCall).rejects.toThrow('Unknown response type');
  });

  it('runs the special handling only on its status code', async () => {
    const fetchFn: FetchMock = jest.fn();
    const http = client(fetchFn);
    const action = jest.fn();

    fetchFn.mockResolvedValueOnce(response());
    await http.request({ url: 'a', method: 'GET', specialHandling: { statusCode: 403, action } });
    expect(action).not.toHaveBeenCalled();

    fetchFn.mockResolvedValueOnce(response({ status: 403 }));
    await http.request({ url: 'a', method: 'GET', specialHandling: { statusCode: 403, action } });
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('turns network failures into status 0', async () => {
    const fetchFn: FetchMock = jest.fn();
    const http = client(fetchFn);

    fetchFn.mockRejectedValueOnce(new Error('offline'));
    await expect(http.request({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      statusCode: 0,
      message: 'Network error: offline',
    });

    fetchFn.mockRejectedValueOnce('aborted');
    await expect(http.request({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      statusCode: 0,
      message: 'Network error: aborted',
    });
  });

  it('hands a signal to the request and turns its abort into status 0', async () => {
    const fetchFn: FetchMock = jest.fn(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const controller = new AbortController();
    const call = client(fetchFn).request({ url: 'a', method: 'GET', signal: controller.signal });
    expect(lastInit(fetchFn).signal).toBe(controller.signal);
    controller.abort();
    await expect(call).rejects.toMatchObject({ statusCode: 0, message: 'Network error: aborted' });
  });

  it.each([
    ['a JSON body', { responseType: ResponseType.JSON }, {}],
    ['a text body', { responseType: ResponseType.TEXT }, {}],
    ['a blob body', { responseType: ResponseType.BLOB }, {}],
    ['the body of an error', {}, { ok: false, status: 500 }],
  ])('turns an abort while %s is read into status 0', async (_label, config, init) => {
    const controller = new AbortController();
    const body = () =>
      new Promise((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const fetchFn: FetchMock = jest.fn().mockResolvedValue(response({ json: body, text: body, blob: body, ...init }));
    const call = client(fetchFn).request({ url: 'a', method: 'GET', signal: controller.signal, ...config });
    // The headers have arrived and the body is being read.
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await expect(call).rejects.toMatchObject({ statusCode: 0, message: 'Network error: aborted' });
  });

  it.each([
    ['a JSON body', { responseType: ResponseType.JSON }, {}],
    ['a text body', { responseType: ResponseType.TEXT }, {}],
    ['a blob body', { responseType: ResponseType.BLOB }, {}],
    ['the body of an error', {}, { ok: false, status: 500 }],
  ])('rejects with status 0 when %s is still read to its end after an abort', async (_label, config, init) => {
    const controller = new AbortController();
    const body = async () => {
      controller.abort();
      return {};
    };
    const fetchFn: FetchMock = jest.fn().mockResolvedValue(response({ json: body, text: body, blob: body, ...init }));
    const call = client(fetchFn).request({ url: 'a', method: 'GET', signal: controller.signal, ...config });
    await expect(call).rejects.toMatchObject({ statusCode: 0, message: 'Network error: aborted' });
  });

  it('rejects with status 0, without the special handling, when the headers still arrive after an abort', async () => {
    const controller = new AbortController();
    const fetchFn: FetchMock = jest.fn().mockImplementation(async () => {
      controller.abort();
      return response({ status: 403 });
    });
    const action = jest.fn();
    const specialHandling = { statusCode: 403, action };
    const call = client(fetchFn).request({ url: 'a', method: 'GET', signal: controller.signal, specialHandling });
    await expect(call).rejects.toMatchObject({ statusCode: 0, message: 'Network error: aborted' });
    expect(action).not.toHaveBeenCalled();
  });

  it('leaves the error of a text body that breaks off without an abort as it is', async () => {
    const broken = new Error('broken');
    const fetchFn: FetchMock = jest.fn().mockResolvedValue(response({ text: () => Promise.reject(broken) }));
    const call = client(fetchFn).request({ url: 'a', method: 'GET', responseType: ResponseType.TEXT });
    await expect(call).rejects.toBe(broken);
  });

  it('turns error responses into ApiException', async () => {
    const fetchFn: FetchMock = jest.fn();
    const http = client(fetchFn);

    fetchFn.mockResolvedValueOnce(
      response({
        ok: false,
        status: 401,
        json: async () => ({ statusCode: 401, message: 'merged', code: 'Merged', switchToCode: 'abc' }),
      }),
    );
    const error = await http.request({ url: 'a', method: 'GET' }).catch((e) => e);
    expect(error).toBeInstanceOf(ApiException);
    expect(error).toMatchObject({
      name: 'ApiException',
      statusCode: 401,
      message: 'merged',
      code: 'Merged',
      switchToCode: 'abc',
      retryable: undefined,
      prepareId: undefined,
      userMessage: undefined,
    });

    // wallet-api's refusals of the payment routes carry a retry hint, and PaymentUnresolved the payment.
    fetchFn.mockResolvedValueOnce(
      response({
        ok: false,
        status: 409,
        json: async () => ({
          statusCode: 409,
          message: 'PaymentUnresolved',
          userMessage: 'Another payment is being sent.',
          code: 'PaymentUnresolved',
          retryable: true,
          prepareId: 'p-1',
          openCryptoPayId: '0193002d-0000-7000-8000-0000000000c1',
        }),
      }),
    );
    await expect(http.request({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      statusCode: 409,
      message: 'PaymentUnresolved',
      userMessage: 'Another payment is being sent.',
      code: 'PaymentUnresolved',
      retryable: true,
      prepareId: 'p-1',
      openCryptoPayId: '0193002d-0000-7000-8000-0000000000c1',
    });
    // Fields of another type are not taken.
    fetchFn.mockResolvedValueOnce(
      response({
        ok: false,
        status: 409,
        json: async () => ({
          statusCode: 409,
          message: 'x',
          code: 'X',
          retryable: 'true',
          prepareId: 7,
          userMessage: 1,
          sendId: 9,
          openCryptoPayId: 3,
          reason: 9,
        }),
      }),
    );
    const odd = (await http.request({ url: 'a', method: 'GET' }).catch((e) => e)) as ApiException;
    expect(odd.reason).toBeUndefined();
    expect(odd.retryable).toBeUndefined();
    expect(odd.prepareId).toBeUndefined();
    expect(odd.userMessage).toBeUndefined();
    expect(odd.sendId).toBeUndefined();
    expect(odd.openCryptoPayId).toBeUndefined();

    // PrepareExpired names why the prepared payment can no longer be sent.
    fetchFn.mockResolvedValueOnce(
      response({
        ok: false,
        status: 410,
        json: async () => ({ statusCode: 410, message: 'x', code: 'PrepareExpired', reason: 'inputsSpent' }),
      }),
    );
    await expect(http.request({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      code: 'PrepareExpired',
      reason: 'inputsSpent',
    });

    // SparkInvoiceSendOpen names the send that holds the invoice.
    fetchFn.mockResolvedValueOnce(
      response({
        ok: false,
        status: 409,
        json: async () => ({
          statusCode: 409,
          message: 'SparkInvoiceSendOpen',
          code: 'SparkInvoiceSendOpen',
          retryable: true,
          userMessage: 'A payment to this invoice is open.',
          sendId: '5d3c6f0e-8f2b-4a7e-9c55-2c1d7e0a9b11',
        }),
      }),
    );
    await expect(http.request({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      code: 'SparkInvoiceSendOpen',
      sendId: '5d3c6f0e-8f2b-4a7e-9c55-2c1d7e0a9b11',
      prepareId: undefined,
    });

    // DestinationUnsupported says why an EVM text cannot be paid.
    fetchFn.mockResolvedValueOnce(
      response({
        ok: false,
        status: 400,
        json: async () => ({ statusCode: 400, message: 'x', code: 'DestinationUnsupported', reason: 'assetNotListed' }),
      }),
    );
    await expect(http.request({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      code: 'DestinationUnsupported',
      reason: 'assetNotListed',
      openCryptoPayId: undefined,
    });

    // FeeRateOutOfRange (feature customFeeRate of wallet-api) carries the bounds of a custom fee rate, in 0.1 sat/vB
    // steps: the lowest is 0.1.
    fetchFn.mockResolvedValueOnce(
      response({
        ok: false,
        status: 422,
        json: async () => ({
          statusCode: 422,
          message: 'FeeRateOutOfRange',
          userMessage: 'Not possible.',
          code: 'FeeRateOutOfRange',
          retryable: false,
          min: 0.1,
          max: 12.5,
        }),
      }),
    );
    await expect(http.request({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      statusCode: 422,
      code: 'FeeRateOutOfRange',
      retryable: false,
      min: 0.1,
      max: 12.5,
    });
    // Bounds that are no finite number are not taken.
    fetchFn.mockResolvedValueOnce(
      response({
        ok: false,
        status: 422,
        json: async () => ({ statusCode: 422, message: 'x', code: 'X', min: '1', max: null }),
      }),
    );
    const bounds = (await http.request({ url: 'a', method: 'GET' }).catch((e) => e)) as ApiException;
    expect(bounds.min).toBeUndefined();
    expect(bounds.max).toBeUndefined();
    expect(bounds.replacedBy).toBeUndefined();
    expect(bounds.retryAfter).toBeUndefined();

    // PaymentSpedUp (feature bitcoinSpeedUp of wallet-api) names the speed-up that is in a block instead; only text.
    fetchFn.mockResolvedValueOnce(
      response({
        ok: false,
        status: 409,
        json: async () => ({ statusCode: 409, message: 'PaymentSpedUp', code: 'PaymentSpedUp', replacedBy: 'ab12' }),
      }),
    );
    await expect(http.request({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      code: 'PaymentSpedUp',
      replacedBy: 'ab12',
    });
    fetchFn.mockResolvedValueOnce(
      response({ ok: false, status: 409, json: async () => ({ statusCode: 409, message: 'x', replacedBy: 7 }) }),
    );
    const notText = (await http.request({ url: 'a', method: 'GET' }).catch((e) => e)) as ApiException;
    expect(notText.replacedBy).toBeUndefined();

    // A refusal to wait of wallet-api carries whole seconds: 429 rate limits and 503 ChallengeLockBusy.
    for (const [status, code, retryAfter] of [
      [429, 'EmailLoginRateLimited', 30],
      [503, 'ChallengeLockBusy', 2],
    ] as const) {
      fetchFn.mockResolvedValueOnce(
        response({ ok: false, status, json: async () => ({ statusCode: status, message: code, code, retryAfter }) }),
      );
      await expect(http.request({ url: 'a', method: 'GET' })).rejects.toMatchObject({
        statusCode: status,
        code,
        retryAfter,
      });
    }
    fetchFn.mockResolvedValueOnce(
      response({ ok: false, status: 429, json: async () => ({ statusCode: 429, message: 'x', retryAfter: '30' }) }),
    );
    const text = (await http.request({ url: 'a', method: 'GET' }).catch((e) => e)) as ApiException;
    expect(text.retryAfter).toBeUndefined();

    fetchFn.mockResolvedValueOnce(
      response({ ok: false, status: 502, statusText: 'Bad Gateway', json: () => Promise.reject(new Error('html')) }),
    );
    await expect(http.request({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      statusCode: 502,
      message: 'Bad Gateway',
      code: undefined,
    });

    const bare = response({ ok: false, status: 500, statusText: undefined, json: async () => ({}) });
    fetchFn.mockResolvedValueOnce(bare);
    await expect(http.request({ url: 'a', method: 'GET' })).rejects.toMatchObject({
      statusCode: 500,
      message: 'Unknown error',
    });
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
      const http = client(jest.fn().mockResolvedValue(response({ ok: false, status, json })));
      const error = (await http.request({ url: 'a', method: 'POST' }).catch((e) => e)) as ApiException;
      expect(error).toMatchObject({ statusCode: named ?? status, httpStatus: status, message: 'x', code: 'X' });
      expect(error.statusConflict).toBe(conflict);
    },
  );
});
