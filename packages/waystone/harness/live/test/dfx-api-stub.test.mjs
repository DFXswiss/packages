// node:test of lib/dfx-api-stub.mjs: CORS around front-api's local backend, on 127.0.0.1 only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { corsHeaders, createCorsStub, localBackendHandler, main } from '../lib/dfx-api-stub.mjs';

const SCRIPT = fileURLToPath(new URL('../lib/dfx-api-stub.mjs', import.meta.url));

// A stand-in of front-api's scripts/local-backend.js: its JSON answers set `access-control-allow-origin: *`.
const BACKEND = `'use strict';
const http = require('http');
function createLocalBackend() {
  return http.createServer((req, res) => {
    if (req.url === '/bare') { res.writeHead(204); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(JSON.stringify({ path: req.url }));
  });
}
module.exports = { createLocalBackend };
`;
const backendFile = join(mkdtempSync(join(tmpdir(), 'waystone-dfx-stub-')), 'local-backend.js');
writeFileSync(backendFile, BACKEND);

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test('corsHeaders: the origin of the request, and on a preflight its methods and headers', () => {
  assert.deepEqual(corsHeaders({ method: 'GET', headers: {} }), { 'access-control-allow-origin': '*', vary: 'Origin' });
  const preflight = corsHeaders({
    method: 'OPTIONS',
    headers: { origin: 'http://localhost:3001', 'access-control-request-headers': 'authorization' },
  });
  assert.equal(preflight['access-control-allow-origin'], 'http://localhost:3001');
  assert.equal(preflight['access-control-allow-headers'], 'authorization');
  assert.match(preflight['access-control-allow-methods'], /GET.*OPTIONS/);
  assert.equal(
    corsHeaders({ method: 'OPTIONS', headers: {} })['access-control-allow-headers'],
    'authorization, content-type',
  );
});

test('createCorsStub answers the preflight itself and passes every other request with the origin of the request', async () => {
  const handler = localBackendHandler(backendFile);
  const stub = createCorsStub(handler);
  const origin = await listen(stub);
  try {
    const preflight = await fetch(`${origin}/v1/country`, {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:3001', 'access-control-request-headers': 'authorization,content-type' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-headers'), 'authorization,content-type');
    const answer = await fetch(`${origin}/v1/country`, { headers: { origin: 'http://localhost:3001' } });
    assert.equal(answer.headers.get('access-control-allow-origin'), 'http://localhost:3001');
    assert.deepEqual(await answer.json(), { path: '/v1/country' });
    const bare = await fetch(`${origin}/bare`);
    assert.equal(bare.status, 204);
    assert.equal(bare.headers.get('access-control-allow-origin'), '*');
  } finally {
    stub.close();
  }
});

test('localBackendHandler takes the request listener of the local backend', () => {
  const listener = () => undefined;
  const load = () => ({ createLocalBackend: () => createServer(listener) });
  assert.equal(localBackendHandler('any.js', load), listener);
});

test('main refuses missing arguments', () => {
  assert.throws(() => main([]), /usage/);
  assert.throws(() => main([backendFile]), /usage/);
  assert.throws(() => main([backendFile, 'x']), /usage/);
});

test('the script serves on 127.0.0.1 and ends normally on SIGTERM', async () => {
  const child = spawn(process.execPath, [SCRIPT, backendFile, '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    const line = await new Promise((resolve) => child.stdout.once('data', (data) => resolve(String(data))));
    const match = /^DFX API stand-in on (http:\/\/127\.0\.0\.1:\d+)\//.exec(line);
    assert.ok(match, line);
    assert.deepEqual(await (await fetch(`${match[1]}/v1/fiat`)).json(), { path: '/v1/fiat' });
  } finally {
    child.kill('SIGTERM');
  }
  assert.deepEqual(await exited, { code: 0, signal: null });
});
