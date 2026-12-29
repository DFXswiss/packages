import type {
  SparkWalletPreparedSend,
  SparkWalletSendDecision,
  SparkWalletSendRequest,
  SparkWalletSendResult,
  SparkWalletSendStage,
  SparkWalletSession,
  SparkWalletSessionState,
  SparkWalletSessionStatus,
  SparkWalletStopReason,
  WalletPaymentApproval,
} from '../definitions/spark-wallet';
import { sparkSendRequestOfDestination, sparkSendRequestOfSend, sparkSendResume } from '../definitions/spark-wallet';
import type {
  WalletDestination,
  WalletDestinationRequest,
  WalletSparkAmountFiat,
  WalletSparkBalanceFiat,
  WalletSparkCreateReceiveRequest,
  WalletSparkPayment,
  WalletSparkReceive,
  WalletSparkSend,
} from '../definitions/wallet-api';

/** How often balance and payments are read again while the session runs. */
export const SPARK_WALLET_REFRESH_MS = 15_000;
/** How many payments a refresh reads. */
export const SPARK_WALLET_PAYMENTS_LIMIT = 20;

export interface SparkWalletStoreOptions {
  /**
   * The Spark session of the device, for example `SparkDeviceSession` of `@dfx.swiss/wallet`. This package never
   * imports that package: any object of this shape serves. Without one every action ends `failed` with
   * `spark-session-missing`.
   */
  session?: SparkWalletSession;
  /** `checkDestination` of `useWalletApi`: `POST wallet/destination`. */
  checkDestination: (request: WalletDestinationRequest) => Promise<WalletDestination>;
  /** The blockchain id of the Bitcoin routes for the destination check; wallet-api's default is `Bitcoin`. */
  blockchain?: string;
  /** Default {@link SPARK_WALLET_REFRESH_MS}; 0 switches the periodic refresh off. */
  refreshMs?: number;
  /** Default {@link SPARK_WALLET_PAYMENTS_LIMIT}. */
  paymentsLimit?: number;
  now?: () => number;
}

export interface SparkWalletSessionView {
  status: SparkWalletSessionStatus;
  /** Failed rounds in a row while `retrying`. */
  attempt: number;
  /** Why the session stopped for good, while `stopped`. */
  stopReason?: SparkWalletStopReason;
}

export interface SparkWalletBalance {
  sats: number | null;
  /**
   * The value of `sats` in CHF, EUR and USD as wallet-api computed it (`wallet.balanceFiat`), passed through: decimal
   * strings with two places, `null` for a currency without a current price. `null` while no balance is synced or
   * wallet-api does not answer it. Nothing is converted here.
   */
  fiat: WalletSparkBalanceFiat | null;
  /** The wallet's status at wallet-api, for example `idle` or `syncing`. */
  walletStatus: string | null;
  walletErrorCode: string | null;
  /** When the sync service last synchronised the wallet (ISO 8601): how fresh `sats` is at the source. */
  syncedAt: string | null;
  /** When this screen last read it (milliseconds since the epoch). */
  loadedAt: number | null;
  loading: boolean;
  /** The code of the last read that failed; the values above are then those of the read before. */
  errorCode?: string;
}

/**
 * The history list of the wallet: the payments of `GET wallet/spark/payments`, newest first, each exactly as
 * wallet-api answers it (`WalletSparkPayment`); nothing is computed here. `items` holds the pages read so far.
 * `hasMore`: the last page was full, so `loadMorePayments()` may bring older payments. `loadingMore`: that read is on
 * its way. A refresh (periodic, after a send ended, after a receive was paid) reads everything shown so far again, so
 * a new payment appears at the top and a pending one gets its final status.
 */
export interface SparkWalletPaymentsView {
  items: WalletSparkPayment[];
  hasMore: boolean;
  loadedAt: number | null;
  loading: boolean;
  loadingMore: boolean;
  /** The code of the last read that failed; `items` are then those of the read before. */
  errorCode?: string;
}

