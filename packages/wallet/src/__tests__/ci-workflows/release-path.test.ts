// The release path develop -> staging -> main: the scripts of release-gate.yml, release-source.yml and
// auto-release-pr.yaml run as GitHub runs them, with a fake `gh` that serves a scenario, evaluates `--jq` with jq and logs
// what a script would post or start; the two git scripts run on small repositories. Needs bash, git, python3 and jq, as
// the GitHub-hosted runner has them.
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { load } from 'js-yaml';
import { tmpdir } from 'os';
import { join } from 'path';
import { conditionValue } from './expression';

const ROOT = join(__dirname, '..', '..', '..', '..', '..');
const workflow = (file: string) => load(readFileSync(join(ROOT, '.github', 'workflows', file), 'utf8')) as any;
const REPO = 'DFXswiss/packages';
const HEAD = 'c'.repeat(40);
const OTHER = 'd'.repeat(40);
const BOT = 'github-actions[bot]';

// state.get: path (as asked for) -> answer; state.fail: a path part that GitHub answers with HTTP 500.
const FAKE_GH = `#!${process.execPath}
const { readFileSync, appendFileSync } = require('fs');
const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(process.env.FAKE_STATE, 'utf8'));
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const log = (entry) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + '\\n');
const fields = () => Object.fromEntries(args.flatMap((a, i) => (a === '-f' ? [args[i + 1].split(/=(.*)/s).slice(0, 2)] : [])));
let answer;
if (args[0] === 'pr' && args[1] === 'list') answer = state.open?.[value('--head') + ':' + value('--base')] ?? [];
else if (args[0] === 'pr' && args[1] === 'create') {
  log({ create: value('--head') + ':' + value('--base'), draft: args.includes('--draft'), title: value('--title') });
  console.log('https://github.com/${REPO}/pull/77');
  process.exit(0);
} else if (args[0] === 'workflow') {
  log({ dispatch: args[2], ref: value('--ref'), ...fields() });
  process.exit(0);
} else {
  const path = args.slice(1).find((a, i) => !a.startsWith('-') && args[i] !== '-X');
  if ((state.fail ?? []).some((part) => path.includes(part))) {
    console.error('gh: Server Error (HTTP 500)');
    process.exit(1);
  }
  if (args.includes('-X')) {
    log({ post: path, ...fields() });
    process.exit(0);
  }
  answer = state.get[path];
  if (answer === undefined) {
    console.error('gh: Not Found (HTTP 404) ' + path);
    process.exit(1);
  }
}
if (value('--jq') === undefined) console.log(JSON.stringify(answer));
else {
  const jq = spawnSync('jq', ['-r', value('--jq')], { input: JSON.stringify(answer), encoding: 'utf8' });
  process.stdout.write(jq.stdout);
  process.stderr.write(jq.stderr);
  process.exit(jq.status ?? 1);
}
`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'release-path-'));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'gh'), FAKE_GH);
  chmodSync(join(dir, 'bin', 'gh'), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function run(command: string, args: string[], cwd: string, env: Record<string, string> = {}) {
  const done = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, ...GIT_ENV, ...env },
  });
  return { code: done.status, output: `${done.stdout}${done.stderr}` };
}

// Runs the script of a workflow step on a scenario.
function step(file: string, name: string, state: unknown, env: Record<string, string>) {
  const job = Object.values<any>(workflow(file).jobs)[0];
  const found = job.steps.find((s: any) => s.name === name);
  // every run gets an empty workspace, as on GitHub
  const work = mkdtempSync(join(dir, 'work-'));
  const script = join(dir, 'script');
  const log = join(dir, 'log');
  const output = join(dir, 'output');
  writeFileSync(script, found.run);
  writeFileSync(join(dir, 'state'), JSON.stringify(state));
  writeFileSync(log, '');
  writeFileSync(output, '');
  const python = String(found.shell ?? '').startsWith('python3');
  const done = run(python ? 'python3' : 'bash', python ? ['-I', script] : ['-e', script], work, {
    ...job.env,
    FAKE_STATE: join(dir, 'state'),
    FAKE_LOG: log,
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    RUNNER_TEMP: dir,
    REPO,
    ...env,
  });
  const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  return { ...done, log: lines.map((line) => JSON.parse(line)), result: readFileSync(output, 'utf8') };
}

