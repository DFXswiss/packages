import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createFaucet, createFaucetServer, FAUCET_DEFAULTS } from '../lib/faucet.mjs';
import { createLimiter } from '../lib/limits.mjs';
import { encodeSegwitAddress } from '../lib/bech32.mjs';
import { bytesToHex, hexToBytes, p2trKey } from '../lib/tx.mjs';
import { HttpError, listenLoopback } from '../lib/http.mjs';

const key = p2trKey(hexToBytes('11'.repeat(32)), 'bcrt');
const P2MR = encodeSegwitAddress('bcrt', 2, new Uint8Array(32).fill(9));
const OTHER = encodeSegwitAddress('bcrt', 2, new Uint8Array(32).fill(8));

function fakeNode({ unspents, tip = 500, send }) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push([method, params]);
    if (method === 'scantxoutset') return { height: tip, unspents };
    if (method === 'getblockcount') return tip;
    if (method === 'sendrawtransaction') return send(params[0]);
    throw new Error(`unexpected ${method}`);
  };
  return { rpc, calls };
}
const unspent = (n, amount, height, coinbase) => ({ txid: n.repeat(64), vout: 0, amount, height, coinbase });
const limiter = () => createLimiter({ perIp: 100, perAddress: 100, global: 100 });

test('load: the faucet key coins from scantxoutset; info', async () => {
  const node = fakeNode({ unspents: [unspent('a', 25, 300, true), unspent('b', 0.5, 450)] });
  const logs = [];
  const faucet = createFaucet({ rpc: node.rpc, key, limiter: limiter(), log: (m) => logs.push(m) });
  assert.equal(await faucet.load(), 2);
  assert.deepEqual(node.calls[0], ['scantxoutset', ['start', [`raw(${bytesToHex(key.script)})`]]]);
  const info = faucet.info();
  assert.equal(info.address, key.address);
  assert.equal(info.balanceSats, '2550000000');
  assert.equal(info.limits.perIpPerHour, FAUCET_DEFAULTS.perIpPerHour);
  assert.match(logs[0], /2 coins at height 500/);
  assert.deepEqual(
    faucet.coins().map((c) => c.coinbase),
    [true, false],
  );
  const silent = createFaucet({ rpc: node.rpc, key, limiter: limiter() });
  await silent.load();
});

test('claim: validation, coin choice (confirmed and mature first, largest), change, limits, failures', async () => {
  let sent = [];
  let failure;
  const node = fakeNode({
    unspents: [
      unspent('a', 50, 450, true), // immature coinbase at tip 500: not spendable
      unspent('b', 0.001, 100), // too small
      unspent('c', 1, 100),
      unspent('d', 2, 100, true), // mature coinbase
    ],
    send: async (hex) => {
      if (failure) throw failure;
      sent.push(hex);
      return 'ok';
    },
  });
  const faucet = createFaucet({
    rpc: node.rpc,
    key,
    limiter: createLimiter({ perIp: 2, perAddress: 1, global: 4 }),
  });
  await faucet.load();
  const status = (promise) =>
    promise.then(
      () => 200,
      (error) => [error.status, error.body],
    );
  assert.deepEqual(await status(faucet.claim('ip', '{')), [400, { error: 'invalid-json' }]);
  assert.deepEqual(await status(faucet.claim('ip', '[]')), [400, { error: 'invalid-json' }]);
  assert.deepEqual(await status(faucet.claim('ip', 'null')), [400, { error: 'invalid-json' }]);
  assert.equal(
    (await status(faucet.claim('ip', '{"address":"bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"}')))[1].error,
    'invalid-address',
  );
  for (const amount of [9_999, 1_000_001, 1.5, '100000']) {
    const [code, body] = await status(faucet.claim('ip', JSON.stringify({ address: P2MR, amount })));
    assert.equal(code, 400);
    assert.equal(body.error, 'invalid-amount');
  }
  const first = await faucet.claim('ip1', JSON.stringify({ address: P2MR.toUpperCase() }));
  assert.equal(first.amountSats, FAUCET_DEFAULTS.defaultSats);
  assert.equal(first.address, P2MR);
  assert.equal(sent.length, 1);
  // The largest confirmed spendable coin (d, 2 BTC) went first; its change is unconfirmed.
  const coins = faucet.coins();
  assert.equal(
    coins.some((c) => c.txid === 'd'.repeat(64)),
    false,
  );
  assert.deepEqual(coins.at(-1), {
    txid: first.txid,
    vout: 1,
    amount: 200_000_000n - 100_000n - 1_000n,
    height: 0,
    coinbase: false,
  });
  const [code, body] = await status(faucet.claim('ip2', JSON.stringify({ address: P2MR })));
  assert.equal(code, 429);
  assert.equal(body.reason, 'address');
  assert.ok(body.retryAfter > 0);
  // Next: the confirmed coin c (1 BTC) before the larger unconfirmed change.
  await faucet.claim('ip1', JSON.stringify({ address: OTHER, amount: 50_000 }));
  assert.equal(
    faucet.coins().some((c) => c.txid === 'c'.repeat(64)),
    false,
  );
  assert.equal(
    (
      await status(faucet.claim('ip1', JSON.stringify({ address: encodeSegwitAddress('bcrt', 0, new Uint8Array(20)) })))
    )[1].reason,
    'ip',
  );
  // A coin the node no longer knows is dropped; another failure keeps it.
  failure = new Error('sendrawtransaction: bad-txns-inputs-missingorspent');
  const before = faucet.coins().length;
  const relay = await status(
    faucet.claim('ip3', JSON.stringify({ address: encodeSegwitAddress('bcrt', 1, new Uint8Array(32)) })),
  );
  assert.equal(relay[0], 502);
  assert.equal(faucet.coins().length, before - 1);
  failure = new Error('sendrawtransaction: min relay fee not met');
  const kept = await status(
    faucet.claim('ip3', JSON.stringify({ address: encodeSegwitAddress('bcrt', 1, new Uint8Array(32).fill(1)) })),
  );
  assert.equal(kept[0], 502);
  assert.equal(faucet.coins().length, before - 1);
  failure = undefined;
  sent = [];
  // Only the immature coinbase and the small coin left: the faucet is empty.
  const empty = createFaucet({
    rpc: fakeNode({ unspents: [unspent('a', 50, 450, true), unspent('b', 0.001, 100)] }).rpc,
    key,
    limiter: limiter(),
  });
  await empty.load();
  assert.deepEqual(await status(empty.claim('ip', JSON.stringify({ address: P2MR }))), [
    503,
    { error: 'faucet-empty' },
  ]);
});