/** wallet-api's largest page of `GET wallet/spark/payments`. */
export const SPARK_WALLET_PAYMENTS_MAX_LIMIT = 100;
/** wallet-api's largest offset of `GET wallet/spark/payments`: older payments cannot be paged to. */
export const SPARK_WALLET_PAYMENTS_MAX_OFFSET = 10_000;

/** Why something failed, for the app to translate: `code` is a machine-readable code, never a sentence. */
export interface SparkWalletFailure {
  code: string;
  /** For `spark-send-mismatch`: which part of the prepared send did not match. */
  detail?: string;
  /** wallet-api's sentence for the user, where it sends one. */
  userMessage?: string;
  /** wallet-api's hint whether the same request can succeed when it is sent again. */
  retryable?: boolean;
  /** For `spark-send-open` and `SparkInvoiceSendOpen`: the send that is on its way; follow it with `followSend`. */
  openSendId?: string;
}

/**
 * A receive. While `ready`, a BOLT11 receive is followed until it is paid: `paid` is `false` and turns `true` with
 * `paidAt` and `paymentId` (the payment in `payments`) once wallet-api has stored the payment; balance and payments
 * are then read again. `invoiceExpiresAt` is when the invoice runs out, `expired` turns true once it did unpaid. For
 * a Spark address, and for a wallet-api that does not answer it, `paid` is `null` and nothing is followed.
 * `followErrorCode` names a read that failed for good; the payment request itself stays valid.
 */
export type SparkWalletReceiving =
  | { status: 'idle' }
  | { status: 'pending'; request: WalletSparkCreateReceiveRequest }
  | {
      status: 'ready';
      request: WalletSparkCreateReceiveRequest;
      receive: WalletSparkReceive;
      paymentRequest: string;
      paid: boolean | null;
      paidAt: string | null;
      paymentId: string | null;
      invoiceExpiresAt: string | null;
      expired: boolean;
      followErrorCode?: string;
    }
  | ({ status: 'failed'; request: WalletSparkCreateReceiveRequest } & SparkWalletFailure);

export type SparkWalletDestinationCheck =
  | { status: 'idle' }
  | { status: 'checking'; input: string }
  | { status: 'ready'; input: string; destination: WalletDestination }
  | ({ status: 'failed'; input: string } & SparkWalletFailure);

/**
 * Where a send stands. `confirming` carries what the user must be shown (sats, fee, and for an amount in fiat the fiat
 * amount and the price) and `passkeyRequired`: whether `confirmSend()` opens the passkey prompt (wallet-api's feature
 * `transactionPasskeyConfirmation`). The device signs exactly these sats after `confirmSend()`, which must be called in the handler of
 * the confirming click itself. `verifying` is that prompt, between the confirmation and the signature; it does not
 * occur while the feature is off. When `prepared.swapSats` is a number, the payment needs a leaf swap first: the
 * screen must also show that value and that the user trusts the service provider with up to it in this payment;
 * after `confirmSend()` the stage is `swapping` while the swap runs, and the package that follows is signed without a
 * second question. A swap the device does not allow fails with the code `spark-swap-too-large` before the user is
 * asked, a package after the swap that is not the confirmed payment with `spark-swap-changed`. `done` carries the final status: `result.outcome` `unknown` or `pending` must not be
 * paid again (`result.mayPayAgain`).
 */
export type SparkWalletSending =
  | { stage: 'idle' }
  | {
      stage: 'checking' | 'preparing' | 'verifying' | 'swapping' | 'signing' | 'following';
      request?: SparkWalletSendRequest;
      clientRequestId?: string;
      sendId?: string;
    }
  | {
      stage: 'confirming';
      request: SparkWalletSendRequest;
      clientRequestId: string;
      sendId: string;
      prepared: SparkWalletPreparedSend;
      passkeyRequired: boolean;
    }
  | {
      stage: 'done';
      request?: SparkWalletSendRequest;
      clientRequestId?: string;
      sendId: string;
      result: SparkWalletSendResult;
    }
  | ({
      stage: 'failed';
      request?: SparkWalletSendRequest;
      clientRequestId?: string;
      sendId?: string;
    } & SparkWalletFailure);

