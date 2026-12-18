// Mutation runner for the Spark signing rules of @dfx.swiss/wallet (see tools/README-mutations.md).
//
// Usage: node tools/mutate.mjs <mutations.json> [--out <results.json>] [--tree <checkout>] [id ...]
//
// Each mutation `{ id, rule, file, find, replace }` (or `{ id, rule, file, edits: [{ find, replace }, ...] }`) is a
// plausible wrong variant of one rule. Every `find` must occur exactly once in `file` (relative to the checkout);
// otherwise the mutation is reported `invalid`. The runner applies the mutation, runs the Spark tests of the wallet
// (for a file of core first the sign-context test of core), reports `killed` when a test fails and `survived` when
// all pass, and restores the file. It first checks that the unchanged tests pass. Exit code 0 only when every
// mutation is killed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const [, value] = args.splice(index, 2);
  return value;
};
const tree = path.resolve(option('--tree', path.join(path.dirname(new URL(import.meta.url).pathname), '..')));
const outFile = option('--out', undefined);
const [listFile, ...only] = args;
if (!listFile) {
  console.error('Usage: node tools/mutate.mjs <mutations.json> [--out <results.json>] [--tree <checkout>] [id ...]');
  process.exit(2);
}
const all = JSON.parse(fs.readFileSync(listFile, 'utf8'));
const mutations = all.filter((m) => only.length === 0 || only.includes(m.id));
const report = path.join(os.tmpdir(), `mutate-${process.pid}.json`);

function jest(pkg, testArgs) {
  const run = spawnSync('npx', ['jest', ...testArgs, '--silent', '--json', `--outputFile=${report}`], {
    cwd: path.join(tree, 'packages', pkg),
    encoding: 'utf8',
    timeout: 900_000,
  });
  let failed;
  try {
    const result = JSON.parse(fs.readFileSync(report, 'utf8'));
    failed = result.testResults.flatMap((suite) =>
      suite.assertionResults.filter((test) => test.status === 'failed').map((test) => test.fullName),
    );
    if (failed.length === 0 && result.numFailedTestSuites > 0) failed = ['(a suite failed to run)'];
  } catch {
    failed = run.status === 0 ? [] : ['(no report)'];
  } finally {
    fs.rmSync(report, { force: true });
  }
  return failed;
}

function testsFor(file) {
  const failed = file.startsWith('packages/core/') ? jest('core', ['src/__tests__/spark-sign-context.test.ts']) : [];
  return failed.length ? failed : jest('wallet', ['src/__tests__/spark']);
}

const baseline = [...jest('core', ['src/__tests__/spark-sign-context.test.ts']), ...testsFor('packages/wallet/')];
if (baseline.length) {
  console.error('The unchanged tests fail; no mutation is run:', baseline.slice(0, 3));
  process.exit(2);
}

const results = {};
for (const m of mutations) {
  const file = path.join(tree, m.file);
  const original = fs.readFileSync(file, 'utf8');
  const edits = m.edits ?? [{ find: m.find, replace: m.replace }];
  const counts = edits.map((edit) => original.split(edit.find).length - 1);
  if (counts.some((count) => count !== 1)) {
    results[m.id] = { rule: m.rule, result: 'invalid', occurrences: counts };
  } else {
    fs.writeFileSync(
      file,
      edits.reduce((text, edit) => text.replace(edit.find, () => edit.replace), original),
    );
    try {
      const failed = testsFor(m.file);
      results[m.id] = {
        rule: m.rule,
        result: failed.length ? 'killed' : 'survived',
        red: failed.length,
        by: failed[0],
      };
    } finally {
      fs.writeFileSync(file, original);
    }
  }
  console.log(m.id, results[m.id].result, results[m.id].by ?? '');
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(results, null, 1));
}

const entries = Object.entries(results);
const killed = entries.filter(([, result]) => result.result === 'killed').length;
const others = entries
  .filter(([, result]) => result.result !== 'killed')
  .map(([id, result]) => `${id} (${result.result})`);
console.log(`killed ${killed} / ${entries.length}${others.length ? `; not killed: ${others.join(', ')}` : ''}`);
process.exit(others.length ? 1 : 0);