describe('release-gate.yml', () => {
  const API = `repos/${REPO}`;
  const marker = (kind: string, head = HEAD, result = 'pass') =>
    `Record.\n\n<!-- A38-RELEASE-RECORD:v1 ${JSON.stringify({ kind, head, result })} -->`;
  const comment = (id: number, body: string, extra: object = {}) => ({
    id,
    body,
    html_url: `https://example.com/${id}`,
    user: { login: 'Releaser', type: 'User' },
    created_at: '2026-12-26T10:00:00Z',
    updated_at: '2026-12-26T10:00:00Z',
    performed_via_github_app: null,
    ...extra,
  });
  const records = (head = HEAD) => [
    comment(1, marker('release-review', head)),
    comment(2, marker('cloudflare-security-review', head)),
  ];
  const prCi = (extra: object = {}) => ({
    id: 50,
    head_sha: HEAD,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    run_attempt: 1,
    html_url: 'https://example.com/run/50',
    head_repository: { full_name: REPO },
    ...extra,
  });
  const NAMES = ['PR CI', 'release review', 'Cloudflare security review'];

  type Scenario = { runs?: object[]; comments?: object[]; statuses?: object[]; gates?: object[]; fail?: string[] };
  function judge(scenario: Scenario, env: Record<string, string> = {}) {
    const { runs = [prCi()], comments = records(), statuses = [], gates = [], fail = [] } = scenario;
    const pull = {
      number: 7,
      state: 'open',
      html_url: 'https://example.com/pull/7',
      base: { ref: 'main' },
      head: { sha: HEAD, ref: 'staging', repo: { full_name: REPO } },
    };
    const own = `${API}/actions/workflows/release-gate.yml/runs?`;
    const get: Record<string, unknown> = {
      [`${API}/pulls?state=open&base=main&head=DFXswiss:staging&per_page=100`]: [[pull]],
      [`${own}per_page=100`]: { workflow_runs: gates },
      [`${own}status=queued&per_page=100`]: { workflow_runs: [] },
      [`${own}status=in_progress&per_page=100`]: { workflow_runs: [] },
      [`${API}/actions/workflows/pr.yaml/runs?head_sha=${HEAD}&per_page=100`]: { workflow_runs: runs },
      [`${API}/actions/runs/50/jobs?filter=latest&per_page=30`]: [
        { jobs: [{ name: 'Lint, build and test', status: 'completed', conclusion: 'success' }] },
      ],
      [`${API}/actions/runs/900/jobs?filter=latest&per_page=30`]: [
        { jobs: [{ name: 'release gate run', status: 'in_progress', conclusion: null }] },
      ],
      [`${API}/issues/7/comments?per_page=100`]: [comments],
      [`${API}/commits/${HEAD}/status?per_page=100`]: { statuses },
      [`${API}/collaborators/Releaser/permission`]: { permission: 'write' },
    };
    const done = step(
      'release-gate.yml',
      'Judge the release pull request and post the release gate statuses',
      { get, fail },
      { EVENT: 'schedule', RUN_ID: '100', RUN_URL: 'https://example.com/run/100', RECORDERS: 'releaser', ...env },
    );
    const posted = done.log.map((e) => {
      expect(e.post).toBe(`${API}/statuses/${HEAD}`);
      return [e.context.replace(/^release gate \/ /, ''), e.state];
    });
    return { ...done, posted: Object.fromEntries(posted) as Record<string, string>, count: posted.length };
  }

  it('is pending, never failed, while the check has not run and no review is recorded', () => {
    const done = judge({ runs: [], comments: [] });
    expect(done.code).toBe(0);
    expect(done.posted).toEqual({
      ...Object.fromEntries(NAMES.map((n) => [n, 'pending'])),
      'release gate': 'pending',
    });
    expect(done.log[3].description).toBe(`0 of 3 passed; waiting for: ${NAMES.join(', ')}`);
  });

  it('passes with a green push run and both records of the head, one status per item', () => {
    const done = judge({});
    expect(done.posted).toEqual({
      ...Object.fromEntries(NAMES.map((n) => [n, 'success'])),
      'release gate': 'success',
    });
    expect(done.log.map((e) => e.context)).toEqual([...NAMES.map((n) => `release gate / ${n}`), 'release gate']);
  });

  it('posts an unchanged status not again', () => {
    const statuses = judge({}).log.map(({ context, state, description, target_url }) => ({
      context,
      state,
      description,
      target_url,
    }));
    expect(judge({ statuses }).count).toBe(0);
  });

  it('counts a record only for the head it names', () => {
    const done = judge({ comments: records(OTHER) });
    expect(done.posted).toEqual({
      'PR CI': 'success',
      'release review': 'pending',
      'Cloudflare security review': 'pending',
      'release gate': 'pending',
    });
  });

  it.each([
    ['a failed review', comment(1, marker('release-review', HEAD, 'fail')), 'failure'],
    ['an edited record', comment(1, marker('release-review'), { updated_at: '2026-12-26T11:00:00Z' }), 'failure'],
    ['a malformed record', comment(1, `${marker('release-review')} A38-RELEASE-RECORD`), 'failure'],
    ['an unlisted poster', comment(1, marker('release-review'), { user: { login: 'x', type: 'User' } }), 'pending'],
  ])('does not pass %s', (_name, first, state) => {
    const done = judge({ comments: [first, records()[1]] });
    expect([done.posted['release review'], done.posted['release gate']]).toEqual([state, state]);
  });

  it('counts no record without the variable of the recorders', () => {
    expect(judge({}, { RECORDERS: '' }).posted['release gate']).toBe('pending');
  });

  it.each([
    ['a running run', [prCi({ status: 'in_progress', conclusion: null })], 'pending'],
    ['a failed run', [prCi({ conclusion: 'failure' })], 'failure'],
    [
      'a newer run beside an older green one',
      [prCi({ id: 49 }), prCi({ status: 'queued', conclusion: null })],
      'pending',
    ],
    ['a pull_request run', [prCi({ event: 'pull_request' })], 'pending'],
    ['a run of a fork', [prCi({ head_repository: { full_name: 'x/packages' } })], 'pending'],
  ])('does not pass %s of PR CI', (_name, runs, state) => {
    const done = judge({ runs });
    expect([done.posted['PR CI'], done.posted['release gate']]).toEqual([state, state]);
  });

  it('sets the overall status pending and ends red when GitHub does not answer', () => {
    const done = judge({ fail: ['/issues/7/comments'] });
    expect([done.code, done.posted]).toEqual([1, { 'release gate': 'pending' }]);
  });

  it('stops green without a post when a newer run judges', () => {
    const done = judge({ gates: [{ id: 900, status: 'in_progress', conclusion: null }] });
    expect([done.code, done.count]).toEqual([0, 0]);
    expect(done.output).toContain('superseded; run 900 judges');
  });

  it('refuses a dispatch on another branch than main', () => {
    const done = judge({}, { EVENT: 'workflow_dispatch', REF: 'refs/heads/feature' });
    expect([done.code, done.count]).toEqual([1, 0]);
  });

  it('starts on the end of the first push run of staging, and on every step of a re-run or a dispatched run', () => {
    const doc = workflow('release-gate.yml');
    expect(doc.on.workflow_run).toEqual({
      workflows: [workflow('pr.yaml').name],
      types: ['requested', 'in_progress', 'completed'],
      branches: ['staging'],
    });
    const starts = (action: string, event: string, run_attempt: number, head_branch = 'staging') =>
      conditionValue(doc.jobs.gate.if, {
        github: {
          event_name: 'workflow_run',
          repository: REPO,
          event: { action, workflow_run: { event, run_attempt, head_branch, head_repository: { full_name: REPO } } },
        },
      });
    expect(starts('requested', 'push', 1)).toBe(false);
    expect(starts('completed', 'push', 1)).toBe(true);
    expect(starts('requested', 'push', 2)).toBe(true);
    expect(starts('requested', 'workflow_dispatch', 1)).toBe(true);
    expect(starts('completed', 'push', 1, 'develop')).toBe(false);
  });
});

