import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FINISHED_KEEP,
  FUND_LAST_FILE,
  FUND_REQUEST_FILE,
  QUEUE_FILE,
  createQueue,
  finishFundRequest,
  isChainAddress,
  markFundAttempt,
  publicRecord,
  scriptHexOf,
  readFundRequest,
  writeAtomic,
  writeFundRequest,
} from '../lib/queue.mjs';
import { BURN_ADDRESS } from '../lib/network.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'waystone-queue-'));
const tx = (n, bytes = 100) => ({ txid: n.repeat(64).slice(0, 64), wtxid: `w${n}`, hex: 'ab'.repeat(bytes) });

test('writeAtomic: 0600, replaces the file, no temporary file left', () => {
  const dir = tmp();
  const file = join(dir, 'x.json');
  writeAtomic(file, 'one');
  writeAtomic(file, 'two');
  assert.equal(readFileSync(file, 'utf8'), 'two');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(existsSync(`${file}.tmp`), false);
});

test('queue: add, bound, FIFO batches within the limits, mined, persisted and reloaded', () => {
  const dir = tmp();
  let now = 1000;
  const queue = createQueue({ dir, max: 3, now: () => now });
  assert.equal(queue.nextBatch({ maxTxs: 25, maxBytes: 400_000 }), null);
  assert.equal(queue.full(), false);
  queue.add(tx('a', 300));
  queue.add(tx('b', 300));
  now = 2000;
  queue.add(tx('c', 10));
  assert.equal(queue.full(), true);
  assert.equal(queue.get('a'.repeat(64)).status, 'queued');
  assert.equal(queue.get('f'.repeat(64)), undefined);
  // maxTxs bounds the batch
  assert.deepEqual(
    queue.nextBatch({ maxTxs: 2, maxBytes: 400_000 }).entries.map((e) => e.wtxid),
    ['wa', 'wb'],
  );
  // maxBytes bounds it; the first transaction always goes, also when alone above the limit
  assert.deepEqual(
    queue.nextBatch({ maxTxs: 25, maxBytes: 500 }).entries.map((e) => e.wtxid),
    ['wa'],
  );
  assert.deepEqual(
    queue.nextBatch({ maxTxs: 25, maxBytes: 100 }).entries.map((e) => e.wtxid),
    ['wa'],
  );
  const batch = queue.nextBatch({ maxTxs: 25, maxBytes: 400_000 });
  assert.equal(batch.isolate, false);
  now = 3000;
  queue.markMined(batch.entries, 'blockhash', 101);
  assert.equal(queue.full(), false);
  assert.deepEqual(publicRecord(queue.get('c'.repeat(64))), {
    txid: 'c'.repeat(64),
    wtxid: 'wc',
    status: 'mined',
    blockhash: 'blockhash',
    height: 101,
    reason: null,
    submittedAt: 2000,
    updatedAt: 3000,
  });
  assert.equal(queue.get('c'.repeat(64)).hex, null);
  assert.deepEqual(queue.counts(), { queued: 0, isolating: 0, mined: 3, rejected: 0 });
  // a restart keeps the state
  const again = createQueue({ dir });
  assert.equal(again.get('a'.repeat(64)).status, 'mined');
  assert.equal(JSON.parse(readFileSync(join(dir, QUEUE_FILE), 'utf8')).version, 1);
});

test('queue: a refused batch is isolated one transaction per block; a refused single is rejected for good', () => {
  const queue = createQueue({ dir: tmp() });
  for (const n of ['a', 'b', 'c']) queue.add(tx(n));
  const first = queue.nextBatch({ maxTxs: 2, maxBytes: 400_000 });
  queue.markRefused(first.entries, 'bad block');
  assert.deepEqual(queue.counts(), { queued: 1, isolating: 2, mined: 0, rejected: 0 });
  queue.add(tx('d'));
  const one = queue.nextBatch({ maxTxs: 25, maxBytes: 400_000 });
  assert.deepEqual([one.isolate, one.entries.map((e) => e.wtxid)], [true, ['wa']]);
  queue.markMined(one.entries, 'h1', 1);
  const two = queue.nextBatch({ maxTxs: 25, maxBytes: 400_000 });
  assert.deepEqual([two.isolate, two.entries.map((e) => e.wtxid)], [true, ['wb']]);
  queue.markRefused(two.entries, 'block-script-verify-flag-failed (Invalid Schnorr signature)');
  const rejected = queue.get('b'.repeat(64));
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reason, 'block-script-verify-flag-failed (Invalid Schnorr signature)');
  assert.equal(rejected.isolate, false);
  // isolation done: the normal batch again, the rejected one never again
  const rest = queue.nextBatch({ maxTxs: 25, maxBytes: 400_000 });
  assert.deepEqual([rest.isolate, rest.entries.map((e) => e.wtxid)], [false, ['wc', 'wd']]);
  assert.deepEqual(queue.counts(), { queued: 2, isolating: 0, mined: 1, rejected: 1 });
});

