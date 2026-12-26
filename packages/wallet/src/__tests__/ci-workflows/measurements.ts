// The runtime samples of docs/ci-workflows.md, one list per workflow file: [run id, event, active seconds].
//
// Provenance: GitHub REST API of DFXswiss/packages, cutoff 2026-12-17T22:14:17Z. GET /repos/DFXswiss/packages/actions/workflows, and per
// workflow GET .../actions/workflows/<file>/runs?status=success&per_page=100&created=2026-11-18..<cutoff>; of these only
// first attempts (run_attempt 1), the newest up to 20 whose successful jobs have a positive active time. Per run
// GET .../actions/runs/<id>/jobs?per_page=100; the active time of a run is the length of the union of the
// start-to-end intervals of its successful jobs, so queue time and gaps between jobs are not counted and parallel jobs
// are not counted twice. The table shows the arithmetic mean of a list, rounded to the nearest second (formatMean); a
// list without a sample shows `—`. Registrations without a file and runs of no workflow file are left out.
//
// Counts (n): auto-release-pr.yaml 20, develop-head-ci.yml 16, pr.yaml 20, publish.yaml 20, release-gate.yml 0,
// release-source.yml 0, storybook.yml 0. release-gate.yml and release-source.yml have not run yet; the samples of
// auto-release-pr.yaml are of its former jobs, which checked out the whole repository.
//
// Limits: the samples are few for rarely run workflows (n below 20), runner speed varies, and a run's work depends on
// its change (the Lerna `--since` scope of pr.yaml), so the mean is no limit and no estimate of one run. A new
// measurement replaces a whole list here and its table cell together; never write a time that was not measured.
import type { Sample } from './check';

export const MEASUREMENTS: Record<string, Sample[]> = {
  'auto-release-pr.yaml': [
    [50169365930, 'push', 14],
    [49797808671, 'push', 12],
    [49797788179, 'push', 16],
    [49775663652, 'push', 13],
    [49771222174, 'push', 11],
    [49756904601, 'push', 20],
    [49747659714, 'push', 13],
    [49674038040, 'push', 20],
    [49660447303, 'push', 14],
    [49655630088, 'push', 17],
    [49599584621, 'push', 12],
    [49566118843, 'push', 12],
    [49548272467, 'push', 14],
    [49532140880, 'push', 15],
    [49522661738, 'push', 14],
    [49520099030, 'push', 13],
    [49520071092, 'push', 12],
    [49511094441, 'push', 21],
    [49467665005, 'push', 17],
    [49458639759, 'push', 13],
  ],
  'develop-head-ci.yml': [
    [50157892343, 'schedule', 7],
    [50106581339, 'schedule', 3],
    [50031548715, 'schedule', 4],
    [49967987824, 'schedule', 7],
    [49929250675, 'schedule', 4],
    [49844016754, 'schedule', 5],
    [49724410219, 'schedule', 5],
    [49528299685, 'schedule', 8],
    [49301961809, 'schedule', 5],
    [49180390358, 'schedule', 3],
    [49084451158, 'schedule', 4],
    [49012577319, 'schedule', 7],
    [48923867284, 'schedule', 4],
    [48756424003, 'schedule', 6],
    [48621424833, 'schedule', 6],
    [48465257881, 'schedule', 3],
  ],
  'pr.yaml': [
    [50169380815, 'pull_request', 253],
    [50169366046, 'push', 224],
    [50169345047, 'pull_request', 89],
    [50167962207, 'pull_request', 81],
    [50166962918, 'pull_request', 54],
    [50166464214, 'pull_request', 71],
    [50164805862, 'pull_request', 70],
    [50162847819, 'pull_request', 76],
    [50155004308, 'pull_request', 263],
    [50141155551, 'pull_request', 247],
    [50136251543, 'pull_request', 252],
    [50130076533, 'pull_request', 246],
    [50124094748, 'pull_request', 167],
    [50121666542, 'pull_request', 208],
    [50121075918, 'pull_request', 73],
    [50120028148, 'pull_request', 262],
    [49797821167, 'pull_request', 263],
    [49797808665, 'push', 290],
    [49797788433, 'push', 180],
    [49775663604, 'push', 277],
  ],
  'publish.yaml': [
    [50169365690, 'push', 64],
    [49797808673, 'push', 146],
    [49797788083, 'push', 63],
    [49775663605, 'push', 142],
    [49773288237, 'workflow_dispatch', 109],
    [49771222139, 'push', 141],
    [49756904708, 'push', 65],
    [49747659660, 'push', 47],
    [49674038057, 'push', 134],
    [49660447740, 'push', 101],
    [49655630213, 'push', 141],
    [49566118638, 'push', 114],
    [49548272337, 'push', 93],
    [49532140900, 'push', 53],
    [49522661741, 'push', 146],
    [49520099202, 'push', 122],
    [49520071087, 'push', 59],
    [49511094497, 'push', 63],
    [49467665000, 'push', 64],
    [49458639756, 'push', 140],
  ],
  'release-gate.yml': [],
  'release-source.yml': [],
  'storybook.yml': [],
};