describe('release-source.yml', () => {
  const check = (pull: object, env: Record<string, string> = {}) =>
    step(
      'release-source.yml',
      'The head is the branch before the base on the release path',
      {
        get: {
          [`repos/${REPO}/pulls/5`]: {
            state: 'open',
            base: { ref: 'staging' },
            head: { ref: 'develop', sha: HEAD, repo: { full_name: REPO } },
            user: { login: BOT },
            ...pull,
          },
        },
      },
      { PR: '5', HEAD_SHA: HEAD, EVENT: 'pull_request', REF: 'refs/pull/5/merge', AUTOMATION: BOT, ...env },
    );
  const from = (ref: string, repo = REPO) => ({ head: { ref, sha: HEAD, repo: { full_name: repo } } });

  it('runs its job on every pull request into staging or main, without a condition', () => {
    const doc = workflow('release-source.yml');
    expect(doc.on.pull_request.branches).toEqual(['staging', 'main']);
    expect(doc.jobs.source.if).toBeUndefined();
    expect(doc.jobs.source.name).toBe('release source branch');
  });

  it('passes the two release pull requests of the automation', () => {
    expect(check({})).toMatchObject({ code: 0, result: 'base=staging\n' });
    expect(check({ base: { ref: 'main' }, ...from('staging') })).toMatchObject({ code: 0, result: 'base=main\n' });
    expect(check({}, { EVENT: 'workflow_dispatch', REF: 'refs/heads/develop' }).code).toBe(0);
  });

  it.each([
    ['a feature branch into staging', from('feat/x'), 'must come from develop'],
    ['develop into main', { base: { ref: 'main' } }, 'must come from staging'],
    ['develop of a fork', from('develop', 'someone/packages'), 'must come from develop'],
    ['a deleted fork', { head: { ref: 'develop', sha: HEAD, repo: null } }, 'must come from develop'],
    ['a pull request a person opened', { user: { login: 'TaprootFreak' } }, 'only the release automation'],
    ['a closed pull request', { state: 'closed' }, 'not open'],
  ])('fails %s', (_name, pull, text) => {
    const done = check(pull);
    expect(done.code).toBe(1);
    expect(done.output).toContain(text);
  });

  it('fails a dispatch on another branch and a head that moved on', () => {
    expect(check({}, { EVENT: 'workflow_dispatch', REF: 'refs/heads/staging' }).code).toBe(1);
    expect(check({}, { HEAD_SHA: OTHER }).output).toContain('the run of that head decides');
  });
});

