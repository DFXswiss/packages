const mockSetCurrencies = jest.fn();
const mockGetCurrencies = jest.fn();
const mockUseContext = jest.fn();

let currentCurrencies: unknown;
let effects: (() => (() => void) | undefined)[] = [];

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useMemo: (factory: () => unknown) => factory(),
  useContext: (context: unknown) => mockUseContext(context),
  // The effect runs when the test mounts the provider, and its cleanup when the test unmounts it.
  useEffect: (effect: () => (() => void) | undefined) => {
    effects.push(effect);
  },
  useState: () => [currentCurrencies, mockSetCurrencies],
}));

jest.mock('../hooks/fiat.hook', () => ({
  useFiat: () => ({ getCurrencies: mockGetCurrencies }),
}));

import { FiatContextProvider, useFiatContext } from '../contexts/fiat.context';

const chf = { id: 1, name: 'CHF', buyable: true };
const eur = { id: 2, name: 'EUR', sellable: true };
const usd = { id: 3, name: 'USD', cardBuyable: true };
const gbp = { id: 4, name: 'GBP', cardSellable: true };
const sek = { id: 5, name: 'SEK', instantBuyable: true };
const nok = { id: 6, name: 'NOK', instantSellable: true };
const none = { id: 7, name: 'XXX' };

const unavailable = { statusCode: 503, message: 'Service Unavailable' };
const networkError = { statusCode: 0, message: 'Network error: Failed to fetch' };

function mount() {
  effects = [];
  const value = FiatContextProvider({}).props.value;
  const cleanups = effects.map((effect) => effect());
  return { value, unmount: () => cleanups.forEach((cleanup) => cleanup?.()) };
}

/** Lets the answer of the request in flight arrive, without moving the clock. */
const answer = () => jest.advanceTimersByTimeAsync(0);

describe('FiatContextProvider', () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers();
    currentCurrencies = undefined;
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
    jest.useRealTimers();
  });

  it('loads the currencies once', async () => {
    mockGetCurrencies.mockResolvedValue([chf, none]);
    const { value } = mount();
    await answer();
    await jest.advanceTimersByTimeAsync(60000);

    expect(value.currencies).toBeUndefined();
    expect(mockGetCurrencies).toHaveBeenCalledTimes(1);
    expect(mockSetCurrencies.mock.calls).toEqual([[[chf, none]]]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('offers the currencies that can be bought or sold in some way', () => {
    mockGetCurrencies.mockResolvedValue([none, chf, eur, usd, gbp, sek, nok]);
    currentCurrencies = [none, chf, eur, usd, gbp, sek, nok];
    expect(mount().value.currencies).toEqual([chf, eur, usd, gbp, sek, nok]);
  });

  it.each([
    ['a 503', unavailable],
    ['a network error', networkError],
  ])('asks again after %s, and the currencies arrive', async (_name, failure) => {
    mockGetCurrencies.mockRejectedValueOnce(failure).mockResolvedValue([chf]);
    mount();
    await answer();
    expect(mockSetCurrencies).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1000);

    expect(mockGetCurrencies).toHaveBeenCalledTimes(2);
    expect(mockSetCurrencies.mock.calls).toEqual([[[chf]]]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it.each([401, 403])('asks exactly once after a %d', async (statusCode) => {
    const refusal = { statusCode, message: 'refused' };
    mockGetCurrencies.mockRejectedValue(refusal);
    mount();
    await answer();
    await jest.advanceTimersByTimeAsync(60000);

    expect(mockGetCurrencies).toHaveBeenCalledTimes(1);
    expect(mockSetCurrencies).not.toHaveBeenCalled();
    expect(consoleError.mock.calls).toEqual([[refusal]]);
  });

  it('gives up after six attempts in 30 s and logs the last error', async () => {
    mockGetCurrencies.mockRejectedValue(unavailable);
    mount();
    await answer();
    await jest.advanceTimersByTimeAsync(29999);
    expect(mockGetCurrencies).toHaveBeenCalledTimes(5);
    expect(consoleError).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(mockGetCurrencies).toHaveBeenCalledTimes(6);
    await jest.advanceTimersByTimeAsync(600000);

    expect(mockGetCurrencies).toHaveBeenCalledTimes(6);
    expect(mockSetCurrencies).not.toHaveBeenCalled();
    expect(consoleError.mock.calls).toEqual([[unavailable]]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('an unmount ends the attempts, and an answer that arrives after it is not written', async () => {
    mockGetCurrencies.mockRejectedValueOnce(unavailable).mockResolvedValue([chf]);
    const first = mount();
    await answer();
    first.unmount();
    await jest.advanceTimersByTimeAsync(60000);
    expect(mockGetCurrencies).toHaveBeenCalledTimes(1);

    const second = mount();
    second.unmount();
    await answer();

    expect(mockGetCurrencies).toHaveBeenCalledTimes(2);
    expect(mockSetCurrencies).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('useFiatContext reads the context of the provider', () => {
    mockUseContext.mockReturnValue('the context');
    expect(useFiatContext()).toBe('the context');
    expect(mockUseContext).toHaveBeenCalledTimes(1);
  });
});
