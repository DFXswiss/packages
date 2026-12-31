import test from 'node:test';
import assert from 'node:assert/strict';
import { createProducer, createProducerServer } from '../lib/producer.mjs';
import { collectStatus, createStatusServer } from '../lib/status.mjs';
import { listenLoopback } from '../lib/http.mjs';
import { GENESIS_HASH, PORTS } from '../lib/network.mjs';

const chain = {
  chain: 'regtest',
  waystone_rules_version: 3,
  waystone_drafts: { wayscript: 'c' },
  blocks: 400,
  bestblockhash: 'h',
  time: 1,
};

test('producer: a block per tick to the burn address, health, failures, timer', async () => {
  let now = 0;
  let fail = false;
  const calls = [];
  const rpc = async (method, params) => {
    calls.push([method, params]);
    if (fail) throw new Error('node down');
    if (method === 'getblockhash') return genesis;
    return method === 'generatetoaddress' ? ['hash1'] : { ...chain, blocks: 101 };
  };
  let genesis = GENESIS_HASH;
  const logs = [];
  const producer = createProducer({
    rpc,
    address: 'burn',
    intervalMs: 30_000,
    log: (m) => logs.push(m),
    now: () => now,
  });
  assert.equal(producer.health().ok, true);
  now = 100_000;
  assert.equal(producer.health().ok, false); // late: no block in three intervals
  await producer.tick();
  assert.deepEqual(calls[0], ['getblockchaininfo', undefined]);
  assert.deepEqual(calls[1], ['getblockhash', [0]]);
  assert.deepEqual(calls[2], ['generatetoaddress', [1, 'burn']]);
  assert.equal(calls.length, 3);
  assert.deepEqual(
    (({ ok, blocks, lastHash, lastHeight, intervalS }) => ({ ok, blocks, lastHash, lastHeight, intervalS }))(
      producer.health(),
    ),
    { ok: true, blocks: 1, lastHash: 'hash1', lastHeight: 102, intervalS: 30 },
  );
  fail = true;
  await producer.tick();
  assert.equal(producer.health().ok, false);
  assert.equal(producer.health().lastError, 'node down');
  assert.ok(logs.some((m) => /block 102 hash1/.test(m)) && logs.some((m) => /node down/.test(m)));
  fail = false;
  // a node of another network: nothing is mined, the health names the difference
  genesis = '0'.repeat(64);
  calls.length = 0;
  await producer.tick();
  assert.deepEqual(
    calls.map(([method]) => method),
    ['getblockchaininfo', 'getblockhash'],
  );
  assert.match(producer.health().lastError, /^wrong node: genesis 0{64} instead of 4afd0e63/);
  genesis = GENESIS_HASH;
  const timed = createProducer({ rpc, address: 'burn', intervalMs: 20 });
  timed.start();
  await new Promise((resolve) => setTimeout(resolve, 120));
  timed.stop();
  assert.ok(timed.health().blocks >= 1);
  const off = createProducer({ rpc, address: 'burn', intervalMs: 0 });
  off.start();
  off.stop();
  assert.equal(off.health().ok, true);
  const server = createProducerServer(producer);
  const port = await listenLoopback(server, 0);
  const health = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal((await health.json()).address, 'burn');
  assert.equal((await fetch(`http://127.0.0.1:${port}/other`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`, { method: 'POST' })).status, 404);
  server.close();
});

const nodeRpc =
  (info = chain) =>
  async (method) =>
    ({
      getblockchaininfo: info,
      getblockhash: GENESIS_HASH,
      getnetworkinfo: { subversion: '/Satoshi:31.3.0/', connections: 1 },
      getmempoolinfo: { size: 2 },
    })[method];
function fakeFetch(answers) {
  return async (url) => {
    const path = new URL(url).port + new URL(url).pathname;
    const answer = answers[path];
    if (answer instanceof Error) throw answer;
    return { ok: answer.status === undefined, status: answer.status ?? 200, json: async () => answer.body };
  };
}
const healthy = {
  [`${PORTS.electrs}/blocks/tip/height`]: { body: 400 },
  [`${PORTS.backend}/api/v1/backend-info`]: { body: { backend: 'esplora', version: '3.3.2' } },
  [`${PORTS.producer}/health`]: { body: { ok: true, lastHeight: 400, lastAt: 9, intervalS: 30 } },
};

test('status: every service ok; each failure makes it degraded', async () => {
  const ok = await collectStatus({ rpc: nodeRpc(), fetchImpl: fakeFetch(healthy), blockIntervalS: 30, now: () => 0 });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.tip, { height: 400, hash: 'h', time: 1 });
  assert.deepEqual(ok.network, {
    name: 'DFX test network v3',
    chain: 'regtest',
    rulesVersion: 3,
    genesis: GENESIS_HASH,
    magic: 'd7c1d9b3',
    p2pPort: 18444,
    blockIntervalS: 30,
    experimental: true,
  });
  assert.equal(ok.services.node.rulesVersion, 3);
  assert.deepEqual(ok.services.node.drafts, { wayscript: 'c' });
  assert.equal(ok.services.node.peers, 1);
  assert.equal(ok.services.backend.backend, 'esplora');
  assert.equal(ok.checkedAt, '1970-01-01T00:00:00.000Z');

  const lagging = await collectStatus({
    rpc: nodeRpc(),
    fetchImpl: fakeFetch({ ...healthy, [`${PORTS.electrs}/blocks/tip/height`]: { body: 390 } }),
    blockIntervalS: 30,
  });
  assert.equal(lagging.ok, false);
  assert.match(lagging.services.electrs.error, /electrs at 390, node at 400/);

  const wrongNode = await collectStatus({
    rpc: nodeRpc({ ...chain, waystone_rules_version: 0 }),
    fetchImpl: fakeFetch(healthy),
    blockIntervalS: 30,
  });
  assert.equal(wrongNode.tip, null);
  assert.match(wrongNode.services.node.error, /waystone_rules_version 0 instead of 3/);
  const mainChain = await collectStatus({
    rpc: nodeRpc({ ...chain, chain: 'main' }),
    fetchImpl: fakeFetch(healthy),
    blockIntervalS: 30,
  });
  assert.match(mainChain.services.node.error, /chain main/);

  const broken = await collectStatus({
    rpc: nodeRpc(),
    fetchImpl: fakeFetch({
      ...healthy,
      [`${PORTS.backend}/api/v1/backend-info`]: { status: 502 },
      [`${PORTS.electrs}/blocks/tip/height`]: new Error('connect ECONNREFUSED'),
      [`${PORTS.producer}/health`]: { body: { ok: false, lastError: 'node down' } },
    }),
    blockIntervalS: 30,
  });
  assert.match(broken.services.backend.error, /HTTP 502/);
  assert.match(broken.services.electrs.error, /ECONNREFUSED/);
  assert.deepEqual(Object.keys(broken.services), ['node', 'electrs', 'backend', 'producer']);
  assert.equal(broken.services.producer.error, 'node down');
  const late = await collectStatus({
    rpc: nodeRpc(),
    fetchImpl: fakeFetch({ ...healthy, [`${PORTS.producer}/health`]: { body: { ok: false, lastError: null } } }),
    blockIntervalS: 30,
  });
  assert.equal(late.services.producer.error, 'no block in three intervals');
});

test('status server: 200 when ok, 503 when degraded, 404 elsewhere; default fetch and clock', async () => {
  const good = createStatusServer({ rpc: nodeRpc(), fetchImpl: fakeFetch(healthy), blockIntervalS: 30 });
  const port = await listenLoopback(good, 0);
  assert.equal((await fetch(`http://127.0.0.1:${port}/status.json`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/x`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/status.json`, { method: 'POST' })).status, 404);
  good.close();
  // The real fetch against the fixed loopback ports (in a test machine nothing listens there: degraded).
  const bad = createStatusServer({ rpc: nodeRpc(), blockIntervalS: 30 });
  const badPort = await listenLoopback(bad, 0);
  const response = await fetch(`http://127.0.0.1:${badPort}/status.json`);
  assert.ok([200, 503].includes(response.status));
  assert.equal((await response.json()).services.node.ok, true);
  bad.close();
});
