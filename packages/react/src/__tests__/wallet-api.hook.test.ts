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

jest.mock('../contexts/fiat.context', () => ({ useFiatContext: () => ({ currencies: [] }) }));

import { useBuy } from '../hooks/buy.hook';
import { useSell } from '../hooks/sell.hook';
// Through the package root, so that a missing export fails these tests (CONTRIBUTING.md).
import { useWalletApi } from '../index';
import type {
  WalletAssetContractPrice,
  WalletAssetPosition,
  WalletAssetPositionNetwork,
  WalletAssetPositionPrice,
  WalletAssetPositionPriceChange,
  WalletAssetPositionState,
  WalletAssetPrice,
  WalletAssetPriceChange,
  WalletAssetPriceHistory,
  WalletAssetPriceHistoryReason,
  WalletAssetPricePoint,
  WalletAssetPriceReason,
  WalletAssetPriceSource,
  WalletAssetPriceState,
  WalletDescriptorWalletRequest,
  WalletEmailLoginRequest,
  WalletEmailPasswordRequest,
  WalletEmailPasswordResponse,
  WalletEmailPreloginRequest,
  WalletEmailPreloginResponse,
  WalletEmailRegisterRequest,
  WalletListQuery,
  WalletSparkLightningAddress,
  WalletStoredPassphraseSlot,
  WalletDestination,
  WalletDestinationRequest,
  WalletLnurlCreateLookupRequest,
  WalletLnurlLookup,
  WalletOpenCryptoPayCreateRequest,
  WalletOpenCryptoPayPayment,
  WalletOpenCryptoPayPrepare,
  WalletOpenCryptoPayPrepareRequest,
  WalletOpenCryptoPayRecoverPrepare,
  WalletOpenCryptoPayRecoverRequest,
  WalletOpenCryptoPaySelectRequest,
  WalletOpenCryptoPaySubmitRequest,
  WalletOpenCryptoPaySubmitResponse,
  WalletSparkNetwork,
  WalletSparkSend,
  WalletXpubCandidatesRequest,
} from '../index';

const mockFetch = jest.fn();
const originalFetch = globalThis.fetch;

function lastCall(): [string, RequestInit] {
  return mockFetch.mock.calls[mockFetch.mock.calls.length - 1] as [string, RequestInit];
}

function authorization(init: RequestInit): string {
  return (init.headers as Record<string, string>).Authorization;
}

