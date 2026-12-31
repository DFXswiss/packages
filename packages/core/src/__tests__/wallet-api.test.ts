import { BuyApi } from '../client/BuyApi';
import { DfxApiClient } from '../client/DfxApiClient';
import { DfxHttpClient, ResponseType } from '../client/DfxHttpClient';
import { SellApi } from '../client/SellApi';
import { WalletApi } from '../client/WalletApi';
import { ApiException } from '../definitions/error';
import { WalletBitcoinBalanceHistory } from '../definitions/wallet-api';
import {
  WalletApi as PublicWalletApi,
  type WalletApiPrices as PublicWalletApiPrices,
  walletApiRefusal,
  ApiException as PublicApiException,
  WalletApiUrl as PublicWalletApiUrl,
  type SparkWalletSendResult as PublicSparkWalletSendResult,
  type SparkWalletSession as PublicSparkWalletSession,
  type SparkWalletStopReason as PublicSparkWalletStopReason,
  type WalletSparkIdentityChallenge as PublicWalletSparkIdentityChallenge,
  type WalletSparkIdentityChallengeRequest as PublicWalletSparkIdentityChallengeRequest,
  type WalletSparkIdentityProof as PublicWalletSparkIdentityProof,
  type WalletSparkIdentityPurpose as PublicWalletSparkIdentityPurpose,
  type WalletApiErrorCode as PublicWalletApiErrorCode,
  type WalletBitcoinFees as PublicWalletBitcoinFees,
  type WalletConfig as PublicWalletConfig,
  type WalletDestination as PublicWalletDestination,
  type WalletDestinationRequest as PublicWalletDestinationRequest,
  type WalletFeatureName as PublicWalletFeatureName,
  type WalletFeatures as PublicWalletFeatures,
  type WalletSparkAmountFiat as PublicWalletSparkAmountFiat,
  type WalletSparkCreateSendRequest as PublicWalletSparkCreateSendRequest,
  type WalletSparkRate as PublicWalletSparkRate,
  type WalletSparkSend as PublicWalletSparkSend,
  type WalletSparkSendConfirmRequest as PublicWalletSparkSendConfirmRequest,
  type WalletSparkSendConfirmationBeginResponse as PublicWalletSparkSendConfirmationBeginResponse,
  type WalletSparkSendKind as PublicWalletSparkSendKind,
  type WalletSparkNetwork as PublicWalletSparkNetwork,
  type WalletRevokeFinishRequest as PublicWalletRevokeFinishRequest,
  type WalletSparkJob as PublicWalletSparkJob,
  type WalletSparkLightningAddress as PublicWalletSparkLightningAddress,
  type WalletSparkSignRequest as PublicWalletSparkSignRequest,
  type WalletUpsertAddressRequest as PublicWalletUpsertAddressRequest,
} from '../index';

function createMockHttpClient(resolve?: unknown) {
  const request = jest.fn().mockImplementation(() => Promise.resolve(resolve));
  return { request } as unknown as DfxHttpClient & { request: jest.Mock };
}

function lastCall(mock: ReturnType<typeof createMockHttpClient>) {
  const calls = mock.request.mock.calls;
  return calls[calls.length - 1][0];
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: 'status',
    json: async () => body,
    text: async () => String(body),
    headers: new Map(),
  } as unknown as Response;
}

describe('WalletApi imported seeds and descriptors (M-03 part B)', () => {
  // Through the package root, as the published package is used (CONTRIBUTING, "Adding or changing an API call").
  const { WalletApi: RootWalletApi } = jest.requireActual<typeof import('../index')>('../index');

  it('sends the wallet session to every route, explicit token first', async () => {
    const mock = createMockHttpClient({});
    const api = new RootWalletApi(mock);
    api.setSessionToken('wallet-token');
    const slot = {
      v: 1 as const,
      id: 's',
      kind: 'passkey-prf' as const,
      credentialId: 'c',
      nonce: 'n',
      wrappedKey: 'w',
    };
    const seed = {
      id: 'i',
      payload: { v: 1 as const, alg: 'A256GCM' as const, nonce: 'n', ciphertext: 'x' },
      slots: [slot],
    };

    await api.bitcoinRegisterDescriptor('BitcoinRegtest', { descriptor: 'd', importId: 'i' });
    expect(lastCall(mock)).toEqual({
      url: 'wallet/bitcoin/BitcoinRegtest/descriptor',
      method: 'POST',
      data: { descriptor: 'd', importId: 'i' },
      token: 'wallet-token',
    });
    await api.importedSeeds();
    expect(lastCall(mock)).toEqual({ url: 'wallet/imported-seeds', method: 'GET', token: 'wallet-token' });
    await api.createImportedSeed(seed, 'other');
    expect(lastCall(mock)).toEqual({ url: 'wallet/imported-seeds', method: 'POST', data: seed, token: 'other' });
    await api.addImportedSeedSlot('i', slot);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/imported-seeds/i/slots',
      method: 'POST',
      data: slot,
      token: 'wallet-token',
    });
    await api.deleteImportedSeed('i');
    expect(lastCall(mock)).toEqual({ url: 'wallet/imported-seeds/i/delete', method: 'POST', token: 'wallet-token' });
    await api.deleteImportedSeedSlot('i', 's');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/imported-seeds/i/slots/s/delete',
      method: 'POST',
      token: 'wallet-token',
    });
  });

  it('keeps caller ids inside wallet/', async () => {
    const api = new RootWalletApi(createMockHttpClient({}));
    await expect(api.deleteImportedSeed('..')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.deleteImportedSeedSlot('i', '.')).rejects.toThrow('Path segment leaves wallet-api');
  });
});

