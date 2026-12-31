import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createQueue } from '../lib/queue.mjs';
import {
  MAX_BODY_BYTES,
  createBucket,
  createSubmitServer,
  newSubmitToken,
  readBody,
  readSubmitToken,
} from '../lib/submit.mjs';
import { listenLoopback } from '../lib/http.mjs';
import { GENESIS_HASH } from '../lib/network.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'waystone-submit-'));
const TOKEN = 'a'.repeat(64);
const txidOf = (hex) => createHash('sha256').update(hex.replace(/^ff/, '')).digest('hex');

/** A node that decodes like decoderawtransaction: the txid ignores a leading `ff` (a "witness" of the test). */
function fakeRpc(state = {}) {
  return async (method, [hex] = []) => {
    if (method === 'getblockchaininfo') return { chain: 'regtest', waystone_rules_version: state.rules ?? 3 };
    if (method === 'getblockhash') return GENESIS_HASH;
    assert.equal(method, 'decoderawtransaction');
    if (state.down) throw Object.assign(new Error('decoderawtransaction: HTTP 500'), { code: 500 });
    if (hex.startsWith('00')) throw Object.assign(new Error('decoderawtransaction: TX decode failed'), { code: -22 });
    const vin = hex.startsWith('ee') ? [] : [{ txid: '0'.repeat(64) }];
    return {
      txid: txidOf(hex),
      hash: createHash('sha256').update(hex).digest('hex'),
      ...(hex.startsWith('dd') ? {} : { vin }),
    };
  };
}

async function start(options = {}) {
  const queue = options.queue ?? createQueue({ dir: tmp(), max: options.max ?? 100 });
  const state = {};
  const logs = [];
  const server = createSubmitServer({
    queue,
    rpc: fakeRpc(state),
    token: TOKEN,
    log: (m) => logs.push(m),
    ...options.server,
  });
  const port = await listenLoopback(server, 0);
  const call = async (method, path, { body, auth = TOKEN, headers = {} } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers },
      body,
    });
    return { status: response.status, headers: response.headers, json: await response.json() };
  };
  return { server, queue, state, logs, call, port };
}

test('token: 64 hex characters, read from its file; anything else refused', () => {
  assert.match(newSubmitToken(), /^[0-9a-f]{64}$/);
  assert.equal(
    newSubmitToken(() => Buffer.alloc(32, 1)),
    '01'.repeat(32),
  );
  const dir = tmp();
  writeFileSync(join(dir, 't'), `${TOKEN}\n`);
  assert.equal(readSubmitToken(join(dir, 't')), TOKEN);
  writeFileSync(join(dir, 'bad'), 'secret');
  assert.throws(() => readSubmitToken(join(dir, 'bad')), /not a submission token/);
});

test('bucket: burst, then the wait in seconds, refilled over time', () => {
  let now = 0;
  const bucket = createBucket({ ratePerS: 1, burst: 2, now: () => now });
  assert.equal(bucket.take(), 0);
  assert.equal(bucket.take(), 0);
  assert.equal(bucket.take(), 1);
  now = 500;
  assert.equal(bucket.take(), 1); // half a token: still at least 1 s
  now = 1000;
  assert.equal(bucket.take(), 0);
  const slow = createBucket({ ratePerS: 0.25, burst: 1, now: () => 0 });
  assert.equal(slow.take(), 0);
  assert.equal(slow.take(), 4);
  assert.equal(createBucket({ ratePerS: 1, burst: 1 }).take(), 0);
});

test('readBody: a request that breaks off answers null', async () => {
  const req = new EventEmitter();
  req.headers = {};
  const pending = readBody(req, 10);
  req.emit('error', new Error('aborted'));
  assert.equal(await pending, null);
});

test('routes, methods and the bearer token', async () => {
  const { server, call } = await start();
  assert.equal((await call('GET', '/')).status, 404);
  assert.equal((await call('POST', '/v1/submitx')).status, 404);
  assert.equal((await call('GET', '/v1/submit/a/b')).status, 404);
  const wrongMethod = await call('GET', '/v1/submit');
  assert.deepEqual([wrongMethod.status, wrongMethod.headers.get('allow')], [405, 'POST']);
  const wrongMethod2 = await call('POST', `/v1/submit/${'0'.repeat(64)}`);
  assert.deepEqual([wrongMethod2.status, wrongMethod2.headers.get('allow')], [405, 'GET']);
  const none = await call('POST', '/v1/submit', { auth: null, body: '{"hex":"ab"}' });
  assert.deepEqual(
    [none.status, none.headers.get('www-authenticate'), none.json],
    [401, 'Bearer', { error: 'unauthorized' }],
  );
  assert.equal((await call('POST', '/v1/submit', { auth: 'b'.repeat(64), body: '{"hex":"ab"}' })).status, 401);
  assert.equal((await call('GET', `/v1/submit/${'0'.repeat(64)}`, { auth: 'short' })).status, 401);
  assert.equal(
    (await call('GET', `/v1/submit/${'0'.repeat(64)}`, { headers: { authorization: 'Basic x' } })).status,
    401,
  );
  server.close();
});

