import { ApiKeyType, DfxApiClient, UserUrl } from '../index';
import type { ApiKeyInfo } from '../index';

// The history API key calls as a consumer reaches them: client.user of a DfxApiClient from the package root, through
// the real HTTP client. Route, method, body and the session token are checked per call.

const API = 'https://api.dfx.swiss/v1';

const accountKey: ApiKeyInfo = {
  type: ApiKeyType.ACCOUNT,
  key: 'account-key',
  filter: ['buy', 'sell'],
  lastUsed: '2026-12-20T10:00:00.000Z' as unknown as Date,
};

const walletKey: ApiKeyInfo = {
  type: ApiKeyType.WALLET,
  key: 'wallet-key',
  address: '0xabc',
  label: 'Old wallet',
};

/** A client with the session token set whose fetch answers `body`, or an empty body when `body` is undefined. */
function createClient(body?: unknown) {
  const json = body === undefined ? jest.fn().mockRejectedValue(new SyntaxError()) : jest.fn().mockResolvedValue(body);
  const fetchFn = jest.fn().mockResolvedValue({ ok: true, status: 200, json });
  const client = new DfxApiClient({ apiUrl: API, fetchFn });
  client.setToken('session');

  return { client, fetchFn };
}

function expectRequest(fetchFn: jest.Mock, method: string, path: string) {
  expect(fetchFn).toHaveBeenCalledTimes(1);
  const [url, init] = fetchFn.mock.calls[0];
  expect(url).toBe(`${API}/${path}`);
  expect(init.method).toBe(method);
  expect(init.headers.Authorization).toBe('Bearer session');
  expect(init.body).toBeUndefined();
}

describe('client.user history API keys through the package root', () => {
  it('names the key types and the list route as the API does', () => {
    expect(ApiKeyType.ACCOUNT).toBe('Account');
    expect(ApiKeyType.WALLET).toBe('Wallet');
    expect(UserUrl.apiKeys).toBe('user/apiKeys');
  });

  it('lists every key of the account', async () => {
    const { client, fetchFn } = createClient([accountKey, walletKey]);

    await expect(client.user.getApiKeys('CT')).resolves.toEqual([accountKey, walletKey]);
    expectRequest(fetchFn, 'GET', 'user/apiKeys/CT');
  });

  it('answers an empty list when the account has no key', async () => {
    const { client, fetchFn } = createClient([]);

    await expect(client.user.getApiKeys('CT')).resolves.toEqual([]);
    expectRequest(fetchFn, 'GET', 'user/apiKeys/CT');
  });

  it('deletes the account key', async () => {
    const { client, fetchFn } = createClient();

    await expect(client.user.deleteAccountApiKey('CT')).resolves.toBeUndefined();
    expectRequest(fetchFn, 'DELETE', 'user/apiKeys/CT/account');
  });

  it('deletes the key of one wallet address, with the address encoded as one path segment', async () => {
    const { client, fetchFn } = createClient();

    await expect(client.user.deleteWalletApiKey('CT', 'addr/with?chars#')).resolves.toBeUndefined();
    expectRequest(fetchFn, 'DELETE', 'user/apiKeys/CT/addresses/addr%2Fwith%3Fchars%23');
  });

  it('keeps the delete without a choice on its old route', async () => {
    const { client, fetchFn } = createClient();

    await expect(client.user.deleteApiKey('CT')).resolves.toBeUndefined();
    expectRequest(fetchFn, 'DELETE', 'user/apiKey/CT');
  });

  it('passes a refusal of the API through', async () => {
    const json = jest.fn().mockResolvedValue({ statusCode: 404, message: 'Address not found' });
    const fetchFn = jest.fn().mockResolvedValue({ ok: false, status: 404, json });
    const client = new DfxApiClient({ apiUrl: API, fetchFn });
    client.setToken('session');

    await expect(client.user.deleteWalletApiKey('CT', '0xother')).rejects.toMatchObject({
      statusCode: 404,
      message: 'Address not found',
    });
  });
});
