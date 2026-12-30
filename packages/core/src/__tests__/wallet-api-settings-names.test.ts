// Through the package root, as the published package is used (CONTRIBUTING, "Adding or changing an API call"): a
// missing export fails these tests.
import {
  ApiException,
  DfxHttpClient,
  normalizeWalletSettings,
  WALLET_DISPLAY_CURRENCIES,
  WALLET_NETWORK_MODES,
  WalletApi,
  WalletApiUrl,
  isWalletFeatureEnabled,
  walletSettingsBody,
  type WalletAddressWalletRequest,
  type WalletApiErrorCode,
  type WalletBitcoinAccount,
  type WalletBitcoinOutgoing,
  type WalletBitcoinSubmitResponse,
  type WalletConfig,
  type WalletDescriptorWalletRequest,
  type WalletDisplayCurrency,
  type WalletFeatureName,
  type WalletFeatures,
  type WalletHistoryId,
  type WalletListEntry,
  type WalletNameRequest,
  type WalletNetworkMode,
  type WalletSettings,
  type WalletSettingsRequest,
  type WalletSettingsUpdate,
  type WalletUltraAccount,
  type WalletXpubWalletRequest,
} from '../index';

function createMockHttpClient(resolve?: unknown) {
  const request = jest.fn().mockImplementation(() => Promise.resolve(resolve));
  return { request } as unknown as DfxHttpClient & { request: jest.Mock };
}

function lastCall(mock: ReturnType<typeof createMockHttpClient>) {
  const calls = mock.request.mock.calls;
  return calls[calls.length - 1][0];
}

const HISTORY_ID: WalletHistoryId = `h-${'A'.repeat(22)}`;

function outgoing(fields: Partial<WalletBitcoinOutgoing> = {}): WalletBitcoinOutgoing {
  return {
    txid: 'ab'.repeat(32),
    prepareId: 'p-1',
    status: 'queued',
    amount: 1000,
    fee: 200,
    destination: 'bcrt1qdest',
    createdAt: '2026-12-01T00:00:00.000Z',
    broadcastAt: null,
    confirmedAt: null,
    blockHeight: null,
    attempts: 0,
    reason: null,
    ...fields,
  };
}

describe('WalletApi wallet settings', () => {
  const SETTINGS: WalletSettings = { currency: 'CHF', expertMode: true, networkMode: 'testnet' };

  it('reads the settings with the wallet session, explicit token first', async () => {
    const mock = createMockHttpClient(SETTINGS);
    const api = new WalletApi(mock);

    await expect(api.walletSettings()).resolves.toEqual(SETTINGS);
    expect(lastCall(mock)).toEqual({ url: 'wallet/settings', method: 'GET', token: false });
    api.setSessionToken('wallet-token');
    await api.walletSettings();
    expect(lastCall(mock)).toEqual({ url: 'wallet/settings', method: 'GET', token: 'wallet-token' });
    await api.walletSettings('other');
    expect(lastCall(mock).token).toBe('other');
    expect(WalletApiUrl.settings).toBe('wallet/settings');
  });

  it('gives the answer of an older wallet-api without expertMode and networkMode the defaults', async () => {
    const api = new WalletApi(createMockHttpClient({ currency: 'EUR' }));
    await expect(api.walletSettings()).resolves.toEqual({ currency: 'EUR', expertMode: false, networkMode: 'mainnet' });
  });

  it('posts exactly the settings an update names and answers the settings after it', async () => {
    const mock = createMockHttpClient(SETTINGS);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');

    const currencies: WalletDisplayCurrency[] = ['CHF', 'EUR', 'USD'];
    for (const currency of currencies) {
      // The currency-only request of before still compiles under its deprecated name.
      const request: WalletSettingsRequest = { currency };
      await expect(api.saveWalletSettings(request)).resolves.toEqual(SETTINGS);
      expect(lastCall(mock)).toEqual({
        url: 'wallet/settings',
        method: 'POST',
        data: { currency },
        token: 'wallet-token',
      });
    }
    const updates: [WalletSettingsUpdate, Partial<WalletSettings>][] = [
      [{ expertMode: true }, { expertMode: true }],
      [{ expertMode: false }, { expertMode: false }],
      [{ networkMode: 'testnet' }, { networkMode: 'testnet' }],
      [
        { expertMode: true, networkMode: 'testnet' },
        { expertMode: true, networkMode: 'testnet' },
      ],
      [
        { currency: 'USD', expertMode: false, networkMode: 'mainnet' },
        { currency: 'USD', expertMode: false, networkMode: 'mainnet' },
      ],
      [{ currency: 'EUR', networkMode: undefined }, { currency: 'EUR' }],
      [{ currency: 'EUR', unknown: 1 } as WalletSettingsUpdate, { currency: 'EUR' }],
    ];
    for (const [update, data] of updates) {
      await api.saveWalletSettings(update, 'other');
      expect(lastCall(mock)).toEqual({ url: 'wallet/settings', method: 'POST', data, token: 'other' });
    }
  });

  it('refuses an update without any setting before anything is sent', async () => {
    const mock = createMockHttpClient(SETTINGS);
    const api = new WalletApi(mock);
    for (const update of [{}, { currency: undefined }, undefined, null]) {
      const refusal = await api.saveWalletSettings(update as unknown as WalletSettingsUpdate).catch((error) => error);
      expect(refusal).toBeInstanceOf(ApiException);
      expect(refusal).toMatchObject({ statusCode: 400, code: 'SettingsEmpty' });
    }
    expect(mock.request).not.toHaveBeenCalled();
  });

  it('normalizes the POST answer of an older wallet-api as well', async () => {
    const api = new WalletApi(createMockHttpClient({ currency: 'USD' }));
    await expect(api.saveWalletSettings({ currency: 'USD' })).resolves.toEqual({
      currency: 'USD',
      expertMode: false,
      networkMode: 'mainnet',
    });
  });

  it('passes a refusal of wallet-api on with its code', async () => {
    const mock = createMockHttpClient();
    mock.request.mockRejectedValueOnce(new ApiException(400, 'Expert mode first', 'NetworkModeRequiresExpertMode'));
    const api = new WalletApi(mock);
    await expect(api.saveWalletSettings({ networkMode: 'testnet' })).rejects.toMatchObject({
      code: 'NetworkModeRequiresExpertMode',
    });
  });
});

