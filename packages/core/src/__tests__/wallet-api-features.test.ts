// Through the package root, as the published package is used (CONTRIBUTING, "Adding or changing an API call"): a
// missing export fails these tests.
import {
  ApiException,
  DfxHttpClient,
  WalletApi,
  WalletApiUrl,
  isConfirmationKeyMissing,
  isWalletFeatureDisabled,
  walletReceiptQuery,
  type WalletApiErrorCode,
  type WalletAssetRegistry,
  type WalletDescriptorWalletRequest,
  type WalletEmailLoginRequest,
  type WalletEmailPasswordRequest,
  type WalletEmailPasswordResponse,
  type WalletEmailPreloginRequest,
  type WalletEmailPreloginResponse,
  type WalletEmailRegisterRequest,
  type WalletStoredPassphraseSlot,
  type WalletXpubCandidates,
  type WalletXpubCandidatesRequest,
  type WalletList,
  type WalletListQuery,
  type WalletPassphraseSlotRequest,
  type WalletPortfolio,
  type WalletPortfolioAsset,
  type WalletPortfolioHistory,
  type WalletPortfolioHolding,
  type WalletPrivateKeyWalletRequest,
  type WalletRegistryAsset,
  type WalletSeedPasswordRequest,
  type WalletSeedRequest,
  type WalletSeedState,
} from '../index';

function createMockHttpClient(resolve?: unknown) {
  const request = jest.fn().mockImplementation(() => Promise.resolve(resolve));
  return { request } as unknown as DfxHttpClient & { request: jest.Mock };
}

function lastCall(mock: ReturnType<typeof createMockHttpClient>) {
  const calls = mock.request.mock.calls;
  return calls[calls.length - 1][0];
}

const PASSPHRASE_SLOT: WalletPassphraseSlotRequest = {
  v: 1,
  id: '0193002d-0000-7000-8000-000000000002',
  kind: 'passphrase',
  kdf: {
    name: 'argon2id',
    version: 19,
    memoryKiB: 65536,
    iterations: 3,
    parallelism: 1,
    salt: 'AAAAAAAAAAAAAAAAAAAAAA',
  },
  nonce: 'bm9uY2Vub25jZW5v',
  wrappedKey: 'd3JhcHBlZA',
};

const PAYLOAD = { v: 1 as const, alg: 'A256GCM' as const, nonce: 'bm9uY2Vub25jZW5v', ciphertext: 'Y2lwaGVy' };

