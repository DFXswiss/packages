import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_BLOCK_LIMITS, MAX_ATTEMPTS, REFUSAL_CODES, SCAN_LIMIT, createProducer } from '../lib/producer.mjs';
import {
  FUND_LAST_FILE,
  FUND_REQUEST_FILE,
  createQueue,
  readFundRequest,
  scriptHexOf,
  writeFundRequest,
} from '../lib/queue.mjs';
import { BURN_ADDRESS, GENESIS_HASH } from '../lib/network.mjs';
import { RpcError } from '../lib/rpc.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'waystone-producer-'));
const tx = (n) => ({ txid: n.repeat(64), wtxid: `w${n}`, hex: `${n}${n}` });
const BAD = 'block-script-verify-flag-failed (Invalid secp256k1 component signature)';
const lastFund = (dir) => JSON.parse(readFileSync(join(dir, FUND_LAST_FILE), 'utf8'));

/**
 * A node with a chain (block 100 is the tip): it refuses a generateblock containing a `bad` hex (RPC_VERIFY_ERROR),
 * answers `fail` for every call, `failOn[method]` for one method, and with `lose[method]` mines and then loses the answer.
 */
function fakeNode() {
  const node = { calls: [], bad: new Set(), fail: null, failOn: {}, lose: {}, blocks: [], subsidy: 50 };
  for (let h = 0; h <= 100; h++) node.blocks.push({ hash: `hash${h}`, tx: [{ txid: `cb${h}`, vout: [] }] });
  node.blocks[0].hash = GENESIS_HASH;
  const mine = (script, txids) => {
    const height = node.blocks.length;
    node.blocks.push({
      hash: `hash${height}`,
      tx: [{ txid: `cb${height}`, vout: [{ scriptPubKey: { hex: script } }] }, ...txids.map((txid) => ({ txid }))],
    });
    return `hash${height}`;
  };
  node.rpc = async (method, params) => {
    node.calls.push([method, params]);
    if (node.fail) throw node.fail;
    if (node.failOn[method]) throw node.failOn[method];
    if (method === 'getblockchaininfo') {
      return { chain: 'regtest', waystone_rules_version: 3, blocks: node.blocks.length - 1 };
    }
    if (method === 'getblockhash') return node.blocks[params[0]].hash;
    if (method === 'getblock') return node.blocks.find((b) => b.hash === params[0]);
    if (isDraft([method, params])) return { hash: 'draft', hex: `${'00'.repeat(80)}01cb` };
    if (method === 'decoderawtransaction') return { vout: [{ value: node.subsidy }, { value: 0 }] };
    let hash;
    if (method === 'generatetoaddress') hash = mine(params[1] === 'burn' ? 'burn' : scriptHexOf(params[1]), []);
    else {
      if (params[1].some((hex) => node.bad.has(hex))) {
        throw new RpcError('generateblock', { code: -25, message: `TestBlockValidity failed: ${BAD}` });
      }
      hash = mine(
        'burn',
        params[1].map((hex) => hex[0].repeat(64)),
      );
    }
    if (node.lose[method]) {
      node.lose[method] = false;
      throw new Error('This operation was aborted');
    }
    return method === 'generatetoaddress' ? [hash] : { hash };
  };
  return node;
}
/** A generateblock that is only assembled (submit false: the subsidy check), not mined. */
const isDraft = ([method, params]) => method === 'generateblock' && params[2] === false;
const generated = (node) =>
  node.calls.filter((call) => ['generatetoaddress', 'generateblock'].includes(call[0]) && !isDraft(call));

