import type { KeyRing } from '../derivation/keyring';
import { Emitter } from '../util/emitter';
import { isWalletError, WalletError } from '../util/errors';
import { sharedSparkSdkLoader } from './loader';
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
/** Payments the wallet held at connect (this many, newest first) are never announced as new. */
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
const PERMANENT: readonly SparkErrorClass[] = ['identity-mismatch', 'locked', 'not-configured'];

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

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function kindOf(value: unknown): string {
  if (value instanceof Error) return SAFE_NAME.test(value.name) ? value.name : 'Error';
  return value === null ? 'null' : typeof value;
}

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
  | { outcome: 'paid'; payment: WalletPayment }
  | { outcome: 'insufficient' }
  | { outcome: 'expired' }
  | { outcome: 'failed'; error: SparkErrorClass; minimumSats?: number };

export interface SparkWalletEvents {
  state: SparkWalletState;
  /** A payment that succeeded after connect and was not announced before; once per payment id. */
  payment: WalletPayment;
  /** A send that was reported as failed but turned out to be sent; once per payment id. */
  sentAnyway: WalletPayment;
  /** Unclaimed on-chain deposits as the SDK reports them. */
  deposits: SparkDeposit[];
}

export interface SparkWalletOptions {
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
  private readonly seen = new Set<string>();
  private readonly announcedSentAnyway = new Set<string>();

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
        this.current = opened;
        this.setState({ status: 'ready', attempt, balanceSats: opened.balanceSats });
        opened.goLive();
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
   * Pays a prepared send. After {@link SPARK_SEND_TIMEOUT_MS} the outcome is `failed` with `timeout`; a send that
   * still completes, or that the history shows later, is announced once as `sentAnyway`.
   */
  async send(prepared: PreparedSend, options: SparkSendOptions = {}): Promise<SparkSendOutcome> {
    const opened = this.current;
    if (!opened) throw new WalletError('spark-not-connected', 'The Spark wallet is not connected');
    const run = this.run;
    const started = Date.now();
    const sending = opened.sdk.send(prepared, options);

    try {
      const payment = await withTimeout(sending, SPARK_SEND_TIMEOUT_MS, 'The payment');
      this.seen.add(payment.id);
      if (payment.status === 'failed') return this.sendFailed(prepared, { kind: 'unknown' }, run, started);
      this.refresh().catch(ignore);
      return { outcome: 'paid', payment };
    } catch (error) {
      const classified = classifySparkError(error);
      if (classified.kind === 'timeout') {
        sending.then((payment) => this.announceSentAnyway(run, payment), ignore);
      }
      return this.sendFailed(prepared, classified, run, started);
    }
  }

  // -------------------------------------------------------------------------------------------------------------

  private sendFailed(
    prepared: PreparedSend,
    classified: ClassifiedSparkError,
    run: number,
    started: number,
  ): SparkSendOutcome {
    this.report({ event: 'payment-failed', method: methodOf(prepared), errorClass: classified.kind });
    if (classified.kind === 'insufficient') return { outcome: 'insufficient' };
    if (classified.kind === 'expired') return { outcome: 'expired' };
    if (classified.kind !== 'invalid') {
      setTimeout(() => {
        this.checkSentAnyway(run, prepared, started).catch(ignore);
      }, SPARK_LATE_SENT_CHECK_MS);
    }
    return {
      outcome: 'failed',
      error: classified.kind,
      ...(classified.minimumSats !== undefined ? { minimumSats: classified.minimumSats } : {}),
    };
  }

  private async checkSentAnyway(run: number, prepared: PreparedSend, started: number): Promise<void> {
    const opened = this.current;
    if (run !== this.run || !opened) return;
    const payments = await opened.sdk.listPayments({ limit: 20 });
    const match = payments.find((payment) => matchesSend(payment, prepared, started - LATE_SENT_SKEW_MS));
    if (match) this.announceSentAnyway(run, match);
  }

  private announceSentAnyway(run: number, payment: WalletPayment): void {
    if (run !== this.run || payment.status === 'failed' || this.announcedSentAnyway.has(payment.id)) return;
    this.announcedSentAnyway.add(payment.id);
    this.seen.add(payment.id);
    this.emitter.emit('sentAnyway', payment);
  }

  private async open(run: number, keys: KeyRing, stage: { value: SparkConnectStage }): Promise<Opened> {
    const opening = (async (): Promise<Opened> => {
      stage.value = 'connect';
      const sdk = await this.connectSdk({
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
        const known = await sdk.listPayments({ limit: SPARK_KNOWN_PAYMENTS });
        for (const payment of known) this.seen.add(payment.id);

        const goLive = () => {
          live = true;
          for (const event of buffered.splice(0)) this.onEvent(run, event);
        };
        return { sdk, balanceSats, unsubscribe, goLive };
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
        break;
      case 'paymentSucceeded': {
        const payment = toWalletPayment(event.payment);
        if (payment && !this.seen.has(payment.id)) {
          this.seen.add(payment.id);
          this.emitter.emit('payment', payment);
        }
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

  private async teardown(): Promise<void> {
    const opened = this.current;
    this.current = undefined;
    this.seen.clear();
    this.announcedSentAnyway.clear();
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
    this.report({
      event: 'wallet-not-opened',
      stage,
      errorClass,
      errorName: kindOf(error),
      ...(error instanceof WalletError ? { code: error.code } : {}),
      ...(cause !== undefined ? { causeKind: kindOf(cause) } : {}),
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

/** Whether `payment` is the send of `prepared` made at or after `since`. */
function matchesSend(payment: WalletPayment, prepared: PreparedSend, since: number): boolean {
  if (payment.direction !== 'send' || payment.status === 'failed') return false;
  if (prepared.kind === 'request' && prepared.method === 'bolt11') return payment.invoice === prepared.paymentRequest;
  return (
    payment.method === SEND_METHODS[methodOf(prepared)] &&
    payment.amountSats === prepared.amountSats &&
    payment.timestamp >= since
  );
}