describe('WalletApi passkeys', () => {
  it('keeps the ceremonies public and sends the wallet-api bodies', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');

    await api.registerBegin();
    expect(lastCall(mock)).toEqual({ url: 'wallet/register/begin', method: 'POST', token: false });

    await api.registerFinish({ challengeId: 'c', response: { id: 'r' } });
    expect(lastCall(mock)).toEqual({
      url: 'wallet/register/finish',
      method: 'POST',
      data: { challengeId: 'c', response: { id: 'r' } },
      token: false,
    });

    await api.authenticateBegin();
    expect(lastCall(mock)).toEqual({ url: 'wallet/authenticate/begin', method: 'POST', data: {}, token: false });

    await api.authenticateBegin('cred-id');
    expect(lastCall(mock)).toMatchObject({ data: { credentialId: 'cred-id' }, token: false });

    await api.authenticateFinish({ challengeId: 'c', response: { id: 'r' } });
    expect(lastCall(mock)).toMatchObject({ url: 'wallet/authenticate/finish', method: 'POST', token: false });
  });

  it('sends the wallet session on revoke and credentials, explicit token first', async () => {
    const mock = createMockHttpClient([]);
    const api = new WalletApi(mock);

    await api.credentials();
    expect(lastCall(mock)).toEqual({ url: 'wallet/credentials', method: 'GET', token: false });

    api.setSessionToken('stored');
    await api.credentials();
    expect(lastCall(mock)).toMatchObject({ token: 'stored' });

    await api.revokeBegin('explicit');
    expect(lastCall(mock)).toEqual({ url: 'wallet/revoke/begin', method: 'POST', token: 'explicit' });

    await api.revokeFinish({ challengeId: 'c', response: { id: 'r' } });
    expect(lastCall(mock)).toMatchObject({ url: 'wallet/revoke/finish', method: 'POST', token: 'stored' });

    api.setSessionToken(undefined);
    expect(api.getSessionToken()).toBeUndefined();
  });

  it('hands the credential list on with lastActive as wallet-api sends it (M-05)', async () => {
    const rows = [
      {
        id: 'new',
        backupEligible: true,
        backedUp: false,
        revokedAt: null,
        createdAt: '2026-12-09T10:00:00.000Z',
        lastActive: true,
      },
      {
        id: 'old',
        backupEligible: true,
        backedUp: false,
        revokedAt: '2026-12-05T10:00:00.000Z',
        createdAt: '2026-12-01T10:00:00.000Z',
        lastActive: false,
      },
    ];
    const api = new PublicWalletApi(createMockHttpClient(rows));

    const credentials = await api.credentials('wallet-token');

    expect(credentials).toEqual(rows);
    expect(credentials.map((credential) => credential.lastActive)).toEqual([true, false]);
  });

  it('sends the confirmation for the last passkey in the revoke finish body', async () => {
    const mock = createMockHttpClient({ revokedAt: '2026-12-04T00:00:00.000Z' });
    const api = new PublicWalletApi(mock);
    const request: PublicWalletRevokeFinishRequest = { challengeId: 'c', response: { id: 'r' }, confirmLast: true };
    const code: PublicWalletApiErrorCode = 'LastCredential';

    await api.revokeFinish(request, 'session');

    expect(lastCall(mock)).toEqual({
      url: 'wallet/revoke/finish',
      method: 'POST',
      data: { challengeId: 'c', response: { id: 'r' }, confirmLast: true },
      token: 'session',
    });
    expect(code).toBe('LastCredential');
  });
});

describe('WalletApi release of a prepared Bitcoin payment (through the package root)', () => {
  it('posts the cancel route with the explicit or stored wallet session, the id encoded', async () => {
    // Imported the way a consumer does, so a missing export fails this test.
    const root = await import('../index');
    expect(root.WalletApiUrl.bitcoinCancelPrepare('BitcoinRegtest', 'p/1')).toBe(
      'wallet/bitcoin/BitcoinRegtest/prepare/p%2F1/cancel',
    );
    const mock = createMockHttpClient(undefined);
    const api = new root.WalletApi(mock);

    await expect(api.bitcoinCancelPrepare('BitcoinRegtest', 'p-1', 'explicit')).resolves.toBeUndefined();
    expect(lastCall(mock)).toEqual({
      url: 'wallet/bitcoin/BitcoinRegtest/prepare/p-1/cancel',
      method: 'POST',
      token: 'explicit',
    });

    api.setSessionToken('stored');
    await api.bitcoinCancelPrepare('BitcoinRegtest', 'p/1');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/bitcoin/BitcoinRegtest/prepare/p%2F1/cancel',
      method: 'POST',
      token: 'stored',
    });
  });

  it('posts the check of a prepared payment the same way, without a body', async () => {
    const root = await import('../index');
    expect(root.WalletApiUrl.bitcoinCheckPrepare('BitcoinRegtest', 'p/1')).toBe(
      'wallet/bitcoin/BitcoinRegtest/prepare/p%2F1/check',
    );
    const mock = createMockHttpClient(undefined);
    const api = new root.WalletApi(mock);
    await expect(api.bitcoinCheckPrepare('BitcoinRegtest', 'p-1', 'explicit')).resolves.toBeUndefined();
    const url = 'wallet/bitcoin/BitcoinRegtest/prepare/p-1/check';
    expect(lastCall(mock)).toEqual({ url, method: 'POST', token: 'explicit' });
    api.setSessionToken('stored');
    await api.bitcoinCheckPrepare('BitcoinRegtest', 'p-1');
    expect(lastCall(mock)).toEqual({ url, method: 'POST', token: 'stored' });
    const { signal } = new AbortController();
    await api.bitcoinCheckPrepare('BitcoinRegtest', 'p-1', 'explicit', signal);
    expect(lastCall(mock)).toEqual({ url, method: 'POST', token: 'explicit', signal });
  });
});

describe('WalletApi sign-out (through the package root)', () => {
  it('posts wallet/logout with the explicit or stored wallet session, never without the route', async () => {
    // Imported the way a consumer does, so a missing export fails this test.
    const root = await import('../index');
    expect(root.WalletApiUrl.logout).toBe('wallet/logout');
    const mock = createMockHttpClient(undefined);
    const api = new root.WalletApi(mock);

    await expect(api.logout('explicit')).resolves.toBeUndefined();
    expect(lastCall(mock)).toEqual({ url: 'wallet/logout', method: 'POST', token: 'explicit' });

    api.setSessionToken('stored');
    await api.logout();
    expect(lastCall(mock)).toEqual({ url: 'wallet/logout', method: 'POST', token: 'stored' });

    api.setSessionToken(undefined);
    await api.logout();
    expect(lastCall(mock)).toEqual({ url: 'wallet/logout', method: 'POST', token: false });
  });
});

describe('WalletApi reload secret of the session (through the package root)', () => {
  it('posts wallet/session/reload-secret with the explicit or stored wallet session and returns the secret', async () => {
    // Imported the way a consumer does, so a missing export fails this test.
    const root = await import('../index');
    expect(root.WalletApiUrl.sessionReloadSecret).toBe('wallet/session/reload-secret');
    const answer: import('../index').WalletSessionReloadSecret = {
      secret: 'q3v1Zt8l0m9n2b4c6d8e0f1g3h5j7k9l1m3n5p7r9s0',
    };
    const mock = createMockHttpClient(answer);
    const api = new root.WalletApi(mock);

    await expect(api.sessionReloadSecret('explicit')).resolves.toEqual(answer);
    expect(lastCall(mock)).toEqual({ url: 'wallet/session/reload-secret', method: 'POST', token: 'explicit' });

    api.setSessionToken('stored');
    await api.sessionReloadSecret();
    expect(lastCall(mock)).toEqual({ url: 'wallet/session/reload-secret', method: 'POST', token: 'stored' });

    api.setSessionToken(undefined);
    await api.sessionReloadSecret();
    expect(lastCall(mock)).toEqual({ url: 'wallet/session/reload-secret', method: 'POST', token: false });
  });
});

