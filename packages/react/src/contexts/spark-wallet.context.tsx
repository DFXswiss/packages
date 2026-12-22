import { createContext, PropsWithChildren, useContext, type JSX } from 'react';
import type { SparkWalletSession } from '../definitions/spark-wallet';
import { SparkWalletInterface, UseSparkWalletOptions, useSparkWallet } from '../hooks/spark-wallet.hook';

export interface SparkWalletContextProviderProps extends UseSparkWalletOptions {
  /** The device's Spark session (`SparkWalletSession`), created and connected by the app; absent while locked. */
  session?: SparkWalletSession;
}

const SparkWalletContext = createContext<SparkWalletInterface>(undefined as any);

/** The Spark wallet of the nearest `SparkWalletContextProvider`. */
export function useSparkWalletContext(): SparkWalletInterface {
  return useContext(SparkWalletContext);
}

/**
 * One Spark wallet state for every screen below it (`useSparkWallet` once, shared through the context). It needs the
 * providers `useWalletApi` needs (`AuthContextProvider`).
 */
export function SparkWalletContextProvider(props: PropsWithChildren<SparkWalletContextProviderProps>): JSX.Element {
  const { session, children, ...options } = props;
  const wallet = useSparkWallet(session, options);

  return <SparkWalletContext.Provider value={wallet}>{children}</SparkWalletContext.Provider>;
}
