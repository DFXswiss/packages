import {
  createContext,
  PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type JSX,
} from 'react';
import { CreateBankAccount, UpdateBankAccount, useBankAccount } from '../hooks/bank-account.hook';
import { BankAccount } from '../definitions/bank-account';
import { useApiSession } from '../hooks/api-session.hook';
import { ApiError } from '../definitions/error';
import { retryLoad } from '../load-retry';
import { useAuthContext } from './auth.context';

interface BankAccountInterface {
  bankAccounts?: BankAccount[];
  isLoading: boolean;
  error?: string;
  createAccount: (newAccount: CreateBankAccount) => Promise<BankAccount>;
  updateAccount: (id: number, changedAccount: UpdateBankAccount) => Promise<BankAccount>;
}

const BankAccountContext = createContext<BankAccountInterface>(undefined as any);

export function useBankAccountContext(): BankAccountInterface {
  return useContext(BankAccountContext);
}

export function BankAccountContextProvider(props: PropsWithChildren): JSX.Element {
  const { isLoggedIn } = useApiSession();
  const { getAuthToken } = useAuthContext();
  const { getAccounts, createAccount, updateAccount } = useBankAccount();

  const [bankAccounts, setBankAccounts] = useState<BankAccount[]>();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string>();

  const updateLocal = useCallback((account: BankAccount, accounts?: BankAccount[]): BankAccount[] | undefined => {
    const index = accounts?.findIndex((b) => b.id === account.id);
    if (!accounts || index === undefined || index === -1) return undefined;

    if (account.active === false) {
      return accounts?.filter((b) => b.id !== account.id);
    }

    if (account.default) {
      accounts?.forEach((a) => {
        if (a.id !== account.id) {
          a.default = false;
        }
      });
    }

    accounts[index] = account;
    return accounts;
  }, []);

  useEffect(() => {
    if (!isLoggedIn) return;

    // An attempt that fails with a network error or a 5xx (a restart of the API) is repeated a bounded number of
    // times; the error that ends the load is the context's error. The unmount and the end of the session end the load,
    // and accounts asked for under another session are never written.
    setIsLoading(true);
    return retryLoad(getAccounts, {
      onData: (accounts) => setBankAccounts(accounts.filter((a) => a.active)),
      onError: (e) => {
        setError((e as ApiError).message);
        setBankAccounts(undefined);
      },
      onEnd: () => setIsLoading(false),
      session: getAuthToken,
    });
  }, [isLoggedIn, getAccounts, getAuthToken]);

  const addNewAccount = useCallback(
    async (newAccount: CreateBankAccount): Promise<BankAccount> => {
      setIsLoading(true);
      return createAccount(newAccount)
        .then((b) => {
          setBankAccounts((accounts) => {
            const exists = accounts?.some((a) => a.active && a.id === b.id);
            return exists ? accounts : (accounts ?? []).concat(b);
          });
          return b;
        })
        .finally(() => setIsLoading(false));
    },
    [createAccount],
  );

  const updateExistingAccount = useCallback(
    async (id: number, changedAccount: UpdateBankAccount): Promise<BankAccount> => {
      setIsLoading(true);
      return updateAccount(id, changedAccount)
        .then((b) => {
          setBankAccounts((accounts) => updateLocal(b, accounts));
          return b;
        })
        .finally(() => setIsLoading(false));
    },
    [updateAccount, updateLocal],
  );

  const context: BankAccountInterface = useMemo(
    () => ({
      bankAccounts,
      isLoading,
      error,
      createAccount: addNewAccount,
      updateAccount: updateExistingAccount,
    }),
    [bankAccounts, isLoading, error, addNewAccount, updateExistingAccount],
  );

  return <BankAccountContext.Provider value={context}>{props.children}</BankAccountContext.Provider>;
}
