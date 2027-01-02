const mockSetUser = jest.fn();
const mockSetIsUserLoading = jest.fn();
const mockSetIsUserUpdating = jest.fn();
const mockGetUser = jest.fn();

let isLoggedIn = true;
let authToken: string | undefined;
let stateCalls = 0;
let refCalls = 0;
let refs: { current: unknown }[] = [];
let effects: (() => (() => void) | undefined)[] = [];

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (fn: unknown) => fn,
  useMemo: (factory: () => unknown) => factory(),
  // The effect runs when the test renders the provider, and its cleanup before the next render or at the unmount.
  useEffect: (effect: () => (() => void) | undefined) => {
    effects.push(effect);
  },
  // A ref lives as long as the provider is mounted.
  useRef: (initial: unknown) => (refs[refCalls++] ??= { current: initial }),
  // useState order in the provider: user, isUserLoading, isUserUpdating
  useState: (initial: unknown) => [initial, [mockSetUser, mockSetIsUserLoading, mockSetIsUserUpdating][stateCalls++]],
}));

jest.mock('../hooks/api-session.hook', () => ({
  useApiSession: () => ({ isLoggedIn, updateSession: jest.fn(), deleteSession: jest.fn() }),
}));

jest.mock('../contexts/auth.context', () => ({
  useAuthContext: () => ({ getAuthToken: () => authToken }),
}));

jest.mock('../hooks/user.hook', () => ({
  useUser: () => ({ getUser: mockGetUser }),
}));

import { UserContextProvider } from '../contexts/user.context';

const user = { accountId: 1, mail: 'first@example.com', addresses: [] };
const otherUser = { accountId: 2, mail: 'second@example.com', addresses: [] };

const unavailable = { statusCode: 503, message: 'Service Unavailable' };
const networkError = { statusCode: 0, message: 'Network error: Failed to fetch' };

let cleanups: ((() => void) | undefined)[] = [];

/** Renders the provider as React does: the cleanups of the effects of the render before, then the effects. */
function render() {
  stateCalls = 0;
  refCalls = 0;
  effects = [];
  const value = UserContextProvider({}).props.value;
  unmount();
  cleanups = effects.map((effect) => effect());
  return value;
}

function unmount(): void {
  cleanups.forEach((cleanup) => cleanup?.());
  cleanups = [];
}

/** Lets the answer of the request in flight arrive, without moving the clock. */
const answer = () => jest.advanceTimersByTimeAsync(0);