describe('WalletApi asset registry, portfolio and receipts', () => {
  it('loads the asset registry without any token', async () => {
    const registry: WalletAssetRegistry = { networks: [], assets: [], updatedAt: '2026-12-07T00:00:00.000Z' };
    const mock = createMockHttpClient(registry);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');
    await expect(api.assets()).resolves.toBe(registry);
    expect(lastCall(mock)).toEqual({ url: 'wallet/assets', method: 'GET', token: false });
  });

  it('names the asset every registry entry is a network form of', async () => {
    const bitcoin: WalletRegistryAsset = {
      id: 'Bitcoin:BTC',
      asset: 'BTC',
      network: 'Bitcoin',
      family: 'bitcoin',
      symbol: 'BTC',
      name: 'Bitcoin',
      decimals: 8,
      type: 'native',
      contractAddress: null,
      send: true,
      receive: true,
      sortOrder: 1,
    };
    const spark: WalletRegistryAsset = { ...bitcoin, id: 'Spark:BTC', network: 'Spark', family: 'spark', sortOrder: 2 };
    const registry: WalletAssetRegistry = {
      networks: [],
      assets: [bitcoin, spark],
      updatedAt: '2026-12-30T00:00:00.000Z',
    };
    const answer = await new WalletApi(createMockHttpClient(registry)).assets();
    expect(answer.assets.map((entry) => [entry.id, entry.asset])).toEqual([
      ['Bitcoin:BTC', 'BTC'],
      ['Spark:BTC', 'BTC'],
    ]);
  });

  it('answers one holding per asset with the entries it sums', async () => {
    const onBitcoin: WalletPortfolioAsset = {
      assetId: 'Bitcoin:BTC',
      source: 'chain',
      balance: '150000',
      value: 120,
      state: 'synced',
      testValue: false,
    };
    const onSpark: WalletPortfolioAsset = {
      ...onBitcoin,
      assetId: 'Spark:BTC',
      source: 'spark',
      balance: null,
      value: null,
      state: 'syncing',
    };
    // 1.5 with 6 decimals and 2 with 18 decimals.
    const sixDecimals: WalletPortfolioAsset = { ...onBitcoin, assetId: 'A:USDC', balance: '1500000', value: 1.2 };
    const eighteenDecimals: WalletPortfolioAsset = {
      ...onBitcoin,
      assetId: 'B:USDC',
      balance: '2000000000000000000',
      value: 1.6,
    };
    const euro: WalletPortfolioAsset = {
      ...onBitcoin,
      assetId: 'fiat:EUR',
      source: 'fiat',
      balance: '12000',
      value: 108,
    };
    const holdings: WalletPortfolioHolding[] = [
      // One side is not synced: no partial sum.
      {
        asset: 'BTC',
        symbol: 'BTC',
        name: 'Bitcoin',
        decimals: 8,
        balance: null,
        value: null,
        state: 'syncing',
        testValue: false,
        parts: [onBitcoin, onSpark],
      },
      {
        asset: 'USDC',
        symbol: 'USDC',
        name: 'USD Coin',
        decimals: 18,
        balance: '3500000000000000000',
        value: 2.8,
        state: 'synced',
        testValue: false,
        parts: [sixDecimals, eighteenDecimals],
      },
      {
        asset: 'fiat:EUR',
        symbol: 'EUR',
        name: 'Euro',
        decimals: 2,
        balance: '12000',
        value: 108,
        state: 'synced',
        testValue: false,
        parts: [euro],
      },
    ];
    const portfolio: WalletPortfolio = {
      currency: 'chf',
      state: 'syncing',
      syncedAt: null,
      pricesSyncedAt: null,
      pricesStale: false,
      testValue: false,
      total: null,
      assets: [onBitcoin, onSpark, sixDecimals, eighteenDecimals, euro],
      holdings,
    };
    const answer = await new WalletApi(createMockHttpClient(portfolio)).portfolio('chf');
    expect(answer.holdings).toBe(holdings);
    expect(answer.holdings?.flatMap((holding) => holding.parts)).toEqual(answer.assets);
  });

  it('reads an answer of an older wallet-api, which has no holdings', async () => {
    const older: WalletPortfolio = {
      currency: 'chf',
      state: 'synced',
      syncedAt: null,
      pricesSyncedAt: null,
      pricesStale: false,
      testValue: false,
      total: 0,
      assets: [],
    };
    const answer = await new WalletApi(createMockHttpClient(older)).portfolio('chf');
    expect(answer.holdings).toBeUndefined();
  });

  it('reads the portfolio and its history with the wallet session, explicit token first', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');

    await api.portfolio('chf');
    expect(lastCall(mock)).toEqual({ url: 'wallet/portfolio?currency=chf', method: 'GET', token: 'wallet-token' });
    await api.portfolioHistory('eur', '1w', 'other');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/portfolio/history?currency=eur&period=1w',
      method: 'GET',
      token: 'other',
    });
  });

  it('downloads a receipt as a file with the encoded query', async () => {
    const mock = createMockHttpClient({ data: 'pdf', headers: {} });
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');
    const txid = 'ab'.repeat(32);

    await api.bitcoinTransactionReceipt('Bitcoin', txid, { currency: 'chf' });
    expect(lastCall(mock)).toEqual({
      url: `wallet/bitcoin/Bitcoin/transactions/${txid}/receipt?currency=chf`,
      method: 'GET',
      responseType: 'blob',
      token: 'wallet-token',
    });
    await api.bitcoinTransactionReceipt('BitcoinRegtest', txid, { currency: 'usd', language: 'de', importId: 'a b' });
    expect(lastCall(mock).url).toBe(
      `wallet/bitcoin/BitcoinRegtest/transactions/${txid}/receipt?currency=usd&language=de&importId=a%20b`,
    );
  });

  it('keeps a hostile txid inside wallet/ and builds no request', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    await expect(api.bitcoinTransactionReceipt('Bitcoin', '..', { currency: 'chf' })).rejects.toThrow(
      'Path segment leaves wallet-api',
    );
    expect(mock.request).not.toHaveBeenCalled();
    expect(WalletApiUrl.bitcoinTransactionReceipt('Bitcoin', 'a/../b')).toBe(
      'wallet/bitcoin/Bitcoin/transactions/a%2F..%2Fb/receipt',
    );
  });

  it('builds the receipt query from the given fields only', () => {
    expect(walletReceiptQuery({ currency: 'chf' })).toBe('?currency=chf');
    expect(walletReceiptQuery({ currency: 'eur', importId: '&x=1' })).toBe('?currency=eur&importId=%26x%3D1');
  });

  it('receives the PDF through the real HTTP client', async () => {
    const pdf = new Blob(['%PDF-1.7']);
    const fetchFn = jest.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/pdf']]),
      blob: async () => pdf,
    }));
    const api = new WalletApi(new DfxHttpClient({ apiUrl: 'https://api.example/v1', fetchFn: fetchFn as never }));
    const file = await api.bitcoinTransactionReceipt('Bitcoin', 'ab'.repeat(32), { currency: 'chf' }, 't');
    expect(file).toEqual({ data: pdf, headers: { 'content-type': 'application/pdf' } });
    expect(fetchFn).toHaveBeenCalledWith(
      `https://api.example/v1/wallet/bitcoin/Bitcoin/transactions/${'ab'.repeat(32)}/receipt?currency=chf`,
      expect.objectContaining({ method: 'GET', headers: expect.objectContaining({ Authorization: 'Bearer t' }) }),
    );
  });
});