describe('WalletApi addresses, config and data', () => {
  it('uses the documented paths', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);

    await api.upsertAddress({ chain: 'bitcoin', address: 'bcrt1q…' }, 't');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/addresses',
      method: 'PUT',
      data: { chain: 'bitcoin', address: 'bcrt1q…' },
      token: 't',
    });
    await api.addresses('t');
    expect(lastCall(mock)).toEqual({ url: 'wallet/addresses', method: 'GET', token: 't' });

    await api.config();
    expect(lastCall(mock)).toEqual({ url: 'wallet/config', method: 'GET', token: false });
    await api.chains();
    expect(lastCall(mock)).toMatchObject({ url: 'wallet/chains', token: false });
    await api.list('PhishingDomains');
    expect(lastCall(mock)).toMatchObject({ url: 'wallet/lists/PhishingDomains', token: false });
    await api.prices();
    expect(lastCall(mock)).toMatchObject({ url: 'wallet/prices', token: false });
    await api.ensAddress('vitalik.eth');
    expect(lastCall(mock)).toMatchObject({ url: 'wallet/ens/address?name=vitalik.eth', token: false });
    await api.ensName('0xabc');
    expect(lastCall(mock)).toMatchObject({ url: 'wallet/ens/name?address=0xabc', token: false });
    await api.lnurl('https://x.example/lnurl');
    expect(lastCall(mock).url).toBe(`wallet/lnurl?url=${encodeURIComponent('https://x.example/lnurl')}`);
    await api.lightningAddress('user@x.example');
    expect(lastCall(mock)).toMatchObject({ url: 'wallet/lightning-address/user%40x.example', token: false });
    await api.esplora('BitcoinRegtest', '/blocks/tip/height');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/esplora/BitcoinRegtest/blocks/tip/height',
      method: 'GET',
      responseType: ResponseType.TEXT,
      token: false,
    });
    await api.evmRpc(1, { jsonrpc: '2.0', id: 1, method: 'eth_chainId' });
    expect(lastCall(mock)).toMatchObject({ url: 'wallet/evm/1/rpc', method: 'POST', token: false });
  });

  it('sends diagnostics with the optional session', async () => {
    const mock = createMockHttpClient({ accepted: true });
    const api = new WalletApi(mock);
    await api.diagnostics({ stage: 'Registration' });
    expect(lastCall(mock)).toMatchObject({ url: 'wallet/diagnostics', method: 'POST', token: false });
    api.setSessionToken('s');
    await api.diagnostics({ stage: 'Registration' });
    expect(lastCall(mock)).toMatchObject({ token: 's' });
    await api.diagnostics({ stage: 'Registration' }, 'explicit');
    expect(lastCall(mock)).toMatchObject({ token: 'explicit' });
  });
});

describe('WalletApi prices', () => {
  // The answer of wallet-api's GET /v1/wallet/prices (README "Prices", src/prices/prices.service.ts), typed through the
  // package root: a type that does not match it fails to compile. A currency without a stored price is absent.
  it('types the current prices as wallet-api answers them', async () => {
    const answer: PublicWalletApiPrices = {
      bitcoin: { chf: 72514.31, eur: 77810.2, usd: 90233.5 },
      sourceTime: '2026-12-01T10:00:00.000Z',
      syncedAt: '2026-12-01T10:00:05.000Z',
      ageSeconds: 12,
      stale: false,
    };
    const partial: PublicWalletApiPrices = { ...answer, bitcoin: { chf: 72514.31 }, stale: true };
    const mock = createMockHttpClient(answer);
    const prices: PublicWalletApiPrices = await new PublicWalletApi(mock).prices();
    expect(prices).toEqual(answer);
    const stale: boolean = partial.stale;
    const usd: number | undefined = partial.bitcoin.usd;
    expect({ stale, usd }).toEqual({ stale: true, usd: undefined });
  });

  it('lists no error code that wallet-api never raises', () => {
    // @ts-expect-error -- wallet-api answers 503 PricesNotSynced; PriceSourceNotConfigured is raised nowhere
    const gone: PublicWalletApiErrorCode = 'PriceSourceNotConfigured';
    const prices: PublicWalletApiErrorCode = 'PricesNotSynced';
    expect([gone, prices]).toEqual(['PriceSourceNotConfigured', 'PricesNotSynced']);
  });

  it('loads the BTC price history publicly with currency and period in the query', async () => {
    const points = [{ time: 1764460800, price: 72000.5 }];
    const mock = createMockHttpClient(points);
    const api = new WalletApi(mock);
    api.setSessionToken('s');

    await expect(api.btcPriceHistory('chf', '1w')).resolves.toEqual(points);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/prices/btc/history?currency=chf&period=1w',
      method: 'GET',
      token: false,
    });

    await api.btcPriceHistory('usd', 'all');
    expect(lastCall(mock).url).toBe('wallet/prices/btc/history?currency=usd&period=all');
  });

  it('reaches /v1/wallet/prices/btc/history on the API host and surfaces its error code', async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse([{ time: 1, price: 2 }]))
      .mockResolvedValueOnce(
        jsonResponse({ statusCode: 503, code: 'PricesNotSynced', message: 'PricesNotSynced' }, 503),
      );
    const client = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1', fetchFn });
    client.setToken('customer-token');

    await expect(client.wallet.btcPriceHistory('eur', '1d')).resolves.toEqual([{ time: 1, price: 2 }]);
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://stg.api.dfx.swiss/v1/wallet/prices/btc/history?currency=eur&period=1d');
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();

    await expect(client.wallet.btcPriceHistory('eur', '1y')).rejects.toMatchObject({
      statusCode: 503,
      code: 'PricesNotSynced',
    });
  });

  // Through the package root, as the published package is used (CONTRIBUTING, "Adding or changing an API call").
  const { WalletApi: RootWalletApi } = jest.requireActual<typeof import('../index')>('../index');

  it('loads the BTC value of sats publicly with sats and currency in the query', async () => {
    const value: import('../index').WalletBtcValue = {
      sats: '150000',
      currency: 'chf',
      value: '108.77',
      sourceTime: '2026-12-01T10:00:00.000Z',
      stale: false,
      testValue: false,
    };
    const mock = createMockHttpClient(value);
    const api = new RootWalletApi(mock);
    api.setSessionToken('s');

    await expect(api.btcValue(150_000, 'chf')).resolves.toEqual(value);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/prices/btc/value?sats=150000&currency=chf',
      method: 'GET',
      token: false,
    });
    await api.btcValue(2_100_000_000_000_000n, 'usd');
    expect(lastCall(mock).url).toBe('wallet/prices/btc/value?sats=2100000000000000&currency=usd');
    await api.btcValue('0', 'eur');
    expect(lastCall(mock).url).toBe('wallet/prices/btc/value?sats=0&currency=eur');
    await api.btcValue(1, 'chf', 'BitcoinTestnet4');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/prices/btc/value?sats=1&currency=chf&blockchain=BitcoinTestnet4',
      method: 'GET',
      token: false,
    });
  });

  it('reaches /v1/wallet/prices/btc/value on the API host and surfaces WalletFeatureDisabled', async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse({ sats: '1', currency: 'eur', value: '0.00', sourceTime: 't', stale: true }))
      .mockResolvedValueOnce(
        jsonResponse({ statusCode: 403, code: 'WalletFeatureDisabled', message: 'WalletFeatureDisabled' }, 403),
      );
    const client = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1', fetchFn });
    client.setToken('customer-token');

    await expect(client.wallet.btcValue(1, 'eur')).resolves.toMatchObject({ value: '0.00', stale: true });
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://stg.api.dfx.swiss/v1/wallet/prices/btc/value?sats=1&currency=eur');
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();

    await expect(client.wallet.btcValue(1, 'eur')).rejects.toMatchObject({
      statusCode: 403,
      code: 'WalletFeatureDisabled',
    });
  });
});

