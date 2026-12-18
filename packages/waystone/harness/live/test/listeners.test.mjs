// node:test of lib/listeners.mjs: `ss -ltnpH` output, loopback only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkListeners, isLoopback, main, parseAddress, parseSs } from '../lib/listeners.mjs';

const SS = `LISTEN 0      511        127.0.0.1:3001       0.0.0.0:*    users:(("node",pid=101,fd=20))
LISTEN 0      4096       127.0.0.1:55432      0.0.0.0:*    users:(("docker-proxy",pid=102,fd=7))
LISTEN 0      128            [::1]:18443         [::]:*    users:(("bitcoind",pid=103,fd=11))
LISTEN 0      4096    127.0.0.53%lo:53         0.0.0.0:*    users:(("systemd-resolve",pid=104,fd=14))
LISTEN 0      128          0.0.0.0:22         0.0.0.0:*    users:(("sshd",pid=105,fd=3))
LISTEN 0      511                *:3100               *:*    users:(("node",pid=106,fd=21),("node",pid=107,fd=21))
UNCONN 0      0          127.0.0.1:323       0.0.0.0:*
LISTEN 0      5      garbage
LISTEN 0      5          nonsense-without-port 0.0.0.0:*
`;

test('parseAddress', () => {
  assert.deepEqual(parseAddress('127.0.0.1:80'), { host: '127.0.0.1', port: 80 });
  assert.deepEqual(parseAddress('[::1]:80'), { host: '::1', port: 80 });
  assert.deepEqual(parseAddress('*:80'), { host: '0.0.0.0', port: 80 });
  assert.deepEqual(parseAddress('127.0.0.53%lo:53'), { host: '127.0.0.53', port: 53 });
  assert.deepEqual(parseAddress('[::]:*'), { host: '::', port: undefined });
  assert.equal(parseAddress('nonsense'), undefined);
});

test('parseSs keeps only TCP listeners with their pids', () => {
  const listeners = parseSs(SS);
  assert.equal(listeners.length, 6);
  assert.deepEqual(listeners[5], { host: '0.0.0.0', port: 3100, pids: [106, 107] });
  assert.deepEqual(parseSs('LISTEN 0 5 127.0.0.1:1 0.0.0.0:*'), [{ host: '127.0.0.1', port: 1, pids: [] }]);
});

test('isLoopback', () => {
  for (const host of ['127.0.0.1', '127.0.0.53', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopback(host), true, host);
  for (const host of ['0.0.0.0', '::', '10.0.0.1', '128.0.0.1']) assert.equal(isLoopback(host), false, host);
});

test('checkListeners finds a listener on all interfaces by port or by pid, and a missing port', () => {
  const byPort = checkListeners(SS, { ports: [3001, 55432, 18443, 3100, 9999] });
  assert.deepEqual(
    byPort.violations.map((l) => l.port),
    [3100],
  );
  assert.deepEqual(byPort.missing, [9999]);
  const byPid = checkListeners(SS, { pids: [105] });
  assert.deepEqual(
    byPid.violations.map((l) => l.port),
    [22],
  );
  assert.deepEqual(checkListeners(SS), { listeners: [], violations: [], missing: [] });
});

test('main reports and sets the exit code', () => {
  const lines = [];
  assert.equal(
    main(['3001,18443'], SS, (line) => lines.push(line)),
    0,
  );
  assert.deepEqual(lines, ['ok   127.0.0.1:3001', 'ok   ::1:18443']);
  lines.length = 0;
  assert.equal(
    main(['3001,4242', '105'], SS, (line) => lines.push(line)),
    1,
  );
  assert.deepEqual(lines, ['ok   127.0.0.1:3001', 'FAIL 0.0.0.0:22', 'FAIL nothing listens on port 4242']);
  assert.equal(
    main([], SS, () => undefined),
    0,
  );
});

test('the script reads ss output on stdin', () => {
  const script = fileURLToPath(new URL('../lib/listeners.mjs', import.meta.url));
  const out = execFileSync(process.execPath, [script, '3001'], { input: SS, encoding: 'utf8' });
  assert.equal(out.trim(), 'ok   127.0.0.1:3001');
  assert.throws(() => execFileSync(process.execPath, [script, '3100'], { input: SS, stdio: 'pipe' }));
});
