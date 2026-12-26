// node:test of lib/static-server.mjs: the app build served as the e2e frontend image serves it, on 127.0.0.1 only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStaticServer, fallbackFor, fileFor, main, TYPES } from '../lib/static-server.mjs';

const root = mkdtempSync(join(tmpdir(), 'waystone-static-'));
mkdirSync(join(root, 'static'));
writeFileSync(join(root, 'index.html'), 'INDEX');
writeFileSync(join(root, 'wallet.html'), 'WALLET');
writeFileSync(join(root, 'static', 'main.js'), 'JS');
writeFileSync(join(root, 'blob.bin'), 'BIN');

let server;
let origin;
before(async () => {
  server = await main([root, '0']);
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

const get = async (path, method = 'GET') => {
  const response = await fetch(`${origin}${path}`, { method });
  return { status: response.status, type: response.headers.get('content-type'), body: await response.text() };
};

test('binds to 127.0.0.1', () => {
  assert.equal(server.address().address, '127.0.0.1');
});

test('serves files, /wallet from wallet.html and everything else from index.html', async () => {
  assert.deepEqual(await get('/static/main.js'), { status: 200, type: TYPES['.js'], body: 'JS' });
  assert.deepEqual(await get('/blob.bin'), { status: 200, type: 'application/octet-stream', body: 'BIN' });
  assert.equal((await get('/')).body, 'INDEX');
  assert.equal((await get('/buy?x=1')).body, 'INDEX');
  assert.equal((await get('/static')).body, 'INDEX'); // a directory is no file
  assert.equal((await get('/wallet')).body, 'WALLET');
  assert.equal((await get('/wallet/waystone?lang=en')).body, 'WALLET');
  assert.equal((await get('/walletx')).body, 'INDEX');
  assert.deepEqual(await get('/wallet', 'HEAD'), { status: 200, type: TYPES['.html'], body: '' });
});

test('refuses other methods, bad escapes and paths outside the root', async () => {
  assert.equal((await get('/', 'POST')).status, 405);
  assert.equal((await get('/%E0%A4%A')).status, 400);
  assert.equal(fileFor('/srv/app', '/../etc/passwd'), undefined);
  assert.equal(fileFor('/srv/app', '/%2e%2e/etc/passwd'), undefined);
  assert.equal(fileFor('/srv/app/', '/a.js'), '/srv/app/a.js');
  assert.equal(fileFor('/srv/app', '/a.js?v=1'), '/srv/app/a.js');
});

test('answers 404 when the fallback document is missing', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'waystone-static-empty-'));
  const bare = createStaticServer(empty);
  await new Promise((resolve) => bare.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${bare.address().port}/nothing`);
    assert.equal(response.status, 404);
  } finally {
    bare.close();
    rmSync(empty, { recursive: true, force: true });
  }
});

test('fallbackFor', () => {
  assert.equal(fallbackFor('/wallet'), 'wallet.html');
  assert.equal(fallbackFor('/wallet/'), 'wallet.html');
  assert.equal(fallbackFor('/wallet?lang=en'), 'wallet.html');
  assert.equal(fallbackFor('/'), 'index.html');
});

test('main refuses missing arguments', () => {
  assert.throws(() => main([]), /usage/);
  assert.throws(() => main([root, 'http']), /usage/);
  assert.throws(() => main([root]), /usage/);
});

test('the script serves on 127.0.0.1 and ends normally on SIGTERM', async () => {
  const script = fileURLToPath(new URL('../lib/static-server.mjs', import.meta.url));
  const child = spawn(process.execPath, [script, root, '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  try {
    const line = await new Promise((resolve) => child.stdout.once('data', (data) => resolve(String(data))));
    const match = /^app on (http:\/\/127\.0\.0\.1:\d+)\//.exec(line);
    assert.ok(match, line);
    assert.equal(await (await fetch(`${match[1]}/wallet`)).text(), 'WALLET');
  } finally {
    child.kill('SIGTERM');
  }
  // Exit code 0, not a death by signal: the process wrote its coverage.
  assert.deepEqual(await exited, { code: 0, signal: null });
});
