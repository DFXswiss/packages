import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_BLOCK_LIMITS, REFUSAL_CODES, createProducer } from '../lib/producer.mjs';
import { FUND_LAST_FILE, FUND_REQUEST_FILE, createQueue, writeFundRequest } from '../lib/queue.mjs';
import { BURN_ADDRESS } from '../lib/network.mjs';
import { RpcError } from '../lib/rpc.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'waystone-producer-'));
const tx = (n) => ({ txid: n.repeat(64), wtxid: `w${n}`, hex: `${n}${n}` });
const BAD = 'block-script-verify-flag-failed (Invalid Schnorr signature)';

/** A node that refuses a generateblock containing `bad` hex (RPC_VERIFY_ERROR), counting blocks. */
function fakeNode() {
  const node = { height: 100, calls: [], bad: new Set(), fail: null };
  node.rpc = async (method, params) => {
    node.calls.push([method, params]);
    if (node.fail) throw node.fail;
    if (method === 'getblockchaininfo') return { blocks: node.height };
    if (method === 'generatetoaddress') {
      node.height += 1;
      return [`hash${node.height}`];
    }
    if (params[1].some((hex) => node.bad.has(hex))) {
      throw new RpcError('generateblock', { code: -25, message: `TestBlockValidity failed: ${BAD}` });
    }
    node.height += 1;
    return { hash: `hash${node.height}` };
  };
  return node;
}

test('producer with the queue: one block per tick; batch, isolation, rejection, cadence kept', async () => {
  assert.deepEqual(REFUSAL_CODES, [-25, -26, -22, -8]);
  assert.deepEqual(DEFAULT_BLOCK_LIMITS, { maxTxs: 25, maxBytes: 400_000 });
  const node = fakeNode();
  const queue = createQueue({ dir: tmp() });
  const logs = [];
  const producer = createProducer({
    rpc: node.rpc,
    address: 'burn',
    intervalMs: 30_000,
    queue,
    log: (m) => logs.push(m),
    blockLimits: { maxTxs: 2, maxBytes: 1000 },
  });
  // empty queue: the burn block
  await producer.tick();
  assert.deepEqual(node.calls.at(-2), ['generatetoaddress', [1, 'burn']]);
  for (const n of ['a', 'b', 'c']) queue.add(tx(n));
  await producer.tick();
  assert.deepEqual(node.calls.at(-2), ['generateblock', ['burn', ['aa', 'bb']]]);
  assert.deepEqual(
    [queue.get('a'.repeat(64)).status, queue.get('a'.repeat(64)).blockhash, queue.get('a'.repeat(64)).height],
    ['mined', 'hash102', 102],
  );
  assert.equal(producer.health().lastHeight, 102);
  assert.ok(logs.includes('producer: block 102 hash102 with 2 queued tx'));
  // a refused batch: isolated, and this tick still mines the burn block
  queue.add(tx('d'));
  node.bad.add('dd');
  await producer.tick();
  assert.deepEqual(node.calls.at(-3)[0], 'generateblock');
  assert.deepEqual(node.calls.at(-2), ['generatetoaddress', [1, 'burn']]);
  assert.equal(producer.health().lastHeight, 103);
  assert.deepEqual(queue.counts(), { queued: 0, isolating: 2, mined: 2, rejected: 0 });
  assert.ok(logs.some((m) => m.includes('block of 2 queued tx refused') && m.includes('isolating the batch')));
  await producer.tick(); // c alone: mined
  assert.deepEqual(node.calls.at(-2), ['generateblock', ['burn', ['cc']]]);
  await producer.tick(); // d alone: rejected with the node's reason, burn block instead
  assert.equal(queue.get('d'.repeat(64)).status, 'rejected');
  assert.equal(queue.get('d'.repeat(64)).reason, `TestBlockValidity failed: ${BAD}`);
  assert.ok(logs.some((m) => m.includes(`rejected ${'d'.repeat(64)}`)));
  assert.equal(producer.health().blocks, 5);
  assert.deepEqual(producer.health().queue, { queued: 0, isolating: 0, mined: 3, rejected: 1 });
  assert.equal('fundingPending' in producer.health(), false);
  // never retried
  await producer.tick();
  assert.deepEqual(node.calls.at(-2), ['generatetoaddress', [1, 'burn']]);
  // a transient error (node down) marks nothing
  queue.add(tx('e'));
  node.fail = new Error('connect ECONNREFUSED');
  await producer.tick();
  assert.equal(producer.health().lastError, 'connect ECONNREFUSED');
  assert.equal(queue.get('e'.repeat(64)).status, 'queued');
  node.fail = new RpcError('generateblock', { code: -32601, message: 'Method not found' });
  await producer.tick();
  assert.equal(queue.get('e'.repeat(64)).status, 'queued');
  node.fail = null;
  await producer.tick();
  assert.equal(queue.get('e'.repeat(64)).status, 'mined');
});

