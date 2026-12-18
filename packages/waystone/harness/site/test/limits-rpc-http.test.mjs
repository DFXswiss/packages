import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, request } from 'node:http';
import { createLimiter } from '../lib/limits.mjs';
import { RpcError, createRpc, loopbackUrl, newRpcLogin } from '../lib/rpc.mjs';
import { HttpError, clientIp, isLoopback, listenLoopback, readBody, sendJson } from '../lib/http.mjs';

test('limiter: global, then per IP, then per address; sliding windows; Retry-After', () => {
  let now = 1_000_000;
  const limiter = createLimiter({ perIp: 2, perAddress: 1, global: 3, windowMs: 10_000, now: () => now });
  assert.deepEqual(limiter.check('a', 'x'), { ok: true });
  limiter.record('a', 'x');
  assert.deepEqual(limiter.check('b', 'x'), { ok: false, reason: 'address', retryAfter: 10 });
  now += 4_000;
  limiter.record('a', 'y');
  assert.deepEqual(limiter.check('a', 'z'), { ok: false, reason: 'ip', retryAfter: 6 });
  limiter.record('b', 'z');
  assert.deepEqual(limiter.check('c', 'w'), { ok: false, reason: 'global', retryAfter: 6 });
  assert.deepEqual(limiter.size(), { ips: 2, addresses: 3, global: 3 });
  now += 6_000; // the first claim leaves the window
  assert.deepEqual(limiter.check('c', 'w'), { ok: true });
  assert.deepEqual(limiter.size(), { ips: 2, addresses: 2, global: 2 });
  now += 9_999.5;
  limiter.record('d', 'v');
  limiter.record('d', 'u');
  limiter.record('d', 't');
  assert.equal(limiter.check('e', 's').retryAfter >= 1, true);
  now += 20_000;
  assert.deepEqual(limiter.check('e', 's'), { ok: true });
  assert.deepEqual(limiter.size(), { ips: 0, addresses: 0, global: 0 });
  const defaults = createLimiter({ perIp: 1, perAddress: 1, global: 1 });
  defaults.record('a', 'b');
  assert.equal(defaults.check('a', 'b').retryAfter, 3600);
});

test('rpc: loopback only, results, node errors, non-JSON answers', async () => {
  assert.throws(() => loopbackUrl('http://10.0.0.1:18443/'), /not a loopback/);
  assert.throws(() => loopbackUrl('https://127.0.0.1:18443/'), /not a loopback/);
  assert.throws(() => loopbackUrl('http://127.0.0.1/'), /not a loopback/);
  assert.equal(loopbackUrl('http://127.0.0.1:18443'), 'http://127.0.0.1:18443/');
  const seen = [];
  const answers = [
    { status: 200, text: JSON.stringify({ result: 7, error: null }) },
    { status: 500, text: JSON.stringify({ result: null, error: { code: -5, message: 'nope' } }) },
    { status: 403, text: 'Forbidden' },
  ];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    const answer = answers.shift();
    return { status: answer.status, text: async () => answer.text };
  };
  const rpc = createRpc({ url: 'http://127.0.0.1:1/', user: 'u', password: 'p', fetchImpl });
  assert.equal(await rpc('getblockcount'), 7);
  assert.equal(seen[0].init.headers.authorization, `Basic ${Buffer.from('u:p').toString('base64')}`);
  assert.deepEqual(JSON.parse(seen[0].init.body).params, []);
  await assert.rejects(
    rpc('x', [1]),
    (error) => error instanceof RpcError && error.code === -5 && /x: nope/.test(error.message),
  );
  await assert.rejects(rpc('y'), (error) => error.code === 403 && /HTTP 403/.test(error.message));
  const server = createServer((req, res) => {
    res.end(JSON.stringify({ result: 'real', error: null }));
  });
  const port = await listenLoopback(server, 0);
  assert.equal(await createRpc({ url: `http://127.0.0.1:${port}/`, user: 'a', password: 'b' })('z'), 'real');
  server.close();
});

test('newRpcLogin: the rpcauth line of Core (HMAC-SHA256 of the password, keyed with the salt)', () => {
  let n = 0;
  const random = (size) => Uint8Array.from({ length: size }, () => n++ & 0xff);
  const login = newRpcLogin('faucet', random);
  const [user, rest] = login.rpcauth.split(':');
  const [salt, hash] = rest.split('$');
  assert.equal(user, 'faucet');
  assert.equal(login.password.length, 64);
  assert.equal(salt.length, 32);
  assert.equal(hash, createHmac('sha256', salt).update(login.password).digest('hex'));
  assert.notEqual(newRpcLogin('x').password, newRpcLogin('x').password);
});

function serve(handler) {
  const server = createServer(handler);
  return listenLoopback(server, 0).then((port) => ({ server, port }));
}
function send(port, { method = 'POST', headers = {}, body, localAddress } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, headers, localAddress }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('http: bounded bodies, JSON answers, client address, loopback listener', async () => {
  const { server, port } = await serve(async (req, res) => {
    try {
      const body = await readBody(req, 10);
      sendJson(res, 200, { body, ip: clientIp(req) }, { 'x-extra': '1' });
    } catch (error) {
      sendJson(res, error.status, error.body);
    }
  });
  const ok = await send(port, { body: 'hello', headers: { 'x-real-ip': '203.0.113.9' } });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.text), { body: 'hello', ip: '203.0.113.9' });
  assert.equal(ok.headers['x-extra'], '1');
  assert.equal(ok.headers['cache-control'], 'no-store');
  const announced = await send(port, { body: 'x'.repeat(11) });
  assert.equal(announced.status, 413);
  assert.deepEqual(JSON.parse(announced.text), { error: 'request-too-large', maxBytes: 10 });
  const streamed = await send(port, { headers: { 'transfer-encoding': 'chunked' }, body: 'y'.repeat(5000) }).catch(
    (error) => ({ status: 'reset', error }),
  );
  assert.ok(streamed.status === 413 || streamed.status === 'reset');
  const spoofed = await send(port, { body: '', headers: { 'x-real-ip': 'not-an-ip' } });
  assert.equal(JSON.parse(spoofed.text).ip, '127.0.0.1');
  const empty = await send(port, { method: 'GET' });
  assert.deepEqual(JSON.parse(empty.text), { body: '', ip: '127.0.0.1' });
  await assert.rejects(listenLoopback(createServer(), port), /EADDRINUSE/);
  server.close();
  assert.equal(isLoopback('::1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('127.0.0.5'), true);
  assert.equal(isLoopback('10.0.0.1'), false);
  assert.equal(isLoopback(undefined), false);
  assert.equal(clientIp({ socket: { remoteAddress: '10.0.0.1' }, headers: { 'x-real-ip': '1.2.3.4' } }), '10.0.0.1');
  const error = new HttpError(429, 'rate-limited', { retryAfter: 3 });
  assert.deepEqual(error.body, { error: 'rate-limited', retryAfter: 3 });
  assert.deepEqual(new HttpError(404, 'not-found').body, { error: 'not-found' });
});