describe('WalletApi password wallet', () => {
  it('sends seedProtection only when given', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    await api.registerFinish({ challengeId: 'c', response: { id: 'r' }, seedProtection: 'password' });
    expect(lastCall(mock)).toEqual({
      url: 'wallet/register/finish',
      method: 'POST',
      data: { challengeId: 'c', response: { id: 'r' }, seedProtection: 'password' },
      token: false,
    });
  });

  it('uses the seed routes with the wallet session', async () => {
    const state: WalletSeedState = { seedProtection: 'password', walletSeed: null };
    const mock = createMockHttpClient(state);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');

    await expect(api.walletSeed()).resolves.toBe(state);
    expect(lastCall(mock)).toEqual({ url: 'wallet/seed', method: 'GET', token: 'wallet-token' });

    const seed: WalletSeedRequest = { id: 's', payload: PAYLOAD, slots: [PASSPHRASE_SLOT] };
    await api.storeWalletSeed(seed);
    expect(lastCall(mock)).toEqual({ url: 'wallet/seed', method: 'POST', data: seed, token: 'wallet-token' });

    await api.seedPasswordBegin('explicit');
    expect(lastCall(mock)).toEqual({ url: 'wallet/seed/password/begin', method: 'POST', token: 'explicit' });

    const change: WalletSeedPasswordRequest = {
      slots: [{ secretId: 's', slot: PASSPHRASE_SLOT }],
      challengeId: 'c',
      response: { id: 'r' },
    };
    await api.changeSeedPassword(change);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/seed/password',
      method: 'POST',
      data: change,
      token: 'wallet-token',
    });
  });

  it('uses the e-mail routes: the public ones without any token, the password change with the wallet session', async () => {
    const mock = createMockHttpClient({ token: 't', accountId: 'a' });
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');
    const kdf = PASSPHRASE_SLOT.kdf;

    const prelogin: WalletEmailPreloginRequest = { email: 'user@example.com' };
    await api.emailPrelogin(prelogin);
    expect(lastCall(mock)).toEqual({ url: 'wallet/email/prelogin', method: 'POST', data: prelogin, token: false });

    const register: WalletEmailRegisterRequest = {
      email: 'user@example.com',
      kdf,
      loginProof: 'cHJvb2Y',
      confirmPublicKey: 'a2V5',
      walletName: 'Mine',
    };
    await expect(api.emailRegister(register)).resolves.toEqual({ token: 't', accountId: 'a' });
    expect(lastCall(mock)).toEqual({ url: 'wallet/email/register', method: 'POST', data: register, token: false });

    const login: WalletEmailLoginRequest = { email: 'user@example.com', loginProof: 'cHJvb2Y' };
    await api.emailLogin(login);
    expect(lastCall(mock)).toEqual({ url: 'wallet/email/login', method: 'POST', data: login, token: false });
    // The optional confirmation key of the login.
    const withKey: WalletEmailLoginRequest = { ...login, confirmPublicKey: 'a2V5' };
    await api.emailLogin(withKey);
    expect(lastCall(mock).data).toEqual(withKey);

    const change: WalletEmailPasswordRequest = {
      loginProof: 'cHJvb2Y',
      kdf,
      newLoginProof: 'bmV3',
      newConfirmPublicKey: 'a2V5',
      slots: [{ secretId: 's', slot: PASSPHRASE_SLOT }],
    };
    // The answer of wallet-api#183: each new slot as stored.
    const stored: WalletStoredPassphraseSlot = { ...PASSPHRASE_SLOT, credentialId: null, createdAt: 'now' };
    const answer: WalletEmailPasswordResponse = { slots: [{ secretId: 's', slot: stored }] };
    mock.request.mockResolvedValueOnce(answer);
    await expect(api.emailChangePassword(change)).resolves.toBe(answer);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/email/password',
      method: 'POST',
      data: change,
      token: 'wallet-token',
    });
    await api.emailChangePassword(change, 'explicit');
    expect(lastCall(mock).token).toBe('explicit');
    const prelogin2: WalletEmailPreloginResponse = { kdf };
    expect(prelogin2.kdf.name).toBe('argon2id');
  });

  it('names the refusals of the e-mail routes', () => {
    const codes: WalletApiErrorCode[] = [
      'EmailInvalid',
      'EmailTaken',
      'EmailLoginFailed',
      'EmailLoginRateLimited',
      'RegistrationRateLimited',
      'EmailLoginNotConfigured',
      'LoginProofInvalid',
      'ConfirmPublicKeyInvalid',
      'EmailAccountRequired',
      'WalletNameInvalid',
      'WalletFeatureDisabled',
      'PassphraseSlotsMismatch',
    ];
    expect(codes).toHaveLength(12);
    // 409 of confirm/begin for an e-mail account without a confirmation key.
    const missingKey: WalletApiErrorCode = 'ConfirmationKeyMissing';
    expect(missingKey).toBe('ConfirmationKeyMissing');
  });

  it('recognises ConfirmationKeyMissing on the error, on a refusal it carries and on its cause', () => {
    const missing = new ApiException(409, 'ConfirmationKeyMissing', 'ConfirmationKeyMissing');
    expect(isConfirmationKeyMissing(missing)).toBe(true);
    // On a refusal an error carries, and on an error that wraps it.
    expect(isConfirmationKeyMissing({ code: 'submit-refused', refusal: { code: 'ConfirmationKeyMissing' } })).toBe(
      true,
    );
    expect(isConfirmationKeyMissing(Object.assign(new Error('refused'), { code: 'x', cause: missing }))).toBe(true);
    for (const other of [
      new ApiException(403, 'TransactionConfirmationRequired', 'TransactionConfirmationRequired'),
      new ApiException(409, 'ConfirmationKeyMissing'),
      { refusal: null, cause: 'ConfirmationKeyMissing' },
      'ConfirmationKeyMissing',
      null,
      undefined,
    ]) {
      expect(isConfirmationKeyMissing(other)).toBe(false);
    }
    expect(isWalletFeatureDisabled(new ApiException(403, 'Feature disabled', 'WalletFeatureDisabled'))).toBe(true);
    expect(isWalletFeatureDisabled(new ApiException(401, 'Login failed', 'EmailLoginFailed'))).toBe(false);
  });

  it('adds a passphrase slot to an imported seed', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    await api.addImportedSeedSlot('i', PASSPHRASE_SLOT, 't');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/imported-seeds/i/slots',
      method: 'POST',
      data: PASSPHRASE_SLOT,
      token: 't',
    });
  });
});

