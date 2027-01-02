// The CI workflow table docs/ci-workflows.md matches the workflow files of the repository one to one (./check.ts names
// every rule and the live settings, ./measurements.ts the record of the times and the table it gives). The first tests
// check the real repository; the others prove each rule with a table or a workflow that breaks it.
import { readdirSync, readFileSync } from 'fs';
import { load } from 'js-yaml';
import { join } from 'path';
import {
  BRANCHES,
  DEFAULT_BRANCH,
  DISABLED,
  NOT_STARTING,
  Doc,
  Entry,
  EXISTING_BRANCHES,
  Files,
  NONE,
  RETIRED,
  WORKFLOWS,
  checkEntry,
  checkRetired,
  checkTable,
  conditionHolds,
  digestOf,
  dispatchedBranches,
  dispatchesOf,
  expectedLabels,
  isManualOnly,
  matchesBranch,
  parseCell,
  runsIn,
} from './check';
import { Cell, Row, Run, TimesRecord, render } from './measurements';

const ROOT = join(__dirname, '..', '..', '..', '..', '..');
const DIR = join(ROOT, '.github', 'workflows');

function repoFiles(): Files {
  const files: Files = {};
  for (const name of readdirSync(DIR).sort()) {
    if (/\.ya?ml$/.test(name)) files[name] = load(readFileSync(join(DIR, name), 'utf8')) as Doc;
  }
  return files;
}

const has = (errors: string[], part: string) =>
  expect(errors.some((e) => e.includes(part)) ? part : JSON.stringify(errors)).toBe(part);

describe('the real repository', () => {
  const record = JSON.parse(readFileSync(join(ROOT, 'docs', 'ci-workflow-runs.json'), 'utf8')) as TimesRecord;

  it('docs/ci-workflows.md is the table of its record and matches every workflow file', () => {
    const md = readFileSync(join(ROOT, 'docs', 'ci-workflows.md'), 'utf8');
    const files = repoFiles();
    expect(Object.keys(files).length).toBeGreaterThan(0);
    expect(checkTable(md, files, record)).toEqual([]);
    for (const file of DISABLED) expect(Object.keys(files)).toContain(file);
    for (const [file, { digest }] of Object.entries(WORKFLOWS))
      expect([file, digest]).toEqual([file, expect.stringMatching(/^[0-9a-f]{16}$/)]);
    expect([...BRANCHES]).toEqual(['main', 'staging', 'develop']);
    expect(DEFAULT_BRANCH).toBe('develop');
    expect(EXISTING_BRANCHES.has('staging')).toBe(true);
  });

  it('only the job that publishes the packages is a deployment, and only release checks are release rows', () => {
    const deploying = record.rows.filter((row) => row.deploy_jobs || Object.values(row.cells).some((c) => c.deploy));
    expect(deploying.map((row) => [row.files, row.deploy_jobs])).toEqual([[['publish.yaml'], ['publish']]]);
    const release = record.rows.filter((row) => row.release).flatMap((row) => row.files);
    expect(release).toEqual(['release-source.yml', 'release-gate.yml']);
  });

  it('the publish cell shows the time of its checks and, in brackets, that of its deployment', () => {
    // ci_workflow_table.py leaves `runs` out where it found no run at all: then nothing shows a deployment without checks
    const complete = ({ runs, mean, deploy }: Cell = {}) => {
      if (typeof deploy !== 'object' || deploy === null) return false;
      return runs !== undefined || mean !== undefined || (deploy.runs?.length === 0 && deploy.mean === undefined);
    };
    const publish = record.rows.find((row) => row.files.includes('publish.yaml'));
    expect(Object.keys(publish?.cells ?? {})).toEqual(['develop']);
    expect(complete(publish?.cells.develop)).toBe(true);
    const run: Run = [1, 'push', '2027-01-02T10:00:00Z', '2027-01-02T10:02:00Z'];
    const right: Cell[] = [
      { runs: [], deploy: { mean: '1.9' } },
      { runs: [run], deploy: { runs: [run] } },
      { mean: '0.2', deploy: { mean: '1.9' } },
      { deploy: { runs: [] } },
    ];
    for (const cell of right) expect([cell, complete(cell)]).toEqual([cell, true]);
    const noChecks: Cell[] = [
      { deploy: { mean: '1.9' } },
      { deploy: { runs: [], mean: '1.9' } },
      { deploy: { runs: [run] } },
      { deploy: {} },
    ];
    const noDeployment = [{}, { runs: [] }, { mean: '0.2' }, { runs: [], deploy: null }] as Cell[];
    for (const cell of [...noChecks, ...noDeployment]) expect([cell, complete(cell)]).toEqual([cell, false]);
  });

  it('manual-only and disabled workflows start nothing automatically', () => {
    const files = repoFiles();
    for (const [file, doc] of Object.entries(files)) {
      if (!isManualOnly(doc) && !DISABLED.has(file)) continue;
      for (const branch of BRANCHES) expect([file, branch, WORKFLOWS[file][branch]]).toEqual([file, branch, NONE]);
    }
  });

  it('the retired A38 guard workflows are gone and no workflow_run waits for them', () => {
    const files = repoFiles();
    expect(RETIRED).toEqual({
      files: ['a38-guard.yml', 'a38-pr-event.yml'],
      names: ['dfx pr guard', 'a38 pr event'],
    });
    for (const file of RETIRED.files) {
      expect([file, file in files, file in WORKFLOWS]).toEqual([file, false, false]);
    }
    for (const [file, doc] of Object.entries(files)) {
      const listed: unknown[] = doc?.on?.workflow_run?.workflows ?? [];
      for (const name of RETIRED.names) expect([file, listed.includes(name)]).toEqual([file, false]);
    }
    expect(checkRetired(files)).toEqual([]);
    expect(NOT_STARTING).toEqual({});
    const guard: Doc = { on: { schedule: [{ cron: '1 * * * *' }] }, jobs: { guard: {} } };
    has(checkRetired({ ...files, 'a38-guard.yml': guard }), 'a38-guard.yml is retired');
    has(checkRetired({ ...files, 'a38-pr-event.yml': guard }), 'a38-pr-event.yml is retired');
    for (const name of RETIRED.names) {
      const waits: Doc = { on: { workflow_run: { workflows: [name] } }, jobs: { a: {} } };
      has(checkRetired({ 'x.yml': waits }), `x.yml: workflow_run lists the retired workflow "${name}"`);
    }
  });
});