test('producer with the queue: one block per tick; batch, isolation, rejection, cadence kept', async () => {
  assert.deepEqual(REFUSAL_CODES, [-25, -26, -22, -8, -5]);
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
  // empty queue: the burn block, recorded at the tip before + 1 without a further call
  await producer.tick();
  assert.deepEqual(node.calls, [
    ['getblockchaininfo', undefined],
    ['getblockhash', [0]],
    ['generatetoaddress', [1, 'burn']],
  ]);
  assert.equal(producer.health().lastHeight, 101);
  for (const n of ['a', 'b', 'c']) queue.add(tx(n));
  await producer.tick();
  assert.deepEqual(node.calls.at(-1), ['generateblock', ['burn', ['aa', 'bb']]]);
  const a = queue.get('a'.repeat(64));
  assert.deepEqual([a.status, a.blockhash, a.height], ['mined', 'hash102', 102]);
  assert.equal(producer.health().lastHeight, 102);
  assert.ok(logs.includes('producer: block 102 hash102 with 2 queued tx'));
  // a refused batch: isolated, and this tick still mines the burn block
  queue.add(tx('d'));
  node.bad.add('dd');
  await producer.tick();
  assert.deepEqual(generated(node).slice(-2), [
    ['generateblock', ['burn', ['cc', 'dd']]],
    ['generatetoaddress', [1, 'burn']],
  ]);
  assert.equal(producer.health().lastHeight, 103);
  assert.deepEqual(queue.counts(), { queued: 0, isolating: 2, mined: 2, rejected: 0 });
  assert.ok(logs.some((m) => m.includes('block of 2 queued tx refused') && m.includes('isolating the batch')));
  await producer.tick(); // c alone: mined
  assert.deepEqual(node.calls.at(-1), ['generateblock', ['burn', ['cc']]]);
  await producer.tick(); // d alone: not in the chain, rejected with the node's reason, burn block instead
  assert.equal(queue.get('d'.repeat(64)).status, 'rejected');
  assert.equal(queue.get('d'.repeat(64)).reason, `TestBlockValidity failed: ${BAD}`);
  assert.ok(logs.some((m) => m.includes(`rejected ${'d'.repeat(64)}`)));
  assert.equal(producer.health().blocks, 5);
  assert.deepEqual(producer.health().queue, { queued: 0, isolating: 0, mined: 3, rejected: 1 });
  assert.equal('fundingPending' in producer.health(), false);
  // never retried
  await producer.tick();
  assert.deepEqual(node.calls.at(-1), ['generatetoaddress', [1, 'burn']]);
  // the burn block alone fails: its error
  node.failOn.generatetoaddress = new Error('burn failed');
  await producer.tick();
  assert.equal(producer.health().lastError, 'burn failed');
  node.failOn = {};
  // the node down: nothing marked, no attempt counted
  queue.add(tx('e'));
  node.fail = new Error('connect ECONNREFUSED');
  await producer.tick();
  assert.equal(producer.health().lastError, 'connect ECONNREFUSED');
  node.fail = null;
  node.failOn.generatetoaddress = new Error('connect ECONNREFUSED');
  node.failOn.generateblock = new Error('socket hang up');
  await producer.tick(); // the queue block and the burn block fail: the original error, no attempt counted
  assert.equal(producer.health().lastError, 'socket hang up');
  const e = queue.get('e'.repeat(64));
  assert.deepEqual([e.status, e.attempts, e.uncertain], ['queued', 0, true]);
  node.failOn = {};
  await producer.tick();
  assert.equal(queue.get('e'.repeat(64)).status, 'mined');
});