describe('WalletApi wallet management', () => {
  it('uses every wallet route with the wallet session', async () => {
    const list: WalletList = { items: [] };
    const mock = createMockHttpClient(list);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');

    await expect(api.wallets()).resolves.toBe(list);
    expect(lastCall(mock)).toEqual({ url: 'wallet/wallets', method: 'GET', token: 'wallet-token' });

    const xpubs: WalletListQuery = { kind: 'xpub', blockchain: 'BitcoinTestnet4' };
    await expect(api.wallets(undefined, xpubs)).resolves.toBe(list);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/wallets?kind=xpub&blockchain=BitcoinTestnet4',
      method: 'GET',
      token: 'wallet-token',
    });
    await api.wallets('other-token', { kind: 'address' });
    expect(lastCall(mock)).toEqual({ url: 'wallet/wallets?kind=address', method: 'GET', token: 'other-token' });
    await api.wallets(undefined, { blockchain: 'Bitcoin' });
    expect(lastCall(mock)).toEqual({ url: 'wallet/wallets?blockchain=Bitcoin', method: 'GET', token: 'wallet-token' });
    await api.wallets(undefined, {});
    expect(lastCall(mock)).toEqual({ url: 'wallet/wallets', method: 'GET', token: 'wallet-token' });

    const addresses = { blockchain: 'Bitcoin' as const, addresses: ['bc1q'] };
    await api.createAddressWallet(addresses);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/wallets/addresses',
      method: 'POST',
      data: addresses,
      token: 'wallet-token',
    });

    const xpub = { blockchain: 'Bitcoin' as const, extendedKey: 'xpub', scriptType: 'wpkh' as const };
    await api.createXpubWallet(xpub);
    expect(lastCall(mock)).toEqual({ url: 'wallet/wallets/xpub', method: 'POST', data: xpub, token: 'wallet-token' });

    const descriptor: WalletDescriptorWalletRequest = { blockchain: 'Bitcoin', descriptor: 'wpkh(xpub/<0;1>/*)' };
    await api.createDescriptorWallet(descriptor);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/wallets/descriptor',
      method: 'POST',
      data: descriptor,
      token: 'wallet-token',
    });
    await api.createDescriptorWallet(descriptor, 'other');
    expect(lastCall(mock)).toMatchObject({ token: 'other' });

    const candidatesRequest: WalletXpubCandidatesRequest = { blockchain: 'Bitcoin', extendedKey: 'xpub' };
    await api.xpubCandidates(candidatesRequest, 'other');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/wallets/xpub/candidates',
      method: 'POST',
      data: candidatesRequest,
      token: 'other',
    });

    const privateKey: WalletPrivateKeyWalletRequest = {
      id: 'k',
      payload: PAYLOAD,
      slots: [PASSPHRASE_SLOT],
      blockchain: 'Bitcoin',
      publicKey: '02'.padEnd(66, '1'),
    };
    await api.createPrivateKeyWallet(privateKey, 'other');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/wallets/private-key',
      method: 'POST',
      data: privateKey,
      token: 'other',
    });

    await api.addWalletSlot('k', PASSPHRASE_SLOT);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/wallets/k/slots',
      method: 'POST',
      data: PASSPHRASE_SLOT,
      token: 'wallet-token',
    });
    await api.deleteWalletSlot('k', 's');
    expect(lastCall(mock)).toEqual({ url: 'wallet/wallets/k/slots/s/delete', method: 'POST', token: 'wallet-token' });
    await api.deleteWallet('k');
    expect(lastCall(mock)).toEqual({ url: 'wallet/wallets/k/delete', method: 'POST', token: 'wallet-token' });
  });

  it('answers the xpub candidates as wallet-api sends them', async () => {
    const answer: WalletXpubCandidates = {
      candidates: [
        {
          scriptType: 'wpkh',
          descriptor: 'wpkh(xpub/<0;1>/*)#checksum',
          state: 'used',
          txCount: 2,
          balance: { confirmed: 1000, unconfirmed: 0, total: 1000 },
        },
        {
          scriptType: 'tr',
          descriptor: 'tr(xpub/<0;1>/*)#checksum',
          state: 'syncing',
          txCount: 0,
          balance: { confirmed: 0, unconfirmed: 0, total: 0 },
        },
      ],
      complete: false,
    };
    const mock = createMockHttpClient(answer);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');
    await expect(api.xpubCandidates({ blockchain: 'BitcoinTestnet4', extendedKey: 'tpub' })).resolves.toBe(answer);
    expect(lastCall(mock).token).toBe('wallet-token');
    const codes: WalletApiErrorCode[] = ['DescriptorChecksumInvalid', 'DescriptorKindNotSupported'];
    expect(codes).toHaveLength(2);
  });

  it('keeps caller ids inside wallet/', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    await expect(api.deleteWallet('..')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.deleteWalletSlot('k', '.')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.addWalletSlot('..', PASSPHRASE_SLOT)).rejects.toThrow('Path segment leaves wallet-api');
    expect(mock.request).not.toHaveBeenCalled();
  });
});