// A small repository: a build workflow with pushes, pull requests and a dispatch, a gate on default-branch events,
// a scheduled dispatcher, a manual one, a disabled deploy (storybook.yml is in DISABLED) and a workflow whose jobs only
// skip.
const FILES: Files = {
  'build.yml': {
    on: {
      push: { branches: ['develop'] },
      pull_request: { branches: ['main', 'develop'] },
      workflow_dispatch: null,
    },
    jobs: { a: {}, b: { if: "github.event_name == 'pull_request'" } },
  },
  'gate.yml': {
    on: { issue_comment: { types: ['created'] }, workflow_run: { workflows: ['Build'] }, pull_request_target: null },
    jobs: { a: { if: "github.event_name != 'issue_comment'" } },
  },
  'cron.yml': {
    on: { schedule: [{ cron: '7 * * * *' }], workflow_dispatch: null },
    jobs: { d: { steps: [{ run: 'gh workflow run build.yml --repo "$REPO" --ref develop' }] } },
  },
  'hand.yaml': { on: { workflow_dispatch: { inputs: { x: { type: 'string' } } } }, jobs: { a: {} } },
  'storybook.yml': { on: { push: { branches: ['develop'] } }, jobs: { d: {} } },
  'skip.yml': { on: { push: null }, jobs: { a: { if: false }, b: { if: '${{ false }}' } } },
};
const NO = { main: NONE, staging: NONE, develop: NONE };
const CELLS = {
  'build.yml': { main: 'PR', staging: NONE, develop: 'push + PR + dispatch' },
  'gate.yml': { main: 'PR', staging: 'PR', develop: 'PR + CI run' },
  'cron.yml': { main: NONE, staging: NONE, develop: 'schedule' },
  'hand.yaml': NO,
  'storybook.yml': NO,
  'skip.yml': NO,
};
const OPTS = {
  liveSettings: ['storybook.yml'],
  workflows: Object.fromEntries(Object.entries(CELLS).map(([f, c]) => [f, { ...c, digest: digestOf(FILES[f]) }])),
};
// Build has recorded runs on develop (two and three minutes), the gate a check and a deployment.
const RECORD: TimesRecord = {
  release: { develop: 'staging', staging: 'main' },
  reading: { read_at: '2027-01-02', basis: 'a reading' },
  rows: [
    {
      name: 'Build',
      files: ['build.yml'],
      cells: {
        PR: { mean: '1.0' },
        develop: {
          runs: [
            [2, 'push', '2027-01-02T11:00:00Z', '2027-01-02T11:03:00Z'],
            [1, 'push', '2027-01-02T10:00:00Z', '2027-01-02T10:02:00Z'],
          ],
        },
        main: { runs: [] },
      },
    },
    {
      name: 'Gate',
      files: ['gate.yml'],
      note: 'with a deployment',
      deploy_jobs: ['a'],
      cells: {
        PR: { deploy: { mean: '5.8' } },
        develop: { mean: '0.5', deploy: { mean: '1.9' } },
        staging: { mean: '0.2' },
        main: { runs: [], deploy: { runs: [] } },
      },
    },
    { name: 'Cron', files: ['cron.yml'], cells: { develop: { mean: '0.1' } } },
  ],
  others: ['hand.yaml', 'storybook.yml', 'skip.yml'],
};
const MD = `| Workflow | PR | develop | staging | main |
| --- | --- | --- | --- | --- |
| [Build](../.github/workflows/build.yml) | 1.0 min | 2.5 min | – | not measured |
| [Gate](../.github/workflows/gate.yml) (with a deployment) | (5.8 min) | 0.5 min (1.9 min) | 0.2 min | not measured (not measured) |
| [Cron](../.github/workflows/cron.yml) | – | 0.1 min | – | – |
| Total | 1.0 min | 3.1 min | 0.2 min | not measured |

Starts nothing by itself: \`hand.yaml\`, \`storybook.yml\`, \`skip.yml\`.
`;
// The errors of a record with the table it gives.
const check = (record: TimesRecord = RECORD, files: Files = FILES, opts: any = OPTS) =>
  checkTable(render(record), files, record, opts);