describe('normalizeWalletSettings', () => {
  it('keeps a complete answer and fills the defaults of an older one', () => {
    expect(normalizeWalletSettings({ currency: 'CHF', expertMode: true, networkMode: 'testnet' })).toEqual({
      currency: 'CHF',
      expertMode: true,
      networkMode: 'testnet',
    });
    expect(normalizeWalletSettings({ currency: 'CHF', expertMode: true, networkMode: 'mainnet' })).toEqual({
      currency: 'CHF',
      expertMode: true,
      networkMode: 'mainnet',
    });
    expect(normalizeWalletSettings({ currency: 'CHF' })).toEqual({
      currency: 'CHF',
      expertMode: false,
      networkMode: 'mainnet',
    });
  });

  it('never answers the testnet mode without expert mode, nor an unknown mode or a non-boolean expert mode', () => {
    const odd = [
      { currency: 'EUR', expertMode: false, networkMode: 'testnet' },
      { currency: 'EUR', networkMode: 'testnet' },
      { currency: 'EUR', expertMode: 'true', networkMode: 'testnet' },
      { currency: 'EUR', expertMode: 1, networkMode: 'testnet' },
    ];
    for (const settings of odd) {
      expect(normalizeWalletSettings(settings as unknown as WalletSettings)).toMatchObject({
        expertMode: false,
        networkMode: 'mainnet',
      });
    }
    expect(
      normalizeWalletSettings({
        currency: 'EUR',
        expertMode: true,
        networkMode: 'regtest',
      } as unknown as WalletSettings),
    ).toMatchObject({ expertMode: true, networkMode: 'mainnet' });
  });

  it('keeps fields a later wallet-api adds', () => {
    expect(normalizeWalletSettings({ currency: 'USD', later: 1 } as unknown as WalletSettings)).toEqual({
      currency: 'USD',
      expertMode: false,
      networkMode: 'mainnet',
      later: 1,
    });
  });
});

describe('walletSettingsBody and the settings constants', () => {
  it('lists the currencies and network modes, frozen', () => {
    expect([...WALLET_DISPLAY_CURRENCIES]).toEqual(['CHF', 'EUR', 'USD']);
    expect([...WALLET_NETWORK_MODES]).toEqual(['mainnet', 'testnet']);
    expect(Object.isFrozen(WALLET_DISPLAY_CURRENCIES)).toBe(true);
    expect(Object.isFrozen(WALLET_NETWORK_MODES)).toBe(true);
  });

  it('takes only the named settings and refuses none', () => {
    expect(walletSettingsBody({ expertMode: false })).toEqual({ expertMode: false });
    expect(() => walletSettingsBody({} as WalletSettingsUpdate)).toThrow(ApiException);
  });

  it('names the error codes of the settings', () => {
    const codes: WalletApiErrorCode[] = [
      'CurrencyInvalid',
      'ExpertModeInvalid',
      'NetworkModeInvalid',
      'NetworkModeRequiresExpertMode',
      'SettingsEmpty',
      'WalletSettingsRateLimited',
    ];
    expect(codes).toHaveLength(6);
    const mode: WalletNetworkMode = 'testnet';
    expect(WALLET_NETWORK_MODES).toContain(mode);
  });
});