// A repository whose main, staging and develop start at one commit.
function repository() {
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => {
    const done = run('git', args, repo);
    if (done.code !== 0) throw new Error(`git ${args.join(' ')}: ${done.output}`);
    return done.output.trim();
  };
  git('init', '--quiet', '--initial-branch=main');
  mkdirSync(join(repo, 'scripts'));
  writeFileSync(
    join(repo, 'scripts', 'release-ancestry.sh'),
    readFileSync(join(ROOT, 'scripts', 'release-ancestry.sh'), 'utf8'),
  );
  git('add', '.');
  git('commit', '--quiet', '-m', 'start');
  git('branch', 'staging');
  git('branch', 'develop');
  const commit = (branch: string, name: string) => {
    git('checkout', '--quiet', branch);
    writeFileSync(join(repo, name), name);
    git('add', '.');
    git('commit', '--quiet', '-m', name);
  };
  const merge = (head: string, base: string) => {
    git('checkout', '--quiet', base);
    git('merge', '--quiet', '--no-ff', '-m', `Merge ${head} into ${base}`, head);
  };
  const ancestry = (base: 'staging' | 'main') =>
    run(
      'bash',
      [join(ROOT, 'scripts', 'release-ancestry.sh'), base, base, base === 'main' ? 'staging' : 'develop'],
      repo,
    );
  const release = () => {
    merge('develop', 'staging');
    merge('staging', 'main');
  };
  return { repo, git, commit, merge, ancestry, release };
}

describe('the ancestry of the release path', () => {
  it('holds over releases with version commits on develop, with and without a stable release', () => {
    const { commit, merge, ancestry, release } = repository();
    for (const name of ['one', 'two']) {
      commit('develop', name);
      commit('develop', `Publish beta ${name}`);
      release();
      expect([ancestry('staging').code, ancestry('main').code]).toEqual([0, 0]);
    }
    commit('main', 'Publish stable');
    merge('main', 'develop');
    expect(ancestry('staging').code).toBe(0);
    release();
    expect([ancestry('staging').code, ancestry('main').code]).toEqual([0, 0]);
  });

  it('refuses a commit made on main until staging has it', () => {
    const { commit, ancestry, release } = repository();
    commit('develop', 'one');
    release();
    commit('main', 'hotfix');
    const done = ancestry('main');
    expect(done.code).toBe(1);
    expect(done.output).toContain('hotfix');
  });

  // The stable release of publish.yaml after staging took a newer release: the sync of main brings an older staging
  // commit into develop.
  function stableAfterNewerStaging() {
    const all = repository();
    all.commit('develop', 'one');
    all.release();
    all.commit('develop', 'two');
    all.merge('develop', 'staging');
    all.commit('main', 'Publish stable');
    all.merge('main', 'develop');
    const clone = join(dir, 'clone');
    all.git('checkout', '--quiet', 'develop');
    all.git('clone', '--quiet', all.repo, clone);
    const record = () => {
      const done = run('bash', [join(ROOT, 'scripts', 'record-staging-in-develop.sh')], clone);
      const push = run('git', ['push', '--quiet', 'origin', 'HEAD:refs/heads/recorded'], clone);
      expect(push.code).toBe(0);
      return done;
    };
    return { ...all, record };
  }

  it('is kept by record-staging-in-develop.sh, without a change of content', () => {
    const { git, ancestry, record } = stableAfterNewerStaging();
    expect(ancestry('staging').output).toContain('2 merge bases');
    expect(record().code).toBe(0);
    expect(git('diff', 'develop', 'recorded')).toBe('');
    git('reset', '--quiet', '--hard', 'recorded');
    expect(ancestry('staging').code).toBe(0);
    expect(record().output).toContain('already contains staging');
  });

  it('leaves a staging with a commit of its own alone', () => {
    const { git, commit, record } = stableAfterNewerStaging();
    commit('staging', 'own');
    const done = record();
    expect([done.code, done.output.includes('::warning::')]).toEqual([0, true]);
    expect(git('rev-parse', 'recorded')).toBe(git('rev-parse', 'develop'));
  });

  it('is recorded by the stable release before it pushes', () => {
    const stable = workflow('publish.yaml').jobs.publish.steps.find((s: any) => /stable/.test(s.name)).run as string;
    const at = (text: string) => stable.indexOf(text);
    expect(at('git merge --no-ff -X theirs')).toBeGreaterThan(0);
    expect(at('bash scripts/record-staging-in-develop.sh')).toBeGreaterThan(at('git merge --no-ff -X theirs'));
    expect(at('git push --atomic')).toBeGreaterThan(at('bash scripts/record-staging-in-develop.sh'));
    expect(existsSync(join(ROOT, 'scripts', 'record-staging-in-develop.sh'))).toBe(true);
  });
});

