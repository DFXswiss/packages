// Static checks of run-site.sh, nginx.conf.in and run-explorer.sh against lib/network.mjs, and shellcheck. The commands
// that build and start services run only in run-site.sh itself (see README.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FUNDING_PATHS, NODE_FLAGS, PEER_FLAGS, PORTS, RPC_WHITELIST, SOURCES } from '../lib/network.mjs';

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

/** The location of nginx.conf.in that serves `path` (exact, then regex in order, then the longest prefix). */
function locationFor(path) {
  const blocks = [...NGINX.matchAll(/location\s+(=|~|\^~)?\s*(\S+)\s*\{/g)].map((m) => ({
    kind: m[1] ?? '',
    arg: m[2],
    at: m.index,
  }));
  const exact = blocks.find((b) => b.kind === '=' && b.arg === path);
  if (exact) return exact;
  const prefixes = blocks.filter((b) => (b.kind === '' || b.kind === '^~') && path.startsWith(b.arg));
  const longest = prefixes.sort((a, b) => b.arg.length - a.arg.length)[0];
  if (longest?.kind === '^~') return longest;
  return blocks.find((b) => b.kind === '~' && new RegExp(b.arg).test(path)) ?? longest;
}
const bodyOf = (block) => NGINX.slice(block.at, NGINX.indexOf('\n    }', block.at) + 6);

test('nginx: loopback only, no node RPC, no DFX service, no faucet; every funding path is 404', () => {
  assert.deepEqual(
    [...NGINX.matchAll(/^\s*listen\s+(\S+);/gm)].map((m) => m[1]),
    ['127.0.0.1:@PORT@'],
  );
  const upstreams = [...NGINX.matchAll(/proxy_pass\s+(\S+);/g)].map((m) => m[1]);
  for (const upstream of upstreams) {
    assert.match(upstream, /^http:\/\/(unix:@SOCKET@:|127\.0\.0\.1:@(ELECTRS|STATUS)_PORT@)/, upstream);
  }
  for (const forbidden of ['18443', '3000', '3001', '3100', '3101', '3104', 'RPC_PORT', 'wallet', 'front-api']) {
    assert.ok(!upstreams.some((u) => u.includes(forbidden)), forbidden);
  }
  assert.ok(!/faucet/i.test(NGINX.replace(/^\s*#.*$/gm, '').replace(/\(faucet\|/g, '(')), 'a faucet route');
  for (const path of FUNDING_PATHS) {
    const block = locationFor(path);
    assert.ok(block, path);
    assert.match(bodyOf(block), /^location ~ [^{]*\{ return 404; \}/, `${path} -> ${block.arg}`);
  }
  assert.equal(locationFor('/api/tx').kind, '=');
  assert.match(bodyOf(locationFor('/api/tx')), /if \(\$request_method != POST\) \{ return 405; \}/);
  for (const path of ['/api/v1/fees', '/api/blocks', '/api/address/x/txs', '/status.json']) {
    assert.match(bodyOf(locationFor(path)), /if \(\$request_method !~ \^\(GET\|HEAD\)\$\) \{ return 405; \}/, path);
  }
  assert.match(NGINX, /max_txs ~ "\^\[\+\]\?\[0-9\]\{4,\}\$"/);
  const placeholders = new Set([...NGINX.matchAll(/@([A-Z_]+)@/g)].map((m) => m[1]));
  const replaced = new Set([...SITE.matchAll(/s\|@([A-Z_]+)@\|/g)].map((m) => m[1]));
  assert.deepEqual([...placeholders].sort(), [...replaced].sort());
});

test('each service has its own system user, firewall rule and RPC whitelist; the services get no cookie', () => {
  for (const user of ['waystone-explorer', 'waystone-site', 'waystone-producer']) {
    assert.ok(SITE.includes(`=${user}`), user);
  }
  assert.match(SITE, /SERVICE_USERS=\("\$\{USER_NAME\}" "\$\{SITE_USER\}" "\$\{PRODUCER_USER\}"\)/);
  assert.match(SITE, /-m owner --uid-owner "\$\{user\}" ! -o lo -j REJECT/);
  assert.match(SITE, /for tool in iptables ip6tables/);
  assert.match(SITE, /rpcwhitelistdefault=0/);
  assert.deepEqual(Object.keys(RPC_WHITELIST).sort(), ['producer', 'status']);
  assert.deepEqual(RPC_WHITELIST.status, ['getblockchaininfo', 'getnetworkinfo', 'getmempoolinfo']);
  assert.deepEqual(RPC_WHITELIST.producer, ['getblockcount', 'generatetoaddress']);
  for (const methods of Object.values(RPC_WHITELIST)) {
    for (const forbidden of ['stop', 'sendrawtransaction', 'sendtoaddress', 'setban', 'addnode', 'submitblock']) {
      assert.ok(!methods.includes(forbidden), forbidden);
    }
  }
  // The producer mines only to the burn address (lib/cli.mjs), never to an address a request names.
  assert.match(readFileSync(file('../lib/cli.mjs'), 'utf8'), /address: BURN_ADDRESS,/);
  assert.ok(!/faucet/i.test(SITE.replace(/^\s*#.*$/gm, '')), 'a faucet in run-site.sh');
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
