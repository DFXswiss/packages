// Static checks of run-site.sh, nginx.conf.in and run-explorer.sh against lib/network.mjs, the guard of the state
// directories with stubs in place of every program that could change the machine, and shellcheck. The commands that
// build and start services run only in run-site.sh itself (see README.md).
import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CLOSED_PATHS,
  FUNDING_PATHS,
  GENESIS_HASH,
  NODE_FLAGS,
  PEER_FLAGS,
  PORTS,
  RPC_WHITELIST,
  RULES_VERSION,
  SERVICE_USERS,
  SOURCES,
} from '../lib/network.mjs';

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
  assert.equal(variable('GENESIS_HASH'), GENESIS_HASH);
  assert.equal(Number(variable('RULES_VERSION')), RULES_VERSION);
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
    assert.match(upstream, /^http:\/\/127\.0\.0\.1:@(BACKEND|ELECTRS|STATUS)_PORT@(\/|$)/, upstream);
  }
  for (const path of CLOSED_PATHS) {
    assert.match(bodyOf(locationFor(path)), /^location ~ [^{]*\{ return 404; \}/, path);
  }
  assert.match(bodyOf(locationFor('/favicon.ico')), /\{ return 404; \}/);
  for (const forbidden of [
    '18443',
    '3000',
    '3001',
    '3100',
    '3101',
    '3104',
    String(PORTS.submit),
    'RPC_PORT',
    'SUBMIT',
    'wallet',
    'front-api',
  ]) {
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

test('one system user per process, firewall rules, RPC whitelists; only the node user has the cookie', () => {
  const shellUsers = {
    node: 'USER_NAME',
    electrs: 'ELECTRS_USER',
    backend: 'BACKEND_USER',
    web: 'WEB_USER',
    status: 'SITE_USER',
    producer: 'PRODUCER_USER',
  };
  for (const [role, variable] of Object.entries(shellUsers)) {
    assert.match(SITE, new RegExp(`^${variable}=${SERVICE_USERS[role]}$`, 'm'), role);
    assert.ok(new RegExp(`SERVICE_USERS=\\([^)]*"\\$\\{${variable}\\}"`).test(SITE), `${variable} in SERVICE_USERS`);
  }
  assert.equal(new Set(Object.values(SERVICE_USERS)).size, 6);
  assert.match(
    SITE,
    /FIREWALL_RULES=\("! -o lo -j REJECT" "-p udp --dport 53 -j REJECT" "-p tcp --dport 53 -j REJECT"\)/,
  );
  assert.match(SITE, /for tool in iptables ip6tables/);
  assert.match(SITE, /rpcwhitelistdefault=0/);
  assert.deepEqual(Object.keys(RPC_WHITELIST).sort(), ['backend', 'electrs', 'producer', 'status', 'walletsync']);
  assert.deepEqual(RPC_WHITELIST.status, ['getblockchaininfo', 'getblockhash', 'getnetworkinfo', 'getmempoolinfo']);
  assert.deepEqual(RPC_WHITELIST.producer, [
    'getblockchaininfo',
    'getblockhash',
    'getblock',
    'generatetoaddress',
    'generateblock',
    'decoderawtransaction',
  ]);
  // The submission queue is never started by run-site.sh (off by default): no token file, no submission port.
  assert.ok(!/WAYSTONE_SUBMIT|4084/.test(SITE), 'run-site.sh starts no submission queue');
  // The live harness's wallet-api sync: exactly wallet-api's allow-list, its login readable only by the sync user.
  assert.deepEqual([...RPC_WHITELIST.walletsync].sort(), [
    'generateblock',
    'generatetoaddress',
    'getblock',
    'getblockchaininfo',
    'getblockcount',
    'getblockhash',
    'getrawtransaction',
    'scantxoutset',
  ]);
  assert.match(SITE, /for name in electrs backend producer status walletsync; do/);
  assert.match(SITE, /walletsync\) user="\$\{SYNC_USER\}" file="\$\{SYNC_COOKIE\}" format=cookie ;;/);
  assert.match(SITE, /^SYNC_USER="\$\{WAYSTONE_SYNC_USER:-root\}"$/m);
  assert.match(SITE, /echo "\$\{RPC_PORT\} \$\{SYNC_COOKIE\}" >"\$\{SYNC_TARGET\}"/);
  const writes = [
    'sendtoaddress',
    'generatetoaddress',
    'generateblock',
    'submitblock',
    'submitpackage',
    'stop',
    'setban',
    'addnode',
    'createwallet',
    'invalidateblock',
  ];
  for (const [name, methods] of Object.entries(RPC_WHITELIST)) {
    for (const forbidden of writes) {
      if (name === 'producer' && ['generatetoaddress', 'generateblock'].includes(forbidden)) continue;
      if (name === 'walletsync' && ['generatetoaddress', 'generateblock'].includes(forbidden)) continue;
      assert.ok(!methods.includes(forbidden), `${name}: ${forbidden}`);
    }
  }
  // Only electrs relays (POST /api/tx); the backend is read only.
  assert.ok(RPC_WHITELIST.electrs.includes('sendrawtransaction'));
  assert.ok(!RPC_WHITELIST.backend.includes('sendrawtransaction'));
  // No process but the node and the harness uses the cookie: electrs has its own cookie-form login, the backend a
  // username and password, nginx none.
  assert.match(
    SITE,
    /electrs\) user="\$\{ELECTRS_USER\}" file="\$\{STATE\}\/electrs\/daemon\/regtest\/\.cookie" format=cookie/,
  );
  assert.match(SITE, /--daemon-dir "\$\{STATE\}\/electrs\/daemon"/);
  assert.match(SITE, /"CORE_RPC": \{ [^\n]*"USERNAME": "backend", "PASSWORD": "\$\{password\}"/);
  assert.ok(!/"COOKIE": true/.test(SITE), 'the backend reads no cookie');
  assert.match(SITE, /runuser -u "\$\{WEB_USER\}" -- nginx/);
  assert.match(SITE, /install -d -m 0700 -o "\$\{USER_NAME\}" "\$\{STATE\}\/node"/);
  assert.ok(!/PRICE_UPDATES_PER_HOUR/.test(SITE), 'no PRICE_UPDATES_PER_HOUR (division by zero)');
  // The producer mines only to the burn address (lib/cli.mjs), never to an address a request names.
  assert.match(readFileSync(file('../lib/cli.mjs'), 'utf8'), /address: BURN_ADDRESS,/);
  assert.ok(!/faucet/i.test(SITE.replace(/^\s*#.*$/gm, '')), 'a faucet in run-site.sh');
  assert.match(SITE, /start_service producer "\$\{PRODUCER_USER\}"/);
  assert.match(SITE, /start_service status "\$\{SITE_USER\}"/);
});

test('explorer: branding by configuration, a minimal patch, P2MR inputs, no statistics, no upstream services', () => {
  const explorer = (name) => readFileSync(file(`../../explorer/${name}`), 'utf8');
  const config = JSON.parse(explorer('mempool-frontend-config.json'));
  assert.equal(config.CUSTOMIZATION, 'waystone-customize.json');
  assert.equal(config.SERVICES_API, '/api/v1/services');
  assert.equal(config.ROOT_NETWORK, 'regtest');
  for (const key of ['MAINNET_ENABLED', 'MINING_DASHBOARD', 'ACCELERATOR', 'LIGHTNING', 'HISTORICAL_PRICE']) {
    assert.equal(config[key], false, key);
  }
  const customize = JSON.parse(explorer('waystone-customize.json'));
  assert.equal(customize.enterprise, 'waystone');
  assert.equal(customize.branding.site_id, undefined, 'site_id would load statistics from the upstream');
  assert.equal(customize.branding.title, 'waystone.info');
  const logoHash = createHash('sha256').update(explorer('assets/waystone-logo.svg')).digest('hex').slice(0, 12);
  assert.equal(customize.branding.header_img, `/resources/waystone-logo.svg?v=${logoHash}`);
  assert.equal(customize.branding.footer_img, customize.branding.header_img);
  const safe = ['fees', 'difficulty', 'blocks', 'transactions', 'incoming', 'replacements', 'goggles'];
  for (const widget of customize.dashboard.widgets) assert.ok(safe.includes(widget.component), widget.component);
  const patch = explorer('waystone-branding-v3.3.2.patch');
  assert.deepEqual(
    [...patch.matchAll(/^\+\+\+ b\/(\S+)/gm)].map((m) => m[1]),
    [
      'backend/src/index.ts',
      'frontend/src/app/components/address/address.component.html',
      'frontend/src/app/components/address/address.component.ts',
      'frontend/src/app/components/search-form/search-form.component.html',
      'frontend/src/app/components/search-form/search-form.component.scss',
      'frontend/src/app/components/search-form/search-form.component.ts',
      'frontend/src/app/components/taproot-address-scripts/taproot-address-scripts.component.ts',
      'frontend/src/app/components/tracker/tracker.component.html',
      'frontend/src/app/components/transaction/transaction.component.html',
      'frontend/src/app/components/transaction/transaction.component.ts',
      'frontend/src/app/components/transactions-list/transactions-list.component.html',
      'frontend/src/app/components/transactions-list/transactions-list.component.scss',
      'frontend/src/app/components/transactions-list/transactions-list.component.ts',
      'frontend/src/app/graphs/graphs.module.ts',
      'frontend/src/app/services/seo.service.ts',
      'frontend/src/app/shared/components/global-footer/global-footer.component.html',
      'frontend/src/app/shared/transaction.utils.ts',
      'frontend/src/app/shared/waystone/model.ts',
      'frontend/src/app/shared/waystone/overview.component.html',
      'frontend/src/app/shared/waystone/overview.component.scss',
      'frontend/src/app/shared/waystone/overview.component.ts',
      'frontend/src/app/shared/waystone/search.ts',
      'frontend/src/app/shared/waystone/wayscript.ts',
    ],
  );
  assert.match(patch, /^\+ {4}this\.server\.listen\(config\.MEMPOOL\.HTTP_PORT, '127\.0\.0\.1'/m);
  assert.match(patch, /GNU AGPL v3[\s\S]*9b75f724f8002fdb78d6e6e5ba004cc75b06bf51/);
  // The reading of P2MR inputs (../explorer/test/run.sh tests it on the patched source): a witness is read only after
  // the output is proven to commit to its leaf, and no label claims a verified signature.
  assert.match(patch, /^\+export function parseP2mrInput\(vin: Vin\): P2mrInput \| null \{$/m);
  assert.match(
    patch,
    /^\+ {2}if \(computeMerkleRoot\(script, version, path\) !== root\) \{ return unrecognized\(\); \}$/m,
  );
  assert.match(patch, /^\+ {2}return `[^`]*not verified by the explorer\)`;$/m);
  assert.doesNotMatch(
    patch,
    /^-.*(?:sighash: decodeSighashFlag|case 'v1_p2tr'|case 'v0_p2wpkh')/m,
    'no upstream signature path removed',
  );
  for (const asset of ['waystone-icon.svg', 'waystone-logo.svg']) {
    assert.match(explorer(`assets/${asset}`), /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  }
  assert.match(
    SITE,
    /cp "\$\{EXPLORER_DIR\}\/assets\/waystone-icon\.svg" "\$\{EXPLORER_DIR\}\/assets\/waystone-logo\.svg"/,
  );
  assert.match(SITE, /rm -rf "\$\{EXPLORER_ROOT\}\/resources\/favicons"/);
  assert.match(SITE, /node "\$\{APP\}\/site\/bin\/site\.mjs" brand/);
});

test('the rollout runbook names the hashes of the two patches and the network', (t) => {
  // A copy of the harness in another repository has no runbook.
  const runbook = file('../../../docs/rollout-bip-drafts.md');
  if (!existsSync(runbook)) {
    t.skip('no docs/rollout-bip-drafts.md');
    return;
  }
  const text = readFileSync(runbook, 'utf8');
  for (const path of [
    'harness/regtest-node/waystone-experimental-v31.3.patch',
    'harness/explorer/waystone-branding-v3.3.2.patch',
  ]) {
    const hash = createHash('sha256')
      .update(readFileSync(file(`../../../${path}`)))
      .digest('hex');
    const row = text.split('\n').find((line) => line.startsWith('|') && line.includes(`\`${path}\``));
    assert.ok(row?.includes(`\`${hash}\``), `${path} has the hash ${hash}`);
  }
  assert.ok(text.includes(SOURCES.core.sha256) && text.includes(GENESIS_HASH));
});

test('memory-safe builds: sequential, cached, one Angular worker, a RAM-sized heap, few cargo jobs, swap on small VMs', () => {
  const build = /^build\(\) \{([\s\S]*?)^\}/m.exec(SITE)[1];
  const order = [
    'build_memory on',
    'regtest-node/run.sh" build',
    'build_electrs',
    'build_explorer',
    'build_memory off',
  ];
  const at = order.map((step) => build.indexOf(step));
  assert.ok(at.every((i) => i >= 0) && at.every((i, n) => n === 0 || i > at[n - 1]), `order ${at}`);
  assert.ok(!/ &\s*$/m.test(build), 'nothing of the build runs in the background');
  assert.match(SITE, /export NODE_OPTIONS="--max-old-space-size=\$\{NODE_HEAP_MIB\}" NG_BUILD_MAX_WORKERS=1/);
  assert.match(SITE, /^NODE_HEAP_MIB=\$\(\(MEM_MIB - 1536\)\)$/m);
  assert.match(SITE, /^CARGO_JOBS=\$\(\(CORES <= 2 \? 1 : CORES - 1\)\)$/m);
  assert.match(SITE, /cargo build --release --locked --bin electrs -j "\$\{CARGO_JOBS\}"/);
  assert.match(SITE, /export CARGO_BUILD_JOBS="\$\{CARGO_JOBS\}"/);
  assert.match(SITE, /if \(\(MEM_MIB < 7 \* 1024\)\)/);
  assert.match(SITE, /if \[\[ ! -x "\$\{bin\}" \]\]; then/);
  assert.match(
    SITE,
    /if \[\[ ! -d "\$\{build\}\/frontend\/dist\/mempool\/browser" \|\| ! -d "\$\{build\}\/backend\/dist" \]\]; then/,
  );
});

test('no distro nginx: installed without starting, stopped and disabled, default site removed; status and smoke check every listener', () => {
  const install = /^install_nginx\(\) \{([\s\S]*?)^\}/m.exec(SITE)[1];
  assert.match(install, /printf '#!\/bin\/sh\\nexit 101\\n' >"\$\{POLICY_RC\}"/);
  assert.ok(install.indexOf('POLICY_RC') < install.indexOf('apt-get install'), 'policy-rc.d before the install');
  assert.match(install, /distro_nginx_off\s*$/);
  assert.match(SITE, /^POLICY_RC=\/usr\/sbin\/policy-rc\.d$/m);
  const off = /^distro_nginx_off\(\) \{([\s\S]*?)^\}/m.exec(SITE)[1];
  assert.match(off, /systemctl disable --now nginx/);
  assert.match(off, /rm -f \/etc\/nginx\/sites-enabled\/default/);
  assert.match(off, /pgrep -f 'nginx: master process'/);
  const build = /^build\(\) \{([\s\S]*?)^\}/m.exec(SITE)[1];
  assert.match(build, /^\s*install_nginx$/m);
  assert.ok(!/apt-get install[^\n]*nginx/.test(build), 'nginx only through install_nginx');
  const down = /^down\(\) \{([\s\S]*?)^\}/m.exec(SITE)[1];
  assert.match(down, /distro_nginx_off/);
  assert.match(down, /if pgrep -x nginx >\/dev\/null; then die "an nginx still runs after down"; fi/);
  const status = /^status\(\) \{([\s\S]*?)^\}/m.exec(SITE)[1];
  assert.match(status, /node "\$\{HERE\}\/bin\/site\.mjs" listeners/);
  assert.match(status, /return 1/);
  assert.match(
    SITE,
    /^listeners_check\(\) \{\n {2}node "\$\{HERE\}\/bin\/site\.mjs" listeners >"\$\{EVIDENCE\}\/listeners\.txt" 2>&1\n\}/m,
  );
});

test('opt-in guard, commands, and run-explorer.sh as a thin wrapper', () => {
  for (const script of [SITE, EXPLORER]) assert.match(script, /if \[\[ "\$\{WAYSTONE_HARNESS:-\}" != "1" \]\]; then/);
  for (const command of ['up', 'status', 'smoke', 'logs', 'reset', 'down']) {
    assert.match(SITE, new RegExp(`^  ${command}\\) `, 'm'), command);
  }
  assert.match(EXPLORER, /exec bash "\$\(cd .*\)\/\.\.\/site\/run-site\.sh" "\$1"/);
  assert.ok(!/faucet/i.test(EXPLORER), 'run-explorer.sh names no faucet');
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

/** run-site.sh in a directory of its own, with a stub for every program that could change the machine. */
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'waystone-run-site-'));
  const stubs = join(root, 'stubs');
  const calls = join(root, 'calls');
  mkdirSync(stubs);
  // Every program that could reach the machine only records its call and fails; `rm` deletes below `root` alone.
  const stub = (name, body) => writeFileSync(join(stubs, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const recorded =
    'apt-get bash curl fallocate git install ip6tables iptables mkswap nginx node pgrep pkill runuser rustup ' +
    'swapoff systemctl useradd';
  for (const name of recorded.split(' ')) stub(name, `echo "${name} $*" >>"${calls}"\nexit 1`);
  stub('swapon', 'echo present'); // so `up` makes no swap file
  stub('sleep', 'exit 0');
  stub('rm', `case "$*" in "-rf ${root}/"*) exec /bin/rm "$@" ;; esac`);
  const state = join(root, 'explorer');
  const site = join(root, 'site');
  const run = (command) => {
    writeFileSync(calls, '');
    const result = spawnSync('/bin/bash', [file('../run-site.sh'), command], {
      encoding: 'utf8',
      env: {
        PATH: `${stubs}:${process.env.PATH}`,
        HOME: root,
        WAYSTONE_HARNESS: '1',
        WAYSTONE_EXPLORER_DIR: state,
        WAYSTONE_SITE_DIR: site,
      },
    });
    return { ...result, calls: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) };
  };
  return { root, calls, state, site, stub, run, marker: '.created-by-run-site' };
}

test('up, smoke, reset and down touch only state directories that up created itself', () => {
  const { root, state, site, run, marker } = sandbox();

  // no state: nothing is stopped
  const none = run('down');
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /nothing to stop or delete/);
  assert.deepEqual(none.calls, []);
  const elsewhere = run('smoke'); // a site on the port with other directories is not tested
  assert.equal(elsewhere.status, 1);
  assert.match(elsewhere.stderr, /do not exist; start the site with up/);
  assert.deepEqual(elsewhere.calls, []);

  // a directory of someone else, either of the two: refused before anything is stopped, changed or deleted
  for (const foreign of [state, site]) {
    mkdirSync(join(foreign, 'node'), { recursive: true });
    writeFileSync(join(foreign, 'node', 'blk00000.dat'), 'chain');
    for (const command of ['down', 'reset', 'smoke', 'up']) {
      const refused = run(command);
      assert.equal(refused.status, 1, command);
      assert.ok(refused.stderr.includes(`${foreign} was not created by this script`), refused.stderr);
      assert.deepEqual(refused.calls, [], command);
      assert.equal(readFileSync(join(foreign, 'node', 'blk00000.dat'), 'utf8'), 'chain');
      assert.equal(existsSync(join(foreign, marker)), false);
      assert.equal(existsSync(foreign === state ? site : state), false);
    }
    rmSync(foreign, { recursive: true });
  }

  // `up` marks what it creates (the build is a stub that fails), and `down` deletes it
  const up = run('up');
  assert.equal(up.status, 1);
  assert.ok(up.calls.at(-1).includes('regtest-node/run.sh build'), up.calls.join('\n'));
  for (const dir of [state, site]) assert.deepEqual(readdirSync(dir), [marker]);
  const down = run('down');
  assert.equal(down.status, 0, down.stderr);
  assert.ok(down.calls.some((call) => call.startsWith('pkill ')));
  for (const dir of [state, site]) assert.equal(existsSync(dir), false);
  rmSync(root, { recursive: true });
});

test('up reports a site that already answers as success only with its own state and a node of this network', () => {
  const { root, calls, state, site, stub, run, marker } = sandbox();
  // A healthy site answers on the port, and `answer` is what the node of the state directory says.
  stub('curl', `echo "curl $*" >>"${calls}"`);
  stub('node', `echo "node $*" >>"${calls}"\ncat >/dev/null`);
  const answer = ({ chain = 'regtest', rules = `  "waystone_rules_version": ${RULES_VERSION},\n`, genesis = GENESIS_HASH }) => {
    writeFileSync(join(root, 'info'), `{\n  "chain": "${chain}",\n${rules}  "warnings": []\n}\n`);
    writeFileSync(join(root, 'genesis'), `${genesis}\n`);
    stub(
      'runuser',
      `echo "runuser $*" >>"${calls}"\ncase "$*" in\n*" getblockchaininfo") cat "${root}/info" ;;\n` +
        `*" getblockhash 0") cat "${root}/genesis" ;;\n*) exit 1 ;;\nesac`,
    );
  };
  const own = (dirs) => {
    for (const dir of [state, site]) rmSync(dir, { recursive: true, force: true });
    for (const [dir, marked] of dirs) {
      mkdirSync(dir);
      writeFileSync(join(dir, marked ? marker : 'chain'), '');
    }
  };
  const refused = (name, message) => {
    const up = run('up');
    assert.equal(up.status, 1, name);
    assert.match(up.stderr, message, name);
    assert.doesNotMatch(up.stdout, /already runs/, name);
    // It only read: the port, and the node over its RPC.
    for (const call of up.calls) assert.match(call, /^curl |^runuser .* (?:getblockchaininfo|getblockhash 0)$/, name);
  };

  answer({});
  own([]);
  refused('a site with other directories', /a site with other directories than .* answers on port 4080/);
  own([[state, true]]);
  refused('only one of the two directories', /a site with other directories/);
  own([[state, false], [site, false]]);
  refused('the state of an older version, without the marker', /was not created by this script/);
  own([[state, true], [site, false]]);
  refused('one directory without the marker', /was not created by this script/);

  own([[state, true], [site, true]]);
  for (const [name, node, message] of [
    ['another chain', { chain: 'signet' }, /does not run the chain regtest/],
    ['no rules version', { rules: '' }, /does not enforce rules version 3/],
    ['the rules off', { rules: '  "waystone_rules_version": 0,\n' }, /does not enforce rules version 3/],
    ['the generation before', { rules: '  "waystone_rules_version": 2,\n' }, /does not enforce rules version 3/],
    ['a version that starts with 3', { rules: '  "waystone_rules_version": 31,\n' }, /does not enforce rules version 3/],
    ['another genesis block', { genesis: '0f'.repeat(32) }, /the node runs another chain/],
  ]) {
    answer(node);
    refused(name, message);
  }
  stub('runuser', `echo "runuser $*" >>"${calls}"\nexit 1`);
  refused('a node that does not answer', /does not answer on port 18443/);

  answer({});
  const up = run('up');
  assert.equal(up.status, 0, up.stderr);
  assert.match(up.stdout, /already runs on 127\.0\.0\.1:4080/);
  assert.deepEqual(readdirSync(state), [marker]);
  // A fresh start asks the same questions.
  assert.match(/^start_node\(\) \{([\s\S]*?)^\}/m.exec(SITE)[1], /^ {2}require_network_node$/m);
  rmSync(root, { recursive: true });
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
