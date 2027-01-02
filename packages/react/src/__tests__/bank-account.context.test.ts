const mockSetBankAccounts = jest.fn();
const mockSetIsLoading = jest.fn();
const mockSetError = jest.fn();
const mockGetAccounts = jest.fn();
const mockCreateAccount = jest.fn();
const mockUpdateAccount = jest.fn();
const mockUseContext = jest.fn();

let isLoggedIn = true;
let authToken: string | undefined;
let stateCalls = 0;
let effects: (() => (() => void) | undefined)[] = [];

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (fn: unknown) => fn,
  useMemo: (factory: () => unknown) => factory(),
  useContext: (context: unknown) => mockUseContext(context),
  // The effect runs when the test mounts the provider, and its cleanup when the test unmounts it.
  useEffect: (effect: () => (() => void) | undefined) => {
    effects.push(effect);
  },
  // useState order in the provider: bankAccounts, isLoading, error
  useState: (initial: unknown) => [initial, [mockSetBankAccounts, mockSetIsLoading, mockSetError][stateCalls++]],
}));

jest.mock('../hooks/api-session.hook', () => ({
  useApiSession: () => ({ isLoggedIn }),
}));

jest.mock('../contexts/auth.context', () => ({
  useAuthContext: () => ({ getAuthToken: () => authToken }),
}));

jest.mock('../hooks/bank-account.hook', () => ({
  useBankAccount: () => ({
    getAccounts: mockGetAccounts,
    createAccount: mockCreateAccount,
    updateAccount: mockUpdateAccount,
  }),
}));

import { BankAccountContextProvider, useBankAccountContext } from '../contexts/bank-account.context';

const first = { id: 1, iban: 'CH01', active: true, default: true };
const second = { id: 2, iban: 'CH02', active: true, default: false };
const closed = { id: 3, iban: 'CH03', active: false, default: false };

const unavailable = { statusCode: 503, message: 'Service Unavailable' };
const networkError = { statusCode: 0, message: 'Network error: Failed to fetch' };

function mount() {
  stateCalls = 0;
  effects = [];
  const value = BankAccountContextProvider({}).props.value;
  const cleanups = effects.map((effect) => effect());
  return { value, unmount: () => cleanups.forEach((cleanup) => cleanup?.()) };
}

/** Lets the answer of the request in flight arrive, without moving the clock. */
const answer = () => jest.advanceTimersByTimeAsync(0);

/** What the state update passed to setBankAccounts last makes of the accounts. */
function updated(accounts: unknown): unknown {
  const update = mockSetBankAccounts.mock.calls[mockSetBankAccounts.mock.calls.length - 1][0];
  return update(accounts);
}

