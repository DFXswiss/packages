// Static checks of run-site.sh, nginx.conf.in and run-explorer.sh against lib/network.mjs, and shellcheck. The commands
// that build and start services run only in run-site.sh itself (see README.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NODE_FLAGS, PEER_FLAGS, PORTS, RPC_WHITELIST, SOURCES } from '../lib/network.mjs';

const file = (path) => fileURLToPath(new URL(path, import.meta.url));
const SITE = readFileSync(file('../run-site.sh'), 'utf8');
const NGINX = readFileSync(file('../nginx.conf.in'), 'utf8');
const EXPLORER = readFileSync(file('../../explorer/run-explorer.sh'), 'utf8');
const NODE = readFileSync(file('../../regtest-node/run.sh'), 'utf8');
const flagsOf = (text) =>
  text
    .replace(/\\\n/g, ' ')
    .split(/\s+/)
    .filter((part) => part.startsWith('-'));
const variable = (name) => new RegExp(`^${name}=(\\S+)$`, 'm').exec(SITE)?.[1];

test('ports and pins of run-site.sh agree with lib/network.mjs', () => {
  const names = {
    PORT: 'site',
    FAUCET_PORT: 'faucet',
    PRODUCER_PORT: 'producer',
    STATUS_PORT: 'status',
    ELECTRS_PORT: 'electrs',
    ELECTRUM_PORT: 'electrum',
    ELECTRS_MONITORING_PORT: 'electrsMonitoring',
    BACKEND_PORT: 'backend',
    RPC_PORT: 'rpc',
    P2P_PORT: 'p2p',
    PEER_RPC_PORT: 'peerRpc',
  };
  for (const [shell, key] of Object.entries(names)) assert.equal(Number(variable(shell)), PORTS[key], shell);
  assert.equal(variable('MEMPOOL_TAG'), SOURCES.mempool.tag);
  assert.equal(variable('MEMPOOL_COMMIT'), SOURCES.mempool.commit);
  assert.equal(variable('ELECTRS_TAG'), SOURCES.electrs.tag);
  assert.equal(variable('ELECTRS_COMMIT'), SOURCES.electrs.commit);
  assert.equal(variable('CORE_VERSION'), SOURCES.core.version);
  assert.match(NODE, new RegExp(`TARBALL_SHA256=${SOURCES.core.sha256}`));
});

test('the main node and the peer start with exactly the flags of lib/network.mjs', () => {
  const main = /as_user "\$\{CORE_BIN\}\/bitcoind" ([\s\S]*?)-rpcport=/.exec(SITE);
  assert.ok(main, 'the bitcoind start of run-site.sh');
  assert.deepEqual(
    flagsOf(main[1])
      .filter((f) => !f.startsWith('-datadir'))
      .sort(),
    [...NODE_FLAGS].sort(),
  );
  const peer = /peer_check\(\) \{[\s\S]*?as_user "\$\{CORE_BIN\}\/bitcoind" ([\s\S]*?)-datadir=/.exec(SITE);
  assert.ok(peer, 'the peer start');
  assert.deepEqual(flagsOf(peer[1]).sort(), [...PEER_FLAGS].sort());
});

test('nginx: loopback only, no node RPC, no DFX service, internal routes closed, faucet with the client address', () => {
  assert.deepEqual(
    [...NGINX.matchAll(/^\s*listen\s+(\S+);/gm)].map((m) => m[1]),
    ['127.0.0.1:@PORT@'],
  );
  const upstreams = [...NGINX.matchAll(/proxy_pass\s+(\S+);/g)].map((m) => m[1]);
  for (const upstream of upstreams) {
    assert.match(upstream, /^http:\/\/(unix:@SOCKET@:|127\.0\.0\.1:@(ELECTRS|FAUCET|STATUS)_PORT@)/, upstream);
  }
  for (const forbidden of ['18443', '3000', '3001', '3100', '3101', '3104', 'RPC_PORT', 'wallet', 'front-api']) {
    assert.ok(!upstreams.some((u) => u.includes(forbidden)), forbidden);
  }
  for (const closed of ['/api/internal', '/api/v1/services', '/api/v1/internal']) {
    assert.match(NGINX, new RegExp(`location \\^~ ${closed.replace(/\//g, '\\/')} \\{ return 404; \\}`), closed);
  }
  assert.match(
    NGINX,
    /location \^~ \/faucet\/api\/ \{[^}]*proxy_set_header X-Real-IP \$remote_addr;[^}]*client_max_body_size 1k;|location \^~ \/faucet\/api\/ \{[^}]*client_max_body_size 1k;[^}]*proxy_set_header X-Real-IP \$remote_addr;/,
  );
  assert.match(NGINX, /max_txs ~ "\^\[\+\]\?\[0-9\]\{4,\}\$"/);
  const placeholders = new Set([...NGINX.matchAll(/@([A-Z_]+)@/g)].map((m) => m[1]));
  const replaced = new Set([...SITE.matchAll(/s\|@([A-Z_]+)@\|/g)].map((m) => m[1]));
  assert.deepEqual([...placeholders].sort(), [...replaced].sort());
});

