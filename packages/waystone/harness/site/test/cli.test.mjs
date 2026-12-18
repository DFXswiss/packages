import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { faucetConfig, intEnv, main, retry } from '../lib/cli.mjs';
import { FAUCET_DEFAULTS } from '../lib/faucet.mjs';
import { EXPLORER_SNIPPET } from '../lib/pages.mjs';
import { listenLoopback } from '../lib/http.mjs';
import { p2trKey, hexToBytes } from '../lib/tx.mjs';

const BIN = fileURLToPath(new URL('../bin/site.mjs', import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'waystone-site-'));
const quiet = () => {
  const lines = [];
  return { lines, log: (m) => lines.push(String(m)), error: (m) => lines.push(`E ${m}`) };
};

test('intEnv, faucetConfig, retry', async () => {
  assert.equal(intEnv({}, 'X', 5, 0, 10), 5);
  assert.equal(intEnv({ X: '' }, 'X', 5, 0, 10), 5);
  assert.equal(intEnv({ X: '7' }, 'X', 5, 0, 10), 7);
  for (const bad of ['11', '-1', '1.5', 'abc']) assert.throws(() => intEnv({ X: bad }, 'X', 5, 0, 10), /X must be/);
  assert.deepEqual(faucetConfig({}), FAUCET_DEFAULTS);
  const custom = faucetConfig({ FAUCET_MAX_SATS: '50000', FAUCET_DEFAULT_SATS: '90000', FAUCET_GLOBAL_PER_HOUR: '2' });
  assert.equal(custom.maxSats, 50_000);
  assert.equal(custom.defaultSats, 50_000);
  assert.equal(custom.globalPerHour, 2);
  let n = 0;
  const io = quiet();
  assert.equal(await retry(async () => (++n < 3 ? Promise.reject(new Error(`no ${n}`)) : 'yes'), 5, 1, io.log), 'yes');
  assert.deepEqual(io.lines, ['retry 1/5: no 1', 'retry 2/5: no 2']);
  await assert.rejects(
    retry(async () => Promise.reject(new Error('never')), 2, 1, io.log),
    /never/,
  );
});

test('rpcauth, faucet-init, render, inject, usage', async () => {
  const dir = tmp();
  const io = quiet();
  assert.equal(await main(['rpcauth', 'faucet', join(dir, 'svc', 'rpc.json')], {}, io), 0);
  const login = JSON.parse(readFileSync(join(dir, 'svc', 'rpc.json'), 'utf8'));
  assert.equal(login.user, 'faucet');
  assert.equal(statSync(join(dir, 'svc', 'rpc.json')).mode & 0o777, 0o600);
  assert.match(io.lines[0], /^faucet:[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.ok(!io.lines[0].includes(login.password));

  assert.equal(await main(['faucet-init', join(dir, 'f')], {}, io), 0);
  const address = io.lines[1];
  assert.match(address, /^bcrt1p/);
  assert.equal(await main(['faucet-init', join(dir, 'f')], {}, io), 0);
  assert.equal(io.lines[2], address); // the key stays
  const secret = JSON.parse(readFileSync(join(dir, 'f', 'key.json'), 'utf8')).secret;
  assert.ok(!io.lines.some((line) => line.includes(secret)));
  assert.equal(p2trKey(hexToBytes(secret), 'bcrt').address, address);

  const www = join(dir, 'www');
  assert.equal(
    await main(['render', www], { CORE_PATCH_SHA256: 'c'.repeat(64), BRANDING_PATCH_SHA256: 'b'.repeat(64) }, io),
    0,
  );
  assert.ok(
    readFileSync(join(www, 'docs', 'index.html'), 'utf8').includes('http://127.0.0.1:4080/api/blocks/tip/height'),
  );
  await main(
    ['render', www],
    {
      WAYSTONE_SITE_URL: 'http://waystone.localhost:4080/',
      WAYSTONE_APP_URL: 'http://app.localhost/',
      WAYSTONE_SOURCE_REF: 'r1',
    },
    io,
  );
  const docs = readFileSync(join(www, 'docs', 'index.html'), 'utf8');
  assert.ok(docs.includes('http://waystone.localhost:4080/api/') && docs.includes('http://app.localhost/'));
  assert.ok(readFileSync(join(www, 'licenses', 'index.html'), 'utf8').includes('r1'));

  const html = join(dir, 'index.html');
  writeFileSync(html, '<html><body>x</body></html>');
  assert.equal(await main(['inject', html], {}, io), 0);
  await main(['inject', html], {}, io);
  assert.equal(readFileSync(html, 'utf8'), `<html><body>x${EXPLORER_SNIPPET}</body></html>`);

  assert.equal(await main(['nope'], {}, io), 2);
  assert.match(io.lines.at(-1), /^E usage/);
});

/** A fake node RPC on loopback that answers like the patched node for the three services. */
async function fakeNode(key) {
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { method, params } = JSON.parse(body);
      calls.push({ method, auth: req.headers.authorization });
      const result = {
        scantxoutset: {
          height: 300,
          unspents: [{ txid: 'ab'.repeat(32), vout: 0, amount: 1, height: 10, coinbase: false }],
        },
        getblockcount: 300,
        sendrawtransaction: 'txid',
        generatetoaddress: ['blockhash'],
        getblockchaininfo: { chain: 'regtest', waystone_experimental: true, blocks: 300, bestblockhash: 'h', time: 1 },
        getnetworkinfo: { subversion: 's', connections: 0 },
        getmempoolinfo: { size: 0 },
      }[method];
      res.end(JSON.stringify({ result, error: null, params }));
    });
  });
  const port = await listenLoopback(server, 0);
  return { server, port, calls, key };
}

