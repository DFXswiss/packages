// The default CI budget per branch (CONTRIBUTING.md, "Default CI budget"): all automatic CI that one push to a branch
// or one pull request update starts, its automatic follow-ups included, runs at most BUDGET_SECONDS of job time. Jobs
// count with their whole run time, parallel ones added, queue time not. A chain names every run one change starts; the
// workflows that start on the change are read from the YAML (./check, expectedLabels), so a new or changed trigger
// fails ./budget.test.ts until its chain and bound are reviewed here.
//
// Bounds: the longest job run time of one run attempt seen in the GitHub Actions run usage pages (Run time per job) of
// DFXswiss/packages, read on 2026-12-18 between 16:40 and 17:10 UTC:
// - pr.yaml: the newest 200 runs of every status (run ids 49662225884 to 50340927028), when the workflow had one job:
//   its longest code run was 316 s (50294697300); runs that reached the job's timeout of 5 minutes show 300 to 316 s
//   with the post steps. One run, 50319085928 (pull request 380, cancelled), shows 1382 s: a runner that ran on past
//   the job's timeout. A job that hangs on GitHub's side is not bounded by this repository; it is named here and in
//   CONTRIBUTING.md, not hidden. Since pull request 408 a run has three jobs: the parts `packages` and `wallet` at the
//   same time on two runners, then `build`, and its bound is the sum of the three, read from the run usage pages on
//   2026-12-26 at 18:05 UTC: runs 51985824503 (push of head 4a03f269: packages 99 s, wallet 106 s, build 3 s, 208 s),
//   51986151168 (ci:full added: 112 + 97 + 3 = 212 s) and 51986442526 (ci:full removed: 110 + 127 + 3 = 240 s), then
//   51987022163 (head 2d1d2e7c: 105 + 89 + 2 = 196 s) and, read at 18:25 UTC, 51989005717 (head 78443224, a slower
//   runner for packages: 160 + 96 + 3 = 259 s) and, read at 18:30 UTC, 51989655539 (head 758fd6f0, a slower runner for
//   wallet: 124 + 147 + 3 = 274 s) and, read after it ended, 51990316407 (head f33162c6: 104 + 113 + 3 = 220 s). Read
//   again on 2026-12-27 at 20:00 UTC, 26 runs of this form: the longest is 52118277965 (push of a merge to develop:
//   166 + 150 + 3 = 319 s). The job `start` came after them, one short step like the job `build`: 3 s more. A longer sum
//   replaces the bound.
// - publish.yaml: the newest 50 runs on 2026-12-27 (49756904708 to 52123989680), longest 152 s (gate and publish,
//   50261102155).
// - auto-release-pr.yaml: the 19 runs of its present job until 2026-12-27, longest 11 s (51952002181).
// - develop-head-ci.yml: until 2026-12-27 it only dispatched, longest of 19 successful runs 8 s (49528299685). Since then
//   it also checks out the version commit of a beta release and posts its status, on every trigger: the first two such
//   runs, of version commit a9fd4706, took 8 s (52178714582) and 10 s (52178806396). Two samples are few, so its bound
//   stays the longest run of release-source.yml, which does the same kind of work.
// - storybook.yml: disabled on GitHub (./check DISABLED), no run and no bound: enabling it fails the budget test until
//   it is measured.
// - release-source.yml: 18 runs here until 2026-12-27, longest 13 s (52030967808).
// - release-gate.yml: the longest runs of the workflow of DFXswiss/agent it is built from, in its larger repository: 20
//   samples, in its tests/platform/ci_workflows.py (cutoff 2026-12-17T22:14:17Z). Runs of a head pushed with
//   GITHUB_TOKEN wait for approval (action_required) and run no job.
// A workflow that follows another one (workflow_run) or runs on a comment has a bound of its own
// (`<file>#workflow_run`, `<file>#issue_comment`); a new one fails the budget test until it has.
// A bound is the longest run seen, not a proof of a maximum: runner speed varies and a run's work depends on its
// change. A workflow without a bound fails; it never counts as 0.
import { DISABLED, Files, NOT_STARTING, expectedLabels, matchesBranch } from './check';

export const BUDGET_SECONDS = 600;

export type Bound = { seconds: number; evidence: string };