/**
 * The sends wallet-api lists for the account (`GET wallet/spark/sends`), read when the screen starts, whenever the
 * session starts to run and with every refresh. `open`: not final; go on with each by `sparkSendResume(send)`
 * (`resumeSend`, `declineOpenSend`). `recent`: became final in the last 24 hours. This list, not a storage of the
 * app, is the source of truth for an unfinished payment.
 */
export interface SparkWalletSendsView {
  open: WalletSparkSend[];
  recent: WalletSparkSend[];
  loadedAt: number | null;
  loading: boolean;
  /** The code of the last read or decline that failed; the lists are then those of the read before. */
  errorCode?: string;
}

export interface SparkWalletState {
  session: SparkWalletSessionView;
  balance: SparkWalletBalance;
  payments: SparkWalletPaymentsView;
  sends: SparkWalletSendsView;
  receiving: SparkWalletReceiving;
  destination: SparkWalletDestinationCheck;
  sending: SparkWalletSending;
}

const NO_SESSION = 'spark-session-missing';

const STAGES: Readonly<
  Record<
    Exclude<SparkWalletSendStage, 'confirming'>,
    'checking' | 'preparing' | 'verifying' | 'swapping' | 'signing' | 'following'
  >
> = {
  creating: 'checking',
  preparing: 'preparing',
  verifying: 'verifying',
  swapping: 'swapping',
  signing: 'signing',
  following: 'following',
};

function sessionView(state: SparkWalletSessionState): SparkWalletSessionView {
  return { status: state.status, attempt: state.attempt, ...(state.error ? { stopReason: state.error } : {}) };
}

/** The errors whose `sendId` is a send that is on its way and can be followed. */
const OPEN_SEND_CODES: readonly string[] = ['spark-send-open', 'SparkInvoiceSendOpen'];

/** What the app can show of an error: its code and, where wallet-api or the device names them, the details. */
function failureOf(error: unknown): SparkWalletFailure {
  const fields = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>;
  const { code, mismatch, userMessage, retryable, sendId } = fields;
  return {
    code: typeof code === 'string' && code ? code : 'unknown',
    ...(typeof mismatch === 'string' ? { detail: mismatch } : {}),
    ...(typeof userMessage === 'string' ? { userMessage } : {}),
    ...(typeof retryable === 'boolean' ? { retryable } : {}),
    // Only the two errors that name a send on its way; other errors carry the id of their own, closed send.
    ...(typeof sendId === 'string' && OPEN_SEND_CODES.includes(code as string) ? { openSendId: sendId } : {}),
  };
}

/** One send of this screen, from `send` until its call of the session ends. */
interface SendRun {
  /** The user cancelled it before their yes: its call only closes it now, and nothing of it reaches the state. */
  cancelled: boolean;
  /** The user said yes in it: from then on a cancel has no effect. */
  yes: boolean;
  /** Answers the confirmation the session waits for, while the send is `confirming`. */
  decide?: (decision: SparkWalletSendDecision) => void;
  /** The approval of the send that is `confirming`: its `approve()` is called in the confirming click. */
  approval?: WalletPaymentApproval;
}

/** The stages in which `cancelSend` cancels a send: before the user's yes. */
const CANCELLABLE: readonly string[] = ['checking', 'preparing', 'confirming'];

type Settled<T> = { value: T } | { error: unknown };

function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

/**
 * The state of a Spark wallet screen, apart from React: session status, balance, payments, one receive, one
 * destination check and one send at a time. `useSparkWallet` binds it to a component; it can be used without React
 * as well (`subscribe`, `getSnapshot`). It changes state only between `start()` and `dispose()`.
 */
export class SparkWalletStore {
  private state: SparkWalletState;
  private readonly listeners = new Set<() => void>();
  private active = false;
  private unsubscribe?: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private refreshRun = 0;
  private receiveRun = 0;
  private destinationRun = 0;
  /** The send the state shows, while its call of the session runs; a cancelled one is no longer it. */
  private run?: SendRun;
  private readonly now: () => number;

