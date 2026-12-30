import { DfxHttpClient, RequestConfig } from '../client/DfxHttpClient';
import { WalletApi } from '../client/WalletApi';
import { WalletApiUrl, walletEsploraPath, walletSegment } from '../definitions/wallet-api';

// Wallet client rule (packages/wallet/README.md, "Wallet client rule"): the passkey wallet talks to wallet-api only.
// WalletApi is its only client, so every one of its calls must address a path below `<api>/v1/wallet/` and nothing
// else: no absolute URL, no other API version, no other route of the DFX API, also not with a caller-supplied path
// that tries to leave `wallet/` (`..`, an encoded dot, `?`, `#`). `useWalletApi` of @dfx.swiss/react builds its calls
// from the same WalletApiUrl table, which is checked here as well. A URL counts by its path after normalisation, the
// way `fetch` resolves it.

const API_URL = 'https://api.example/v1';
const WALLET_PATH = '/v1/wallet/';

const SESSION_METHODS = new Set(['setSessionToken', 'getSessionToken']);

/** Caller-supplied values that try to leave `wallet/`. */
const HOSTILE = [
  '../../user',
  'a/../../user',
  '/../user',
  './x',
  '%2e%2e/%2e%2e/user',
  '%2E%2e/%2e%2E/user',
  '.%2E/user',
  '..%2F..%2Fuser',
  '..\\..\\user',
  '%2e%2e%5c%2e%2e%5cuser',
  'x?y=1#z',
  '..',
];

/** Every request method of WalletApi, found on its prototype, so a new method is checked without a change here. */
function requestMethods(): string[] {
  return Object.getOwnPropertyNames(WalletApi.prototype).filter(
    (name) =>
      name !== 'constructor' &&
      !SESSION_METHODS.has(name) &&
      typeof (WalletApi.prototype as unknown as Record<string, unknown>)[name] === 'function' &&
      !name.startsWith('publicCall') &&
      !name.startsWith('sessionCall'),
  );
}

/** Whether `url`, resolved like `fetch` does, stays below `<api>/v1/wallet/`. */
function staysInWallet(url: string): boolean {
  const resolved = new URL(url);
  return resolved.origin === new URL(API_URL).origin && resolved.pathname.startsWith(WALLET_PATH);
}

/**
 * Arguments of their own for the methods that check the shape of their argument before they send anything and so
 * refuse the generic harmless arguments without a request: `saveWalletSettings` needs an object naming a setting.
 */
const OWN_HARMLESS_ARGUMENTS: Readonly<Record<string, unknown[]>> = {
  saveWalletSettings: [{ currency: 'CHF' }, 'token'],
};

async function requestedUrls(
  fetchFn: jest.Mock,
  args: unknown[],
  own: Readonly<Record<string, unknown[]>> = {},
): Promise<{ method: string; urls: string[] }[]> {
  const http = new DfxHttpClient({ apiUrl: API_URL, fetchFn: fetchFn as unknown as typeof fetch });
  const absolute = jest.spyOn(http, 'requestAbsolute');
  const api = new WalletApi(http);
  api.setSessionToken('wallet-token');
  const result: { method: string; urls: string[] }[] = [];
  for (const method of requestMethods()) {
    fetchFn.mockClear();
    const call = (api as unknown as Record<string, (...rest: unknown[]) => Promise<unknown>>)[method].bind(api);
    // Called the way callers do: a refused argument rejects (the methods are async), so `.catch` sees it.
    await call(...(own[method] ?? args)).catch(() => undefined);
    const urls = fetchFn.mock.calls.map(([url]) => String(url));
    absolute.mock.calls.forEach(([config]) => urls.push(`requestAbsolute ${(config as RequestConfig).url}`));
    absolute.mockClear();
    result.push({ method, urls });
  }
  return result;
}

