import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkListeners,
  isLoopbackAddress,
  isSiteProgram,
  listenersReport,
  parseSs,
  SITE_PROGRAMS,
  userOfProcess,
} from '../lib/listeners.mjs';
import { main } from '../lib/cli.mjs';

// `ss -H -lntup` as a VM shows it with the defect of the combined acceptance (the distro nginx service of the Ubuntu
// package on 0.0.0.0:80 and [::]:80, as root and www-data), a Node.js server of root on *:3100, the site's own
// listeners, and unrelated ones (sshd, the platform's guest agent, a listener ss names no process for).
const SS = `
tcp   LISTEN 0      511        127.0.0.1:4080       0.0.0.0:*    users:(("nginx",pid=101,fd=6),("nginx",pid=100,fd=6))
tcp   LISTEN 0      511          0.0.0.0:80         0.0.0.0:*    users:(("nginx",pid=201,fd=6),("nginx",pid=200,fd=6))
tcp   LISTEN 0      511             [::]:80            [::]:*    users:(("nginx",pid=201,fd=7),("nginx",pid=200,fd=7))
tcp   LISTEN 0      4096       127.0.0.1:18443      0.0.0.0:*    users:(("bitcoind",pid=300,fd=11))
tcp   LISTEN 0      4096       127.0.0.1:18444      0.0.0.0:*    users:(("bitcoind",pid=300,fd=12))
tcp   LISTEN 0      128        127.0.0.1:3003       0.0.0.0:*    users:(("electrs",pid=400,fd=9))
tcp   LISTEN 0      511        127.0.0.1:8999       0.0.0.0:*    users:(("node-MainThread",pid=500,fd=20))
tcp   LISTEN 0      511            [::1]:4083          [::]:*    users:(("node",pid=600,fd=21))
tcp   LISTEN 0      511                *:3100             *:*    users:(("node-MainThread",pid=700,fd=22))
tcp   LISTEN 0      128          0.0.0.0:22         0.0.0.0:*    users:(("sshd",pid=800,fd=3))
udp   UNCONN 0      0      127.0.0.53%lo:53         0.0.0.0:*    users:(("systemd-resolve",pid=900,fd=13))
tcp   LISTEN 0      128        127.0.0.1:9999       0.0.0.0:*
tcp   LISTEN 0      128          0.0.0.0:7777       0.0.0.0:*
tcp   LISTEN 0      128             [::]:2222          [::]:*    users:(("guestagent",pid=1000,fd=7))
`;
const USERS = {
  100: 'waystone-web',
  101: 'waystone-web',
  200: 'root',
  201: 'www-data',
  300: 'waystone-explorer',
  400: 'waystone-electrs',
  500: 'waystone-mempool',
  600: 'waystone-site',
  700: 'root',
  800: 'root',
  900: 'systemd-resolve',
};
const userOf = (pid) => USERS[pid];
const without = (...pids) => SS.split('\n').filter((line) => !pids.some((pid) => line.includes(`pid=${pid},`))).join('\n');

test('parseSs: protocol, address (IPv4, IPv6, any, with interface), port, program, pid', () => {
  const rows = parseSs(SS);
  assert.equal(rows.length, 14);
  assert.deepEqual(rows[0], { proto: 'tcp', address: '127.0.0.1', port: 4080, program: 'nginx', pid: 101 });
  assert.deepEqual(rows[2], { proto: 'tcp', address: '::', port: 80, program: 'nginx', pid: 201 });
  assert.equal(rows[7].address, '::1');
  assert.equal(rows[8].address, '*');
  assert.deepEqual(rows[10], { proto: 'udp', address: '127.0.0.53', port: 53, program: 'systemd-resolve', pid: 900 });
  assert.deepEqual(rows[11], { proto: 'tcp', address: '127.0.0.1', port: 9999, program: null, pid: null });
});