describe('version-commit.mjs', () => {
  type Tree = Record<string, unknown>;
  const lockOf = (core: string, react: string, extra: object = {}) => ({
    lockfileVersion: 2,
    packages: {
      'packages/core': { name: '@dfx.swiss/core', version: core },
      'packages/react': { name: '@dfx.swiss/react', version: react, dependencies: { '@dfx.swiss/core': `^${core}` } },
      ...extra,
    },
    dependencies: {
      '@dfx.swiss/react': { version: 'file:packages/react', requires: { '@dfx.swiss/core': `^${core}` } },
    },
  });
  const tree = (core: string, react: string): Tree => ({
    'package-lock.json': lockOf(core, react),
    'packages/core/package.json': { name: '@dfx.swiss/core', version: core, scripts: { build: 'tsc' } },
    'packages/react/package.json': {
      name: '@dfx.swiss/react',
      version: react,
      dependencies: { '@dfx.swiss/core': `^${core}`, other: '^1.0.0' },
    },
  });
  // Commits a tree before and the changes of a version commit after it.
  function commits(changes: Tree, before: Tree = {}) {
    const repo = join(dir, 'versions');
    mkdirSync(repo);
    const git = (...args: string[]) => expect(run('git', args, repo).code).toBe(0);
    const write = (files: Tree) => {
      for (const [file, content] of Object.entries(files)) {
        mkdirSync(join(repo, file, '..'), { recursive: true });
        writeFileSync(join(repo, file), typeof content === 'string' ? content : JSON.stringify(content));
      }
      git('add', '.');
      git('commit', '--quiet', '-m', 'x');
    };
    git('init', '--quiet');
    write({ ...tree('1.0.0-beta.0', '2.0.0-beta.0'), 'packages/core/src/a.ts': 'a', ...before });
    write(changes);
    return repo;
  }
  const SCRIPT = join(ROOT, 'scripts', 'version-commit.mjs');
  const prove = (changes: Tree) => run(process.execPath, [SCRIPT, 'HEAD'], commits(changes));
  const next = tree('1.0.0-beta.1', '2.0.0-beta.1');
  const manifest = next['packages/core/package.json'] as object;

  it('passes new versions, the ranges on them and changelogs, a first one included', () => {
    const done = prove({ ...next, 'packages/core/CHANGELOG.md': 'new' });
    expect([done.code, done.output]).toEqual([0, expect.stringContaining('changes only versions and changelogs')]);
  });

  it.each<[string, Tree, string]>([
    ['a source file', { 'packages/core/src/a.ts': 'b' }, 'src/a.ts (M) is no file of a version commit'],
    ['a workflow', { '.github/workflows/x.yml': 'x' }, 'x.yml (A) is no file of a version commit'],
    [
      'another field of a manifest',
      { 'packages/core/package.json': { ...manifest, scripts: { build: 'x' } } },
      'packages/core/package.json changes more than versions',
    ],
    [
      'another entry of the lock file',
      { 'package-lock.json': lockOf('1.0.0-beta.1', '2.0.0-beta.1', { 'node_modules/evil': { version: '1.0.0' } }) },
      'package-lock.json changes more than versions',
    ],
    [
      'a lock file that was not renewed',
      { 'package-lock.json': lockOf('1.0.0-beta.0', '2.0.0-beta.0') },
      'package-lock.json does not match packages/core/package.json',
    ],
    [
      'an older range in the dependencies section of the lock file',
      {
        'package-lock.json': {
          ...lockOf('1.0.0-beta.1', '2.0.0-beta.1'),
          dependencies: lockOf('1.0.0-beta.0', '2.0.0-beta.0').dependencies,
        },
      },
      'package-lock.json requires @dfx.swiss/core ^1.0.0-beta.0 for @dfx.swiss/react',
    ],
    [
      'a range on an older version',
      { 'packages/react/package.json': tree('1.0.0-beta.0', '2.0.0-beta.1')['packages/react/package.json'] },
      'does not name the current version 1.0.0-beta.1',
    ],
  ])('refuses %s', (_name, changes, text) => {
    const done = prove({ ...next, 'packages/core/CHANGELOG.md': 'new', ...changes });
    expect(done.code).toBe(1);
    expect(done.output).toContain(text);
  });

  it('refuses a merge commit', () => {
    const repo = repository();
    repo.commit('develop', 'one');
    repo.merge('develop', 'staging');
    const done = run(process.execPath, [SCRIPT, 'HEAD'], repo.repo);
    expect([done.code, done.output]).toEqual([1, expect.stringContaining('has 2 parents, not one')]);
  });

  // The step of develop-head-ci.yml: true when it finds the commit pure.
  function proven(changes: Tree, before: Tree) {
    const repo = commits(changes, before);
    const rev = (name: string) => run('git', ['rev-parse', name], repo).output.trim();
    const output = join(dir, 'output');
    writeFileSync(output, '');
    const steps = workflow('develop-head-ci.yml').jobs.dispatch.steps as any[];
    const done = run('bash', ['-e', '-c', steps.find((s) => s.id === 'proof').run], repo, {
      SHA: rev('HEAD'),
      PARENT: rev('HEAD^'),
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: output,
    });
    expect(done.code).toBe(0);
    return readFileSync(output, 'utf8') === 'pure=true\n';
  }

  it('is run by develop-head-ci.yml from the commit before, so a commit cannot replace the script that judges it', () => {
    const script = { 'scripts/version-commit.mjs': readFileSync(SCRIPT, 'utf8') };
    expect(proven(next, script)).toBe(true);
    rmSync(join(dir, 'versions'), { recursive: true });
    expect(proven({ ...next, 'scripts/version-commit.mjs': 'process.exit(0)' }, script)).toBe(false);
    rmSync(join(dir, 'versions'), { recursive: true });
    expect(proven({ ...next, 'scripts/version-commit.mjs': 'process.exit(0)' }, {})).toBe(false);
  });
});

