// Through the package root, as the published package is used (CONTRIBUTING, "Adding or changing an API call"): a
// missing export fails these tests.
import {
  ApiException,
  DfxHttpClient,
  WalletApi,
  WalletApiUrl,
  isWalletFeatureDisabled,
  isWalletFeatureEnabled,
  knownWalletSwapAssets,
  type WalletApiErrorCode,
  type WalletBitcoinDevicePrepareRequest,
  type WalletBitcoinHistoryEntry,
  type WalletBitcoinOutgoing,
  type WalletBitcoinPrepareRequest,
  type WalletBitcoinSale,
  type WalletHistoryAssetLeg,
  type WalletPaymentSwap,
  type WalletSparkCreateSendRequest,
  type WalletSparkSend,
  type WalletSwapAssets,
  type WalletSwapLogin,
  type WalletSwapPayment,
  type WalletSwapSource,
  type WalletSwapTarget,
} from '../index';

// The swap through DFX (wallet-api feature `dfxSwap`): what can be swapped, and the swap a payment names.

const SWAP: WalletPaymentSwap = { orderUid: 'Q1A2B3', targetAssetId: 'Spark:BTC', targetAmount: '0.00098' };
const SALE: WalletBitcoinSale = { currency: 'EUR', amount: '10.53' };

function client(answer?: unknown) {
  const request = jest.fn((_config: unknown) => Promise.resolve(answer));
  const api = new WalletApi({ request } as unknown as DfxHttpClient);
  api.setSessionToken('wallet-token');
  return { api, request };
}

describe('WalletApi.swapAssets', () => {
  const payment: WalletSwapPayment = 'lightning';
  const login: WalletSwapLogin = 'bitcoin';
  const source: WalletSwapSource = { assetId: 'Spark:BTC', networkId: 'Lightning', dfxAssetId: 2, payment };
  const target: WalletSwapTarget = { assetId: 'Bitcoin:BTC', networkId: 'Bitcoin', dfxAssetId: 1, login };

  it.each<[string, WalletSwapAssets]>([
    ['the lists', { updated: '2026-12-30T12:00:00.000Z', sources: [source], targets: [target] }],
    ['empty lists before the first read', { updated: null, sources: [], targets: [] }],
  ])('loads %s without any token', async (_name, answer) => {
    const { api, request } = client(answer);
    await expect(api.swapAssets()).resolves.toStrictEqual(answer);
    expect(request.mock.calls).toEqual([[{ url: 'wallet/swap/assets', method: 'GET', token: false }]]);
    expect(WalletApiUrl.swapAssets).toBe('wallet/swap/assets');
  });

  it('names every way to pay and to sign in of wallet-api, and leaves out one a newer wallet-api adds', async () => {
    // A Record needs every name of the union and refuses any other: the values of wallet-api's `SwapSourceDto` and
    // `SwapTargetDto`. They would not narrow if the type were any string.
    const payments: Record<WalletSwapPayment, true> = { bitcoin: true, lightning: true, spark: true, evm: true };
    const logins: Record<WalletSwapLogin, true> = { bitcoin: true, spark: true, evm: true };
    const sources = (names: string[]) => names.map((name) => ({ ...source, payment: name as WalletSwapPayment }));
    const targets = (names: string[]) => names.map((name) => ({ ...target, login: name as WalletSwapLogin }));
    const known = { updated: null, sources: sources(Object.keys(payments)), targets: targets(Object.keys(logins)) };
    const newer = {
      ...known,
      sources: [...sources(['later', 'toString']), ...known.sources],
      targets: [...known.targets, ...targets(['later', 'lightning'])],
    };
    expect(await client(newer).api.swapAssets()).toStrictEqual(known);
    expect(knownWalletSwapAssets(newer)).toStrictEqual(known);
  });

  it('rejects with the code of a switched-off feature', async () => {
    const { api, request } = client();
    request.mockRejectedValueOnce(new ApiException(403, 'Off', 'WalletFeatureDisabled'));
    const error = await api.swapAssets().catch((caught: unknown) => caught);
    expect(isWalletFeatureDisabled(error)).toBe(true);
  });

  it('is off unless wallet-api says that it is on, whatever the evm family is', () => {
    const config = { families: { bitcoin: true, spark: true, evm: false } };
    expect(isWalletFeatureEnabled({ ...config, features: { dfxSwap: true } }, 'dfxSwap')).toBe(true);
    expect(isWalletFeatureEnabled({ ...config, features: { dfxSwap: false } }, 'dfxSwap')).toBe(false);
    expect(isWalletFeatureEnabled(config, 'dfxSwap')).toBe(false);
  });
});

describe('the swap a payment pays', () => {
  it('goes with the prepare of a Bitcoin payment, of own addresses and of a device account', async () => {
    const { api, request } = client({});
    const payment = { destination: 'bc1qdeposit', amount: '100000', swap: SWAP };
    const own: WalletBitcoinPrepareRequest = { ...payment, addresses: ['bc1qown'], changeAddress: 'bc1qchange' };
    const device: WalletBitcoinDevicePrepareRequest = { ...payment, importId: 'w-1', bip32Derivation: true };
    await api.bitcoinPrepare('Bitcoin', own);
    await api.bitcoinPrepare('Bitcoin', device);
    const call = { url: 'wallet/bitcoin/Bitcoin/prepare', method: 'POST', token: 'wallet-token' };
    expect(request.mock.calls).toEqual([[{ ...call, data: own }], [{ ...call, data: device }]]);
  });

  it('is never named together with a sale', () => {
    const payment = { destination: 'd', amount: '1', addresses: ['a'], changeAddress: 'c' };
    // @ts-expect-error wallet-api refuses both at once (400 `SwapInvalid`), so the type does as well.
    const both: WalletBitcoinPrepareRequest = { ...payment, sale: SALE, swap: SWAP };
    const refusal: WalletApiErrorCode = 'SwapInvalid';
    expect([Object.keys(both), refusal]).toEqual([expect.arrayContaining(['sale', 'swap']), 'SwapInvalid']);
  });

  it('goes with a Spark send, of a destination and of a lookup', async () => {
    const { api, request } = client({});
    const send: WalletSparkCreateSendRequest = { destination: 'spark1example', amountSats: 1000, swap: SWAP };
    const lookup: WalletSparkCreateSendRequest = { lookupId: 'l-1', swap: SWAP };
    await api.sparkCreateSend(send);
    await api.sparkCreateSend(lookup);
    const call = { url: 'wallet/spark/send', method: 'POST', token: 'wallet-token' };
    expect(request.mock.calls).toEqual([[{ ...call, data: send }], [{ ...call, data: lookup }]]);
  });

  it('is named by the answers that carry it', () => {
    const outgoing: Pick<WalletBitcoinOutgoing, 'sale' | 'swap'>[] = [{ sale: null, swap: SWAP }, { swap: null }, {}];
    const history: Pick<WalletBitcoinHistoryEntry, 'swap'> = { swap: SWAP };
    // A Spark send: its own `swap` is the leaf swap.
    const send: Pick<WalletSparkSend, 'swap' | 'dfxSwap'> = { swap: { sats: 5, confirmedAt: null }, dfxSwap: SWAP };
    const leg: WalletHistoryAssetLeg = { assetId: 'Spark:BTC', amount: '0.00098', direction: 'in', estimated: true };
    expect(outgoing.map(({ swap }) => swap)).toEqual([SWAP, null, undefined]);
    expect([history.swap, send.dfxSwap, leg.estimated]).toEqual([SWAP, SWAP, true]);
  });
});