describe('wallet client rule: WalletApi addresses wallet-api only', () => {
  const fetchFn = jest.fn(async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Map([['content-type', 'application/json']]),
    json: async () => ({}),
    text: async () => '',
    blob: async () => new Blob(),
  }));

  it('finds the request methods of WalletApi', () => {
    expect(requestMethods()).toEqual(expect.arrayContaining(['registerBegin', 'bitcoinAccount', 'esplora']));
  });

  it('checks every Spark route of the device signer as well', async () => {
    const spark = requestMethods().filter((name) => name.startsWith('spark'));
    expect(spark.sort()).toEqual(
      [
        'sparkIdentityChallenge',
        'sparkStartSession',
        'sparkEndSession',
        'sparkState',
        'sparkSignRequests',
        'sparkAnswerSignRequest',
        'sparkRefuseSignRequest',
        'sparkPayments',
        'sparkCreateReceive',
        'sparkReceive',
        'sparkCreateSend',
        'sparkSend',
        'sparkSignSend',
        'sparkRefuseSend',
        'sparkRenewSend',
        'sparkConfirmSend',
        'sparkConfirmSendBegin',
        'sparkSends',
        'sparkLightningAddress',
      ].sort(),
    );
    const calls = (await requestedUrls(fetchFn, ['0193002d-0000-7000-8000-000000000042', {}, 'token'])).filter(
      ({ method }) => method.startsWith('spark'),
    );
    expect(calls).toHaveLength(spark.length);
    for (const { method, urls } of calls) {
      expect({ method, count: urls.length }).toEqual({ method, count: 1 });
      expect(new URL(urls[0]).pathname.startsWith('/v1/wallet/spark/')).toBe(true);
      expect(staysInWallet(urls[0])).toBe(true);
    }
  });

  it('keeps every WalletApiUrl entry below wallet/, also with hostile arguments', () => {
    const outside: string[] = [];
    for (const [name, value] of Object.entries(WalletApiUrl)) {
      for (const argument of ['x', ...HOSTILE]) {
        for (const args of [
          ['Bitcoin', argument],
          [argument, 'x'],
          [argument, argument],
        ]) {
          let url: string;
          try {
            url = typeof value === 'function' ? (value as (...rest: string[]) => string)(...args) : value;
          } catch {
            continue; // refused
          }
          if (url.includes('://') || !staysInWallet(`${API_URL}/${url}`)) {
            outside.push(`${name}(${args.join(', ')}): ${url}`);
          }
        }
      }
    }
    expect(outside).toEqual([]);
  });

  it('sends every request below <api>/v1/wallet/ and none with harmless arguments is silent', async () => {
    const calls = await requestedUrls(fetchFn, ['Bitcoin', 'blocks/tip/height', {}, 'token'], OWN_HARMLESS_ARGUMENTS);
    const outside = calls.flatMap(({ method, urls }) =>
      urls.filter((url) => !staysInWallet(url)).map((url) => `${method}: ${url}`),
    );
    const silent = calls.filter(({ urls }) => urls.length === 0).map(({ method }) => method);
    expect({ outside, silent }).toEqual({ outside: [], silent: [] });
  });

  it.each(HOSTILE)('sends no request outside <api>/v1/wallet/ for the argument %s', async (argument) => {
    const calls = [
      ...(await requestedUrls(fetchFn, ['Bitcoin', argument, {}, 'token'])),
      ...(await requestedUrls(fetchFn, [argument, argument, {}, 'token'])),
    ];
    const outside = calls.flatMap(({ method, urls }) =>
      urls.filter((url) => url.startsWith('requestAbsolute') || !staysInWallet(url)).map((url) => `${method}: ${url}`),
    );
    expect(outside).toEqual([]);
  });

  it.each(requestMethods())('%s returns a promise and does not throw synchronously', async (method) => {
    const api = new WalletApi(new DfxHttpClient({ apiUrl: API_URL, fetchFn: fetchFn as unknown as typeof fetch }));
    const call = (api as unknown as Record<string, (...rest: unknown[]) => Promise<unknown>>)[method].bind(api);
    let result: Promise<unknown> | undefined;
    expect(() => {
      result = call('..', '..', {}, 'token');
    }).not.toThrow();
    expect(result).toBeInstanceOf(Promise);
    await result?.catch(() => undefined);
  });

  it('rejects a . or .. segment in list, lightningAddress, evmRpc and the Bitcoin calls', async () => {
    const api = new WalletApi(new DfxHttpClient({ apiUrl: API_URL, fetchFn: fetchFn as unknown as typeof fetch }));
    fetchFn.mockClear();
    await expect(api.list('..')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.lightningAddress('..')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.lightningAddress('.')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.evmRpc('..', {} as never)).rejects.toThrow('Path segment leaves wallet-api');
    const blockchain = '..' as unknown as 'Bitcoin';
    await expect(api.bitcoinAccount(blockchain, {} as never)).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.bitcoinFees(blockchain)).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.bitcoinPrepare(blockchain, {} as never)).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.bitcoinSubmit(blockchain, {} as never)).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.bitcoinCancelPrepare('BitcoinRegtest', '..')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.bitcoinCheckPrepare('BitcoinRegtest', '..')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.bitcoinBalanceHistory(blockchain, {} as never)).rejects.toThrow('Path segment leaves wallet-api');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('refuses a dot segment in every form and encodes everything else', () => {
    for (const value of ['.', '..', '%2e', '%2E%2e', '.%2e']) {
      expect(() => walletSegment(decodeURIComponent(value))).toThrow('Path segment leaves wallet-api');
    }
    expect(walletSegment('user@x.example')).toBe('user%40x.example');
    expect(walletSegment('%2e%2e')).toBe('%252e%252e');
    // A backslash or a slash inside a segment is encoded, so neither can split it into a dot segment.
    expect(walletSegment('..\\..\\user')).toBe('..%5C..%5Cuser');
    expect(walletSegment('../user')).toBe('..%2Fuser');
  });

  it('refuses an Esplora path with a . or .. segment and encodes every other segment', async () => {
    const api = new WalletApi(new DfxHttpClient({ apiUrl: API_URL, fetchFn: fetchFn as unknown as typeof fetch }));
    fetchFn.mockClear();
    await expect(api.esplora('Bitcoin', '../../user')).rejects.toThrow('Esplora path leaves wallet-api');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(() => walletEsploraPath('a/./b')).toThrow('Esplora path leaves wallet-api');
    expect(walletEsploraPath('//blocks/tip/height')).toBe('blocks/tip/height');
    expect(walletEsploraPath('%2e%2e/x?y#z')).toBe('%252e%252e/x%3Fy%23z');
  });
});