test('each service has its own system user, firewall rule and RPC whitelist; the services get no cookie', () => {
  for (const user of ['waystone-explorer', 'waystone-site', 'waystone-faucet', 'waystone-producer']) {
    assert.ok(SITE.includes(`=${user}`), user);
  }
  assert.match(SITE, /SERVICE_USERS=\("\$\{USER_NAME\}" "\$\{SITE_USER\}" "\$\{FAUCET_USER\}" "\$\{PRODUCER_USER\}"\)/);
  assert.match(SITE, /-m owner --uid-owner "\$\{user\}" ! -o lo -j REJECT/);
  assert.match(SITE, /for tool in iptables ip6tables/);
  assert.match(SITE, /rpcwhitelistdefault=0/);
  assert.deepEqual(Object.keys(RPC_WHITELIST).sort(), ['faucet', 'producer', 'status']);
  for (const methods of Object.values(RPC_WHITELIST)) {
    for (const forbidden of ['stop', 'dumpprivkey', 'setban', 'addnode', 'invalidateblock', 'submitblock']) {
      assert.ok(!methods.includes(forbidden), forbidden);
    }
  }
  assert.match(SITE, /start_service faucet "\$\{FAUCET_USER\}"/);
  assert.match(SITE, /start_service producer "\$\{PRODUCER_USER\}"/);
  assert.match(SITE, /start_service status "\$\{SITE_USER\}"/);
});

test('opt-in guard, commands, and run-explorer.sh as a thin wrapper', () => {
  for (const script of [SITE, EXPLORER]) assert.match(script, /if \[\[ "\$\{WAYSTONE_HARNESS:-\}" != "1" \]\]; then/);
  for (const command of ['up', 'status', 'smoke', 'logs', 'reset', 'down']) {
    assert.match(SITE, new RegExp(`^  ${command}\\) `, 'm'), command);
  }
  assert.match(EXPLORER, /exec bash "[^"]*\/\.\.\/site\/run-site\.sh" "\$1"/);
  const refused = spawnSync('bash', [file('../run-site.sh'), 'status'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
  });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /set WAYSTONE_HARNESS=1/);
  const usage = spawnSync('bash', [file('../../explorer/run-explorer.sh'), 'smoke'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, WAYSTONE_HARNESS: '1' },
  });
  assert.equal(usage.status, 2);
});

test('shellcheck (when installed)', (t) => {
  const version = spawnSync('shellcheck', ['--version']);
  if (version.status !== 0) {
    t.skip('shellcheck is not installed');
    return;
  }
  const result = spawnSync('shellcheck', ['-x', file('../run-site.sh'), file('../../explorer/run-explorer.sh')], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
