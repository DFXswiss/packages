/** First retry delay; doubles per failed attempt up to {@link SPARK_RETRY_MAX_MS}. */
export const SPARK_RETRY_BASE_MS = 2_000;
export const SPARK_RETRY_MAX_MS = 60_000;
/** Each retry delay varies by up to ±20 % so that many tabs do not retry in step. */
export const SPARK_RETRY_JITTER = 0.2;

/** Visibility and connectivity of the page: the device session runs only while the page is visible and online. */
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

/** Retry delay after the `attempt`-th failure (1-based): 2 s doubling to 60 s, ±20 % jitter. */
export function sparkRetryDelay(attempt: number, random: () => number = Math.random): number {
  const exponent = Math.max(0, Math.min(attempt - 1, 30));
  const base = Math.min(SPARK_RETRY_MAX_MS, SPARK_RETRY_BASE_MS * 2 ** exponent);
  const jitter = base * SPARK_RETRY_JITTER * (random() * 2 - 1);
  return Math.max(0, Math.round(base + jitter));
}