  constructor(private readonly options: SparkWalletStoreOptions) {
    this.now = options.now ?? Date.now;
    this.state = {
      session: options.session ? sessionView(options.session.sessionState) : { status: 'idle', attempt: 0 },
      balance: {
        sats: null,
        fiat: null,
        walletStatus: null,
        walletErrorCode: null,
        syncedAt: null,
        loadedAt: null,
        loading: false,
      },
      payments: { items: [], hasMore: false, loadedAt: null, loading: false, loadingMore: false },
      sends: { open: [], recent: [], loadedAt: null, loading: false },
      receiving: { status: 'idle' },
      destination: { status: 'idle' },
      sending: { stage: 'idle' },
    };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): SparkWalletState => this.state;

  /** Follows the session, reads balance and payments, and reads them again while the session runs. */
  start(): void {
    if (this.active) return;
    this.active = true;
    const { session } = this.options;
    if (!session) return;
    this.set({ session: sessionView(session.sessionState) });
    this.unsubscribe = session.on('state', (state) => {
      const before = this.state.session.status;
      this.set({ session: sessionView(state) });
      // The wallet may have changed while the session did not run.
      if (state.status === 'running' && before !== 'running') void this.refresh();
    });
    const refreshMs = this.options.refreshMs ?? SPARK_WALLET_REFRESH_MS;
    if (refreshMs > 0) {
      this.timer = setInterval(() => {
        if (this.state.session.status === 'running') void this.refresh();
      }, refreshMs);
    }
    void this.refresh();
  }