test('POST: queued once per txid (also with another witness), validation, bounds', async () => {
  const { server, call, queue, state, logs } = await start({
    max: 2,
    server: { rate: { ratePerS: 1000, burst: 1000 } },
  });
  const first = await call('POST', '/v1/submit?x=1', { body: JSON.stringify({ hex: 'abcd' }) });
  assert.equal(first.status, 202);
  assert.deepEqual(Object.keys(first.json), ['txid', 'wtxid', 'status', 'submittedAt']);
  assert.equal(first.json.txid, txidOf('abcd'));
  assert.equal(first.json.status, 'queued');
  assert.equal(queue.get(first.json.txid).hex, 'abcd');
  assert.ok(logs.some((m) => m === `submit: queued ${first.json.txid}`));
  // the same txid again, also with another witness and in upper case: its record, never a second entry
  for (const hex of ['abcd', 'ffabcd', 'ABCD']) {
    const again = await call('POST', '/v1/submit', { body: JSON.stringify({ hex }) });
    assert.equal(again.status, 200, hex);
    assert.equal(again.json.wtxid, first.json.wtxid);
    assert.equal(again.json.status, 'queued');
    assert.equal(again.json.blockhash, null);
  }
  assert.deepEqual(queue.counts(), { queued: 1, isolating: 0, mined: 0, rejected: 0 });
  // validation
  const bad = async (body) => (await call('POST', '/v1/submit', { body })).json.error;
  assert.equal(await bad('{'), 'invalid-json');
  assert.equal(await bad('null'), 'invalid-json');
  assert.equal(await bad('[]'), 'invalid-json');
  assert.equal(await bad('"ab"'), 'invalid-json');
  assert.equal(await bad('{"hex":"ab","x":1}'), 'invalid-json');
  assert.equal(await bad('{}'), 'invalid-json');
  assert.equal(await bad('{"hex":1}'), 'invalid-hex');
  assert.equal(await bad('{"hex":""}'), 'invalid-hex');
  assert.equal(await bad('{"hex":"abc"}'), 'invalid-hex');
  assert.equal(await bad('{"hex":"zz"}'), 'invalid-hex');
  assert.equal(await bad('{"hex":"aB"}'), 'invalid-hex');
  const notTx = await call('POST', '/v1/submit', { body: '{"hex":"0011"}' });
  assert.deepEqual([notTx.status, notTx.json.error], [400, 'not-a-transaction']);
  assert.match(notTx.json.reason, /TX decode failed/);
  // 64 hex characters: generateblock would take it as a mempool txid; refused before the node sees it
  const zeroInputs = '01000000000100000000000000000d6a0b68656c6c6f20776f726c6400000000';
  assert.equal(zeroInputs.length, 64);
  const ambiguous = await call('POST', '/v1/submit', { body: JSON.stringify({ hex: zeroInputs }) });
  assert.deepEqual(
    [ambiguous.status, ambiguous.json],
    [400, { error: 'not-a-transaction', reason: 'a 32-byte transaction is not accepted' }],
  );
  // no inputs (or no vin at all): refused
  for (const hex of ['ee11', 'dd11']) {
    const none = await call('POST', '/v1/submit', { body: JSON.stringify({ hex }) });
    assert.deepEqual([none.status, none.json.reason], [400, 'a transaction without inputs is not accepted'], hex);
  }
  assert.equal(queue.get(txidOf('ee11')), undefined);
  state.down = true;
  const down = await call('POST', '/v1/submit', { body: '{"hex":"1122"}' });
  assert.deepEqual([down.status, down.json], [503, { error: 'node-unavailable' }]);
  state.down = false;
  // a node of another network takes nothing into the queue
  state.rules = 0;
  const wrong = await call('POST', '/v1/submit', { body: '{"hex":"1122"}' });
  assert.deepEqual(
    [wrong.status, wrong.json],
    [503, { error: 'node-unavailable', reason: 'wrong node: waystone_rules_version 0 instead of 3' }],
  );
  state.rules = 3;
  // queue bound: 2 waiting at most; 429 with Retry-After of one interval
  assert.equal((await call('POST', '/v1/submit', { body: '{"hex":"1122"}' })).status, 202);
  const full = await call('POST', '/v1/submit', { body: '{"hex":"3344"}' });
  assert.deepEqual([full.status, full.headers.get('retry-after'), full.json], [429, '30', { error: 'queue-full' }]);
  // a known txid still answers while the queue is full
  assert.equal((await call('POST', '/v1/submit', { body: '{"hex":"1122"}' })).status, 200);
  server.close();
});

