import {
  createContext,
  PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { retryLoad } from '../load-retry';
import {
  ApiKey,
  ApiKeyInfo,
  ApiKeyType,
  PhoneCallTime,
  UpdateUser,
  User,
  UserAddress,
  UserStatus,
} from '../definitions/user';
import { useUser } from '../hooks/user.hook';
import { useApiSession } from '../hooks/api-session.hook';
import { useAuthContext } from './auth.context';
import { Language } from '../definitions/language';
import { Fiat } from '../definitions/fiat';
import { TransactionFilterKey } from '../definitions/transaction';

interface UserInterface {
  user?: User;
  refLink?: string;
  isUserLoading: boolean;
  isUserUpdating: boolean;
  updateMail: (mail: string) => Promise<void>;
  verifyMail: (token: string) => Promise<void>;
  updatePhone: (phone: string) => Promise<void>;
  updateLanguage: (language: Language) => Promise<void>;
  updateCurrency: (currency: Fiat) => Promise<void>;
  hasAddress: boolean;
  hasCustody: boolean;
  userAddresses: UserAddress[];
  custodyAddresses: UserAddress[];
  renameAddress: (address: string, label: string) => Promise<void>;
  changeAddress: (address: string) => Promise<void>;
  reactivateAddress: () => Promise<void>;
  deleteAddress: (address: string) => Promise<void>;
  deleteAccount: () => Promise<void>;
  addSpecialCode: (code: string) => Promise<void>;
  reloadUser: () => Promise<void>;
  filterCT?: TransactionFilterKey[];
  keyCT?: string;
  generateKeyCT: (types?: TransactionFilterKey[]) => Promise<ApiKey | undefined>;
  deleteKeyCT: () => Promise<void>;
  /** Every history key of the account: the account key first, then the key of each wallet address, oldest first. */
  getKeysCT: () => Promise<ApiKeyInfo[] | undefined>;
  /**
   * Deletes exactly the chosen key of `getKeysCT`, then reloads the user if the session is unchanged; a failed reload
   * does not fail the delete.
   */
  deleteChosenKeyCT: (key: ApiKeyInfo) => Promise<void>;
  updateFilterCT: (types?: TransactionFilterKey[]) => Promise<void>;
  updateCallSettings: (preferredPhoneTimes?: PhoneCallTime[], acceptCall?: boolean) => Promise<void>;
}

const UserContext = createContext<UserInterface>(undefined as any);

export function useUserContext(): UserInterface {
  return useContext(UserContext);
}

export function UserContextProvider(props: PropsWithChildren): JSX.Element {
  const { isLoggedIn, updateSession, deleteSession } = useApiSession();
  const { getAuthToken } = useAuthContext();
  const {
    getUser,
    updateUser: updateUserApi,
    updateMail: updateMailApi,
    verifyMail: verifyMailApi,
    addSpecialCode,
    renameUserAddress,
    changeUserAddress,
    reactivateUserAddress,
    deleteUserAddress,
    deleteUserAccount,
    generateCTApiKey,
    deleteCTApiKey,
    getCTApiKeys,
    deleteCTAccountApiKey,
    deleteCTWalletApiKey,
    updateCTApiFilter,
    updateCallSettings: updateCallSettingsApi,
  } = useUser();
  const [user, setUser] = useState<User>();
  const [isUserLoading, setIsUserLoading] = useState<boolean>(false);
  const [isUserUpdating, setIsUserUpdating] = useState<boolean>(false);

  const refCode = user?.activeAddress?.refCode;
  const refLink = refCode && `${process.env.REACT_APP_REF_URL ?? 'https://dfx.swiss/app?code='}${refCode}`;

  // The cancel of the load of the user that is under way, if any: one load at a time.
  const cancelUserLoad = useRef<(() => void) | undefined>(undefined);

  const reloadUser = useCallback(async (): Promise<void> => {
    // An attempt that fails with a network error or a 5xx (a restart of the API) is repeated a bounded number of
    // times; the error that ends the load is logged, and the loading state ends in every case. A user asked for under
    // another session is never written: the current session gets its own attempt.
    cancelUserLoad.current?.();
    setIsUserLoading(true);
    cancelUserLoad.current = retryLoad(getUser, {
      onData: setUser,
      // eslint-disable-next-line no-console
      onError: console.error,
      onEnd: () => setIsUserLoading(false),
      session: getAuthToken,
    });
  }, [getUser, getAuthToken]);

  useEffect(() => {
    if (isLoggedIn) {
      reloadUser();
    } else {
      setUser(undefined);
    }
    // The unmount and the end of the session end the load that is under way.
    return () => cancelUserLoad.current?.();
  }, [isLoggedIn, reloadUser]);

  const updateUser = useCallback(
    async (update: UpdateUser, linkAction?: () => void): Promise<void> => {
      if (!user) return;

      setIsUserUpdating(true);
      return updateUserApi(update, linkAction)
        .then(setUser)
        .finally(() => setIsUserUpdating(false));
    },
    [user, updateUserApi],
  );

  const updateMail = useCallback(
    async (mail: string): Promise<void> => {
      // The endpoint returns an empty body, so the refreshed user has to be fetched. The refresh is
      // best-effort, and keeps the previous object when the address did not move — a change pending
      // mail verification (202) leaves it untouched, and a fresh identity there would re-trigger
      // effects that watch `user` and re-submit endlessly. A cleared state stays cleared: a refresh
      // landing after a logout must not put the signed-out user back.
      setIsUserUpdating(true);
      return updateMailApi(mail)
        .then(() =>
          getUser()
            .then((refreshed) =>
              setUser((prev) => (prev && refreshed && refreshed.mail !== prev.mail ? refreshed : prev)),
            )
            .catch(() => undefined),
        )
        .finally(() => setIsUserUpdating(false));
    },
    [getUser, updateMailApi],
  );

  const verifyMail = useCallback(
    async (token: string): Promise<void> => {
      if (!user) return;

      setIsUserUpdating(true);
      return verifyMailApi(token)
        .then(setUser)
        .finally(() => setIsUserUpdating(false));
    },
    [user, verifyMailApi],
  );

  const updatePhone = useCallback(
    async (phone: string): Promise<void> => {
      return updateUser({ phone });
    },
    [updateUser],
  );

  const updateLanguage = useCallback(
    async (language: Language): Promise<void> => {
      return updateUser({ language });
    },
    [updateUser],
  );

  const updateCurrency = useCallback(
    async (currency: Fiat): Promise<void> => {
      return updateUser({ currency });
    },
    [updateUser],
  );

  const renameAddress = useCallback(
    async (address: string, label: string): Promise<void> => {
      if (!user) return;

      setIsUserUpdating(true);
      return renameUserAddress(address, label)
        .then(setUser)
        .finally(() => setIsUserUpdating(false));
    },
    [user, renameUserAddress],
  );

  const changeAddress = useCallback(
    async (address: string): Promise<void> => {
      if (!user) return;

      setIsUserUpdating(true);
      return changeUserAddress(address)
        .then(({ accessToken }) => updateSession(accessToken))
        .then(() => setUser({ ...user, activeAddress: user.addresses.find((a) => a.address === address) }))
        .finally(() => setIsUserUpdating(false));
    },
    [user, changeUserAddress, updateSession],
  );

  const reactivateAddress = useCallback(async (): Promise<void> => {
    // The signed-in address was deleted. The new token is the one that opens the guarded routes again. A session that
    // was ended or switched while the request ran stays as it is, and so does the user that belongs to it.
    const token = getAuthToken();

    setIsUserUpdating(true);
    try {
      const { accessToken } = await reactivateUserAddress();
      if (getAuthToken() !== token) return;

      updateSession(accessToken);
      try {
        const reloaded = await getUser();
        if (getAuthToken() === accessToken) setUser(reloaded);
      } catch (error) {
        // The address is active again even though the reload failed. Keeping the deleted status would offer a
        // reactivation the API now refuses.
        if (getAuthToken() === accessToken) {
          setUser((prev) =>
            prev?.activeAddress
              ? { ...prev, activeAddress: { ...prev.activeAddress, status: UserStatus.ACTIVE } }
              : prev,
          );
        }
        throw error;
      }
    } finally {
      setIsUserUpdating(false);
    }
  }, [getAuthToken, reactivateUserAddress, updateSession, getUser]);

  const deleteAddress = useCallback(
    async (address: string): Promise<void> => {
      if (!user) return;

      const requiresFallback = address === user.activeAddress?.address;
      const fallbackAddress =
        requiresFallback && user.addresses.length > 1
          ? user.addresses.find((a) => a.address !== address)?.address
          : undefined;

      return deleteUserAddress(address).then(() => {
        if (requiresFallback) {
          fallbackAddress ? changeAddress(fallbackAddress) : deleteSession();
        } else {
          reloadUser();
        }
      });
    },
    [user, deleteUserAddress, changeAddress, deleteSession, reloadUser],
  );

  const deleteAccount = useCallback(async (): Promise<void> => {
    if (!user) return;

    return deleteUserAccount().then(deleteSession);
  }, [user, deleteUserAccount, deleteSession]);

  const generateKeyCT = useCallback(
    async (types?: TransactionFilterKey[]): Promise<ApiKey | undefined> => {
      if (!user) return;

      setIsUserUpdating(true);
      try {
        const key = await generateCTApiKey(types);
        await getUser().then(setUser);
        return key;
      } finally {
        setIsUserUpdating(false);
      }
    },
    [user, generateCTApiKey, getUser],
  );

  const deleteKeyCT = useCallback(async (): Promise<void> => {
    if (!user) return;

    setIsUserUpdating(true);
    deleteCTApiKey()
      .then(() => getUser().then(setUser))
      .finally(() => setIsUserUpdating(false));
  }, [user, deleteCTApiKey, getUser]);

  const getKeysCT = useCallback(async (): Promise<ApiKeyInfo[] | undefined> => {
    if (!user) return;

    return getCTApiKeys();
  }, [user, getCTApiKeys]);

  const deleteChosenKeyCT = useCallback(
    async (key: ApiKeyInfo): Promise<void> => {
      if (!user) return;
      let deleteKey: () => Promise<void>;
      switch (key.type) {
        case ApiKeyType.ACCOUNT:
          deleteKey = () => deleteCTAccountApiKey();
          break;
        case ApiKeyType.WALLET: {
          const address = key.address;
          if (!address) throw new Error('Wallet key without an address');
          deleteKey = () => deleteCTWalletApiKey(address);
          break;
        }
        default:
          throw new Error(`Unknown key type: ${key.type}`);
      }

      // A reload that lands after a sign-out or a switch of the session must not write this user into it.
      const token = getAuthToken();

      setIsUserUpdating(true);
      try {
        await deleteKey();
        // A reload under another session would fetch that session's user.
        if (getAuthToken() !== token) return;
        // The key is deleted. The reload replaces the user, from which keyCT and filterCT are read; a failed reload does
        // not fail the delete.
        await getUser()
          .then((reloaded) => {
            if (getAuthToken() === token) setUser(reloaded);
          })
          .catch(() => undefined);
      } finally {
        setIsUserUpdating(false);
      }
    },
    [user, getAuthToken, deleteCTAccountApiKey, deleteCTWalletApiKey, getUser],
  );

  const updateFilterCT = useCallback(
    async (types?: TransactionFilterKey[]): Promise<void> => {
      if (!user) return;

      setIsUserUpdating(true);
      updateCTApiFilter(types)
        .then(() => getUser().then(setUser))
        .finally(() => setIsUserUpdating(false));
    },
    [user, updateCTApiFilter, getUser],
  );

  const updateCallSettings = useCallback(
    async (preferredPhoneTimes?: PhoneCallTime[], acceptCall?: boolean): Promise<void> => {
      if (!user) return;

      setIsUserUpdating(true);
      return updateCallSettingsApi(preferredPhoneTimes, acceptCall)
        .then(setUser)
        .finally(() => setIsUserUpdating(false));
    },
    [user, updateCallSettingsApi],
  );

  const context: UserInterface = useMemo(() => {
    const userAddresses = user?.addresses.filter((a) => !a.isCustody) ?? [];
    const custodyAddresses = user?.addresses.filter((a) => a.isCustody) ?? [];

    return {
      user,
      refLink,
      isUserLoading,
      isUserUpdating,
      updateMail,
      verifyMail,
      updatePhone,
      updateLanguage,
      updateCurrency,
      hasAddress: !!user?.addresses.length,
      hasCustody: !!custodyAddresses.length,
      userAddresses,
      custodyAddresses,
      renameAddress,
      changeAddress,
      reactivateAddress,
      deleteAddress,
      deleteAccount,
      addSpecialCode,
      reloadUser,
      filterCT: user?.apiFilterCT ?? user?.activeAddress?.apiFilterCT,
      keyCT: user?.apiKeyCT ?? user?.activeAddress?.apiKeyCT,
      generateKeyCT,
      deleteKeyCT,
      getKeysCT,
      deleteChosenKeyCT,
      updateFilterCT,
      updateCallSettings,
    };
  }, [
    user,
    refLink,
    isUserLoading,
    isUserUpdating,
    updateMail,
    verifyMail,
    updatePhone,
    updateLanguage,
    updateCurrency,
    renameAddress,
    changeAddress,
    reactivateAddress,
    deleteAddress,
    deleteAccount,
    addSpecialCode,
    reloadUser,
    generateKeyCT,
    deleteKeyCT,
    getKeysCT,
    deleteChosenKeyCT,
    updateFilterCT,
    updateCallSettings,
  ]);

  return <UserContext.Provider value={context}>{props.children}</UserContext.Provider>;
}
