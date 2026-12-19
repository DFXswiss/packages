#!/usr/bin/env node
// Runner-seconds of one CI event (CONTRIBUTING.md, "Default CI budget"): the automatic runs that one push to develop
// or main, or one update of a pull request into them, starts, with every automatic follow-up. It lives next to its
// test (./runner-seconds.test.ts), so PR CI runs that test whenever it changes.
//
// The count follows the jobs of each run's first attempt, as `gh api --paginate --slurp
// repos/DFXswiss/packages/actions/runs/<run>/attempts/1/jobs?per_page=100` returns them:
// - a run counts once per run ID and attempt; a run or job without a whole-number ID or attempt makes the event
//   unknown;
// - every job ID counts once, also when two runs of the event list the same job;
// - a job counts `completed_at - started_at` in whole seconds when a runner took it (`runner_id` > 0) and it was not
//   skipped: failures, parallel jobs and work up to a cancellation count, queue time does not;
// - a run that is not completed, a job that is not completed, and a job time that is no finite duration of 0 s or
//   more make the event partial: the total is then only a lower bound;
// - a run without its jobs makes the event unknown, never 0;
// - a retry (attempt 2 or later) and a run a person started by hand are listed apart and not counted;
// - a completed run that ran no job because GitHub holds it for approval (`action_required`) costs 0 s. When the run is
//   the required check of a head (`required: true`), the event is blocked: that head has no result until someone
//   starts the check, which is not a pass.
// The status of an event: `over` when the counted seconds exceed the limit (also when partial), otherwise `unknown`,
// `partial`, `blocked` or `pass`, in this order. Only `pass` is a budget pass.
//
// Usage: node packages/wallet/src/__tests__/ci-workflows/runner-seconds.js <event.json> [limit]
// <event.json>: { "branch", "change", "runs": [{ "id", "workflow", "attempt", "status", "conclusion", "manual",
// "required", "jobs" | "jobs_file" }] } with `status` and `conclusion` of the run as GitHub reports them; `jobs_file`
// names a file of `gh api --paginate --slurp` output next to it. Prints the runs and the total, and exits 0 only for
// `pass` (1 otherwise, 2 for a wrong call).
'use strict';

const LIMIT = 600;

// Whole seconds of a job, or null when its start or end is no time or the end lies before the start.
function seconds(job) {
  const s = Math.round((Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000);
  return Number.isFinite(s) && s >= 0 ? s : null;
}

const wellFormed = (job) => job && Number.isInteger(job.id) && typeof job.status === 'string';

// The jobs of `gh api` output: one page ({ jobs }), the pages of --slurp, or a list of jobs. Anything else, such as an
// error body, throws: a run whose jobs cannot be read is unknown, never 0 s.
function jobsOf(data) {
  const fail = () => {
    throw new Error('no jobs in the data: expected { jobs }, a list of pages or a list of jobs');
  };
  let jobs;
  if (Array.isArray(data)) jobs = data.flatMap((item) => (item && Array.isArray(item.jobs) ? item.jobs : [item]));
  else if (data && Array.isArray(data.jobs)) jobs = data.jobs;
  else fail();
  if (!jobs.every(wellFormed)) fail();
  return jobs;
}

// The limit of the command line: a positive whole number of seconds.
function limitOf(text) {
  if (text === undefined) return LIMIT;
  const limit = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error(`the limit must be a positive whole number of seconds, not "${text}"`);
  }
  return limit;
}

