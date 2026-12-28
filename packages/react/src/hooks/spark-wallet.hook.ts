import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { SparkWalletSession } from '../definitions/spark-wallet';
import type { WalletSparkAmountFiat } from '../definitions/wallet-api';
import { SparkWalletState, SparkWalletStore } from '../spark-wallet/spark-wallet.store';
import { useWalletApi } from './wallet-api.hook';

export interface UseSparkWalletOptions {
  /** The wallet session of the passkey login, for the destination check (`POST wallet/destination`). */
  sessionToken?: string;
  /** The blockchain id of the Bitcoin routes for the destination check; wallet-api's default is `Bitcoin`. */
  blockchain?: string;
  /** How often balance and payments are read again while the session runs; 0 switches it off. */
  refreshMs?: number;
  /** How many payments are read. */
  paymentsLimit?: number;
}

/**
 * What a Spark wallet screen shows and does. The state: `session` (status and stop reason), `balance` (sats and how
 * fresh they are), `payments`, `sends` (the open and recently ended sends wallet-api lists), `receiving`,
 * `destination` and `sending`. The actions change that state; none of them throws, a failure is a state with a `code` the
 * app translates.
 */
export interface SparkWalletInterface extends SparkWalletState {
  /** Reads balance, payments (everything the list shows so far) and sends again. */
  refresh: () => Promise<void>;
  /**
   * Reads the next page of `payments` (older payments) and appends it; does nothing while `payments.hasMore` is
   * false or a read of the list is on its way (`payments.loading`, `payments.loadingMore`).
   */
  loadMorePayments: () => Promise<void>;
  /**
   * Asks for a BOLT11 invoice or the Spark address; `receiving` goes `pending`, then `ready` or `failed`. The amount of
   * an invoice is in sats (a number) or in fiat (`{ amount, currency }`, converted by wallet-api, checked on the device).
   */
  receive: (
    method: 'bolt11' | 'sparkAddress',
    amount?: number | WalletSparkAmountFiat,
    description?: string,
  ) => Promise<void>;
  resetReceive: () => void;
  /** Asks wallet-api what a scanned, pasted or typed text is; `destination` goes `checking`, then `ready` or `failed`. */
  checkDestination: (input: string) => Promise<void>;
  resetDestination: () => void;
  /**
   * Starts a payment: `sending` goes `checking`, `preparing`, `confirming` (show `prepared`, then `confirmSend`,
   * `declineSend` or `renewSend`), `verifying` (wallet-api checks the passkey confirmation, only while its
   * `transactionPasskeyConfirmation` is on), `signing`, `following`, and ends `done` (with the final status) or
   * `failed`.
   */
  send: SparkWalletStore['send'];
  /**
   * Pays the destination `checkDestination` classified, with the amount its answer fixes (`amountSource`) or the one
   * the user entered.
   */
  sendDestination: SparkWalletStore['sendDestination'];
  /** Goes on with a send of `sends.open` after a reload: follows a signed one, takes an unsigned one up again. */
  resumeSend: (sendId: string) => Promise<void>;
  /** The user declines a prepared send of `sends.open`. */
  declineOpenSend: (sendId: string) => Promise<void>;
  /**
   * The user's yes while `confirming`. Call it synchronously in the handler of the confirming click: while
   * `sending.passkeyRequired`, the passkey prompt is open when it returns.
   */
  confirmSend: () => void;
  /** While `confirming`: the user declines; `sending` ends `failed` with `spark-send-declined` once it is closed. */
  declineSend: () => void;
  /**
   * The user cancels the send before their yes, while `checking`, `preparing` or `confirming`: `sending` is `idle` at
   * once, nothing is confirmed or signed, and the session closes the send as `user-declined` as soon as wallet-api has
   * prepared it. From `confirmSend` on it does nothing.
   */
  cancelSend: () => void;
  /** While `confirming`: asks for a current package; it is shown and confirmed again. */
  renewSend: () => void;
  /** Repeats a failed send as the same payment intent (same request id), so it is never stored twice. */
  retrySend: () => Promise<void>;
  /** Follows a send by its id to its end, for example after a reload. */
  followSend: (sendId: string) => Promise<void>;
  resetSend: () => void;
}

/**
 * The Spark wallet of a screen. `session` is the device's Spark session, any object of the shape
 * `SparkWalletSession` (`SparkDeviceSession` of `@dfx.swiss/wallet` is one): the app creates and connects it, and
 * this package neither imports that package nor the Breez SDK. While the component is mounted the hook follows the
 * session and keeps balance and payments current; when it unmounts it stops both, declines a send that still waits
 * for the user and cancels one the user has not said yes to (`cancelSend`). The session itself is not disconnected: it
 * belongs to the app.
 *
 * To share one wallet state between screens, use `SparkWalletContextProvider` and `useSparkWalletContext`.
 */
export function useSparkWallet(
  session: SparkWalletSession | undefined,
  options: UseSparkWalletOptions,
): SparkWalletInterface {
  const { sessionToken, blockchain, refreshMs, paymentsLimit } = options;
  const { checkDestination } = useWalletApi(sessionToken);
  // The store lives as long as the session; a new wallet token must not restart it.
  const check = useRef(checkDestination);
  check.current = checkDestination;

  const store = useMemo(
    () =>
      new SparkWalletStore({
        session,
        checkDestination: (request) => check.current(request),
        blockchain,
        refreshMs,
        paymentsLimit,
      }),
    [session, blockchain, refreshMs, paymentsLimit],
  );

  useEffect(() => {
    store.start();
    return () => store.dispose();
  }, [store]);

  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  return useMemo(
    () => ({
      ...state,
      refresh: store.refresh,
      loadMorePayments: store.loadMorePayments,
      receive: store.receive,
      resetReceive: store.resetReceive,
      checkDestination: store.checkDestination,
      resetDestination: store.resetDestination,
      send: store.send,
      sendDestination: store.sendDestination,
      resumeSend: store.resumeSend,
      declineOpenSend: store.declineOpenSend,
      confirmSend: store.confirmSend,
      declineSend: store.declineSend,
      cancelSend: store.cancelSend,
      renewSend: store.renewSend,
      retrySend: store.retrySend,
      followSend: store.followSend,
      resetSend: store.resetSend,
    }),
    [state, store],
  );
}
