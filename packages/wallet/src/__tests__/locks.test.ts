import { IdleLock } from '../session/idle-lock';
import { TabLock } from '../session/tab-lock';

class FakeEventTarget {
  private readonly listeners = new Map<string, Set<() => void>>();
  private visibilityState = 'visible';

  addEventListener(type: string, listener: () => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }

  hide(): void {
    this.visibilityState = 'hidden';
    this.dispatch('visibilitychange');
  }

  show(): void {
    this.visibilityState = 'visible';
    this.dispatch('visibilitychange');
  }
}

describe('IdleLock', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('locks after the delay without activity', () => {
    const target = new FakeEventTarget();
    const onIdle = jest.fn();
    let now = 1_000_000;
    new IdleLock({ delay: 60_000, onIdle, target, now: () => now });

    now += 59_999;
    jest.advanceTimersByTime(59_999);
    expect(onIdle).not.toHaveBeenCalled();

    now += 1;
    jest.advanceTimersByTime(1);
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('activity pushes the lock back', () => {
    const target = new FakeEventTarget();
    const onIdle = jest.fn();
    let now = 0;
    new IdleLock({ delay: 1_000, onIdle, target, now: () => now });

    now += 29_999;
    jest.advanceTimersByTime(29_999);
    target.dispatch('pointerdown'); // touch at t=29'999
    now += 1;
    jest.advanceTimersByTime(1); // first 30 s tick: only 1 ms since the touch
    expect(onIdle).not.toHaveBeenCalled();

    now += 29_999;
    jest.advanceTimersByTime(29_999);
    now += 1;
    jest.advanceTimersByTime(1); // second tick: 30 s since the touch
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it('does not lock a numeric delay while hidden and locks once the page is visible again', () => {
    const target = new FakeEventTarget();
    const onIdle = jest.fn();
    let now = 0;
    new IdleLock({ delay: 60_000, onIdle, target, now: () => now });

    target.hide();
    now += 90_000;
    jest.advanceTimersByTime(90_000);
    expect(onIdle).not.toHaveBeenCalled();

    target.show();
    expect(onIdle).toHaveBeenCalledTimes(1);
  });

  it("locks on hidden in 'tab' mode and stops afterwards", () => {
    const target = new FakeEventTarget();
    const onIdle = jest.fn();
    const lock = new IdleLock({ delay: 'tab', onIdle, target });

    target.hide();
    expect(onIdle).toHaveBeenCalledTimes(1);
    lock.stop();
  });
});

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('TabLock', () => {
  /** Real Web Locks semantics: request() settles when the callback promise settles; a steal rejects it. */
  function locks() {
    const holders: { rejectRequest: (error: Error) => void }[] = [];
    const request = (
      _name: string,
      options: { ifAvailable?: boolean; steal?: boolean },
      callback: (lock: unknown) => Promise<void>,
    ) =>
      new Promise<undefined | 'acquired'>((resolveRequest, rejectRequest) => {
        const holder: { rejectRequest: (error: Error) => void } = { rejectRequest };
        if (options.steal) {
          for (const existing of holders.splice(0)) existing.rejectRequest(new Error('stolen'));
          holders.push(holder);
          void Promise.resolve(callback({}))
            .catch(() => undefined)
            .finally(() => {
              const index = holders.indexOf(holder);
              if (index >= 0) holders.splice(index, 1);
            });
          return; // stays pending while the callback holds the lock
        }
        if (options.ifAvailable) {
          if (holders.length > 0) {
            void Promise.resolve(callback(null))
              .catch(() => undefined)
              .finally(() => resolveRequest(undefined));
            return;
          }
          holders.push(holder);
          void Promise.resolve(callback({}))
            .catch(() => undefined)
            .finally(() => {
              const index = holders.indexOf(holder);
              if (index >= 0) holders.splice(index, 1);
            });
          return;
        }
        resolveRequest(undefined);
      });
    return { request };
  }

  it('acquires when free and reports busy while another tab holds the lock', async () => {
    const manager = locks();
    const first = new TabLock(manager as never);
    expect(await first.acquire()).toBe('acquired');

    const second = new TabLock(manager as never);
    expect(await second.acquire()).toBe('busy');
    expect(second.isHeld).toBe(false);
    expect(first.isHeld).toBe(true);

    first.release();
    await flush();
    expect(await second.acquire()).toBe('acquired');
  });

  it('takeOver releases the previous holder and informs its lost handler', async () => {
    const manager = locks();
    const first = new TabLock(manager as never);
    await first.acquire();
    const onLost = jest.fn();
    first.onLost(onLost);

    const second = new TabLock(manager as never);
    second.takeOver();
    await flush();

    expect(second.isHeld).toBe(true);
    expect(first.isHeld).toBe(false);
    expect(onLost).toHaveBeenCalledTimes(1);

    first.takeOver();
    await flush();
    expect(first.isHeld).toBe(true);

    second.takeOver();
    await flush();
    expect(onLost).toHaveBeenCalledTimes(2);
    expect(first.isHeld).toBe(false);
  });

  it('release after takeOver frees the lock so another tab can acquire', async () => {
    const manager = locks();
    const first = new TabLock(manager as never);
    await first.acquire();

    const second = new TabLock(manager as never);
    second.takeOver();
    await flush();
    expect(second.isHeld).toBe(true);

    second.release();
    await flush();

    const third = new TabLock(manager as never);
    expect(await third.acquire()).toBe('acquired');
  });
});

describe('TabLock with grants that arrive later', () => {
  type Pending = { options: { ifAvailable?: boolean; steal?: boolean }; claims: boolean; run: () => void };

  /**
   * Web Locks semantics with a grant the test gives: request() waits until grant(); a steal rejects the current
   * holder. Like the browser, an ifAvailable request is decided when it is made: it gets null while another request
   * holds the lock or waits for it (a queued request counts). A holder counts until its callback has settled, so
   * two grants in one turn let the second steal from the first.
   */
  function deferredLocks() {
    const pending: Pending[] = [];
    let holder: { reject: (error: Error) => void } | undefined;
    const request = (
      _name: string,
      options: { ifAvailable?: boolean; steal?: boolean },
      callback: (lock: unknown) => Promise<void>,
    ) =>
      new Promise<undefined | 'acquired'>((resolveRequest, rejectRequest) => {
        const available = !options.ifAvailable || (holder === undefined && !pending.some((entry) => entry.claims));
        pending.push({
          options,
          claims: available,
          run: () => {
            if (!available) {
              void callback(null).finally(() => resolveRequest(undefined));
              return;
            }
            if (options.steal && holder) holder.reject(new Error('stolen'));
            const self = { reject: rejectRequest };
            holder = self;
            void callback({}).then(
              () => {
                if (holder === self) holder = undefined;
                resolveRequest(undefined);
              },
              () => undefined,
            );
          },
        });
      });
    // Waits first, so a request that a claim sends only after its tab's previous request ended is there.
    const grant = async (): Promise<void> => {
      await flush();
      pending.shift()?.run();
      await flush();
    };
    return { manager: { request }, pending, grant, held: () => holder !== undefined };
  }

  it('takeOver resolves once the browser granted the lock', async () => {
    const locks = deferredLocks();
    const tab = new TabLock(locks.manager as never);
    let granted = false;
    const takeOver = tab.takeOver().then(() => (granted = true));
    await flush();
    expect(granted).toBe(false);
    await locks.grant();
    await takeOver;
    expect(granted).toBe(true);
    expect(tab.isHeld).toBe(true);
  });

  it('a release before the grant of takeOver gives the lock back at the grant', async () => {
    const locks = deferredLocks();
    const tab = new TabLock(locks.manager as never);
    const onLost = jest.fn();
    tab.onLost(onLost);
    const takeOver = tab.takeOver();
    tab.release();
    await locks.grant();
    await takeOver;
    expect(tab.isHeld).toBe(false);
    expect(locks.held()).toBe(false);
    expect(onLost).not.toHaveBeenCalled();

    // The next claim of the same tab and of another tab find the lock free.
    const acquire = tab.acquire();
    await locks.grant();
    await expect(acquire).resolves.toBe('acquired');
    tab.release();
    await flush();
    const other = new TabLock(locks.manager as never);
    const otherAcquire = other.acquire();
    await locks.grant();
    await expect(otherAcquire).resolves.toBe('acquired');
  });

  it('a release before the grant of acquire answers busy and leaves the lock free', async () => {
    const locks = deferredLocks();
    const tab = new TabLock(locks.manager as never);
    const acquire = tab.acquire();
    tab.release();
    await locks.grant();
    await expect(acquire).resolves.toBe('busy');
    expect(tab.isHeld).toBe(false);
    expect(locks.held()).toBe(false);
  });

  it('a second takeOver before the first grant holds the lock and informs nobody', async () => {
    const locks = deferredLocks();
    const tab = new TabLock(locks.manager as never);
    const onLost = jest.fn();
    tab.onLost(onLost);
    // Each caller sees the lock held once its takeOver resolves, also the one whose claim was replaced.
    const first = tab.takeOver().then(() => tab.isHeld);
    const second = tab.takeOver().then(() => tab.isHeld);
    await locks.grant();
    await locks.grant();
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(tab.isHeld).toBe(true);
    expect(onLost).not.toHaveBeenCalled();
  });

  it('a second takeOver that steals from the first in the same turn informs nobody', async () => {
    const locks = deferredLocks();
    const tab = new TabLock(locks.manager as never);
    const onLost = jest.fn();
    tab.onLost(onLost);
    const first = tab.takeOver().then(() => tab.isHeld);
    const second = tab.takeOver().then(() => tab.isHeld);
    locks.pending.shift()?.run();
    locks.pending.shift()?.run();
    await flush();
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(tab.isHeld).toBe(true);
    expect(onLost).not.toHaveBeenCalled();
  });

  it('steals nothing from itself: takeOver and acquire of a holding tab send no request', async () => {
    const locks = deferredLocks();
    const tab = new TabLock(locks.manager as never);
    const acquire = tab.acquire();
    await locks.grant();
    await expect(acquire).resolves.toBe('acquired');
    await tab.takeOver();
    await expect(tab.acquire()).resolves.toBe('acquired');
    expect(locks.pending).toHaveLength(0);
    expect(tab.isHeld).toBe(true);
  });

  it('treats every claim as granted without Web Locks', async () => {
    // null, not undefined: undefined takes the default, the browser's (and Node's) navigator.locks.
    const tab = new TabLock(null as never);
    await expect(tab.acquire()).resolves.toBe('acquired');
    tab.release();
    expect(tab.isHeld).toBe(false);
    await tab.takeOver();
    expect(tab.isHeld).toBe(true);
  });

  it("takes the runtime's navigator.locks by default, and grants every claim where there is no navigator", async () => {
    const own = new TabLock();
    await expect(own.acquire()).resolves.toBe('acquired');
    own.release();

    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: undefined });
    try {
      const tab = new TabLock();
      await expect(tab.acquire()).resolves.toBe('acquired');
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });

  it('answers busy while another tab holds the lock and keeps no claim', async () => {
    const locks = deferredLocks();
    const holder = new TabLock(locks.manager as never);
    const held = holder.acquire();
    await locks.grant();
    await held;
    const tab = new TabLock(locks.manager as never);
    const acquire = tab.acquire();
    await locks.grant();
    await expect(acquire).resolves.toBe('busy');
    expect(tab.isHeld).toBe(false);
  });

  it('still informs the lost handler when another tab steals a held lock', async () => {
    const locks = deferredLocks();
    const tab = new TabLock(locks.manager as never);
    const onLost = jest.fn();
    tab.onLost(onLost);
    const acquire = tab.acquire();
    await locks.grant();
    await acquire;
    const other = new TabLock(locks.manager as never);
    const takeOver = other.takeOver();
    await locks.grant();
    await takeOver;
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(tab.isHeld).toBe(false);
    expect(other.isHeld).toBe(true);
  });

  it('two acquire calls in one turn send one request and both answer acquired', async () => {
    const locks = deferredLocks();
    const tab = new TabLock(locks.manager as never);
    const first = tab.acquire();
    const second = tab.acquire();
    expect(locks.pending).toHaveLength(1);
    await locks.grant();
    await expect(Promise.all([first, second])).resolves.toEqual(['acquired', 'acquired']);
    expect(tab.isHeld).toBe(true);
    expect(locks.held()).toBe(true);
  });

  it('two acquire calls in one turn both answer busy while another tab holds the lock', async () => {
    const locks = deferredLocks();
    const other = new TabLock(locks.manager as never);
    const held = other.acquire();
    await locks.grant();
    await held;

    const tab = new TabLock(locks.manager as never);
    const first = tab.acquire();
    const second = tab.acquire();
    await locks.grant();
    await expect(Promise.all([first, second])).resolves.toEqual(['busy', 'busy']);
    expect(tab.isHeld).toBe(false);
    expect(other.isHeld).toBe(true);
  });

  it('an acquire right after takeOver keeps the steal and answers what it brought', async () => {
    const locks = deferredLocks();
    const other = new TabLock(locks.manager as never);
    const held = other.acquire();
    await locks.grant();
    await held;

    const tab = new TabLock(locks.manager as never);
    const takeOver = tab.takeOver();
    const acquire = tab.acquire();
    await locks.grant();
    await takeOver;
    await expect(acquire).resolves.toBe('acquired');
    expect(tab.isHeld).toBe(true);
    expect(other.isHeld).toBe(false);
    expect(locks.held()).toBe(true);
  });

  it('a takeOver that replaces an unanswered acquire answers that acquire with its result', async () => {
    const locks = deferredLocks();
    const other = new TabLock(locks.manager as never);
    const held = other.acquire();
    await locks.grant();
    await held;

    const tab = new TabLock(locks.manager as never);
    const acquire = tab.acquire();
    const takeOver = tab.takeOver();
    await locks.grant(); // the acquire: busy, the other tab holds the lock
    await locks.grant(); // the steal
    await takeOver;
    await expect(acquire).resolves.toBe('acquired');
    expect(tab.isHeld).toBe(true);
  });

  it('acquire, release and acquire in one turn end with the lock held, as in a remounted effect', async () => {
    const locks = deferredLocks();
    const tab = new TabLock(locks.manager as never);
    const first = tab.acquire();
    tab.release();
    const second = tab.acquire();
    expect(locks.pending).toHaveLength(1); // the second request waits until the first one ended
    await locks.grant();
    await locks.grant();
    await expect(first).resolves.toBe('busy');
    await expect(second).resolves.toBe('acquired');
    expect(tab.isHeld).toBe(true);
    expect(locks.held()).toBe(true);
  });

  it('a held lock, released and claimed again in one turn, is acquired again', async () => {
    const locks = deferredLocks();
    const tab = new TabLock(locks.manager as never);
    const first = tab.acquire();
    await locks.grant();
    await first;
    tab.release();
    const again = tab.acquire();
    await locks.grant();
    await expect(again).resolves.toBe('acquired');
    expect(locks.held()).toBe(true);
  });

  it('a claim released again while it waited for the previous request sends nothing', async () => {
    const locks = deferredLocks();
    const tab = new TabLock(locks.manager as never);
    const first = tab.acquire();
    tab.release();
    const second = tab.acquire();
    tab.release();
    await locks.grant();
    await flush();
    await expect(first).resolves.toBe('busy');
    await expect(second).resolves.toBe('busy');
    expect(locks.pending).toHaveLength(0);
    expect(locks.held()).toBe(false);
  });
});
