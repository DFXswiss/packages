// Measured CI events of develop, counted by scripts/ci-runner-seconds.js. Each event is one push with every automatic
// run it started, the synchronize of the open release pull request #371 into main and the follow-ups of the beta
// release commit that publish.yaml pushes (GITHUB_TOKEN), traced by event, branch, pull request, head and time.
// Jobs: the first attempt of each run, GET /repos/DFXswiss/packages/actions/runs/<run>/attempts/1/jobs?per_page=100
// (one page each), trimmed to the fields the count reads; runs and their conclusions from the Actions run list.
// `yaml` names the workflow files the event ran under.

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
  conclusion: string;
  required?: boolean;
  manual?: boolean;
  jobs: MeasuredJob[] | null;
};

export type MeasuredEvent = {
  branch: string;
  change: string;
  sha: string;
  yaml: 'before #381' | 'current';
  read: string;
  runs: MeasuredRun[];
};

const job = (
  id: number,
  name: string,
  started_at: string,
  completed_at: string,
  runner_id: number,
  conclusion = 'success',
): MeasuredJob => ({ id, name, status: 'completed', conclusion, started_at, completed_at, runner_id });

export const MEASURED_EVENTS: MeasuredEvent[] = [
  {
    branch: 'develop',
    change: 'push d5cf258 (merge of #387), release pull request #371 and the beta release commit e9369ea',
    sha: 'd5cf258210a77566d20fe22f503d822837f44161',
    yaml: 'before #381',
    read: '2026-12-19 12:30 UTC',
    runs: [
      {
        id: 50459520185,
        workflow: 'PR CI',
        file: 'pr.yaml',
        event: 'push',
        attempt: 1,
        conclusion: 'success',
        jobs: [job(155695619972, 'Lint, build and test', '2026-12-19T07:24:02Z', '2026-12-19T07:27:20Z', 1000201086)],
      },
      {
        id: 50459520216,
        workflow: 'Publish packages',
        file: 'publish.yaml',
        event: 'push',
        attempt: 1,
        conclusion: 'success',
        jobs: [
          job(155695619997, 'Skip the release sync commit', '2026-12-19T07:23:50Z', '2026-12-19T07:23:52Z', 1000201088),
          job(155695658938, 'publish', '2026-12-19T07:23:57Z', '2026-12-19T07:25:32Z', 1000201091),
        ],
      },
      {
        id: 50459520153,
        workflow: 'Auto Release PR',
        file: 'auto-release-pr.yaml',
        event: 'push',
        attempt: 1,
        conclusion: 'success',
        jobs: [
          job(155695619988, 'Skip the release sync commit', '2026-12-19T07:23:50Z', '2026-12-19T07:23:53Z', 1000201087),
          job(155695663205, 'Create Release PR', '2026-12-19T07:23:59Z', '2026-12-19T07:24:09Z', 1000201092),
        ],
      },
      {
        id: 50459525284,
        workflow: 'PR CI',
        file: 'pr.yaml',
        event: 'pull_request',
        attempt: 1,
        conclusion: 'success',
        jobs: [job(155695634985, 'Lint, build and test', '2026-12-19T07:23:53Z', '2026-12-19T07:28:02Z', 1000201090)],
      },
      {
        id: 50459525281,
        workflow: 'Main source branch',
        file: 'main-from-develop.yml',
        event: 'pull_request',
        attempt: 1,
        conclusion: 'success',
        jobs: [job(155695634584, 'Main only from develop', '2026-12-19T07:23:53Z', '2026-12-19T07:23:56Z', 1000201089)],
      },
      // The beta release commit e9369ea, pushed with GITHUB_TOKEN, moved the head of #371: both required checks of
      // that head wait for approval and ran no job, so the release head has no result.
      {
        id: 50459670303,
        workflow: 'PR CI',
        file: 'pr.yaml',
        event: 'pull_request',
        attempt: 1,
        conclusion: 'action_required',
        required: true,
        jobs: [],
      },
      {
        id: 50459670335,
        workflow: 'Main source branch',
        file: 'main-from-develop.yml',
        event: 'pull_request',
        attempt: 1,
        conclusion: 'action_required',
        required: true,
        jobs: [],
      },
    ],
  },
];