test('faucet, producer and status services against a node RPC on loopback', async () => {
  const dir = tmp();
  const io = quiet();
  await main(['faucet-init', join(dir, 'faucet')], {}, io);
  for (const name of ['faucet', 'producer', 'status']) {
    await main(['rpcauth', name, join(dir, name, 'rpc.json')], {}, io);
  }
  const node = await fakeNode();
  const base = { WAYSTONE_RPC_PORT: String(node.port), WAYSTONE_BLOCK_INTERVAL_S: '0' };
  const handles = [];
  const started = (h) => handles.push(h);
  assert.equal(
    await main(
      ['faucet'],
      { ...base, FAUCET_DIR: join(dir, 'faucet'), FAUCET_PORT: '0', WAYSTONE_RETRIES: '2' },
      io,
      started,
    ),
    0,
  );
  assert.equal(
    await main(['producer'], { ...base, PRODUCER_DIR: join(dir, 'producer'), PRODUCER_PORT: '0' }, io, started),
    0,
  );
  assert.equal(await main(['status'], { ...base, STATUS_DIR: join(dir, 'status'), STATUS_PORT: '0' }, io, started), 0);
  const [faucet, producer, status] = handles;
  assert.equal(faucet.faucet.info().coins, 1);
  await producer.producer.tick();
  assert.equal(producer.producer.health().lastHash, 'blockhash');
  const login = JSON.parse(readFileSync(join(dir, 'producer', 'rpc.json'), 'utf8'));
  const producerAuth = `Basic ${Buffer.from(`producer:${login.password}`).toString('base64')}`;
  assert.ok(node.calls.some((c) => c.method === 'generatetoaddress' && c.auth === producerAuth));
  const statusPort = status.server.address().port;
  const json = await (await fetch(`http://127.0.0.1:${statusPort}/status.json`)).json();
  assert.equal(json.services.node.ok, true);
  for (const h of handles) h.server.close();
  // The node does not answer: the faucet gives up after WAYSTONE_RETRIES.
  node.server.close();
  await assert.rejects(
    main(
      ['faucet'],
      { ...base, FAUCET_DIR: join(dir, 'faucet'), FAUCET_PORT: '0', WAYSTONE_RETRIES: '1' },
      io,
      started,
    ),
    /fetch failed|ECONNREFUSED/,
  );
  assert.ok(io.lines.some((line) => /^faucet on 127\.0\.0\.1:\d+$/.test(line)));
});

test('bin/site.mjs: exit codes, and a service that ends cleanly on SIGTERM', async () => {
  const usage = spawnSync(process.execPath, [BIN], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
  const dir = tmp();
  const init = spawnSync(process.execPath, [BIN, 'faucet-init', dir], { encoding: 'utf8' });
  assert.equal(init.status, 0);
  assert.match(init.stdout, /^bcrt1p/);
  assert.ok(existsSync(join(dir, 'key.json')));
  spawnSync(process.execPath, [BIN, 'rpcauth', 'status', join(dir, 'rpc.json')]);
  const child = spawn(process.execPath, [BIN, 'status'], {
    env: { ...process.env, STATUS_DIR: dir, STATUS_PORT: '0', WAYSTONE_RPC_PORT: '1' },
  });
  await new Promise((resolve) => child.stdout.on('data', (d) => /status on/.test(String(d)) && resolve()));
  child.kill('SIGTERM');
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 0);
});
