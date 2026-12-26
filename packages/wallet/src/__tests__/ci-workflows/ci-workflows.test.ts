// The CI workflow table docs/ci-workflows.md matches the workflow files of the repository one to one (./check.ts names
// every rule and the live settings, ./measurements.ts the samples, their provenance and counts). The first tests check
// the real repository; the others prove each rule with a table or a workflow that breaks it.
import { readdirSync, readFileSync } from 'fs';
import { load } from 'js-yaml';
import { join } from 'path';
import {
  BRANCHES,
  DEFAULT_BRANCH,
  DISABLED,
  DYNAMIC,
  NOT_STARTING,
  Doc,
  Entry,
  EXISTING_BRANCHES,
  Files,
  HEADER,
  NONE,
  RETIRED,
  Sample,
  WORKFLOWS,
  checkEntry,
  checkRetired,
  checkSamples,
  checkTable,
  conditionHolds,
  digestOf,
  dispatchedBranches,
  dispatchesOf,
  expectedLabels,
  formatMean,
  isManualOnly,
  matchesBranch,
  parseCell,
  parseTable,
  runtimeCell,
} from './check';
import { MEASUREMENTS } from './measurements';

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
  it('docs/ci-workflows.md matches every workflow file', () => {
    const md = readFileSync(join(ROOT, 'docs', 'ci-workflows.md'), 'utf8');
    const files = repoFiles();
    expect(Object.keys(files).length).toBeGreaterThan(0);
    expect(checkTable(md, files, MEASUREMENTS)).toEqual([]);
    for (const file of DISABLED) expect(Object.keys(files)).toContain(file);
    for (const file of Object.keys(DYNAMIC)) expect(Object.keys(MEASUREMENTS)).toContain(file);
    for (const [file, { digest }] of Object.entries(WORKFLOWS))
      expect([file, digest]).toEqual([file, expect.stringMatching(/^[0-9a-f]{16}$/)]);
    expect([...BRANCHES]).toEqual(['main', 'staging', 'develop']);
    expect(DEFAULT_BRANCH).toBe('develop');
    expect(EXISTING_BRANCHES.has('staging')).toBe(true);
  });

  it('manual-only and disabled workflows start nothing automatically', () => {
    const files = repoFiles();
    for (const [file, doc] of Object.entries(files)) {
      if (!isManualOnly(doc) && !DISABLED.has(file)) continue;
      for (const branch of BRANCHES) expect([file, branch, WORKFLOWS[file][branch]]).toEqual([file, branch, NONE]);
    }
  });

  it('the measurements are the recorded samples: at most 20 per file, the newest first, counts as listed', () => {
    const counts = Object.fromEntries(Object.entries(MEASUREMENTS).map(([f, s]) => [f, s.length]));
    expect(counts).toEqual({
      'auto-release-pr.yaml': 20,
      'develop-head-ci.yml': 16,
      'pr.yaml': 20,
      'publish.yaml': 20,
      'release-gate.yml': 0,
      'release-source.yml': 0,
      'storybook.yml': 0,
    });
    for (const [file, samples] of Object.entries(MEASUREMENTS)) {
      expect(checkSamples(file, samples)).toEqual([]);
      const ids = samples.map(([id]) => id);
      expect(ids).toEqual([...ids].sort((a, b) => b - a));
    }
    expect(runtimeCell(MEASUREMENTS['pr.yaml'])).toBe('03:02');
    expect(runtimeCell(MEASUREMENTS['storybook.yml'])).toBe(NONE);
  });

  it('the retired A38 guard workflows are gone and no workflow_run waits for them', () => {
    const files = repoFiles();
    expect(RETIRED).toEqual({
      files: ['a38-guard.yml', 'a38-pr-event.yml'],
      names: ['dfx pr guard', 'a38 pr event'],
    });
    for (const file of RETIRED.files) {
      expect([file, file in files, file in WORKFLOWS, file in MEASUREMENTS]).toEqual([file, false, false, false]);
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
// a scheduled dispatcher, a manual one, a disabled deploy (storybook.yml is in DISABLED), a workflow whose jobs only
// skip, and a GitHub-managed workflow.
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
const MEAS: Record<string, Sample[]> = {
  'build.yml': [
    [3, 'push', 59],
    [2, 'pull_request', 60],
  ],
  'gate.yml': [[4, 'workflow_run', 2]],
  'cron.yml': [[5, 'schedule', 0.4]],
  'hand.yaml': [],
  'storybook.yml': [[6, 'push', 3600]],
  'skip.yml': [],
  'dynamic/q': [[7, 'pull_request', 1]],
};
const OPTS = {
  liveSettings: ['storybook.yml'],
  dynamic: { 'dynamic/q': { name: 'Q (GitHub-managed)', main: NONE, staging: NONE, develop: 'PR' } },
  workflows: Object.fromEntries(Object.entries(CELLS).map(([f, c]) => [f, { ...c, digest: digestOf(FILES[f]) }])),
};
const ROW: Record<string, string> = {
  build: '| [Build](../.github/workflows/build.yml) | PR | — | push + PR + dispatch | 01:00 |',
  gate: '| [Gate](../.github/workflows/gate.yml) | PR | PR | PR + CI run | 00:02 |',
  cron: '| [Cron](../.github/workflows/cron.yml) | — | — | schedule | 00:00 |',
  hand: '| [Hand](../.github/workflows/hand.yaml) | — | — | — | — |',
  story: '| [Storybook](../.github/workflows/storybook.yml) | — | — | — | 60:00 |',
  skip: '| [Skip](../.github/workflows/skip.yml) | — | — | — | — |',
  dyn: '| Q (GitHub-managed) | — | — | PR | 00:01 |',
};
const md = (rows = Object.values(ROW)) =>
  [`| ${HEADER.join(' | ')} |`, '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n');
const others = (name: string) =>
  Object.entries(ROW)
    .filter(([k]) => k !== name)
    .map(([, r]) => r);
const replaced = (name: string, from: string, to: string) => md([ROW[name].replace(from, to), ...others(name)]);
const check = (text: string, files: Files = FILES, meas = MEAS, opts: any = OPTS) =>
  checkTable(text, files, meas, opts);
const entry = (file: string, cells: Partial<Entry>, files: Files = FILES) =>
  checkEntry(file, files, { ...NO, ...cells, digest: digestOf(files[file]) } as Entry);

describe('checkTable', () => {
  it('passes a correct table, also without the closing pipe', () => {
    expect(check(md())).toEqual([]);
    expect(check(replaced('dyn', '00:01 |', '00:01'))).toEqual([]);
  });

  it('fails on a workflow file in no row', () => {
    has(check(md(others('build'))), 'missing row for build.yml');
    has(check(md(others('dyn'))), 'missing row for dynamic/q');
  });

  it('fails on a link to no workflow file, or a row that links nothing and is no GitHub-managed workflow', () => {
    has(check(md([...Object.values(ROW), ROW.build.replace(/build\.yml/g, 'gone.yml')])), 'gone.yml is no file');
    has(check(replaced('build', '../.github/workflows/build.yml', 'build.yml')), 'link build.yml is not');
    has(check(replaced('build', '.github/workflows/build.yml', '.github/workflows/build.json')), 'is not');
    has(check(replaced('dyn', 'Q (GitHub-managed)', 'Old')), '"Old" links no workflow file');
  });

  it('fails on a duplicate row', () => {
    has(check(md([...Object.values(ROW), ROW.build])), 'build.yml is in two rows');
    has(check(md([...Object.values(ROW), ROW.dyn])), 'dynamic/q is in two rows');
  });

  it('fails on a swapped, missing, extra or stale branch cell', () => {
    const swapped = '| [Build](../.github/workflows/build.yml) | push + PR + dispatch | — | PR | 01:00 |';
    const errors = check(md([swapped, ...others('build')]));
    has(errors, 'main of build.yml must be: PR');
    has(errors, 'develop of build.yml must be: push + PR + dispatch');
    has(check(replaced('build', '| PR | — |', '| PR | push |')), 'staging of build.yml must be: —');
    has(check(replaced('build', '| push + PR + dispatch |', '| push + PR |')), 'develop of build.yml must be');
    has(
      check(replaced('build', '| push + PR + dispatch |', '| push + PR + dispatch + schedule |')),
      'develop of build',
    );
    has(check(replaced('dyn', '| PR |', '| — |')), 'develop of dynamic/q must be: PR');
    const workflows = { ...OPTS.workflows, 'skip.yml': { ...OPTS.workflows['skip.yml'], main: 'push' } };
    has(check(md(), FILES, MEAS, { ...OPTS, workflows }), 'main of skip.yml must be: push');
  });

  it('fails on a workflow file without a WORKFLOWS entry, or an entry without a file', () => {
    const rest = { ...OPTS.workflows };
    delete rest['hand.yaml'];
    has(check(md(), FILES, MEAS, { ...OPTS, workflows: rest }), 'WORKFLOWS has no entry for hand.yaml');
    const extra = { ...OPTS.workflows, 'gone.yml': { ...NO, digest: '' } };
    has(check(md(), FILES, MEAS, { ...OPTS, workflows: extra }), 'WORKFLOWS entry gone.yml has no file');
  });

  it('fails on changed startup logic: trigger, branch, path, cron, input or job condition', () => {
    const drift = (doc: Doc) => check(md(), { ...FILES, 'build.yml': doc });
    const build = FILES['build.yml'];
    has(drift({ ...build, on: { ...build.on, push: { branches: ['main'] } } }), 'build.yml: triggers or job');
    has(drift({ ...build, on: { ...build.on, push: { branches: ['develop'], paths: ['a'] } } }), 'digest');
    has(drift({ ...build, on: { ...build.on, schedule: [{ cron: '1 * * * *' }] } }), 'digest');
    has(drift({ ...build, on: { ...build.on, workflow_dispatch: { inputs: { x: {} } } } }), 'digest');
    has(drift({ ...build, jobs: { ...build.jobs, a: { if: "github.ref == 'refs/heads/main'" } } }), 'digest');
    has(drift({ ...build, jobs: { a: build.jobs.a } }), 'digest');
    has(check(md(), { ...FILES, 'skip.yml': { ...FILES['skip.yml'], jobs: { a: { if: 'true' } } } }), 'skip.yml');
  });

  it('fails on a runtime that is not the measured mean, and on — with samples or a time without', () => {
    has(check(replaced('build', '01:00', '—')), 'build.yml must show 01:00 as measured, not —');
    has(check(replaced('build', '01:00', '00:59')), 'must show 01:00 as measured');
    has(check(replaced('build', '01:00', '1:00')), 'must show 01:00 as measured');
    has(check(replaced('build', '01:00', '01:00 (2)')), 'must show 01:00 as measured');
    has(check(replaced('hand', '| — | — | — | — |', '| — | — | — | 00:00 |')), 'hand.yaml must show — as measured');
    const meas = { ...MEAS, 'build.yml': [] as Sample[] };
    has(check(md(), FILES, meas), 'build.yml must show — as measured, not 01:00');
  });

  it('fails on a missing, extra or invalid measurement entry', () => {
    const rest = { ...MEAS };
    delete rest['build.yml'];
    has(check(md(), FILES, rest), 'no measurement entry for build.yml');
    has(
      check(md(), FILES, { ...MEAS, 'gone.yml': [[1, 'push', 1]] }),
      'measurement for gone.yml, which is no workflow',
    );
    const bad: unknown[] = [
      [0, 'push', 1],
      [1, '', 1],
      [1, 'push', 0],
      [1.5, 'push', 1],
      [1, 'push', -1],
      [1, 'push'],
    ];
    for (const sample of bad) {
      has(check(md(), FILES, { ...MEAS, 'hand.yaml': [sample as Sample] }), 'invalid measurement for hand.yaml');
    }
    has(check(md(), FILES, { ...MEAS, 'build.yml': [...MEAS['build.yml'], [3, 'push', 61]] }), 'run 3 twice');
    const many = Array.from({ length: 21 }, (_, i) => [i + 1, 'push', 60] as Sample);
    has(check(md(), FILES, { ...MEAS, 'build.yml': many }), 'invalid measurement for build.yml: 0 to 20 samples');
  });

  it('fails on a heading, prose, a wrong header or a row with another number of cells', () => {
    has(check(`# CI workflows\n\n${md()}`), 'the file holds only the table');
    has(check(`${md()}\nSome prose.\n`), 'the file holds only the table');
    has(check(md().replace('| main | staging |', '| staging | main |')), 'table header');
    has(check(md().replace('| Ø mm:ss |', '| Ø mm:ss | n |')), 'table header');
    has(check(''), 'table header');
    has(check(replaced('build', '01:00 |', '01:00 | 2 |')), '6 cells, expected 5');
  });

  it('fails on a table without its delimiter row, with it later or twice', () => {
    const lines = md().split('\n');
    has(check([lines[0], ...lines.slice(2)].join('\n')), 'the delimiter row (| --- | ... |) must follow the header');
    has(check([lines[0], ...lines.slice(2)].join('\n')), 'the table has no delimiter row');
    has(check([lines[0], lines[2], lines[1], ...lines.slice(3)].join('\n')), 'must follow the header');
    has(check([lines[0], '| --- | --- | --- | --- |', ...lines.slice(2)].join('\n')), 'must follow the header');
    has(check([...lines.slice(0, 3), lines[1], ...lines.slice(3)].join('\n')), 'a second delimiter row');
  });

  it('fails on a blank line inside the table, and allows blank lines after it', () => {
    const lines = md().split('\n');
    has(check([...lines.slice(0, 4), '', ...lines.slice(4)].join('\n')), 'line 5: a blank line inside the table');
    has(check([lines[0], '', ...lines.slice(1)].join('\n')), 'line 2: a blank line inside the table');
    const errors = check([...lines.slice(0, 3), '', '', ...lines.slice(3, 5), '', ...lines.slice(5)].join('\n'));
    expect(errors.filter((e) => e.includes('blank line'))).toEqual(['line 4: a blank line inside the table']);
    expect(check(`${md()}\n\n\n`)).toEqual([]);
    expect(check(`\n\n${md()}`)).toEqual([]);
  });

  it('fails on prose or a second link in the workflow cell', () => {
    has(
      check(replaced('build', '(../.github/workflows/build.yml)', '(../.github/workflows/build.yml) manual too')),
      'exactly one link',
    );
    has(check(replaced('build', '| [Build]', '| See [Build]')), 'exactly one link');
    const two = '[Build](../.github/workflows/build.yml), [Gate](../.github/workflows/gate.yml)';
    has(
      check(md([ROW.build.replace('[Build](../.github/workflows/build.yml)', two), ...others('build')])),
      'exactly one link',
    );
    has(check(replaced('dyn', 'Q (GitHub-managed)', 'Q (GitHub-managed) daily')), 'links no workflow file');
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
    has(check(md(), FILES, MEAS, { ...OPTS, liveSettings: ['gone.yml'] }), 'names gone.yml, which is no workflow');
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

  it('formatMean rounds to the nearest second, half up, as mm:ss', () => {
    expect(formatMean(14.65)).toBe('00:15');
    expect(formatMean(59.5)).toBe('01:00');
    expect(formatMean(182.3)).toBe('03:02');
    expect(formatMean(6000)).toBe('100:00');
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

  it('checkSamples accepts an empty list and rejects a non-list', () => {
    expect(checkSamples('x', [])).toEqual([]);
    expect(checkSamples('x', null as unknown as Sample[])).toEqual(['invalid measurement for x: 0 to 20 samples']);
  });

  it('parseTable returns the rows of the table', () => {
    const { rows, errors } = parseTable(md());
    expect(errors).toEqual([]);
    expect(rows.length).toBe(7);
    expect(rows[0].cells[4]).toBe('01:00');
  });
});