beforeEach(() => {
  mockGetAuthToken.mockReset().mockReturnValue('customer-session');
  mockSetAuthToken.mockReset();
  mockFetch.mockReset().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
  globalThis.fetch = mockFetch as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe('useWalletApi', () => {
  it('loads the public config without any token', async () => {
    await useWalletApi('wallet-session').getConfig();
    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/config$/);
    expect(init.method).toBe('GET');
    expect(authorization(init)).toBe('');
  });

  it('passes the networks table of the config through and reads it fail-closed through the package root', async () => {
    const {
      WALLET_NETWORK_IDS,
      enabledWalletNetworks,
      hasWalletNetworks,
      isWalletNetworkEnabled,
      isWalletNetworkId,
      walletNetworkAvailability,
    } = await import('../index');
    const networks: import('../index').WalletConfigNetworks = {
      Bitcoin: true,
      BitcoinMutinynet: false,
      BitcoinTestnet4: false,
      BitcoinRegtest: false,
      Spark: false,
      Lightning: true,
      Ethereum: false,
      BinanceSmartChain: false,
      Polygon: true,
      Arbitrum: false,
      Optimism: false,
      Base: false,
      Waystone: true,
    };
    const answer = { families: { bitcoin: true, spark: true, evm: true }, features: {}, networks };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => answer });
    const config = await useWalletApi('wallet-session').getConfig();
    expect(config).toEqual(answer);
    expect(hasWalletNetworks(config)).toBe(true);
    const availability: import('../index').WalletNetworkAvailability = walletNetworkAvailability(config);
    expect(availability).toEqual(networks);
    const enabled: import('../index').WalletNetworkId[] = enabledWalletNetworks(config);
    expect(enabled).toEqual(['Bitcoin', 'Lightning', 'Polygon', 'Waystone']);
    expect(isWalletNetworkEnabled(config, 'Spark')).toBe(false);
    expect(isWalletNetworkId('Waystone')).toBe(true);
    expect(WALLET_NETWORK_IDS).toHaveLength(13);

    // An older wallet-api: no table, no network.
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ families: answer.families }) });
    const older = await useWalletApi('wallet-session').getConfig();
    expect(hasWalletNetworks(older)).toBe(false);
    expect(enabledWalletNetworks(older)).toEqual([]);
  });

  it('answers the Spark network of the config, absent on a wallet-api that does not send it yet', async () => {
    const families = { bitcoin: true, spark: false, evm: false };
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ families, sparkNetwork: 'regtest' }) });
    const network: WalletSparkNetwork | undefined = (await useWalletApi().getConfig()).sparkNetwork;
    expect(network).toBe('regtest');

    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ families }) });
    expect((await useWalletApi().getConfig()).sparkNetwork).toBeUndefined();
  });

  it('posts a destination text with the wallet session and answers what wallet-api classified', async () => {
    const answer: WalletDestination = { kind: 'bolt11', family: 'spark', normalized: 'lnbc1example', amountSats: 1000 };
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => answer });
    const request: WalletDestinationRequest = { input: ' LIGHTNING:LNBC1EXAMPLE ', blockchain: 'BitcoinRegtest' };

    await expect(useWalletApi('wallet-session').checkDestination(request)).resolves.toEqual(answer);
    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/destination$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual(request);
    expect(authorization(init)).toBe('Bearer wallet-session');
  });

  it('writes, reads and renews an LNURL lookup with the wallet session', async () => {
    const lookup = { id: 'l 1', status: 'pending' } as WalletLnurlLookup;
    mockFetch.mockResolvedValue({ ok: true, status: 201, json: async () => lookup });
    const api = useWalletApi('wallet-session');
    const request: WalletLnurlCreateLookupRequest = { input: 'LNURL1XYZ', amountSats: 5742 };

    await expect(api.createLnurlLookup(request)).resolves.toEqual(lookup);
    let [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/lnurl\/lookups$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual(request);
    expect(authorization(init)).toBe('Bearer wallet-session');

    await expect(api.getLnurlLookup('l 1')).resolves.toEqual(lookup);
    [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/lnurl\/lookups\/l%201$/);
    expect(init.method).toBe('GET');
    await api.getLnurlLookup('l 1', 20);
    expect(lastCall()[0]).toMatch(/\/v1\/wallet\/lnurl\/lookups\/l%201\?waitSeconds=20$/);

    await expect(api.renewLnurlLookup('l 1')).resolves.toEqual(lookup);
    [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/lnurl\/lookups\/l%201\/renew$/);
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect(authorization(init)).toBe('Bearer wallet-session');
  });

  it('renews a Spark send at the route of its id, without a body', async () => {
    const send = { id: 's 1', status: 'requested' } as WalletSparkSend;
    mockFetch.mockResolvedValue({ ok: true, status: 201, json: async () => send });

    await expect(useWalletApi('wallet-session').renewSparkSend('s 1')).resolves.toEqual(send);
    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/spark\/send\/s%201\/renew$/);
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect(authorization(init)).toBe('Bearer wallet-session');
  });

  it('keeps the send that holds an invoice in a SparkInvoiceSendOpen refusal', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({
        statusCode: 409,
        message: 'SparkInvoiceSendOpen',
        code: 'SparkInvoiceSendOpen',
        sendId: 's-1',
      }),
    });
    await expect(useWalletApi('wallet-session').renewSparkSend('s-2')).rejects.toMatchObject({
      code: 'SparkInvoiceSendOpen',
      sendId: 's-1',
    });

    mockFetch.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ statusCode: 409, message: 'x', code: 'X', sendId: 7 }),
    });
    const odd = await useWalletApi('wallet-session')
      .renewSparkSend('s-2')
      .catch((error: unknown) => error);
    expect((odd as { sendId?: unknown }).sendId).toBeUndefined();
  });

  it('sends the wallet session, never the customer session', async () => {
    await useWalletApi('wallet-session').getBitcoinAccount('BitcoinRegtest', { addresses: ['bcrt1q…'] });
    let [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/bitcoin\/BitcoinRegtest\/account$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ addresses: ['bcrt1q…'] });
    expect(authorization(init)).toBe('Bearer wallet-session');

    await useWalletApi().getAddresses();
    [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/addresses$/);
    expect(authorization(init)).toBe('');
  });

  it('uses the Bitcoin fees, prepare and submit routes', async () => {
    const api = useWalletApi('s');
    await api.getBitcoinFees('BitcoinRegtest');
    expect(lastCall()[0]).toMatch(/\/v1\/wallet\/bitcoin\/BitcoinRegtest\/fees$/);

    const prepare = {
      addresses: ['a'],
      changeAddress: 'c',
      destination: 'd',
      amount: '1000',
      feeRate: 'slow' as const,
    };
    await api.prepareBitcoinSend('BitcoinRegtest', prepare);
    expect(lastCall()[0]).toMatch(/\/v1\/wallet\/bitcoin\/BitcoinRegtest\/prepare$/);
    expect(JSON.parse(lastCall()[1].body as string)).toEqual(prepare);

    await api.submitBitcoinSend('BitcoinRegtest', { prepareId: 'p', psbt: 'cHNidP8=' });
    expect(lastCall()[0]).toMatch(/\/v1\/wallet\/bitcoin\/BitcoinRegtest\/submit$/);
    expect(JSON.parse(lastCall()[1].body as string)).toEqual({ prepareId: 'p', psbt: 'cHNidP8=' });

    await api.upsertAddress({ chain: 'bitcoin', address: 'bcrt1q…' });
    expect(lastCall()[1].method).toBe('PUT');
    await api.getCredentials();
    expect(lastCall()[0]).toMatch(/\/v1\/wallet\/credentials$/);
  });

  it('loads the prices and the BTC price history without any token', async () => {
    const api = useWalletApi('wallet-session');

    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ bitcoin: { chf: 72000 } }) });
    await expect(api.getPrices()).resolves.toEqual({ bitcoin: { chf: 72000 } });
    let [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/prices$/);
    expect(init.method).toBe('GET');
    expect(authorization(init)).toBe('');

    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => [{ time: 1, price: 2 }] });
    await expect(api.getBtcPriceHistory('chf', '1w')).resolves.toEqual([{ time: 1, price: 2 }]);
    [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/prices\/btc\/history\?currency=chf&period=1w$/);
    expect(init.method).toBe('GET');
    expect(authorization(init)).toBe('');
  });

  it('loads the BTC value of sats without any token (through the package root)', async () => {
    const { useWalletApi: rootUseWalletApi } = jest.requireActual<typeof import('../index')>('../index');
    const value: import('../index').WalletBtcValue = {
      sats: '150000',
      currency: 'chf',
      value: '108.77',
      sourceTime: '2026-12-01T10:00:00.000Z',
      stale: false,
      testValue: false,
    };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => value });
    await expect(rootUseWalletApi('wallet-session').getBtcValue(150_000, 'chf')).resolves.toEqual(value);
    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/prices\/btc\/value\?sats=150000&currency=chf$/);
    expect(init.method).toBe('GET');
    expect(authorization(init)).toBe('');

    await rootUseWalletApi().getBtcValue(10n, 'usd');
    expect(lastCall()[0]).toMatch(/\/v1\/wallet\/prices\/btc\/value\?sats=10&currency=usd$/);
    await rootUseWalletApi().getBtcValue(10, 'eur', 'BitcoinRegtest');
    expect(lastCall()[0]).toMatch(/\/v1\/wallet\/prices\/btc\/value\?sats=10&currency=eur&blockchain=BitcoinRegtest$/);
  });

  it('loads the price and the price history of an asset without any token and keeps an unknown price null', async () => {
    const api = useWalletApi('wallet-session');
    const price: WalletAssetPrice = {
      asset: 'test:BTC',
      state: 'unknown',
      reason: 'not_synced',
      source: 'market',
      chf: null,
      eur: null,
      usd: null,
      contractPrice: null,
      sourceTime: null,
      syncedAt: null,
      simulated: false,
      testValue: true,
    };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => price });
    await expect(api.getAssetPrice('test:BTC')).resolves.toEqual(price);
    let [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/assets\/test%3ABTC\/price$/);
    expect(init.method).toBe('GET');
    expect(authorization(init)).toBe('');

    // The price of a contract without a price in fiat.
    const contractPrice: WalletAssetContractPrice = { price: '1311.09', asset: 'ZCHF' };
    const share: WalletAssetPrice = {
      ...price,
      asset: 'FPS',
      reason: 'quote_unknown',
      source: 'contract',
      contractPrice,
      testValue: false,
    };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => share });
    await expect(api.getAssetPrice('FPS')).resolves.toEqual(share);

    const point: WalletAssetPricePoint = { time: 1, price: 2 };
    const change: WalletAssetPriceChange = { absolute: 1, percent: 50, from: 1, to: 2, wholePeriod: false };
    const history: WalletAssetPriceHistory = {
      asset: 'ETH',
      currency: 'chf',
      period: '1w',
      state: 'stale',
      reason: null,
      source: 'market',
      points: [point, { time: 2, price: 3 }],
      change,
      simulated: false,
      testValue: false,
    };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => history });
    await expect(api.getAssetPriceHistory('ETH', 'chf', '1w')).resolves.toEqual(history);
    [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/assets\/ETH\/price\/history\?currency=chf&period=1w$/);
    expect(init.method).toBe('GET');
    expect(authorization(init)).toBe('');

    const reason: WalletAssetPriceHistoryReason = 'not_synced';
    const empty: WalletAssetPriceHistory = { ...history, state: 'unknown', reason, points: [], change: null };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => empty });
    await expect(api.getAssetPriceHistory('ETH', 'chf', '1w')).resolves.toEqual(empty);
  });

  it('reads the position of an asset with the wallet session, never the customer session', async () => {
    const state: WalletAssetPriceState = 'unknown';
    const reason: WalletAssetPriceReason = 'quote_unknown';
    const source: WalletAssetPriceSource = 'contract';
    const change: WalletAssetPositionPriceChange | null = null;
    const price: WalletAssetPositionPrice = { state, reason, source, price: null, sourceTime: null, change };
    const network: WalletAssetPositionNetwork = {
      network: 'Ethereum',
      amount: '1000000000000000000',
      decimals: 18,
      value: null,
      share: 100,
      state: 'synced',
    };
    const synced: WalletAssetPositionState = 'synced';
    const position: WalletAssetPosition = {
      asset: 'nDEPS',
      currency: 'eur',
      state: synced,
      decimals: 18,
      amount: '1000000000000000000',
      value: null,
      networks: [network],
      price,
      syncedAt: '2026-12-30T16:10:20.000Z',
      simulated: false,
      testValue: false,
    };
    mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => position });
    await expect(useWalletApi('wallet-session').getAssetPosition('nDEPS', 'eur', 'all')).resolves.toEqual(position);
    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/assets\/nDEPS\/position\?currency=eur&period=all$/);
    expect(init.method).toBe('GET');
    expect(authorization(init)).toBe('Bearer wallet-session');

    await useWalletApi().getAssetPosition('nDEPS', 'eur', 'all');
    expect(authorization(lastCall()[1])).toBe('');
  });

  it('rejects an asset wallet-api does not know with its code, and an asset key that leaves wallet/', async () => {
    const api = useWalletApi('wallet-session');
    mockFetch.mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ statusCode: 404, code: 'AssetNotFound', message: 'AssetNotFound' }),
    });
    const notFound = { statusCode: 404, code: 'AssetNotFound' };
    await expect(api.getAssetPrice('X')).rejects.toMatchObject(notFound);
    await expect(api.getAssetPriceHistory('X', 'chf', '1w')).rejects.toMatchObject(notFound);
    await expect(api.getAssetPosition('X', 'chf', '1w')).rejects.toMatchObject(notFound);

    mockFetch.mockClear();
    await expect(api.getAssetPrice('..')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.getAssetPriceHistory('..', 'chf', '1w')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.getAssetPosition('..', 'chf', '1w')).rejects.toThrow('Path segment leaves wallet-api');
    await expect(api.getAssetPrice('')).rejects.toThrow('Asset key is empty');
    await expect(api.getAssetPriceHistory('', 'chf', '1w')).rejects.toThrow('Asset key is empty');
    await expect(api.getAssetPosition('', 'chf', '1w')).rejects.toThrow('Asset key is empty');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('posts the Bitcoin balance history with the wallet session', async () => {
    const request = { addresses: ['bcrt1q…'], currency: 'eur' as const, period: 'all' as const };
    await useWalletApi('wallet-session').getBitcoinBalanceHistory('BitcoinRegtest', request);
    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/bitcoin\/BitcoinRegtest\/balance-history$/);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual(request);
    expect(authorization(init)).toBe('Bearer wallet-session');
  });

  it('releases a prepared Bitcoin payment with the wallet session (through the package root)', async () => {
    const { useWalletApi: rootUseWalletApi } = jest.requireActual<typeof import('../index')>('../index');
    await rootUseWalletApi('wallet-session').cancelBitcoinSend('BitcoinRegtest', 'p-1');
    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/bitcoin\/BitcoinRegtest\/prepare\/p-1\/cancel$/);
    expect(init.method).toBe('POST');
    expect(authorization(init)).toBe('Bearer wallet-session');
  });

  it('checks a prepared Bitcoin payment with the wallet session, and keeps why it can no longer be sent', async () => {
    const { useWalletApi: rootUseWalletApi } = jest.requireActual<typeof import('../index')>('../index');
    await rootUseWalletApi('wallet-session').checkBitcoinSend('BitcoinRegtest', 'p-1');
    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/bitcoin\/BitcoinRegtest\/prepare\/p-1\/check$/);
    expect(init.method).toBe('POST');
    expect(init.body).toBeUndefined();
    expect(authorization(init)).toBe('Bearer wallet-session');

    for (const [reason, kept] of [
      ['superseded', 'superseded'],
      [7, undefined],
    ]) {
      // Each text goes to its own field, and one of another type to none.
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({ statusCode: 409, message: 'x', code: 'PaymentUnresolved', openCryptoPayId: reason }),
      });
      const unresolved = await useWalletApi('wallet-session')
        .checkBitcoinSend('BitcoinRegtest', 'p-1')
        .catch((caught: unknown) => caught);
      expect((unresolved as { openCryptoPayId?: unknown }).openCryptoPayId).toBe(kept);
      expect((unresolved as { reason?: unknown }).reason).toBeUndefined();

      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 410,
        json: async () => ({ statusCode: 410, message: 'x', code: 'PrepareExpired', reason }),
      });
      const error = await useWalletApi('wallet-session')
        .checkBitcoinSend('BitcoinRegtest', 'p-1')
        .catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: 'PrepareExpired' });
      expect((error as { reason?: unknown }).reason).toBe(kept);
    }
  });

  it('begins the passkey confirmation of a prepared payment with the wallet session (through the package root)', async () => {
    const root = jest.requireActual<typeof import('../index')>('../index');
    const begin: import('../index').WalletTransactionConfirmationBeginResponse = {
      challenge: 'c',
      challengeId: 'challenge-id',
      prepareId: 'p-1',
      txid: 'ab'.repeat(32),
    } as import('../index').WalletTransactionConfirmationBeginResponse;
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => begin });
    await expect(
      root.useWalletApi('wallet-session').beginBitcoinConfirmation('BitcoinRegtest', 'p-1'),
    ).resolves.toEqual(begin);
    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/bitcoin\/BitcoinRegtest\/prepare\/p-1\/confirm\/begin$/);
    expect(init.method).toBe('POST');
    expect(authorization(init)).toBe('Bearer wallet-session');
  });

  it('prepares the cancellation of a sent payment with the wallet session (through the package root)', async () => {
    const root = jest.requireActual<typeof import('../index')>('../index');
    const prepared: import('../index').WalletBitcoinCancelPrepare | undefined = undefined;
    expect(prepared).toBeUndefined();
    await root.useWalletApi('wallet-session').prepareBitcoinCancel('BitcoinRegtest', 'a'.repeat(64));
    const [url, init] = lastCall();
    expect(url).toMatch(new RegExp(`/v1/wallet/bitcoin/BitcoinRegtest/outgoing/${'a'.repeat(64)}/cancel$`));
    expect(init.method).toBe('POST');
    expect(authorization(init)).toBe('Bearer wallet-session');
    const states: import('../index').WalletBitcoinCancellationState[] = ['pending'];
    const cancellation: import('../index').WalletBitcoinCancellation | null = null;
    expect([states, cancellation]).toEqual([['pending'], null]);
  });

  it('prepares the speed-up of a sent and of an incoming transaction (through the package root)', async () => {
    const root = jest.requireActual<typeof import('../index')>('../index');
    const api = root.useWalletApi('wallet-session');
    const outgoing: import('../index').WalletBitcoinSpeedUpRequest = { feeRateSatPerVb: 12.5, addresses: ['bcrt1q…'] };
    await api.prepareBitcoinSpeedUp('BitcoinRegtest', 'a'.repeat(64), outgoing);
    let [url, init] = lastCall();
    expect(url).toMatch(new RegExp(`/v1/wallet/bitcoin/BitcoinRegtest/outgoing/${'a'.repeat(64)}/speed-up$`));
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual(outgoing);
    expect(authorization(init)).toBe('Bearer wallet-session');

    const incoming: import('../index').WalletBitcoinChildPaysForParentRequest = {
      addresses: ['bcrt1q…'],
      feeRateSatPerVb: 5,
    };
    await api.prepareBitcoinChildPaysForParent('BitcoinRegtest', 'b'.repeat(64), incoming);
    [url, init] = lastCall();
    expect(url).toMatch(new RegExp(`/v1/wallet/bitcoin/BitcoinRegtest/incoming/${'b'.repeat(64)}/speed-up$`));
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual(incoming);
    expect(authorization(init)).toBe('Bearer wallet-session');

    const types: [
      import('../index').WalletBitcoinSpeedUpPrepare | undefined,
      import('../index').WalletBitcoinChildPaysForParentPrepare | undefined,
      import('../index').WalletBitcoinSpeedUpPrepareBase | undefined,
      import('../index').WalletBitcoinSpeedUpState,
      import('../index').WalletBitcoinReplacementKind,
    ] = [undefined, undefined, undefined, { possible: false, reason: 'ParentConfirmed' }, 'speedUp'];
    expect(types[3].possible).toBe(false);
    // The sale a Bitcoin payment pays, through the package root as well.
    const sale: import('../index').WalletBitcoinSale = { currency: 'EUR', amount: '10.53', payoutAccount: 'CH…2957' };
    expect(sale.currency).toBe('EUR');
  });

  it('uses the descriptor and imported-seed routes with the wallet session (M-03 part B)', async () => {
    // Through the package root (CONTRIBUTING, "Adding or changing an API call").
    const { useWalletApi: rootUseWalletApi } = jest.requireActual<typeof import('../index')>('../index');
    const api = rootUseWalletApi('wallet-session');
    const expectCall = (path: RegExp, method: string, body?: unknown) => {
      const [url, init] = lastCall();
      expect(url).toMatch(path);
      expect(init.method).toBe(method);
      expect(authorization(init)).toBe('Bearer wallet-session');
      if (body !== undefined) expect(JSON.parse(init.body as string)).toEqual(body);
    };

    const descriptor = { descriptor: 'tr([deadbeef/86h/1h/0h]tpub/<0;1>/*)', importId: 'i-1' };
    await api.registerBitcoinDescriptor('BitcoinRegtest', descriptor);
    expectCall(/\/v1\/wallet\/bitcoin\/BitcoinRegtest\/descriptor$/, 'POST', descriptor);

    await api.getImportedSeeds();
    expectCall(/\/v1\/wallet\/imported-seeds$/, 'GET');

    const slot = {
      v: 1 as const,
      id: 's-1',
      kind: 'passkey-prf' as const,
      credentialId: 'c',
      nonce: 'n',
      wrappedKey: 'w',
    };
    const seed = {
      id: 'i-1',
      payload: { v: 1 as const, alg: 'A256GCM' as const, nonce: 'n', ciphertext: 'c' },
      slots: [slot],
    };
    await api.createImportedSeed(seed);
    expectCall(/\/v1\/wallet\/imported-seeds$/, 'POST', seed);

    await api.addImportedSeedSlot('i-1', slot);
    expectCall(/\/v1\/wallet\/imported-seeds\/i-1\/slots$/, 'POST', slot);

    await api.deleteImportedSeed('i-1');
    expectCall(/\/v1\/wallet\/imported-seeds\/i-1\/delete$/, 'POST');

    await api.deleteImportedSeedSlot('i-1', 's-1');
    expectCall(/\/v1\/wallet\/imported-seeds\/i-1\/slots\/s-1\/delete$/, 'POST');
  });

  it('signs out with the wallet session through the package root', async () => {
    // Imported the way a consumer does, so a missing export fails this test.
    const { useWalletApi: rootUseWalletApi } = await import('../index');
    mockFetch.mockResolvedValueOnce({ ok: true, status: 204, json: async () => Promise.reject(new Error('empty')) });
    await expect(rootUseWalletApi('wallet-session').logout()).resolves.toBeUndefined();
    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/logout$/);
    expect(init.method).toBe('POST');
    expect(authorization(init)).toBe('Bearer wallet-session');
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });

  it('asks for the reload secret with the wallet session through the package root', async () => {
    // Imported the way a consumer does, so a missing export fails this test.
    const { useWalletApi: rootUseWalletApi } = await import('../index');
    const answer: import('../index').WalletSessionReloadSecret = {
      secret: 'q3v1Zt8l0m9n2b4c6d8e0f1g3h5j7k9l1m3n5p7r9s0',
    };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => answer });
    await expect(rootUseWalletApi('wallet-session').getSessionReloadSecret()).resolves.toEqual(answer);
    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/wallet\/session\/reload-secret$/);
    expect(init.method).toBe('POST');
    expect(authorization(init)).toBe('Bearer wallet-session');
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });

  it('does not clear the customer session on a wallet 401', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: async () => ({ statusCode: 401, code: 'SessionInvalid', message: 'Session invalid' }),
    });

    await expect(useWalletApi('expired').getAddresses()).rejects.toMatchObject({
      statusCode: 401,
      code: 'SessionInvalid',
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });
});