  /**
   * Stops everything of this screen: the session listener, the periodic refresh, and a send that waits for the user,
   * which is declined (nothing is signed for a screen that is gone). A send the user has not said yes to yet
   * (`checking`, `preparing`, `confirming`) is cancelled as by `cancelSend`: the session closes it once it is
   * prepared. A send after the yes is left to the session, which follows it. The session itself belongs to the app
   * and keeps running. Results that arrive later change nothing.
   */
  dispose(): void {
    if (this.run && !this.run.yes) this.run.cancelled = true;
    this.answer(false);
    // The cancelled send is detached as by `cancelSend`, so a store started again is free for the next payment.
    if (this.run?.cancelled) {
      this.run = undefined;
      this.set({ sending: { stage: 'idle' } });
    }
    this.active = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private pageSize(): number {
    const size = this.options.paymentsLimit ?? SPARK_WALLET_PAYMENTS_LIMIT;
    return Math.min(Math.max(1, Math.floor(size)), SPARK_WALLET_PAYMENTS_MAX_LIMIT);
  }

  /**
   * Reads `count` payments from `offset` on, in pages wallet-api takes (at most 100 each, offsets up to 10000), and
   * answers them in wallet-api's order. `hasMore`: the last page read was full and a further page can be asked for.
   */
  private async readPayments(
    session: SparkWalletSession,
    offset: number,
    count: number,
  ): Promise<{ items: WalletSparkPayment[]; hasMore: boolean }> {
    const items: WalletSparkPayment[] = [];
    let full = true;
    while (full && items.length < count && offset + items.length <= SPARK_WALLET_PAYMENTS_MAX_OFFSET) {
      const limit = Math.min(count - items.length, SPARK_WALLET_PAYMENTS_MAX_LIMIT);
      const page = (await session.payments({ offset: offset + items.length, limit })).payments;
      items.push(...page);
      full = page.length >= limit;
    }
    return { items, hasMore: full && offset + items.length <= SPARK_WALLET_PAYMENTS_MAX_OFFSET };
  }

  /**
   * Reads the next page of the history list (older payments) and appends it; does nothing while there is none
   * (`payments.hasMore` false) or a read of the list is on its way. A payment the list already shows is not added a
   * second time (a new payment at the top moves the pages by one). A read that fails keeps the list and names its
   * code.
   */
  readonly loadMorePayments = async (): Promise<void> => {
    const { session } = this.options;
    const before = this.state.payments;
    if (!session || !this.active || !before.hasMore || before.loading || before.loadingMore) return;
    const run = this.refreshRun;
    const { errorCode: _cleared, ...shown } = before;
    this.set({ payments: { ...shown, loadingMore: true } });
    const outcome = await settle(this.readPayments(session, before.items.length, this.pageSize()));
    // A refresh that started meanwhile reads the whole list again; its answer counts.
    if (run !== this.refreshRun) return;
    if ('error' in outcome) {
      return this.set({
        payments: { ...this.state.payments, loadingMore: false, errorCode: failureOf(outcome.error).code },
      });
    }
    const known = new Set(before.items.map((payment) => payment.id));
    this.set({
      payments: {
        ...shown,
        items: [...before.items, ...outcome.value.items.filter((payment) => !known.has(payment.id))],
        hasMore: outcome.value.hasMore,
        loadingMore: false,
      },
    });
  };

  /**
   * Reads balance, payments and the list of sends again. A read that fails keeps the values of the read before and
   * names its code.
   */
  readonly refresh = async (): Promise<void> => {
    const { session } = this.options;
    if (!session || !this.active) return;
    const run = ++this.refreshRun;
    this.set({
      balance: { ...this.state.balance, loading: true },
      payments: { ...this.state.payments, loading: true },
      sends: { ...this.state.sends, loading: true },
    });
    const [state, payments, sends] = await Promise.all([
      settle(session.state()),
      // Everything the list shows so far is read again, at least one page.
      settle(this.readPayments(session, 0, Math.max(this.pageSize(), this.state.payments.items.length))),
      settle(session.sends()),
    ]);
    if (run !== this.refreshRun) return;
    const loadedAt = (this.options.now ?? Date.now)();
    this.set({
      balance:
        'value' in state
          ? {
              sats: state.value.wallet.balanceSats,
              fiat: state.value.wallet.balanceFiat ?? null,
              walletStatus: state.value.wallet.status,
              walletErrorCode: state.value.wallet.errorCode,
              syncedAt: state.value.wallet.syncedAt,
              loadedAt,
              loading: false,
            }
          : { ...this.state.balance, loading: false, errorCode: failureOf(state.error).code },
      payments:
        'value' in payments
          ? { ...payments.value, loadedAt, loading: false, loadingMore: false }
          : { ...this.state.payments, loading: false, loadingMore: false, errorCode: failureOf(payments.error).code },
      sends:
        'value' in sends
          ? {
              open: sends.value.sends.filter((send) => sparkSendResume(send) !== 'final'),
              recent: sends.value.sends.filter((send) => sparkSendResume(send) === 'final'),
              loadedAt,
              loading: false,
            }
          : { ...this.state.sends, loading: false, errorCode: failureOf(sends.error).code },
    });
  };

  /**
   * Asks for a payment request: a BOLT11 invoice or the Spark address. `amount` is the invoice's amount in sats (a
   * number) or in fiat (`{ amount, currency }`, which wallet-api converts and the device checks); none asks for an
   * invoice without an amount. The newest call wins.
   */
  readonly receive = async (
    method: WalletSparkCreateReceiveRequest['method'],
    amount?: number | WalletSparkAmountFiat,
    description?: string,
  ): Promise<void> => {
    const request: WalletSparkCreateReceiveRequest = {
      method,
      ...(amount === undefined ? {} : typeof amount === 'number' ? { amountSats: amount } : { amountFiat: amount }),
      ...(description === undefined ? {} : { description }),
    };
    const run = ++this.receiveRun;
    const { session } = this.options;
    if (!session) return this.set({ receiving: { status: 'failed', request, code: NO_SESSION } });
    this.set({ receiving: { status: 'pending', request } });
    const outcome = await settle(session.receive(request));
    if (run !== this.receiveRun) return;
    if ('error' in outcome) return this.set({ receiving: { status: 'failed', request, ...failureOf(outcome.error) } });
    const receive = outcome.value;
    if (typeof receive.paymentRequest !== 'string') {
      this.set({ receiving: { status: 'failed', request, code: 'spark-receive-failed' } });
    } else {
      const { paymentRequest } = receive;
      const show = (current: WalletSparkReceive, more: { expired?: boolean; followErrorCode?: string } = {}) => {
        // A newer receive, a reset or a screen that is gone: the answer of this one changes nothing.
        if (run !== this.receiveRun) return;
        this.set({
          receiving: {
            status: 'ready',
            request,
            receive: current,
            paymentRequest,
            paid: current.paid ?? null,
            paidAt: current.paidAt ?? null,
            paymentId: current.paymentId ?? null,
            invoiceExpiresAt: current.invoiceExpiresAt ?? null,
            expired: more.expired === true,
            ...(more.followErrorCode ? { followErrorCode: more.followErrorCode } : {}),
          },
        });
      };
      show(receive);
      // An invoice is followed until it is paid or has expired; a Spark address is not paid once.
      if (receive.paid === false) {
        let last = receive;
        void settle(
          session.followReceive(receive.id, {
            stopped: () => run !== this.receiveRun || !this.active,
            onUpdate: (current) => show((last = current)),
          }),
        ).then((followed) => {
          if ('error' in followed) return show(last, { followErrorCode: failureOf(followed.error).code });
          if (followed.value.outcome === 'expired') show(followed.value.receive, { expired: true });
          // Paid: the balance and the payment are there with it.
          if (followed.value.outcome === 'paid') void this.refresh();
        });
      }
    }
    void this.refresh();
  };

  readonly resetReceive = (): void => {
    this.receiveRun++;
    this.set({ receiving: { status: 'idle' } });
  };

  /**
   * Asks wallet-api what a scanned, pasted or typed text is (`POST wallet/destination`). `destination.normalized` of
   * the answer is what `sendDestination` takes, together with the scanned text, which the device reads itself before
   * it creates anything. The newest call wins.
   */
  readonly checkDestination = async (input: string): Promise<void> => {
    const run = ++this.destinationRun;
    this.set({ destination: { status: 'checking', input } });
    const { blockchain } = this.options;
    const outcome = await settle(this.options.checkDestination({ input, ...(blockchain ? { blockchain } : {}) }));
    if (run !== this.destinationRun) return;
    this.set({
      destination:
        'value' in outcome
          ? { status: 'ready', input, destination: outcome.value }
          : { status: 'failed', input, ...failureOf(outcome.error) },
    });
  };

  readonly resetDestination = (): void => {
    this.destinationRun++;
    this.set({ destination: { status: 'idle' } });
  };

  /**
   * Starts a payment and takes it through its stages; the promise ends when the send is `done` or `failed`. Does
   * nothing while another send of this screen is on its way.
   */
  readonly send = (request: SparkWalletSendRequest): Promise<void> => this.runSend(request);

  /**
   * Pays the destination wallet-api classified last (`destination` is `ready`), with the amount its answer fixes:
   * none for an invoice with its own amount (`amountSource` `invoice`), the amount of a BIP-21 URI for an invoice
   * without one or a Spark address (`amountSource` `uri`), otherwise what the user `entered`
   * (`sparkSendRequestOfDestination`). Ends `failed` with `spark-destination-not-payable` when there is no checked
   * destination or the Spark wallet does not pay it (a Bitcoin address).
   */
  readonly sendDestination = (
    entered: { amountSats?: number; amountFiat?: WalletSparkAmountFiat } = {},
  ): Promise<void> => {
    const { destination } = this.state;
    // The scanned text goes with the request: the device pays only what it reads there itself, never another
    // destination or amount of wallet-api's answer (`scanned` of the request).
    const request =
      destination.status === 'ready'
        ? sparkSendRequestOfDestination(destination.destination, entered, destination.input)
        : undefined;
    if (!request) {
      if (!this.sendBusy()) this.set({ sending: { stage: 'failed', code: 'spark-destination-not-payable' } });
      return Promise.resolve();
    }
    return this.runSend(request);
  };

  /**
   * Goes on with an open send of `sends.open`, for example after a reload, by its row alone
   * (`sparkSendResume(send)`): a send the device signed (`signed`, `publishing`, `unknown`) is followed to its end and
   * never signed or paid again; one that is not signed yet (`requested`, `prepared`) is taken up with the request id
   * of its row and goes through preparing and `confirming` again. The device runs it as the record it stored when the
   * user started it, never with the row's destination and amount, and refuses one it holds no record of
   * (`spark-send-unbound`; such a send is listed decline-only). Ends `failed` with
   * `spark-send-not-open` for an id that is not in the list, and with `spark-send-not-resumable` for an unsigned send
   * without a request id (decline it, or let it expire).
   */
  readonly resumeSend = (sendId: string): Promise<void> => {
    if (this.sendBusy()) return Promise.resolve();
    const send = this.state.sends.open.find((candidate) => candidate.id === sendId);
    if (!send) {
      this.set({ sending: { stage: 'failed', sendId, code: 'spark-send-not-open' } });
      return Promise.resolve();
    }
    if (sparkSendResume(send) === 'follow') return this.followSend(sendId);
    const request = sparkSendRequestOfSend(send);
    if (!request) {
      this.set({ sending: { stage: 'failed', sendId, code: 'spark-send-not-resumable' } });
      return Promise.resolve();
    }
    return this.runSend(request);
  };

  /**
   * The user declines an open send that is not signed (`prepared`): wallet-api closes it as refused, and the list is
   * read again. A failure (for example 409 `SparkRequestClosed` for a send that is signed or not prepared yet) is
   * `sends.errorCode`.
   */
  readonly declineOpenSend = async (sendId: string): Promise<void> => {
    const { session } = this.options;
    if (!session || !this.active) return;
    const outcome = await settle(session.declineSend(sendId));
    await this.refresh();
    if ('error' in outcome) this.set({ sends: { ...this.state.sends, errorCode: failureOf(outcome.error).code } });
  };

  /**
   * Repeats a failed send as the same payment intent: with the request id of the failed attempt, so wallet-api
   * answers the same send again and never stores a second one.
   */
  readonly retrySend = (): Promise<void> => {
    const { sending } = this.state;
    if (sending.stage !== 'failed' || !sending.request) return Promise.resolve();
    const { clientRequestId } = sending;
    // `transaction-confirmation-restart`: wallet-api refused the confirmation for want of the passkey, before anything
    // was signed (a refusal after the signed package was posted never ends a send: the device follows it). The payment
    // starts again as a new intent (a new request id), and then asks the passkey first.
    if (sending.code === 'transaction-confirmation-restart') {
      const { clientRequestId: _closed, ...request } = sending.request;
      return this.runSend(request);
    }
    return this.runSend({ ...sending.request, ...(clientRequestId ? { clientRequestId } : {}) });
  };

  /**
   * The user confirms the sats shown while `confirming`; the device signs exactly those. Call it synchronously in the
   * handler of the confirming click: while `sending.passkeyRequired`, the passkey prompt is open when it returns
   * (nothing asynchronous runs before `navigator.credentials.get`), which Safari requires.
   */
  readonly confirmSend = (): void => {
    const run = this.run;
    if (run?.decide) {
      // From the yes on a cancel has no effect.
      run.yes = true;
      run.approval?.approve();
    }
    this.answer(true);
  };

  /**
   * The user declines while `confirming`; nothing is signed and the send is closed. The state stays on the send until
   * the session closed it (`failed` with `spark-send-declined`); `cancelSend` frees the screen at once instead.
   */
  readonly declineSend = (): void => this.answer(false);

  /**
   * The user cancels the send before their yes: while `checking`, `preparing` or `confirming`. `sending` is `idle` at
   * once and the screen is free for the next payment; the confirm step is never shown or answered `true` for it,
   * nothing is confirmed or signed, and the session closes the send as `user-declined` as soon as wallet-api has
   * prepared it (README "Cancel before the yes"). Its end does not reach `sending`; `sends` is read again then. From
   * the user's yes (`confirmSend`) on, and in every other stage, it does nothing: a send that is signed or may be signed
   * is only followed.
   */
  readonly cancelSend = (): void => {
    const run = this.run;
    if (!run || run.yes || !CANCELLABLE.includes(this.state.sending.stage)) return;
    run.cancelled = true;
    this.answer(false);
    this.run = undefined;
    this.set({ sending: { stage: 'idle' } });
  };

  /** The user asks for a current package while `confirming`; the new one is shown and confirmed again. */
  readonly renewSend = (): void => this.answer('renew');

  /**
   * Follows a send by its id to its end, for example after a reload (the id of a send that was `following`), or the
   * `openSendId` of a failed send. It only reads.
   */
  readonly followSend = async (sendId: string): Promise<void> => {
    if (this.sendBusy()) return;
    const { session } = this.options;
    if (!session) return this.set({ sending: { stage: 'failed', sendId, code: NO_SESSION } });
    this.set({ sending: { stage: 'following', sendId } });
    const outcome = await settle(session.followSend(sendId));
    this.set({
      sending:
        'value' in outcome
          ? { stage: 'done', sendId, result: outcome.value }
          : { stage: 'failed', sendId, ...failureOf(outcome.error) },
    });
    void this.refresh();
  };

  /** Back to `idle` once a send is `done` or `failed`. */
  readonly resetSend = (): void => {
    if (!this.sendBusy()) this.set({ sending: { stage: 'idle' } });
  };

  private sendBusy(): boolean {
    return !['idle', 'done', 'failed'].includes(this.state.sending.stage);
  }

  private async runSend(request: SparkWalletSendRequest): Promise<void> {
    if (this.sendBusy()) return;
    const { session } = this.options;
    if (!session) return this.set({ sending: { stage: 'failed', request, code: NO_SESSION } });
    let clientRequestId = request.clientRequestId;
    let sendId: string | undefined;
    const run: SendRun = { cancelled: false, yes: false };
    this.run = run;
    this.set({ sending: { stage: 'checking', request, ...(clientRequestId ? { clientRequestId } : {}) } });
    const outcome = await settle(
      session.send(
        request,
        (prepared, approval) =>
          new Promise<SparkWalletSendDecision>((resolve) => {
            // A screen that is gone, and a send the user cancelled, confirm nothing.
            if (!this.active || run.cancelled) return resolve(false);
            run.decide = resolve;
            run.approval = approval;
            this.set({
              sending: {
                stage: 'confirming',
                request,
                clientRequestId: prepared.clientRequestId,
                sendId: prepared.id,
                prepared,
                passkeyRequired: approval.passkeyRequired,
              },
            });
          }),
        {
          onProgress: (progress) => {
            clientRequestId = progress.clientRequestId;
            sendId = progress.sendId ?? sendId;
            if (progress.stage === 'confirming' || run.cancelled) return;
            this.set({
              sending: { stage: STAGES[progress.stage], request, clientRequestId, ...(sendId ? { sendId } : {}) },
            });
          },
          cancelled: () => run.cancelled,
        },
      ),
    );
    run.decide = undefined;
    run.approval = undefined;
    // A cancelled send was closed in the background: the screen moved on, only the list of sends is read again.
    if (run.cancelled) {
      void this.refresh();
      return;
    }
    this.run = undefined;
    const known = { request, ...(clientRequestId ? { clientRequestId } : {}) };
    this.set({
      sending:
        'value' in outcome
          ? { stage: 'done', ...known, sendId: outcome.value.send.id, result: outcome.value }
          : { stage: 'failed', ...known, ...(sendId ? { sendId } : {}), ...failureOf(outcome.error) },
    });
    void this.refresh();
  }

  private answer(decision: SparkWalletSendDecision): void {
    const run = this.run;
    const decide = run?.decide;
    if (run) {
      run.decide = undefined;
      run.approval = undefined;
    }
    decide?.(decision);
  }

  private set(change: Partial<SparkWalletState>): void {
    if (!this.active) return;
    this.state = { ...this.state, ...change };
    this.listeners.forEach((listener) => listener());
  }
}