test('queue: finished records are bounded (oldest dropped); an unknown file format is refused', () => {
  const dir = tmp();
  assert.equal(FINISHED_KEEP, 1000);
  const queue = createQueue({ dir, keep: 2 });
  for (const n of ['a', 'b', 'c']) queue.add(tx(n));
  queue.add(tx('d'));
  queue.markMined(queue.nextBatch({ maxTxs: 3, maxBytes: 400_000 }).entries, 'h', 1);
  assert.equal(queue.get('a'.repeat(64)), undefined);
  assert.equal(queue.get('c'.repeat(64)).status, 'mined');
  assert.equal(queue.get('d'.repeat(64)).status, 'queued');
  assert.equal(createQueue({ dir }).get('a'.repeat(64)), undefined);
  writeFileSync(join(dir, QUEUE_FILE), JSON.stringify({ version: 2, entries: [] }));
  assert.throws(() => createQueue({ dir }), /unknown format/);
  writeFileSync(join(dir, QUEUE_FILE), JSON.stringify({ version: 1, entries: {} }));
  assert.throws(() => createQueue({ dir }), /unknown format/);
});

test('queue: attempts, lost answers, and state files of the first version', () => {
  const dir = tmp();
  const queue = createQueue({ dir });
  const a = queue.add(tx('a'));
  queue.markTried([a], 7);
  queue.markTried([a], 9); // the first tip stays
  queue.markFailed([a], 'node gone', false);
  assert.deepEqual([a.triedFrom, a.uncertain, a.attempts, a.lastError], [7, true, 0, 'node gone']);
  queue.markFailed([a], 'unexpected', true);
  assert.equal(a.attempts, 1);
  assert.deepEqual(queue.uncertain(), [a]);
  queue.clearUncertain([a]);
  assert.deepEqual(queue.uncertain(), []);
  assert.equal(createQueue({ dir }).get(a.txid).attempts, 1);
  // an entry written before these fields existed gets their defaults
  const old = tmp();
  writeFileSync(
    join(old, QUEUE_FILE),
    JSON.stringify({ version: 1, entries: [{ txid: 'b'.repeat(64), status: 'queued', isolate: false, hex: 'bb' }] }),
  );
  const loaded = createQueue({ dir: old }).get('b'.repeat(64));
  assert.deepEqual([loaded.triedFrom, loaded.uncertain, loaded.attempts, loaded.lastError], [null, false, 0, null]);
});

test('funding request: the attempt is recorded in the request; the script of an address', () => {
  const dir = tmp();
  assert.match(scriptHexOf(BURN_ADDRESS), /^0020[0-9a-f]{64}$/);
  writeFundRequest(dir, BURN_ADDRESS, () => 5);
  const request = readFundRequest(dir);
  assert.deepEqual(request, { address: BURN_ADDRESS, requestedAt: 5, attemptFrom: null });
  markFundAttempt(dir, request, 41);
  assert.equal(readFundRequest(dir).attemptFrom, 41);
  writeFileSync(join(dir, FUND_REQUEST_FILE), JSON.stringify({ address: BURN_ADDRESS, attemptFrom: 'x' }));
  assert.match(readFundRequest(dir).error, /attemptFrom is no height/);
});

test('funding request: one at a time, a chain address only, read, finished and recorded', () => {
  const dir = tmp();
  assert.equal(isChainAddress(BURN_ADDRESS), true);
  assert.equal(isChainAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'), false);
  assert.equal(readFundRequest(dir), null);
  assert.throws(() => writeFundRequest(dir, 'nope'), /not a bcrt1… address/);
  const file = writeFundRequest(dir, BURN_ADDRESS, () => 5);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(file).uid, statSync(dir).uid);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { address: BURN_ADDRESS, requestedAt: 5 });
  assert.throws(() => writeFundRequest(dir, BURN_ADDRESS), /already pending/);
  assert.deepEqual(readFundRequest(dir), { address: BURN_ADDRESS, requestedAt: 5, attemptFrom: null });
  finishFundRequest(dir, { address: BURN_ADDRESS, height: 1 });
  assert.equal(existsSync(join(dir, FUND_REQUEST_FILE)), false);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, FUND_LAST_FILE), 'utf8')), { address: BURN_ADDRESS, height: 1 });
  // an unusable request: reported, removed without a record
  writeFileSync(join(dir, FUND_REQUEST_FILE), '{');
  assert.match(readFundRequest(dir).error, /^funding request refused: /);
  writeFileSync(join(dir, FUND_REQUEST_FILE), JSON.stringify({ address: 'x' }));
  assert.match(readFundRequest(dir).error, /not a bcrt1… address/);
  finishFundRequest(dir, null);
  assert.equal(existsSync(join(dir, FUND_REQUEST_FILE)), false);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, FUND_LAST_FILE), 'utf8')).height, 1);
  assert.throws(() => writeFundRequest(join(dir, 'missing'), BURN_ADDRESS), { code: 'ENOENT' });
});
