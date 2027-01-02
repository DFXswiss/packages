import { ApiError } from './definitions/error';

/**
 * The pauses before the second to the sixth attempt of a one-shot load, in milliseconds. A restart of the API answers
 * 503 for 13 to 25 s; the pauses add up to 30 s, so the last attempt starts at least 30 s after the first one failed.
 * They double, so a short outage is over after one or three seconds and a long one costs six requests at most.
 */
export const LOAD_RETRY_PAUSES_MS: readonly number[] = [1000, 2000, 4000, 8000, 15000];

export interface RetryLoadHandlers<T> {
  /** The answer of the load. Called at most once, never after the cancel and never for an answer of an old session. */
  onData: (data: T) => void;
  /** The error that ended the load: one that is not repeated, or the one of the last attempt. Called at most once. */
  onError: (error: unknown) => void;
  /** Called exactly once, when the load is over: after the data, after the error, or at the cancel. */
  onEnd?: () => void;
  /**
   * What the load belongs to, for example the auth token. It is read before every attempt and at its answer: an answer
   * that arrives under another value is dropped, and the load is asked again for the current one as the next attempt,
   * or ended when there is none (`undefined`).
   */
  session?: () => unknown;
}

/**
 * Whether a failed load is worth another attempt: a network error (`statusCode` 0 of `useApi`) or an answer 5xx. A 4xx
 * (401 and 403 included) and any other error are final.
 */
export function isRetryableLoadError(error: unknown): boolean {
  const { httpStatus, statusCode } = (error ?? {}) as Partial<ApiError>;
  const status = typeof httpStatus === 'number' ? httpStatus : statusCode;
  return typeof status === 'number' && (status === 0 || (status >= 500 && status <= 599));
}

/**
 * Runs a load that a provider makes once (a GET without a body, never a request that changes something) and repeats
 * it after a network error or an answer 5xx: at most `pausesMs.length` more attempts, each after its pause. Returns the
 * cancel for the cleanup of the effect: after it no attempt starts and no answer is written.
 *
 * It is the one place of the rule, used by the contexts for their own loads, and not a retry inside `useApi`: there it
 * would also repeat requests that change something and every call an app makes and handles itself.
 */
export function retryLoad<T>(
  load: () => Promise<T>,
  handlers: RetryLoadHandlers<T>,
  pausesMs: readonly number[] = LOAD_RETRY_PAUSES_MS,
): () => void {
  let attempts = 0;
  let over = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function end(): void {
    over = true;
    handlers.onEnd?.();
  }

  function attempt(): void {
    attempts++;
    const session = handlers.session?.();
    // The load is called inside the promise, so one that throws counts as one that rejects.
    new Promise<T>((resolve) => resolve(load())).then(
      (data) => answered(session, false, data),
      (error: unknown) => answered(session, true, error),
    );
  }

  function answered(session: unknown, failed: boolean, answer: unknown): void {
    if (over) return;

    const attemptsLeft = attempts <= pausesMs.length;
    const current = handlers.session?.();
    if (current !== session) {
      // The answer of an old session is never written. The current session gets its own attempt.
      if (attemptsLeft && current !== undefined) attempt();
      else end();
    } else if (!failed) {
      try {
        handlers.onData(answer as T);
      } finally {
        end();
      }
    } else if (attemptsLeft && isRetryableLoadError(answer)) {
      timer = setTimeout(attempt, pausesMs[attempts - 1]);
    } else {
      try {
        handlers.onError(answer);
      } finally {
        end();
      }
    }
  }

  attempt();

  return () => {
    if (over) return;
    clearTimeout(timer);
    end();
  };
}
