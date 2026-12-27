// The default CI budget per branch (./budget.ts) and the event rules of .github/workflows/pr.yaml (./expression.ts).
// The first tests check the real repository; the others prove the rules at the limit and over it.
import { readdirSync, readFileSync } from 'fs';
import { load } from 'js-yaml';
import { join } from 'path';
import { BOUNDS, BUDGET_SECONDS, Chain, chainTotal, chains, checkBudget, followUpsOf, startingOn } from './budget';
import { Doc, Files } from './check';
import { Context, conditionValue, evaluate, looseEqual, render, truthy } from './expression';

const ROOT = join(__dirname, '..', '..', '..', '..', '..');
const DIR = join(ROOT, '.github', 'workflows');

function repoFiles(): Files {
  const files: Files = {};
  for (const name of readdirSync(DIR).sort()) {
    if (/\.ya?ml$/.test(name)) files[name] = load(readFileSync(join(DIR, name), 'utf8')) as Doc;
  }
  return files;
}

const totals = (files: Files) => chains(files).map((c) => [c.branch, c.change.split(' (')[0], chainTotal(c).total]);

// The bound of a PR CI run, its jobs summed (./budget.ts).
const PR_CI = 322;
// What a push to develop runs besides PR CI: publish.yaml, auto-release-pr.yaml and the source check on the push, the
// same two again and develop-head-ci.yml after publish.yaml, develop-head-ci.yml after PR CI and on its next schedule.
const REST = 152 + 11 + 13 + 11 + 13 + 13 + 13 + 13;

describe('the default CI budget of the real repository', () => {
  it('keeps every chain of every branch within 600 seconds', () => {
    expect(BUDGET_SECONDS).toBe(600);
    expect(checkBudget(chains(repoFiles()))).toEqual([]);
  });

  it('totals per branch and change', () => {
    expect(BOUNDS['pr.yaml'].seconds).toBe(PR_CI);
    expect(totals(repoFiles())).toEqual([
      ['feature', 'push to a pull request into develop', PR_CI],
      ['feature', 'other pull request event', 0],
      ['feature', 'comment on a pull request', 127],
      ['develop', 'push', PR_CI + REST],
      ['develop', 'push while the ancestry of the open release pull request into main is broken', PR_CI + REST + 13],
      ['staging', 'push', PR_CI + 11 + 17 + 13 + 127],
      ['staging', 'pull request event of the release pull request', 13],
      ['main', 'push', 0],
      ['main', 'pull request event of the release pull request', 17 + 13],
    ]);
  });

  it('reads the starting workflows from the YAML', () => {
    const files = repoFiles();
    expect(startingOn(files, 'develop', 'PR')).toEqual(['pr.yaml']);
    expect(startingOn(files, 'develop', 'push')).toEqual(['auto-release-pr.yaml', 'pr.yaml', 'publish.yaml']);
    expect(startingOn(files, 'staging', 'push')).toEqual(['auto-release-pr.yaml', 'pr.yaml']);
    expect(startingOn(files, 'staging', 'PR')).toEqual(['release-source.yml']);
    expect(startingOn(files, 'main', 'PR')).toEqual(['release-gate.yml', 'release-source.yml']);
    expect(startingOn(files, 'main', 'push')).toEqual([]);
    expect(followUpsOf(files, 'PR CI', 'feature')).toEqual([]);
    expect(followUpsOf(files, 'PR CI', 'develop')).toEqual(['develop-head-ci.yml']);
    expect(followUpsOf(files, 'PR CI', 'staging')).toEqual(['release-gate.yml']);
    expect(followUpsOf(files, 'Publish packages', 'develop')).toEqual(['auto-release-pr.yaml', 'develop-head-ci.yml']);
    expect(startingOn(files, 'develop', 'comment')).toEqual(['release-gate.yml']);
  });
});

