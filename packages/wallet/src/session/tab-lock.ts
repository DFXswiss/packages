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
 *
 * Claims of one tab never race each other in the browser: a claim while another claim of the tab is still
 * unanswered gets the answer of that claim, and a new request goes out only once the tab's previous request has
 * ended (its lock is given back). Only `takeOver()` replaces an unanswered claim at once, because a steal needs no
 * free lock.
 */
export class TabLock {
  private held = false;
  private lostHandlers: (() => void)[] = [];
  private releaseResolver?: () => void;
  // Counts the claims of this tab and the releases. A grant whose claim is no longer the newest (a release or a
  // newer claim of this tab came first) gives the lock back at once instead of holding it.
  private generation = 0;
  // The generation of the newest release.
  private released = 0;
  // Settles once the newest claim of this tab has its answer; unset when there is no unanswered claim.
  private claim?: Promise<void>;
  // Settles once the newest request this tab sent has ended; unset when no request of this tab is open.
  private open?: Promise<void>;

  constructor(
    private readonly locks: LockManagerLike | undefined = (
      globalThis.navigator as unknown as { locks?: LockManagerLike }
    )?.locks,
    private readonly name = 'dfx-wallet',
  ) {}

  get isHeld(): boolean {
    return this.held;
  }

  /**
   * Acquires the lock when free; never waits for another tab. A tab that already holds the lock keeps it; a claim
   * of this tab that is still unanswered answers this call too.
   */
  acquire(): Promise<'acquired' | 'busy'> {
    const locks = this.locks;
    if (!locks) {
      this.held = true;
      return Promise.resolve('acquired');
    }
    if (this.held) return Promise.resolve('acquired');
    if (this.claim) return this.claim.then(() => this.answer());

    const generation = ++this.generation;
    let answered!: (result: 'acquired' | 'busy') => void;
    const result = new Promise<'acquired' | 'busy'>((resolve) => (answered = resolve));
    const claim = this.track(result);
    let settled = false;
    const finish = (value: 'acquired' | 'busy'): void => {
      if (settled) return;
      settled = true;
      // A newer claim of this tab replaced this one (and no release came after it): answer what that claim brought.
      if (value === 'busy' && this.released < generation && this.claim && this.claim !== claim) {
        void this.claim.then(() => answered(this.answer()));
        return;
      }
      answered(value);
    };

    const send = (): Promise<void> => {
      // Released or replaced while the previous request of this tab was ending: no request any more.
      if (generation !== this.generation) return Promise.resolve();
      return this.sent(
        locks.request(this.name, { ifAvailable: true }, async (lock) => {
          if (lock == null || generation !== this.generation) return;
          await this.hold(() => finish('acquired'));
        }),
        generation,
      );
    };
    // A granted claim has answered already; any other end of the request is no claim.
    void (this.open ? this.open.then(send) : send()).finally(() => finish('busy'));
    return result;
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
    let granted!: () => void;
    const result = new Promise<void>((resolve) => (granted = resolve));
    const claim = this.track(result);
    void this.sent(
      locks.request(this.name, { steal: true }, async () => {
        if (generation !== this.generation) return;
        await this.hold(granted);
      }),
      generation,
    ).finally(() => {
      // A newer claim of this tab replaced this one (and no release came after it): resolve once that claim has its
      // answer, so the caller sees the lock that claim brought.
      if (this.released < generation && this.claim && this.claim !== claim) void this.claim.then(granted);
      else granted();
    });
    return result;
  }

  onLost(callback: () => void): void {
    this.lostHandlers.push(callback);
  }

  release(): void {
    this.generation += 1;
    this.released = this.generation;
    this.claim = undefined;
    this.held = false;
    this.releaseResolver?.();
    this.releaseResolver = undefined;
  }

  private answer(): 'acquired' | 'busy' {
    return this.held ? 'acquired' : 'busy';
  }

  // Makes `result` the newest unanswered claim of this tab until it has its answer.
  private track(result: Promise<unknown>): Promise<void> {
    const claim = result.then(() => undefined);
    this.claim = claim;
    void claim.then(() => {
      if (this.claim === claim) this.claim = undefined;
    });
    return claim;
  }

  // Keeps `request` as the open request of this tab until it ended; a stolen lock informs the lost handlers.
  private sent(request: Promise<unknown>, generation: number): Promise<void> {
    const ended = request.then(
      () => undefined,
      () => this.onStolen(generation),
    );
    this.open = ended;
    void ended.then(() => {
      if (this.open === ended) this.open = undefined;
    });
    return ended;
  }

  // Holds the granted lock until release(), which also clears `held`; `granted` runs once the lock is held.
  private async hold(granted: () => void): Promise<void> {
    this.held = true;
    const released = new Promise<void>((resolveRelease) => (this.releaseResolver = resolveRelease));
    granted();
    await released;
  }

  // The lock of a request was stolen. Only the newest claim of this tab can lose the wallet: a request this tab
  // replaced (a newer claim or a release) may be stolen by this tab's own newer claim, which informs nobody.
  private onStolen(generation: number): void {
    if (generation !== this.generation) return;
    this.held = false;
    for (const handler of this.lostHandlers) handler();
  }
}
