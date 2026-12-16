import {
  browserEnvironment,
  BrowserScope,
  SPARK_RETRY_BASE_MS,
  SPARK_RETRY_JITTER,
  SPARK_RETRY_MAX_MS,
  sparkRetryDelay,
} from '../../spark/environment';

function target() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    listeners,
    addEventListener: jest.fn((type: string, listener: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(listener);
    }),
    removeEventListener: jest.fn((type: string, listener: () => void) => listeners.get(type)?.delete(listener)),
  };
}

describe('browserEnvironment', () => {
  it('reads visibility and connectivity and follows their events', () => {
    const document = { ...target(), visibilityState: 'visible' };
    const window = target();
    const scope: BrowserScope = { ...window, document, navigator: { onLine: true } };
    const environment = browserEnvironment(scope);
    expect(environment.visible()).toBe(true);
    expect(environment.online()).toBe(true);

    document.visibilityState = 'hidden';
    (scope.navigator as { onLine: boolean }).onLine = false;
    expect(environment.visible()).toBe(false);
    expect(environment.online()).toBe(false);

    const onChange = jest.fn();
    const unsubscribe = environment.subscribe(onChange);
    expect(document.listeners.get('visibilitychange')?.has(onChange)).toBe(true);
    expect(window.listeners.get('online')?.has(onChange)).toBe(true);
    expect(window.listeners.get('offline')?.has(onChange)).toBe(true);
    unsubscribe();
    expect(document.listeners.get('visibilitychange')?.size).toBe(0);
    expect(window.listeners.get('online')?.size).toBe(0);
    expect(window.listeners.get('offline')?.size).toBe(0);
  });

  it('counts as visible and online without a document or navigator', () => {
    const environment = browserEnvironment({});
    expect(environment.visible()).toBe(true);
    expect(environment.online()).toBe(true);
    expect(() => environment.subscribe(jest.fn())()).not.toThrow();
  });

  it('uses the global scope by default', () => {
    const environment = browserEnvironment();
    expect(typeof environment.visible()).toBe('boolean');
    expect(typeof environment.online()).toBe('boolean');
    expect(() => environment.subscribe(jest.fn())()).not.toThrow();
  });
});

describe('sparkRetryDelay', () => {
  it('doubles from 2 s up to 60 s', () => {
    const middle = () => 0.5;
    expect(sparkRetryDelay(1, middle)).toBe(SPARK_RETRY_BASE_MS);
    expect(sparkRetryDelay(2, middle)).toBe(4_000);
    expect(sparkRetryDelay(5, middle)).toBe(32_000);
    expect(sparkRetryDelay(6, middle)).toBe(SPARK_RETRY_MAX_MS);
    expect(sparkRetryDelay(1000, middle)).toBe(SPARK_RETRY_MAX_MS);
    expect(sparkRetryDelay(0, middle)).toBe(SPARK_RETRY_BASE_MS);
  });

  it('varies by at most ±20 %', () => {
    expect(sparkRetryDelay(1, () => 0)).toBe(SPARK_RETRY_BASE_MS * (1 - SPARK_RETRY_JITTER));
    expect(sparkRetryDelay(1, () => 1)).toBe(SPARK_RETRY_BASE_MS * (1 + SPARK_RETRY_JITTER));
    const delay = sparkRetryDelay(3);
    expect(delay).toBeGreaterThanOrEqual(8_000 * 0.8);
    expect(delay).toBeLessThanOrEqual(8_000 * 1.2);
  });
});