test('isLoopbackAddress and isSiteProgram', () => {
  for (const a of ['127.0.0.1', '127.0.0.53', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopbackAddress(a), true, a);
  for (const a of ['0.0.0.0', '::', '*', '10.0.0.1', '192.168.5.15', 'fe80::1'])
    assert.equal(isLoopbackAddress(a), false, a);
  assert.deepEqual(SITE_PROGRAMS, ['nginx', 'bitcoind', 'electrs', 'node']);
  for (const p of ['nginx', 'bitcoind', 'electrs', 'node', 'node-MainThread']) assert.equal(isSiteProgram(p), true, p);
  for (const p of ['sshd', 'nodejs-helper', 'nginxish', null]) assert.equal(isSiteProgram(p), false, String(p));
});

test('checkListeners: the site binaries fail on any non-loopback address whoever runs them; others are information', () => {
  const { site, outside, others } = checkListeners(parseSs(SS), userOf);
  assert.deepEqual(
    site.map((l) => `${l.program}:${l.port}`),
    [
      'nginx:4080',
      'nginx:80',
      'nginx:80',
      'bitcoind:18443',
      'bitcoind:18444',
      'electrs:3003',
      'node-MainThread:8999',
      'node:4083',
      'node-MainThread:3100',
    ],
  );
  // The distro nginx (root and www-data) on IPv4 and IPv6, and a Node.js server of root on all interfaces.
  assert.deepEqual(
    outside.map((l) => `${l.address}:${l.port} ${l.user}`),
    ['0.0.0.0:80 www-data', ':::80 www-data', '*:3100 root'],
  );
  // sshd, the guest agent and a listener without a process: listed, not counted; loopback ones not even listed.
  assert.deepEqual(
    others.map((l) => `${l.address}:${l.port} ${l.program} ${l.user}`),
    ['0.0.0.0:22 sshd root', '0.0.0.0:7777 null null', ':::2222 guestagent undefined'],
  );
  assert.equal(checkListeners(parseSs(without(200, 201, 700)), userOf).outside.length, 0);
});

test('userOfProcess: real uid of /proc/<pid>/status named by /etc/passwd; unknown or gone processes', () => {
  const files = {
    '/proc/1/status': 'Name:\tnginx\nUid:\t997\t997\t997\t997\n',
    '/proc/2/status': 'Name:\tx\nUid:\t4242\t4242\t4242\t4242\n',
    '/etc/passwd': 'root:x:0:0:root:/root:/bin/bash\nwaystone-web:x:997:997::/nonexistent:/usr/sbin/nologin\n',
  };
  const read = (path) => {
    if (!(path in files)) throw new Error('ENOENT');
    return files[path];
  };
  assert.equal(userOfProcess(1, read), 'waystone-web');
  assert.equal(userOfProcess(2, read), '4242');
  assert.equal(userOfProcess(3, read), null);
  assert.equal(typeof userOfProcess(process.pid), 'string');
});

test('listenersReport and `site.mjs listeners`: ok only with a site listener and none outside loopback; INFO lines', async () => {
  const bad = listenersReport(() => SS, userOf);
  assert.equal(bad.ok, false);
  const good = listenersReport(() => without(200, 201, 700), userOf);
  assert.equal(good.ok, true);
  assert.equal(good.others.length, 3);
  assert.equal(listenersReport(() => '', userOf).ok, false);
  const lines = [];
  const io = { log: (m) => lines.push(m), error: (m) => lines.push(`E ${m}`) };
  assert.equal(await main(['listeners'], {}, io, () => {}, { listeners: () => bad }), 1);
  assert.ok(lines.includes('OUT  tcp 0.0.0.0:80 nginx www-data'));
  assert.ok(lines.includes('OUT  tcp *:3100 node-MainThread root'));
  assert.ok(lines.includes('ok   tcp 127.0.0.1:4080 nginx waystone-web'));
  assert.ok(lines.includes("INFO tcp 0.0.0.0:22 sshd root (not the site's; not counted)"));
  assert.ok(lines.includes("INFO tcp 0.0.0.0:7777 ? ? (not the site's; not counted)"));
  assert.equal(await main(['listeners'], {}, io, () => {}, { listeners: () => good }), 0);
  const empty = { ok: false, site: [], outside: [], others: [] };
  assert.equal(await main(['listeners'], {}, io, () => {}, { listeners: () => empty }), 1);
  assert.equal(lines.at(-1), 'E no listener of the site');
  // The real machine (ss of this test machine): a number, whatever runs here.
  assert.equal(typeof (await main(['listeners'], {}, io, () => {})), 'number');
});
