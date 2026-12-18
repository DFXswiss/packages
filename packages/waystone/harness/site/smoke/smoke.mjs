// The end-to-end check of waystone.info (run by `run-site.sh smoke` against the running site, as root): every route,
// the blocked routes, the docs examples verbatim, the faucet's success and each of its limits (clients from distinct
// loopback addresses 127.0.0.x), a relayed transaction mined by the producer and visible in the API and the explorer UI
// (Playwright screenshots), the mempool policy for P2MR spends, and no mainnet strings in API answers. The second node,
// the listeners and the firewall counters are checked by run-site.sh. Evidence: $EVIDENCE/smoke.json, screenshots/.
import { request as httpRequest } from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1';
import { encodeSegwitAddress, segwitScript } from '../lib/bech32.mjs';
import { FAUCET_DEFAULTS } from '../lib/faucet.mjs';
import { HRP } from '../lib/network.mjs';
import { unesc } from '../lib/pages.mjs';
import { bytesToHex, keyPathSigHash, p2trKey, randomSecret, serializeTx, txidOf } from '../lib/tx.mjs';

const { EVIDENCE, PLAYWRIGHT_DIR, WAYSTONE_PACKAGE } = process.env;
const SITE = new URL(process.env.WAYSTONE_SITE_URL ?? 'http://127.0.0.1:4080/');
const BASE = SITE.href;
const w = createRequire(join(WAYSTONE_PACKAGE, 'package.json'))('./dist/index.js');
const { chromium } = createRequire(join(PLAYWRIGHT_DIR, 'package.json'))('playwright');
const shots = join(EVIDENCE, 'screenshots');
mkdirSync(shots, { recursive: true });

const results = [];
const facts = {};
const apiBodies = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, pass: true, detail });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, pass: false, error: error.message });
    console.log(`FAIL ${name}: ${error.message}`);
  }
}
function must(condition, what) {
  if (!condition) throw new Error(what);
}

/** One HTTP request to the site from `localAddress` (a loopback address: each is its own client for the limits). */
function call(method, path, { body, headers = {}, localAddress = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: SITE.hostname,
        port: SITE.port || 80,
        method,
        path: new URL(path, BASE).pathname + new URL(path, BASE).search,
        headers,
        localAddress,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }),
        );
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
async function api(path) {
  const response = await call('GET', path);
  must(response.status === 200, `GET ${path}: HTTP ${response.status}`);
  apiBodies.push({ path, text: response.text });
  return response.text;
}
const json = async (path) => JSON.parse(await api(path));
const p2mrAddress = () => encodeSegwitAddress(HRP, 2, randomBytes(32));
function claim(localAddress, address, amount) {
  return call('POST', '/faucet/api/claim', {
    localAddress,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(amount === undefined ? { address } : { address, amount }),
  });
}
async function waitFor(what, fn, timeoutMs = 150_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(2000);
  }
}

// 1. Routes.
const PAGES = ['/', '/docs/', '/faucet/', '/network/', '/node/', '/status', '/licenses/', '/tx/0000'];
for (const path of PAGES) {
  await check(`page ${path}`, async () => {
    const response = await call('GET', path);
    must(response.status === 200, `HTTP ${response.status}`);
    must(/waystone/i.test(response.text), 'no Waystone identity in the page');
    must(
      !/mempool\.space|mutinynet|fractal/i.test(response.text.replace(/Mempool Space K\.K\./g, '')),
      'third-party branding',
    );
    return { bytes: response.text.length };
  });
}
for (const path of [
  '/status.json',
  '/api/blocks/tip/height',
  '/api/blocks',
  '/api/mempool',
  '/api/v1/backend-info',
  '/api/v1/fees/recommended',
  '/faucet/api/info',
]) {
  await check(`route ${path}`, async () => ({ bytes: (await api(path)).length }));
}
for (const path of [
  '/node/waystone-experimental-v31.3.patch',
  '/licenses/waystone-branding-v3.3.2.patch',
  '/licenses/LICENSES.md',
]) {
  await check(`file ${path}`, async () => {
    const response = await call('GET', path);
    must(response.status === 200 && response.text.length > 100, `HTTP ${response.status}`);
    return { bytes: response.text.length };
  });
}
await check(
  'blocked routes: electrs internals, services API, huge histories, no node RPC behind the site',
  async () => {
    const internal = await call('GET', '/api/internal/blocks/tip/height');
    const services = await call('GET', '/api/v1/services/accelerator/accelerations');
    const many = await call('GET', `/api/address/${p2mrAddress()}/txs?max_txs=5000`);
    const rpc = await call('POST', '/', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '1.0', id: 'x', method: 'getblockchaininfo', params: [] }),
    });
    must(internal.status === 404, `/api/internal: ${internal.status}`);
    must(services.status === 404, `/api/v1/services: ${services.status}`);
    must(many.status === 400, `max_txs=5000: ${many.status}`);
    must(!/"result"\s*:/.test(rpc.text), 'a JSON-RPC answer behind /');
    return { internal: internal.status, services: services.status, maxTxs: many.status, rpcPost: rpc.status };
  },
);
await check('status.json: every service ok, Waystone network, experimental rules on', async () => {
  const status = await json('/status.json');
  must(status.ok === true, `not ok: ${JSON.stringify(status.services)}`);
  must(status.network.name === 'Waystone' && status.services.node.waystoneExperimental === true, 'network facts');
  facts.statusAtStart = status;
  return { tip: status.tip };
});

