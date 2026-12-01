import type { KeyRing } from '../derivation/keyring';
import { Emitter } from '../util/emitter';
import { isWalletError, WalletError } from '../util/errors';
import { errorKind, sharedSparkSdkLoader, SparkSdkUnavailableError } from './loader';
import type { SdkEvent } from './sdk-types';
import {
  PreparedSend,
  SparkConnectOptions,
  SparkDeposit,
  SparkSdk,
  SparkSdkLoaderLike,
  SparkSendOptions,
  toSparkDeposit,
  toWalletPayment,
  WalletPayment,
} from './spark-sdk';

/** Connecting plus the first synced read must finish within this time. */
export const SPARK_CONNECT_DEADLINE_MS = 30_000;
/** First retry delay; doubles per failed attempt up to {@link SPARK_RETRY_MAX_MS}. */
export const SPARK_RETRY_BASE_MS = 2_000;
export const SPARK_RETRY_MAX_MS = 60_000;
/** Each retry delay varies by up to ±20 % so that many tabs do not retry in step. */
export const SPARK_RETRY_JITTER = 0.2;
/** A send that has not finished after this time is reported as failed and checked again later. */
export const SPARK_SEND_TIMEOUT_MS = 30_000;
/** Delay of the history check after a failed send ("was it sent anyway?"). */
export const SPARK_LATE_SENT_CHECK_MS = 15_000;
/**
 * Longest wait, from the send call, for the SDK to answer a timed-out send: afterwards the send is released as if
 * it had answered (after one more late check if needed). A later answer, or an SDK event that matches it by payment
 * hash or invoice, is still taken for it.
 */
export const SPARK_SEND_ANSWER_MAX_MS = SPARK_SEND_TIMEOUT_MS + 2 * SPARK_LATE_SENT_CHECK_MS;
/** Interval at which a pending send is read again with `getPayment` (SDK events usually settle it first). */
export const SPARK_PENDING_CHECK_MS = 5_000;
/** Number of regular `getPayment` reads of a pending send; afterwards SDK payment and `synced` events settle it. */
export const SPARK_PENDING_CHECKS = 60;
/**
 * Completed and failed payments the wallet held at connect (this many, newest first) are never announced as new;
 * pending ones are announced once they complete.
 */
export const SPARK_KNOWN_PAYMENTS = 100;
/** How far before the send call a payment found by the late check may be dated (clock skew). */
const LATE_SENT_SKEW_MS = 5_000;

// ---------------------------------------------------------------------------------------------------------------
// Error classes

export type SparkErrorClass =
  | 'insufficient'
  | 'below-minimum'
  | 'expired'
  | 'timeout'
  | 'network'
  | 'invalid'
  | 'identity-mismatch'
  | 'locked'
  | 'not-configured'
  | 'disabled'
  | 'sdk-unavailable'
  | 'unknown';

export interface ClassifiedSparkError {
  kind: SparkErrorClass;
  /** Set for `below-minimum`: the smallest amount the SDK accepts. */
  minimumSats?: number;
}

const CODE_CLASSES: Readonly<Record<string, SparkErrorClass>> = {
  'spark-timeout': 'timeout',
  'spark-identity-mismatch': 'identity-mismatch',
  'spark-sdk-unavailable': 'sdk-unavailable',
  'spark-api-key-missing': 'not-configured',
  'spark-disabled': 'disabled',
  'keyring-wiped': 'locked',
  'spark-amount-invalid': 'invalid',
  'spark-amount-out-of-range': 'invalid',
  'spark-comment-too-long': 'invalid',
  'spark-target-unsupported': 'invalid',
  'spark-token-unsupported': 'invalid',
  'spark-username-invalid': 'invalid',
  'login-text-refused': 'invalid',
};

/** Errors after which retrying cannot help; the service stops instead of backing off. */
const PERMANENT: readonly SparkErrorClass[] = ['identity-mismatch', 'locked', 'not-configured', 'disabled'];

function messageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message;
  }
  return '';
}

/**
 * Classifies an error of the wallet or the SDK. SDK errors carry no stable codes, so their message is matched
 * ("insufficient", "below the minimum of N sats", "expired", network failures). The message itself is never
 * passed on.
 */
export function classifySparkError(error: unknown): ClassifiedSparkError {
  if (error instanceof WalletError && CODE_CLASSES[error.code]) return { kind: CODE_CLASSES[error.code] };

  const message = messageOf(error).toLowerCase();
  const minimum = /below the minimum of (\d+) sats/.exec(message);
  if (minimum) return { kind: 'below-minimum', minimumSats: Number(minimum[1]) };
  if (message.includes('insufficient')) return { kind: 'insufficient' };
  if (message.includes('expired')) return { kind: 'expired' };
  if (/failed to fetch|network|offline|connection|timed out|timeout/.test(message)) return { kind: 'network' };
  return { kind: 'unknown' };
}

// ---------------------------------------------------------------------------------------------------------------
// Reports (no seed, no preimage, no SDK error text)

export type SparkConnectStage = 'load' | 'connect' | 'sync' | 'subscribe' | 'history';

export type SparkReport =
  | {
      event: 'wallet-not-opened';
      stage: SparkConnectStage;
      errorClass: SparkErrorClass;
      /** Constructor name of the error, e.g. `TypeError`; never its message. */
      errorName: string;
      /** Code of a wallet error; SDK codes are not passed on. */
      code?: string;
      /** Constructor name or type of the error's cause. */
      causeKind?: string;
      attempt: number;
      elapsedMs: number;
      online: boolean;
      visible: boolean;
    }
  | { event: 'payment-failed'; method: 'bolt11' | 'spark' | 'onchain' | 'lnurl'; errorClass: SparkErrorClass }
  | { event: 'settings-not-updated'; errorClass: SparkErrorClass };

// ---------------------------------------------------------------------------------------------------------------
// Environment (visibility and connectivity)

