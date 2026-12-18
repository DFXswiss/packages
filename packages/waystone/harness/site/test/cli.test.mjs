import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { intEnv, main } from '../lib/cli.mjs';
import { EXPLORER_SNIPPET } from '../lib/pages.mjs';
import { listenLoopback } from '../lib/http.mjs';
import { BURN_ADDRESS } from '../lib/network.mjs';

const BIN = fileURLToPath(new URL('../bin/site.mjs', import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'waystone-site-'));
const quiet = () => {
  const lines = [];
  return { lines, log: (m) => lines.push(String(m)), error: (m) => lines.push(`E ${m}`) };
};

test('intEnv', () => {
  assert.equal(intEnv({}, 'X', 5, 0, 10), 5);
  assert.equal(intEnv({ X: '' }, 'X', 5, 0, 10), 5);
  assert.equal(intEnv({ X: '7' }, 'X', 5, 0, 10), 7);
  for (const bad of ['11', '-1', '1.5', 'abc']) assert.throws(() => intEnv({ X: bad }, 'X', 5, 0, 10), /X must be/);
});

test('rpcauth (JSON and cookie form), render, brand, usage; there is no faucet command', async () => {
  const dir = tmp();
  const io = quiet();
  assert.equal(await main(['rpcauth', 'producer', join(dir, 'svc', 'rpc.json')], {}, io), 0);
  const login = JSON.parse(readFileSync(join(dir, 'svc', 'rpc.json'), 'utf8'));
  assert.equal(login.user, 'producer');
  assert.equal(statSync(join(dir, 'svc', 'rpc.json')).mode & 0o777, 0o600);
  assert.match(io.lines[0], /^producer:[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.ok(!io.lines[0].includes(login.password));

  const www = join(dir, 'www');
  assert.equal(
    await main(['render', www], { CORE_PATCH_SHA256: 'c'.repeat(64), BRANDING_PATCH_SHA256: 'b'.repeat(64) }, io),
    0,
  );
  assert.ok(
    readFileSync(join(www, 'docs', 'index.html'), 'utf8').includes('http://127.0.0.1:4080/api/blocks/tip/height'),
  );
  assert.equal(existsSync(join(www, 'faucet')), false);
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
  writeFileSync(html, '<html><head><link id="canonical" rel="canonical" href="https://x"></head><body>x</body></html>');
  assert.equal(await main(['brand', html], {}, io), 0);
  await main(['brand', html], { WAYSTONE_SITE_URL: 'http://other/' }, io);
  const branded = readFileSync(html, 'utf8');
  assert.ok(branded.includes(`x${EXPLORER_SNIPPET}`));
  assert.ok(branded.includes('href="http://127.0.0.1:4080/"'));
  assert.equal(branded.split(EXPLORER_SNIPPET).length, 2);

  const cookie = join(dir, 'electrs', '.cookie');
  assert.equal(await main(['rpcauth', 'electrs', cookie, 'cookie'], {}, io), 0);
  assert.match(readFileSync(cookie, 'utf8'), /^electrs:[0-9a-f]{64}$/);
  assert.equal(statSync(cookie).mode & 0o777, 0o600);

  for (const removed of ['faucet', 'faucet-init', 'inject', 'nope']) {
    assert.equal(await main([removed], {}, io), 2);
    assert.match(
      io.lines.at(-1),
      /^E usage: site\.mjs rpcauth\|producer\|submit-token\|fund\|status\|render\|brand\|listeners$/,
    );
  }
});

/** A fake node RPC on loopback that answers like the patched node for the two services. */
async function fakeNode() {
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { method, params } = JSON.parse(body);
      calls.push({ method, params, auth: req.headers.authorization });
      const result = {
        getblockcount: 300,
        generatetoaddress: ['blockhash'],
        generateblock: { hash: 'blockhash2' },
        decoderawtransaction: { txid: 't'.repeat(64), hash: 'w'.repeat(64), vin: [{}] },
        getblockchaininfo: { chain: 'regtest', waystone_experimental: true, blocks: 300, bestblockhash: 'h', time: 1 },
        getnetworkinfo: { subversion: 's', connections: 0 },
        getmempoolinfo: { size: 0 },
      }[method];
      res.end(JSON.stringify({ result, error: null }));
    });
  });
  const port = await listenLoopback(server, 0);
  return { server, port, calls };
}

test('producer and status services against a node RPC on loopback, each with its own login', async () => {
  const dir = tmp();
  const io = quiet();
  for (const name of ['producer', 'status']) await main(['rpcauth', name, join(dir, name, 'rpc.json')], {}, io);
  const node = await fakeNode();
  const base = { WAYSTONE_RPC_PORT: String(node.port), WAYSTONE_BLOCK_INTERVAL_S: '0' };
  const handles = [];
  const started = (h) => handles.push(h);
  assert.equal(
    await main(['producer'], { ...base, PRODUCER_DIR: join(dir, 'producer'), PRODUCER_PORT: '0' }, io, started),
    0,
  );
  assert.equal(await main(['status'], { ...base, STATUS_DIR: join(dir, 'status'), STATUS_PORT: '0' }, io, started), 0);
  const [producer, status] = handles;
  await producer.producer.tick();
  assert.equal(producer.producer.health().lastHash, 'blockhash');
  const login = JSON.parse(readFileSync(join(dir, 'producer', 'rpc.json'), 'utf8'));
  const producerAuth = `Basic ${Buffer.from(`producer:${login.password}`).toString('base64')}`;
  assert.ok(node.calls.some((c) => c.method === 'generatetoaddress' && c.auth === producerAuth));
  const statusPort = status.server.address().port;
  const json = await (await fetch(`http://127.0.0.1:${statusPort}/status.json`)).json();
  assert.equal(json.services.node.ok, true);
  for (const h of handles) h.server.close();
  node.server.close();
  assert.ok(io.lines.some((line) => /^producer on 127\.0\.0\.1:\d+$/.test(line)));
});