describe('WalletApi Bitcoin fees', () => {
  // The answers of wallet-api's GET fees (README "GET fees", src/bitcoin/bitcoin-fees.dto.ts), typed through the
  // package root: a type that does not match them fails to compile.
  const synced: PublicWalletBitcoinFees = {
    blockchain: 'Bitcoin',
    source: 'sync',
    unit: 'sat/vB',
    rates: { fast: 12, normal: 6, slow: 2 },
    syncedAt: '2026-12-01T10:00:05.000Z',
    stale: false,
  };
  const fallback: PublicWalletBitcoinFees = {
    blockchain: 'BitcoinRegtest',
    source: 'fallback',
    unit: 'sat/vB',
    rates: { fast: 3, normal: 2, slow: 1 },
    syncedAt: null,
    stale: false,
  };

  it('answers the sync and the fallback rates of wallet-api as they come', async () => {
    for (const answer of [synced, fallback]) {
      const api = new PublicWalletApi(createMockHttpClient(answer));
      api.setSessionToken('s');
      const fees: PublicWalletBitcoinFees = await api.bitcoinFees(answer.blockchain);
      expect(fees).toEqual(answer);
    }
  });
});

describe('WalletApi Bitcoin', () => {
  it('posts account, prepare and submit under the blockchain prefix with the session', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    api.setSessionToken('s');

    await api.bitcoinAccount('BitcoinRegtest', { addresses: ['a'], historyLimit: 10 });
    expect(lastCall(mock)).toEqual({
      url: 'wallet/bitcoin/BitcoinRegtest/account',
      method: 'POST',
      data: { addresses: ['a'], historyLimit: 10 },
      token: 's',
    });

    await api.bitcoinFees('BitcoinRegtest');
    expect(lastCall(mock)).toEqual({ url: 'wallet/bitcoin/BitcoinRegtest/fees', method: 'GET', token: 's' });

    const prepare = {
      addresses: ['a'],
      changeAddress: 'c',
      destination: 'd',
      amount: '1000',
      feeRate: 'normal' as const,
    };
    await api.bitcoinPrepare('BitcoinRegtest', prepare);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/bitcoin/BitcoinRegtest/prepare',
      method: 'POST',
      data: prepare,
      token: 's',
    });

    await api.bitcoinSubmit('BitcoinRegtest', { prepareId: 'p', transactionHex: '00' }, 'other');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/bitcoin/BitcoinRegtest/submit',
      method: 'POST',
      data: { prepareId: 'p', transactionHex: '00' },
      token: 'other',
    });
  });

  it('sends the receive scan and a submit by the prepare id alone', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    api.setSessionToken('s');

    await api.bitcoinAccount('BitcoinRegtest', { receiveAddresses: ['r0', 'r1'] });
    expect(lastCall(mock)).toEqual({
      url: 'wallet/bitcoin/BitcoinRegtest/account',
      method: 'POST',
      data: { receiveAddresses: ['r0', 'r1'] },
      token: 's',
    });

    await api.bitcoinSubmit('BitcoinRegtest', { prepareId: 'p' });
    expect(lastCall(mock)).toEqual({
      url: 'wallet/bitcoin/BitcoinRegtest/submit',
      method: 'POST',
      data: { prepareId: 'p' },
      token: 's',
    });
  });

  it('types the mainnet balance history with period and testValue false', async () => {
    const history: WalletBitcoinBalanceHistory = {
      blockchain: 'Bitcoin',
      currency: 'usd',
      period: '1m',
      points: [{ time: 1764460800, btc: '150000', fiat: 108.5 }],
      complete: true,
      testValue: false,
    };
    const mock = createMockHttpClient(history);
    const api = new WalletApi(mock);
    api.setSessionToken('s');

    const result = await api.bitcoinBalanceHistory('Bitcoin', {
      addresses: ['bc1q…'],
      currency: 'usd',
      period: '1m',
    });
    expect(result).toEqual(history);
    expect(result.period).toBe('1m');
    expect(result.testValue).toBe(false);
  });

  it('types the Testnet4 balance history with testValue true', async () => {
    const history: WalletBitcoinBalanceHistory = {
      blockchain: 'BitcoinTestnet4',
      currency: 'eur',
      period: 'all',
      points: [],
      complete: false,
      testValue: true,
    };
    const mock = createMockHttpClient(history);
    const api = new WalletApi(mock);

    const result = await api.bitcoinBalanceHistory(
      'BitcoinTestnet4',
      { addresses: ['tb1q…'], currency: 'eur', period: 'all' },
      's',
    );
    expect(result.period).toBe('all');
    expect(result.testValue).toBe(true);
  });

  it('posts the balance history request with the session, explicit token first', async () => {
    const history: WalletBitcoinBalanceHistory = {
      blockchain: 'BitcoinRegtest',
      currency: 'chf',
      period: '1m',
      points: [{ time: 1764460800, btc: '150000', fiat: 108.5 }],
      complete: true,
      testValue: true,
    };
    const mock = createMockHttpClient(history);
    const api = new WalletApi(mock);
    const request = { addresses: ['a', 'b'], currency: 'chf' as const, period: '1m' as const };

    await expect(api.bitcoinBalanceHistory('BitcoinRegtest', request)).resolves.toEqual(history);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/bitcoin/BitcoinRegtest/balance-history',
      method: 'POST',
      data: request,
      token: false,
    });

    api.setSessionToken('s');
    await api.bitcoinBalanceHistory('Bitcoin', request);
    expect(lastCall(mock)).toMatchObject({ url: 'wallet/bitcoin/Bitcoin/balance-history', token: 's' });

    await api.bitcoinBalanceHistory('BitcoinTestnet4', request, 'other');
    expect(lastCall(mock)).toMatchObject({ url: 'wallet/bitcoin/BitcoinTestnet4/balance-history', token: 'other' });
  });
});