// The record with one row changed.
const row = (name: string, change: Partial<Row>): TimesRecord => ({
  ...RECORD,
  rows: RECORD.rows.map((r) => (r.name === name ? { ...r, ...change } : r)),
});
const cells = (name: string) => RECORD.rows.find((r) => r.name === name)?.cells;
const entry = (file: string, labels: Partial<Entry>, files: Files = FILES) =>
  checkEntry(file, files, { ...NO, ...labels, digest: digestOf(files[file]) } as Entry);

describe('render', () => {
  it('writes means, deployments in brackets, totals without them and the files that start nothing', () => {
    expect(render(RECORD)).toBe(MD);
  });

  it('marks a total that lacks a time, leaves one without a run empty and needs no line without other files', () => {
    const text = render({
      ...RECORD,
      rows: row('Build', { cells: { PR: { runs: [] }, develop: {} } }).rows,
      others: [],
    });
    expect(text.split('\n').slice(-2)).toEqual(['| Total | not measured | ≥ 0.6 min | 0.2 min | not measured |', '']);
    const one = { ...RECORD, rows: [RECORD.rows[2]] };
    expect(render(one)).toContain('| Total | – | 0.1 min | – | – |');
    const deployed = { name: 'D', files: ['a.yml', 'b.yml'], cells: { develop: { deploy: { mean: '9.0' } } } };
    expect(render({ ...RECORD, rows: [deployed] })).toContain('| Total | – | – | – | – |');
    expect(render({ ...RECORD, rows: [deployed] })).toContain(
      '| [D](../.github/workflows/a.yml), [b.yml](../.github/workflows/b.yml) | – | (9.0 min) |',
    );
  });
});

