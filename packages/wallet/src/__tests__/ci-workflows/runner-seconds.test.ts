// Job-level accounting of one CI event (./runner-seconds.js) and the measured push of develop (./measured-events.ts).
// The tests read no GitHub API: fresh runs are evaluated with the script itself. The budget is the one of the A38 method
// (CONTRIBUTING.md, "Default CI budget").
import { LIMIT, evaluateEvent, jobsOf, limitOf, report, seconds } from './runner-seconds';
import { MEASURED_EVENT, MeasuredJob } from './measured-events';

const T0 = Date.parse('2026-12-19T10:00:00Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString().replace('.000', '');
let nextId = 1;
const ran = (secs: number, extra: Partial<MeasuredJob> = {}): MeasuredJob => ({
  id: nextId++,
  name: 'job',
  status: 'completed',
  conclusion: 'success',
  started_at: at(0),
  completed_at: at(secs),
  runner_id: 7,
  ...extra,
});
const run = (id: number, jobs: MeasuredJob[] | null, extra: Record<string, unknown> = {}) => ({
  id,
  workflow: `w${id}`,
  event: 'push',
  attempt: 1,
  status: 'completed',
  conclusion: 'success',
  jobs,
  ...extra,
});
const event = (...runs: ReturnType<typeof run>[]) => ({ branch: 'develop', change: 'push', runs });

describe('the runner-seconds of one event', () => {
  it('passes exactly 600 seconds and fails 601', () => {
    expect(LIMIT).toBe(600);
    expect(evaluateEvent(event(run(1, [ran(300), ran(300)])))).toMatchObject({ total: 600, status: 'pass' });
    expect(evaluateEvent(event(run(1, [ran(300)]), run(2, [ran(301)])))).toMatchObject({ total: 601, status: 'over' });
  });

  it('adds parallel jobs, failures and work up to a cancellation', () => {
    const jobs = [ran(120), ran(120), ran(30, { conclusion: 'failure' }), ran(45, { conclusion: 'cancelled' })];
    expect(evaluateEvent(event(run(1, jobs)))).toMatchObject({ total: 315, status: 'pass' });
  });

  it('counts a job ID once, also when two runs or a run listed twice name it', () => {
    const shared = ran(200);
    const r = evaluateEvent(event(run(1, [shared]), run(2, [shared, ran(10)]), run(1, [ran(500)])));
    expect(r.total).toBe(210);
    expect(r.runs.map((x) => [x.id, x.seconds])).toEqual([
      [1, 200],
      [2, 10],
    ]);
  });

  it('counts no skipped job, no job without a runner and no queue time', () => {
    const queued = { ...ran(60), started_at: at(30) };
    const jobs = [
      ran(500, { conclusion: 'skipped' }),
      ran(500, { runner_id: 0, conclusion: 'cancelled' }),
      ran(500, { runner_id: null }),
      queued,
    ];
    expect(evaluateEvent(event(run(1, jobs)))).toMatchObject({ total: 30, status: 'pass' });
  });

  it('marks an unfinished job partial and a run without jobs unknown, never 0 and never a pass', () => {
    const open = ran(0, { status: 'in_progress', conclusion: null, completed_at: null });
    expect(evaluateEvent(event(run(1, [ran(100), open])))).toMatchObject({ total: 100, status: 'partial' });
    const r = evaluateEvent(event(run(1, [ran(100)]), run(2, null)));
    expect(r).toMatchObject({ total: 100, status: 'unknown' });
    expect(r.runs[1]).toMatchObject({ id: 2, seconds: null });
  });

  it('marks a queued or waiting job without a runner partial, also when no job of the run started', () => {
    const waiting = (status: string) =>
      ran(0, { status, conclusion: null, started_at: null, completed_at: null, runner_id: null });
    expect(evaluateEvent(event(run(1, [ran(100), waiting('queued')])))).toMatchObject({
      total: 100,
      status: 'partial',
    });
    expect(evaluateEvent(event(run(1, [ran(100), waiting('waiting')])))).toMatchObject({ status: 'partial' });
    expect(evaluateEvent(event(run(1, [waiting('queued'), waiting('queued')])))).toMatchObject({
      total: 0,
      status: 'partial',
    });
  });

  it('refuses a limit that is no positive whole number', () => {
    expect(limitOf(undefined)).toBe(600);
    expect(limitOf('299')).toBe(299);
    for (const bad of ['NaN', 'abc', '0', '-1', '1.5', '', '1e3']) expect(() => limitOf(bad)).toThrow('positive whole');
    for (const bad of [NaN, 0, 1.5]) expect(() => evaluateEvent(event(run(1, [ran(1)])), bad)).toThrow('invalid limit');
  });

  it('reports over the limit before partial or unknown', () => {
    const open = ran(0, { status: 'in_progress', conclusion: null, completed_at: null });
    expect(evaluateEvent(event(run(1, [ran(601), open]), run(2, null))).status).toBe('over');
  });

  it('lists retries and runs started by hand apart, without counting them', () => {
    const r = evaluateEvent(
      event(run(1, [ran(100)]), run(2, [ran(900)], { attempt: 2 }), run(3, [ran(900)], { manual: true })),
    );
    expect(r).toMatchObject({ total: 100, status: 'pass' });
    expect(r.separate.map((s: { id: number; why: string }) => [s.id, s.why])).toEqual([
      [2, 'retry (attempt 2)'],
      [3, 'started by hand'],
    ]);
  });

  it('keeps a retry with the run ID of its first attempt apart, in either order', () => {
    for (const runs of [
      [run(9, [ran(900)], { attempt: 2 }), run(9, [ran(500)])],
      [run(9, [ran(500)]), run(9, [ran(900)], { attempt: 2 })],
    ]) {
      const r = evaluateEvent(event(...runs));
      expect(r).toMatchObject({ total: 500, status: 'pass' });
      expect(r.separate).toEqual([{ id: 9, workflow: 'w9', why: 'retry (attempt 2)' }]);
    }
  });

  it('makes an event unknown for a run or job without a whole-number ID or attempt', () => {
    const noId = { ...run(0, [ran(900)]), id: undefined };
    expect(evaluateEvent(event(run(1, [ran(3)]), noId as never, noId as never))).toMatchObject({ status: 'unknown' });
    expect(evaluateEvent(event(run(1, [ran(3)], { attempt: '1' })))).toMatchObject({ total: 0, status: 'unknown' });
    expect(evaluateEvent(event(run(1, [ran(3)], { attempt: 0 })))).toMatchObject({ status: 'unknown' });
    const jobWithoutId = { ...ran(900), id: undefined };
    expect(evaluateEvent(event(run(1, [jobWithoutId as never])))).toMatchObject({ total: 0, status: 'unknown' });
  });

  it('marks a run that is not completed partial, also when its listed jobs are done or it lists none', () => {
    const open = { status: 'in_progress', conclusion: null };
    expect(evaluateEvent(event(run(1, [ran(3)], open)))).toMatchObject({ total: 3, status: 'partial' });
    expect(evaluateEvent(event(run(1, [], open)))).toMatchObject({ total: 0, status: 'partial' });
    expect(evaluateEvent(event(run(1, [ran(3)], { status: undefined })))).toMatchObject({ status: 'partial' });
    expect(evaluateEvent(event(run(1, [])))).toMatchObject({ total: 0, status: 'pass' });
  });

  it('marks a job time that is no valid duration partial instead of counting it', () => {
    expect(seconds(ran(5))).toBe(5);
    const bad = ran(900, { completed_at: '2026-12-19T10:75:00Z' });
    const backwards = ran(0, { started_at: at(900), completed_at: at(0) });
    expect(evaluateEvent(event(run(1, [bad])))).toMatchObject({ total: 0, status: 'partial' });
    expect(evaluateEvent(event(run(1, [backwards, ran(900)])), 1000)).toMatchObject({ total: 900, status: 'partial' });
  });

  it('blocks an event whose required check is held without a result, and costs a held run 0 s', () => {
    const held = { conclusion: 'action_required' };
    expect(evaluateEvent(event(run(1, [ran(100)]), run(2, [], held)))).toMatchObject({ total: 100, status: 'pass' });
    const r = evaluateEvent(event(run(1, [ran(100)]), run(2, [], { ...held, required: true })));
    expect(r).toMatchObject({ total: 100, status: 'blocked' });
    expect(r.blocked).toEqual([{ id: 2, workflow: 'w2', why: 'required check held for approval, no result' }]);
  });

  it('reads one page, the pages of --slurp and a list of jobs', () => {
    const a = ran(1);
    const b = ran(2);
    expect(jobsOf({ total_count: 1, jobs: [a] })).toEqual([a]);
    expect(jobsOf([{ jobs: [a] }, { jobs: [b] }])).toEqual([a, b]);
    expect(jobsOf([a, b])).toEqual([a, b]);
    expect(() => jobsOf({ message: 'API rate limit exceeded' })).toThrow('no jobs in the data');
    // An error body inside the pages of --slurp, or a page with a malformed job, is no job either.
    expect(() => jobsOf([{ message: 'API rate limit exceeded' }])).toThrow('no jobs in the data');
    expect(() => jobsOf([{ jobs: [a] }, { message: 'Bad credentials' }])).toThrow('no jobs in the data');
    expect(() => jobsOf({ jobs: [{ name: 'x' }] })).toThrow('no jobs in the data');
    expect(() => jobsOf(null)).toThrow('no jobs in the data');
  });

  it('prints every run, what it did not count and the status', () => {
    const r = evaluateEvent(event(run(1, [ran(100)]), run(2, null), run(3, [ran(5)], { attempt: 2 })));
    expect(report(r)).toBe(
      [
        'develop / push',
        '  1 w1: 1 assigned job(s), 100 s',
        '  2 w2: 0 assigned job(s), unknown',
        '  not counted: 3 w3: retry (attempt 2)',
        '  unknown: 2 w2: no readable jobs of the first attempt',
        '  total 100 s of 600 s: unknown',
      ].join('\n'),
    );
  });
});

describe('the measured push 8e186c5 of develop', () => {
  const r = evaluateEvent(MEASURED_EVENT);

  it('counts its six jobs to 362 s, a pass', () => {
    expect(r).toMatchObject({ total: 362, status: 'pass' });
    expect(
      r.runs.map((x: { workflow: string; assigned: number; seconds: number }) => [x.workflow, x.assigned, x.seconds]),
    ).toEqual([
      ['PR CI', 1, 291],
      ['Publish packages', 2, 54],
      ['Auto Release PR', 2, 14],
      ['Main source branch', 1, 3],
    ]);
  });

  it('would be blocked by a held required check of the release head, not passed', () => {
    const held = {
      id: 1,
      workflow: 'PR CI',
      event: 'pull_request',
      attempt: 1,
      status: 'completed',
      conclusion: 'action_required',
      required: true,
      jobs: [],
    };
    expect(evaluateEvent({ ...MEASURED_EVENT, runs: [...MEASURED_EVENT.runs, held] })).toMatchObject({
      total: 362,
      status: 'blocked',
    });
  });
});