test('submit-token (0600, never printed), fund (one pending request), producer with the submission queue', async () => {
  const dir = tmp();
  const io = quiet();
  const tokenFile = join(dir, 'submit.token');
  assert.equal(await main(['submit-token', tokenFile], {}, io), 0);
  const token = readFileSync(tokenFile, 'utf8').trim();
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  assert.ok(!io.lines.join('\n').includes(token));

  const producerDir = join(dir, 'producer');
  await main(['rpcauth', 'producer', join(producerDir, 'rpc.json')], {}, io);
  assert.equal(await main(['fund', 'nope'], { PRODUCER_DIR: producerDir }, io), 1);
  assert.match(io.lines.at(-1), /^E fund: not a bcrt1… address: nope$/);
  assert.equal(await main(['fund', BURN_ADDRESS], { PRODUCER_DIR: producerDir }, io), 0);
  assert.match(io.lines.at(-1), /spendable after 100 confirmations \(about 50 min at 30 s per block\)/);
  assert.equal(await main(['fund', BURN_ADDRESS], { PRODUCER_DIR: producerDir }, io), 1);
  assert.match(io.lines.at(-1), /already pending/);
  assert.equal(await main(['fund', BURN_ADDRESS], {}, io), 1);

  const node = await fakeNode();
  const handles = [];
  const env = {
    WAYSTONE_RPC_PORT: String(node.port),
    WAYSTONE_BLOCK_INTERVAL_S: '0',
    PRODUCER_DIR: producerDir,
    PRODUCER_PORT: '0',
    WAYSTONE_SUBMIT_TOKEN_FILE: tokenFile,
    WAYSTONE_SUBMIT_PORT: '0',
    WAYSTONE_SUBMIT_QUEUE_MAX: '5',
    WAYSTONE_SUBMIT_BLOCK_MAX_TXS: '3',
  };
  assert.equal(await main(['producer'], env, io, (h) => handles.push(h)), 0);
  assert.ok(io.lines.some((line) => /^producer submission queue on 127\.0\.0\.1:\d+$/.test(line)));
  const [{ server, producer, submitServer }] = handles;
  const submitPort = submitServer.address().port;
  const posted = await fetch(`http://127.0.0.1:${submitPort}/v1/submit`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ hex: 'abcd' }),
  });
  assert.equal(posted.status, 202);
  assert.equal((await posted.json()).txid, 't'.repeat(64));
  await producer.tick(); // the funding request first
  assert.equal(node.calls.at(-1).method, 'generatetoaddress');
  assert.deepEqual(node.calls.at(-1).params, [1, BURN_ADDRESS]);
  await producer.tick(); // then the queued tx
  assert.deepEqual(node.calls.at(-1), {
    method: 'generateblock',
    params: [BURN_ADDRESS, ['abcd']],
    auth: node.calls.at(-2).auth,
  });
  assert.equal(producer.health().queue.mined, 1);
  // the producer's file of state is 0600 in its directory
  assert.equal(statSync(join(producerDir, 'queue.json')).mode & 0o777, 0o600);
  server.close();
  submitServer.close();
  node.server.close();
  // without the token file there is no submission listener
  const plain = [];
  await main(['producer'], { ...env, WAYSTONE_SUBMIT_TOKEN_FILE: '', PRODUCER_PORT: '0' }, quiet(), (h) =>
    plain.push(h),
  );
  assert.equal(plain[0].submitServer, undefined);
  plain[0].server.close();
  // the queue bound is at most 1000 (queue.json is rewritten whole on every change)
  await assert.rejects(main(['producer'], { ...env, WAYSTONE_SUBMIT_QUEUE_MAX: '1001' }, quiet()), /from 1 to 1000/);
});

test('bin/site.mjs: exit codes, and a service that ends cleanly on SIGTERM', async () => {
  const usage = spawnSync(process.execPath, [BIN], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
  const dir = tmp();
  const auth = spawnSync(process.execPath, [BIN, 'rpcauth', 'status', join(dir, 'rpc.json')], { encoding: 'utf8' });
  assert.equal(auth.status, 0);
  assert.match(auth.stdout, /^status:/);
  const child = spawn(process.execPath, [BIN, 'status'], {
    env: { ...process.env, STATUS_DIR: dir, STATUS_PORT: '0', WAYSTONE_RPC_PORT: '1' },
  });
  await new Promise((resolve) => child.stdout.on('data', (d) => /status on/.test(String(d)) && resolve()));
  child.kill('SIGTERM');
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 0);
});
