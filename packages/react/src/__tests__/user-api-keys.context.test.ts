const mockSetUser = jest.fn();
const mockSetIsUserLoading = jest.fn();
const mockSetIsUserUpdating = jest.fn();
const mockGetUser = jest.fn();
const mockGetCTApiKeys = jest.fn();
const mockDeleteCTApiKey = jest.fn();
const mockDeleteCTAccountApiKey = jest.fn();
const mockDeleteCTWalletApiKey = jest.fn();

let currentUser: unknown;
let authToken: string | undefined;
let stateCalls = 0;

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (fn: unknown) => fn,
  useMemo: (factory: () => unknown) => factory(),
  useEffect: () => undefined,
  useRef: (initial: unknown) => ({ current: initial }),
  // useState order in the provider: user, isUserLoading, isUserUpdating
  useState: (initial: unknown) => {
    const setters = [mockSetUser, mockSetIsUserLoading, mockSetIsUserUpdating];
    const index = stateCalls++;
    return [index === 0 ? currentUser : initial, setters[index]];
  },
}));

jest.mock('../hooks/api-session.hook', () => ({
  useApiSession: () => ({ isLoggedIn: true, updateSession: jest.fn(), deleteSession: jest.fn() }),
}));

jest.mock('../contexts/auth.context', () => ({
  useAuthContext: () => ({ getAuthToken: () => authToken }),
}));

jest.mock('../hooks/user.hook', () => ({
  useUser: () => ({
    getUser: mockGetUser,
    getCTApiKeys: mockGetCTApiKeys,
    deleteCTApiKey: mockDeleteCTApiKey,
    deleteCTAccountApiKey: mockDeleteCTAccountApiKey,
    deleteCTWalletApiKey: mockDeleteCTWalletApiKey,
  }),
}));

import { UserContextProvider } from '../contexts/user.context';
import { ApiKeyType } from '../definitions/user';
import type { ApiKeyInfo } from '../definitions/user';

const accountKey: ApiKeyInfo = { type: ApiKeyType.ACCOUNT, key: 'account-key', filter: ['buy'] };
const walletKey: ApiKeyInfo = { type: ApiKeyType.WALLET, key: 'wallet-key', address: '0xabc', label: 'Old wallet' };

const user = {
  addresses: [{ address: '0xabc', isCustody: false, apiKeyCT: 'wallet-key', apiFilterCT: ['sell'] }],
  activeAddress: { address: '0xabc', isCustody: false, apiKeyCT: 'wallet-key', apiFilterCT: ['sell'] },
  apiKeyCT: 'account-key',
  apiFilterCT: ['buy'],
};
const reloaded = { ...user, apiKeyCT: undefined, apiFilterCT: undefined };

function context(signedIn = true) {
  currentUser = signedIn ? user : undefined;
  stateCalls = 0;
  return UserContextProvider({}).props.value;
}

