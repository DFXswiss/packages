import { ApiException } from '@dfx.swiss/core';
import type { WalletSparkSend, WalletSparkSendQuery } from '@dfx.swiss/core';
import type { SparkEnvironment } from '../environment';

/**
 * Interval at which a receive is read again while the sync service works on it, and the pause before a lost answer is
 * asked again. For a send also the pace of the reads at a wallet-api without the long poll of `GET send/:id`.
 */
export const SPARK_REQUEST_POLL_MS = 1_000;
/** Long poll of `GET send/:id`; wallet-api's maximum. */
export const SPARK_SEND_WAIT_SECONDS = 20;
/** How long one read of a send may take before its answer counts as lost: longer than the wait it asks for. */
export const SPARK_SEND_READ_TIMEOUT_MS = 30_000;

/** The answer never arrived (`ApiException` with status 0): wallet-api may or may not have done what was asked. */
export function isLostAnswer(error: unknown): boolean {
  return (error as { statusCode?: unknown } | null)?.statusCode === 0;
}

export interface SparkSendWaitOptions {
  /** Reads the send as a long poll; `signal` ends the request. */
  read: (query: WalletSparkSendQuery, signal: AbortSignal) => Promise<WalletSparkSend>;
  /** The time the caller waits until: no read and no pause goes on after it. */
  deadline: number;
  now: () => number;
  environment: SparkEnvironment;
  /** Whether an answer lost while the page is visible and online is asked again; otherwise its error is thrown. */
  retryLost: () => boolean;
  /** Registers what ends the wait for good (the session stops); returns the unregister function. */
  onStop?: (stop: () => void) => () => void;
}

/** How a read ended: with an answer, with an error (`away`: the page was hidden or offline meanwhile), or without one. */
type ReadEnd =
  | { answer: WalletSparkSend }
  | { error: unknown; away: boolean }
  | 'stopped'
  | 'offline'
  | 'visible'
  | 'over';

/**
 * Waits for the next status of a send (README "Waiting for the next status"). {@link next} makes at most one read; the
 * caller checks its deadline, then calls it again while the send is still on its way.
 */
export class SparkSendWait {
  /** The session stopped while this waited: the caller reads no more. */
  stopped = false;
  /** The next read comes after a pause of {@link SPARK_REQUEST_POLL_MS}. */
  private pause = false;
  /** The last read was made without a pause because the answer before it came early with a change. */
  private hurried = false;

  constructor(private readonly options: SparkSendWaitOptions) {}

  /**
   * The next answer about the send `known`, unchecked; `undefined` when there is none and the caller goes on: the time
   * is over, the wait was stopped, the page is offline or was shown again, or a lost answer is to be asked again.
   * `atOnce`: the read asks for no wait, so it answers the send as it is now.
   */
  async next(known: WalletSparkSend, atOnce = false): Promise<{ answer: WalletSparkSend } | undefined> {
    const { now, deadline, environment } = this.options;
    if (this.pause) {
      this.pause = false;
      this.hurried = false;
      await this.sleep(Math.min(SPARK_REQUEST_POLL_MS, deadline - now()));
      if (this.stopped) return undefined;
    }
    if (!environment.online()) return this.askAgain();

    const asked = now();
    const left = deadline - asked;
    if (left <= 0) return undefined;
    // The package that follows a leaf swap keeps the status `prepared`, and wallet-api ends a wait for such a change only
    // when it comes during the wait. One stored before the read would be held for the whole wait, so the wait is short.
    const short = known.status === 'prepared' && !known.package ? 1 : SPARK_SEND_WAIT_SECONDS;
    const longest = atOnce ? 0 : short;
    // The wait ends a second before the deadline, so its answer still arrives in time.
    const waitSeconds = Math.max(0, Math.min(longest, Math.floor(left / 1_000) - 1));
    const end = await this.read({ waitSeconds, knownStatus: known.status }, left);
    if (end === 'offline') return this.askAgain();
    // `visible`: a request from before the page was hidden may be dead by now, so the caller makes a fresh one. The
    // clock is read again because a throttled page runs its timers late: what comes after the deadline does not count.
    if (typeof end === 'string' || now() >= deadline) return undefined;
    if ('error' in end) {
      if (!isLostAnswer(end.error) || !(end.away || this.options.retryLost())) throw end.error;
      return this.askAgain();
    }

    // An early answer that shows nothing new comes from a wallet-api without the long poll: one read per second then.
    // One that shows a change is followed at once, but never twice in a row, so the reads can never spin.
    const early = now() - asked < waitSeconds * 1_000 || waitSeconds === 0;
    const { answer } = end;
    const changed = answer?.status !== known.status || answer.updatedAt !== known.updatedAt;
    this.pause = early && (!changed || this.hurried);
    this.hurried = early && !this.pause;
    return { answer };
  }

  private askAgain(): undefined {
    this.pause = true;
    return undefined;
  }

  /**
   * One read, which ends when the time that is `left` is over, and counts as lost after
   * {@link SPARK_SEND_READ_TIMEOUT_MS}. Whatever ends it first counts; an answer that still arrives later is ignored.
   */
  private async read(query: WalletSparkSendQuery, left: number): Promise<ReadEnd> {
    const { read, environment, now } = this.options;
    const asked = now();
    const request = new AbortController();
    const cleanups: (() => void)[] = [];
    try {
      return await new Promise<ReadEnd>((resolve) => {
        let hidden = !environment.visible();
        const fail = (error: unknown) => resolve({ error, away: hidden || !environment.online() });
        const overdue = () => fail(new ApiException(0, 'Network error: the send was not answered in time'));
        const timer =
          left <= SPARK_SEND_READ_TIMEOUT_MS
            ? setTimeout(() => resolve('over'), left)
            : setTimeout(overdue, SPARK_SEND_READ_TIMEOUT_MS);
        // An answer after the time limit counts as lost, also when a throttled page has not run the timer yet.
        const inTime = (end: () => void) => (now() - asked < SPARK_SEND_READ_TIMEOUT_MS ? end() : overdue());
        cleanups.push(
          () => clearTimeout(timer),
          environment.subscribe(() => {
            if (!environment.online()) resolve('offline');
            else if (!environment.visible()) hidden = true;
            else if (hidden) resolve('visible');
          }),
          this.whenStopped(() => resolve('stopped')),
        );
        read(query, request.signal).then(
          (answer) => inTime(() => resolve({ answer })),
          (error: unknown) => inTime(() => fail(error)),
        );
      });
    } finally {
      cleanups.forEach((cleanup) => cleanup());
      request.abort();
    }
  }

  private async sleep(ms: number): Promise<void> {
    const cleanups: (() => void)[] = [];
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      cleanups.push(() => clearTimeout(timer), this.whenStopped(resolve));
    });
    cleanups.forEach((cleanup) => cleanup());
  }

  private whenStopped(end: () => void): () => void {
    const { onStop } = this.options;
    if (!onStop) return () => undefined;
    return onStop(() => {
      this.stopped = true;
      end();
    });
  }
}
