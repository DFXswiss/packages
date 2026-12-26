import { ParallelLane } from '../util/parallel-lane';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ParallelLane', () => {
  it.each([0, -1, 1.5, Number.NaN])('refuses the limit %p', (limit) => {
    expect(() => new ParallelLane(limit)).toThrow(RangeError);
  });

  it('settles at once without a task', async () => {
    const lane = new ParallelLane(2);
    expect(await lane.settled()).toEqual([]);
    expect(lane.failed).toBe(false);
  });

  it('runs at most `limit` tasks at once, in the order they were added', async () => {
    const lane = new ParallelLane(2);
    const tasks = [deferred(), deferred(), deferred()];
    const started: number[] = [];
    tasks.forEach((task, i) =>
      lane.add(() => {
        started.push(i);
        return task.promise;
      }),
    );
    expect(started).toEqual([0, 1]);
    let settled = false;
    const done = lane.settled().then((errors) => {
      settled = true;
      return errors;
    });
    tasks[1].resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual([0, 1, 2]);
    tasks[0].resolve();
    tasks[2].resolve();
    expect(await done).toEqual([]);
    expect(settled).toBe(true);
  });

  it('keeps going after a failed task and answers every error in order', async () => {
    const lane = new ParallelLane(1);
    const first = new Error('first');
    const ran: string[] = [];
    lane.add(async () => {
      ran.push('a');
      throw first;
    });
    lane.add(() => {
      ran.push('b');
      throw 'second';
    });
    lane.add(async () => {
      ran.push('c');
    });
    const errors = await lane.settled();
    expect(ran).toEqual(['a', 'b', 'c']);
    expect(errors).toEqual([first, 'second']);
    expect(lane.failed).toBe(true);
  });

  it('waits for a task added while it waits', async () => {
    const lane = new ParallelLane(1);
    const first = deferred();
    const second = deferred();
    lane.add(() => first.promise);
    const done = lane.settled();
    lane.add(() => second.promise);
    first.resolve();
    let settled = false;
    void done.then(() => (settled = true));
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(settled).toBe(false);
    second.reject(new Error('late'));
    expect(await done).toEqual([new Error('late')]);
  });
});