function evaluateEvent(event, limit = LIMIT) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error(`invalid limit: ${limit}`);
  const seenRuns = new Set();
  const seenJobs = new Set();
  const runs = [];
  const separate = [];
  const unknown = [];
  const partial = [];
  const blocked = [];
  let total = 0;
  for (const run of event.runs || []) {
    const attempt = run.attempt ?? 1;
    if (!Number.isInteger(run.id) || !Number.isInteger(attempt) || attempt < 1) {
      unknown.push({ id: run.id, workflow: run.workflow, why: 'run without a whole-number id or attempt' });
      continue;
    }
    const key = `${run.id}#${attempt}`;
    if (seenRuns.has(key)) continue;
    seenRuns.add(key);
    if (attempt !== 1) {
      separate.push({ id: run.id, workflow: run.workflow, why: `retry (attempt ${attempt})` });
      continue;
    }
    if (run.manual) {
      separate.push({ id: run.id, workflow: run.workflow, why: 'started by hand' });
      continue;
    }
    if (!Array.isArray(run.jobs) || !run.jobs.every(wellFormed)) {
      unknown.push({ id: run.id, workflow: run.workflow, why: 'no readable jobs of the first attempt' });
      runs.push({ id: run.id, workflow: run.workflow, seconds: null, assigned: 0 });
      continue;
    }
    // Jobs that do not exist yet are not listed: only a completed run has all of its jobs.
    if (run.status !== 'completed') {
      partial.push({ id: run.id, workflow: run.workflow, why: `run ${run.status ?? 'without status'}` });
    }
    let runSeconds = 0;
    let assigned = 0;
    for (const job of run.jobs) {
      if (seenJobs.has(job.id)) continue;
      seenJobs.add(job.id);
      // A job that is not completed (queued, waiting for a runner or running) leaves the event partial, also before
      // GitHub assigns a runner; only a completed job without a runner or a skipped job costs nothing.
      if (job.status !== 'completed') {
        partial.push({ id: run.id, workflow: run.workflow, job: job.name, why: `job ${job.status}` });
        continue;
      }
      if (job.conclusion === 'skipped' || !(job.runner_id > 0)) continue;
      const s = seconds(job);
      if (s === null) {
        partial.push({ id: run.id, workflow: run.workflow, job: job.name, why: 'job time is no valid duration' });
        continue;
      }
      runSeconds += s;
      assigned += 1;
    }
    if (run.jobs.length === 0 && run.conclusion === 'action_required' && run.required) {
      blocked.push({ id: run.id, workflow: run.workflow, why: 'required check held for approval, no result' });
    }
    total += runSeconds;
    runs.push({ id: run.id, workflow: run.workflow, seconds: runSeconds, assigned });
  }
  let status = 'pass';
  if (total > limit) status = 'over';
  else if (unknown.length) status = 'unknown';
  else if (partial.length) status = 'partial';
  else if (blocked.length) status = 'blocked';
  return {
    branch: event.branch,
    change: event.change,
    limit,
    total,
    status,
    runs,
    separate,
    unknown,
    partial,
    blocked,
  };
}

function report(result) {
  const lines = [`${result.branch} / ${result.change}`];
  for (const run of result.runs) {
    const time = run.seconds === null ? 'unknown' : `${run.seconds} s`;
    lines.push(`  ${run.id} ${run.workflow}: ${run.assigned} assigned job(s), ${time}`);
  }
  for (const [label, list] of [
    ['not counted', result.separate],
    ['unknown', result.unknown],
    ['partial', result.partial],
    ['blocked', result.blocked],
  ]) {
    for (const item of list)
      lines.push(`  ${label}: ${item.id} ${item.workflow}${item.job ? ` / ${item.job}` : ''}: ${item.why}`);
  }
  lines.push(`  total ${result.total} s of ${result.limit} s: ${result.status}`);
  return lines.join('\n');
}

module.exports = { LIMIT, evaluateEvent, jobsOf, limitOf, report, seconds };

/* istanbul ignore next -- the command line wrapper; the tests call the functions above */
if (require.main === module) {
  const fs = require('fs');
  const path = require('path');
  const [file, limit] = process.argv.slice(2);
  let max;
  try {
    if (!file)
      throw new Error('usage: node packages/wallet/src/__tests__/ci-workflows/runner-seconds.js <event.json> [limit]');
    max = limitOf(limit);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
  const event = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const run of event.runs || []) {
    if (run.jobs_file)
      run.jobs = jobsOf(JSON.parse(fs.readFileSync(path.resolve(path.dirname(file), run.jobs_file), 'utf8')));
  }
  const result = evaluateEvent(event, max);
  process.stdout.write(`${report(result)}\n`);
  process.exit(result.status === 'pass' ? 0 : 1);
}
