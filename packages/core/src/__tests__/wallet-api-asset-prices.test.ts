// Price, chart and position of every asset (wallet-api docs/asset-prices.md). Through the package root, as the published
// package is used (CONTRIBUTING, "Adding or changing an API call"): a missing export fails these tests.
import {
  DfxApiClient,
  DfxHttpClient,
  WalletApi,
  WalletApiUrl,
  type WalletApiErrorCode,
  type WalletAssetContractPrice,
  type WalletAssetPosition,
  type WalletAssetPositionNetwork,
  type WalletAssetPositionPrice,
  type WalletAssetPositionPriceChange,
  type WalletAssetPositionState,
  type WalletAssetPrice,
  type WalletAssetPriceChange,
  type WalletAssetPriceHistory,
  type WalletAssetPriceHistoryReason,
  type WalletAssetPricePoint,
  type WalletAssetPriceReason,
  type WalletAssetPriceSource,
  type WalletAssetPriceState,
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

const CONTRACT_PRICE: WalletAssetContractPrice = { price: '1311.09', asset: 'ZCHF' };

const PRICE: WalletAssetPrice = {
  asset: 'FPS',
  state: 'known',
  reason: null,
  source: 'contract',
  chf: 1312.4,
  eur: 1425.2,
  usd: 1507.8,
  contractPrice: CONTRACT_PRICE,
  sourceTime: '2026-12-30T16:10:11.000Z',
  syncedAt: '2026-12-30T16:10:14.000Z',
  simulated: false,
  testValue: false,
};

const POINTS: WalletAssetPricePoint[] = [
  { time: 1798042800, price: 1310.2 },
  { time: 1798647331, price: 1363.7 },
];

const CHANGE: WalletAssetPriceChange = {
  absolute: 53.5,
  percent: 4.08,
  from: 1798042800,
  to: 1798647331,
  wholePeriod: true,
};

const HISTORY: WalletAssetPriceHistory = {
  asset: 'ETH',
  currency: 'chf',
  period: '1w',
  state: 'known',
  reason: null,
  source: 'market',
  points: POINTS,
  change: CHANGE,
  simulated: false,
  testValue: false,
};

const POSITION_CHANGE: WalletAssetPositionPriceChange = { ...CHANGE, period: '1w', absolute: 812.1, percent: 1.13 };

const POSITION_PRICE: WalletAssetPositionPrice = {
  state: 'known',
  reason: null,
  source: 'market',
  price: 72514.31,
  sourceTime: '2026-12-30T16:10:00.000Z',
  change: POSITION_CHANGE,
};

const ON_BITCOIN: WalletAssetPositionNetwork = {
  network: 'Bitcoin',
  amount: '150000',
  decimals: 8,
  value: 108.77,
  share: 87.72,
  state: 'synced',
};

const POSITION: WalletAssetPosition = {
  asset: 'BTC',
  currency: 'chf',
  state: 'synced',
  decimals: 8,
  amount: '171000',
  value: 124,
  networks: [ON_BITCOIN, { ...ON_BITCOIN, network: 'Spark', amount: '21000', value: 15.23, share: 12.28 }],
  price: POSITION_PRICE,
  syncedAt: '2026-12-30T16:10:20.000Z',
  simulated: false,
  testValue: false,
};

const SYNCING_NETWORKS: WalletAssetPositionNetwork[] = [
  { ...ON_BITCOIN, share: null },
  { ...ON_BITCOIN, network: 'Spark', amount: null, value: null, share: null, state: 'syncing' },
];

const UNKNOWN_POSITIONS: [WalletAssetPositionState, WalletAssetPositionNetwork[]][] = [
  ['syncing', SYNCING_NETWORKS],
  ['unavailable', []],
];

describe('WalletApi price, chart and position of an asset', () => {
  it('loads the price of an asset without any token, also with a stored session', async () => {
    const mock = createMockHttpClient(PRICE);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');

    await expect(api.assetPrice('FPS')).resolves.toBe(PRICE);
    expect(lastCall(mock)).toEqual({ url: 'wallet/assets/FPS/price', method: 'GET', token: false });
  });

  it('loads the price history without any token, with currency and period in the query', async () => {
    const mock = createMockHttpClient(HISTORY);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');

    await expect(api.assetPriceHistory('ETH', 'chf', '1w')).resolves.toBe(HISTORY);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/assets/ETH/price/history?currency=chf&period=1w',
      method: 'GET',
      token: false,
    });
    await api.assetPriceHistory('ETH', 'usd', 'all');
    expect(lastCall(mock).url).toBe('wallet/assets/ETH/price/history?currency=usd&period=all');
  });

  it('reads the position with the wallet session, explicit token first', async () => {
    const mock = createMockHttpClient(POSITION);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');

    await expect(api.assetPosition('BTC', 'chf', '1w')).resolves.toBe(POSITION);
    expect(lastCall(mock)).toEqual({
      url: 'wallet/assets/BTC/position?currency=chf&period=1w',
      method: 'GET',
      token: 'wallet-token',
    });
    await api.assetPosition('BTC', 'eur', '1y', 'other');
    expect(lastCall(mock)).toEqual({
      url: 'wallet/assets/BTC/position?currency=eur&period=1y',
      method: 'GET',
      token: 'other',
    });
  });

  it('keeps the asset key as it is, encodes it, and refuses one that leaves wallet/', async () => {
    expect(WalletApiUrl.assetPrice('dEURO')).toBe('wallet/assets/dEURO/price');
    expect(WalletApiUrl.assetPrice('USDC.e')).toBe('wallet/assets/USDC.e/price');
    expect(WalletApiUrl.assetPriceHistory('test:BTC', 'eur', '1d')).toBe(
      'wallet/assets/test%3ABTC/price/history?currency=eur&period=1d',
    );
    expect(WalletApiUrl.assetPosition('a/b?c', 'eur', '1m')).toBe(
      'wallet/assets/a%2Fb%3Fc/position?currency=eur&period=1m',
    );

    const mock = createMockHttpClient({});
    const api = new WalletApi(mock);
    await expect(api.assetPrice('..')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.assetPriceHistory('..', 'chf', '1w')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.assetPosition('..', 'chf', '1w')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.assetPrice('.')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.assetPrice('')).rejects.toThrow('Asset key is empty');
    await expect(api.assetPriceHistory('', 'chf', '1w')).rejects.toThrow('Asset key is empty');
    await expect(api.assetPosition('', 'chf', '1w')).rejects.toThrow('Asset key is empty');
    expect(mock.request).not.toHaveBeenCalled();
  });

  it.each<[WalletAssetPriceReason, WalletAssetPriceSource | null, WalletAssetContractPrice | null]>([
    ['no_source', null, null],
    ['not_synced', 'market', null],
    ['outdated', 'market', null],
    ['quote_unknown', 'contract', { price: '0.5', asset: 'dEURO' }],
    ['simulated', 'market', null],
  ])('keeps an unknown price as null with the reason %s', async (reason, source, contractPrice) => {
    const state: WalletAssetPriceState = 'unknown';
    const unknown: WalletAssetPrice = {
      ...PRICE,
      state,
      reason,
      source,
      contractPrice,
      chf: null,
      eur: null,
      usd: null,
      sourceTime: reason === 'outdated' ? '2026-08-03T10:00:00.000Z' : null,
      syncedAt: reason === 'outdated' ? PRICE.syncedAt : null,
      simulated: reason === 'simulated',
    };
    const fetchFn = jest.fn().mockResolvedValue(jsonResponse(unknown));
    const client = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1', fetchFn });

    const answer = await client.wallet.assetPrice('FPS');
    expect(answer).toEqual(unknown);
    expect([answer.chf, answer.eur, answer.usd]).toEqual([null, null, null]);
  });

  it('keeps the one currency without a price null in a known price', async () => {
    const partial: WalletAssetPrice = { ...PRICE, asset: 'ETH', source: 'market', contractPrice: null, chf: null };
    const fetchFn = jest.fn().mockResolvedValue(jsonResponse(partial));
    const client = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1', fetchFn });

    const answer = await client.wallet.assetPrice('ETH');
    expect([answer.state, answer.chf, answer.eur, answer.usd]).toEqual(['known', null, 1425.2, 1507.8]);
  });

  it.each<[WalletAssetPriceHistoryReason, WalletAssetPriceSource | null]>([
    ['no_source', null],
    ['not_synced', 'market'],
  ])('keeps an empty history without a change and with the reason %s', async (reason, source) => {
    const empty: WalletAssetPriceHistory = {
      ...HISTORY,
      state: 'unknown',
      reason,
      source,
      points: [],
      change: null,
    };
    const fetchFn = jest.fn().mockResolvedValue(jsonResponse(empty));
    const client = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1', fetchFn });

    await expect(client.wallet.assetPriceHistory('ETH', 'chf', '1w')).resolves.toEqual(empty);
  });

  it.each(UNKNOWN_POSITIONS)('keeps an unknown amount and value null while %s', async (state, networks) => {
    const unknown: WalletAssetPosition = {
      ...POSITION,
      state,
      amount: null,
      value: null,
      networks,
      price: { ...POSITION_PRICE, state: 'unknown', reason: 'outdated', price: null, change: null },
      syncedAt: null,
    };
    const fetchFn = jest.fn().mockResolvedValue(jsonResponse(unknown));
    const client = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1', fetchFn });

    await expect(client.wallet.assetPosition('BTC', 'chf', '1w', 'wallet-token')).resolves.toEqual(unknown);
  });

  it('sends the customer session to none of the routes and the wallet session only to the position', async () => {
    const fetchFn = jest.fn().mockImplementation(async () => jsonResponse({}));
    const client = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1', fetchFn });
    client.setToken('customer-token');

    // Without a wallet session no route gets a token.
    await client.wallet.assetPosition('BTC', 'chf', '1w');
    client.wallet.setSessionToken('wallet-token');
    await client.wallet.assetPrice('BTC');
    await client.wallet.assetPriceHistory('BTC', 'chf', '1w');
    await client.wallet.assetPosition('BTC', 'chf', '1w');

    const sent = (fetchFn.mock.calls as [string, RequestInit][]).map(([url, init]) => [
      url,
      (init.headers as Record<string, string>).Authorization,
    ]);
    const base = 'https://stg.api.dfx.swiss/v1/wallet/assets/BTC';
    expect(sent).toEqual([
      [`${base}/position?currency=chf&period=1w`, undefined],
      [`${base}/price`, undefined],
      [`${base}/price/history?currency=chf&period=1w`, undefined],
      [`${base}/position?currency=chf&period=1w`, 'Bearer wallet-token'],
    ]);
  });

  it.each<[number, WalletApiErrorCode]>([
    [400, 'CurrencyInvalid'],
    [400, 'PeriodInvalid'],
    [401, 'SessionInvalid'],
    [404, 'AssetNotFound'],
  ])('surfaces %i %s with its code', async (statusCode, code) => {
    const body = { statusCode, code, message: code };
    const fetchFn = jest.fn().mockImplementation(async () => jsonResponse(body, statusCode));
    const { wallet } = new DfxApiClient({ apiUrl: 'https://stg.api.dfx.swiss/v1', fetchFn });

    await expect(wallet.assetPrice('X')).rejects.toMatchObject({ statusCode, code });
    await expect(wallet.assetPriceHistory('X', 'chf', '1w')).rejects.toMatchObject({ statusCode, code });
    await expect(wallet.assetPosition('X', 'chf', '1w', 'wallet-token')).rejects.toMatchObject({ statusCode, code });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });
});
