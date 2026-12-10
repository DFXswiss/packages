// Through the package root, as the published package is used (CONTRIBUTING, "Adding or changing an API call"): a
// missing export fails these tests.
import {
  DfxHttpClient,
  WalletApi,
  WalletApiUrl,
  walletQuery,
  type WalletApiErrorCode,
  type WalletDfxLink,
  type WalletFiatBalances,
  type WalletFiatMovement,
  type WalletFiatMovementType,
  type WalletHistoryEntryDetail,
  type WalletHistoryKind,
  type WalletHistoryPage,
  type WalletPortfolio,
  type WalletPortfolioFiatAssetId,
  type WalletPortfolioSource,
  type WalletUltraAccount,
  type WalletUltraPrepareRequest,
} from '../index';

function createMockHttpClient(resolve?: unknown) {
  const request = jest.fn().mockImplementation(() => Promise.resolve(resolve));
  return { request } as unknown as DfxHttpClient & { request: jest.Mock };
}

function lastCall(mock: ReturnType<typeof createMockHttpClient>) {
  const calls = mock.request.mock.calls;
  return calls[calls.length - 1][0];
}

describe('walletQuery', () => {
  it('encodes every given value and leaves out undefined ones', () => {
    expect(walletQuery({})).toBe('');
    expect(walletQuery({ limit: undefined })).toBe('');
    expect(walletQuery({ limit: 20, cursor: 'a+b&c=d' })).toBe('?limit=20&cursor=a%2Bb%26c%3Dd');
    expect(walletQuery({ 'a b': 'x', scope: undefined, c: 0 })).toBe('?a%20b=x&c=0');
  });
});

describe('WalletApi DFX link and merged history', () => {
  it('reads, saves and deletes the DFX link with the wallet session, explicit token first', async () => {
    const link: WalletDfxLink = { state: 'active', linkedAt: 'now', lastSyncAt: null, lastError: null };
    const mock = createMockHttpClient(link);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');

    await expect(api.dfxLink()).resolves.toBe(link);
    expect(lastCall(mock)).toEqual({ url: 'wallet/dfx-link', method: 'GET', token: 'wallet-token' });
    await api.saveDfxLink({ credential: 'dfxh_credential' }, 'other');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/dfx-link',
      method: 'PUT',
      data: { credential: 'dfxh_credential' },
      token: 'other',
    });
    await api.deleteDfxLink();
    expect(lastCall(mock)).toEqual({ url: 'wallet/dfx-link/delete', method: 'POST', token: 'wallet-token' });
  });

  it('pages the history and reads one entry', async () => {
    const page: WalletHistoryPage = { entries: [], nextCursor: null, matchedAt: null };
    const mock = createMockHttpClient(page);
    const api = new WalletApi(mock);

    await expect(api.history()).resolves.toBe(page);
    expect(lastCall(mock)).toEqual({ url: 'wallet/history', method: 'GET', token: false });
    api.setSessionToken('wallet-token');
    await api.history({ limit: 50, cursor: 'c/1' });
    expect(lastCall(mock)).toEqual({
      url: 'wallet/history?limit=50&cursor=c%2F1',
      method: 'GET',
      token: 'wallet-token',
    });
    await api.history({ cursor: 'n' }, 'other');
    expect(lastCall(mock)).toEqual({ url: 'wallet/history?cursor=n', method: 'GET', token: 'other' });

    const detail = { id: 'd-1' } as WalletHistoryEntryDetail;
    mock.request.mockResolvedValueOnce(detail);
    await expect(api.historyEntry('c-Bitcoin-ab')).resolves.toBe(detail);
    expect(lastCall(mock)).toEqual({ url: 'wallet/history/c-Bitcoin-ab', method: 'GET', token: 'wallet-token' });
  });

  it('downloads a history receipt and the CoinTracking export as files', async () => {
    const mock = createMockHttpClient({ data: 'file', headers: {} });
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');

    await api.historyReceipt('d-1', { currency: 'chf' });
    expect(lastCall(mock)).toEqual({
      url: 'wallet/history/d-1/receipt?currency=chf',
      method: 'GET',
      responseType: 'blob',
      token: 'wallet-token',
    });
    await api.historyReceipt('d 1', { currency: 'eur', language: 'it' }, 'other');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/history/d%201/receipt?currency=eur&language=it',
      method: 'GET',
      responseType: 'blob',
      token: 'other',
    });
    await api.coinTrackingExport({ scope: 'all' });
    expect(lastCall(mock)).toEqual({
      url: 'wallet/history/export/cointracking?scope=all',
      method: 'GET',
      responseType: 'blob',
      token: 'wallet-token',
    });
    await api.coinTrackingExport({ scope: 'withoutDfxExport' }, 'other');
    expect(lastCall(mock).url).toBe('wallet/history/export/cointracking?scope=withoutDfxExport');
    expect(lastCall(mock).token).toBe('other');
  });

  it('keeps a hostile history id inside wallet/ and builds no request', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    await expect(api.historyEntry('..')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.historyReceipt('.', { currency: 'chf' })).rejects.toThrow('Path segment leaves wallet-api');
    expect(mock.request).not.toHaveBeenCalled();
    expect(WalletApiUrl.historyEntry('a/../b')).toBe('wallet/history/a%2F..%2Fb');
    expect(WalletApiUrl.historyReceipt('export')).toBe('wallet/history/export/receipt');
  });
});