describe('the default CI budget at the limit and over it', () => {
  const bounds = { a: { seconds: 300, evidence: 'x' }, b: { seconds: 1, evidence: 'y' } };
  const chain = (items: Chain['items']): Chain => ({ branch: 'b', change: 'c', items });

  it('passes a total of exactly 600 seconds and fails 601', () => {
    expect(checkBudget([chain([{ key: 'a', count: 2, why: '' }])], bounds)).toEqual([]);
    expect(
      checkBudget(
        [
          chain([
            { key: 'a', count: 2, why: '' },
            { key: 'b', why: '' },
          ]),
        ],
        bounds,
      ),
    ).toEqual(['b / c: 601 s, over the budget of 600 s']);
  });

  it('fails on a run without a measured bound instead of counting it as 0', () => {
    expect(checkBudget([chain([{ key: 'gone.yml', why: '' }])], bounds)).toEqual([
      'c: no measured bound for gone.yml; unknown is not 0',
    ]);
    expect(chainTotal(chain([{ key: 'a', count: 0, why: '' }]), bounds).errors).toEqual(['c: a counts 0 times']);
  });

  it('fails the push to develop when the release pull request repeats the full PR CI run', () => {
    const files = repoFiles();
    const pr = files['pr.yaml'];
    const before: Files = {
      ...files,
      'pr.yaml': { ...pr, on: { ...pr.on, pull_request: { ...pr.on.pull_request, branches: ['staging', 'develop'] } } },
    };
    const develop = chains(before).find((c) => c.branch === 'develop') as Chain;
    // the second run also starts develop-head-ci.yml once more
    const total = 2 * PR_CI + REST + 13;
    expect(chainTotal(develop).total).toBe(total);
    expect(checkBudget([develop])).toEqual([
      expect.stringMatching(new RegExp(`^develop / push .*: ${total} s, over the budget of 600 s$`)),
    ]);
  });

  it('has no room for a whole run of the beta release commit, so develop-head-ci.yml starts none beside the push run', () => {
    // ./release-path.test.ts checks the script: a commit whose proof fails gets a red status and no dispatch
    const develop = chains(repoFiles()).find((c) => c.branch === 'develop') as Chain;
    const second = { key: 'pr.yaml', why: 'dispatched for a commit whose proof failed' };
    expect(checkBudget([develop])).toEqual([]);
    expect(checkBudget([{ ...develop, items: [...develop.items, second] }])).toEqual([
      expect.stringContaining(`${2 * PR_CI + REST} s, over the budget of 600 s`),
    ]);
  });

  it('fails the push under a broken ancestry alone when a publish takes one second more than that chain leaves', () => {
    const publish = BOUNDS['publish.yaml'];
    const withPublish = (seconds: number) => ({ ...BOUNDS, 'publish.yaml': { ...publish, seconds } });
    const left = BUDGET_SECONDS - (PR_CI + REST + 13);
    expect(left).toBeGreaterThanOrEqual(0);
    expect(checkBudget(chains(repoFiles()), withPublish(publish.seconds + left))).toEqual([]);
    expect(checkBudget(chains(repoFiles()), withPublish(publish.seconds + left + 1))).toEqual([
      expect.stringMatching(/^develop \/ push while the ancestry .*: 601 s, over the budget of 600 s$/),
    ]);
  });

  it('fails a new workflow on a comment until it has a bound', () => {
    const files = { ...repoFiles(), 'talk.yml': { on: { issue_comment: { types: ['created'] } }, jobs: { a: {} } } };
    has(checkBudget(chains(files)), 'no measured bound for talk.yml#issue_comment');
  });

  it('fails a new workflow on a push to develop until it has a bound', () => {
    const files = { ...repoFiles(), 'deploy.yml': { on: { push: { branches: ['develop'] } }, jobs: { d: {} } } };
    has(checkBudget(chains(files)), 'no measured bound for deploy.yml');
  });

  it('fails a second follow-up of PR CI until it has a bound', () => {
    const files = { ...repoFiles(), 'after.yml': { on: { workflow_run: { workflows: ['PR CI'] } }, jobs: { a: {} } } };
    has(checkBudget(chains(files)), 'no measured bound for after.yml#workflow_run');
  });

  it('has a bound with evidence for every key', () => {
    for (const [key, bound] of Object.entries(BOUNDS)) {
      expect([key, Number.isInteger(bound.seconds) && bound.seconds >= 0, bound.evidence.length > 0]).toEqual([
        key,
        true,
        true,
      ]);
    }
  });
});

const has = (errors: string[], part: string) =>
  expect(errors.some((e) => e.includes(part)) ? part : JSON.stringify(errors)).toBe(part);

// The context of one event of pr.yaml.
const ctx = (event_name: string, event: Record<string, unknown> = {}): Context => ({
  github: { event_name, event, sha: 'abc123', run_id: 777 },
});
const pull = (action: string, extra: Record<string, unknown> = {}) =>
  ctx('pull_request', { action, pull_request: { number: 42 }, ...extra });