describe('walletApiRefusal', () => {
  it('reads the user message, retry hint and payment of a refusal of the payment routes', () => {
    expect(
      walletApiRefusal(
        new ApiException(
          409,
          'PaymentUnresolved',
          'PaymentUnresolved',
          undefined,
          true,
          'p',
          'Another payment is being sent.',
        ),
      ),
    ).toEqual({
      statusCode: 409,
      code: 'PaymentUnresolved',
      userMessage: 'Another payment is being sent.',
      retryable: true,
      prepareId: 'p',
    });
    expect(
      walletApiRefusal(
        new ApiException(410, 'PrepareExpired', 'PrepareExpired', undefined, false, undefined, 'Expired.'),
      ),
    ).toEqual({
      statusCode: 410,
      code: 'PrepareExpired',
      userMessage: 'Expired.',
      retryable: false,
    });
    // Why a prepared payment can no longer be sent, also a reason this package does not know; nothing but a string.
    const ended = { statusCode: 410, code: 'PrepareExpired', userMessage: 'Expired.', retryable: false };
    for (const reason of ['superseded', 'inputsSpent', 'tomorrow']) {
      expect(walletApiRefusal({ ...ended, reason })).toEqual({ ...ended, reason });
    }
    expect(walletApiRefusal({ ...ended, reason: 7 })).toEqual(ended);
    // A plain object with the fields (an error of another copy of the package) counts.
    expect(
      walletApiRefusal({ statusCode: 422, code: 'BroadcastRejected', userMessage: 'Refused.', retryable: false }),
    ).toEqual({
      statusCode: 422,
      code: 'BroadcastRejected',
      userMessage: 'Refused.',
      retryable: false,
    });
  });

  it('reads the bounds of FeeRateOutOfRange (feature customFeeRate), 0.1 included, and nothing else under their names', () => {
    const sentence = 'This fee rate is not possible right now. Please enter a fee rate within the limits shown.';
    expect(
      walletApiRefusal(
        new ApiException(
          422,
          'FeeRateOutOfRange',
          'FeeRateOutOfRange',
          undefined,
          false,
          undefined,
          sentence,
          0.1,
          12.5,
        ),
      ),
    ).toEqual({
      statusCode: 422,
      code: 'FeeRateOutOfRange',
      userMessage: sentence,
      retryable: false,
      min: 0.1,
      max: 12.5,
    });
    for (const [min, max] of [
      ['1', '15'],
      [Number.POSITIVE_INFINITY, Number.NaN],
      [null, undefined],
    ]) {
      expect(
        walletApiRefusal({
          statusCode: 422,
          code: 'FeeRateOutOfRange',
          userMessage: sentence,
          retryable: false,
          min,
          max,
        }),
      ).toEqual({ statusCode: 422, code: 'FeeRateOutOfRange', userMessage: sentence, retryable: false });
    }
  });

  it('answers undefined for anything that is no refusal with a retry hint', () => {
    for (const error of [
      undefined,
      null,
      'PaymentUnresolved',
      new Error('boom'),
      new ApiException(0, 'Network error'),
      new ApiException(409, 'PrepareExpired', 'PrepareExpired'),
      new ApiException(409, 'PaymentUnresolved', 'PaymentUnresolved', undefined, true),
      { statusCode: 401, code: 'SessionInvalid', message: 'SessionInvalid' },
      { statusCode: 409, userMessage: 'Wait.', retryable: true },
      { code: 'X', userMessage: 'Wait.', retryable: true },
    ]) {
      expect(walletApiRefusal(error)).toBeUndefined();
    }
  });
});