describe('isWalletFeatureDisabled', () => {
  it('reads the switched-off feature by its code from a real wallet-api answer', async () => {
    const fetchFn = jest.fn(async () => ({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      json: async () => ({ statusCode: 403, code: 'WalletFeatureDisabled', message: 'Feature disabled' }),
    }));
    const api = new WalletApi(new DfxHttpClient({ apiUrl: 'https://api.example/v1', fetchFn: fetchFn as never }));
    const error = await api.portfolio('chf', 't').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiException);
    expect(isWalletFeatureDisabled(error)).toBe(true);
    const code: WalletApiErrorCode = 'WalletFeatureDisabled';
    expect((error as ApiException).code).toBe(code);
  });

  it('passes the refusal of a wrong wallet list filter on by its code', async () => {
    const fetchFn = jest.fn(async () => ({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      json: async () => ({ statusCode: 400, code: 'WalletFilterInvalid', message: 'Invalid filter' }),
    }));
    const api = new WalletApi(new DfxHttpClient({ apiUrl: 'https://api.example/v1', fetchFn: fetchFn as never }));
    const error = await api.wallets('t', { kind: 'xpub' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiException);
    const code: WalletApiErrorCode = 'WalletFilterInvalid';
    expect((error as ApiException).code).toBe(code);
    expect(isWalletFeatureDisabled(error)).toBe(false);
  });

  it('is false for every other value', () => {
    for (const value of [undefined, null, 'WalletFeatureDisabled', 403, { code: 'WalletFamilyDisabled' }, {}]) {
      expect(isWalletFeatureDisabled(value)).toBe(false);
    }
    expect(isWalletFeatureDisabled(new ApiException(403, 'Feature disabled', 'WalletFeatureDisabled'))).toBe(true);
  });

  it('types the portfolio answers with unknown values as null', () => {
    const portfolio: WalletPortfolio = {
      currency: 'chf',
      state: 'syncing',
      syncedAt: null,
      pricesSyncedAt: '2026-12-07T11:59:40.000Z',
      pricesStale: false,
      testValue: false,
      total: null,
      assets: [
        { assetId: 'Bitcoin:BTC', source: 'chain', balance: null, value: null, state: 'syncing', testValue: false },
      ],
    };
    const history: WalletPortfolioHistory = { ...portfolio, period: '1d', points: [{ time: 1, value: null }] };
    expect(history.points[0].value).toBeNull();
  });
});