test('producer: a 64-hex entry (-5, taken as a txid) or any failure that keeps coming never wedges it', async () => {
  const node = fakeNode();
  const queue = createQueue({ dir: tmp() });
  const logs = [];
  const producer = createProducer({
    rpc: node.rpc,
    address: 'burn',
    intervalMs: 30_000,
    queue,
    log: (m) => logs.push(m),
  });
  // -5 is a refusal: the entry is rejected, the tick mines the burn block
  queue.add(tx('a'));
  const real = node.rpc;
  node.rpc = async (method, params) => {
    if (method === 'generateblock' && params[1].includes('aa')) {
      node.calls.push([method, params]);
      throw new RpcError('generateblock', { code: -5, message: 'Transaction aa not in mempool.' });
    }
    return real(method, params);
  };
  const p5 = createProducer({ rpc: (m, p) => node.rpc(m, p), address: 'burn', intervalMs: 0, queue });
  await p5.tick();
  assert.equal(queue.get('a'.repeat(64)).status, 'rejected');
  assert.match(queue.get('a'.repeat(64)).reason, /not in mempool/);
  assert.equal(p5.health().lastError, null);
  assert.deepEqual(generated(node).at(-1), ['generatetoaddress', [1, 'burn']]);
  node.rpc = real;
  // an error that is no refusal while the node answers: counted; after MAX_ATTEMPTS the batch is refused
  assert.equal(MAX_ATTEMPTS, 3);
  queue.add(tx('b'));
  queue.add(tx('c'));
  node.failOn.generateblock = new RpcError('generateblock', { code: -1, message: 'unexpected' });
  for (let i = 1; i <= MAX_ATTEMPTS; i++) {
    await producer.tick();
    assert.equal(producer.health().lastError, null, `tick ${i} mined the burn block`);
    assert.equal(producer.health().lastHeight, null);
    assert.equal(queue.get('b'.repeat(64)).attempts, i);
  }
  assert.ok(logs.some((m) => m.includes('block of 2 queued tx failed (unexpected)')));
  await producer.tick(); // refused: isolated, attempts count anew
  assert.deepEqual(queue.counts().isolating, 2);
  assert.equal(queue.get('b'.repeat(64)).attempts, 0);
  assert.ok(logs.some((m) => m.includes('unexpected (failed 3 times)') && m.includes('isolating the batch')));
  for (let i = 0; i <= MAX_ATTEMPTS; i++) await producer.tick();
  assert.equal(queue.get('b'.repeat(64)).status, 'rejected');
  assert.equal(queue.get('b'.repeat(64)).reason, 'unexpected (failed 3 times)');
  node.failOn = {};
  await producer.tick();
  assert.equal(queue.get('c'.repeat(64)).status, 'mined');
  // a node that keeps answering after the burn block: the producer is never stuck
  assert.equal(producer.health().ok, true);
});

test('producer: a lost generateblock answer is found in the chain, never resent as rejected', async () => {
  const node = fakeNode();
  const dir = tmp();
  const queue = createQueue({ dir });
  const logs = [];
  const producer = createProducer({ rpc: node.rpc, address: 'burn', intervalMs: 0, queue, log: (m) => logs.push(m) });
  queue.add(tx('a'));
  queue.add(tx('b'));
  node.lose.generateblock = true; // mined in block 101, the answer lost
  await producer.tick(); // the burn block follows (102)
  const a = queue.get('a'.repeat(64));
  assert.deepEqual([a.status, a.uncertain, a.triedFrom, a.attempts], ['queued', true, 100, 1]);
  // after a restart the next tick finds both in block 101 before anything is sent again
  const again = createQueue({ dir });
  const restarted = createProducer({
    rpc: node.rpc,
    address: 'burn',
    intervalMs: 0,
    queue: again,
    log: (m) => logs.push(m),
  });
  await restarted.tick();
  for (const n of ['a', 'b']) {
    const entry = again.get(n.repeat(64));
    assert.deepEqual([entry.status, entry.blockhash, entry.height], ['mined', 'hash101', 101]);
  }
  assert.equal(generated(node).filter(([m]) => m === 'generateblock').length, 1);
  assert.ok(logs.some((m) => m.includes('2 queued tx found in block 101 hash101 (lost answer)')));
  // uncertain but not in the chain: tried again
  again.add(tx('c'));
  node.failOn.generateblock = new Error('This operation was aborted');
  await restarted.tick();
  node.failOn = {};
  await restarted.tick();
  assert.equal(again.get('c'.repeat(64)).status, 'mined');
  assert.equal(again.get('c'.repeat(64)).uncertain, false);
  // a resend of a mined transaction refused with -25: found in the chain, mined, not rejected
  again.add(tx('d'));
  node.lose.generateblock = true;
  await restarted.tick(); // d mined, answer lost
  const d = again.get('d'.repeat(64));
  d.uncertain = false; // as if the search had not run (an older state file): the resend decides
  node.bad.add('dd');
  await restarted.tick();
  assert.equal(again.get('d'.repeat(64)).status, 'mined');
  assert.equal(again.get('d'.repeat(64)).reason, null);
});

