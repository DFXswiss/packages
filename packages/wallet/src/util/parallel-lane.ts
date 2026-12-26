/**
 * Runs tasks with at most `limit` of them at a time, started in the order they were added. A task that fails does
 * not stop the others: its error is kept, and `settled` answers every error once all tasks have ended.
 */
export class ParallelLane {
  private readonly queue: (() => Promise<void>)[] = [];
  private readonly errors: unknown[] = [];
  private readonly waiting: (() => void)[] = [];
  private running = 0;

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError('The limit of a lane is a whole number above 0');
  }

  /** True once a task of this lane failed. */
  get failed(): boolean {
    return this.errors.length > 0;
  }

  /** Adds `task`; it starts at once while fewer than `limit` tasks run, else when one of them has ended. */
  add(task: () => Promise<void>): void {
    this.queue.push(task);
    this.next();
  }

  /** Waits until every task added so far (and every task added meanwhile) has ended; answers their errors in order. */
  async settled(): Promise<unknown[]> {
    if (this.running > 0) await new Promise<void>((resolve) => this.waiting.push(resolve));
    return [...this.errors];
  }

  private next(): void {
    while (this.running < this.limit && this.queue.length > 0) {
      const task = this.queue.shift() as () => Promise<void>;
      this.running++;
      let started: Promise<void>;
      try {
        started = task();
      } catch (error) {
        started = Promise.reject(error);
      }
      started
        .catch((error: unknown) => {
          this.errors.push(error);
        })
        .finally(() => {
          this.running--;
          this.next();
          if (this.running === 0) this.waiting.splice(0).forEach((resolve) => resolve());
        });
    }
  }
}
