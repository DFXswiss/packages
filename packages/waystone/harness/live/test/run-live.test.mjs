// node:test of run-live.sh where it needs no machine: the opt-in, the usage, its ports against lib/contract.mjs, its
// node flags against the site's, and shellcheck. The site is the checkout of waystoneinfo/waystone.info in WAYSTONE_INFO
// (run.sh makes it). The commands that build and start services run only in the harness itself (README.md, "Tests").
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PORTS } from '../lib/contract.mjs';

const SCRIPT = fileURLToPath(new URL('../run-live.sh', import.meta.url));
const CHECKOUT_SCRIPT = fileURLToPath(new URL('../waystone-info.sh', import.meta.url));
const WAYSTONE_INFO = process.env.WAYSTONE_INFO;
assert.ok(WAYSTONE_INFO, 'WAYSTONE_INFO names no checkout of waystone.info: run test/run.sh');
const EXPLORER = join(WAYSTONE_INFO, 'harness/explorer/run-explorer.sh');
const SITE = join(WAYSTONE_INFO, 'harness/site/run-site.sh');
const source = readFileSync(SCRIPT, 'utf8');
// Every program of this repository's harness; the network's own code has its tests in waystone.info.
const SCRIPTS = ['..', '../lib', '../../explorer-snapshot'].flatMap((directory) => {
  const path = fileURLToPath(new URL(directory, import.meta.url));
  const names = readdirSync(path).filter((name) => /\.(sh|mjs|cjs|ts)$/.test(name));
  return names.map((name) => [name, readFileSync(join(path, name), 'utf8')]);
});

const run = (args, env = {}) =>
  spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  });

test('refuses to run without WAYSTONE_HARNESS=1', () => {
  for (const value of [undefined, '0', 'yes']) {
    const result = run(['up'], value === undefined ? {} : { WAYSTONE_HARNESS: value });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Refusing to run: set WAYSTONE_HARNESS=1/);
  }
});

test('prints the usage for an unknown or incomplete command', () => {
  const incomplete = [[], ['start'], ['node'], ['node', 'restart'], ['sync', 'pause'], ['switch'], ['switch', 'maybe']];
  for (const args of [...incomplete, ['vanilla', 'x'], ['up', '--everything']]) {
    const result = run(args, { WAYSTONE_HARNESS: '1', WAYSTONE_LIVE_DIR: '/nonexistent-waystone-live' });
    assert.equal(result.status, 2, args.join(' '));
    assert.match(
      result.stderr,
      /^usage: run-live\.sh up \[--services-only\|--no-explorer\]\|contract\|test\|down/,
      args.join(' '),
    );
  }
});

test('the ports of the script are the ports of the contract', () => {
  const names = {
    FRONT_API_PORT: 'frontApi',
    APP_PORT: 'app',
    WALLET_API_PORT: 'walletApi',
    SYNC_HEALTH_PORT: 'syncHealth',
    BACKEND_STUB_PORT: 'backendStub',
    PG_PORT: 'postgres',
    EXPLORER_PORT: 'explorer',
    NODE_PORT: 'node',
    VANILLA_PORT: 'vanillaNode',
  };
  for (const [variable, key] of Object.entries(names)) {
    const match = new RegExp(`^${variable}=(\\d+)$`, 'm').exec(source);
    assert.ok(match, variable);
    assert.equal(Number(match[1]), PORTS[key], variable);
  }
  assert.equal(Object.keys(names).length, Object.keys(PORTS).length);
});