describe('checkTable', () => {
  it('passes a correct table', () => {
    expect(checkTable(MD, FILES, RECORD, OPTS)).toEqual([]);
  });

  it('fails on any text the record does not give', () => {
    for (const [from, to] of [
      ['1.0 min', '0.9 min'],
      ['(5.8 min)', '5.8 min'],
      ['3.1 min', '5.0 min'],
      ['| staging | main |', '| main | staging |'],
      ['| Total', '\n| Total'],
      ['Starts nothing', 'Some prose. Starts nothing'],
    ]) {
      expect(MD).toContain(from);
      has(checkTable(MD.replace(from, to), FILES, RECORD, OPTS), 'docs/ci-workflows.md is not the table');
    }
  });

  it('fails on a workflow file named nowhere, twice, or that does not exist', () => {
    has(check({ ...RECORD, others: ['hand.yaml', 'storybook.yml'] }), 'nothing names skip.yml');
    has(check({ ...RECORD, others: [...RECORD.others, 'cron.yml'] }), 'cron.yml is named twice');
    has(check({ ...RECORD, others: [...RECORD.others, 'gone.yml'] }), 'gone.yml is no file');
  });

  it('fails on a workflow that starts by itself among the others', () => {
    const rows = RECORD.rows.filter((r) => r.name !== 'Cron');
    has(check({ ...RECORD, rows, others: [...RECORD.others, 'cron.yml'] }), 'cron.yml starts by itself');
  });

  it('fails on a missing, extra or unknown column, and on a row without a cell', () => {
    has(check(row('Cron', { cells: {} })), 'Cron: a row without a cell');
    has(check(row('Cron', { cells: {} })), 'Cron, develop: cron.yml starts there and has no cell');
    const extra = { ...cells('Cron'), main: { mean: '1.0' } };
    has(check(row('Cron', { cells: extra })), 'Cron, main: cron.yml does not start there');
    const unknown = { ...cells('Cron'), feature: {} };
    has(check(row('Cron', { cells: unknown })), 'Cron: feature is no column');
    // a release row has no cell but those of the branches a release pull request goes into
    has(check(row('Build', { release: true })), 'Build, develop: build.yml does not start there');
  });

  it('fails on a deployment without its job, and on a job its workflow does not have', () => {
    has(check(row('Gate', { deploy_jobs: undefined })), 'Gate, PR: brackets without a deployment job');
    has(check(row('Gate', { deploy_jobs: ['gone'] })), 'Gate: no job gone');
  });

  it('accepts a deployment without a run, as it is measured, and fails on one that is no record', () => {
    const deployed = (deploy: unknown) => ({ ...cells('Gate'), develop: { deploy } }) as Row['cells'];
    expect(check(row('Gate', { cells: deployed({ runs: [] }) }))).toEqual([]);
    for (const deploy of [null, undefined, '1.9', []])
      has(check(row('Gate', { cells: deployed(deploy) })), 'Gate, develop: a deployment that is no record');
  });

  it('fails on an invalid mean, a mean beside runs and a mean without its source', () => {
    for (const mean of ['0.0', '1', '1.25', '-1.0', 'x'])
      has(check(row('Cron', { cells: { develop: { mean } } })), `Cron, develop: invalid mean ${mean}`);
    const both = { ...cells('Build'), develop: { ...cells('Build')?.develop, mean: '2.5' } };
    has(check(row('Build', { cells: both })), 'Build, develop: a mean beside recorded runs');
    has(check({ ...RECORD, reading: undefined }), 'Gate, develop: a mean without its source');
  });

  it.each([
    ['missing', null],
    ['empty', {}],
    ['without a real date', { read_at: '2027-02-30', basis: 'a reading' }],
    ['with a time for a date', { read_at: '2027-01-02T10:00:00Z', basis: 'a reading' }],
    ['with a date in a list', { read_at: ['2027-01-02'], basis: 'a reading' }],
    ['with a blank basis', { read_at: '2027-01-02', basis: ' ' }],
    ['with a basis that is no text', { read_at: '2027-01-02', basis: 1 }],
  ])('fails on a source of the means that is %s', (_, reading) => {
    const errors = check({ ...RECORD, reading: reading as TimesRecord['reading'] });
    has(errors, 'reading needs a real date');
    has(errors, 'Gate, develop: a mean without its source');
  });

  it('fails on a row without a file, and on a name or note that breaks the table', () => {
    const free: Row = { name: 'Free', files: [], cells: { PR: { mean: '1.0' } } };
    has(check({ ...RECORD, rows: [...RECORD.rows, free] }), 'Free: a row without a workflow file');
    for (const text of ['a | b', 'a\nb', 'a\rb', 'a] b', 'a [b', ' ']) {
      has(check(row('Cron', { name: text })), 'a name or note that breaks the table');
      has(check(row('Cron', { note: text })), 'Cron: a name or note that breaks the table');
    }
  });

  // A run that starts at a minute of an hour and ends at another.
  const ran = (id: number, start = 0, end = start, event = 'push'): Run => {
    const time = (minute: number) => `2027-01-02T10:${String(minute).padStart(2, '0')}:00Z`;
    return [id, event, time(start), time(end)];
  };
  const develop = (runs: Run[]) => check(row('Build', { cells: { ...cells('Build'), develop: { runs } } }));

  it('accepts 20 recorded runs, the newest first, those of the checks and of the deployment counted once', () => {
    const runs = Array.from({ length: 20 }, (_, i) => ran(100 - i, 40 - i, 45));
    expect(develop(runs)).toEqual([]);
    has(develop([...runs, ran(1)]), 'Build, develop: 21 runs, at most 20');
    const gate = (checks: Run[], ships: Run[]) => {
      const waits = (list: Run[]) => list.map(([id, , start, end]): Run => [id, 'workflow_run', start, end]);
      const both = { runs: waits(checks), deploy: { runs: waits(ships) } };
      return check(row('Gate', { cells: { ...cells('Gate'), develop: both } }));
    };
    // the start of a deployment is that of its job, which need not follow the order of the runs
    expect(gate(runs, [ran(81, 41, 45), ran(100, 42, 45)])).toEqual([]);
    expect(gate(runs.slice(0, 10), runs.slice(10))).toEqual([]);
    has(gate(runs, [ran(1)]), 'Gate, develop: 21 runs, at most 20');
    has(gate(runs.slice(0, 10), [...runs.slice(10), ran(1)]), 'Gate, develop: 21 runs, at most 20');
  });

  it.each<[string, Row['name'], keyof Row['cells'], boolean, string[]]>([
    ['a pull request', 'Build', 'PR', false, ['pull_request', 'workflow_dispatch']],
    ['a comment', 'Gate', 'PR', false, ['issue_comment']],
    ['a push', 'Build', 'develop', false, ['push']],
    ['a schedule', 'Cron', 'develop', false, ['schedule']],
    ['a run of another workflow', 'Gate', 'develop', false, ['workflow_run']],
    ['a release pull request', 'Build', 'main', true, ['pull_request', 'workflow_dispatch']],
  ])('accepts recorded runs of %s: %s, %s', (_, name, column, release, events) => {
    const cell = { runs: events.map((event, i) => ran(9 - i, 9 - i, 20, event)) };
    const change = release ? { release, cells: { [column]: cell } } : { cells: { ...cells(name), [column]: cell } };
    expect(check(row(name, change))).toEqual([]);
  });

  it('fails on a recorded run that cannot be one', () => {
    for (const id of [0, -1, 1.5, NaN, '1']) has(develop([ran(id as number)]), `Build, develop: ${id} is no run ID`);
    has(develop([ran(1, 5), ran(1, 4)]), 'run 1 is recorded twice');
    has(develop([ran(1, 4), ran(2, 5)]), 'Build, develop: the newest run is not first');
    has(develop([ran(1, 5, 3)]), 'run 1 ends before it starts');
    const [, , time] = ran(1);
    for (const bad of ['', '2027-01-02', '2027-02-30T10:00:00Z', '2027-01-02T25:00:00Z', '2027-01-02T10:00:00+01:00']) {
      has(develop([[1, 'push', bad, time]]), 'run 1 has an invalid time');
      has(develop([[1, 'push', time, bad]]), 'run 1 has an invalid time');
    }
  });

  it('fails on a recorded run whose event gives no run in the column', () => {
    // build.yml has no schedule, and its pull requests and runs by hand belong to the column PR
    for (const event of ['schedule', 'pull_request', 'workflow_dispatch'])
      has(develop([ran(1, 0, 1, event)]), `run 1 has the event ${event}, which gives no run there`);
    const pull = { ...cells('Build'), PR: { runs: [ran(1)] } };
    has(check(row('Build', { cells: pull })), 'Build, PR: run 1 has the event push');
    const release = { release: true, cells: { main: { runs: [ran(1)] } } };
    has(check(row('Build', release)), 'Build, main: run 1 has the event push');
    const gate = { ...cells('Gate'), develop: { deploy: { runs: [ran(1)] } } };
    has(check(row('Gate', { cells: gate })), 'Gate, develop: run 1 has the event push');
  });

  it('fails on a workflow file without a WORKFLOWS entry, or an entry without a file', () => {
    const rest = { ...OPTS.workflows };
    delete rest['hand.yaml'];
    has(check(RECORD, FILES, { ...OPTS, workflows: rest }), 'WORKFLOWS has no entry for hand.yaml');
    const extra = { ...OPTS.workflows, 'gone.yml': { ...NO, digest: '' } };
    has(check(RECORD, FILES, { ...OPTS, workflows: extra }), 'WORKFLOWS entry gone.yml has no file');
  });

  it('fails on changed startup logic: trigger, branch, path, cron, input or job condition', () => {
    const drift = (doc: Doc) => check(RECORD, { ...FILES, 'build.yml': doc });
    const build = FILES['build.yml'];
    has(drift({ ...build, on: { ...build.on, push: { branches: ['main'] } } }), 'build.yml: triggers or job');
    has(drift({ ...build, on: { ...build.on, push: { branches: ['develop'], paths: ['a'] } } }), 'digest');
    has(drift({ ...build, on: { ...build.on, schedule: [{ cron: '1 * * * *' }] } }), 'digest');
    has(drift({ ...build, on: { ...build.on, workflow_dispatch: { inputs: { x: {} } } } }), 'digest');
    has(drift({ ...build, jobs: { ...build.jobs, a: { if: "github.ref == 'refs/heads/main'" } } }), 'digest');
    has(drift({ ...build, jobs: { a: build.jobs.a } }), 'digest');
    has(check(RECORD, { ...FILES, 'skip.yml': { ...FILES['skip.yml'], jobs: { a: { if: 'true' } } } }), 'skip.yml');
  });
});

