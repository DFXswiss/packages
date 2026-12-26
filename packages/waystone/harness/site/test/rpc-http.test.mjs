import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { RpcError, createRpc, loopbackUrl, newRpcLogin } from '../lib/rpc.mjs';
import { listenLoopback, sendJson } from '../lib/http.mjs';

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
  const login = newRpcLogin('producer', random);
  const [user, rest] = login.rpcauth.split(':');
  const [salt, hash] = rest.split('$');
  assert.equal(user, 'producer');
  assert.equal(login.password.length, 64);
  assert.equal(salt.length, 32);
  assert.equal(hash, createHmac('sha256', salt).update(login.password).digest('hex'));
  assert.notEqual(newRpcLogin('x').password, newRpcLogin('x').password);
});

test('http: JSON answers and a loopback listener', async () => {
  const server = createServer((req, res) => sendJson(res, 418, { a: 1 }));
  const port = await listenLoopback(server, 0);
  assert.equal(server.address().address, '127.0.0.1');
  const response = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(response.status, 418);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(await response.json(), { a: 1 });
  await assert.rejects(listenLoopback(createServer(), port), /EADDRINUSE/);
  server.close();
});