// Keys: a workflow file, or `<file>#<event>` where one workflow's runs differ by event.
export const BOUNDS: Record<string, Bound> = {
  'pr.yaml': {
    seconds: 322,
    evidence: 'run 52118277965: packages 166 s + wallet 150 s + build 3 s (longest of 26 runs), and the job start 3 s',
  },
  'pr.yaml#skipped': { seconds: 0, evidence: 'a run whose jobs are all skipped runs no job' },
  'publish.yaml': { seconds: 152, evidence: 'run 50261102155 (longest of the newest 50 runs)' },
  'auto-release-pr.yaml': { seconds: 11, evidence: 'run 51952002181 (longest of the 19 runs of its present job)' },
  'auto-release-pr.yaml#workflow_run': { seconds: 11, evidence: 'the same job as on a push' },
  'release-source.yml': { seconds: 13, evidence: 'run 52030967808 (longest of 18 runs)' },
  'release-source.yml#held': { seconds: 0, evidence: 'a run of a GITHUB_TOKEN head waits for approval' },
  'release-gate.yml': { seconds: 17, evidence: 'DFXswiss/agent run 50164277637 (longest of 3 pull_request runs)' },
  'release-gate.yml#workflow_run': { seconds: 127, evidence: 'DFXswiss/agent run 50134306799 (longest of 16 runs)' },
  'release-gate.yml#issue_comment': { seconds: 127, evidence: 'the same job as after a PR CI run' },
  'develop-head-ci.yml': { seconds: 13, evidence: 'the same job as after another run' },
  'develop-head-ci.yml#workflow_run': {
    seconds: 13,
    evidence:
      'the longest run of release-source.yml, which has the same steps; its own runs 52178714582 and 52178806396: 8, 10 s',
  },
};

export type Item = { key: string; count?: number; why: string };
export type Chain = { branch: string; change: string; items: Item[] };

export function chainTotal(chain: Chain, bounds: Record<string, Bound> = BOUNDS): { total: number; errors: string[] } {
  const errors: string[] = [];
  let total = 0;
  for (const item of chain.items) {
    const bound = bounds[item.key];
    const count = item.count ?? 1;
    if (!Number.isInteger(count) || count < 1) errors.push(`${chain.change}: ${item.key} counts ${count} times`);
    if (!bound || !Number.isFinite(bound.seconds) || bound.seconds < 0) {
      errors.push(`${chain.change}: no measured bound for ${item.key}; unknown is not 0`);
      continue;
    }
    total += bound.seconds * count;
  }
  return { total, errors };
}

export function checkBudget(chains: Chain[], bounds: Record<string, Bound> = BOUNDS, limit = BUDGET_SECONDS): string[] {
  const errors: string[] = [];
  for (const chain of chains) {
    const { total, errors: e } = chainTotal(chain, bounds);
    errors.push(...e);
    if (total > limit) errors.push(`${chain.branch} / ${chain.change}: ${total} s, over the budget of ${limit} s`);
  }
  return errors;
}

// The workflow files that start on an event of a branch, by the rules of ./check (disabled ones and events that end
// at startup excluded).
export function startingOn(files: Files, branch: string, label: string): string[] {
  return Object.keys(files)
    .filter((file) => !DISABLED.has(file) && expectedLabels(file, files, branch).includes(label))
    .sort();
}

// The workflows that a completed run of `name` on `branch` (its head branch) starts through workflow_run.
export function followUpsOf(files: Files, name: string, branch: string): string[] {
  return Object.entries(files)
    .filter(([file, doc]) => {
      if (DISABLED.has(file)) return false;
      const on = doc.on && typeof doc.on === 'object' && !Array.isArray(doc.on) ? doc.on : {};
      const workflows = on.workflow_run?.workflows;
      return Array.isArray(workflows) && workflows.includes(name) && matchesBranch(on.workflow_run, branch);
    })
    .map(([file]) => file)
    .sort();
}