export interface SparkEnvironment {
  visible(): boolean;
  online(): boolean;
  /** Calls `onChange` when visibility or connectivity may have changed; returns the unsubscribe function. */
  subscribe(onChange: () => void): () => void;
}

interface EventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface BrowserScope extends Partial<EventTargetLike> {
  document?: EventTargetLike & { visibilityState?: string };
  navigator?: { onLine?: boolean };
}

/** Visibility from `document.visibilityState`, connectivity from `navigator.onLine`; both default to true. */
export function browserEnvironment(scope: BrowserScope = globalThis as unknown as BrowserScope): SparkEnvironment {
  return {
    visible: () => scope.document?.visibilityState !== 'hidden',
    online: () => scope.navigator?.onLine !== false,
    subscribe: (onChange) => {
      scope.document?.addEventListener('visibilitychange', onChange);
      scope.addEventListener?.('online', onChange);
      scope.addEventListener?.('offline', onChange);
      return () => {
        scope.document?.removeEventListener('visibilitychange', onChange);
        scope.removeEventListener?.('online', onChange);
        scope.removeEventListener?.('offline', onChange);
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Timing helpers

/** Retry delay after the `attempt`-th failure (1-based): 2 s doubling to 60 s, ±20 % jitter. */
export function sparkRetryDelay(attempt: number, random: () => number = Math.random): number {
  const exponent = Math.max(0, Math.min(attempt - 1, 30));
  const base = Math.min(SPARK_RETRY_MAX_MS, SPARK_RETRY_BASE_MS * 2 ** exponent);
  const jitter = base * SPARK_RETRY_JITTER * (random() * 2 - 1);
  return Math.max(0, Math.round(base + jitter));
}

function timeoutError(what: string): WalletError {
  return new WalletError('spark-timeout', `${what} did not finish in time`);
}

/** Resolves or rejects like `promise`, or rejects with a `spark-timeout` error after `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(timeoutError(what)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const ignore = () => undefined;

// ---------------------------------------------------------------------------------------------------------------
// Service

export type SparkWalletStatus = 'idle' | 'waiting' | 'connecting' | 'ready' | 'retrying' | 'failed';

export interface SparkWalletState {
  status: SparkWalletStatus;
  /** Number of the current or last connect attempt of this run. */
  attempt: number;
  balanceSats?: number;
  /** Class of the last connect failure. */
  error?: SparkErrorClass;
  /** Milliseconds since the epoch of the next attempt while `retrying`. */
  nextAttemptAt?: number;
}

export type SparkSendOutcome =
  /** The payment completed. */
  | { outcome: 'paid'; payment: WalletPayment }
  /** The SDK accepted the payment but it has not completed yet; see `pendingCompleted`/`pendingFailed`. */
  | { outcome: 'pending'; payment: WalletPayment }
  | { outcome: 'insufficient' }
  | { outcome: 'expired' }
  | { outcome: 'failed'; error: SparkErrorClass; minimumSats?: number };

export interface SparkWalletEvents {
  state: SparkWalletState;
  /**
   * A payment that succeeded after connect (or was pending at connect and completed since) and was not announced
   * before; once per payment id. This wallet's own
   * sends are reported by `send` and the events below, and are never announced as `payment` unless the history
   * cannot tell one apart from another same-amount send; then each held payment is announced once as `payment`
   * (see `settleHeld`).
   */
  payment: WalletPayment;
  /** A send that was reported as failed but turned out to be sent; once per payment id. */
  sentAnyway: WalletPayment;
  /** A send that was reported as `pending` and has completed; once per payment id. */
  pendingCompleted: WalletPayment;
  /** A send that was reported as `pending` and has failed; once per payment id. */
  pendingFailed: WalletPayment;
  /** Unclaimed on-chain deposits as the SDK reports them. */
  deposits: SparkDeposit[];
}

export interface SparkWalletOptions {
  /**
   * The Spark switch; anything but `true` is off (the default). Pass `families.spark` of wallet-api's
   * `GET /v1/wallet/config`. While it is off, `connect` ends at once in state `failed` with `disabled`: the SDK is
   * not loaded, the mnemonic is not read, and no connection is opened.
   */
  enabled?: boolean;
  /** Breez API key of the app build; supplied by the caller, never part of this package. */
  apiKey: string;
  lnurlDomain?: string;
  storagePrefix?: string;
  /** Default: the shared loader of the real SDK. */
  loader?: SparkSdkLoaderLike;
  /** Default: `SparkSdk.connect`. */
  connectSdk?: (options: SparkConnectOptions) => Promise<SparkSdk>;
  /** Default: `browserEnvironment()`. */
  environment?: SparkEnvironment;
  /** Receives failure reports; never seeds, preimages or SDK error texts. */
  report?: (report: SparkReport) => void;
  /** Random source of the retry jitter; default `Math.random`. */
  random?: () => number;
}

interface Opened {
  sdk: SparkSdk;
  balanceSats: number;
  unsubscribe: () => Promise<void>;
  goLive: () => void;
  /** The newest payments at connect; they become known only once this attempt is the one that opens the wallet. */
  known: WalletPayment[];
}

/**
 * A send of this wallet from the call of `send` until its outcome is known or its late check has finished. It
 * belongs to connection `run`; a send still open when that connection closes moves to the next connection of its
 * identity.
 */
interface OutgoingSend {
  prepared: PreparedSend;
  run: number;
  identity: string;
  /** Earliest date a payment of this send may carry (the send call minus clock skew). */
  since: number;
  /** `sending` while `send` has not answered; `failed` after it reported the send as failed. */
  state: 'sending' | 'failed';
  /**
   * Final state of the payments the SDK announced for this send while it was in flight, by payment id, with how
   * they match it: `exact` by payment hash or invoice, `likely` only by method, amount and date. After the send
   * was reported as failed, completed payments that only likely match it are held here for the late check; each is
   * announced once, as `sentAnyway` or as `payment`, when the send is resolved or released.
   */
  settled: Map<string, { payment: WalletPayment; kind: 'exact' | 'likely' }>;
  /** The SDK call has answered or failed. */
  sdkSettled: boolean;
  /** The late history check has run (or will not run). */
  checked: boolean;
  /**
   * The late check runs once more before the send is released: a completed payment that likely matches it was held
   * after the check had run, or the history could not be read.
   */
  recheck: boolean;
  /** The late check has run once more. */
  rechecked: boolean;
  /**
   * The late check or the release came due while its connection was closed; the send is checked and released on the
   * next connection of the identity.
   */
  waiting: boolean;
  /**
   * The last history the late check could read showed more than one send that likely matches this one, so no held
   * payment may be taken for it on release.
   */
  historyAmbiguous: boolean;
  /**
   * The payment of this send is known (the SDK returned it, it matched exactly, or it was announced as
   * `sentAnyway`): nothing else is taken for this send, and it is no longer in `outgoing`.
   */
  resolved: boolean;
}

/**
 * Lifecycle of the device-side Spark wallet. `connect(keys)` opens the SDK with the passkey-derived mnemonic,
 * which stays in memory, and retries with backoff until it succeeds, `disconnect()` is called, or a permanent
 * error occurs. Retries pause while the page is hidden or offline. The newest `connect`/`disconnect` call wins.
 */
export class SparkWallet {
  private readonly emitter = new Emitter<SparkWalletEvents>();
  private readonly loader: SparkSdkLoaderLike;
  private readonly connectSdk: (options: SparkConnectOptions) => Promise<SparkSdk>;
  private readonly environment: SparkEnvironment;
  private readonly random: () => number;
  private readonly wakers = new Set<() => void>();

  private run = 0;
  private current?: Opened;
  private stateValue: SparkWalletState = { status: 'idle', attempt: 0 };
  /*
   * `seen`, `announced`, `outgoing`, `unanswered` and `pendingSends` belong to `pendingIdentity` and are kept across
   * reconnects of that identity (reconnect, lock/unlock), so that no payment is announced twice and no open send is
   * lost; they are cleared when another identity connects.
   */
  /** Ids of payments held at connect, sent by this wallet or already announced; none is announced as new. */
  private readonly seen = new Set<string>();
  /** Ids announced by any event or returned as `paid`; none is announced again. */
  private readonly announced = new Set<string>();
  /** Sends in flight, or reported as failed and not checked yet; their SDK events are never announced as new. */
  private readonly outgoing = new Set<OutgoingSend>();
  /**
   * Timed-out sends released before the SDK answered: until it answers, an SDK event that matches one by payment
   * hash or invoice is still taken for it.
   */
  private readonly unanswered = new Set<OutgoingSend>();
  /**
   * Payments several sends in `outgoing` could be, by id: none of them takes it, it is neither seen nor announced,
   * and no late check takes it. It is looked at again whenever a send leaves `outgoing`.
   */
  private readonly ambiguous = new Map<string, WalletPayment>();
  /**
   * Sends followed until they settle, by payment id, with the outcome `send` reported for them. They belong to
   * `pendingIdentity` and are kept across reconnects of that identity, so that every one is announced once.
   */
  private readonly pendingSends = new Map<string, 'pending' | 'failed'>();
  private pendingIdentity?: string;

  constructor(private readonly options: SparkWalletOptions) {
    this.loader = options.loader ?? sharedSparkSdkLoader();
    this.connectSdk = options.connectSdk ?? ((connectOptions) => SparkSdk.connect(connectOptions));
    this.environment = options.environment ?? browserEnvironment();
    this.random = options.random ?? Math.random;
  }

  get state(): SparkWalletState {
    return { ...this.stateValue };
  }

  on<E extends keyof SparkWalletEvents>(event: E, listener: (payload: SparkWalletEvents[E]) => void): () => void {
    return this.emitter.on(event, listener);
  }

  /** The connected adapter for receive, history, deposits and signing; throws unless `ready`. */
  client(): SparkSdk {
    if (!this.current) throw new WalletError('spark-not-connected', 'The Spark wallet is not connected');
    return this.current.sdk;
  }

  /**
   * Opens the wallet for `keys` and keeps trying until it is ready. Resolves when it is ready, when a newer
   * `connect`/`disconnect` takes over, or when a permanent error stops it (state `failed`).
   */
  async connect(keys: KeyRing): Promise<void> {
    const run = ++this.run;
    this.wakeAll();
    await this.teardown();
    if (run !== this.run) return;
    if (this.options.enabled !== true) {
      this.setState({ status: 'failed', attempt: 0, error: 'disabled' });
      return;
    }

    let attempt = 0;
    let reported = false;
    while (run === this.run) {
      if (!this.active()) {
        this.setState({ status: 'waiting', attempt });
        await this.waitUntilActive();
        continue;
      }

      attempt++;
      this.setState({ status: 'connecting', attempt });
      const started = Date.now();
      const stage: { value: SparkConnectStage } = { value: 'connect' };
      try {
        const opened = await this.open(run, keys, stage);
        if (run !== this.run) {
          await opened.sdk.disconnect().catch(ignore);
          return;
        }
        await this.enablePrivateMode(opened.sdk);
        if (run !== this.run) {
          await opened.sdk.disconnect().catch(ignore);
          return;
        }
        // Known payments, open and followed sends carry over only to the same identity.
        if (opened.sdk.identityPublicKey !== this.pendingIdentity) {
          this.seen.clear();
          this.announced.clear();
          this.outgoing.clear();
          this.unanswered.clear();
          this.pendingSends.clear();
          this.pendingIdentity = opened.sdk.identityPublicKey;
        }
        this.adopt(run, opened.known);
        this.current = opened;
        this.setState({ status: 'ready', attempt, balanceSats: opened.balanceSats });
        opened.goLive();
        this.resumePending(run);
        this.resumeOpenSends(opened.known);
        return;
      } catch (error) {
        if (run !== this.run) return;
        const classified = classifySparkError(error);
        if (!reported) {
          reported = true;
          this.reportConnectFailure(error, classified.kind, stage.value, attempt, Date.now() - started);
        }
        if (PERMANENT.includes(classified.kind)) {
          this.setState({ status: 'failed', attempt, error: classified.kind });
          return;
        }
        const delay = sparkRetryDelay(attempt, this.random);
        this.setState({ status: 'retrying', attempt, error: classified.kind, nextAttemptAt: Date.now() + delay });
        await this.sleep(delay);
      }
    }
  }

  /** Closes the wallet and stops every pending attempt; the key ring is no longer referenced. */
  async disconnect(): Promise<void> {
    const run = ++this.run;
    this.wakeAll();
    await this.teardown();
    if (run === this.run) this.setState({ status: 'idle', attempt: 0 });
  }

  /** Reads the balance again (e.g. after a payment). */
  async refresh(): Promise<void> {
    const opened = this.current;
    if (!opened) return;
    const { balanceSats } = await opened.sdk.info(false);
    if (this.current === opened) this.setState({ ...this.stateValue, balanceSats });
  }

  /**
   * Pays a prepared send. Only a `completed` payment is `paid`, including one the SDK announced as completed before
   * its call answered; when the call fails or times out, only one that matches by payment hash or invoice. A payment
   * the SDK returns as `pending` is reported as `pending` and followed through SDK events, `getPayment` reads and
   * every `synced` event until it is announced once as `pendingCompleted` or `pendingFailed`; this continues on the
   * next connection of the same identity (reconnect, lock/unlock). After {@link SPARK_SEND_TIMEOUT_MS} the outcome is
   * `failed` with `timeout`; a send that still completes, that an SDK event matches by payment hash or invoice, or
   * that the history (or, once the send is released, the payments held for it) shows unambiguously later, is
   * announced once as `sentAnyway`. A timed-out send is released after {@link SPARK_SEND_ANSWER_MAX_MS} even if the
   * SDK has not answered; a later answer, or an SDK event that matches it by payment hash or invoice, is still
   * announced once as `sentAnyway`. A send reported as failed whose connection closes before it is resolved is looked
   * for on the next connection of the same identity. The wallet's own sends are never announced as `payment` unless
   * the history cannot tell one apart from another same-amount send; then each held payment is announced once as
   * `payment` (see `settleHeld`).
   */
  async send(prepared: PreparedSend, options: SparkSendOptions = {}): Promise<SparkSendOutcome> {
    const opened = this.current;
    if (!opened) throw new WalletError('spark-not-connected', 'The Spark wallet is not connected');
    const entry: OutgoingSend = {
      prepared,
      run: this.run,
      identity: opened.sdk.identityPublicKey,
      since: Date.now() - LATE_SENT_SKEW_MS,
      state: 'sending',
      settled: new Map(),
      sdkSettled: false,
      checked: false,
      recheck: false,
      rechecked: false,
      waiting: false,
      historyAmbiguous: false,
      resolved: false,
    };
    // Registered before the SDK is called, so that its events for this send are recognised as this wallet's own.
    this.outgoing.add(entry);
    const sending = opened.sdk.send(prepared, options);

    try {
      const returned = await withTimeout(sending, SPARK_SEND_TIMEOUT_MS, 'The payment');
      entry.sdkSettled = true;
      // The SDK may have announced the final state of the payment before its call answered.
      const payment = entry.settled.get(returned.id)?.payment ?? this.ambiguous.get(returned.id) ?? returned;
      this.seen.add(payment.id);
      // The SDK named the payment of this send, so its outcome is final and no other payment can be this send.
      entry.resolved = true;
      this.dropOutgoing(entry);
      let outcome: SparkSendOutcome;
      if (payment.status === 'failed') {
        outcome = this.sendFailed(entry, { kind: 'unknown' }, true);
      } else if (payment.status === 'completed') {
        outcome = this.sendPaid(payment);
      } else {
        this.refresh().catch(ignore);
        this.track(entry.identity, payment, 'pending');
        outcome = { outcome: 'pending', payment };
      }
      // Same-amount payments the SDK announced meanwhile belong to someone else and are announced as such, unless
      // the connection has closed since.
      this.releaseLikely(entry, payment.id);
      return outcome;
    } catch (error) {
      // The SDK announced the send as completed before its call failed or timed out. Only an exact match (payment
      // hash or invoice) is this send; a likely match may be a send of another device with the same amount.
      const completed = Array.from(entry.settled.values()).find(
        ({ payment, kind }) => kind === 'exact' && payment.status === 'completed',
      );
      if (completed) {
        this.resolve(entry, completed.payment.id);
        return this.sendPaid(completed.payment);
      }
      const classified = classifySparkError(error);
      // The SDK announced the send as failed before its call failed: that failure is final, so no late check runs
      // and no later payment is taken for this send.
      const failed = Array.from(entry.settled.values()).find(
        ({ payment, kind }) => kind === 'exact' && payment.status === 'failed',
      );
      if (failed) {
        entry.sdkSettled = true;
        this.resolve(entry, failed.payment.id);
        return this.sendFailed(entry, classified, true);
      }
      if (classified.kind === 'timeout') {
        // The SDK may never answer (only BOLT11 has a completion limit of its own): the wait for it ends after
        // SPARK_SEND_ANSWER_MAX_MS, so that the send still leaves `outgoing` and its held payments are announced. Until
        // the SDK answers, the send stays in `unanswered`: an exact SDK event is still taken for it (`claimUnanswered`),
        // and a later answer is handled by `lateSendResult`.
        const settled = () => {
          if (entry.sdkSettled) return;
          entry.sdkSettled = true;
          this.release(entry);
        };
        const answered = () => {
          clearTimeout(cap);
          this.unanswered.delete(entry);
          settled();
        };
        const cap = setTimeout(() => {
          this.unanswered.add(entry);
          settled();
        }, SPARK_SEND_ANSWER_MAX_MS - SPARK_SEND_TIMEOUT_MS);
        sending.then((payment) => {
          this.lateSendResult(entry, payment);
          answered();
        }, answered);
      } else {
        entry.sdkSettled = true;
      }
      const outcome = this.sendFailed(entry, classified);
      // Same-amount payments the SDK announced meanwhile are held for the late check, or announced as someone
      // else's when the send was refused; never while the send's connection is closed.
      this.releaseLikely(entry);
      return outcome;
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Own, pending and late sends

  private sendPaid(payment: WalletPayment): SparkSendOutcome {
    this.seen.add(payment.id);
    this.announced.add(payment.id);
    this.refresh().catch(ignore);
    return { outcome: 'paid', payment };
  }

  /**
   * Hands the completed payments that only likely matched a send back, except `own`, the payment the SDK returned
   * for it: when the send is final (the SDK answered, it was resolved, it was refused before anything was sent, or
   * it was released) they are someone else's and are announced like any other payment; otherwise the late check
   * decides whether one of them is this send. Nothing is announced while the send's connection is closed; a send
   * still open is moved to the next connection of its identity (`adopt`), whose late check then decides.
   */
  private releaseLikely(entry: OutgoingSend, own?: string): void {
    for (const { payment, kind } of entry.settled.values()) {
      // A payment announced meanwhile (e.g. once it left `ambiguous`) is never announced again.
      const skip = kind !== 'likely' || payment.status !== 'completed' || payment.id === own;
      if (skip || this.announced.has(payment.id)) continue;
      this.seen.delete(payment.id);
      if (entry.run === this.run && !this.outgoing.has(entry)) this.onPayment(payment);
    }
  }

  /**
   * Forgets an outgoing send once its SDK call has settled and its late check has run, and announces the payments
   * held for it. When a payment was held after the check had run, or the history could not be read, the late check
   * runs once more first. While its connection is closed, the send stays open and is checked and released on the next
   * connection of its identity (`resumeOpenSends`).
   */
  private release(entry: OutgoingSend): void {
    if (!entry.sdkSettled || !entry.checked) return;
    if (entry.run !== this.run) {
      entry.waiting = true;
      return;
    }
    if (entry.recheck && !entry.rechecked) {
      entry.rechecked = true;
      entry.checked = false;
      this.lateCheck(entry);
      return;
    }
    this.dropOutgoing(entry);
    this.settleHeld(entry);
  }

  /**
   * Announces the completed payments still held for a send that has left `outgoing` without being resolved, each
   * exactly once: the one held payment that nothing else has taken is announced as `sentAnyway` (the rule of the late
   * check, with an unambiguous candidate) unless the last readable history showed several candidates, otherwise every
   * held payment is announced like any other payment. When the history could not be read, the held payment is the
   * only candidate. A resolved send has released its payments already; nothing is announced while the send's
   * connection is closed.
   */
  private settleHeld(entry: OutgoingSend): void {
    if (entry.resolved || entry.run !== this.run) return;
    const candidates = Array.from(entry.settled.values()).filter(
      ({ payment, kind }) =>
        kind === 'likely' &&
        payment.status === 'completed' &&
        !this.seen.has(payment.id) &&
        !this.ambiguous.has(payment.id),
    );
    if (candidates.length === 1 && !entry.historyAmbiguous) this.announceSentAnyway(candidates[0].payment, entry);
    else this.releaseLikely(entry);
  }

  /**
   * Removes a send from `outgoing` and looks at the payments several sends could be again: one that now matches a
   * single send is claimed by it (or held for its late check), one that matches none is handled like any other
   * payment, and one that still matches several stays ambiguous. Looking again is harmless when nothing changed.
   */
  private dropOutgoing(entry: OutgoingSend): void {
    this.outgoing.delete(entry);
    for (const payment of Array.from(this.ambiguous.values())) {
      this.ambiguous.delete(payment.id);
      this.onPayment(payment);
    }
  }

  /**
   * Closes a send reported as failed once its payment `own` is known: no later event, SDK answer or late check
   * takes another payment for it, and the same-amount payments held for it are announced as someone else's.
   */
  private resolve(entry: OutgoingSend, own: string): void {
    entry.resolved = true;
    this.dropOutgoing(entry);
    this.releaseLikely(entry, own);
  }

  /**
   * Recognises an SDK event for a send of this wallet that is in flight or was reported as failed: a send in flight
   * reports its own outcome, and one reported as failed that completed is announced as `sentAnyway` when it matches
   * exactly, or is resolved when it failed and matches exactly. Returns whether the payment belongs to such a send.
   */
  private claimOwnSend(payment: WalletPayment): boolean {
    const entries = Array.from(this.outgoing);
    const match = (kind: 'exact' | 'likely') =>
      entries.filter((entry) => matchSend(payment, entry.prepared, entry.since) === kind);
    const exact = match('exact');
    const kind = exact.length > 0 ? 'exact' : 'likely';
    const matches = kind === 'exact' ? exact : match('likely');
    if (matches.length === 0) return false;
    if (matches.length > 1) {
      // Several sends could be this one: none takes it while they could. It is looked at again once one of them
      // leaves `outgoing`, so that a failed send can still take it once it is the only one left.
      this.ambiguous.set(payment.id, payment);
      return true;
    }
    const [entry] = matches;
    if (entry.state === 'failed' && kind === 'likely' && payment.status === 'completed') {
      // It may be a same-amount send of another device: the late check takes it only as the one candidate, and a
      // payment the SDK returns for this send takes precedence. Until then it is held, neither seen nor announced.
      // Held after the late check has run, it is looked for once more before the send is released.
      entry.settled.set(payment.id, { payment, kind });
      if (entry.checked) entry.recheck = true;
      return true;
    }
    this.seen.add(payment.id);
    // SDK events are completed or failed. An exact failure of a send reported as failed is final, as if the SDK had
    // announced it before its call failed: no later event, SDK answer or late check takes a payment for it.
    if (entry.state === 'sending') entry.settled.set(payment.id, { payment, kind });
    else if (payment.status === 'completed') this.announceSentAnyway(payment, entry);
    else if (kind === 'exact') this.resolve(entry, payment.id);
    return true;
  }

  /**
   * Recognises an SDK event that matches a timed-out send released before the SDK answered by payment hash or
   * invoice: a completion is announced as `sentAnyway`, a failure resolves the send. Returns whether it matched.
   */
  private claimUnanswered(payment: WalletPayment): boolean {
    const entry = Array.from(this.unanswered).find(
      (candidate) => !candidate.resolved && matchSend(payment, candidate.prepared, candidate.since) === 'exact',
    );
    if (!entry) return false;
    this.seen.add(payment.id);
    if (payment.status === 'completed') this.announceSentAnyway(payment, entry);
    else this.resolve(entry, payment.id);
    return true;
  }

  /**
   * Makes the newest payments of a new connection `run` known, and moves the sends still open on the closed
   * connection of the same identity to it. A payment still pending is not known: it is announced once it completes.
   * Nor is a completed send that the wallet did not know before and that an open send could be (an unanswered one
   * only by payment hash or invoice): `resumeOpenSends` decides about it.
   */
  private adopt(run: number, known: WalletPayment[]): void {
    for (const entry of [...Array.from(this.outgoing), ...Array.from(this.unanswered)]) entry.run = run;
    const open = (entries: Set<OutgoingSend>, payment: WalletPayment, kinds: readonly (string | undefined)[]) =>
      Array.from(entries).some(
        (entry) => !entry.resolved && kinds.includes(matchSend(payment, entry.prepared, entry.since)),
      );
    for (const payment of known) {
      if (payment.status === 'pending' || this.seen.has(payment.id)) continue;
      const candidate =
        payment.direction === 'send' &&
        payment.status === 'completed' &&
        (open(this.outgoing, payment, ['exact', 'likely']) || open(this.unanswered, payment, ['exact']));
      if (!candidate) this.seen.add(payment.id);
    }
  }

  /**
   * Looks for the sends moved to a new connection in its history `known`: an unanswered send takes a completed
   * payment that matches it by payment hash or invoice as `sentAnyway`, and every send reported as failed whose late
   * check has run or came due while the connection was closed is checked (and released) again on this connection.
   */
  private resumeOpenSends(known: WalletPayment[]): void {
    for (const payment of known) {
      if (payment.status === 'completed' && !this.seen.has(payment.id)) this.claimUnanswered(payment);
    }
    for (const entry of Array.from(this.outgoing)) {
      if (!entry.waiting && !entry.checked) continue;
      entry.waiting = false;
      this.lateCheck(entry);
    }
  }

  /**
   * Follows a send that has not settled; `reported` is the outcome `send` gave for it. A send of another identity
   * or one already announced is not followed. Without a connection it is read again once its identity connects.
   */
  private track(identity: string, payment: WalletPayment, reported: 'pending' | 'failed'): void {
    if (identity !== this.pendingIdentity || this.announced.has(payment.id)) return;
    this.seen.add(payment.id);
    this.pendingSends.set(payment.id, reported);
    if (this.current) this.followPending(this.run, payment.id).catch(ignore);
  }

  /**
   * Reads a followed send again until it settles, the connection closes, or {@link SPARK_PENDING_CHECKS} reads pass;
   * afterwards SDK events and `synced` events settle it.
   */
  private async followPending(run: number, id: string): Promise<void> {
    for (let check = 0; check < SPARK_PENDING_CHECKS; check++) {
      await new Promise<void>((resolve) => setTimeout(resolve, SPARK_PENDING_CHECK_MS));
      if (!(await this.checkPending(run, id))) return;
    }
  }

  /** Reads a followed send once on connection `run`; returns whether it is still followed there. */
  private async checkPending(run: number, id: string): Promise<boolean> {
    const opened = this.current;
    if (run !== this.run || !opened || !this.pendingSends.has(id)) return false;
    this.settlePending(await opened.sdk.getPayment(id).catch(ignore));
    return this.pendingSends.has(id);
  }

  /** Reads every followed send carried over from an earlier connection once, and follows those still pending. */
  private resumePending(run: number): void {
    for (const id of Array.from(this.pendingSends.keys())) {
      this.checkPending(run, id).then((followed) => {
        if (followed) this.followPending(run, id).catch(ignore);
      }, ignore);
    }
  }

  /**
   * Settles a followed send once it is `completed` or `failed`: a send reported as `pending` is announced as
   * `pendingCompleted`/`pendingFailed`, one reported as failed only as `sentAnyway` when it completed. Returns
   * whether `payment` is a followed send.
   */
  private settlePending(payment: WalletPayment | undefined): boolean {
    const reported = payment && this.pendingSends.get(payment.id);
    if (!payment || !reported) return false;
    if (payment.status === 'pending') return true;
    this.pendingSends.delete(payment.id);
    this.seen.add(payment.id);
    this.announced.add(payment.id);
    if (reported === 'pending') {
      this.emitter.emit(payment.status === 'completed' ? 'pendingCompleted' : 'pendingFailed', payment);
    } else if (payment.status === 'completed') {
      this.emitter.emit('sentAnyway', payment);
    }
    this.refresh().catch(ignore);
    return true;
  }

  /**
   * A send reported as failed turned up (returned late by the SDK or found by the late check): it resolves the send,
   * which is announced if it completed and followed while it is pending. One that turns up after the connection
   * closed is read again on the next connection of its identity. Nothing is taken for a send already resolved.
   */
  private lateSendResult(entry: OutgoingSend, payment: WalletPayment): void {
    // `announceSentAnyway` returns at once for a resolved send.
    if (payment.status === 'completed' && entry.run === this.run) {
      this.announceSentAnyway(payment, entry);
      return;
    }
    if (entry.resolved) return;
    this.resolve(entry, payment.id);
    if (payment.status !== 'failed') this.track(entry.identity, payment, 'failed');
  }

  /**
   * Announces the completed payment of a send reported as failed, once per send and never a payment the wallet
   * already announced; the send is resolved by it.
   */
  private announceSentAnyway(payment: WalletPayment, entry: OutgoingSend): void {
    if (entry.resolved) return;
    const fresh = !this.announced.has(payment.id);
    this.seen.add(payment.id);
    this.announced.add(payment.id);
    if (fresh) this.emitter.emit('sentAnyway', payment);
    this.resolve(entry, payment.id);
  }

  /**
   * Reports a failed send. Unless it is `definitive` (the SDK returned the send as failed, or announced it as failed
   * by payment hash or invoice before its call failed) or was refused before
   * anything was sent, the late check looks for it in the history after {@link SPARK_LATE_SENT_CHECK_MS}.
   */
  private sendFailed(entry: OutgoingSend, classified: ClassifiedSparkError, definitive = false): SparkSendOutcome {
    this.report({ event: 'payment-failed', method: methodOf(entry.prepared), errorClass: classified.kind });
    // The SDK refused the send before anything was sent: an amount below its minimum is refused like one above the
    // balance, so no later payment may be taken for it.
    const refused =
      classified.kind === 'insufficient' ||
      classified.kind === 'expired' ||
      classified.kind === 'invalid' ||
      classified.kind === 'below-minimum';
    if (definitive || refused) {
      // Final: there is nothing to look for later.
      this.dropOutgoing(entry);
    } else {
      entry.state = 'failed';
      setTimeout(() => this.lateCheck(entry), SPARK_LATE_SENT_CHECK_MS);
    }
    if (classified.kind === 'insufficient') return { outcome: 'insufficient' };
    if (classified.kind === 'expired') return { outcome: 'expired' };
    return {
      outcome: 'failed',
      error: classified.kind,
      ...(classified.minimumSats !== undefined ? { minimumSats: classified.minimumSats } : {}),
    };
  }

  /**
   * Runs the late check of a send reported as failed, then releases it when its SDK call has settled too. While its
   * connection is closed, the check waits for the next connection of the identity (`resumeOpenSends`).
   */
  private lateCheck(entry: OutgoingSend): void {
    const opened = this.current;
    if (entry.run !== this.run || !opened) {
      entry.waiting = true;
      return;
    }
    const checked = (readFailed = false) => {
      entry.checked = true;
      if (readFailed) entry.recheck = true;
      this.release(entry);
    };
    this.checkSentAnyway(entry, opened).then(
      () => checked(),
      () => checked(true),
    );
  }

  private async checkSentAnyway(entry: OutgoingSend, opened: Opened): Promise<void> {
    // A resolved send needs no check; one resolved while the history is read is skipped by `lateSendResult`.
    if (entry.resolved) return;
    const payments = await opened.sdk.listPayments({ limit: 20 });
    // Payments known at connect, sent or announced by this wallet, or that another send in flight could still be, are
    // never taken for this send.
    const candidates = payments.filter(
      (payment) =>
        payment.direction === 'send' &&
        payment.status !== 'failed' &&
        !this.seen.has(payment.id) &&
        !this.ambiguous.has(payment.id),
    );
    const exact = candidates.find((payment) => matchSend(payment, entry.prepared, entry.since) === 'exact');
    const likely = candidates.filter((payment) => matchSend(payment, entry.prepared, entry.since) === 'likely');
    // Several candidates also bar a payment held for this send from being taken for it on release.
    entry.historyAmbiguous = likely.length > 1;
    // Without an invoice or payment hash, only an unambiguous candidate is taken.
    const match = exact ?? (likely.length === 1 ? likely[0] : undefined);
    if (match) this.lateSendResult(entry, match);
  }

  private async open(run: number, keys: KeyRing, stage: { value: SparkConnectStage }): Promise<Opened> {
    const opening = (async (): Promise<Opened> => {
      stage.value = 'connect';
      const sdk = await this.connectSdk({
        enabled: this.options.enabled,
        loader: this.loader,
        apiKey: this.options.apiKey,
        keys,
        ...(this.options.lnurlDomain ? { lnurlDomain: this.options.lnurlDomain } : {}),
        ...(this.options.storagePrefix ? { storagePrefix: this.options.storagePrefix } : {}),
      });
      try {
        stage.value = 'sync';
        const { balanceSats } = await sdk.info(true);

        stage.value = 'subscribe';
        let live = false;
        const buffered: SdkEvent[] = [];
        const unsubscribe = await sdk.addListener((event) => {
          if (live) this.onEvent(run, event);
          else buffered.push(event);
        });

        stage.value = 'history';
        // Made known by `connect` (`adopt`) only if this attempt opens the wallet: a superseded or timed-out attempt
        // must not mark payments as known on the connection that is open then.
        const known = await sdk.listPayments({ limit: SPARK_KNOWN_PAYMENTS });

        const goLive = () => {
          live = true;
          for (const event of buffered.splice(0)) this.onEvent(run, event);
        };
        return { sdk, balanceSats, unsubscribe, goLive, known };
      } catch (error) {
        await sdk.disconnect().catch(ignore);
        throw error;
      }
    })();

    try {
      return await withTimeout(opening, SPARK_CONNECT_DEADLINE_MS, 'Opening the wallet');
    } catch (error) {
      if (isWalletError(error, 'spark-timeout')) {
        // A connect that finishes after the deadline is closed again.
        opening.then((late) => late.sdk.disconnect().catch(ignore), ignore);
      }
      if (isWalletError(error, 'spark-sdk-unavailable')) stage.value = 'load';
      throw error;
    }
  }

  private async enablePrivateMode(sdk: SparkSdk): Promise<void> {
    try {
      await sdk.enablePrivateMode();
    } catch (error) {
      this.report({ event: 'settings-not-updated', errorClass: classifySparkError(error).kind });
    }
  }

  private onEvent(run: number, event: SdkEvent): void {
    if (run !== this.run) return;
    switch (event.type) {
      case 'synced':
        this.refresh().catch(ignore);
        // Followed sends are read again on every sync, also after their regular reads have ended.
        for (const id of Array.from(this.pendingSends.keys())) this.checkPending(run, id).catch(ignore);
        break;
      case 'paymentSucceeded':
      case 'paymentFailed': {
        const payment = toWalletPayment(event.payment);
        const status = event.type === 'paymentSucceeded' ? 'completed' : 'failed';
        if (payment) this.onPayment({ ...payment, status });
        this.refresh().catch(ignore);
        break;
      }
      case 'unclaimedDeposits':
        this.emitter.emit('deposits', event.unclaimedDeposits.map(toSparkDeposit));
        break;
      case 'newDeposits':
        this.emitter.emit('deposits', event.newDeposits.map(toSparkDeposit));
        break;
      case 'claimedDeposits':
        this.refresh().catch(ignore);
        break;
    }
  }

  /**
   * A payment the SDK reported as completed or failed: it settles a followed send, belongs to one of this wallet's
   * own sends, or, when it completed and is new, is announced once as `payment`.
   */
  private onPayment(payment: WalletPayment): void {
    if (this.settlePending(payment) || this.seen.has(payment.id)) return;
    if (payment.direction === 'send' && (this.claimOwnSend(payment) || this.claimUnanswered(payment))) return;
    if (payment.status !== 'completed') return;
    this.seen.add(payment.id);
    this.announced.add(payment.id);
    this.emitter.emit('payment', payment);
  }

  /**
   * Closes the connection. Known payments, open and followed sends are kept for the next connection of the same
   * identity; payments several sends could be are read again from its history.
   */
  private async teardown(): Promise<void> {
    const opened = this.current;
    this.current = undefined;
    this.ambiguous.clear();
    if (!opened) return;
    await opened.unsubscribe().catch(ignore);
    await opened.sdk.disconnect().catch(ignore);
  }

  private active(): boolean {
    return this.environment.visible() && this.environment.online();
  }

  /** Resolves once the page is visible and online, or when a newer connect/disconnect wakes all waiters. */
  private waitUntilActive(): Promise<void> {
    return new Promise<void>((resolve) => {
      let finished = false;
      const subscription: { unsubscribe?: () => void } = {};
      const done = () => {
        if (finished) return;
        finished = true;
        subscription.unsubscribe?.();
        this.wakers.delete(done);
        resolve();
      };
      this.wakers.add(done);
      subscription.unsubscribe = this.environment.subscribe(() => {
        if (this.active()) done();
      });
      // The environment may have changed (or called back synchronously) while subscribing.
      if (finished) subscription.unsubscribe?.();
      else if (this.active()) done();
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakers.add(done);
    });
  }

  private wakeAll(): void {
    for (const wake of Array.from(this.wakers)) wake();
  }

  private setState(state: SparkWalletState): void {
    this.stateValue = state;
    this.emitter.emit('state', { ...state });
  }

  private report(report: SparkReport): void {
    try {
      this.options.report?.(report);
    } catch {
      // A failing reporter must not break the wallet.
    }
  }

  private reportConnectFailure(
    error: unknown,
    errorClass: SparkErrorClass,
    stage: SparkConnectStage,
    attempt: number,
    elapsedMs: number,
  ): void {
    const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
    // A loader failure keeps only the kind of its cause, never the cause itself.
    let causeKind: string | undefined;
    if (error instanceof SparkSdkUnavailableError) causeKind = error.causeKind;
    else if (cause !== undefined) causeKind = errorKind(cause);
    this.report({
      event: 'wallet-not-opened',
      stage,
      errorClass,
      errorName: errorKind(error),
      ...(error instanceof WalletError ? { code: error.code } : {}),
      ...(causeKind !== undefined ? { causeKind } : {}),
      attempt,
      elapsedMs,
      online: this.environment.online(),
      visible: this.environment.visible(),
    });
  }
}

function methodOf(prepared: PreparedSend): 'bolt11' | 'spark' | 'onchain' | 'lnurl' {
  return prepared.kind === 'request' ? prepared.method : prepared.kind;
}

const SEND_METHODS: Readonly<Record<ReturnType<typeof methodOf>, WalletPayment['method']>> = {
  bolt11: 'lightning',
  lnurl: 'lightning',
  spark: 'spark',
  onchain: 'withdraw',
};

/** Payment hash of the invoice a BOLT11 or LNURL send pays, as the SDK reported it when preparing. */
function invoiceHashOf(prepared: PreparedSend): string | undefined {
  const details: unknown =
    prepared.kind === 'lnurl'
      ? prepared.response.invoiceDetails
      : prepared.response.paymentMethod.type === 'bolt11Invoice'
        ? prepared.response.paymentMethod.invoiceDetails
        : undefined;
  const hash = (details as { paymentHash?: unknown } | null | undefined)?.paymentHash;
  return typeof hash === 'string' ? hash : undefined;
}

/**
 * How `payment` (a send) matches `prepared`: `exact` by payment hash or BOLT11 invoice; `likely` by method, amount
 * and a date at or after `since` when the send has no invoice to match by.
 */
function matchSend(payment: WalletPayment, prepared: PreparedSend, since: number): 'exact' | 'likely' | undefined {
  const hash = invoiceHashOf(prepared);
  if (hash !== undefined && payment.paymentHash === hash) return 'exact';
  if (prepared.kind === 'request' && prepared.method === 'bolt11') {
    return payment.invoice === prepared.paymentRequest ? 'exact' : undefined;
  }
  if (hash !== undefined) return undefined;
  const likely =
    payment.method === SEND_METHODS[methodOf(prepared)] &&
    payment.amountSats === prepared.amountSats &&
    payment.timestamp >= since;
  return likely ? 'likely' : undefined;
}
