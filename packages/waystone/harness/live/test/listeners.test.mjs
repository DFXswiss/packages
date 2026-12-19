// node:test of lib/listeners.mjs: `ss -ltnpH` output, loopback only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  GUARDED,
  checkListeners,
  checkMachine,
  isGuarded,
  isLoopback,
  main,
  parseAddress,
  parseMachine,
  parseSs,
} from '../lib/listeners.mjs';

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

// `ss -tulnpH` of a machine: the distro nginx's default site on 0.0.0.0:80 and [::]:80 (the defect this mode catches),
// the harness's services on loopback, sshd and the platform's guest agent, a kernel socket without a process.
const MACHINE = `tcp   LISTEN 0      511          0.0.0.0:80         0.0.0.0:*    users:(("nginx",pid=201,fd=6),("nginx",pid=202,fd=6))
tcp   LISTEN 0      511             [::]:80            [::]:*    users:(("nginx",pid=201,fd=7))
tcp   LISTEN 0      511        127.0.0.1:4080       0.0.0.0:*    users:(("nginx",pid=203,fd=6))
tcp   LISTEN 0      128        127.0.0.1:18443      0.0.0.0:*    users:(("bitcoind",pid=204,fd=11))
tcp   LISTEN 0      4096       127.0.0.1:55432      0.0.0.0:*    users:(("docker-proxy",pid=205,fd=7))
tcp   LISTEN 0      128          0.0.0.0:22         0.0.0.0:*    users:(("sshd",pid=206,fd=3))
tcp   LISTEN 0      4096       127.0.0.1:41883      0.0.0.0:*    users:(("guest-agent",pid=207,fd=9))
tcp   LISTEN 0      511                *:3100               *:*    users:(("node-MainThread",pid=211,fd=21))
tcp   LISTEN 0      511        127.0.0.1:3000       0.0.0.0:*    users:(("node-MainThread",pid=212,fd=20))
tcp   LISTEN 0      5            0.0.0.0:9000       0.0.0.0:*    users:(("nodemon",pid=213,fd=3))
udp   UNCONN 0      0      127.0.0.53%lo:53         0.0.0.0:*    users:(("systemd-resolve",pid=208,fd=13))
udp   UNCONN 0      0            0.0.0.0:5353       0.0.0.0:*    users:(("chrome",pid=209,fd=40))
udp   UNCONN 0      0            0.0.0.0:68         0.0.0.0:*
tcp   ESTAB  0      0          127.0.0.1:3000     127.0.0.1:5000 users:(("node",pid=210,fd=30))
udp   ESTAB  0      0          10.0.0.5:4000      10.0.0.1:53    users:(("node",pid=210,fd=31))
tcp   LISTEN 0      5      garbage x y z
tcp   LISTEN 0
`;

test('parseMachine keeps TCP listeners and unconnected UDP sockets with their process names and pids', () => {
  const sockets = parseMachine(MACHINE);
  assert.equal(sockets.length, 13);
  assert.deepEqual(sockets[0], { protocol: 'tcp', host: '0.0.0.0', port: 80, names: ['nginx'], pids: [201, 202] });
  assert.deepEqual(sockets[1], { protocol: 'tcp', host: '::', port: 80, names: ['nginx'], pids: [201] });
  assert.deepEqual(sockets[12], { protocol: 'udp', host: '0.0.0.0', port: 68, names: [], pids: [] });
});

test('checkMachine fails on any non-loopback socket of a guarded program, whoever runs it; others are info', () => {
  const result = checkMachine(MACHINE);
  assert.deepEqual(
    result.violations.map((s) => `${s.protocol} ${s.host}:${s.port} ${s.names}`),
    ['tcp 0.0.0.0:80 nginx', 'tcp :::80 nginx', 'tcp 0.0.0.0:3100 node-MainThread', 'udp 0.0.0.0:5353 chrome'],
  );
  assert.deepEqual(
    result.guarded.map((s) => s.port),
    [80, 80, 4080, 18443, 55432, 3100, 3000, 5353],
  );
  assert.deepEqual(
    result.info.map((s) => s.port),
    [22, 41883, 9000, 53, 68],
  );
  for (const name of ['nginx', 'bitcoind', 'electrs', 'node', 'postgres', 'chrome']) assert.ok(GUARDED.includes(name));
  // Node.js shows its main thread's name; another program whose name only begins with a guarded one is not guarded.
  for (const name of ['node', 'node-MainThread', 'chromium-browse', 'nginx']) assert.equal(isGuarded(name), true, name);
  for (const name of ['nodemon', 'sshd', 'nginxfoo', 'guest-agent']) assert.equal(isGuarded(name), false, name);
  const loopbackOnly = MACHINE.split('\n')
    .filter((line) => !/0\.0\.0\.0:(80|5353) |\[::\]:80 |\*:3100 /.test(line))
    .join('\n');
  assert.deepEqual(checkMachine(loopbackOnly).violations, []);
});

test('main --machine reports every socket and fails on the distro nginx on 0.0.0.0:80', () => {
  const lines = [];
  assert.equal(
    main(['--machine'], MACHINE, (line) => lines.push(line)),
    1,
  );
  assert.equal(lines[0], 'FAIL tcp 0.0.0.0:80 nginx');
  assert.ok(lines.includes('ok   tcp 127.0.0.1:4080 nginx'));
  assert.ok(lines.includes('info tcp 0.0.0.0:22 sshd'));
  assert.ok(lines.includes('info udp 0.0.0.0:68 (no process)'));
  lines.length = 0;
  const ok = 'udp UNCONN 0 0 127.0.0.1:* 0.0.0.0:* users:(("node",pid=1,fd=3))\n';
  assert.equal(
    main(['--machine'], ok, (line) => lines.push(line)),
    0,
  );
  assert.deepEqual(lines, ['ok   udp 127.0.0.1:* node']);
});

test('the script reads ss output on stdin', () => {
  const machine = execFileSync(
    process.execPath,
    [fileURLToPath(new URL('../lib/listeners.mjs', import.meta.url)), '--machine'],
    { input: 'tcp LISTEN 0 511 127.0.0.1:4080 0.0.0.0:* users:(("nginx",pid=1,fd=6))\n', encoding: 'utf8' },
  );
  assert.equal(machine.trim(), 'ok   tcp 127.0.0.1:4080 nginx');
  const script = fileURLToPath(new URL('../lib/listeners.mjs', import.meta.url));
  const out = execFileSync(process.execPath, [script, '3001'], { input: SS, encoding: 'utf8' });
  assert.equal(out.trim(), 'ok   127.0.0.1:3001');
  assert.throws(() => execFileSync(process.execPath, [script, '3100'], { input: SS, stdio: 'pipe' }));
});