describe('UserContextProvider, the load of the user', () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers();
    isLoggedIn = true;
    authToken = 'token';
    refs = [];
    cleanups = [];
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
    jest.useRealTimers();
  });

  it('asks once for the user of a session', async () => {
    mockGetUser.mockResolvedValue(user);
    render();
    await answer();
    await jest.advanceTimersByTimeAsync(60000);

    expect(mockGetUser).toHaveBeenCalledTimes(1);
    expect(mockSetUser.mock.calls).toEqual([[user]]);
    expect(mockSetIsUserLoading.mock.calls).toEqual([[true], [false]]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('asks nothing without a session and clears the user', async () => {
    isLoggedIn = false;
    render();
    await answer();

    expect(mockGetUser).not.toHaveBeenCalled();
    expect(mockSetUser.mock.calls).toEqual([[undefined]]);
    expect(mockSetIsUserLoading).not.toHaveBeenCalled();
  });

  it.each([
    ['a 503', unavailable],
    ['a network error', networkError],
  ])('asks again after %s, and the user arrives', async (_name, failure) => {
    mockGetUser.mockRejectedValueOnce(failure).mockResolvedValue(user);
    render();
    await answer();
    expect(mockSetIsUserLoading.mock.calls).toEqual([[true]]);
    await jest.advanceTimersByTimeAsync(1000);

    expect(mockGetUser).toHaveBeenCalledTimes(2);
    expect(mockSetUser.mock.calls).toEqual([[user]]);
    expect(mockSetIsUserLoading.mock.calls).toEqual([[true], [false]]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('a 503 twice, as in a restart of the API: the third attempt brings the user', async () => {
    mockGetUser.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable).mockResolvedValue(user);
    render();
    await answer();
    await jest.advanceTimersByTimeAsync(3000);

    expect(mockGetUser).toHaveBeenCalledTimes(3);
    expect(mockSetUser.mock.calls).toEqual([[user]]);
    expect(mockSetIsUserLoading.mock.calls).toEqual([[true], [false]]);
  });

  it.each([401, 403])('asks exactly once after a %d and is not loading afterwards', async (statusCode) => {
    const refusal = { statusCode, message: 'refused' };
    mockGetUser.mockRejectedValue(refusal);
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      render();
      await answer();
      await jest.advanceTimersByTimeAsync(60000);
    } finally {
      process.off('unhandledRejection', unhandled);
    }

    expect(unhandled).not.toHaveBeenCalled();
    expect(mockGetUser).toHaveBeenCalledTimes(1);
    expect(mockSetUser).not.toHaveBeenCalled();
    expect(mockSetIsUserLoading.mock.calls).toEqual([[true], [false]]);
    expect(consoleError.mock.calls).toEqual([[refusal]]);
  });

  it('gives up after six attempts in 30 s, logs the last error and is not loading afterwards', async () => {
    mockGetUser.mockRejectedValue(unavailable);
    render();
    await answer();
    await jest.advanceTimersByTimeAsync(29999);
    expect(mockGetUser).toHaveBeenCalledTimes(5);
    expect(mockSetIsUserLoading.mock.calls).toEqual([[true]]);
    await jest.advanceTimersByTimeAsync(1);
    expect(mockGetUser).toHaveBeenCalledTimes(6);
    await jest.advanceTimersByTimeAsync(600000);

    expect(mockGetUser).toHaveBeenCalledTimes(6);
    expect(mockSetUser).not.toHaveBeenCalled();
    expect(mockSetIsUserLoading.mock.calls).toEqual([[true], [false]]);
    expect(consoleError.mock.calls).toEqual([[unavailable]]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('an unmount ends the attempts and the loading state', async () => {
    mockGetUser.mockRejectedValue(unavailable);
    render();
    await answer();
    unmount();
    await jest.advanceTimersByTimeAsync(60000);

    expect(mockGetUser).toHaveBeenCalledTimes(1);
    expect(mockSetUser).not.toHaveBeenCalled();
    expect(mockSetIsUserLoading.mock.calls).toEqual([[true], [false]]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('an answer that arrives after the unmount is not written', async () => {
    mockGetUser.mockResolvedValue(user);
    render();
    unmount();
    await answer();

    expect(mockSetUser).not.toHaveBeenCalled();
  });

  it('the end of the session ends the attempts: the user is cleared and stays cleared', async () => {
    mockGetUser.mockRejectedValueOnce(unavailable).mockResolvedValue(user);
    render();
    await answer();

    isLoggedIn = false;
    authToken = undefined;
    render();
    await jest.advanceTimersByTimeAsync(60000);

    expect(mockGetUser).toHaveBeenCalledTimes(1);
    expect(mockSetUser.mock.calls).toEqual([[undefined]]);
    expect(mockSetIsUserLoading.mock.calls).toEqual([[true], [false]]);
  });

  it('the user of an old session is not written into a new one, which gets its own', async () => {
    mockGetUser
      .mockImplementationOnce(async () => {
        authToken = 'token of another account';
        return user;
      })
      .mockResolvedValue(otherUser);
    render();
    await answer();

    expect(mockGetUser).toHaveBeenCalledTimes(2);
    expect(mockSetUser.mock.calls).toEqual([[otherUser]]);
    expect(mockSetIsUserLoading.mock.calls).toEqual([[true], [false]]);
  });

  it('reloadUser starts a new load and ends the one before it', async () => {
    mockGetUser.mockRejectedValueOnce(unavailable).mockResolvedValue(user);
    const value = render();
    await answer();

    await value.reloadUser();
    await answer();
    await jest.advanceTimersByTimeAsync(60000);

    expect(mockGetUser).toHaveBeenCalledTimes(2);
    expect(mockSetUser.mock.calls).toEqual([[user]]);
    expect(mockSetIsUserLoading.mock.calls).toEqual([[true], [false], [true], [false]]);
  });
});
