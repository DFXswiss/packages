// node:test of lib/evidence.mjs: the evidence file is rewritten after every case; the summary and its exit code.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEvidence, LABEL, main, summarize } from '../lib/evidence.mjs';

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));

test('createEvidence writes at once, after each case and at the end', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'waystone-evidence-')), 'nested', 'live.json');
  let tick = 0;
  const recorder = createEvidence(file, { keyType: 'secp521r1' }, () => `t${tick++}`);
  assert.deepEqual(read(file), { label: LABEL, started: 't0', keyType: 'secp521r1', cases: {} });
  recorder.record('confirmed-payment', { txid: 'aa', blockHash: 'bb' });
  recorder.record('confirmed-payment', { height: 7 });
  assert.deepEqual(read(file).cases['confirmed-payment'], {
    txid: 'aa',
    blockHash: 'bb',
    height: 7,
    passed: true,
    at: 't2',
  });
  recorder.record('replay-submit', { status: 200 }, false);
  const finished = recorder.finish();
  assert.equal(finished.passed, false);
  assert.equal(read(file).finished, 't4');
});

test('createEvidence uses the clock by default', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'waystone-evidence-')), 'live.json');
  const recorder = createEvidence(file);
  assert.match(recorder.evidence.started, /^\d{4}-\d\d-\d\dT/);
  assert.equal(recorder.finish().passed, true); // no case failed
});

test('summarize lists each case with its facts and the verdict', () => {
  assert.deepEqual(
    summarize({
      label: 'L',
      passed: true,
      cases: {
        'confirmed-payment': { passed: true, txid: 'aa', blockHash: 'bb', height: 7, other: 'x' },
        'faucet-limit': { passed: true },
      },
    }),
    ['== L', 'PASS confirmed-payment: txid=aa blockHash=bb height=7', 'PASS faucet-limit', '== 2 cases, run passed'],
  );
  assert.deepEqual(summarize({ label: 'L', passed: false, cases: { a: { passed: false, status: 200 } } }), [
    '== L',
    'FAIL a: status=200',
    '== 1 cases, run failed',
  ]);
  assert.deepEqual(summarize({ label: 'L' }), ['== L', '== 0 cases, run unfinished']);
});

test('main prints the summary and exits 0 only for a passed run', () => {
  const files = { passed: { label: 'L', passed: true, cases: {} }, failed: { label: 'L', cases: {} } };
  const lines = [];
  const io = { readFileSync: (name) => JSON.stringify(files[name]), log: (line) => lines.push(line) };
  assert.equal(main(['summary', 'passed'], io), 0);
  assert.equal(main(['summary', 'failed'], io), 1);
  assert.deepEqual(lines, ['== L', '== 0 cases, run passed', '== L', '== 0 cases, run unfinished']);
  assert.throws(() => main(['summary'], io), /usage/);
  assert.throws(() => main(['print', 'passed'], io), /usage/);
});

test('the script prints the summary of a file', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'waystone-evidence-')), 'live.json');
  createEvidence(file).finish();
  const script = fileURLToPath(new URL('../lib/evidence.mjs', import.meta.url));
  const out = execFileSync(process.execPath, [script, 'summary', file], { encoding: 'utf8' });
  assert.match(out, /0 cases, run passed/);
});