test('producer: the search reads at most SCAN_LIMIT blocks and stops when everything is found', async () => {
  assert.equal(SCAN_LIMIT, 1000);
  const node = fakeNode();
  for (let h = 101; h <= 1200; h++) node.blocks.push({ hash: `hash${h}`, tx: [{ txid: `cb${h}`, vout: [] }] });
  const queue = createQueue({ dir: tmp() });
  const entry = queue.add(tx('a'));
  queue.markTried([entry], 5);
  queue.markFailed([entry], 'lost', true);
  const producer = createProducer({ rpc: node.rpc, address: 'burn', intervalMs: 0, queue });
  await producer.tick();
  // (without the node check's getblockhash 0)
  const hashes = node.calls.filter(([m, p]) => m === 'getblockhash' && p[0] > 0).map(([, [h]]) => h);
  assert.deepEqual([hashes[0], hashes.at(-1), hashes.length], [201, 1200, 1000]);
  assert.equal(queue.get('a'.repeat(64)).status, 'mined'); // not found, sent again and mined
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
  assert.equal(generated(node).length, 0);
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
  assert.deepEqual(generated(node), [['generatetoaddress', [1, BURN_ADDRESS]]]);
  assert.equal(queue.get('a'.repeat(64)).status, 'queued');
  assert.equal(existsSync(join(dir, FUND_REQUEST_FILE)), false);
  assert.deepEqual(lastFund(dir), {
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
  // the node down before the call: the request stays, without an attempt
  writeFundRequest(dir, BURN_ADDRESS);
  node.fail = new Error('node down');
  await producer.tick();
  assert.equal(readFundRequest(dir).attemptFrom, null);
  node.fail = null;
  // the call fails without mining: the attempt is recorded, the next tick searches, finds nothing, asks again
  node.failOn.generatetoaddress = new Error('connect ECONNREFUSED');
  await producer.tick();
  assert.equal(readFundRequest(dir).attemptFrom, 102);
  node.failOn = {};
  await producer.tick();
  assert.equal(lastFund(dir).height, 103);
  assert.equal(generated(node).filter(([, p]) => p[1] === BURN_ADDRESS).length, 3); // one of them failed
  // a lost answer: the coinbase was mined; the next tick finds it and mines no second one (also after a restart)
  writeFundRequest(dir, BURN_ADDRESS);
  node.lose.generatetoaddress = true;
  await producer.tick();
  assert.equal(readFundRequest(dir).attemptFrom, 103);
  const restarted = createProducer({
    rpc: node.rpc,
    address: 'burn',
    intervalMs: 0,
    fundDir: dir,
    log: (m) => logs.push(m),
  });
  await restarted.tick();
  assert.equal(existsSync(join(dir, FUND_REQUEST_FILE)), false);
  assert.equal(lastFund(dir).height, 104);
  assert.equal(lastFund(dir).blockhash, 'hash104');
  assert.equal(generated(node).filter(([, p]) => p[1] === BURN_ADDRESS).length, 4); // no second coinbase
  assert.deepEqual(generated(node).at(-1), ['generatetoaddress', [1, 'burn']]); // the tick's own block
  // an unusable request is removed, logged, and the tick mines the burn block
  writeFileSync(join(dir, FUND_REQUEST_FILE), '{"address":"x"}');
  await producer.tick();
  assert.equal(existsSync(join(dir, FUND_REQUEST_FILE)), false);
  assert.deepEqual(node.calls.at(-1), ['generatetoaddress', [1, 'burn']]);
  assert.ok(logs.some((m) => /funding request refused/.test(m)));
  assert.equal(lastFund(dir).height, 104);
  // the subsidy ran out after the request: dropped and logged, no coinbase of 0 sats, the tick mines the burn block
  writeFundRequest(dir, BURN_ADDRESS);
  node.subsidy = 0;
  const before = generated(node).length;
  await producer.tick();
  assert.deepEqual(generated(node).slice(before), [['generatetoaddress', [1, 'burn']]]);
  assert.equal(existsSync(join(dir, FUND_REQUEST_FILE)), false);
  assert.equal(lastFund(dir).height, 104);
  assert.ok(logs.some((m) => /funding request for bcrt1\S+ dropped: the coinbase of block \d+ pays 0 sats/.test(m)));
});