describe('WalletApi Spark', () => {
  const ID = '0193002d-0000-7000-8000-000000000042';

  // Through the package root only (CONTRIBUTING.md, "Adding or changing an API call"): a missing export of the client
  // or of one of the Spark identity types fails this test.
  it('asks the Spark identity challenge and sends the address proof, both from the package root', async () => {
    const answer: PublicWalletSparkIdentityChallenge = {
      purpose: 'address',
      identityPublicKey: '02ab',
      challenge: 'ab',
      message: 'DFX wallet: prove Spark identity',
      expiresAt: '2026-12-19T00:02:00.000Z',
    };
    const mock = createMockHttpClient(answer);
    const api = new PublicWalletApi(mock);
    api.setSessionToken('stored');

    const purpose: PublicWalletSparkIdentityPurpose = 'address';
    const request: PublicWalletSparkIdentityChallengeRequest = { identityPublicKey: '02ab', purpose };
    const challenge: PublicWalletSparkIdentityChallenge = await api.sparkIdentityChallenge(request);
    expect(challenge).toEqual(answer);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/spark/identity-challenge',
      method: 'POST',
      data: { identityPublicKey: '02ab', purpose: 'address' },
      token: 'stored',
    });
    // A Spark address carries the proof in the body of PUT /wallet/addresses; other chains send neither field.
    const proof: PublicWalletSparkIdentityProof = { challenge: challenge.challenge, signature: 'cd' };
    const upsert: PublicWalletUpsertAddressRequest = { chain: 'spark', address: 'spark1x', ...proof };
    await api.upsertAddress(upsert, 't');
    expect(lastCall(mock)).toMatchObject({
      method: 'PUT',
      data: { chain: 'spark', address: 'spark1x', challenge: 'ab', signature: 'cd' },
      token: 't',
    });
  });

  it('uses the wallet-api Spark routes with the wallet session', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    api.setSessionToken('stored');

    await api.sparkStartSession({ identityPublicKey: '02ab' });
    expect(lastCall(mock)).toEqual({
      url: 'wallet/spark/session',
      method: 'PUT',
      data: { identityPublicKey: '02ab' },
      token: 'stored',
    });
    await api.sparkEndSession('t');
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/session', method: 'DELETE', token: 't' });
    await api.sparkState();
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/state', method: 'GET', token: 'stored' });

    await api.sparkSignRequests(25);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/spark/sign-requests?waitSeconds=25',
      method: 'GET',
      token: 'stored',
    });
    await api.sparkSignRequests();
    expect(lastCall(mock)).toMatchObject({ url: 'wallet/spark/sign-requests' });

    await api.sparkAnswerSignRequest(ID, { answer: { bytes: [1] } });
    expect(lastCall(mock)).toEqual({
      url: `wallet/spark/sign-requests/${ID}/answer`,
      method: 'POST',
      data: { answer: { bytes: [1] } },
      token: 'stored',
    });
    await api.sparkRefuseSignRequest(ID, { code: 'policy' }, 't');
    expect(lastCall(mock)).toEqual({
      url: `wallet/spark/sign-requests/${ID}/refusal`,
      method: 'POST',
      data: { code: 'policy' },
      token: 't',
    });

    await api.sparkPayments();
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/payments', method: 'GET', token: 'stored' });
    await api.sparkPayments({ offset: 20, limit: 10 });
    expect(lastCall(mock)).toMatchObject({ url: 'wallet/spark/payments?offset=20&limit=10' });

    await api.sparkCreateReceive({ method: 'bolt11', amountSats: 1000 });
    expect(lastCall(mock)).toEqual({
      url: 'wallet/spark/receive',
      method: 'POST',
      data: { method: 'bolt11', amountSats: 1000 },
      token: 'stored',
    });
    await api.sparkReceive(ID);
    expect(lastCall(mock)).toEqual({ url: `wallet/spark/receive/${ID}`, method: 'GET', token: 'stored' });

    await api.sparkCreateSend({ destination: 'spark1x', amountSats: 5 });
    expect(lastCall(mock)).toEqual({
      url: 'wallet/spark/send',
      method: 'POST',
      data: { destination: 'spark1x', amountSats: 5 },
      token: 'stored',
    });
    await api.sparkSend(ID);
    expect(lastCall(mock)).toEqual({ url: `wallet/spark/send/${ID}`, method: 'GET', token: 'stored' });
    await api.sparkSignSend(ID, { signature: { type: 'transfer', signed: {} } });
    expect(lastCall(mock)).toEqual({
      url: `wallet/spark/send/${ID}/signature`,
      method: 'POST',
      data: { signature: { type: 'transfer', signed: {} } },
      token: 'stored',
    });
    await api.sparkRefuseSend(ID, { code: 'user-declined' });
    expect(lastCall(mock)).toEqual({
      url: `wallet/spark/send/${ID}/refusal`,
      method: 'POST',
      data: { code: 'user-declined' },
      token: 'stored',
    });
  });

  it('encodes the ids as one path segment and refuses a dot segment', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    await expect(api.sparkSend('..')).rejects.toThrow('Path segment leaves wallet-api');
    expect(mock.request).not.toHaveBeenCalled();
  });
});

