// EXPERIMENTAL Waystone live harness: the evidence of a run, one JSON file that is rewritten after every case so that
// a failed run keeps what it proved up to the failure, and a printed summary of it.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

export const LABEL =
  'EXPERIMENTAL: the published Waystone BIP drafts on an isolated regtest node; not active on Bitcoin, coins without value';

/** A recorder that writes `file` after each change. `now` is injectable for the tests. */
export function createEvidence(file, meta = {}, now = () => new Date().toISOString()) {
  const evidence = { label: LABEL, started: now(), ...meta, cases: {} };
  const write = () => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`);
  };
  write();
  return {
    evidence,
    /** Merges `data` into the case `name` and marks its outcome. */
    record(name, data, passed = true) {
      evidence.cases[name] = { ...(evidence.cases[name] ?? {}), ...data, passed, at: now() };
      write();
      return evidence.cases[name];
    },
    finish() {
      evidence.finished = now();
      evidence.passed = Object.values(evidence.cases).every((c) => c.passed);
      write();
      return evidence;
    },
  };
}

const SUMMARY_FIELDS = ['status', 'txid', 'blockHash', 'height', 'reason', 'path', 'retryAfter', 'code'];

/** The summary lines of an evidence object. */
export function summarize(evidence) {
  const lines = [`== ${evidence.label}`];
  for (const [name, c] of Object.entries(evidence.cases ?? {})) {
    const facts = SUMMARY_FIELDS.filter((field) => c[field] !== undefined).map((field) => `${field}=${c[field]}`);
    lines.push(`${c.passed ? 'PASS' : 'FAIL'} ${name}${facts.length ? `: ${facts.join(' ')}` : ''}`);
  }
  const total = Object.keys(evidence.cases ?? {}).length;
  const verdict = evidence.passed === undefined ? 'unfinished' : evidence.passed ? 'passed' : 'failed';
  lines.push(`== ${total} cases, run ${verdict}`);
  return lines;
}

/** CLI: `node evidence.mjs summary <file>`; exit 0 only for a finished run in which every case passed. */
export function main(argv, io = { readFileSync, log: console.log }) {
  const [command, file] = argv;
  if (command !== 'summary' || !file) throw new Error('usage: evidence.mjs summary <file>');
  const evidence = JSON.parse(io.readFileSync(file, 'utf8'));
  for (const line of summarize(evidence)) io.log(line);
  return evidence.passed === true ? 0 : 1;
}

// The entry point; the tests run it as a process (test/evidence.test.mjs), c8 measures that process too.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
