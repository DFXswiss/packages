const mockSetAssets = jest.fn();
const mockSetAssetsLoading = jest.fn();
const mockGetApiAssets = jest.fn();
const mockUseContext = jest.fn();

let currentAssets: unknown[] = [];
let stateCalls = 0;
let effects: (() => (() => void) | undefined)[] = [];

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useMemo: (factory: () => unknown) => factory(),
  useContext: (context: unknown) => mockUseContext(context),
  // The effect runs when the test calls it, so the promise chain of the load is under its control.
  useEffect: (effect: () => (() => void) | undefined) => {
    effects.push(effect);
  },
  // useState order in the provider: assets, assetsLoading
  useState: (initial: unknown) => {
    const setters = [mockSetAssets, mockSetAssetsLoading];
    const index = stateCalls++;
    return [index === 0 ? currentAssets : initial, setters[index]];
  },
}));

jest.mock('../hooks/api-session.hook', () => ({
  useApiSession: () => ({ isLoggedIn: false }),
}));

jest.mock('../hooks/asset.hook', () => ({
  useAsset: () => ({ getAssets: mockGetApiAssets }),
}));

import { AssetContextProvider, useAssetContext } from '../contexts/asset.context';
import { Blockchain } from '../definitions/blockchain';

const no = { buyable: false, sellable: false, comingSoon: false };
const btc = { ...no, name: 'BTC', blockchain: Blockchain.BITCOIN, buyable: true, sellable: true };
const eth = { ...no, name: 'ETH', blockchain: Blockchain.ETHEREUM, sellable: true, sortOrder: 0 };
const soon = { ...no, name: 'SOON', blockchain: Blockchain.BITCOIN, comingSoon: true, sortOrder: 2 };
const hidden = { ...no, name: 'HIDDEN', blockchain: Blockchain.BITCOIN };

const unavailable = { statusCode: 503, message: 'backend-api unavailable' };
const networkError = { statusCode: 0, message: 'Network error: Failed to fetch' };

function render(props: { includePrivateAssets?: boolean } = {}) {
  stateCalls = 0;
  effects = [];
  return AssetContextProvider(props as never).props.value;
}

/** Lets the answer of the request in flight arrive, without moving the clock. */
const answer = () => jest.advanceTimersByTimeAsync(0);

/** Runs the provider's load and waits for the answer of its first attempt. Returns the unmount of the provider. */
async function load(): Promise<() => void> {
  const cleanups = effects.map((effect) => effect());
  await answer();
  return () => cleanups.forEach((cleanup) => cleanup?.());
}