const flagsOf = (text) => text.replace(/\\\n/g, ' ').match(/-[a-z]+(=[^\s)"]+)?/g) ?? [];

test('the patched node restarts with exactly the flags of the site, the vanilla node without the rules or P2P', () => {
  // run-live.sh starts and stops the site itself (its run-site.sh), whose start_node starts the node.
  assert.match(source, /^SITE_SCRIPT="\$\{WAYSTONE_INFO\}\/harness\/site\/run-site\.sh"$/m);
  assert.doesNotMatch(source, /run-explorer\.sh" (up|down)/);
  assert.match(readFileSync(EXPLORER, 'utf8'), /site\/run-site\.sh/);
  const site = readFileSync(SITE, 'utf8');
  const start = /^start_node\(\) \{\n\s*as_user "\$\{CORE_BIN\}\/bitcoind" ([\s\S]*?)-rpcport=/m.exec(site);
  assert.ok(start, 'the bitcoind start of run-site.sh');
  const siteFlags = flagsOf(start[1]).filter((flag) => !flag.startsWith('-datadir'));
  const nodeFlags = flagsOf(/^NODE_FLAGS=\(([\s\S]*?)\)$/m.exec(source)[1]);
  assert.deepEqual([...nodeFlags].sort(), [...siteFlags].sort());
  for (const flag of ['-bind=127.0.0.1:18444', '-connect=0', '-dnsseed=0', '-rpcbind=127.0.0.1']) {
    assert.ok(nodeFlags.includes(flag), flag);
  }
  const vanilla = flagsOf(/^VANILLA_FLAGS=\(([\s\S]*?)\)$/m.exec(source)[1]);
  for (const flag of [
    '-regtest',
    '-waystoneexperimental=0',
    '-listen=0',
    '-connect=0',
    '-dnsseed=0',
    '-fixedseeds=0',
    '-rpcbind=127.0.0.1',
    '-rpcallowip=127.0.0.1',
  ]) {
    assert.ok(vanilla.includes(flag), flag);
  }
  assert.ok(
    !vanilla.some((flag) => flag.startsWith('-bind') || flag === '-listen=1' || flag === '-waystoneexperimental=1'),
  );
});

test('no node gets a setting the patch refuses: a path outside its data directory or other rules of regtest', () => {
  // harness/regtest-node/README.md of waystone.info, "Data directory": the node writes only to its own directory, on the command line and in
  // the bitcoin.conf that walletsync_login writes before the first start.
  const refused = ['blocksdir', 'settings', 'debuglogfile', 'pid', 'rpccookiefile', 'walletdir', 'includeconf'];
  // Other rules, or script checks skipped below an assumed valid block.
  const rules = ['testactivationheight', 'vbparams', 'test', 'assumevalid'];
  for (const [name, text] of SCRIPTS) {
    for (const option of [...refused, ...rules]) {
      assert.doesNotMatch(text, new RegExp(`(^|[\\s"'\`(])-?-${option}=`, 'm'), `${name}: ${option}`);
      assert.doesNotMatch(text, new RegExp(`echo "${option}=`), `${name}: ${option}`);
    }
  }
  // Two chains, two directories: neither is in the other.
  const defaults = ['STATE', 'EXPLORER_STATE'].map(
    (name) => new RegExp(`^${name}=".*:-(\\S+)\\}"$`, 'm').exec(source)[1],
  );
  assert.deepEqual(defaults, ['/var/lib/waystone-live', '/var/lib/waystone-explorer']);
  assert.match(source, /-datadir="\$\{EXPLORER_STATE\}\/node"/);
  assert.match(source, /^ {2}local dir="\$\{STATE\}\/vanilla"$/m);
});

test('nothing of the harness is put into the network directory of a node, which would refuse its next start', () => {
  // The one line that names a file in it reads the log.
  const named = source.split('\n').filter((line) => /(node|dir\})"?\/regtest\b/.test(line));
  assert.equal(named.length, 1, named.join('\n'));
  assert.match(named[0], /^ {2}tail -n 2000 "\$\{EXPLORER_STATE\}\/node\/regtest\/debug\.log" >"\$\{EVIDENCE\}\//);
  // Options and RPCs that make the node write a file or directory of another name.
  for (const [name, text] of SCRIPTS) {
    assert.doesNotMatch(text, /capturemessages|dumptxoutset|loadtxoutset|savemempool|createwallet|backupwallet/, name);
  }

  // What is put into the data directory before the first start, and again before a later one: bitcoin.conf alone.
  const base = mkdtempSync(join(tmpdir(), 'waystone-login-'));
  const login = /^walletsync_login\(\) \{[\s\S]*?^\}/m.exec(source)[0];
  const script = `set -euo pipefail\ndie() { echo "$*" >&2; exit 1; }\n${login}\nwalletsync_login "$1" "$2"`;
  const datadir = join(base, 'node');
  const env = {
    PATH: process.env.PATH,
    WAYSTONE_INFO,
    EXPLORER_USER: userInfo().username,
  };
  try {
    for (let start = 0; start < 2; start += 1) {
      const args = ['-c', script, 'bash', datadir, join(base, 'login', '.cookie')];
      const result = spawnSync('bash', args, { encoding: 'utf8', env });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(readdirSync(datadir), ['bitcoin.conf']);
      const lines = readFileSync(join(datadir, 'bitcoin.conf'), 'utf8').trim().split('\n');
      const settings = lines.filter((line) => !line.startsWith('#')).map((line) => line.split('=')[0]);
      assert.deepEqual(settings, ['[regtest]', 'rpcwhitelistdefault', 'rpcauth', 'rpcwhitelist']);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the services-only node directory carries the marker without which the site refuses to stop or delete it', () => {
  const marker = /^MARKER=(\S+)$/m.exec(readFileSync(SITE, 'utf8'));
  assert.ok(marker, 'the marker of run-site.sh');
  assert.equal(/^SITE_MARKER=(\S+)$/m.exec(source)[1], marker[1]);
  const body = /^bare_node_up\(\) \{[\s\S]*?^\}/m.exec(source)[0];
  // A directory without the marker is refused before anything else; a new one is marked before anything is put into it.
  const refusal = body.indexOf('! -f "${EXPLORER_STATE}/${SITE_MARKER}"');
  const mark = body.indexOf(': >"${EXPLORER_STATE}/${SITE_MARKER}"');
  assert.ok(refusal > 0 && refusal < body.indexOf('regtest-node/run.sh'));
  assert.ok(mark > refusal && mark < body.indexOf('"${EXPLORER_STATE}/bin" "${EXPLORER_STATE}/node"'));
});

test('a state directory it did not create is refused by every command and never deleted', () => {
  const base = mkdtempSync(join(tmpdir(), 'waystone-live-'));
  // Nothing of the machine is reached: `docker` is a stand-in that leaves a trace, and there is no explorer state.
  const bin = join(base, 'bin');
  const state = join(base, 'state');
  const trace = join(base, 'docker-called');
  mkdirSync(bin);
  mkdirSync(state);
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "$@" >>"${trace}"\n`, { mode: 0o755 });
  writeFileSync(join(state, 'precious'), 'data');
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    WAYSTONE_HARNESS: '1',
    WAYSTONE_LIVE_DIR: state,
    WAYSTONE_EXPLORER_DIR: join(base, 'no-explorer'),
    WAYSTONE_EVIDENCE_DIR: join(base, 'evidence'),
  };
  try {
    const commands = ['up', 'contract', 'site-smoke', 'test', 'down', 'status', 'check', 'node', 'sync', 'switch'];
    for (const command of [...commands, 'vanilla']) {
      const refused = run([command, 'stop'], env);
      assert.equal(refused.status, 1, command);
      assert.match(refused.stderr, /was not created by this script \(no \.created-by-run-live in it\)/, command);
    }
    assert.equal(readFileSync(join(state, 'precious'), 'utf8'), 'data');
    assert.equal(existsSync(trace), false);

    // Its own directory, the one with the mark, is deleted as a whole.
    writeFileSync(join(state, '.created-by-run-live'), '');
    const down = run(['down'], env);
    assert.equal(down.status, 0, down.stderr);
    assert.equal(existsSync(state), false);
    assert.equal(existsSync(trace), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('up marks a new state directory before anything is put into it', () => {
  const create = /^create_state\(\) \{[\s\S]*?^\}/m.exec(source)[0];
  assert.ok(create.indexOf('require_own_state') < create.indexOf('mkdir'));
  assert.ok(create.indexOf(': >"${STATE}/${MARKER}"') > create.indexOf('mkdir -m 0755 "${STATE}"'));
  const preflight = /^preflight\(\) \{[\s\S]*?^\}/m.exec(source)[0];
  assert.ok(preflight.indexOf('create_state') > 0);
  assert.ok(preflight.indexOf('create_state') < preflight.indexOf('"${RUN}" "${LOGS}" "${SRC}"'));
});

test('wallet-api and the sync get only the walletsync login, never a node cookie', () => {
  // Every write of node-target names the site's node-target, the harness's walletsync login or a copy of the default.
  const writes = source.split('\n').filter((line) => /node-target(\.default)?"?$/.test(line) && /(>|cp )/.test(line));
  assert.ok(writes.length >= 4);
  for (const line of writes) {
    assert.doesNotMatch(line, /regtest\/\.cookie/, line);
    assert.match(line, /SITE_STATE\}\/node-target|\$\{login\}|vanilla-login\/\.cookie|node-target\.default"/, line);
  }
  assert.match(source, /rpcwhitelistdefault=0/);
  assert.match(source, /RPC_WHITELIST\.walletsync/);
  assert.match(source, /echo "rpcwhitelist=walletsync:\$\{methods\}"/);
  // `check` and `test` prove it on the running stack: 403 for stop and sendtoaddress.
  assert.match(source, /for method in getblockcount stop sendtoaddress; do/);
  assert.match(/^check\(\) \{[\s\S]*?^\}/m.exec(source)[0], /sync_login_check/);
});

test('the network code comes from the pinned commit of waystone.info, before the site or the node is built', () => {
  const up = /^up\(\) \{[\s\S]*?^\}/m.exec(source)[0];
  assert.ok(up.indexOf('  waystone_info\n') > 0);
  assert.ok(up.indexOf('  waystone_info\n') < up.indexOf('explorer_up'));
  assert.match(source, /\[\[ -f "\$\{SITE_SCRIPT\}" \]\] \|\| waystone_info\n {4}site bash "\$\{SITE_SCRIPT\}" down/);
  // Nothing of the harness reads a copy of that code in this repository.
  assert.doesNotMatch(source, /\$\{(PACKAGE|HERE)\}\/(harness|\.\.)\/(site|explorer|regtest-node|fixtures)/);
  const fetch = readFileSync(CHECKOUT_SCRIPT, 'utf8');
  assert.match(fetch, /fixtures\/waystone\.info\/manifest\.json"$/m);
  assert.match(fetch, /fetch -q --depth 1 https:\/\/github\.com\/waystoneinfo\/waystone\.info\.git "\$\{commit\}"/);
});

/**
 * Runs waystone-info.sh in an empty directory without the internet: `npm` empties and fills node_modules as the real one
 * does, also through a link, with a file that names its arguments, and `git` is a stand-in that "fetches" a few files,
 * with the links of PLANT, or fails with FETCH_FAILS, and answers HEAD as the commit it is at.
 */
const withCheckout = (body) => {
  const base = mkdtempSync(join(tmpdir(), 'waystone-info-'));
  const bin = join(base, 'bin');
  const git = [
    '#!/bin/sh',
    'case "$3" in',
    '  fetch) if [ -n "$FETCH_FAILS" ]; then echo "no route to host" >&2; exit 128; fi ;;',
    '  checkout)',
    '    for file in content package.json package-lock.json; do echo fetched >"$2/$file"; done',
    '    if [ -n "$PLANT" ]; then',
    '      ln -s "$PLANT/sentinel" "$2/.created-by-waystone-info"; ln -s "$PLANT" "$2/node_modules"',
    '    fi ;;',
    '  rev-parse) echo "$HEAD" ;;',
    'esac',
  ];
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `${git.join('\n')}\n`, { mode: 0o755 });
  const npm = '#!/bin/sh\nrm -rf node_modules/*\nmkdir -p node_modules\necho "$@" >node_modules/arguments\n';
  writeFileSync(join(bin, 'npm'), npm, { mode: 0o755 });
  const parent = join(base, 'src');
  mkdirSync(parent);
  const directory = join(parent, 'waystone.info');
  const commitFile = join(base, 'commit');
  const manifest = new URL('../../../src/__tests__/fixtures/waystone.info/manifest.json', import.meta.url);
  const { commit } = JSON.parse(readFileSync(manifest, 'utf8'));
  const checkout = (env = {}, evidence = commitFile) =>
    spawnSync('bash', [CHECKOUT_SCRIPT, directory, evidence], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME, HEAD: commit, ...env },
    });
  const local = (path) => {
    mkdirSync(join(path, 'harness/site'), { recursive: true });
    writeFileSync(join(path, 'harness/site/run-site.sh'), '');
    for (const name of ['content', 'package.json', 'package-lock.json']) writeFileSync(join(path, name), 'local');
    return path;
  };
  try {
    body({ base, parent, directory, commitFile, commit, checkout, local });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
};
const contentOf = (directory) => readFileSync(join(directory, 'content'), 'utf8').trim();

test('the checkout of waystone.info is replaced as a whole, by the pinned commit or a local copy', () => {
  withCheckout(({ base, parent, directory, commitFile, commit, checkout, local }) => {
    const first = checkout();
    assert.equal(first.status, 0, first.stderr);
    assert.equal(contentOf(directory), 'fetched');
    assert.equal(readFileSync(commitFile, 'utf8').trim(), commit);

    writeFileSync(join(directory, 'stale'), '');
    const source = local(join(base, 'local'));
    const second = checkout({ WAYSTONE_INFO_DIR: source });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(contentOf(directory), 'local');
    assert.equal(existsSync(join(directory, 'stale')), false);
    assert.equal(readFileSync(commitFile, 'utf8').trim(), `local copy of ${source}`);
    assert.equal(contentOf(source), 'local');
    assert.deepEqual(readdirSync(parent), ['waystone.info']);
  });
});

test('a failed fetch or a wrong commit keeps the checkout before, with which `down` stops the site', () => {
  withCheckout(({ parent, directory, commitFile, commit, checkout }) => {
    const none = checkout({ FETCH_FAILS: '1' });
    assert.notEqual(none.status, 0);
    assert.deepEqual(readdirSync(parent), []);

    assert.equal(checkout().status, 0);
    writeFileSync(join(directory, 'content'), 'before');
    const wrong = '0'.repeat(40);
    for (const [env, message] of [
      [{ FETCH_FAILS: '1' }, /no route to host/],
      [{ HEAD: wrong }, new RegExp(`fetched ${wrong} instead of ${commit}`)],
    ]) {
      const failed = checkout(env);
      assert.notEqual(failed.status, 0);
      assert.match(failed.stderr, message);
      assert.equal(contentOf(directory), 'before');
      assert.equal(readFileSync(commitFile, 'utf8').trim(), commit);
      assert.deepEqual(readdirSync(parent), ['waystone.info']);
    }
  });
});

test('a directory waystone-info.sh did not create is refused and stays as it is', () => {
  withCheckout(({ parent, directory, checkout, local }) => {
    local(directory);
    for (const env of [{}, { WAYSTONE_INFO_DIR: directory }]) {
      const refused = checkout(env);
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /was not created by this script \(no \.created-by-waystone-info in it\)/);
      assert.equal(contentOf(directory), 'local');
      assert.deepEqual(readdirSync(parent), ['waystone.info']);
    }
  });
});

test('a WAYSTONE_INFO_DIR that is, holds or is in the directory to replace, or is no checkout, is refused', () => {
  withCheckout(({ base, parent, directory, checkout, local }) => {
    assert.equal(checkout().status, 0);
    const inside = join(directory, 'mine');
    const link = join(base, 'link');
    for (const path of [directory, inside, parent]) local(path);
    symlinkSync(inside, link);
    for (const path of [directory, inside, parent, link]) {
      const refused = checkout({ WAYSTONE_INFO_DIR: path });
      assert.equal(refused.status, 1, path);
      assert.match(refused.stderr, /are the same or one is in the other; nothing was changed/, path);
      assert.equal(contentOf(path), 'local');
    }
    const missing = checkout({ WAYSTONE_INFO_DIR: join(base, 'missing') });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /is no checkout of waystone\.info; nothing was changed/);
    assert.equal(contentOf(directory), 'local');
  });
});

const MARK = '.created-by-waystone-info';
/** A directory outside the checkout with a file that nothing may change; `intact` checks that it is as it was. */
const outside = (base) => {
  const directory = join(base, 'outside');
  const sentinel = join(directory, 'sentinel');
  mkdirSync(directory);
  writeFileSync(sentinel, 'untouched');
  const intact = () => {
    assert.deepEqual(readdirSync(directory), ['sentinel']);
    assert.equal(readFileSync(sentinel, 'utf8'), 'untouched');
  };
  return { directory, sentinel, intact };
};

test('links in a local or fetched checkout at the names the script writes are replaced, never followed', () => {
  withCheckout(({ base, directory, commitFile, commit, checkout, local }) => {
    const target = outside(base);
    const source = local(join(base, 'local'));
    symlinkSync(target.sentinel, join(source, MARK));
    symlinkSync(target.directory, join(source, 'node_modules'));
    for (const name of ['package.json', 'package-lock.json']) {
      rmSync(join(source, name));
      symlinkSync(target.sentinel, join(source, name));
    }
    for (const [env, evidence] of [
      [{ WAYSTONE_INFO_DIR: source }, `local copy of ${source}`],
      [{ PLANT: target.directory }, commit],
    ]) {
      rmSync(commitFile, { force: true });
      symlinkSync(target.sentinel, commitFile);
      const result = checkout(env);
      assert.equal(result.status, 0, result.stderr);
      target.intact();
      for (const file of [join(directory, MARK), commitFile]) {
        assert.ok(lstatSync(file).isFile(), file);
        assert.equal(readFileSync(file, 'utf8').trim(), evidence);
      }
      assert.ok(lstatSync(join(directory, 'node_modules')).isDirectory());
      assert.match(readFileSync(join(directory, 'node_modules/arguments'), 'utf8'), /^ci .*--ignore-scripts/);
    }
  });
});

test('a mark that is a link does not make a directory the own one of the script', () => {
  withCheckout(({ base, directory, checkout, local }) => {
    const target = outside(base);
    symlinkSync(target.sentinel, join(local(directory), MARK));
    const refused = checkout();
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /was not created by this script/);
    assert.equal(contentOf(directory), 'local');
    target.intact();
  });
});

test('a COMMIT_FILE in the checkout, also through a link, or without a place is refused', () => {
  withCheckout(({ base, parent, directory, checkout }) => {
    assert.equal(checkout().status, 0);
    writeFileSync(join(directory, 'content'), 'before');
    const link = join(base, 'link');
    symlinkSync(directory, link);
    for (const evidence of [join(directory, 'commit'), join(link, 'commit'), base, join(base, 'missing/commit')]) {
      const refused = checkout({}, evidence);
      assert.equal(refused.status, 1, evidence);
      assert.match(refused.stderr, /COMMIT_FILE .* nothing was changed/, evidence);
      assert.equal(contentOf(directory), 'before');
      assert.deepEqual(readdirSync(parent), ['waystone.info']);
    }
  });
});

test('the long build steps have limits that cover a cold build on 2 cores', () => {
  assert.match(source, /^SITE_UP_LIMIT_S=10800$/m);
  assert.match(source, /^NODE_BUILD_LIMIT_S=7200$/m);
  assert.match(source, /bounded "\$\{SITE_UP_LIMIT_S\}" "site up"/);
  assert.match(source, /bounded "\$\{NODE_BUILD_LIMIT_S\}" "node build"/);
  assert.doesNotMatch(source, /bounded 3600/);
});

test('every published port of Docker and every listener in the script names 127.0.0.1', () => {
  assert.match(source, /-p "127\.0\.0\.1:\$\{PG_PORT\}:5432"/);
  assert.match(source, /BIND=127\.0\.0\.1/);
  assert.match(source, /SYNC_HEALTH_HOST=127\.0\.0\.1/);
  assert.doesNotMatch(source, /0\.0\.0\.0/);
});

const shellcheck = spawnSync('shellcheck', ['--version']);
test('shellcheck is clean', { skip: shellcheck.error ? 'shellcheck is not installed' : false }, () => {
  const result = spawnSync('shellcheck', ['-x', SCRIPT, CHECKOUT_SCRIPT], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout);
});