describe('BankAccountContextProvider', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers();
    isLoggedIn = true;
    authToken = 'token';
  });

  afterEach(() => jest.useRealTimers());

  describe('the load of the accounts', () => {
    it('does not start without a session', async () => {
      isLoggedIn = false;
      const { value, unmount } = mount();
      await answer();
      unmount();

      expect(value).toMatchObject({ bankAccounts: undefined, isLoading: false, error: undefined });
      expect(mockGetAccounts).not.toHaveBeenCalled();
      expect(mockSetIsLoading).not.toHaveBeenCalled();
    });

    it('asks once and keeps the active accounts', async () => {
      mockGetAccounts.mockResolvedValue([first, closed, second]);
      mount();
      await answer();
      await jest.advanceTimersByTimeAsync(60000);

      expect(mockGetAccounts).toHaveBeenCalledTimes(1);
      expect(mockSetBankAccounts.mock.calls).toEqual([[[first, second]]]);
      expect(mockSetIsLoading.mock.calls).toEqual([[true], [false]]);
      expect(mockSetError).not.toHaveBeenCalled();
    });

    it.each([
      ['a 503', unavailable],
      ['a network error', networkError],
    ])('asks again after %s, and the accounts arrive', async (_name, failure) => {
      mockGetAccounts.mockRejectedValueOnce(failure).mockResolvedValue([first]);
      mount();
      await answer();
      expect(mockSetIsLoading.mock.calls).toEqual([[true]]);
      await jest.advanceTimersByTimeAsync(1000);

      expect(mockGetAccounts).toHaveBeenCalledTimes(2);
      expect(mockSetBankAccounts.mock.calls).toEqual([[[first]]]);
      expect(mockSetIsLoading.mock.calls).toEqual([[true], [false]]);
      expect(mockSetError).not.toHaveBeenCalled();
    });

    it.each([401, 403])('asks exactly once after a %d and ends with its error', async (statusCode) => {
      mockGetAccounts.mockRejectedValue({ statusCode, message: 'refused' });
      mount();
      await answer();
      await jest.advanceTimersByTimeAsync(60000);

      expect(mockGetAccounts).toHaveBeenCalledTimes(1);
      expect(mockSetError.mock.calls).toEqual([['refused']]);
      expect(mockSetBankAccounts.mock.calls).toEqual([[undefined]]);
      expect(mockSetIsLoading.mock.calls).toEqual([[true], [false]]);
    });

    it('gives up after six attempts in 30 s and ends with the last error, not loading', async () => {
      mockGetAccounts.mockRejectedValue(unavailable);
      mount();
      await answer();
      await jest.advanceTimersByTimeAsync(29999);
      expect(mockGetAccounts).toHaveBeenCalledTimes(5);
      expect(mockSetIsLoading.mock.calls).toEqual([[true]]);
      expect(mockSetError).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(mockGetAccounts).toHaveBeenCalledTimes(6);
      await jest.advanceTimersByTimeAsync(600000);

      expect(mockGetAccounts).toHaveBeenCalledTimes(6);
      expect(mockSetError.mock.calls).toEqual([['Service Unavailable']]);
      expect(mockSetBankAccounts.mock.calls).toEqual([[undefined]]);
      expect(mockSetIsLoading.mock.calls).toEqual([[true], [false]]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('an unmount (or the end of the session) ends the attempts and the loading state', async () => {
      mockGetAccounts.mockRejectedValue(unavailable);
      const { unmount } = mount();
      await answer();
      unmount();
      await jest.advanceTimersByTimeAsync(60000);

      expect(mockGetAccounts).toHaveBeenCalledTimes(1);
      expect(mockSetIsLoading.mock.calls).toEqual([[true], [false]]);
      expect(mockSetError).not.toHaveBeenCalled();
      expect(mockSetBankAccounts).not.toHaveBeenCalled();
    });

    it('an answer that arrives after the unmount is not written', async () => {
      mockGetAccounts.mockResolvedValue([first]);
      const { unmount } = mount();
      unmount();
      await answer();

      expect(mockSetBankAccounts).not.toHaveBeenCalled();
      expect(mockSetError).not.toHaveBeenCalled();
    });

    it('the accounts of an old session are not written into a new one, which gets its own', async () => {
      mockGetAccounts
        .mockImplementationOnce(async () => {
          authToken = 'token of another account';
          return [first];
        })
        .mockResolvedValue([second]);
      mount();
      await answer();

      expect(mockGetAccounts).toHaveBeenCalledTimes(2);
      expect(mockSetBankAccounts.mock.calls).toEqual([[[second]]]);
      expect(mockSetIsLoading.mock.calls).toEqual([[true], [false]]);
    });
  });

  describe('createAccount', () => {
    it('adds the new account to the list and returns it', async () => {
      const created = { id: 4, iban: 'CH04', active: true };
      mockCreateAccount.mockResolvedValue(created);
      isLoggedIn = false;

      await expect(mount().value.createAccount({ iban: 'CH04' })).resolves.toBe(created);

      expect(mockCreateAccount).toHaveBeenCalledWith({ iban: 'CH04' });
      expect(mockSetIsLoading.mock.calls).toEqual([[true], [false]]);
      expect(updated([first])).toEqual([first, created]);
      expect(updated(undefined)).toEqual([created]);
    });

    it('keeps the list when the account is already an active one of it', async () => {
      mockCreateAccount.mockResolvedValue(first);
      isLoggedIn = false;

      await mount().value.createAccount({ iban: 'CH01' });

      const accounts = [first, second];
      expect(updated(accounts)).toBe(accounts);
      expect(updated([{ ...first, active: false }])).toEqual([{ ...first, active: false }, first]);
    });

    it('ends the loading state when the request fails', async () => {
      mockCreateAccount.mockRejectedValue(new Error('Invalid IBAN'));
      isLoggedIn = false;

      await expect(mount().value.createAccount({ iban: 'XX' })).rejects.toThrow('Invalid IBAN');

      expect(mockSetBankAccounts).not.toHaveBeenCalled();
      expect(mockSetIsLoading.mock.calls).toEqual([[true], [false]]);
    });
  });

  describe('updateAccount', () => {
    async function update(changed: unknown): Promise<void> {
      mockUpdateAccount.mockResolvedValue(changed);
      isLoggedIn = false;
      await expect(mount().value.updateAccount(1, { label: 'x' })).resolves.toBe(changed);
      expect(mockUpdateAccount).toHaveBeenCalledWith(1, { label: 'x' });
      expect(mockSetIsLoading.mock.calls).toEqual([[true], [false]]);
    }

    it('replaces the account in the list', async () => {
      const changed = { ...second, label: 'x' };
      await update(changed);

      expect(updated([{ ...first }, { ...second }])).toEqual([first, changed]);
    });

    it('a new default account takes the default from the others', async () => {
      const changed = { ...second, default: true };
      await update(changed);

      expect(updated([{ ...first }, { ...second }])).toEqual([{ ...first, default: false }, changed]);
    });

    it('removes an account that is no longer active', async () => {
      await update({ ...second, active: false });

      expect(updated([{ ...first }, { ...second }])).toEqual([first]);
    });

    it('leaves no list when there is none or the account is not in it', async () => {
      await update(second);

      expect(updated(undefined)).toBeUndefined();
      expect(updated([{ ...first }])).toBeUndefined();
    });

    it('ends the loading state when the request fails', async () => {
      mockUpdateAccount.mockRejectedValue(new Error('Not found'));
      isLoggedIn = false;

      await expect(mount().value.updateAccount(9, {})).rejects.toThrow('Not found');

      expect(mockSetBankAccounts).not.toHaveBeenCalled();
      expect(mockSetIsLoading.mock.calls).toEqual([[true], [false]]);
    });
  });

  it('useBankAccountContext reads the context of the provider', () => {
    mockUseContext.mockReturnValue('the context');
    expect(useBankAccountContext()).toBe('the context');
    expect(mockUseContext).toHaveBeenCalledTimes(1);
  });
});