describe('checkEntry and expectedLabels', () => {
  it('accepts the cells the YAML gives', () => {
    for (const [file, cells] of Object.entries(CELLS)) expect(entry(file, cells)).toEqual([]);
  });

  it('rejects manual-only, disabled and skip-only workflows marked as automatic, and manual labels', () => {
    has(entry('hand.yaml', { develop: 'push' }), 'hand.yaml develop: the YAML gives "—"');
    has(entry('storybook.yml', { develop: 'push' }), 'storybook.yml develop: the YAML gives "—"');
    has(entry('skip.yml', { main: 'push' }), 'skip.yml main: the YAML gives "—"');
    has(entry('hand.yaml', { main: 'manual' }), 'unknown label "manual"');
    has(entry('storybook.yml', { main: 'disabled' }), 'unknown label "disabled"');
  });

  it('rejects cells that contradict the YAML, a repeated label and labels out of order', () => {
    has(entry('build.yml', { ...CELLS['build.yml'], main: 'push + PR' }), 'build.yml main: the YAML gives "PR"');
    has(entry('build.yml', { ...CELLS['build.yml'], develop: 'push + PR' }), 'build.yml develop');
    has(entry('build.yml', { ...CELLS['build.yml'], staging: 'PR' }), 'build.yml staging: the YAML gives "—"');
    has(entry('gate.yml', { ...CELLS['gate.yml'], develop: 'PR + comment + CI run' }), 'gate.yml develop');
    has(entry('cron.yml', { ...CELLS['cron.yml'], main: 'schedule' }), 'cron.yml main');
    has(entry('build.yml', { ...CELLS['build.yml'], main: 'PR + PR' }), 'a label repeats');
    has(entry('build.yml', { ...CELLS['build.yml'], develop: 'dispatch + push + PR' }), 'labels out of order');
  });

  it('reads pushes, pull requests by target, dispatches, job conditions and default-branch events', () => {
    const doc: Doc = {
      on: { push: { 'branches-ignore': ['main'] }, pull_request_target: null, schedule: null, workflow_run: null },
      jobs: { a: {} },
    };
    const files = { 'x.yml': doc };
    expect(expectedLabels('x.yml', files, 'main')).toEqual(['PR']);
    expect(expectedLabels('x.yml', files, 'staging')).toEqual(['push', 'PR']);
    expect(expectedLabels('x.yml', files, 'gone')).toEqual([]);
    expect(expectedLabels('x.yml', files, 'develop')).toEqual(['push', 'PR', 'schedule', 'CI run']);
    expect(expectedLabels('x.yml', { 'x.yml': { on: 'push', jobs: { a: {} } } }, 'main')).toEqual(['push']);
    expect(expectedLabels('x.yml', { 'x.yml': { on: ['workflow_dispatch'], jobs: { a: {} } } }, 'develop')).toEqual([]);
    expect(expectedLabels('x.yml', { 'x.yml': {} }, 'develop')).toEqual([]);
    expect(expectedLabels('x.yml', { 'x.yml': { on: 'push' } }, 'develop')).toEqual([]);
    // A job condition that only holds on main removes the develop push.
    const onlyMain = { on: 'push', jobs: { a: { if: "github.ref == 'refs/heads/main'" } } };
    expect(expectedLabels('x.yml', { 'x.yml': onlyMain }, 'develop')).toEqual([]);
    expect(expectedLabels('x.yml', { 'x.yml': onlyMain }, 'main')).toEqual(['push']);
    // A dispatch counts only from an automatic workflow, and only for the workflow it names.
    const manualCron = { ...FILES['cron.yml'], on: { workflow_dispatch: null } };
    expect(expectedLabels('build.yml', { ...FILES, 'cron.yml': manualCron }, 'develop')).toEqual(['push', 'PR']);
    expect(dispatchedBranches('gate.yml', FILES).size).toBe(0);
    expect([...dispatchedBranches('build.yml', FILES)]).toEqual(['develop']);
    const byName = { ...FILES, 'build.yml': { ...FILES['build.yml'], name: 'Build' } };
    const named = { d: { steps: [{ run: "gh workflow run 'Build' --ref=main" }] } };
    expect([
      ...dispatchedBranches('build.yml', { ...byName, 'cron.yml': { ...FILES['cron.yml'], jobs: named } }),
    ]).toEqual(['main']);
    // Without workflow_dispatch the dispatch cannot start the workflow.
    const noDispatch = { ...FILES['build.yml'], on: { push: { branches: ['develop'] } } };
    expect(expectedLabels('build.yml', { ...FILES, 'build.yml': noDispatch }, 'develop')).toEqual(['push']);
  });

  it('matchesBranch reads branches, branches-ignore and globs', () => {
    expect(matchesBranch(null, 'main')).toBe(true);
    expect(matchesBranch({ branches: ['main'] }, 'develop')).toBe(false);
    expect(matchesBranch({ branches: ['rel/*'] }, 'rel/1')).toBe(true);
    expect(matchesBranch({ branches: ['rel/*'] }, 'rel/1/2')).toBe(false);
    expect(matchesBranch({ branches: ['rel/**'] }, 'rel/1/2')).toBe(true);
    expect(matchesBranch({ 'branches-ignore': ['main'] }, 'main')).toBe(false);
    expect(matchesBranch({ types: ['opened'] }, 'main')).toBe(true);
    // A filter of tags alone starts on no branch.
    expect(matchesBranch({ tags: ['v*'] }, 'develop')).toBe(false);
    expect(matchesBranch({ 'tags-ignore': ['v*'] }, 'develop')).toBe(false);
    expect(matchesBranch({ branches: ['develop'], tags: ['v*'] }, 'develop')).toBe(true);
    // Patterns apply in order and the last match wins.
    expect(matchesBranch({ branches: ['**', '!develop'] }, 'develop')).toBe(false);
    expect(matchesBranch({ branches: ['**', '!develop'] }, 'main')).toBe(true);
    expect(matchesBranch({ branches: ['!develop', '**'] }, 'develop')).toBe(true);
    expect(matchesBranch({ branches: ['rel/**', '!rel/old/*', 'rel/old/keep'] }, 'rel/old/keep')).toBe(true);
    expect(matchesBranch({ branches: ['rel/**', '!rel/old/*'] }, 'rel/old/x')).toBe(false);
    expect(matchesBranch({ 'branches-ignore': ['**', '!develop'] }, 'develop')).toBe(true);
    // ? and + quantify the preceding character, [] is a character class, other characters are literal.
    expect(matchesBranch({ branches: ['mains?'] }, 'main')).toBe(true);
    expect(matchesBranch({ branches: ['mains?'] }, 'mainss')).toBe(false);
    expect(matchesBranch({ branches: ['dev+elop'] }, 'devvvelop')).toBe(true);
    expect(matchesBranch({ branches: ['dev+elop'] }, 'delop')).toBe(false);
    expect(matchesBranch({ branches: ['v[0-9]'] }, 'v1')).toBe(true);
    expect(matchesBranch({ branches: ['v[0-9]'] }, 'vx')).toBe(false);
    expect(matchesBranch({ branches: ['a.b'] }, 'axb')).toBe(false);
    expect(matchesBranch({ branches: ['(a)'] }, '(a)')).toBe(true);
  });

  it('drops an event that GitHub ends at startup (NOT_STARTING), and rejects a stale entry', () => {
    const notStarting = { 'fail.yml': ['pull_request_target'] };
    const fail: Doc = { on: { pull_request_target: null, push: null, schedule: null }, jobs: { g: {} } };
    const files = { 'fail.yml': fail };
    const failEntry = (cells: Partial<Entry>, f: Files = files) =>
      checkEntry('fail.yml', f, { ...NO, ...cells, digest: digestOf(f['fail.yml']) } as Entry, notStarting);
    expect(failEntry({ main: 'push', staging: 'push', develop: 'push + schedule' })).toEqual([]);
    const errors = failEntry({ main: 'push + PR', staging: 'push', develop: 'push + PR + schedule' });
    has(errors, 'fail.yml main: the YAML gives "push", the cell "push + PR"');
    has(errors, 'fail.yml develop: the YAML gives "push + schedule"');
    expect(expectedLabels('fail.yml', files, 'main', notStarting)).toEqual(['push']);
    // The same workflow without an entry starts on its pull_request_target.
    expect(expectedLabels('fail.yml', files, 'main')).toEqual(['push', 'PR']);
    expect(expectedLabels('other.yml', { 'other.yml': fail }, 'main', notStarting)).toEqual(['push', 'PR']);
    const stale = { 'fail.yml': { on: { push: null }, jobs: { g: {} } } };
    has(failEntry({ main: 'push', staging: 'push', develop: 'push' }, stale), 'NOT_STARTING names pull_request_target');
    has(check(RECORD, FILES, { ...OPTS, liveSettings: ['gone.yml'] }), 'names gone.yml, which is no workflow');
  });

  it('rejects an event outside the rules and a dispatch the checker cannot read', () => {
    for (const event of ['release', 'pull_request_review', 'workflow_call', 'merge_group', 'repository_dispatch']) {
      const files = { 'x.yml': { on: { [event]: null, push: null }, jobs: { a: {} } } };
      has(
        entry('x.yml', { ...NO, main: 'push', staging: 'push', develop: 'push' }, files),
        `x.yml: event ${event} is not covered`,
      );
    }
    const files = (run: string, extra: Partial<Doc> = {}) => ({
      ...FILES,
      'cron.yml': { ...FILES['cron.yml'], jobs: { d: { steps: [{ run }] } }, ...extra },
    });
    const cron = (run: string) => entry('cron.yml', CELLS['cron.yml'], files(run));
    expect(cron('gh workflow run build.yml --ref develop')).toEqual([]);
    has(cron('gh workflow run build.yml --ref "$BRANCH"'), 'cron.yml: a dispatch whose workflow or ref');
    has(cron('gh workflow run "$WF" --ref develop'), 'cron.yml: a dispatch whose workflow or ref');
    has(cron('gh workflow run --ref develop'), 'cron.yml: a dispatch whose workflow or ref');
    has(cron('gh api -X POST repos/o/r/actions/workflows/build.yml/dispatches -f ref=develop'), 'cron.yml: a dispatch');
    const script = {
      d: { steps: [{ uses: 'actions/github-script@x', with: { script: 'createWorkflowDispatch()' } }] },
    };
    has(
      entry('cron.yml', CELLS['cron.yml'], { ...FILES, 'cron.yml': { ...FILES['cron.yml'], jobs: script } as Doc }),
      'a dispatch',
    );
    // A dispatch through an action: by its name, or by a `workflow` input.
    for (const step of [
      { uses: 'someone/workflow-dispatch@v1', with: { workflow: 'build.yml', ref: 'main' } },
      { uses: 'someone/Trigger-Dispatch@v1' },
      { uses: 'someone/run-other@v1', with: { workflow: 'build.yml' } },
    ]) {
      const jobs = { d: { steps: [step] } };
      const doc = { ...FILES['cron.yml'], jobs } as Doc;
      has(entry('cron.yml', CELLS['cron.yml'], { ...FILES, 'cron.yml': doc }), 'cron.yml: a dispatch whose workflow');
    }
    expect(dispatchesOf({ jobs: { a: { steps: [{ uses: 'actions/checkout@v4', with: { ref: 'main' } }] } } })).toEqual(
      [],
    );
    // A flag the checker does not know makes the dispatch unreadable.
    has(cron('gh workflow run build.yml --unknown x --ref develop'), 'cron.yml: a dispatch whose workflow or ref');
    // A manual-only workflow starts no dispatch, so its unreadable dispatch is no error.
    const hand = { on: { workflow_dispatch: null }, jobs: { d: { steps: [{ run: 'gh workflow run "$X"' }] } } };
    expect(entry('h.yml', NO, { 'h.yml': hand })).toEqual([]);
  });

  it('dispatchesOf reads -r, --ref=, no ref, flags before the name and line continuations', () => {
    const of = (run: string) => dispatchesOf({ jobs: { a: { steps: [{ run }] } } });
    expect(of('gh workflow run b.yml -r main')).toEqual([{ workflow: 'b.yml', ref: 'main' }]);
    expect(of('gh workflow run b.yml --ref=main')).toEqual([{ workflow: 'b.yml', ref: 'main' }]);
    expect(of('gh workflow run b.yml')).toEqual([{ workflow: 'b.yml', ref: DEFAULT_BRANCH }]);
    expect(of('gh workflow run --repo "$R" -f x=1 b.yml')).toEqual([{ workflow: 'b.yml', ref: DEFAULT_BRANCH }]);
    expect(of('gh workflow run b.yml \\\n  --repo "$R" \\\n  --ref main')).toEqual([
      { workflow: 'b.yml', ref: 'main' },
    ]);
    expect(of('gh workflow run b.yml --ref main && echo done')).toEqual([{ workflow: 'b.yml', ref: 'main' }]);
    expect(of('gh workflow run "B uild" --ref main\ngh workflow run c.yml')).toEqual([
      { workflow: 'B uild', ref: 'main' },
      { workflow: 'c.yml', ref: DEFAULT_BRANCH },
    ]);
    expect(of('gh workflow run b.yml --ref')).toEqual([{ workflow: 'b.yml', ref: null }]);
    // --json takes no value: the --ref after it still counts.
    expect(of('gh workflow run b.yml --json --ref main')).toEqual([{ workflow: 'b.yml', ref: 'main' }]);
    expect(of('echo {} | gh workflow run --json b.yml -r main')).toEqual([{ workflow: 'b.yml', ref: 'main' }]);
    expect(of('gh workflow run b.yml --yes')).toEqual([{ workflow: null, ref: null }]);
    expect(of('echo gh workflow list')).toEqual([]);
    expect(dispatchesOf({})).toEqual([]);
    // A dispatch without a ref runs on the default branch.
    const bare = {
      ...FILES,
      'cron.yml': { ...FILES['cron.yml'], jobs: { d: { steps: [{ run: 'gh workflow run build.yml' }] } } },
    };
    expect([...dispatchedBranches('build.yml', bare)]).toEqual([DEFAULT_BRANCH]);
    const short = {
      ...FILES,
      'cron.yml': { ...FILES['cron.yml'], jobs: { d: { steps: [{ run: 'gh workflow run build.yml -r main' }] } } },
    };
    expect(expectedLabels('build.yml', short, 'main')).toEqual(['PR', 'dispatch']);
  });

  it('conditionHolds is false only for a surely false condition', () => {
    expect(conditionHolds(undefined, 'push', 'main')).toBe(true);
    expect(conditionHolds(false, 'push', 'main')).toBe(false);
    expect(conditionHolds('false', 'push', 'main')).toBe(false);
    expect(conditionHolds('${{ false }}', 'push', 'main')).toBe(false);
    expect(conditionHolds("github.event_name == 'push'", 'schedule', 'develop')).toBe(false);
    // GitHub compares texts ignoring case.
    expect(conditionHolds("github.event_name == 'Push'", 'push', 'develop')).toBe(true);
    expect(conditionHolds("github.event_name != 'PUSH'", 'push', 'develop')).toBe(false);
    expect(conditionHolds("github.ref == 'refs/heads/Develop'", 'push', 'develop')).toBe(true);
    expect(conditionHolds("github.event_name != 'push'", 'push', 'develop')).toBe(false);
    expect(conditionHolds("github.ref == 'refs/heads/main'", 'push', 'develop')).toBe(false);
    expect(conditionHolds("github.ref == 'refs/heads/main'", 'pull_request', 'main')).toBe(true);
    expect(conditionHolds("github.base_ref == 'main'", 'pull_request', 'develop')).toBe(false);
    expect(conditionHolds("github.base_ref == 'main'", 'push', 'main')).toBe(false);
    expect(conditionHolds("needs.gate.outputs.run == 'true'", 'push', 'develop')).toBe(true);
    expect(conditionHolds("needs.gate.outputs.run == 'true' && github.event_name == 'x'", 'push', 'd')).toBe(false);
    expect(conditionHolds("needs.a == 'b' || github.event_name == 'x'", 'push', 'd')).toBe(true);
    expect(conditionHolds("github.event_name == 'x' || github.event_name == 'y'", 'push', 'd')).toBe(false);
    expect(conditionHolds("!(github.event_name == 'push')", 'push', 'd')).toBe(false);
    expect(conditionHolds('!always()', 'push', 'd')).toBe(true);
    expect(conditionHolds("github.event_name == 'push' && true", 'push', 'd')).toBe(true);
    expect(conditionHolds("github.event_name == 'it''s'", "it's", 'd')).toBe(true);
    expect(conditionHolds('github.event_name ==', 'push', 'd')).toBe(true);
    expect(conditionHolds('(false', 'push', 'd')).toBe(false);
    expect(conditionHolds('false )', 'push', 'd')).toBe(true);
    expect(conditionHolds('', 'push', 'd')).toBe(true);
  });
});

