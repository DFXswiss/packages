// The measured CI event of develop that the job-level count (./runner-seconds.js) is checked against: the
// push of 8e186c5 (merge of #381) with every automatic run it started and the synchronize of the open release pull
// request #371 into main, traced by event, branch, pull request, head and time. publish.yaml pushed no beta release
// commit for it, so there is no follow-up. Jobs: the first attempt of each run, verified on GitHub on 2026-12-19
// (job ID, name, assigned to a runner, start, end, conclusion); `runner_id` is 1 for an assigned job, as the runner
// ID itself was not recorded.

export type MeasuredJob = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  runner_id: number | null;
};

export type MeasuredRun = {
  id: number;
  workflow: string;
  file: string;
  event: string;
  attempt: number;
  status: string;
  conclusion: string;
  required?: boolean;
  manual?: boolean;
  jobs: MeasuredJob[] | null;
};

export type MeasuredEvent = { branch: string; change: string; sha: string; runs: MeasuredRun[] };

const job = (id: number, name: string, started_at: string, completed_at: string): MeasuredJob => ({
  id,
  name,
  status: 'completed',
  conclusion: 'success',
  started_at,
  completed_at,
  runner_id: 1,
});

const run = (id: number, workflow: string, file: string, event: string, jobs: MeasuredJob[]): MeasuredRun => ({
  id,
  workflow,
  file,
  event,
  attempt: 1,
  status: 'completed',
  conclusion: 'success',
  jobs,
});

export const MEASURED_EVENT: MeasuredEvent = {
  branch: 'develop',
  change: 'push 8e186c5 (merge of #381) with the synchronize of release pull request #371',
  sha: '8e186c5f1a50f5decea801cd707b680b3595d2e4',
  runs: [
    run(50488018916, 'PR CI', 'pr.yaml', 'push', [
      job(155784271572, 'Lint, build and test', '2026-12-19T12:38:55Z', '2026-12-19T12:43:46Z'),
    ]),
    run(50488018853, 'Publish packages', 'publish.yaml', 'push', [
      job(155784271229, 'Skip the release sync commit', '2026-12-19T12:38:25Z', '2026-12-19T12:38:28Z'),
      job(155785314472, 'publish', '2026-12-19T12:42:18Z', '2026-12-19T12:43:09Z'),
    ]),
    run(50488018892, 'Auto Release PR', 'auto-release-pr.yaml', 'push', [
      job(155784271407, 'Skip the release sync commit', '2026-12-19T12:37:09Z', '2026-12-19T12:37:14Z'),
      job(155784958276, 'Create Release PR', '2026-12-19T12:38:43Z', '2026-12-19T12:38:52Z'),
    ]),
    run(50488023222, 'Main source branch', 'main-from-develop.yml', 'pull_request', [
      job(155784284984, 'Main only from develop', '2026-12-19T12:38:35Z', '2026-12-19T12:38:38Z'),
    ]),
  ],
};
