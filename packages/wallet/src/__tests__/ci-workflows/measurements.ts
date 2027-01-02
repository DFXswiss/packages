// The run times of docs/ci-workflows.md: per workflow file and column, the mean time of a run there from its start to
// its end in minutes, as a person waits for it. The wait for a runner counts, and jobs that run at the same time count
// once.
//
// Provenance: a reading of the recent successful runs of each workflow on GitHub on 2027-01-02, rounded to a tenth of a
// minute; `runs` is their number where the reading names it. It also gave 0.2 to 0.4 minutes for the other workflows,
// without the value of each one, so their cells say `not measured`.
//
// `checks` is the time of everything that counts towards the limits of A38, `deployment` the time of the jobs that
// carry out a deployment (./check DEPLOYING). Never write a time that was not measured: a column without an entry shows
// `not measured` where the workflow starts by itself.
import type { Times } from './check';

export const MEASUREMENTS: Record<string, Times> = {
  'auto-release-pr.yaml': {},
  'develop-head-ci.yml': {},
  'pr.yaml': { PR: { checks: { minutes: 3.4, runs: 69 } }, develop: { checks: { minutes: 4.5, runs: 24 } } },
  'publish.yaml': { develop: { deployment: { minutes: 1.9 } } },
  'release-gate.yml': {},
  'release-source.yml': {},
  'storybook.yml': {},
};