describe('WalletApi entries and assets of the fiat balance', () => {
  it('answers a returned payout of the fiat balance with its movements as wallet-api sends it', async () => {
    const movements: WalletFiatMovement[] = [
      { id: 'm1', type: 'PayoutReserved', currency: 'CHF', amount: '250.00', direction: 'out', time: '2026-12-01' },
      { id: 'm2', type: 'PayoutReturned', currency: 'CHF', amount: '250.00', direction: 'in', time: '2026-12-02' },
    ];
    const kind: WalletHistoryKind = 'payout';
    const type: WalletFiatMovementType = 'PayoutReturned';
    const detail: WalletHistoryEntryDetail = {
      id: `f-${'A'.repeat(43)}`,
      kind,
      state: 'returned',
      time: '2026-12-01T00:00:00.000Z',
      legs: [],
      // What was paid, and what came back.
      fiatLegs: [
        { currency: 'CHF', amount: '250.00', direction: 'out' },
        { currency: 'CHF', amount: '250.00', direction: 'in' },
      ],
      chainTxIds: [],
      dfxReference: 'order-17',
      fees: [],
      rates: [],
      paymentMethod: 'bank',
      times: { created: '2026-12-01', updated: '2026-12-02', completed: '2026-12-02' },
      chainTransactions: [],
      dfx: null,
      fiatMovements: movements,
    };
    const mock = createMockHttpClient(detail);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');
    const answer = await api.historyEntry(detail.id);
    expect(lastCall(mock)).toEqual({ url: `wallet/history/f-${'A'.repeat(43)}`, method: 'GET', token: 'wallet-token' });
    expect(answer.fiatMovements?.map((movement) => movement.type)).toEqual(['PayoutReserved', type]);
    // An entry without movements has no such field.
    const chain: WalletHistoryEntryDetail = {
      ...detail,
      id: 'c-Bitcoin-ab',
      kind: 'receive',
      fiatMovements: undefined,
    };
    expect(chain.fiatMovements).toBeUndefined();
  });

  it('answers the fiat balances as portfolio assets of the source fiat', async () => {
    const asset: WalletPortfolioFiatAssetId = 'fiat:EUR';
    const source: WalletPortfolioSource = 'fiat';
    const portfolio: WalletPortfolio = {
      currency: 'chf',
      state: 'synced',
      syncedAt: null,
      pricesSyncedAt: null,
      pricesStale: false,
      testValue: false,
      total: 108,
      assets: [{ assetId: asset, source, balance: '12000', value: 108, state: 'synced', testValue: false }],
    };
    const mock = createMockHttpClient(portfolio);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');
    await expect(api.portfolio('chf')).resolves.toBe(portfolio);
    expect(lastCall(mock)).toEqual({ url: 'wallet/portfolio?currency=chf', method: 'GET', token: 'wallet-token' });
  });
});

