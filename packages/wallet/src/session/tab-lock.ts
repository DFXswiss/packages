/** Web Locks surface the wallet needs (browsers and fakes in tests). */
export interface LockManagerLike {
  request(
    name: string,
    options: { mode?: string; ifAvailable?: boolean; steal?: boolean },
    callback: (lock: unknown) => Promise<void>,
  ): Promise<undefined | 'acquired'>;
}

/**
 * Whether this tab owns the wallet (X24): one open wallet per browser, "use here" steals the lock. The
 * lock is held from inside the request callback; a stolen lock rejects the request and informs the
 * `onLost` handlers, exactly like the Web Locks API.
 */
export class TabLock {
  private held = false;
  private lostHandlers: (() => void)[] = [];
  private releaseResolver?: () => void;
  // Counts the requests of this tab and the releases. A grant whose request is no longer the newest (a release or a
  // newer request of this tab came first) gives the lock back at once instead of holding it.
  private generation = 0;

  constructor(
    private readonly locks: LockManagerLike | undefined = (
      globalThis.navigator as unknown as { locks?: LockManagerLike }
    )?.locks,
    private readonly name = 'dfx-wallet',
  ) {}

  get isHeld(): boolean {
    return this.held;
  }

  /** Acquires the lock when free; never waits. A tab that already holds the lock keeps it. */
  acquire(): Promise<'acquired' | 'busy'> {
    const locks = this.locks;
    if (!locks) {
      this.held = true;
      return Promise.resolve('acquired');
    }
    if (this.held) return Promise.resolve('acquired');
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result: 'acquired' | 'busy'): void => {
        if (!settled) {
          settled = true;
          resolve(result);
        }
      };

      const generation = ++this.generation;
      void locks
        .request(this.name, { ifAvailable: true }, async (lock) => {
          if (lock == null || generation !== this.generation) {
            finish('busy');
            return;
          }
          await this.hold(() => finish('acquired'));
        })
        .catch(() => this.onStolen(generation))
        // A granted claim has answered already; any other end of the request is no claim.
        .finally(() => finish('busy'));
    });
  }

  /**
   * "Use here": takes the lock from the other tab; the loser is informed through `onLost`. Resolves once the browser
   * granted the lock (or the request ended without it). A tab that already holds the lock keeps it and steals nothing
   * from itself. A release() before the grant takes effect at the grant: the lock goes back at once.
   */
  takeOver(): Promise<void> {
    const locks = this.locks;
    if (!locks) {
      this.held = true;
      return Promise.resolve();
    }
    if (this.held) return Promise.resolve();
    const generation = ++this.generation;
    return new Promise<void>((resolve) => {
      void locks
        .request(this.name, { steal: true }, async () => {
          if (generation !== this.generation) {
            resolve();
            return;
          }
          await this.hold(resolve);
        })
        .catch(() => this.onStolen(generation))
        .finally(() => resolve());
    });
  }

  onLost(callback: () => void): void {
    this.lostHandlers.push(callback);
  }

  release(): void {
    this.generation += 1;
    this.held = false;
    this.releaseResolver?.();
    this.releaseResolver = undefined;
  }

  // Holds the granted lock until release(), which also clears `held`; `granted` runs once the lock is held.
  private async hold(granted: () => void): Promise<void> {
    this.held = true;
    const released = new Promise<void>((resolveRelease) => (this.releaseResolver = resolveRelease));
    granted();
    await released;
  }

  // The lock of a request was stolen. Only the newest request of this tab can lose the wallet: a request this tab
  // replaced (a newer request or a release) may be stolen by this tab's own newer request, which informs nobody.
  private onStolen(generation: number): void {
    if (generation !== this.generation) return;
    this.held = false;
    for (const handler of this.lostHandlers) handler();
  }
}