describe('UserContextProvider history API keys', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    authToken = 'token';
  });

  it('keeps keyCT and filterCT as before: the account key, otherwise the key of the active address', () => {
    expect(context().keyCT).toBe('account-key');
    expect(context().filterCT).toEqual(['buy']);

    currentUser = { ...user, apiKeyCT: undefined, apiFilterCT: undefined };
    stateCalls = 0;
    const value = UserContextProvider({}).props.value;
    expect(value.keyCT).toBe('wallet-key');
    expect(value.filterCT).toEqual(['sell']);
  });

  describe('getKeysCT', () => {
    it('lists every key of the account', async () => {
      mockGetCTApiKeys.mockResolvedValue([accountKey, walletKey]);

      await expect(context().getKeysCT()).resolves.toEqual([accountKey, walletKey]);
      expect(mockGetCTApiKeys).toHaveBeenCalledWith();
    });

    it('asks nothing without a user', async () => {
      await expect(context(false).getKeysCT()).resolves.toBeUndefined();
      expect(mockGetCTApiKeys).not.toHaveBeenCalled();
    });

    it('passes a refusal through', async () => {
      mockGetCTApiKeys.mockRejectedValue(new Error('Unauthorized'));

      await expect(context().getKeysCT()).rejects.toThrow('Unauthorized');
    });
  });

  describe('deleteChosenKeyCT', () => {
    it('deletes the account key on its own route and reloads the user', async () => {
      mockDeleteCTAccountApiKey.mockResolvedValue(undefined);
      mockGetUser.mockResolvedValue(reloaded);

      await context().deleteChosenKeyCT(accountKey);

      expect(mockDeleteCTAccountApiKey).toHaveBeenCalledWith();
      expect(mockDeleteCTWalletApiKey).not.toHaveBeenCalled();
      expect(mockDeleteCTApiKey).not.toHaveBeenCalled();
      expect(mockDeleteCTAccountApiKey.mock.invocationCallOrder[0]).toBeLessThan(
        mockGetUser.mock.invocationCallOrder[0],
      );
      expect(mockSetUser.mock.calls).toEqual([[reloaded]]);
      expect(mockSetIsUserUpdating.mock.calls).toEqual([[true], [false]]);
    });

    it('deletes the key of the chosen wallet address and reloads the user', async () => {
      mockDeleteCTWalletApiKey.mockResolvedValue(undefined);
      mockGetUser.mockResolvedValue(reloaded);

      await context().deleteChosenKeyCT(walletKey);

      expect(mockDeleteCTWalletApiKey).toHaveBeenCalledWith('0xabc');
      expect(mockDeleteCTAccountApiKey).not.toHaveBeenCalled();
      expect(mockDeleteCTApiKey).not.toHaveBeenCalled();
      expect(mockSetUser.mock.calls).toEqual([[reloaded]]);
      expect(mockSetIsUserUpdating.mock.calls).toEqual([[true], [false]]);
    });

    it('rejects and keeps the user when the delete fails', async () => {
      mockDeleteCTWalletApiKey.mockRejectedValue(new Error('Address not found'));

      await expect(context().deleteChosenKeyCT(walletKey)).rejects.toThrow('Address not found');

      expect(mockGetUser).not.toHaveBeenCalled();
      expect(mockSetUser).not.toHaveBeenCalled();
      expect(mockSetIsUserUpdating.mock.calls).toEqual([[true], [false]]);
    });

    it('resolves when the key is deleted but the reload fails', async () => {
      mockDeleteCTAccountApiKey.mockResolvedValue(undefined);
      mockGetUser.mockRejectedValue(new Error('reload failed'));

      await expect(context().deleteChosenKeyCT(accountKey)).resolves.toBeUndefined();

      expect(mockSetUser).not.toHaveBeenCalled();
      expect(mockSetIsUserUpdating.mock.calls).toEqual([[true], [false]]);
    });

    it('refuses a wallet key without an address and deletes nothing', async () => {
      await expect(context().deleteChosenKeyCT({ type: ApiKeyType.WALLET, key: 'wallet-key' })).rejects.toThrow(
        'Wallet key without an address',
      );

      expect(mockDeleteCTWalletApiKey).not.toHaveBeenCalled();
      expect(mockDeleteCTAccountApiKey).not.toHaveBeenCalled();
      expect(mockSetIsUserUpdating).not.toHaveBeenCalled();
    });

    it.each([undefined, 'Other'])('refuses the key type %p and deletes nothing', async (type) => {
      const key = { ...accountKey, type } as unknown as ApiKeyInfo;

      await expect(context().deleteChosenKeyCT(key)).rejects.toThrow(`Unknown key type: ${type}`);

      expect(mockDeleteCTAccountApiKey).not.toHaveBeenCalled();
      expect(mockDeleteCTWalletApiKey).not.toHaveBeenCalled();
      expect(mockSetIsUserUpdating).not.toHaveBeenCalled();
    });

    it.each([
      ['a sign-out', undefined],
      ['a switch of the session', 'other-token'],
    ])('does not write the reloaded user after %s during the request', async (_, tokenAfter) => {
      mockDeleteCTWalletApiKey.mockImplementation(async () => {
        authToken = tokenAfter;
      });
      mockGetUser.mockResolvedValue(reloaded);

      await expect(context().deleteChosenKeyCT(walletKey)).resolves.toBeUndefined();

      expect(mockDeleteCTWalletApiKey).toHaveBeenCalledWith('0xabc');
      expect(mockSetUser).not.toHaveBeenCalled();
      expect(mockSetIsUserUpdating.mock.calls).toEqual([[true], [false]]);
    });

    it('does not reload under a session that changed during the delete, even when the first one returns', async () => {
      mockDeleteCTWalletApiKey.mockImplementation(async () => {
        authToken = 'other-token';
      });
      mockGetUser.mockImplementation(async () => {
        authToken = 'token';
        return { ...reloaded, mail: 'other@example.com' };
      });

      await expect(context().deleteChosenKeyCT(walletKey)).resolves.toBeUndefined();

      expect(mockGetUser).not.toHaveBeenCalled();
      expect(mockSetUser).not.toHaveBeenCalled();
      expect(mockSetIsUserUpdating.mock.calls).toEqual([[true], [false]]);
    });

    it('does nothing without a user', async () => {
      await expect(context(false).deleteChosenKeyCT(accountKey)).resolves.toBeUndefined();

      expect(mockDeleteCTAccountApiKey).not.toHaveBeenCalled();
      expect(mockSetIsUserUpdating).not.toHaveBeenCalled();
    });
  });
});