describe('WalletApi fiat balances', () => {
  it('reads the fiat balances with the wallet session', async () => {
    const balances: WalletFiatBalances = { syncedAt: null, state: 'notLinked', balances: [] };
    const mock = createMockHttpClient(balances);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');
    await expect(api.fiatBalances()).resolves.toBe(balances);
    expect(lastCall(mock)).toEqual({ url: 'wallet/fiat', method: 'GET', token: 'wallet-token' });
    await api.fiatBalances('other');
    expect(lastCall(mock).token).toBe('other');
  });
});

describe('WalletApi DFX Ultra', () => {
  it('registers the descriptor and reads the accounts', async () => {
    const account: WalletUltraAccount = { wallets: [] };
    const mock = createMockHttpClient(account);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');
    const descriptor = { descriptor: 'wsh(sortedmulti(2,a,b,c))' };

    await api.ultraRegisterDescriptor('BitcoinTestnet4', descriptor);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/ultra/BitcoinTestnet4/descriptor',
      method: 'POST',
      data: descriptor,
      token: 'wallet-token',
    });
    await expect(api.ultraAccount('Bitcoin')).resolves.toBe(account);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/ultra/Bitcoin/account',
      method: 'POST',
      data: {},
      token: 'wallet-token',
    });
    await api.ultraAccount('Bitcoin', { id: 'u-1', historyLimit: 10 }, 'other');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/ultra/Bitcoin/account',
      method: 'POST',
      data: { id: 'u-1', historyLimit: 10 },
      token: 'other',
    });
  });

  it('prepares, combines and submits an Ultra payment', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    const amount: WalletUltraPrepareRequest = { id: 'u-1', destination: 'bcrt1q', amount: '1500', feeRate: 'fast' };
    const sendAll: WalletUltraPrepareRequest = { id: 'u-1', destination: 'bcrt1q', sendAll: true, feeRate: 2 };

    await api.ultraPrepare('BitcoinRegtest', amount, 'explicit');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/ultra/BitcoinRegtest/prepare',
      method: 'POST',
      data: amount,
      token: 'explicit',
    });
    api.setSessionToken('wallet-token');
    await api.ultraPrepare('BitcoinRegtest', sendAll);
    expect(lastCall(mock).data).toEqual(sendAll);
    expect(lastCall(mock).token).toBe('wallet-token');

    const combine = { preparedId: 'p-1', psbts: ['cHNidP8A', 'cHNidP8B'] };
    await api.ultraCombine('BitcoinRegtest', combine);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/ultra/BitcoinRegtest/combine',
      method: 'POST',
      data: combine,
      token: 'wallet-token',
    });
    await api.ultraCombine('BitcoinRegtest', combine, 'other');
    expect(lastCall(mock).token).toBe('other');

    const submit = { preparedId: 'p-1', psbt: 'cHNidP8A' };
    await api.ultraSubmit('BitcoinRegtest', submit);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/ultra/BitcoinRegtest/submit',
      method: 'POST',
      data: submit,
      token: 'wallet-token',
    });
    await api.ultraSubmit('BitcoinRegtest', submit, 'other');
    expect(lastCall(mock).token).toBe('other');
    await api.ultraRegisterDescriptor('BitcoinRegtest', { descriptor: 'd' }, 'other');
    expect(lastCall(mock).token).toBe('other');
  });

  it('keeps a hostile blockchain inside wallet/ and builds no request', async () => {
    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    const blockchain = '..' as 'Bitcoin';
    await expect(api.ultraAccount(blockchain)).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.ultraSubmit(blockchain, { preparedId: 'p', psbt: 'x' })).rejects.toThrow(
      'Path segment leaves wallet-api',
    );
    expect(mock.request).not.toHaveBeenCalled();
  });

  it('names the codes of the new routes', () => {
    const codes: WalletApiErrorCode[] = [
      'DfxCredentialInvalid',
      'DfxLinkActive',
      'DfxLinkNotConfigured',
      'DfxHistoryRateLimited',
      'HistoryCursorInvalid',
      'HistoryEntryNotFound',
      'ScopeInvalid',
      'PsbtCountInvalid',
      'SignatureRateLimited',
      'PasskeyNotConfigured',
    ];
    expect(new Set(codes).size).toBe(codes.length);
  });
});