test('POST: body above 100 kB is 413 (declared or streamed)', async () => {
  const { server, call, port } = await start();
  assert.equal(MAX_BODY_BYTES, 102_400);
  const big = JSON.stringify({ hex: 'ab'.repeat(51_200) });
  const declared = await call('POST', '/v1/submit', { body: big });
  assert.deepEqual([declared.status, declared.json], [413, { error: 'too-large' }]);
  // streamed without Content-Length (chunked)
  const status = await new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/v1/submit',
        headers: { authorization: `Bearer ${TOKEN}`, 'transfer-encoding': 'chunked' },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on('error', reject);
    req.write(big.slice(0, 60_000));
    req.end(big.slice(60_000));
  });
  assert.equal(status, 413);
  // just at the limit is read
  const exact = `{"hex":"${'ab'.repeat((MAX_BODY_BYTES - 11) / 2)}"}`;
  assert.equal(Buffer.byteLength(exact) <= MAX_BODY_BYTES, true);
  assert.equal((await call('POST', '/v1/submit', { body: exact })).status, 202);
  server.close();
});

test('GET: the record, 404 unknown, 400 malformed; rate limits per token answer 429 with Retry-After', async () => {
  let now = 0;
  const { server, call, queue } = await start({
    server: { rate: { ratePerS: 1, burst: 2 }, readRate: { ratePerS: 1, burst: 2 }, now: () => now },
  });
  const posted = await call('POST', '/v1/submit', { body: '{"hex":"abcd"}' });
  queue.markMined([queue.get(posted.json.txid)], 'blockhash', 7);
  const got = await call('GET', `/v1/submit/${posted.json.txid.toUpperCase()}`);
  assert.equal(got.status, 200);
  assert.deepEqual((({ status, blockhash, height, reason }) => ({ status, blockhash, height, reason }))(got.json), {
    status: 'mined',
    blockhash: 'blockhash',
    height: 7,
    reason: null,
  });
  assert.equal('hex' in got.json, false);
  assert.deepEqual(await call('GET', `/v1/submit/${'0'.repeat(64)}`).then((r) => [r.status, r.json]), [
    404,
    { error: 'not-found' },
  ]);
  const limited = await call('GET', '/v1/submit/xyz');
  assert.deepEqual([limited.status, limited.headers.get('retry-after')], [429, '1']);
  now = 1000;
  assert.deepEqual(await call('GET', '/v1/submit/xyz').then((r) => [r.status, r.json]), [
    400,
    { error: 'invalid-txid' },
  ]);
  // POST: burst 2 (refilled to 2 after one second), then 429
  assert.equal((await call('POST', '/v1/submit', { body: '{"hex":"abcd"}' })).status, 200);
  assert.equal((await call('POST', '/v1/submit', { body: '{"hex":"abcd"}' })).status, 200);
  const rate = await call('POST', '/v1/submit', { body: '{"hex":"abcd"}' });
  assert.deepEqual([rate.status, rate.json, rate.headers.get('retry-after')], [429, { error: 'rate-limited' }, '1']);
  server.close();
});

test('defaults: log, rates and interval', async () => {
  const queue = createQueue({ dir: tmp() });
  const server = createSubmitServer({ queue, rpc: fakeRpc(), token: TOKEN });
  const port = await listenLoopback(server, 0);
  const post = () =>
    fetch(`http://127.0.0.1:${port}/v1/submit`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
      body: '{"hex":"abcd"}',
    });
  const statuses = [];
  for (let i = 0; i < 11; i++) statuses.push((await post()).status);
  assert.deepEqual(statuses, [202, ...Array(9).fill(200), 429]);
  server.close();
});

test('key type 0x43: an 8-input triple spend of the shared known-answer file fits the body limit, queue and batch', async () => {
  const kat = JSON.parse(
    readFileSync(new URL('../../fixtures/spends.json', import.meta.url), 'utf8'),
  );
  const eight = kat.spends.find((spend) => spend.inputs === 8);
  const body = JSON.stringify({ hex: eight.signedTx });
  // 49,466 bytes of transaction, 98,942 bytes of body: below MAX_BODY_BYTES; a ninth input would not fit.
  assert.equal(eight.signedTxBytes, 49_466);
  assert.equal(Buffer.byteLength(body), 98_942);
  assert.ok(Buffer.byteLength(body) <= MAX_BODY_BYTES);
  assert.ok(Buffer.byteLength(body) + 2 * 6171 > MAX_BODY_BYTES);
  const { server, call, queue } = await start({ server: { rate: { ratePerS: 1000, burst: 1000 } } });
  const posted = await call('POST', '/v1/submit', { body });
  assert.equal(posted.status, 202);
  assert.equal(queue.get(posted.json.txid).hex, eight.signedTx);
  // The producer's batch takes it within DEFAULT_BLOCK_LIMITS (25 transactions, 400,000 bytes).
  const batch = queue.nextBatch({ maxTxs: 25, maxBytes: 400_000 });
  assert.deepEqual(
    batch.entries.map((entry) => entry.hex),
    [eight.signedTx],
  );
  server.close();
});