describe('AssetContextProvider', () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers();
    currentAssets = [];
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
    jest.useRealTimers();
  });

  it('loads the assets once, keeps those offered in some way and sorts them by their order', async () => {
    // This order makes the sort meet an asset without an order on both sides of the comparison.
    mockGetApiAssets.mockResolvedValue([eth, btc, soon, hidden]);
    render();
    await load();
    await jest.advanceTimersByTimeAsync(60000);
    expect(mockGetApiAssets).toHaveBeenCalledTimes(1);
    expect(mockGetApiAssets).toHaveBeenCalledWith(undefined, false);
    expect(mockSetAssetsLoading.mock.calls).toEqual([[true], [false]]);
    expect(mockSetAssets).toHaveBeenCalledWith([eth, btc, soon]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('asks for the private assets where the app wants them', async () => {
    mockGetApiAssets.mockResolvedValue([]);
    render({ includePrivateAssets: true });
    await load();
    expect(mockGetApiAssets).toHaveBeenCalledWith(undefined, true);
  });

  it.each([
    ['a 503', unavailable],
    ['a network error', networkError],
  ])('asks again after %s, and the assets arrive', async (_name, failure) => {
    mockGetApiAssets.mockRejectedValueOnce(failure).mockResolvedValue([btc]);
    render();
    await load();
    expect(mockSetAssetsLoading.mock.calls).toEqual([[true]]);
    await jest.advanceTimersByTimeAsync(1000);

    expect(mockGetApiAssets).toHaveBeenCalledTimes(2);
    expect(mockSetAssets.mock.calls).toEqual([[[btc]]]);
    expect(mockSetAssetsLoading.mock.calls).toEqual([[true], [false]]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it.each([401, 403])('asks exactly once after a %d and is not loading afterwards', async (statusCode) => {
    const refusal = { statusCode, message: 'refused' };
    mockGetApiAssets.mockRejectedValue(refusal);
    render();
    await load();
    await jest.advanceTimersByTimeAsync(60000);

    expect(mockGetApiAssets).toHaveBeenCalledTimes(1);
    expect(mockSetAssets).not.toHaveBeenCalled();
    expect(mockSetAssetsLoading.mock.calls).toEqual([[true], [false]]);
    expect(consoleError.mock.calls).toEqual([[refusal]]);
  });

  it('a list that keeps failing (503) is asked six times in 30 s, then logged; the list stays', async () => {
    mockGetApiAssets.mockRejectedValue(unavailable);
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      render();
      await load();
      await jest.advanceTimersByTimeAsync(29999);
      expect(mockGetApiAssets).toHaveBeenCalledTimes(5);
      expect(mockSetAssetsLoading.mock.calls).toEqual([[true]]);
      await jest.advanceTimersByTimeAsync(1);
      expect(mockGetApiAssets).toHaveBeenCalledTimes(6);
      await jest.advanceTimersByTimeAsync(600000);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
    expect(unhandled).not.toHaveBeenCalled();
    expect(mockGetApiAssets).toHaveBeenCalledTimes(6);
    expect(consoleError.mock.calls).toEqual([[unavailable]]);
    expect(mockSetAssets).not.toHaveBeenCalled();
    expect(mockSetAssetsLoading.mock.calls).toEqual([[true], [false]]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('an unmount (or a new session) ends the attempts, and a late answer is not written', async () => {
    mockGetApiAssets.mockRejectedValueOnce(unavailable).mockResolvedValue([btc]);
    render();
    const unmount = await load();
    unmount();
    await jest.advanceTimersByTimeAsync(60000);
    expect(mockGetApiAssets).toHaveBeenCalledTimes(1);
    expect(mockSetAssetsLoading.mock.calls).toEqual([[true], [false]]);

    render();
    const cleanups = effects.map((effect) => effect());
    cleanups.forEach((cleanup) => cleanup?.());
    await answer();

    expect(mockGetApiAssets).toHaveBeenCalledTimes(2);
    expect(mockSetAssets).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('getAssets filters by blockchain and by each flag of the filter', () => {
    currentAssets = [btc, eth, soon];
    const value = render();
    expect(value.assetsLoading).toBe(false);
    expect(value.assets.get(Blockchain.BITCOIN)).toEqual([btc, soon]);
    expect(value.getAssets([Blockchain.BITCOIN])).toEqual([btc, soon]);
    expect(value.getAssets([Blockchain.BITCOIN, Blockchain.ETHEREUM], {})).toEqual([btc, eth, soon]);
    expect(value.getAssets([Blockchain.BITCOIN, Blockchain.ETHEREUM], { buyable: true })).toEqual([btc]);
    expect(value.getAssets([Blockchain.BITCOIN, Blockchain.ETHEREUM], { sellable: true })).toEqual([btc, eth]);
    expect(value.getAssets([Blockchain.BITCOIN], { comingSoon: true })).toEqual([soon]);
    expect(value.getAssets([Blockchain.BITCOIN], { buyable: false, sellable: false, comingSoon: false })).toEqual([]);
  });

  it('useAssetContext reads the context of the provider', () => {
    mockUseContext.mockReturnValue('the context');
    expect(useAssetContext()).toBe('the context');
    expect(mockUseContext).toHaveBeenCalledTimes(1);
  });
});