// 2. The docs examples, verbatim from the served page.
await check('docs examples run verbatim', async () => {
  const html = (await call('GET', '/docs/')).text;
  const blocks = [
    ...html.matchAll(
      /<pre class="example" data-example-id="([^"]+)" data-lang="([^"]+)" data-expect="([^"]+)">([\s\S]*?)<\/pre>/g,
    ),
  ];
  must(blocks.length >= 8, `only ${blocks.length} examples on /docs/`);
  const ran = [];
  for (const [, id, lang, expect, code] of blocks) {
    const source = unesc(code);
    const run =
      lang === 'sh'
        ? spawnSync('bash', ['-c', source], { encoding: 'utf8', timeout: 180_000 })
        : spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', timeout: 180_000 });
    const output = `${run.stdout}${run.stderr}`;
    apiBodies.push({ path: `docs:${id}`, text: run.stdout });
    must(run.status === 0, `${id}: exit ${run.status}: ${output.slice(0, 300)}`);
    must(
      new RegExp(unesc(expect)).test(output),
      `${id}: output does not match ${unesc(expect)}: ${output.slice(0, 300)}`,
    );
    ran.push({ id, lang, output: output.slice(0, 200) });
  }
  facts.docs = ran;
  return ran.map((r) => r.id);
});

// 3. Faucet: success, then each limit.
const smokeKey = p2trKey(randomSecret(), HRP);
const addressA = p2mrAddress();
let smokePayment;
await check('faucet pays a P2MR address and the smoke key', async () => {
  const a = await claim('127.0.0.2', addressA);
  must(a.status === 200, `claim A: ${a.status} ${a.text}`);
  const s = await claim('127.0.0.3', smokeKey.address, 200_000);
  must(s.status === 200, `claim S: ${s.status} ${s.text}`);
  smokePayment = JSON.parse(s.text);
  return { a: JSON.parse(a.text), s: smokePayment };
});
await check('faucet limit per address: 429 with Retry-After', async () => {
  const again = await claim('127.0.0.4', addressA);
  must(again.status === 429 && JSON.parse(again.text).reason === 'address', `${again.status} ${again.text}`);
  must(Number(again.headers['retry-after']) > 0, 'Retry-After');
  return { retryAfter: again.headers['retry-after'] };
});
await check('faucet limit per client IP: 429 with Retry-After', async () => {
  for (let i = 1; i < FAUCET_DEFAULTS.perIpPerHour; i++) {
    const ok = await claim('127.0.0.2', p2mrAddress());
    must(ok.status === 200, `claim ${i}: ${ok.status} ${ok.text}`);
  }
  const over = await claim('127.0.0.2', p2mrAddress());
  must(over.status === 429 && JSON.parse(over.text).reason === 'ip', `${over.status} ${over.text}`);
  must(Number(over.headers['retry-after']) > 0, 'Retry-After');
  return { retryAfter: over.headers['retry-after'] };
});
await check('faucet refuses an amount above the maximum, a bad address and an oversized request', async () => {
  const big = await claim('127.0.0.5', p2mrAddress(), FAUCET_DEFAULTS.maxSats + 1);
  const bad = await claim('127.0.0.5', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4');
  const huge = await call('POST', '/faucet/api/claim', {
    localAddress: '127.0.0.5',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: p2mrAddress(), pad: 'x'.repeat(2048) }),
  });
  must(big.status === 400 && JSON.parse(big.text).error === 'invalid-amount', `max: ${big.status} ${big.text}`);
  must(bad.status === 400 && JSON.parse(bad.text).error === 'invalid-address', `mainnet address: ${bad.status}`);
  must(huge.status === 413, `size: ${huge.status}`);
  return { max: big.status, mainnetAddress: bad.status, size: huge.status };
});