describe('WalletApi wallet names', () => {
  it('renames and clears the name of a wallet and answers the wallet', async () => {
    const wallet = { id: 'w-1', kind: 'xpub', name: 'Savings' } as WalletListEntry;
    const mock = createMockHttpClient(wallet);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');

    const rename: WalletNameRequest = { name: 'Savings' };
    await expect(api.renameWallet('w-1', rename)).resolves.toBe(wallet);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/wallets/w-1/name',
      method: 'POST',
      data: rename,
      token: 'wallet-token',
    });
    await api.renameWallet('w 1', { name: null }, 'other');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/wallets/w%201/name',
      method: 'POST',
      data: { name: null },
      token: 'other',
    });
  });

  it('keeps a hostile wallet id inside wallet/ and builds no request', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    await expect(api.renameWallet('..', { name: 'x' })).rejects.toThrow('Path segment leaves wallet-api');
    expect(mock.request).not.toHaveBeenCalled();
    expect(WalletApiUrl.walletName('a/../b')).toBe('wallet/wallets/a%2F..%2Fb/name');
  });

  it('sends the optional name of a new watch-only wallet as given', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');
    const addresses: WalletAddressWalletRequest = { blockchain: 'Bitcoin', addresses: ['bc1q'], name: 'Cold' };
    const xpub: WalletXpubWalletRequest = { blockchain: 'Bitcoin', extendedKey: 'zpub', name: null };

    await api.createAddressWallet(addresses);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/wallets/addresses',
      method: 'POST',
      data: addresses,
      token: 'wallet-token',
    });
    await api.createXpubWallet(xpub);
    expect(lastCall(mock)).toEqual({ url: 'wallet/wallets/xpub', method: 'POST', data: xpub, token: 'wallet-token' });
    const descriptors: WalletDescriptorWalletRequest[] = [
      { blockchain: 'Bitcoin', descriptor: 'wpkh(xpub/<0;1>/*)', name: 'Hardware' },
      { blockchain: 'Bitcoin', descriptor: 'wpkh(xpub/<0;1>/*)', name: null },
    ];
    for (const descriptor of descriptors) {
      await api.createDescriptorWallet(descriptor);
      expect(lastCall(mock)).toEqual({
        url: 'wallet/wallets/descriptor',
        method: 'POST',
        data: descriptor,
        token: 'wallet-token',
      });
    }
  });

  it('names the codes of names and settings', () => {
    const codes: WalletApiErrorCode[] = [
      'WalletNameInvalid',
      'WalletNameNotSupported',
      'WalletSettingsRateLimited',
      'CurrencyInvalid',
      'HistoryCursorInvalid',
    ];
    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe('isWalletFeatureEnabled', () => {
  it('is true only for a switch the config reports as true', () => {
    const features: WalletFeatures = { walletSettings: true, walletNames: false };
    const config: WalletConfig = { families: { bitcoin: true, spark: false, evm: false }, features };
    expect(isWalletFeatureEnabled(config, 'walletSettings')).toBe(true);
    expect(isWalletFeatureEnabled(config, 'walletNames')).toBe(false);
    expect(isWalletFeatureEnabled(config, 'opaqueHistoryIds')).toBe(false);
  });

  it('counts the config of an older wallet-api, without features, as off', () => {
    const older: WalletConfig = { families: { bitcoin: true, spark: false, evm: false } };
    const names: WalletFeatureName[] = [
      'walletSettings',
      'walletNames',
      'opaqueHistoryIds',
      'lastPasskeyConfirmation',
      'transactionPasskeyConfirmation',
    ];
    for (const name of names) {
      expect(isWalletFeatureEnabled(older, name)).toBe(false);
      expect(isWalletFeatureEnabled(undefined, name)).toBe(false);
    }
  });

  it('names exactly the switches of wallet-api (WALLET_FEATURES)', () => {
    // A Record needs every name of the union and refuses any other key, so the type check fails on a missing or an
    // extra switch.
    const _all: Record<WalletFeatureName, true> = {
      assetList: true,
      bitcoinCancel: true,
      bitcoinSpeedUp: true,
      businessReceipts: true,
      chainReceipts: true,
      customFeeRate: true,
      destinationCheck: true,
      dfxHistory: true,
      dfxSwap: true,
      emailPasswordLogin: true,
      fiatBalances: true,
      fiatValues: true,
      hardwareWallets: true,
      lastPasskeyConfirmation: true,
      lightningAddress: true,
      liveUpdates: true,
      nextBlockFee: true,
      opaqueHistoryIds: true,
      openCryptoPay: true,
      passwordWallet: true,
      portfolioHistory: true,
      sessionReloadSecret: true,
      transactionPasskeyConfirmation: true,
      ultra: true,
      walletManagement: true,
      walletNames: true,
      walletSettings: true,
      waystoneRegtest: true,
      waystoneWelcomeGrant: true,
    };
    // The check is the `Record<WalletFeatureName, true>` literal above, type-checked by ts-jest: a missing or an extra
    // switch fails compilation, so no count is kept here (issue #384: a literal count went stale).
    expect(
      isWalletFeatureEnabled(
        { families: { bitcoin: true, spark: false, evm: false }, features: { lastPasskeyConfirmation: true } },
        'lastPasskeyConfirmation',
      ),
    ).toBe(true);
  });

  it('reads the effective state of the e-mail and password login without a cast', () => {
    const families = { bitcoin: true, spark: false, evm: false };
    // wallet-api reports it true only while emailPasswordLogin and passwordWallet are on and its e-mail secrets are set.
    expect(
      isWalletFeatureEnabled(
        { families, features: { emailPasswordLogin: true, passwordWallet: true } },
        'emailPasswordLogin',
      ),
    ).toBe(true);
    expect(isWalletFeatureEnabled({ families, features: { emailPasswordLogin: false } }, 'emailPasswordLogin')).toBe(
      false,
    );
    // An older wallet-api that does not report it: off, so the app shows no e-mail login.
    expect(isWalletFeatureEnabled({ families, features: { passwordWallet: true } }, 'emailPasswordLogin')).toBe(false);
  });

  it('reads the config through the client', async () => {
    const config: WalletConfig = {
      families: { bitcoin: true, spark: false, evm: false },
      features: { opaqueHistoryIds: true },
    };
    const mock = createMockHttpClient(config);
    const api = new WalletApi(mock);
    const answer = await api.config();
    expect(lastCall(mock)).toEqual({ url: 'wallet/config', method: 'GET', token: false });
    expect(isWalletFeatureEnabled(answer, 'opaqueHistoryIds')).toBe(true);
  });
});

describe('WalletApi opaque history ids', () => {
  it('passes historyId of the account rows, payments and the unresolved payment through unchanged', async () => {
    const account = {
      blockchain: 'Bitcoin',
      history: [
        {
          txid: 'ab'.repeat(32),
          confirmed: false,
          height: null,
          time: null,
          confirmations: 0,
          netAmount: -1200,
          fee: 200,
          direction: 'outgoing',
          historyId: HISTORY_ID,
        },
      ],
      outgoing: [outgoing({ historyId: HISTORY_ID })],
      unresolvedPayment: outgoing({ historyId: HISTORY_ID }),
    } as WalletBitcoinAccount;
    const mock = createMockHttpClient(account);
    const api = new WalletApi(mock);
    const answer = await api.bitcoinAccount('Bitcoin', { addresses: ['bc1q'] }, 'wallet-token');
    expect(answer.history[0].historyId).toBe(HISTORY_ID);
    expect(answer.outgoing?.[0].historyId).toBe(HISTORY_ID);
    expect(answer.unresolvedPayment?.historyId).toBe(HISTORY_ID);
  });

  it('passes historyId of both submit answers and of the Ultra account through', async () => {
    const queued: WalletBitcoinSubmitResponse = {
      txid: 'ab'.repeat(32),
      prepareId: 'p-1',
      alreadySubmitted: false,
      status: 'queued',
      historyId: HISTORY_ID,
    };
    const mock = createMockHttpClient(queued);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');
    await expect(api.bitcoinSubmit('Bitcoin', { prepareId: 'p-1', psbt: 'cHNidP8A' })).resolves.toHaveProperty(
      'historyId',
      HISTORY_ID,
    );
    await expect(api.ultraSubmit('Bitcoin', { preparedId: 'p-1', psbt: 'cHNidP8A' })).resolves.toHaveProperty(
      'historyId',
      HISTORY_ID,
    );

    const ultra = {
      wallets: [{ id: 'u-1', history: [{ historyId: HISTORY_ID }], outgoing: [outgoing({ historyId: HISTORY_ID })] }],
      unresolvedPayment: outgoing({ historyId: HISTORY_ID }),
    } as unknown as WalletUltraAccount;
    mock.request.mockResolvedValueOnce(ultra);
    const answer = await api.ultraAccount('Bitcoin');
    expect(answer.wallets[0].history[0].historyId).toBe(HISTORY_ID);
    expect(answer.wallets[0].outgoing[0].historyId).toBe(HISTORY_ID);
    expect(answer.unresolvedPayment?.historyId).toBe(HISTORY_ID);
  });

  it('reads a history entry and its receipt by the opaque id', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');
    await api.historyEntry(HISTORY_ID);
    expect(lastCall(mock)).toEqual({ url: `wallet/history/${HISTORY_ID}`, method: 'GET', token: 'wallet-token' });
    await api.historyReceipt(HISTORY_ID, { currency: 'chf' });
    expect(lastCall(mock).url).toBe(`wallet/history/${HISTORY_ID}/receipt?currency=chf`);
  });
});