describe('helpers', () => {
  it('parseCell reads labels or —', () => {
    expect(parseCell('—').labels).toEqual([]);
    expect(parseCell('push + PR').labels).toEqual(['push', 'PR']);
    expect(parseCell('push, PR').error).toMatch(/unknown label "push, PR"/);
    expect(parseCell('').error).toMatch(/unknown label ""/);
  });

  it('runsIn gives a pull request into develop a column of its own, and a release pull request that of its branch', () => {
    const labels = { main: 'PR', staging: NONE, develop: 'PR' };
    expect([runsIn(labels, 'PR'), runsIn(labels, 'develop')]).toEqual([true, false]);
    expect([runsIn(labels, 'staging'), runsIn(labels, 'main')]).toEqual([false, true]);
    const push = { ...NO, develop: 'push + dispatch' };
    expect([runsIn(push, 'PR'), runsIn(push, 'develop')]).toEqual([false, true]);
    expect([runsIn(NO, 'PR'), runsIn(NO, 'develop')]).toEqual([false, false]);
    // a release check: only the branches its pull requests go into, not what starts it again elsewhere
    const release = { main: 'PR', staging: 'push', develop: 'PR + schedule' };
    const columns = (['PR', 'develop', 'staging', 'main'] as const).map((column) => runsIn(release, column, true));
    expect(columns).toEqual([false, false, false, true]);
  });

  it('digestOf covers on and every job condition, and nothing else', () => {
    const doc = { name: 'x', on: { push: { branches: ['a'] } }, jobs: { j: { if: 'x', steps: [{ run: '1' }] } } };
    expect(digestOf(doc)).toMatch(/^[0-9a-f]{16}$/);
    expect(digestOf(doc)).toBe(digestOf({ ...doc, name: 'y', jobs: { j: { if: 'x', steps: [{ run: '2' }] } } }));
    expect(digestOf({ on: { b: 1, a: 2 } })).toBe(digestOf({ on: { a: 2, b: 1 } }));
    expect(digestOf(doc)).not.toBe(digestOf({ ...doc, jobs: { j: {} } }));
    expect(digestOf({ on: 'push' })).not.toBe(digestOf({ on: ['push'] }));
    expect(digestOf({})).toBe(digestOf({ on: null, jobs: {} }));
  });

  it('isManualOnly reads the YAML', () => {
    expect(isManualOnly(FILES['hand.yaml'])).toBe(true);
    expect(isManualOnly({ on: 'workflow_dispatch' })).toBe(true);
    expect(isManualOnly({ on: ['workflow_dispatch', 'push'] })).toBe(false);
    expect(isManualOnly({})).toBe(false);
  });
});