// 4. Relay: spend the smoke key's coin to a P2MR address through POST /api/tx; the producer mines it.
const leafKey = schnorr.utils.randomPrivateKey();
const tree = w.p2mrTree({ script: w.checksigLeafScript(schnorr.getPublicKey(leafKey)), leafVersion: 0xc0 });
const p2mr = { address: w.p2mrAddress(tree.merkleRoot, 'regtest'), script: w.p2mrScriptPubKey(tree.merkleRoot) };
let relayed;
await check('relay: POST /api/tx enters the mempool', async () => {
  must(smokePayment, 'no faucet payment to spend');
  const parent = await json(`/api/tx/${smokePayment.txid}`);
  const vout = parent.vout.findIndex((o) => o.scriptpubkey === bytesToHex(smokeKey.script));
  must(vout >= 0, 'the faucet output to the smoke key');
  const amount = BigInt(parent.vout[vout].value);
  const tx = {
    version: 2,
    inputs: [{ txid: smokePayment.txid, vout, sequence: 0xfffffffd, witness: [] }],
    outputs: [{ amount: amount - 1_000n, script: p2mr.script }],
    lockTime: 0,
  };
  tx.inputs[0].witness = [smokeKey.sign(keyPathSigHash(tx, 0, [{ amount, script: smokeKey.script }]))];
  const response = await call('POST', '/api/tx', { body: bytesToHex(serializeTx(tx)) });
  must(
    response.status === 200 && response.text.trim() === txidOf(tx),
    `POST /api/tx: ${response.status} ${response.text}`,
  );
  const mempool = await json('/api/mempool/txids');
  relayed = { txid: txidOf(tx), amount: amount - 1_000n, address: p2mr.address };
  return { txid: relayed.txid, inMempoolList: mempool.includes(relayed.txid) };
});
await check('relay: the producer mines it; the API shows it in its block and in the address history', async () => {
  must(relayed, 'nothing relayed');
  const status = await waitFor('the confirmation', async () => {
    const s = JSON.parse((await call('GET', `/api/tx/${relayed.txid}/status`)).text);
    return s.confirmed ? s : undefined;
  });
  const txids = await json(`/api/block/${status.block_hash}/txids`);
  const history = await json(`/api/address/${relayed.address}/txs`);
  const utxo = await json(`/api/address/${relayed.address}/utxo`);
  must(txids.includes(relayed.txid), 'txid in the block');
  must(
    history.some((t) => t.txid === relayed.txid),
    'txid in the address history',
  );
  must(
    utxo.some((u) => u.txid === relayed.txid),
    'unspent output of the address',
  );
  Object.assign(relayed, { blockHash: status.block_hash, height: status.block_height });
  return relayed;
});
await check('policy: a valid P2MR spend is refused by the mempool (non-standard), as /network/ states', async () => {
  must(relayed?.blockHash, 'no confirmed P2MR coin');
  const leaf = tree.leaves[0];
  const tx = {
    version: 2,
    inputs: [
      {
        txid: w.hexToBytes(relayed.txid).reverse(),
        vout: 0,
        scriptSig: new Uint8Array(0),
        sequence: 0xfffffffd,
        witness: [],
      },
    ],
    outputs: [{ amount: relayed.amount - 1_000n, script: smokeKey.script }],
    lockTime: 0,
  };
  const prevouts = [{ amount: relayed.amount, script: p2mr.script }];
  const sighash = w.p2mrSigHash({ tx, inputIndex: 0, prevouts, hashType: 0, leafHash: leaf.leafHash });
  const spend = {
    ...tx,
    inputs: [{ ...tx.inputs[0], witness: [schnorr.sign(sighash, leafKey), leaf.script, leaf.controlBlock] }],
  };
  must(w.checkP2mrInput(spend, 0, prevouts).valid === true, 'the package accepts the spend');
  const response = await call('POST', '/api/tx', { body: w.bytesToHex(w.serializeRawTx(spend)) });
  must(response.status !== 200, `the mempool took it: ${response.text}`);
  must(
    /nonstandard|non-standard|reserved for soft-fork upgrades|script-verify-flag/i.test(response.text),
    response.text,
  );
  return { status: response.status, answer: response.text.slice(0, 300) };
});