describe('WalletApi destination check and Spark sends (through the package root)', () => {
  const SEND: PublicWalletSparkSend = {
    id: '5d3c6f0e-8f2b-4a7e-9c55-2c1d7e0a9b11',
    destination: 'lnbc1example',
    kind: 'bolt11',
    invoiceExpiresAt: '2026-12-11T13:00:00.000Z',
    amountSats: 14480,
    amountFiat: { amount: '10.50', currency: 'chf' },
    rate: { currency: 'chf', price: 72514.31, time: '2026-12-11T11:59:50.000Z' },
    clientRequestId: '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01',
    status: 'requested',
    package: null,
    amountSat: null,
    feeSat: null,
    target: null,
    paymentId: null,
    errorCode: null,
    createdAt: '2026-12-11T12:00:00.000Z',
    preparedAt: null,
    signedAt: null,
    publishedAt: null,
    expiresAt: null,
    updatedAt: '2026-12-11T12:00:00.000Z',
  };

  it('posts the destination text with the wallet session and answers what wallet-api classified', async () => {
    const answer: PublicWalletDestination = {
      kind: 'bolt11',
      family: 'spark',
      normalized: 'lnbc1example',
      amountSats: 1000,
      expiresAt: '2026-12-11T13:00:00.000Z',
    };
    const mock = createMockHttpClient(answer);
    const api = new PublicWalletApi(mock);
    api.setSessionToken('wallet-token');

    const request: PublicWalletDestinationRequest = { input: ' LIGHTNING:LNBC1EXAMPLE ', blockchain: 'BitcoinRegtest' };
    await expect(api.destination(request)).resolves.toEqual(answer);
    expect(lastCall(mock)).toEqual({ url: 'wallet/destination', method: 'POST', data: request, token: 'wallet-token' });
    expect(PublicWalletApiUrl.destination).toBe('wallet/destination');

    await api.destination({ input: 'bc1qexample' }, 'other');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/destination',
      method: 'POST',
      data: { input: 'bc1qexample' },
      token: 'other',
    });
  });

  it('creates a send with a fiat amount and a request id, and one in sats', async () => {
    const mock = createMockHttpClient(SEND);
    const api = new PublicWalletApi(mock);
    const fiat: PublicWalletSparkCreateSendRequest = {
      destination: 'lnbc1example',
      amountFiat: { amount: '10.50', currency: 'chf' },
      clientRequestId: '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01',
    };

    const send = await api.sparkCreateSend(fiat, 's');
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/send', method: 'POST', data: fiat, token: 's' });
    const amountFiat: PublicWalletSparkAmountFiat | null = send.amountFiat;
    const rate: PublicWalletSparkRate | null = send.rate;
    const kind: PublicWalletSparkSendKind | string = send.kind;
    expect({ amountFiat, rate, kind }).toEqual({ amountFiat: SEND.amountFiat, rate: SEND.rate, kind: 'bolt11' });
    expect(send.clientRequestId).toBe(fiat.clientRequestId);
    expect(send.invoiceExpiresAt).toBe('2026-12-11T13:00:00.000Z');

    const sats = { destination: 'spark1example', amountSats: 1000, clientRequestId: fiat.clientRequestId };
    await api.sparkCreateSend(sats, 's');
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/send', method: 'POST', data: sats, token: 's' });
  });

  it('renews a send without a body, at the route of its id', async () => {
    const mock = createMockHttpClient(SEND);
    const api = new PublicWalletApi(mock);
    api.setSessionToken('wallet-token');

    await expect(api.sparkRenewSend(SEND.id)).resolves.toEqual(SEND);
    expect(lastCall(mock)).toEqual({
      url: `wallet/spark/send/${SEND.id}/renew`,
      method: 'POST',
      token: 'wallet-token',
    });
    expect(PublicWalletApiUrl.sparkSendRenew('a b')).toBe('wallet/spark/send/a%20b/renew');
    await expect(api.sparkRenewSend('..')).rejects.toThrow('Path segment leaves wallet-api');
  });

  it('confirms a send at the route of its id, with an empty body or with its confirmation', async () => {
    const swapped = { ...SEND, package: null, swap: { sats: 16384, confirmedAt: '2026-12-11T12:00:01.000Z' } };
    const mock = createMockHttpClient(swapped);
    const api = new PublicWalletApi(mock);
    api.setSessionToken('wallet-token');

    await expect(api.sparkConfirmSend(SEND.id)).resolves.toEqual(swapped);
    expect(lastCall(mock)).toEqual({
      url: `wallet/spark/send/${SEND.id}/confirm`,
      method: 'POST',
      data: {},
      token: 'wallet-token',
    });
    const request: PublicWalletSparkSendConfirmRequest = {
      confirmation: { challengeId: 'c-1', response: { id: 'cred' } as never },
    };
    await api.sparkConfirmSend(SEND.id, request, 'other-token');
    expect(lastCall(mock)).toEqual({
      url: `wallet/spark/send/${SEND.id}/confirm`,
      method: 'POST',
      data: request,
      token: 'other-token',
    });
    expect(PublicWalletApiUrl.sparkSendConfirm('a b')).toBe('wallet/spark/send/a%20b/confirm');
    await expect(api.sparkConfirmSend('..')).rejects.toThrow('Path segment leaves wallet-api');
  });

  it('begins the confirmation of a send at the route of its id, without a body', async () => {
    const begin: PublicWalletSparkSendConfirmationBeginResponse = {
      challenge: 'Y2hhbGxlbmdl',
      challengeId: 'c-1',
      sendId: SEND.id,
      kind: 'passkey',
    } as PublicWalletSparkSendConfirmationBeginResponse;
    const mock = createMockHttpClient(begin);
    const api = new PublicWalletApi(mock);
    api.setSessionToken('wallet-token');

    await expect(api.sparkConfirmSendBegin(SEND.id)).resolves.toEqual(begin);
    expect(lastCall(mock)).toEqual({
      url: `wallet/spark/send/${SEND.id}/confirm/begin`,
      method: 'POST',
      token: 'wallet-token',
    });
    await api.sparkConfirmSendBegin(SEND.id, 'other-token');
    expect(lastCall(mock)).toEqual({
      url: `wallet/spark/send/${SEND.id}/confirm/begin`,
      method: 'POST',
      token: 'other-token',
    });
    expect(PublicWalletApiUrl.sparkSendConfirmBegin('a b')).toBe('wallet/spark/send/a%20b/confirm/begin');
    await expect(api.sparkConfirmSendBegin('..')).rejects.toThrow('Path segment leaves wallet-api');
  });

  it('reads the send that holds an invoice from a SparkInvoiceSendOpen refusal', () => {
    const open = new PublicApiException(
      409,
      'SparkInvoiceSendOpen',
      'SparkInvoiceSendOpen',
      undefined,
      true,
      undefined,
      'Wait.',
      undefined,
      undefined,
      undefined,
      undefined,
      's-1',
    );
    expect(open.sendId).toBe('s-1');
    expect(walletApiRefusal(open)).toEqual({
      statusCode: 409,
      code: 'SparkInvoiceSendOpen',
      userMessage: 'Wait.',
      retryable: true,
      sendId: 's-1',
    });
    expect(new PublicApiException(409, 'x').sendId).toBeUndefined();
    const code: PublicWalletApiErrorCode[] = [
      'SparkAmountConflict',
      'SparkAmountInvalid',
      'SparkInvoiceExpired',
      'SparkRequestIdConflict',
      'DestinationRateLimited',
      'DestinationUnrecognized',
      'DestinationUnsupported',
      'DestinationOtherNetwork',
      'DestinationExpired',
    ];
    expect(new Set(code).size).toBe(9);
  });

  it('answers the feature switches of the config, absent on a wallet-api that does not list them', async () => {
    const families = { bitcoin: true, spark: false, evm: false };
    const features: PublicWalletFeatures = { destinationCheck: true, assetList: false };
    const mock = createMockHttpClient({ families, features });
    const config = await new PublicWalletApi(mock).config();
    const name: PublicWalletFeatureName = 'destinationCheck';
    expect(config.features?.[name]).toBe(true);
    expect(config.features?.assetList).toBe(false);
    expect((await new PublicWalletApi(createMockHttpClient({ families })).config()).features).toBeUndefined();
  });

  it('describes the session of a Spark wallet for a screen', () => {
    const result: PublicSparkWalletSendResult = { send: SEND, outcome: 'unknown', final: false, mayPayAgain: false };
    const session: Pick<PublicSparkWalletSession, 'readSend' | 'sessionState'> = {
      sessionState: { status: 'running', attempt: 0 },
      readSend: async () => result,
    };
    expect(session.sessionState.status).toBe('running');
    return expect(session.readSend('x')).resolves.toBe(result);
  });
});

describe('WalletApi Spark identity proof (through the package root)', () => {
  const IDENTITY = '0281363910b0dc0015a4a25e758da30f0e28388ea5252c0e3713936f2d4ef7d3d5';
  const PROOF: PublicWalletSparkIdentityProof = { challenge: 'ab'.repeat(32), signature: 'cd'.repeat(64) };

  it('asks for a challenge with the wallet session', async () => {
    const answer: PublicWalletSparkIdentityChallenge = {
      purpose: 'session',
      identityPublicKey: IDENTITY,
      challenge: PROOF.challenge,
      message: 'DFX wallet: prove Spark identity\npurpose: session\naccount: a\nidentity: i\nchallenge: c',
      expiresAt: '2026-12-11T12:02:00.000Z',
    };
    const mock = createMockHttpClient(answer);
    const api = new PublicWalletApi(mock);
    api.setSessionToken('wallet-token');
    const purpose: PublicWalletSparkIdentityPurpose = 'session';
    const request: PublicWalletSparkIdentityChallengeRequest = { identityPublicKey: IDENTITY, purpose };

    await expect(api.sparkIdentityChallenge(request)).resolves.toEqual(answer);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/spark/identity-challenge',
      method: 'POST',
      data: request,
      token: 'wallet-token',
    });
    expect(PublicWalletApiUrl.sparkIdentityChallenge).toBe('wallet/spark/identity-challenge');

    await api.sparkIdentityChallenge({ identityPublicKey: IDENTITY, purpose: 'address' }, 'other');
    expect(lastCall(mock)).toMatchObject({ data: { purpose: 'address' }, token: 'other' });
  });

  it('sends the proof with the session start and with a Spark address', async () => {
    const mock = createMockHttpClient({});
    const api = new PublicWalletApi(mock);

    await api.sparkStartSession({ identityPublicKey: IDENTITY, ...PROOF }, 't');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/spark/session',
      method: 'PUT',
      data: { identityPublicKey: IDENTITY, challenge: PROOF.challenge, signature: PROOF.signature },
      token: 't',
    });

    await api.upsertAddress({ chain: 'spark', address: 'spark1example', ...PROOF }, 't');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/addresses',
      method: 'PUT',
      data: { chain: 'spark', address: 'spark1example', challenge: PROOF.challenge, signature: PROOF.signature },
      token: 't',
    });
  });

  it('names the refusals of a proof', () => {
    const codes: PublicWalletApiErrorCode[] = [
      'SparkIdentityProofRequired',
      'SparkIdentityProofInvalid',
      'SparkIdentityInUse',
    ];
    expect(new Set(codes).size).toBe(3);
    const reasons: PublicSparkWalletStopReason[] = [
      'account-missing',
      'identity-challenge-invalid',
      'identity-proof-required',
      'identity-proof-invalid',
      'identity-in-use',
    ];
    expect(new Set(reasons).size).toBe(5);
  });
});

