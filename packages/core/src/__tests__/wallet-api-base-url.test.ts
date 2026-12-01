import { DfxHttpClient, RequestConfig } from '../client/DfxHttpClient';
import { WalletApi } from '../client/WalletApi';
import { WalletApiUrl } from '../definitions/wallet-api';

// Wallet client rule (packages/wallet/README.md, "Wallet client rule"): the passkey wallet talks to wallet-api only. WalletApi is its
// only client, so every one of its calls must address a path below `<api>/v1/wallet/` and nothing else: no absolute
// URL, no other API version, no other route of the DFX API. `useWalletApi` of @dfx.swiss/react builds its calls from
// the same WalletApiUrl table, which is checked here as well.

const API_URL = 'https://api.example/v1';
const WALLET_BASE = 'https://api.example/v1/wallet/';

const SESSION_METHODS = new Set(['setSessionToken', 'getSessionToken']);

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

/** Arguments that pass the client side of every method: a blockchain id, a path, a request body, a token. */
const ARGUMENTS = ['Bitcoin', 'blocks/tip/height', {}, 'token'];

async function requestedUrls(fetchFn: jest.Mock): Promise<{ method: string; urls: string[] }[]> {
  const http = new DfxHttpClient({ apiUrl: API_URL, fetchFn: fetchFn as unknown as typeof fetch });
  const absolute = jest.spyOn(http, 'requestAbsolute');
  const api = new WalletApi(http);
  api.setSessionToken('wallet-token');
  const result: { method: string; urls: string[] }[] = [];
  for (const method of requestMethods()) {
    fetchFn.mockClear();
    await (api as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)
      [method](...ARGUMENTS)
      .catch(() => undefined);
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
    expect(requestMethods()).toEqual(expect.arrayContaining(['registerBegin', 'bitcoinAccount', 'bitcoinSubmit']));
  });

  it('keeps every WalletApiUrl entry a relative path below wallet/', () => {
    const outside = Object.entries(WalletApiUrl)
      .map(([name, value]) => [
        name,
        typeof value === 'function' ? (value as (...args: string[]) => string)('Bitcoin', 'x') : value,
      ])
      .filter(([, url]) => !/^wallet\/[^?]/.test(url) || url.includes('..') || url.includes('://'))
      .map(([name, url]) => `${name}: ${url}`);
    expect(outside).toEqual([]);
  });

  it('sends every request below <api>/v1/wallet/', async () => {
    const calls = await requestedUrls(fetchFn);
    const outside = calls.flatMap(({ method, urls }) =>
      urls.filter((url) => !url.startsWith(WALLET_BASE) || url.includes('/../')).map((url) => `${method}: ${url}`),
    );
    const silent = calls.filter(({ urls }) => urls.length === 0).map(({ method }) => method);
    expect({ outside, silent }).toEqual({ outside: [], silent: [] });
  });
});