test('producer: a tick never overlaps the one still running', async () => {
  const node = fakeNode();
  let release;
  const slow = async (method, params) => {
    if (method === 'generatetoaddress') await new Promise((resolve) => (release = resolve));
    return node.rpc(method, params);
  };
  const producer = createProducer({ rpc: slow, address: 'burn', intervalMs: 0 });
  const first = producer.tick();
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  await producer.tick(); // returns at once: the first one still waits for the node
  assert.equal(node.calls.length, 0);
  release();
  await first;
  assert.equal(producer.health().blocks, 1);
});

test('producer: the operator funding request, one coinbase at the next tick, then the burn block again', async () => {
  const node = fakeNode();
  const dir = tmp();
  const queue = createQueue({ dir });
  queue.add(tx('a'));
  const logs = [];
  const producer = createProducer({
    rpc: node.rpc,
    address: 'burn',
    intervalMs: 30_000,
    queue,
    fundDir: dir,
    log: (m) => logs.push(m),
    now: () => 9,
  });
  assert.equal(producer.health().fundingPending, false);
  writeFundRequest(dir, BURN_ADDRESS);
  assert.equal(producer.health().fundingPending, true);
  await producer.tick();
  // exactly one coinbase to that address, nothing else in that tick; the queued tx waits
  assert.deepEqual(node.calls[0], ['generatetoaddress', [1, BURN_ADDRESS]]);
  assert.equal(node.calls.filter(([m]) => m === 'generateblock' || m === 'generatetoaddress').length, 1);
  assert.equal(queue.get('a'.repeat(64)).status, 'queued');
  assert.equal(existsSync(join(dir, FUND_REQUEST_FILE)), false);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, FUND_LAST_FILE), 'utf8')), {
    address: BURN_ADDRESS,
    blockhash: 'hash101',
    height: 101,
    matureAtHeight: 201,
    at: 9,
  });
  assert.ok(logs.includes('producer: funding block 101 hash101, spendable from height 201'));
  assert.equal(producer.health().fundingPending, false);
  await producer.tick();
  assert.equal(queue.get('a'.repeat(64)).status, 'mined');
  // a failing node keeps the request for the next tick
  writeFundRequest(dir, BURN_ADDRESS);
  node.fail = new Error('node down');
  await producer.tick();
  assert.equal(existsSync(join(dir, FUND_REQUEST_FILE)), true);
  node.fail = null;
  await producer.tick();
  assert.equal(existsSync(join(dir, FUND_REQUEST_FILE)), false);
  // an unusable request is removed, logged, and the tick mines the burn block
  writeFileSync(join(dir, FUND_REQUEST_FILE), '{"address":"x"}');
  await producer.tick();
  assert.equal(existsSync(join(dir, FUND_REQUEST_FILE)), false);
  assert.deepEqual(node.calls.at(-2), ['generatetoaddress', [1, 'burn']]);
  assert.ok(logs.some((m) => /funding request refused/.test(m)));
  assert.equal(JSON.parse(readFileSync(join(dir, FUND_LAST_FILE), 'utf8')).height, 103);
});