describe('WalletApi config: Spark network', () => {
  const families = { bitcoin: true, spark: false, evm: false };

  it.each<[string, PublicWalletConfig, PublicWalletSparkNetwork | undefined]>([
    ['regtest', { families, sparkNetwork: 'regtest' }, 'regtest'],
    ['mainnet', { families, sparkNetwork: 'mainnet' }, 'mainnet'],
    ['nothing on a wallet-api that does not send the field yet', { families }, undefined],
  ])('answers %s as GET wallet/config sent it', async (_label, body, expected) => {
    const mock = createMockHttpClient(body);
    const config: PublicWalletConfig = await new PublicWalletApi(mock).config();
    expect(lastCall(mock)).toEqual({ url: 'wallet/config', method: 'GET', token: false });
    expect(config.sparkNetwork).toBe(expected);
    expect(config.families).toEqual(families);
  });
});

describe('WalletApi Lightning address (through the package root)', () => {
  const { WalletApi: RootWalletApi } = jest.requireActual<typeof import('../index')>('../index');

  it.each<PublicWalletSparkLightningAddress>([
    { status: 'pending' },
    { status: 'pending', id: '0193002d-0000-7000-8000-000000000042' },
    { status: 'registered', address: '0123456789abcdef@dfx.swiss' },
    { status: 'failed', errorCode: 'name-taken' },
  ])('reads GET wallet/spark/lightning-address with the wallet session: %j', async (answer) => {
    const mock = createMockHttpClient(answer);
    const api = new RootWalletApi(mock);
    api.setSessionToken('stored');
    await expect(api.sparkLightningAddress()).resolves.toEqual(answer);
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/lightning-address', method: 'GET', token: 'stored' });
    await api.sparkLightningAddress('t');
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/lightning-address', method: 'GET', token: 't' });
  });

  it('reaches /v1/wallet/spark/lightning-address on the API host and surfaces WalletFeatureDisabled', async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse({ status: 'registered', address: '0123456789abcdef@dfx.swiss' }))
      .mockResolvedValueOnce(
        jsonResponse({ statusCode: 403, code: 'WalletFeatureDisabled', message: 'WalletFeatureDisabled' }, 403),
      );
    const client = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1', fetchFn });
    client.setToken('customer-token');

    await expect(client.wallet.sparkLightningAddress('session-token')).resolves.toEqual({
      status: 'registered',
      address: '0123456789abcdef@dfx.swiss',
    });
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://stg.api.dfx.swiss/v1/wallet/spark/lightning-address');
    expect(init.method).toBe('GET');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer session-token');

    await expect(client.wallet.sparkLightningAddress('session-token')).rejects.toMatchObject({
      statusCode: 403,
      code: 'WalletFeatureDisabled',
    });
  });

  it('names the job address of a sign request', () => {
    const job: PublicWalletSparkJob = 'address';
    const request: PublicWalletSparkSignRequest = {
      id: 'r',
      job,
      jobRef: '0193002d-0000-7000-8000-000000000042',
      signer: 'spark',
      method: 'signMessage',
      request: { args: [] },
      createdAt: '2026-12-15T00:00:00.000Z',
      expiresAt: '2026-12-15T00:01:00.000Z',
    };
    expect(request.job).toBe('address');
  });
});

describe('WalletApi through DfxApiClient', () => {
  it('reaches /v1/wallet/* on the API host and never sends the customer token', async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValue(jsonResponse({ families: { bitcoin: true, spark: false, evm: false } }));
    const client = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1', fetchFn });
    client.setToken('customer-token');

    const config = await client.wallet.config();
    expect(config.families.bitcoin).toBe(true);
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://stg.api.dfx.swiss/v1/wallet/config');
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();

    await client.wallet.addresses();
    const [, sessionInit] = fetchFn.mock.calls[1] as [string, RequestInit];
    expect((sessionInit.headers as Record<string, string>).Authorization).toBeUndefined();

    client.wallet.setSessionToken('wallet-token');
    await client.wallet.addresses();
    const [, walletInit] = fetchFn.mock.calls[2] as [string, RequestInit];
    expect((walletInit.headers as Record<string, string>).Authorization).toBe('Bearer wallet-token');
    expect(client.getToken()).toBe('customer-token');
  });

  it('surfaces the wallet-api error code', async () => {
    const fetchFn = jest
      .fn()
      .mockResolvedValue(
        jsonResponse({ statusCode: 422, code: 'InsufficientFunds', message: 'Not enough funds' }, 422),
      );
    const client = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1', fetchFn });
    const failure = client.wallet.bitcoinPrepare(
      'BitcoinRegtest',
      { addresses: ['a'], changeAddress: 'c', destination: 'd', amount: 'max' },
      's',
    );
    await expect(failure).rejects.toBeInstanceOf(ApiException);
    await expect(failure).rejects.toMatchObject({ statusCode: 422, code: 'InsufficientFunds' });
  });
});

describe('simulate endpoints (DFX backend)', () => {
  it('simulates a buy payment and a sell payout', async () => {
    const mock = createMockHttpClient(undefined);
    await new BuyApi(mock).simulatePayment(12, { amount: 100, currency: 'CHF', idempotencyKey: 'k' });
    expect(lastCall(mock)).toEqual({
      url: 'buy/12/simulatePayment',
      method: 'PUT',
      data: { amount: 100, currency: 'CHF', idempotencyKey: 'k' },
    });

    await new SellApi(mock).simulatePayout(34);
    expect(lastCall(mock)).toEqual({ url: 'sell/34/simulatePayout', method: 'PUT' });
  });
});