describe('develop-head-ci.yml', () => {
  const API = `repos/${REPO}`;
  const FIND = 'Find what the head of develop needs';
  const POST = 'Post the result of the commit before, or start PR CI';
  const DISPATCH = { dispatch: 'pr.yaml', ref: 'develop' };
  const find = (message: string, runs = 0, parents = 1, event = 'workflow_run') =>
    step(
      'develop-head-ci.yml',
      FIND,
      {
        get: {
          [`${API}/branches/develop`]: { commit: { sha: HEAD } },
          [`${API}/actions/workflows/pr.yaml/runs?head_sha=${HEAD}&per_page=1`]: { total_count: runs },
          [`${API}/commits/${HEAD}`]: { commit: { message }, parents: Array(parents).fill({ sha: OTHER }) },
        },
      },
      { EVENT: event },
    );
  // own: the PR CI runs the head itself has when the step is about to write
  const post = (runs: object[], pure = 'true', statuses: object[] = [], parent = OTHER, own = 0, fail: string[] = []) =>
    step(
      'develop-head-ci.yml',
      POST,
      {
        get: {
          [`${API}/actions/workflows/pr.yaml/runs?head_sha=${OTHER}&per_page=100`]: { workflow_runs: runs },
          [`${API}/commits/${HEAD}/status?per_page=100`]: { statuses },
          [`${API}/actions/workflows/pr.yaml/runs?head_sha=${HEAD}&per_page=1`]: { total_count: own },
        },
        fail,
      },
      { CONTEXT: 'Lint, build and test', SHA: HEAD, PARENT: parent, PURE: pure },
    );
  const prCi = (extra: object = {}) => ({
    id: 50,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    html_url: 'https://example.com/run/50',
    ...extra,
  });

  it('leaves a head with a PR CI run alone', () => {
    expect(find('Publish\n\n - a@1', 1)).toMatchObject({ code: 0, result: `sha=${HEAD}\n` });
  });

  it('takes only a commit named Publish on one parent for a version commit', () => {
    expect(find('Publish\n\n - a@1').result).toBe(`sha=${HEAD}\nparent=${OTHER}\n`);
    expect(find('Publish it', 0, 1, 'schedule').result).toBe(`sha=${HEAD}\nwhole=true\n`);
    expect(find('Publish', 0, 2, 'schedule').result).toBe(`sha=${HEAD}\nwhole=true\n`);
    // after another run a missing run may only be new: the schedule starts one
    expect(find('chore: sync main into develop after release', 0, 2).result).toBe(`sha=${HEAD}\n`);
  });

  it.each([
    ['success', [prCi()]],
    ['pending', [prCi({ status: 'in_progress', conclusion: null })]],
    ['failure', [prCi({ conclusion: 'failure' })]],
    ['failure', [prCi({ conclusion: 'cancelled' })]],
    ['failure', [prCi({ id: 49 }), prCi({ conclusion: 'failure' })]],
    ['success', [prCi({ id: 60, event: 'pull_request', conclusion: 'failure' }), prCi()]],
  ])('posts %s from the newest whole run of the commit before', (state, runs) => {
    const done = post(runs);
    expect(done.code).toBe(0);
    expect(done.log).toEqual([
      expect.objectContaining({
        post: `${API}/statuses/${HEAD}`,
        state,
        context: 'Lint, build and test',
        target_url: 'https://example.com/run/50',
      }),
    ]);
    expect(done.log[0].description.length).toBeLessThanOrEqual(140);
    const { context, description, target_url } = done.log[0];
    expect(post(runs, 'true', [{ context, state, description, target_url }]).log).toEqual([]);
    // the same result of another run: the link has to follow
    const older = { context, state, description, target_url: 'https://example.com/run/1' };
    expect(post(runs, 'true', [older]).log).toHaveLength(1);
  });

  it('starts a whole run when the commit before has no whole run, and for a head that is no version commit', () => {
    expect(post([]).log).toEqual([DISPATCH]);
    expect(post([prCi({ event: 'pull_request' })]).log).toEqual([DISPATCH]);
    expect(post([], '', [], '').log).toEqual([DISPATCH]);
  });

  it('writes nothing over a run that a person started on the head after the first step looked', () => {
    const pending = [{ context: 'Lint, build and test', state: 'pending', description: 'running', target_url: 'x' }];
    // the result of the commit before, a failed proof, and the dispatch of a whole run
    for (const [runs, pure] of [
      [[prCi()], 'true'],
      [[prCi()], ''],
      [[], 'true'],
    ] as const) {
      expect(post([...runs], pure, pending, OTHER, 1)).toMatchObject({ code: 0, log: [] });
      // GitHub does not say whether there is a run: no write, and a red run
      expect(post([...runs], pure, pending, OTHER, 0, [`head_sha=${HEAD}`])).toMatchObject({ code: 1, log: [] });
    }
  });

  it('posts a red status once and starts no second whole run of the push when the proof fails', () => {
    const done = post([prCi()], '');
    expect(done.code).toBe(0);
    expect(done.log).toEqual([
      expect.objectContaining({
        post: `${API}/statuses/${HEAD}`,
        state: 'failure',
        context: 'Lint, build and test',
        description: expect.stringContaining('start PR CI on develop by hand'),
        target_url: `https://github.com/${REPO}/actions/workflows/pr.yaml`,
      }),
    ]);
    expect(done.log[0].description.length).toBeLessThanOrEqual(140);
    const { context, state, description, target_url } = done.log[0];
    expect(post([prCi()], '', [{ context, state, description, target_url }]).log).toEqual([]);
  });

  it('posts under the name of the required check of PR CI, and runs the proof without a token', () => {
    const steps = workflow('develop-head-ci.yml').jobs.dispatch.steps as any[];
    const context = steps.find((s) => s.name === POST).env.CONTEXT;
    expect(workflow('pr.yaml').jobs.build.name).toContain(`'${context}'`);
    const proof = steps.find((s) => s.id === 'proof');
    expect(proof.env).toEqual({ SHA: '${{ steps.head.outputs.sha }}', PARENT: '${{ steps.head.outputs.parent }}' });
    expect(steps.find((s) => s.uses).with['persist-credentials']).toBe(false);
  });

  it('runs after PR CI and publish.yaml on develop, not after a pull request', () => {
    const doc = workflow('develop-head-ci.yml');
    expect(doc.on.workflow_run).toEqual({
      workflows: [workflow('pr.yaml').name, workflow('publish.yaml').name],
      types: ['completed'],
      branches: ['develop'],
    });
    const starts = (event: string, full_name = REPO) =>
      conditionValue(doc.jobs.dispatch.if, {
        github: {
          event_name: 'workflow_run',
          repository: REPO,
          event: { workflow_run: { event, head_repository: { full_name } } },
        },
      });
    expect([starts('push'), starts('workflow_dispatch')]).toEqual([true, true]);
    expect([starts('pull_request'), starts('push', 'someone/packages')]).toEqual([false, false]);
    expect(conditionValue(doc.jobs.dispatch.if, { github: { event_name: 'schedule' } })).toBe(true);
  });
});

