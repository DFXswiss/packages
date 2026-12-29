const mockSetAssets = jest.fn();
const mockSetAssetsLoading = jest.fn();
const mockGetApiAssets = jest.fn();
const mockUseContext = jest.fn();

let currentAssets: unknown[] = [];
let stateCalls = 0;
let effects: (() => void)[] = [];

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useMemo: (factory: () => unknown) => factory(),
  useContext: (context: unknown) => mockUseContext(context),
  // The effect runs when the test calls it, so the promise chain of the load is under its control.
  useEffect: (effect: () => void) => {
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

function render(props: { includePrivateAssets?: boolean } = {}) {
  stateCalls = 0;
  effects = [];
  return AssetContextProvider(props as never).props.value;
}

/** Runs the provider's load and waits until its promise chain (then, catch, finally) has settled. */
async function load(): Promise<void> {
  effects.forEach((effect) => effect());
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('AssetContextProvider', () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    jest.resetAllMocks();
    currentAssets = [];
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => consoleError.mockRestore());

  it('loads the assets once, keeps those offered in some way and sorts them by their order', async () => {
    // This order makes the sort meet an asset without an order on both sides of the comparison.
    mockGetApiAssets.mockResolvedValue([eth, btc, soon, hidden]);
    render();
    await load();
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

  it('a failed list (503 of the API) is logged and leaves no unhandled rejection; the list stays as it was', async () => {
    const failure = { statusCode: 503, message: 'backend-api unavailable' };
    mockGetApiAssets.mockRejectedValue(failure);
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      render();
      await load();
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      process.off('unhandledRejection', unhandled);
    }
    expect(unhandled).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(failure);
    expect(mockSetAssets).not.toHaveBeenCalled();
    expect(mockSetAssetsLoading.mock.calls).toEqual([[true], [false]]);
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