// 5. Explorer UI and the site's pages in a browser (Playwright, Chromium).
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const shot = async (name) => {
  const file = join(shots, `${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  return file;
};
await check('explorer UI: the relayed transaction and its P2MR address', async () => {
  must(relayed?.blockHash, 'no confirmed relay');
  await page.goto(`${BASE}tx/${relayed.txid}`);
  await page.waitForFunction((txid) => document.body.innerText.includes(txid), relayed.txid, { timeout: 60_000 });
  await page.waitForFunction(() => /confirm/i.test(document.body.innerText), null, { timeout: 60_000 });
  const tx = await shot('01-explorer-tx');
  await page.goto(`${BASE}address/${relayed.address}`);
  await page.waitForFunction((a) => document.body.innerText.includes(a.slice(0, 16)), relayed.address, {
    timeout: 60_000,
  });
  const address = await shot('02-explorer-address');
  const links = await page.locator('#waystone-site-links a').count();
  must(links >= 5, `the site's links on the explorer page: ${links}`);
  return { tx, address, links };
});
await check('faucet page: a claim through the form', async () => {
  await page.goto(`${BASE}faucet/`);
  await page.fill('input[name=address]', p2mrAddress());
  await page.fill('input[name=amount]', '20000');
  await page.click('button[type=submit]');
  await page.waitForFunction(() => /Sent \d+ sats/.test(document.getElementById('faucet-result').innerText), null, {
    timeout: 30_000,
  });
  return { screenshot: await shot('03-faucet') };
});
for (const [name, path, text] of [
  ['04-status', 'status', 'Overall'],
  ['05-network', 'network/', 'all services up'],
  ['06-docs', 'docs/', 'Examples'],
  ['07-node', 'node/', 'waystoneexperimental'],
  ['08-licenses', 'licenses/', 'AGPL'],
  ['09-explorer-home', '', 'waystone'],
]) {
  await check(`page in a browser: /${path}`, async () => {
    await page.goto(`${BASE}${path}`);
    await page.waitForFunction((t) => document.body.innerText.toLowerCase().includes(t.toLowerCase()), text, {
      timeout: 60_000,
    });
    return { screenshot: await shot(name) };
  });
}
await browser.close();

// 6. Faucet: the global limit (fresh client addresses and receiving addresses until the window is full).
await check('faucet global limit: 429 with Retry-After', async () => {
  let paid = 0;
  for (let i = 0; i <= FAUCET_DEFAULTS.globalPerHour; i++) {
    const response = await claim(`127.0.1.${10 + i}`, p2mrAddress());
    if (response.status === 200) {
      paid += 1;
      continue;
    }
    const body = JSON.parse(response.text);
    must(response.status === 429 && body.reason === 'global', `${response.status} ${response.text}`);
    must(Number(response.headers['retry-after']) > 0, 'Retry-After');
    return { paidBeforeTheLimit: paid, retryAfter: response.headers['retry-after'] };
  }
  throw new Error('no global limit');
});

// 7. No mainnet strings in the API answers.
await check('no mainnet strings in API answers', async () => {
  const hits = apiBodies
    .filter(({ text }) => /mainnet|\bbc1[qpz][02-9ac-hj-np-z]{6,}/i.test(text))
    .map(({ path }) => path);
  must(hits.length === 0, `mainnet strings in ${hits.join(', ')}`);
  return { answersChecked: apiBodies.length };
});

const passed = results.every((r) => r.pass);
writeFileSync(
  join(EVIDENCE, 'smoke.json'),
  JSON.stringify({ site: BASE, passed, results, facts }, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2),
);
console.log(`== smoke.mjs: ${results.filter((r) => r.pass).length}/${results.length} passed`);
process.exitCode = passed ? 0 : 1;