describe('the commit status of a dispatched PR CI run', () => {
  const BUILD = 'Report the result of a dispatched run as a commit status';
  it.each([
    ['success', 'success'],
    ['failure', 'failure'],
    ['cancelled', 'error'],
    ['', 'error'],
  ])('reports the job status "%s" as %s', (result, state) => {
    const script = workflow('pr.yaml').jobs.build.steps.find((s: any) => s.name === BUILD).run;
    const files = { FAKE_STATE: join(dir, 'state'), FAKE_LOG: join(dir, 'log') };
    writeFileSync(files.FAKE_STATE, '{}');
    writeFileSync(files.FAKE_LOG, '');
    const env = {
      ...files,
      GITHUB_REPOSITORY: REPO,
      GITHUB_SHA: HEAD,
      GITHUB_RUN_ID: '9',
      GITHUB_SERVER_URL: 'https://x',
    };
    const done = run('bash', ['-e', '-c', script], dir, { ...env, CONTEXT: 'Lint, build and test', RESULT: result });
    expect(done.code).toBe(0);
    expect(JSON.parse(readFileSync(files.FAKE_LOG, 'utf8'))).toMatchObject({
      post: `repos/${REPO}/statuses/${HEAD}`,
      state,
      context: 'Lint, build and test',
      target_url: `https://x/${REPO}/actions/runs/9`,
    });
  });

  const start = (state: object) => {
    // no real wait between the tries
    writeFileSync(join(dir, 'bin', 'sleep'), '#!/bin/sh\n', { mode: 0o755 });
    return step('pr.yaml', 'Report the start of a dispatched run as a commit status', state, {
      CONTEXT: 'Lint, build and test',
      GITHUB_REPOSITORY: REPO,
      GITHUB_SHA: HEAD,
      GITHUB_RUN_ID: '9',
      GITHUB_SERVER_URL: 'https://x',
    });
  };

  it('is pending from the start of the run, and the job fails when that is not posted', () => {
    const done = start({});
    expect(done.code).toBe(0);
    expect(done.log).toEqual([
      expect.objectContaining({
        post: `repos/${REPO}/statuses/${HEAD}`,
        state: 'pending',
        context: 'Lint, build and test',
        target_url: `https://x/${REPO}/actions/runs/9`,
      }),
    ]);
    const failed = start({ fail: ['/statuses/'] });
    expect([failed.code, failed.log]).toEqual([1, []]);
    expect(failed.output.match(/HTTP 500/g)).toHaveLength(3);
    expect(failed.output).toContain('::error::the pending commit status');
  });

  it.each([
    ['workflow_dispatch', 'success', 'success', 0],
    ['workflow_dispatch', 'failure', 'success', 1],
    ['workflow_dispatch', 'success', 'failure', 1],
    ['push', 'failure', 'success', 0],
    ['push', 'success', 'cancelled', 1],
  ])('gives a %s run with start %s and wallet %s the exit code %s', (event, started, wallet, code) => {
    const script = workflow('pr.yaml').jobs.build.steps[0].run;
    const env = { GITHUB_EVENT_NAME: event, START: started, PACKAGES: 'success', WALLET: wallet };
    expect(run('bash', ['-e', '-c', script], dir, env).code).toBe(code);
  });
});

