// The default CI budget per branch (CONTRIBUTING.md, "Default CI budget"): all automatic CI that one push to a branch
// or one pull request update starts, its automatic follow-ups included, runs at most BUDGET_SECONDS of job time. Jobs
// count with their whole run time, parallel ones added, queue time not. A chain names every run one change starts; the
// workflows that start on the change are read from the YAML (./check, expectedLabels), so a new or changed trigger
// fails ./budget.test.ts until its chain and bound are reviewed here.
//
// Bounds: the longest job run time of one run attempt seen in the GitHub Actions run usage pages (Run time per job) of
// DFXswiss/packages, read on 2026-12-18 between 16:40 and 17:10 UTC:
// - pr.yaml: the newest 200 runs of every status (run ids 49662225884 to 50340927028). The bound is the longest code
//   run, 316 s (50294697300); runs that reached the job's timeout of 5 minutes show 300 to 316 s with the post steps.
//   One run, 50319085928 (pull request 380, cancelled), shows 1382 s: a runner that ran on past the job's timeout. A job
//   that hangs on GitHub's side is not bounded by this repository; it is named here and in CONTRIBUTING.md, not hidden.
// - a38-guard.yml: the newest 150 successful runs (50142198576 to 50334796462): workflow_run 118 runs, longest 60 s
//   (50177799550); issue_comment 27 runs, longest 69 s (50300832820), and 117 s is the longest comment run
//   CONTRIBUTING.md records, so 117 s is the bound. pull_request_target ends at startup (./check NOT_STARTING): 0 s.
// - publish.yaml: the newest 50 successful runs (48532359765 to 50292121705), push 48, longest 146 s (gate and publish,
//   49797808673).
// - auto-release-pr.yaml: 50 successful runs, longest 21 s (49511094441).
// - main-from-develop.yml: 41 successful runs of the newest 50, longest 5 s (50285604471). Runs of a head pushed with
//   GITHUB_TOKEN wait for approval (action_required) and run no job.
// - develop-head-ci.yml: 19 successful runs, longest 8 s (49528299685).
// - storybook.yml: disabled on GitHub (./check DISABLED), no run and no bound: enabling it fails the budget test until
//   it is measured.
// A bound is the longest run seen, not a proof of a maximum: runner speed varies and a run's work depends on its
// change. A workflow without a bound fails; it never counts as 0.
import { DISABLED, Files, NOT_STARTING, expectedLabels } from './check';

export const BUDGET_SECONDS = 600;

export type Bound = { seconds: number; evidence: string };

// Keys: a workflow file, or `<file>#<event>` where one workflow's runs differ by event.
export const BOUNDS: Record<string, Bound> = {
  'pr.yaml': { seconds: 316, evidence: 'run 50294697300 (longest of 200 runs)' },
  'pr.yaml#skipped': { seconds: 0, evidence: 'a run whose only job is skipped runs no job' },
  'a38-guard.yml#workflow_run': { seconds: 60, evidence: 'run 50177799550 (longest of 118 runs)' },
  'a38-guard.yml#issue_comment': { seconds: 117, evidence: 'CONTRIBUTING.md, longest comment run so far' },
  'a38-guard.yml#pull_request_target': { seconds: 0, evidence: 'ends at startup (NOT_STARTING)' },
  'publish.yaml': { seconds: 146, evidence: 'run 49797808673 (longest of 48 push runs)' },
  'auto-release-pr.yaml': { seconds: 21, evidence: 'run 49511094441 (longest of 50 runs)' },
  'main-from-develop.yml': { seconds: 5, evidence: 'run 50285604471 (longest of 41 runs)' },
  'main-from-develop.yml#held': { seconds: 0, evidence: 'a run of a GITHUB_TOKEN head waits for approval' },
  'develop-head-ci.yml': { seconds: 8, evidence: 'run 49528299685 (longest of 19 runs)' },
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

// The workflows that a completed run of `name` starts through workflow_run.
export function followUpsOf(files: Files, name: string): string[] {
  return Object.entries(files)
    .filter(([file, doc]) => {
      if (DISABLED.has(file)) return false;
      const on = doc.on && typeof doc.on === 'object' && !Array.isArray(doc.on) ? doc.on : {};
      const workflows = on.workflow_run?.workflows;
      return Array.isArray(workflows) && workflows.includes(name);
    })
    .map(([file]) => file)
    .sort();
}

// The chains of one change per branch for the repository's workflows. Feature branches have no push trigger of their
// own; their pull requests into develop start the runs. A push to develop also updates the open release pull request
// into main, so the runs on a pull request into main belong to that push.
export function chains(files: Files): Chain[] {
  const prCi = files['pr.yaml']?.name ?? 'pr.yaml';
  const guardRun = (n: number): Item[] =>
    n === 0
      ? []
      : followUpsOf(files, prCi).map((file) => ({
          key: `${file}#workflow_run`,
          count: n,
          why: `after each ${prCi} run`,
        }));
  const notStarting = (file: string, event: string): Item[] =>
    (NOT_STARTING[file] ?? []).includes(event) ? [{ key: `${file}#${event}`, why: 'ends at startup' }] : [];
  const prIntoDevelop = startingOn(files, 'develop', 'PR');
  const pushDevelop = startingOn(files, 'develop', 'push');
  const prIntoMain = startingOn(files, 'main', 'PR');
  const pushMain = startingOn(files, 'main', 'push');
  const prRuns = (list: string[]) => list.filter((f) => f === 'pr.yaml').length;
  const plain = (list: string[], why: string): Item[] => list.map((key) => ({ key, why }));
  return [
    {
      branch: 'feature',
      change: 'push to a pull request into develop (opened, synchronize, reopened, base change, ci:full label)',
      items: [
        ...plain(prIntoDevelop, 'pull_request into develop'),
        ...notStarting('a38-guard.yml', 'pull_request_target'),
        ...guardRun(prRuns(prIntoDevelop)),
      ],
    },
    {
      branch: 'feature',
      change: 'other pull request event (edit of title or text, another label, ready for review)',
      items: [
        { key: 'pr.yaml#skipped', why: 'the job is skipped (no code change)' },
        ...notStarting('a38-guard.yml', 'pull_request_target'),
        ...guardRun(1),
      ],
    },
    {
      branch: 'feature',
      change: 'comment on a pull request',
      items: [{ key: 'a38-guard.yml#issue_comment', why: 'issue_comment' }],
    },
    {
      branch: 'develop',
      change: 'push (merge of a pull request), with the open release pull request and the beta release commit',
      items: [
        ...plain(pushDevelop, 'push to develop'),
        ...plain(prIntoMain, 'synchronize of the release pull request into main'),
        ...guardRun(prRuns(pushDevelop) + prRuns(prIntoMain)),
        { key: 'main-from-develop.yml#held', why: 'release commit of publish.yaml (GITHUB_TOKEN): held' },
        { key: 'develop-head-ci.yml', why: 'next schedule: no dispatch for the beta release commit' },
      ],
    },
    {
      branch: 'main',
      change: 'push (merge of the release pull request)',
      items: plain(pushMain, 'push to main'),
    },
    {
      branch: 'main',
      change: 'pull request event of the release pull request (edit, label, reopen)',
      items: [...plain(prIntoMain, 'pull_request into main'), ...guardRun(prRuns(prIntoMain))],
    },
  ];
}