describe('the event rules of pr.yaml', () => {
  const doc = load(readFileSync(join(DIR, 'pr.yaml'), 'utf8')) as any;
  const job = doc.jobs.build;
  const parts = Object.keys(doc.jobs).filter((id) => id !== 'build' && id !== 'start');
  const outcome = (c: Context) => ({
    runs: conditionValue(job.if, c),
    name: render(job.name, c),
    group: render(doc.concurrency.group, c),
    cancel: render(doc.concurrency['cancel-in-progress'], c),
  });
  const code = (group: string, cancel: boolean) => ({ runs: true, name: 'Lint, build and test', group, cancel });
  const meta = { runs: false, name: 'Not repeated (no code change)', group: 'pr-ci-meta-777', cancel: true };

  it('runs pull requests into develop only, with the event types the guard follows', () => {
    expect(doc.on.pull_request.branches).toEqual(['develop']);
    expect(doc.on.pull_request.types).toEqual([
      'opened',
      'synchronize',
      'reopened',
      'ready_for_review',
      'edited',
      'labeled',
      'unlabeled',
    ]);
    expect(doc.on.push.branches).toEqual(['develop', 'staging']);
    expect('workflow_dispatch' in doc.on).toBe(true);
  });

  // The name each job has on a code event.
  const NAMES: Record<string, string> = {
    start: 'Start',
    packages: 'Packages (lint, build, tests without wallet)',
    wallet: 'Wallet tests',
    build: 'Lint, build and test',
  };
  const named = (cond: string, name: string) =>
    `\${{ (${cond}) && '${name}' || 'Not repeated (no code change)' }}\${{ '' }}`;

  it('uses one and the same code condition in the concurrency group, the name and the if of every job', () => {
    const cond = /^\$\{\{ always\(\) && \((.*)\) \}\}$/.exec(job.if)?.[1] as string;
    expect(cond).toBeTruthy();
    expect(Object.keys(doc.jobs)).toEqual(Object.keys(NAMES));
    for (const id of Object.keys(NAMES)) expect([id, doc.jobs[id].name]).toEqual([id, named(cond, NAMES[id])]);
    expect(doc.concurrency.group).toBe(
      `pr-ci-\${{ (${cond}) && format('{0}-{1}', github.event_name, github.event.pull_request.number || github.sha) || format('meta-{0}', github.run_id) }}`,
    );
    for (const id of ['start', ...parts]) expect([id, doc.jobs[id].if]).toEqual([id, `\${{ ${cond} }}`]);
  });

  it('gives every job its exact name on a code event', () => {
    const base = { changes: { base: { ref: { from: 'main' } } } };
    const events = [ctx('push'), ctx('workflow_dispatch'), pull('opened'), pull('synchronize'), pull('edited', base)];
    for (const c of [...events, pull('labeled', { label: { name: 'ci:full' } })])
      for (const id of Object.keys(NAMES)) expect([id, render(doc.jobs[id].name, c)]).toEqual([id, NAMES[id]]);
  });

  it('gives the required check to the job build alone, which needs every part to succeed', () => {
    expect(parts).toEqual(['packages', 'wallet']);
    expect(job.needs).toEqual(['start', ...parts]);
    for (const part of parts) {
      expect(String(doc.jobs[part].name)).not.toContain('Lint, build and test');
      expect(NAMES[part]).not.toBe(NAMES.build);
      expect(doc.jobs[part]['timeout-minutes']).toBeLessThanOrEqual(5);
    }
    expect(job['timeout-minutes']).toBeLessThanOrEqual(5);
    const [step] = job.steps;
    expect(step.env).toEqual({
      PACKAGES: '${{ needs.packages.result }}',
      WALLET: '${{ needs.wallet.result }}',
      START: '${{ needs.start.result }}',
    });
    expect(step.run).toContain('set -euo pipefail');
    expect(step.run).toContain(`if [[ "$PACKAGES" != 'success' || "$WALLET" != 'success' ]]; then`);
    expect(step.run).toContain('exit 1');
  });

  it('reports a dispatched run alone as a commit status, from jobs that run no code of the commit', () => {
    const posts = (id: string) =>
      doc.jobs[id].steps.filter((s: { run?: string }) => /repos\/\$GITHUB_REPOSITORY\/statuses/.test(s.run ?? ''));
    expect(Object.keys(doc.jobs).filter((id) => posts(id).length > 0)).toEqual(['start', 'build']);
    for (const id of ['start', 'build']) {
      expect([id, doc.jobs[id].permissions]).toEqual([id, { statuses: 'write' }]);
      expect(doc.jobs[id].steps.some((s: { uses?: string }) => s.uses)).toBe(false);
      const [post] = posts(id);
      expect(doc.jobs[id].steps.indexOf(post)).toBe(doc.jobs[id].steps.length - 1);
      expect(post.env.CONTEXT).toBe(NAMES.build);
    }
    expect(doc.permissions).toEqual({ contents: 'read' });
    for (const part of parts) expect([part, doc.jobs[part].permissions]).toEqual([part, undefined]);
    expect(posts('start')[0].if).toBe("github.event_name == 'workflow_dispatch'");
    expect(posts('build')[0].if).toBe("always() && github.event_name == 'workflow_dispatch'");
  });

  it('tests every package once: the wallet in its own part, every other package in the part packages', () => {
    const run = (part: string) =>
      doc.jobs[part].steps.find((s: { name?: string }) => s.name === 'Run tests')?.run as string;
    for (const mode of ['full', 'changed']) {
      const line = (part: string) =>
        run(part)
          .split('\n')
          .find((l) => l.trim().startsWith(`${mode})`)) as string;
      expect(line('packages')).toContain('npx lerna run test --no-sort --concurrency 5 --ignore @dfx.swiss/wallet');
      expect(line('packages').includes('--since "origin/$BASE"')).toBe(mode === 'changed');
    }
    // The wallet: in full mode always; in changed mode when pr-ci-selected.sh selects it (./pr-ci-selected.test.ts).
    const wallet = run('wallet');
    expect(wallet).toMatch(/^ *full\) npx lerna run test --scope @dfx\.swiss\/wallet ;;$/m);
    expect(wallet.match(/npx lerna run test --scope @dfx\.swiss\/wallet ;;/g)).toHaveLength(2);
    expect(wallet).toContain('bash scripts/pr-ci-selected.sh @dfx.swiss/wallet "origin/$BASE"');
    // Lint, the format check and the build cover every package, the wallet included; the build runs alone, sorted.
    const build = doc.jobs.packages.steps.find((s: { name?: string }) => s.name === 'Lint, check formatting and build');
    expect(build.run).toContain('npx lerna run lint,format:check --no-sort "${since[@]}"');
    expect(build.run).toContain('npx lerna run build "${since[@]}"');
    expect(build.run).not.toContain('--ignore');
  });

  it('runs the required check on every push, dispatch and code event of a pull request', () => {
    expect(outcome(ctx('push'))).toEqual(code('pr-ci-push-abc123', false));
    expect(outcome(ctx('workflow_dispatch'))).toEqual(code('pr-ci-workflow_dispatch-abc123', false));
    for (const action of ['opened', 'synchronize', 'reopened']) {
      expect([action, outcome(pull(action))]).toEqual([action, code('pr-ci-pull_request-42', true)]);
    }
    const base = { changes: { base: { ref: { from: 'main' }, sha: { from: 'f00' } } } };
    expect(outcome(pull('edited', base))).toEqual(code('pr-ci-pull_request-42', true));
    for (const action of ['labeled', 'unlabeled']) {
      expect([action, outcome(pull(action, { label: { name: 'ci:full' } }))]).toEqual([
        action,
        code('pr-ci-pull_request-42', true),
      ]);
    }
    // GitHub compares texts ignoring case; the scope step then reads the exact label, so the run is reduced, not
    // skipped.
    expect(outcome(pull('labeled', { label: { name: 'CI:FULL' } }))).toEqual(code('pr-ci-pull_request-42', true));
  });

  it('skips the job under another name, in a group of its own, on every other pull request event', () => {
    expect(outcome(pull('edited', { changes: { title: { from: 'old' } } }))).toEqual(meta);
    expect(outcome(pull('edited', { changes: { body: { from: 'old' } } }))).toEqual(meta);
    expect(outcome(pull('edited', { changes: {} }))).toEqual(meta);
    expect(outcome(pull('edited'))).toEqual(meta);
    expect(outcome(pull('labeled', { label: { name: 'ci' } }))).toEqual(meta);
    expect(outcome(pull('unlabeled', { label: { name: 'ci' } }))).toEqual(meta);
    expect(outcome(pull('labeled', { label: { name: 'ci:fullx' } }))).toEqual(meta);
    expect(outcome(pull('labeled'))).toEqual(meta);
    expect(outcome(pull('ready_for_review'))).toEqual(meta);
  });

  it('never gives the skipped job the name of the required check', () => {
    for (const c of [pull('edited'), pull('labeled', { label: { name: 'ci' } }), pull('ready_for_review')]) {
      expect(conditionValue(job.if, c)).toBe(false);
      expect(render(job.name, c)).not.toBe('Lint, build and test');
    }
    // GitHub does not evaluate the name of a skipped job and shows its expression: that text is not the required name
    // either. A name of one expression is shown without its marks (run 50345102459), and the Hub, which knows a run
    // without a result by them, counts it as red. So the name has two expressions, which GitHub shows with their marks.
    expect(job.name).not.toBe('Lint, build and test');
    expect(String(job.name).match(/\$\{\{/g)).toHaveLength(2);
  });

  it('skips every job of a run without a code change under its expression, never under a plain name', () => {
    // A skipped part under its plain name stands beside the success of the head's code run under the same name, and
    // the Hub, which reads the newest check run of a name, counts it as not passed. So every job carries the marks.
    for (const c of [pull('edited'), pull('labeled', { label: { name: 'ci' } }), pull('ready_for_review')]) {
      for (const id of Object.keys(doc.jobs)) {
        expect([id, conditionValue(doc.jobs[id].if, c)]).toEqual([id, false]);
        expect([id, render(doc.jobs[id].name, c)]).toEqual([id, 'Not repeated (no code change)']);
      }
    }
    const plain = Object.values(NAMES);
    for (const id of Object.keys(doc.jobs)) {
      const name = String(doc.jobs[id].name);
      expect([id, name.match(/\$\{\{/g)?.length]).toEqual([id, 2]);
      expect([id, name.endsWith("}}${{ '' }}")]).toEqual([id, true]);
      expect([id, plain.includes(name)]).toEqual([id, false]);
    }
  });
});

describe('expression', () => {
  it('follows the comparison and truth rules of GitHub', () => {
    expect(evaluate("'Push' == 'push'", {})).toBe(true);
    expect(evaluate("'a' != 'b'", {})).toBe(true);
    expect(evaluate('a.b != null', { a: { b: { c: 1 } } })).toBe(true);
    expect(evaluate('a.b != null', { a: {} })).toBe(false);
    expect(evaluate('a.b.c.d == null', {})).toBe(true);
    expect(evaluate('null == 0', {})).toBe(true);
    expect(evaluate("'1' == 1", {})).toBe(true);
    expect(evaluate("'x' && 'y'", {})).toBe('y');
    expect(evaluate("'' || 'y'", {})).toBe('y');
    expect(evaluate("!''", {})).toBe(true);
    expect(evaluate("(false || 'a') && 'b'", {})).toBe('b');
    expect(evaluate("'it''s'", {})).toBe("it's");
    expect(truthy(NaN)).toBe(false);
    expect(truthy({})).toBe(true);
    expect(looseEqual({}, {})).toBe(false);
  });

  it('formats, finds and renders', () => {
    expect(evaluate("format('{0}-{1}', 'a', 42)", {})).toBe('a-42');
    expect(evaluate("contains('Hello', 'ELL')", {})).toBe(true);
    expect(evaluate("always() && 'a' == 'b'", {})).toBe(false);
    expect(evaluate('always()', {})).toBe(true);
    expect(() => evaluate("always('x')", {})).toThrow('always() takes no argument');
    expect(render("x-${{ 'a' }}-${{ 1 }}", {})).toBe('x-a-1');
    expect(render("${{ 'a' == 'a' }}", {})).toBe(true);
    expect(conditionValue("'a' == 'b'", {})).toBe(false);
    expect(conditionValue(undefined, {})).toBe(true);
  });

  it('throws on what it cannot read', () => {
    expect(() => evaluate('fromJSON(x)', {})).toThrow('unknown function');
    expect(() => evaluate("'a' <= 'b'", {})).toThrow();
    expect(() => evaluate("('a'", {})).toThrow('expected )');
    expect(() => evaluate("format('{1}', 'a')", {})).toThrow('no argument 1');
    expect(() => evaluate("'a' 'b'", {})).toThrow('unread rest');
  });
});