describe('auto-release-pr.yaml', () => {
  const SOURCE = `repos/${REPO}/actions/workflows/release-source.yml/runs?head_sha=${HEAD}&per_page=100`;
  const open = (extra: object = {}) => [{ number: 5, headRefOid: HEAD, isCrossRepository: false, ...extra }];
  function release(repo: ReturnType<typeof repository>, state: object, event = 'push') {
    return step('auto-release-pr.yaml', 'Open the missing release pull requests', state, {
      EVENT: event,
      SHA: repo.git('rev-parse', 'develop'),
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${repo.repo}.insteadOf`,
      GIT_CONFIG_VALUE_0: `https://github.com/${REPO}.git`,
    });
  }
  const started = (branch: string, pr: string) => ({ dispatch: 'release-source.yml', ref: branch, pr });

  it('opens develop -> staging as a draft and starts its source check', () => {
    const repo = repository();
    repo.commit('develop', 'one');
    const done = release(repo, {});
    expect(done).toMatchObject({ code: 0 });
    expect(done.log).toEqual([
      { create: 'develop:staging', draft: true, title: 'Release: develop -> staging' },
      started('develop', '77'),
    ]);
  });

  it('opens staging -> main after the merge into staging, also beside a pull request from a fork', () => {
    const repo = repository();
    repo.commit('develop', 'one');
    repo.merge('develop', 'staging');
    expect(release(repo, { open: { 'staging:main': open({ isCrossRepository: true }) } }).log).toEqual([
      { create: 'staging:main', draft: true, title: 'Release: staging -> main' },
      started('staging', '77'),
    ]);
  });

  it('does nothing without a commit to release, and nothing more on a push with an open pull request', () => {
    const repo = repository();
    expect(release(repo, {})).toMatchObject({ code: 0, log: [] });
    repo.commit('develop', 'one');
    expect(release(repo, { open: { 'develop:staging': open() } })).toMatchObject({ code: 0, log: [] });
  });

  it('gives a version commit its source check after publish.yaml, once', () => {
    const repo = repository();
    repo.commit('develop', 'Publish');
    const after = (runs: object[]) =>
      release(
        repo,
        { open: { 'develop:staging': open() }, get: { [SOURCE]: { workflow_runs: runs } } },
        'workflow_run',
      );
    expect(after([]).log).toEqual([started('develop', '5')]);
    // the pull_request run that GitHub holds for a head of GITHUB_TOKEN gives no result
    expect(after([{ conclusion: 'action_required' }]).log).toEqual([started('develop', '5')]);
    expect(after([{ conclusion: 'action_required' }, { conclusion: null }]).log).toEqual([]);
    expect(workflow('auto-release-pr.yaml').on.workflow_run.workflows).toEqual([workflow('publish.yaml').name]);
  });

  it('fails without opening a pull request when the ancestry is broken', () => {
    const repo = repository();
    repo.commit('develop', 'one');
    repo.release();
    repo.commit('main', 'hotfix');
    repo.commit('develop', 'two');
    repo.merge('develop', 'staging');
    const done = release(repo, {});
    expect([done.code, done.log]).toEqual([1, []]);
    expect(done.output).toContain('The release step failed for: staging->main');
  });

  it('passes after a stable release while staging has nothing to release', () => {
    const repo = repository();
    repo.commit('develop', 'one');
    repo.release();
    repo.commit('main', 'Publish stable');
    repo.merge('main', 'develop');
    const done = release(repo, { open: { 'develop:staging': open() } });
    expect(done).toMatchObject({ code: 0, log: [] });
    expect(done.output).toContain('staging -> main: nothing to release');
  });

  it('runs the source check of an open staging -> main again when a stable release moved main', () => {
    const repo = repository();
    repo.commit('develop', 'one');
    repo.release();
    repo.commit('develop', 'two');
    repo.merge('develop', 'staging');
    const state = {
      open: { 'staging:main': open(), 'develop:staging': open() },
      get: { [SOURCE]: { workflow_runs: [{ conclusion: 'success' }] } },
    };
    expect(release(repo, state, 'workflow_run')).toMatchObject({ code: 0, log: [] });
    repo.commit('main', 'Publish stable');
    // a push checks nothing again: the run of publish.yaml that moved main does
    expect(release(repo, state)).toMatchObject({ code: 1, log: [] });
    expect(release(repo, state, 'workflow_run')).toMatchObject({ code: 1, log: [started('staging', '5')] });
  });

  it('keeps the chain of a push to develop through publish.yaml under ten minutes at the job limits', () => {
    const limits = ['publish.yaml', 'auto-release-pr.yaml', 'release-source.yml'].flatMap((file) =>
      Object.values<any>(workflow(file).jobs).map((job) => job['timeout-minutes'] as number),
    );
    expect(limits).toHaveLength(4);
    // the automation's run after publish.yaml shares the group of its push run on develop, so it can wait for that run
    const automation = workflow('auto-release-pr.yaml');
    expect(automation.concurrency.group).toBe('auto-release-pr-${{ github.ref }}');
    const wait = automation.jobs['create-release-pr']['timeout-minutes'] as number;
    expect(limits.reduce((sum, minutes) => sum + minutes, wait)).toBeLessThan(10);
  });
});