// The chains of one change per branch for the repository's workflows. Feature branches have no push trigger of their
// own; their pull requests into develop start the runs. A push to develop also updates the open release pull request
// into staging, and a push to staging the one into main, so the runs on those pull requests belong to the push.
export function chains(files: Files): Chain[] {
  const prCi = files['pr.yaml']?.name ?? 'pr.yaml';
  const publish = files['publish.yaml']?.name ?? 'publish.yaml';
  const followUps = (name: string, branch: string, n = 1): Item[] =>
    n === 0
      ? []
      : followUpsOf(files, name, branch).map((file) => ({
          key: `${file}#workflow_run`,
          count: n,
          why: `after each ${name} run`,
        }));
  // Events a workflow has but GitHub ends at startup (NOT_STARTING): each still counts, with its own bound.
  const notStarting = (event: string): Item[] =>
    Object.entries(NOT_STARTING)
      .filter(([file, events]) => events.includes(event) && !DISABLED.has(file))
      .map(([file]) => ({ key: `${file}#${event}`, why: 'ends at startup' }));
  const comment = startingOn(files, 'develop', 'comment').map((file) => ({
    key: `${file}#issue_comment`,
    why: 'issue_comment',
  }));
  const prIntoDevelop = startingOn(files, 'develop', 'PR');
  const pushDevelop = startingOn(files, 'develop', 'push');
  const prIntoStaging = startingOn(files, 'staging', 'PR');
  const pushStaging = startingOn(files, 'staging', 'push');
  const prIntoMain = startingOn(files, 'main', 'PR');
  const pushMain = startingOn(files, 'main', 'push');
  const prRuns = (list: string[]) => list.filter((f) => f === 'pr.yaml').length;
  const plain = (list: string[], why: string): Item[] => list.map((key) => ({ key, why }));
  const developPush: Item[] = [
    ...plain(pushDevelop, 'push to develop'),
    ...plain(prIntoStaging, 'synchronize of the release pull request into staging'),
    ...followUps(prCi, 'develop', prRuns(pushDevelop) + prRuns(prIntoStaging)),
    { key: 'release-source.yml#held', why: 'release commit of publish.yaml (GITHUB_TOKEN): held' },
    ...followUps(publish, 'develop', pushDevelop.filter((f) => f === 'publish.yaml').length),
    { key: 'release-source.yml', why: 'dispatched by auto-release-pr.yaml for the release commit' },
    // It dispatches pr.yaml only when the push itself got no run, so a push never has two whole runs (./budget.test.ts).
    { key: 'develop-head-ci.yml', why: 'next schedule: a status, no dispatch, for the beta release commit' },
  ];
  return [
    {
      branch: 'feature',
      change: 'push to a pull request into develop (opened, synchronize, reopened, base change, ci:full label)',
      items: [
        ...plain(prIntoDevelop, 'pull_request into develop'),
        ...notStarting('pull_request_target'),
        ...followUps(prCi, 'feature', prRuns(prIntoDevelop)),
      ],
    },
    {
      branch: 'feature',
      change: 'other pull request event (edit of title or text, another label, ready for review)',
      items: [
        { key: 'pr.yaml#skipped', why: 'the job is skipped (no code change)' },
        ...notStarting('pull_request_target'),
        ...followUps(prCi, 'feature'),
      ],
    },
    {
      branch: 'feature',
      change: 'comment on a pull request',
      items: comment,
    },
    {
      branch: 'develop',
      change: 'push (merge of a pull request), with the open release pull request and the beta release commit',
      items: developPush,
    },
    {
      branch: 'develop',
      change: 'push while the ancestry of the open release pull request into main is broken (stable release under it)',
      items: [
        ...developPush,
        { key: 'release-source.yml', why: 'dispatched again for the release pull request into main' },
      ],
    },
    {
      branch: 'staging',
      change: 'push (merge of the release pull request), with the open release pull request into main',
      items: [
        ...plain(pushStaging, 'push to staging'),
        ...plain(prIntoMain, 'synchronize of the release pull request into main'),
        ...followUps(prCi, 'staging', prRuns(pushStaging) + prRuns(prIntoMain)),
      ],
    },
    {
      branch: 'staging',
      change: 'pull request event of the release pull request (edit, reopen)',
      items: plain(prIntoStaging, 'pull_request into staging'),
    },
    {
      branch: 'main',
      change: 'push (merge of the release pull request)',
      items: plain(pushMain, 'push to main'),
    },
    {
      branch: 'main',
      change: 'pull request event of the release pull request (edit, reopen)',
      items: [...plain(prIntoMain, 'pull_request into main'), ...followUps(prCi, 'staging', prRuns(prIntoMain))],
    },
  ];
}
