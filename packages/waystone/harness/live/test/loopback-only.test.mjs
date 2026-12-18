// node:test of lib/loopback-only.cjs: every TCP listen call ends on 127.0.0.1; a Unix socket passes unchanged.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import net from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const PRELOAD = fileURLToPath(new URL('../lib/loopback-only.cjs', import.meta.url));
const require = createRequire(import.meta.url);
process.env.WAYSTONE_LOOPBACK_ONLY_TEST = '1';
const { LOOPBACK, install, loopbackArgs } = require(PRELOAD);

const cb = () => undefined;

test('loopbackArgs adds or replaces the host of a port', () => {
  assert.deepEqual(loopbackArgs([3000]), { args: [3000, LOOPBACK], replaced: undefined });
  assert.deepEqual(loopbackArgs(['3000', cb]), { args: ['3000', LOOPBACK, cb], replaced: undefined });
  assert.deepEqual(loopbackArgs([3000, 511, cb]), { args: [3000, LOOPBACK, 511, cb], replaced: undefined });
  assert.deepEqual(loopbackArgs([3000, '0.0.0.0', cb]), { args: [3000, LOOPBACK, cb], replaced: '0.0.0.0' });
  assert.deepEqual(loopbackArgs([3000, '::', cb]), { args: [3000, LOOPBACK, cb], replaced: '::' });
  assert.deepEqual(loopbackArgs([3000, 'localhost']), { args: [3000, 'localhost'], replaced: undefined });
  assert.deepEqual(loopbackArgs([3000, '::1']), { args: [3000, '::1'], replaced: undefined });
});

test('loopbackArgs handles the options form', () => {
  assert.deepEqual(loopbackArgs([{ port: 1 }, cb]), { args: [{ port: 1, host: LOOPBACK }, cb], replaced: undefined });
  assert.deepEqual(loopbackArgs([{ port: 1, host: '0.0.0.0' }]), {
    args: [{ port: 1, host: LOOPBACK }],
    replaced: '0.0.0.0',
  });
  assert.deepEqual(loopbackArgs([{ port: 1, host: '127.0.0.1' }]), {
    args: [{ port: 1, host: '127.0.0.1' }],
    replaced: undefined,
  });
  const socket = [{ path: '/tmp/x.sock' }];
  assert.equal(loopbackArgs(socket).args, socket);
  const portless = [{ backlog: 5 }];
  assert.equal(loopbackArgs(portless).args, portless);
});

test('loopbackArgs leaves a path, a handle and no argument alone', () => {
  for (const args of [['/tmp/x.sock'], [null], [], [{ fd: 3 }]]) assert.equal(loopbackArgs(args).args, args);
});

test('install binds a real server to 127.0.0.1, logs a replaced host and installs once', async () => {
  const lines = [];
  const original = install((line) => lines.push(line));
  try {
    assert.equal(install(), net.Server.prototype.listen); // second call: already installed
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
    assert.equal(server.address().address, LOOPBACK);
    await new Promise((resolve) => server.close(resolve));
    const quiet = net.createServer();
    await new Promise((resolve) => quiet.listen(0, resolve));
    assert.equal(quiet.address().address, LOOPBACK);
    await new Promise((resolve) => quiet.close(resolve));
    assert.deepEqual(lines, ['loopback-only: listen on 0.0.0.0 replaced by 127.0.0.1']);
  } finally {
    net.Server.prototype.listen = original;
  }
});

test('the default logger writes to stderr', async () => {
  const original = install();
  const written = [];
  const write = process.stderr.write;
  process.stderr.write = (text) => written.push(text);
  try {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '::', resolve));
    await new Promise((resolve) => server.close(resolve));
  } finally {
    process.stderr.write = write;
    net.Server.prototype.listen = original;
  }
  assert.deepEqual(written, ['loopback-only: listen on :: replaced by 127.0.0.1\n']);
});

test('loaded without the test flag it installs itself', () => {
  const original = net.Server.prototype.listen;
  delete process.env.WAYSTONE_LOOPBACK_ONLY_TEST;
  delete require.cache[PRELOAD];
  try {
    require(PRELOAD);
    assert.equal(net.Server.prototype.listen.loopbackOnly, true);
  } finally {
    net.Server.prototype.listen = original;
    process.env.WAYSTONE_LOOPBACK_ONLY_TEST = '1';
  }
});

test('as a preload (node -r) an http server on all interfaces ends on loopback', () => {
  const program =
    "const s = require('http').createServer(); s.listen(0, () => { console.log(s.address().address); s.close(); });";
  const out = execFileSync(process.execPath, ['-r', PRELOAD, '-e', program], {
    encoding: 'utf8',
    env: { ...process.env, WAYSTONE_LOOPBACK_ONLY_TEST: '' },
  });
  assert.equal(out.trim(), LOOPBACK);
});
