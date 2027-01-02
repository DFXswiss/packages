const mockSetLanguages = jest.fn();
const mockGetLanguages = jest.fn();
const mockUseContext = jest.fn();

let currentLanguages: unknown;
let effects: (() => (() => void) | undefined)[] = [];

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useMemo: (factory: () => unknown) => factory(),
  useContext: (context: unknown) => mockUseContext(context),
  // The effect runs when the test mounts the provider, and its cleanup when the test unmounts it.
  useEffect: (effect: () => (() => void) | undefined) => {
    effects.push(effect);
  },
  useState: () => [currentLanguages, mockSetLanguages],
}));

jest.mock('../hooks/language.hook', () => ({
  useLanguage: () => ({ getLanguages: mockGetLanguages }),
}));

import { LanguageContextProvider, useLanguageContext } from '../contexts/language.context';

const en = { id: 1, symbol: 'EN', enable: true };
const de = { id: 2, symbol: 'DE', enable: true };
const off = { id: 3, symbol: 'XX', enable: false };

const unavailable = { statusCode: 503, message: 'Service Unavailable' };
const networkError = { statusCode: 0, message: 'Network error: Failed to fetch' };

function mount() {
  effects = [];
  const value = LanguageContextProvider({}).props.value;
  const cleanups = effects.map((effect) => effect());
  return { value, unmount: () => cleanups.forEach((cleanup) => cleanup?.()) };
}

/** Lets the answer of the request in flight arrive, without moving the clock. */
const answer = () => jest.advanceTimersByTimeAsync(0);

describe('LanguageContextProvider', () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers();
    currentLanguages = undefined;
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
    jest.useRealTimers();
  });

  it('loads the languages once', async () => {
    mockGetLanguages.mockResolvedValue([en, off, de]);
    const { value } = mount();
    await answer();
    await jest.advanceTimersByTimeAsync(60000);

    expect(value.languages).toBeUndefined();
    expect(mockGetLanguages).toHaveBeenCalledTimes(1);
    expect(mockSetLanguages.mock.calls).toEqual([[[en, off, de]]]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('offers the enabled languages', () => {
    mockGetLanguages.mockResolvedValue([en, off, de]);
    currentLanguages = [en, off, de];
    expect(mount().value.languages).toEqual([en, de]);
  });

  it.each([
    ['a 503', unavailable],
    ['a network error', networkError],
  ])('asks again after %s, and the languages arrive', async (_name, failure) => {
    mockGetLanguages.mockRejectedValueOnce(failure).mockResolvedValue([en]);
    mount();
    await answer();
    expect(mockSetLanguages).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1000);

    expect(mockGetLanguages).toHaveBeenCalledTimes(2);
    expect(mockSetLanguages.mock.calls).toEqual([[[en]]]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it.each([401, 403])('asks exactly once after a %d', async (statusCode) => {
    const refusal = { statusCode, message: 'refused' };
    mockGetLanguages.mockRejectedValue(refusal);
    mount();
    await answer();
    await jest.advanceTimersByTimeAsync(60000);

    expect(mockGetLanguages).toHaveBeenCalledTimes(1);
    expect(mockSetLanguages).not.toHaveBeenCalled();
    expect(consoleError.mock.calls).toEqual([[refusal]]);
  });

  it('gives up after six attempts in 30 s and logs the last error', async () => {
    mockGetLanguages.mockRejectedValue(unavailable);
    mount();
    await answer();
    await jest.advanceTimersByTimeAsync(29999);
    expect(mockGetLanguages).toHaveBeenCalledTimes(5);
    expect(consoleError).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(mockGetLanguages).toHaveBeenCalledTimes(6);
    await jest.advanceTimersByTimeAsync(600000);

    expect(mockGetLanguages).toHaveBeenCalledTimes(6);
    expect(mockSetLanguages).not.toHaveBeenCalled();
    expect(consoleError.mock.calls).toEqual([[unavailable]]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('an unmount ends the attempts, and an answer that arrives after it is not written', async () => {
    mockGetLanguages.mockRejectedValueOnce(unavailable).mockResolvedValue([en]);
    const first = mount();
    await answer();
    first.unmount();
    await jest.advanceTimersByTimeAsync(60000);
    expect(mockGetLanguages).toHaveBeenCalledTimes(1);

    const second = mount();
    second.unmount();
    await answer();

    expect(mockGetLanguages).toHaveBeenCalledTimes(2);
    expect(mockSetLanguages).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('useLanguageContext reads the context of the provider', () => {
    mockUseContext.mockReturnValue('the context');
    expect(useLanguageContext()).toBe('the context');
    expect(mockUseContext).toHaveBeenCalledTimes(1);
  });
});