test('claim: two claims at once never pick the same coin; a dust-sized change goes to the fee', async () => {
  const node = fakeNode({
    unspents: [unspent('e', 0.00101546, 100), unspent('f', 0.00101546, 100)],
    send: async () => 'ok',
  });
  const logs = [];
  const faucet = createFaucet({ rpc: node.rpc, key, limiter: limiter(), log: (m) => logs.push(m) });
  await faucet.load();
  const [a, b] = await Promise.all([
    faucet.claim('x', JSON.stringify({ address: P2MR, amount: 100_001 })),
    faucet.claim('y', JSON.stringify({ address: OTHER, amount: 100_001 })),
  ]);
  assert.notEqual(a.txid, b.txid);
  assert.equal(faucet.coins().length, 0);
  assert.ok(logs.some((m) => /paid 100001 sats/.test(m)));
  const failing = createFaucet({
    rpc: async (method) => {
      if (method === 'scantxoutset') return { height: 1, unspents: [unspent('g', 1, 1)] };
      if (method === 'getblockcount') return 200;
      throw new Error('sendrawtransaction: txn-mempool-conflict');
    },
    key,
    limiter: limiter(),
  });
  await failing.load();
  await assert.rejects(failing.claim('z', JSON.stringify({ address: P2MR })), (e) => e.status === 502);
});

function call(port, { method = 'GET', path, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('server: routes, methods, content type, size, 429 with Retry-After, internal errors', async () => {
  let mode = 'ok';
  const faucet = {
    info: () => ({ address: 'x' }),
    claim: async (ip, body) => {
      if (mode === 'limit') throw new HttpError(429, 'rate-limited', { reason: 'ip', retryAfter: 42 });
      if (mode === 'boom') throw new Error('boom');
      return { ip, body };
    },
  };
  const server = createFaucetServer(faucet);
  const port = await listenLoopback(server, 0);
  const json = { 'content-type': 'application/json' };
  assert.deepEqual((await call(port, { path: '/faucet/api/info' })).body, { address: 'x' });
  assert.deepEqual((await call(port, { path: '/faucet/api/health' })).body, { ok: true });
  assert.equal((await call(port, { method: 'POST', path: '/faucet/api/info' })).status, 405);
  assert.equal((await call(port, { path: '/faucet/api/claim' })).status, 405);
  assert.equal((await call(port, { method: 'POST', path: '/faucet/api/claim', body: '{}' })).status, 415);
  assert.equal(
    (
      await call(port, {
        method: 'POST',
        path: '/faucet/api/claim',
        headers: { 'content-type': 'text/plain' },
        body: '{}',
      })
    ).status,
    415,
  );
  const big = await call(port, { method: 'POST', path: '/faucet/api/claim', headers: json, body: 'x'.repeat(2000) });
  assert.equal(big.status, 413);
  const ok = await call(port, {
    method: 'POST',
    path: '/faucet/api/claim',
    headers: { ...json, 'x-real-ip': '127.0.0.9' },
    body: '{"a":1}',
  });
  assert.deepEqual(ok.body, { ip: '127.0.0.9', body: '{"a":1}' });
  mode = 'limit';
  const limited = await call(port, { method: 'POST', path: '/faucet/api/claim', headers: json, body: '{}' });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['retry-after'], '42');
  mode = 'boom';
  const boom = await call(port, { method: 'POST', path: '/faucet/api/claim', headers: json, body: '{}' });
  assert.deepEqual([boom.status, boom.body], [500, { error: 'internal-error' }]);
  assert.equal((await call(port, { path: '/nope' })).status, 404);
  server.close();
  const custom = createFaucetServer(faucet, { ...FAUCET_DEFAULTS, maxBodyBytes: 4 });
  const customPort = await listenLoopback(custom, 0);
  mode = 'ok';
  assert.equal(
    (await call(customPort, { method: 'POST', path: '/faucet/api/claim', headers: json, body: '{"x":1}' })).status,
    413,
  );
  custom.close();
});