describe('useWalletApi: assets, portfolio, receipts, password wallet and wallet management', () => {
  const passphraseSlot = {
    v: 1 as const,
    id: 's-1',
    kind: 'passphrase' as const,
    kdf: {
      name: 'argon2id' as const,
      version: 19 as const,
      memoryKiB: 65536,
      iterations: 3,
      parallelism: 1 as const,
      salt: 'AAAAAAAAAAAAAAAAAAAAAA',
    },
    nonce: 'n',
    wrappedKey: 'w',
  };
  const payload = { v: 1 as const, alg: 'A256GCM' as const, nonce: 'n', ciphertext: 'c' };

  async function rootApi(token?: string) {
    // Through the package root (CONTRIBUTING, "Adding or changing an API call").
    const { useWalletApi: rootUseWalletApi } = await import('../index');
    return rootUseWalletApi(token);
  }

  function expectCall(path: RegExp, method: string, token: string, body?: unknown) {
    const [url, init] = lastCall();
    expect(url).toMatch(path);
    expect(init.method).toBe(method);
    expect(authorization(init)).toBe(token);
    if (body === undefined) expect(init.body).toBeUndefined();
    else expect(JSON.parse(init.body as string)).toEqual(body);
  }

  it('pays an OpenCryptoPay link and takes its coins back at the routes of the payment', async () => {
    const payment = { id: 'p 1', status: 'resolving' } as WalletOpenCryptoPayPayment;
    mockFetch.mockResolvedValue({ ok: true, status: 201, json: async () => payment });
    const api = await rootApi('wallet-session');
    const bearer = 'Bearer wallet-session';
    const route = '/v1/wallet/open-crypto-pay/payments';
    const at = (path: string) => new RegExp(`${route}${path}$`);

    const create: WalletOpenCryptoPayCreateRequest = { input: 'LNURL1XYZ' };
    await expect(api.createOpenCryptoPayPayment(create)).resolves.toEqual(payment);
    expectCall(at(''), 'POST', bearer, create);
    await expect(api.getOpenCryptoPayPayment('p 1')).resolves.toEqual(payment);
    expectCall(at('/p%201'), 'GET', bearer);
    await api.getOpenCryptoPayPayment('p 1', 20);
    expectCall(at('/p%201\\?waitSeconds=20'), 'GET', bearer);
    await expect(api.renewOpenCryptoPayPayment('p 1')).resolves.toEqual(payment);
    expectCall(at('/p%201/renew'), 'POST', bearer);
    const select: WalletOpenCryptoPaySelectRequest = { methodId: 'Bitcoin:BTC' };
    await expect(api.selectOpenCryptoPayMethod('p 1', select)).resolves.toEqual(payment);
    expectCall(at('/p%201/select'), 'POST', bearer, select);

    const prepared = { paymentId: 'p 1', prepareId: 'r-1' } as WalletOpenCryptoPayPrepare;
    mockFetch.mockResolvedValue({ ok: true, status: 201, json: async () => prepared });
    const prepare: WalletOpenCryptoPayPrepareRequest = {
      addresses: ['bc1qown'],
      changeAddress: 'bc1qchange',
      feeRate: 'normal',
    };
    await expect(api.prepareOpenCryptoPayPayment('p 1', prepare)).resolves.toEqual(prepared);
    expectCall(at('/p%201/prepare'), 'POST', bearer, prepare);
    const recover: WalletOpenCryptoPayRecoverRequest = { changeAddress: 'bc1qchange', feeRateSatPerVb: 3 };
    const recovery = { ...prepared, originalFee: 306, originalTransaction: '02' } as WalletOpenCryptoPayRecoverPrepare;
    mockFetch.mockResolvedValue({ ok: true, status: 201, json: async () => recovery });
    await expect(api.prepareOpenCryptoPayRecovery('p 1', recover)).resolves.toEqual(recovery);
    expectCall(at('/p%201/recover/prepare'), 'POST', bearer, recover);

    const submitted: WalletOpenCryptoPaySubmitResponse = {
      paymentId: 'p 1',
      prepareId: 'r-1',
      txid: 'ab'.repeat(32),
      status: 'queued',
      alreadySubmitted: false,
    };
    mockFetch.mockResolvedValue({ ok: true, status: 202, json: async () => submitted });
    const submit: WalletOpenCryptoPaySubmitRequest = { prepareId: 'r-1', transactionHex: '02' };
    await expect(api.submitOpenCryptoPayPayment('p 1', submit)).resolves.toEqual(submitted);
    expectCall(at('/p%201/submit'), 'POST', bearer, submit);
    await expect(api.submitOpenCryptoPayRecovery('p 1', submit)).resolves.toEqual(submitted);
    expectCall(at('/p%201/recover/submit'), 'POST', bearer, submit);
  });

  it('loads the asset registry without any token', async () => {
    const api = await rootApi('wallet-session');
    await api.getAssets();
    expectCall(/\/v1\/wallet\/assets$/, 'GET', '');
  });

  // No call needs a key of the browser: PRF, password and e-mail sessions send the same.
  it.each(['prf-session', 'password-session', 'email-session'])('uses the EVM routes: %s', async (t) => {
    const { WALLET_EVM_NETWORK_IDS } = await import('../index');
    const api = await rootApi(t);
    const network: import('../index').WalletEvmNetworkId = 'Polygon';
    expect(WALLET_EVM_NETWORK_IDS).toContain(network);
    const bearer = `Bearer ${t}`;
    await api.getEvmAccount(network);
    expectCall(/\/v1\/wallet\/evm\/Polygon\/account$/, 'GET', bearer);
    await api.getEvmTransactions(network);
    expectCall(/\/v1\/wallet\/evm\/Polygon\/transactions$/, 'GET', bearer);
    const query: import('../index').WalletEvmTransactionsQuery = { limit: 20, assetId: 'Polygon:POL' };
    await api.getEvmTransactions(network, query);
    expectCall(/\/v1\/wallet\/evm\/Polygon\/transactions\?limit=20&assetId=Polygon%3APOL$/, 'GET', bearer);
    await api.getEvmFees(network);
    expectCall(/\/v1\/wallet\/evm\/Polygon\/fees$/, 'GET', bearer);

    const recipient: import('../index').WalletHex = '0x6Fac4D18c912343BF86fa7049364Dd4E424Ab9C0';
    const prepare: import('../index').WalletEvmPrepareRequest = {
      assetId: 'Polygon:POL',
      recipient,
      fee: 'normal',
      amount: '1000',
    };
    await api.prepareEvmSend(network, prepare);
    expectCall(/\/v1\/wallet\/evm\/Polygon\/prepare$/, 'POST', bearer, prepare);
    await api.getEvmPayment(network, 'p-1');
    expectCall(/\/v1\/wallet\/evm\/Polygon\/payments\/p-1$/, 'GET', bearer);
    await api.cancelEvmSend(network, 'p-1');
    expectCall(/\/v1\/wallet\/evm\/Polygon\/prepare\/p-1\/cancel$/, 'POST', bearer);
    await api.beginEvmConfirmation(network, 'p-1');
    expectCall(/\/v1\/wallet\/evm\/Polygon\/prepare\/p-1\/confirm\/begin$/, 'POST', bearer);
    const submit: import('../index').WalletEvmSubmitRequest = { prepareId: 'p-1', transaction: '0x02' };
    await api.submitEvmSend(network, submit);
    expectCall(/\/v1\/wallet\/evm\/Polygon\/submit$/, 'POST', bearer, submit);
    const speedUp: import('../index').WalletEvmSpeedUpRequest = { fee: 'fast' };
    await api.prepareEvmSpeedUp(network, 'p-1', speedUp);
    expectCall(/\/v1\/wallet\/evm\/Polygon\/payments\/p-1\/speed-up$/, 'POST', bearer, speedUp);
    await api.prepareEvmCancel(network, 'p-1');
    expectCall(/\/v1\/wallet\/evm\/Polygon\/payments\/p-1\/cancel$/, 'POST', bearer);

    await api.getAssetValue('Polygon:POL', 10n ** 18n, 'chf');
    expectCall(
      /\/v1\/wallet\/prices\/value\?assetId=Polygon%3APOL&amount=1000000000000000000&currency=chf$/,
      'GET',
      '',
    );

    mockFetch.mockClear();
    const refused = 'Path segment leaves wallet-api';
    await expect(api.getEvmPayment(network, '..')).rejects.toThrow(refused);
    await expect(api.cancelEvmSend(network, '..')).rejects.toThrow(refused);
    await expect(api.beginEvmConfirmation(network, '..')).rejects.toThrow(refused);
    await expect(api.prepareEvmSpeedUp(network, '..', speedUp)).rejects.toThrow(refused);
    await expect(api.prepareEvmCancel(network, '..')).rejects.toThrow(refused);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects a refused network of every EVM function instead of throwing while a screen renders', async () => {
    const api = await rootApi('wallet-session');
    const outside = '..' as import('../index').WalletEvmNetworkId;
    const prepare: import('../index').WalletEvmPrepareRequest = {
      assetId: 'Polygon:POL',
      recipient: '0x6Fac4D18c912343BF86fa7049364Dd4E424Ab9C0',
      fee: 'normal',
      amount: '1000',
    };
    // Each call answers a promise: a synchronous throw would fail here, before `rejects` reads anything.
    const calls: (() => Promise<unknown>)[] = [
      () => api.getEvmAccount(outside),
      () => api.getEvmTransactions(outside),
      () => api.getEvmTransactions(outside, { limit: 20 }),
      () => api.getEvmFees(outside),
      () => api.prepareEvmSend(outside, prepare),
      () => api.submitEvmSend(outside, { prepareId: 'p-1' }),
      // No path segment here: an amount whose conversion to text throws.
      () => api.getAssetValue('Polygon:POL', { toString: noText } as unknown as string, 'chf'),
    ];
    function noText(): never {
      throw new Error('no text');
    }
    for (const call of calls) {
      let pending: Promise<unknown> | undefined;
      expect(() => (pending = call())).not.toThrow();
      await expect(pending).rejects.toThrow(/Path segment leaves wallet-api|no text/);
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('answers the sender of an EVM payment and the kind of a begun confirmation', async () => {
    const api = await rootApi('wallet-session');
    const own: import('../index').WalletHex = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94';
    const possible: import('../index').WalletEvmPossible = { possible: false, reason: 'PaymentNotBroadcast' };
    const payment: import('../index').WalletEvmPayment = {
      prepareId: 'p-1',
      network: 'Polygon',
      from: own,
      state: 'estimating',
      kind: 'payment',
      replaces: null,
      versionTransactions: [],
      action: { type: 'transfer', assetId: 'Polygon:POL', recipient: own, amount: null },
      signing: null,
      fee: null,
      speedUp: possible,
      cancel: possible,
      refusal: null,
      expiresAt: '2026-12-31T12:10:00.000Z',
      hash: null,
      confirmations: 0,
    };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => payment });
    const read = await api.getEvmPayment('Polygon', 'p-1');
    expectCall(/\/v1\/wallet\/evm\/Polygon\/payments\/p-1$/, 'GET', 'Bearer wallet-session');
    expect(read.from).toBe(own);

    const begun: import('../index').WalletEvmConfirmationBeginResponse[] = [
      { kind: 'passkey', challenge: 'c', challengeId: 'c-1', prepareId: 'p-1', rpId: 'app.dfx.swiss' },
      { kind: 'password', challenge: 'c', challengeId: 'c-2', prepareId: 'p-1' },
    ];
    for (const begin of begun) {
      mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => begin });
      const answer = await api.beginEvmConfirmation('Polygon', 'p-1');
      expectCall(/\/v1\/wallet\/evm\/Polygon\/prepare\/p-1\/confirm\/begin$/, 'POST', 'Bearer wallet-session');
      expect(answer).toEqual(begin);
      // Only a passkey's answer has WebAuthn options.
      expect(answer.kind === 'passkey' ? answer.rpId : answer.keyParameters).toBe(
        begin.kind === 'passkey' ? 'app.dfx.swiss' : undefined,
      );
    }
  });

  it('re-exports the EVM types through the package root', () => {
    // Type-only names: a missing re-export fails the type check of this file.
    type Names = [
      import('../index').WalletAssetValue,
      import('../index').WalletDestinationUnsupportedReason,
      import('../index').WalletEvmAccount,
      import('../index').WalletEvmAction,
      import('../index').WalletEvmBalance,
      import('../index').WalletEvmConfirmationBeginResponse,
      import('../index').WalletEvmFeeChoice,
      import('../index').WalletEvmFees,
      import('../index').WalletEvmFiat,
      import('../index').WalletEvmFiatValue,
      import('../index').WalletEvmGasPrice,
      import('../index').WalletEvmPayment,
      import('../index').WalletEvmPaymentFee,
      import('../index').WalletEvmPaymentKind,
      import('../index').WalletEvmPaymentRefusal,
      import('../index').WalletEvmPaymentState,
      import('../index').WalletEvmPossible,
      import('../index').WalletEvmSigning,
      import('../index').WalletEvmTransactionEntry,
      import('../index').WalletEvmTransactionKind,
      import('../index').WalletEvmTransactionPage,
      import('../index').WalletEvmUnsignedTransaction,
      import('../index').WalletHistoryEvmPayment,
    ];
    const names: Partial<Names> = [];
    expect(names).toEqual([]);
  });

  it('loads what can be swapped through DFX without any token', async () => {
    const answer: import('../index').WalletSwapAssets = {
      updated: null,
      sources: [{ assetId: 'Spark:BTC', networkId: 'Lightning', dfxAssetId: 2, payment: 'lightning' }],
      targets: [{ assetId: 'Bitcoin:BTC', networkId: 'Bitcoin', dfxAssetId: 1, login: 'bitcoin' }],
    };
    // A newer wallet-api names a way to pay this client does not know: that source is left out.
    const newer = { ...answer, sources: [...answer.sources, { ...answer.sources[0], payment: 'later' }] };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => newer });
    const api = await rootApi('wallet-session');
    await expect(api.getSwapAssets()).resolves.toEqual(answer);
    expectCall(/\/v1\/wallet\/swap\/assets$/, 'GET', '');
  });

  it('answers the code of a switched-off swap, as of every feature', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      json: async () => ({ statusCode: 403, code: 'WalletFeatureDisabled', message: 'Off' }),
    });
    const api = await rootApi();
    await expect(api.getSwapAssets()).rejects.toMatchObject({ statusCode: 403, code: 'WalletFeatureDisabled' });
  });

  it('prepares the payment of a swap with the swap in the request', async () => {
    const swap: import('../index').WalletPaymentSwap = {
      orderUid: 'Q1',
      targetAssetId: 'Spark:BTC',
      targetAmount: '0.01',
    };
    const request = { addresses: ['a'], changeAddress: 'c', destination: 'd', amount: '1000', swap };
    const api = await rootApi('wallet-session');
    await api.prepareBitcoinSend('Bitcoin', request);
    expectCall(/\/v1\/wallet\/bitcoin\/Bitcoin\/prepare$/, 'POST', 'Bearer wallet-session', request);
  });

  it('reads the portfolio and its history with the wallet session', async () => {
    const api = await rootApi('wallet-session');
    await api.getPortfolio('chf');
    expectCall(/\/v1\/wallet\/portfolio\?currency=chf$/, 'GET', 'Bearer wallet-session');
    await api.getPortfolioHistory('usd', 'all');
    expectCall(/\/v1\/wallet\/portfolio\/history\?currency=usd&period=all$/, 'GET', 'Bearer wallet-session');
  });

  it('downloads a receipt as a file', async () => {
    const pdf = { size: 8 };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      blob: async () => pdf,
      headers: new Map([['content-type', 'application/pdf']]),
    });
    const api = await rootApi('wallet-session');
    const txid = 'cd'.repeat(32);
    await expect(
      api.getBitcoinTransactionReceipt('BitcoinTestnet4', txid, { currency: 'eur', language: 'fr', importId: 'i-1' }),
    ).resolves.toEqual({ data: pdf, headers: { 'content-type': 'application/pdf' } });
    expectCall(
      new RegExp(
        `/v1/wallet/bitcoin/BitcoinTestnet4/transactions/${txid}/receipt\\?currency=eur&language=fr&importId=i-1$`,
      ),
      'GET',
      'Bearer wallet-session',
    );
  });

  it('uses the seed routes with the wallet session', async () => {
    const api = await rootApi('wallet-session');
    await api.getWalletSeed();
    expectCall(/\/v1\/wallet\/seed$/, 'GET', 'Bearer wallet-session');
    const seed = { id: 'w-1', payload, slots: [passphraseSlot] as [typeof passphraseSlot] };
    await api.storeWalletSeed(seed);
    expectCall(/\/v1\/wallet\/seed$/, 'POST', 'Bearer wallet-session', seed);
    await api.beginSeedPasswordChange();
    expectCall(/\/v1\/wallet\/seed\/password\/begin$/, 'POST', 'Bearer wallet-session');
    const change = { slots: [{ secretId: 'w-1', slot: passphraseSlot }], challengeId: 'c', response: { id: 'r' } };
    await api.changeSeedPassword(change);
    expectCall(/\/v1\/wallet\/seed\/password$/, 'POST', 'Bearer wallet-session', change);
    await api.addImportedSeedSlot('i-1', passphraseSlot);
    expectCall(/\/v1\/wallet\/imported-seeds\/i-1\/slots$/, 'POST', 'Bearer wallet-session', passphraseSlot);
  });

  it('changes the password of an e-mail account with the wallet session (through the package root)', async () => {
    const stored: WalletStoredPassphraseSlot = { ...passphraseSlot, credentialId: null, createdAt: 'now' };
    const answer: WalletEmailPasswordResponse = { slots: [{ secretId: 'w-1', slot: stored }] };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => answer });
    const api = await rootApi('wallet-session');
    const change: WalletEmailPasswordRequest = {
      loginProof: 'cHJvb2Y',
      kdf: passphraseSlot.kdf,
      newLoginProof: 'bmV3',
      newConfirmPublicKey: 'a2V5',
      slots: [{ secretId: 'w-1', slot: passphraseSlot }],
    };
    await expect(api.emailChangePassword(change)).resolves.toEqual(answer);
    expectCall(/\/v1\/wallet\/email\/password$/, 'POST', 'Bearer wallet-session', change);
    // The public sign-in calls stay out of the hook, like the passkey sign-in.
    expect(api).not.toHaveProperty('emailLogin');
    expect(api).not.toHaveProperty('emailRegister');
    expect(api).not.toHaveProperty('emailPrelogin');
  });

  it('re-exports the e-mail types and retryAfterSeconds through the package root', async () => {
    const root = await import('../index');
    expect(root.retryAfterSeconds(30)).toBe(30);
    expect(root.retryAfterSeconds('30')).toBeUndefined();
    // Type-only names: a missing re-export fails the type check of this file.
    const prelogin: WalletEmailPreloginRequest = { email: 'user@example.com' };
    const preloginAnswer: WalletEmailPreloginResponse = { kdf: passphraseSlot.kdf };
    const register: WalletEmailRegisterRequest = {
      email: 'user@example.com',
      kdf: passphraseSlot.kdf,
      loginProof: 'cHJvb2Y',
      confirmPublicKey: 'a2V5',
    };
    const login: WalletEmailLoginRequest = {
      email: 'user@example.com',
      loginProof: 'cHJvb2Y',
      confirmPublicKey: 'a2V5',
    };
    expect([prelogin, preloginAnswer, register, login]).toHaveLength(4);
  });

  it('uses the wallet routes with the wallet session', async () => {
    const api = await rootApi('wallet-session');
    await api.getWallets();
    expectCall(/\/v1\/wallet\/wallets$/, 'GET', 'Bearer wallet-session');
    const xpubs: WalletListQuery = { kind: 'xpub', blockchain: 'BitcoinTestnet4' };
    await api.getWallets(xpubs);
    expectCall(/\/v1\/wallet\/wallets\?kind=xpub&blockchain=BitcoinTestnet4$/, 'GET', 'Bearer wallet-session');
    await api.getWallets({ kind: 'address' });
    expectCall(/\/v1\/wallet\/wallets\?kind=address$/, 'GET', 'Bearer wallet-session');
    await api.getWallets({ blockchain: 'Bitcoin' });
    expectCall(/\/v1\/wallet\/wallets\?blockchain=Bitcoin$/, 'GET', 'Bearer wallet-session');
    await api.getWallets({});
    expectCall(/\/v1\/wallet\/wallets$/, 'GET', 'Bearer wallet-session');
    const addresses = { blockchain: 'Bitcoin' as const, addresses: ['bc1q'] };
    await api.createAddressWallet(addresses);
    expectCall(/\/v1\/wallet\/wallets\/addresses$/, 'POST', 'Bearer wallet-session', addresses);
    const xpub = { blockchain: 'Bitcoin' as const, extendedKey: 'zpub' };
    await api.createXpubWallet(xpub);
    expectCall(/\/v1\/wallet\/wallets\/xpub$/, 'POST', 'Bearer wallet-session', xpub);
    const descriptor: WalletDescriptorWalletRequest = { blockchain: 'Bitcoin', descriptor: 'wpkh(zpub/<0;1>/*)' };
    await api.createDescriptorWallet(descriptor);
    expectCall(/\/v1\/wallet\/wallets\/descriptor$/, 'POST', 'Bearer wallet-session', descriptor);
    const candidates: WalletXpubCandidatesRequest = { blockchain: 'Bitcoin', extendedKey: 'xpub' };
    await api.xpubCandidates(candidates);
    expectCall(/\/v1\/wallet\/wallets\/xpub\/candidates$/, 'POST', 'Bearer wallet-session', candidates);
    const privateKey = { id: 'k-1', payload, slots: [passphraseSlot], blockchain: 'Bitcoin' as const, publicKey: '02' };
    await api.createPrivateKeyWallet(privateKey);
    expectCall(/\/v1\/wallet\/wallets\/private-key$/, 'POST', 'Bearer wallet-session', privateKey);
    await api.addWalletSlot('k-1', passphraseSlot);
    expectCall(/\/v1\/wallet\/wallets\/k-1\/slots$/, 'POST', 'Bearer wallet-session', passphraseSlot);
    await api.deleteWalletSlot('k-1', 's-1');
    expectCall(/\/v1\/wallet\/wallets\/k-1\/slots\/s-1\/delete$/, 'POST', 'Bearer wallet-session');
    await api.deleteWallet('k-1');
    expectCall(/\/v1\/wallet\/wallets\/k-1\/delete$/, 'POST', 'Bearer wallet-session');
  });

  // The calls of a hardware account need no key of the browser: PRF, password and e-mail sessions send the same.
  it.each(['prf-session', 'password-session', 'email-session'])('uses the device account routes: %s', async (t) => {
    const api = await rootApi(t);
    const challenge: import('../index').WalletDeviceChallenge = {
      challengeId: 'c-1',
      message: `DFX Web Wallet key proof abcdefgh ${'0'.repeat(32)}`,
      expiresAt: '2026-12-29T00:05:00.000Z',
    };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => challenge });
    await expect(api.getWalletDeviceChallenge('w-1')).resolves.toEqual(challenge);
    expectCall(/\/v1\/wallet\/wallets\/w-1\/device\/challenge$/, 'POST', `Bearer ${t}`);
    const proof: import('../index').WalletDeviceProofRequest = { challengeId: 'c-1', signature: 'J2Fi' };
    const receive: import('../index').WalletReceive = { index: 3, address: 'bc1q' };
    const missing: import('../index').WalletReceiveMissing = 'scanning';
    const bound = { id: 'w-1', device: { bound: true }, receive, receiveMissing: missing };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => bound });
    await expect(api.bindWalletDevice('w-1', proof)).resolves.toEqual(bound);
    expectCall(/\/v1\/wallet\/wallets\/w-1\/device$/, 'POST', `Bearer ${t}`, proof);

    await api.getBitcoinAccount('Bitcoin', { importId: 'w-1' });
    expectCall(/\/v1\/wallet\/bitcoin\/Bitcoin\/account$/, 'POST', `Bearer ${t}`, { importId: 'w-1' });
    const prepare: import('../index').WalletBitcoinDevicePrepareRequest = {
      importId: 'w-1',
      bip32Derivation: true,
      destination: 'bc1q',
      amount: '1000',
      feeRate: 'normal',
    };
    await api.prepareBitcoinSend('Bitcoin', prepare);
    expectCall(/\/v1\/wallet\/bitcoin\/Bitcoin\/prepare$/, 'POST', `Bearer ${t}`, prepare);

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ statusCode: 409, code: 'WalletPaymentPending', message: 'pending' }),
    });
    await expect(api.deleteWallet('w-1')).rejects.toMatchObject({ code: 'WalletPaymentPending' });
    expectCall(/\/v1\/wallet\/wallets\/w-1\/delete$/, 'POST', `Bearer ${t}`);
  });

  it('uses the wallet name and settings routes with the wallet session', async () => {
    const {
      isWalletFeatureEnabled,
      normalizeWalletSettings,
      walletSettingsBody,
      WALLET_DISPLAY_CURRENCIES,
      WALLET_NETWORK_MODES,
    } = await import('../index');
    const api = await rootApi('wallet-session');
    const rename: import('../index').WalletNameRequest = { name: 'Cold storage' };
    await api.renameWallet('w-1', rename);
    expectCall(/\/v1\/wallet\/wallets\/w-1\/name$/, 'POST', 'Bearer wallet-session', rename);
    await api.renameWallet('w-1', { name: null });
    expectCall(/\/v1\/wallet\/wallets\/w-1\/name$/, 'POST', 'Bearer wallet-session', { name: null });
    const named = { blockchain: 'Bitcoin' as const, addresses: ['bc1q'], name: 'Cold storage' };
    await api.createAddressWallet(named);
    expectCall(/\/v1\/wallet\/wallets\/addresses$/, 'POST', 'Bearer wallet-session', named);

    const settings: import('../index').WalletSettings = { currency: 'EUR', expertMode: true, networkMode: 'testnet' };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => settings });
    await expect(api.getWalletSettings()).resolves.toEqual(settings);
    expectCall(/\/v1\/wallet\/settings$/, 'GET', 'Bearer wallet-session');
    // An older wallet-api answers only the currency: the hook fills the defaults.
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ currency: 'CHF' }) });
    await expect(api.getWalletSettings()).resolves.toEqual({
      currency: 'CHF',
      expertMode: false,
      networkMode: 'mainnet',
    });
    const request: import('../index').WalletSettingsRequest = { currency: 'USD' };
    await api.saveWalletSettings(request);
    expectCall(/\/v1\/wallet\/settings$/, 'POST', 'Bearer wallet-session', request);
    const update: import('../index').WalletSettingsUpdate = {
      expertMode: true,
      networkMode: 'testnet',
      currency: undefined,
    };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ currency: 'USD' }) });
    await expect(api.saveWalletSettings(update)).resolves.toEqual({
      currency: 'USD',
      expertMode: false,
      networkMode: 'mainnet',
    });
    expectCall(/\/v1\/wallet\/settings$/, 'POST', 'Bearer wallet-session', {
      expertMode: true,
      networkMode: 'testnet',
    });
    const calls = mockFetch.mock.calls.length;
    await expect(api.saveWalletSettings({} as import('../index').WalletSettingsUpdate)).rejects.toMatchObject({
      statusCode: 400,
      code: 'SettingsEmpty',
    });
    expect(mockFetch.mock.calls.length).toBe(calls);
    const mode: import('../index').WalletNetworkMode = 'testnet';
    expect(WALLET_NETWORK_MODES).toContain(mode);
    expect(WALLET_DISPLAY_CURRENCIES).toEqual(['CHF', 'EUR', 'USD']);
    expect(normalizeWalletSettings({ currency: 'EUR' })).toEqual({
      currency: 'EUR',
      expertMode: false,
      networkMode: 'mainnet',
    });
    expect(walletSettingsBody({ currency: 'EUR', expertMode: undefined })).toEqual({ currency: 'EUR' });

    const prepareRequest: import('../index').WalletWaystonePrepareRequest = { publicKey: `01${'ab'.repeat(32)}` };
    await api.waystoneRegtestPrepare(prepareRequest);
    expectCall(/\/v1\/wallet\/waystone\/regtest\/prepare$/, 'POST', 'Bearer wallet-session', prepareRequest);
    const verifyRequest: import('../index').WalletWaystoneVerifyRequest = {
      unsignedTx: '02',
      prevouts: [{ amountSats: 100000, scriptPubKey: '5220' }],
      inputIndex: 0,
      witness: ['00'],
    };
    const verified: import('../index').WalletWaystoneVerify = { valid: false, error: 'invalid-signature' };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => verified });
    await expect(api.waystoneRegtestVerify(verifyRequest)).resolves.toEqual(verified);
    expectCall(/\/v1\/wallet\/waystone\/regtest\/verify$/, 'POST', 'Bearer wallet-session', verifyRequest);

    const keyType: import('../index').WalletWaystoneKeyType = 'secp256k1+secp521r1+shrincs';
    const liveAccount: import('../index').WalletWaystoneLiveAccount = {
      rulesVersion: 3,
      address: 'bcrt1z',
      keyType,
      balanceSats: 0,
      utxos: [] as import('../index').WalletWaystoneLiveUtxo[],
      mode: 'shared' as import('../index').WalletWaystoneLiveMode,
      faucet: {
        available: false,
        remaining: 0,
        nextAt: null,
        requests: [] as import('../index').WalletWaystoneLiveFaucetEntry[],
      },
      payments: [] as import('../index').WalletWaystoneLivePayment[],
      incoming: [] as import('../index').WalletWaystoneLiveIncoming[],
      node: { status: 'unavailable', height: null },
      explorerUrl: null,
    };
    const addressRequest: import('../index').WalletWaystoneLiveAddressRequest = {
      rulesVersion: 3,
      keyType,
      publicKey: `43${'ab'.repeat(146)}`,
      address: 'bcrt1z',
    };
    const registered: import('../index').WalletWaystoneLiveAddress = {
      rulesVersion: 3,
      address: 'bcrt1z',
      scriptPubKey: '5220',
      keyType,
    };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => registered });
    await expect(api.waystoneLiveAddress(addressRequest)).resolves.toEqual(registered);
    expectCall(/\/v1\/wallet\/waystone\/regtest\/live\/address$/, 'POST', 'Bearer wallet-session', addressRequest);
    const queued: import('../index').WalletWaystoneLiveFaucet = {
      rulesVersion: 3,
      requestId: 'f1',
      status: 'queued',
    };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => queued });
    await expect(api.waystoneLiveFaucet()).resolves.toEqual(queued);
    expectCall(/\/v1\/wallet\/waystone\/regtest\/live\/faucet$/, 'POST', 'Bearer wallet-session');
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => liveAccount });
    await expect(api.waystoneLiveAccount()).resolves.toEqual(liveAccount);
    expectCall(/\/v1\/wallet\/waystone\/regtest\/live\/account$/, 'GET', 'Bearer wallet-session');
    const livePrepareRequest: import('../index').WalletWaystoneLivePrepareRequest = {
      rulesVersion: 3,
      destination: 'bcrt1z',
      amountSats: 1000,
    };
    const livePrepared: import('../index').WalletWaystoneLivePrepare = {
      rulesVersion: 3,
      prepareId: 'prep-1',
      unsignedTx: '02',
      prevouts: [{ amountSats: 5000, scriptPubKey: '5220' }],
      inputs: [{ index: 0, leafScript: '4c9343', controlBlock: 'c2' } as import('../index').WalletWaystoneLiveInput],
      hashType: 1,
      keyVersion: 0x43,
      feeSats: 1000,
      changeSats: 3000,
      expiresAt: '2026-12-18T00:05:00.000Z',
    };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => livePrepared });
    await expect(api.waystoneLivePrepare(livePrepareRequest)).resolves.toEqual(livePrepared);
    expectCall(/\/v1\/wallet\/waystone\/regtest\/live\/prepare$/, 'POST', 'Bearer wallet-session', livePrepareRequest);
    const liveSubmitRequest: import('../index').WalletWaystoneLiveSubmitRequest = {
      prepareId: 'prep-1',
      signedTx: '02',
    };
    const liveSubmitted: import('../index').WalletWaystoneLiveSubmit = {
      rulesVersion: 3,
      paymentId: 'p1',
      txid: 'cc',
      status: 'queued',
    };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => liveSubmitted });
    await expect(api.waystoneLiveSubmit(liveSubmitRequest)).resolves.toEqual(liveSubmitted);
    expectCall(/\/v1\/wallet\/waystone\/regtest\/live\/submit$/, 'POST', 'Bearer wallet-session', liveSubmitRequest);

    const config: import('../index').WalletConfig = {
      families: { bitcoin: true, spark: false, evm: false },
      features: { walletSettings: true, walletNames: true, opaqueHistoryIds: false },
    };
    expect(isWalletFeatureEnabled(config, 'walletNames')).toBe(true);
    expect(isWalletFeatureEnabled(config, 'opaqueHistoryIds')).toBe(false);
  });

  it('uses the DFX link and the merged history with the wallet session', async () => {
    const api = await rootApi('wallet-session');
    await api.getDfxLink();
    expectCall(/\/v1\/wallet\/dfx-link$/, 'GET', 'Bearer wallet-session');
    await api.saveDfxLink({ credential: 'dfxh_c' });
    expectCall(/\/v1\/wallet\/dfx-link$/, 'PUT', 'Bearer wallet-session', { credential: 'dfxh_c' });
    await api.deleteDfxLink();
    expectCall(/\/v1\/wallet\/dfx-link\/delete$/, 'POST', 'Bearer wallet-session');
    await api.getHistory();
    expectCall(/\/v1\/wallet\/history$/, 'GET', 'Bearer wallet-session');
    await api.getHistory({ limit: 20, cursor: 'a+b' });
    expectCall(/\/v1\/wallet\/history\?limit=20&cursor=a%2Bb$/, 'GET', 'Bearer wallet-session');
    await api.getHistoryEntry('c-Bitcoin-ab');
    expectCall(/\/v1\/wallet\/history\/c-Bitcoin-ab$/, 'GET', 'Bearer wallet-session');
    await api.getFiatBalances();
    expectCall(/\/v1\/wallet\/fiat$/, 'GET', 'Bearer wallet-session');
  });

  it('downloads a history receipt and the CoinTracking export as files', async () => {
    const csv = { size: 3 };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      blob: async () => ({ size: 8 }),
      headers: new Map([['content-type', 'application/pdf']]),
    });
    const api = await rootApi('wallet-session');
    await expect(api.getHistoryReceipt('d-1', { currency: 'chf', language: 'de' })).resolves.toEqual({
      data: { size: 8 },
      headers: { 'content-type': 'application/pdf' },
    });
    expectCall(/\/v1\/wallet\/history\/d-1\/receipt\?currency=chf&language=de$/, 'GET', 'Bearer wallet-session');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      blob: async () => csv,
      headers: new Map([['content-type', 'text/csv']]),
    });
    await expect(api.getCoinTrackingExport({ scope: 'withoutDfxExport' })).resolves.toEqual({
      data: csv,
      headers: { 'content-type': 'text/csv' },
    });
    expectCall(/\/v1\/wallet\/history\/export\/cointracking\?scope=withoutDfxExport$/, 'GET', 'Bearer wallet-session');
  });

  it('uses the Ultra routes with the wallet session', async () => {
    const api = await rootApi('wallet-session');
    const descriptor = { descriptor: 'wsh(sortedmulti(2,a,b,c))' };
    await api.registerUltraDescriptor('BitcoinRegtest', descriptor);
    expectCall(/\/v1\/wallet\/ultra\/BitcoinRegtest\/descriptor$/, 'POST', 'Bearer wallet-session', descriptor);
    const challenge = { descriptor: 'wsh(sortedmulti(2,a,b,c))' };
    await api.getUltraDescriptorChallenge('Bitcoin', challenge);
    expectCall(/\/v1\/wallet\/ultra\/Bitcoin\/descriptor\/challenge$/, 'POST', 'Bearer wallet-session', challenge);
    await api.deleteUltraDescriptor('Bitcoin', { id: 'u-1' });
    expectCall(/\/v1\/wallet\/ultra\/Bitcoin\/descriptor\/delete$/, 'POST', 'Bearer wallet-session', { id: 'u-1' });
    await api.getUltraAccount('BitcoinRegtest');
    expectCall(/\/v1\/wallet\/ultra\/BitcoinRegtest\/account$/, 'POST', 'Bearer wallet-session', {});
    await api.getUltraAccount('Bitcoin', { id: 'u-1', historyLimit: 5 });
    expectCall(/\/v1\/wallet\/ultra\/Bitcoin\/account$/, 'POST', 'Bearer wallet-session', {
      id: 'u-1',
      historyLimit: 5,
    });
    const prepare = { id: 'u-1', destination: 'bcrt1q', amount: '1000', feeRate: 3 };
    await api.prepareUltraSend('BitcoinRegtest', prepare);
    expectCall(/\/v1\/wallet\/ultra\/BitcoinRegtest\/prepare$/, 'POST', 'Bearer wallet-session', prepare);
    const combine = { preparedId: 'p-1', psbts: ['cHNidP8A'] };
    await api.combineUltraSignatures('BitcoinRegtest', combine);
    expectCall(/\/v1\/wallet\/ultra\/BitcoinRegtest\/combine$/, 'POST', 'Bearer wallet-session', combine);
    const submit = { preparedId: 'p-1', psbt: 'cHNidP8A' };
    await api.submitUltraSend('BitcoinRegtest', submit);
    expectCall(/\/v1\/wallet\/ultra\/BitcoinRegtest\/submit$/, 'POST', 'Bearer wallet-session', submit);
  });

  it('reads the Lightning address with the wallet session (through the package root)', async () => {
    const row: WalletSparkLightningAddress = { status: 'registered', address: 'e073bd6b9f99d26b@dfx.swiss' };
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => row });
    await expect((await rootApi('wallet-session')).getSparkLightningAddress()).resolves.toEqual(row);
    expectCall(/\/v1\/wallet\/spark\/lightning-address$/, 'GET', 'Bearer wallet-session');
  });

  it('surfaces a switched-off feature by its code and keeps the customer session', async () => {
    const { isWalletFeatureDisabled } = await import('../index');
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      json: async () => ({ statusCode: 403, code: 'WalletFeatureDisabled', message: 'Feature disabled' }),
    });
    const error = await (await rootApi('wallet-session')).getWallets().catch((e: unknown) => e);
    expect(isWalletFeatureDisabled(error)).toBe(true);
    expect(mockSetAuthToken).not.toHaveBeenCalled();
  });
});

describe('simulate payment and payout', () => {
  it('simulates a buy payment with the customer session', async () => {
    await useBuy().simulatePaymentFor(12, { amount: 100, currency: 'CHF', idempotencyKey: 'k-1' });
    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/buy\/12\/simulatePayment$/);
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual({ amount: 100, currency: 'CHF', idempotencyKey: 'k-1' });
    expect(authorization(init)).toBe('Bearer customer-session');
  });

  it('simulates a sell payout', async () => {
    await useSell().simulatePayoutFor(34);
    const [url, init] = lastCall();
    expect(url).toMatch(/\/v1\/sell\/34\/simulatePayout$/);
    expect(init.method).toBe('PUT');
    expect(authorization(init)).toBe('Bearer customer-session');
  });
});
