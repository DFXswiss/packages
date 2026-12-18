// The end-to-end check of waystone.info (run by `run-site.sh smoke` against the running site, as root): every route,
// the closed routes, the docs examples verbatim, that an anonymous client cannot obtain coins in any way (no faucet,
// mining, RPC, wallet or admin path; POST /api/tx relays only what the sender signed), a relayed transaction mined by
// the producer and visible in the API and the explorer UI (Playwright screenshots), the mempool policy for P2MR spends,
// the DFX wallet-api faucet refusing a request without a session (when front-api runs), and no mainnet strings in API
// answers. The smoke's own coins come only from the isolated setup: it mines to its own test address over the node's
// private loopback RPC (cookie), which the site does not expose. The second node, the listeners and the firewall
// counters are checked by run-site.sh. Evidence: $EVIDENCE/smoke.json, screenshots/.
import { request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { schnorr } from '@noble/curves/secp256k1';
import { encodeSegwitAddress } from '../lib/bech32.mjs';
import {
  BURN_ADDRESS,
  CLOSED_PATHS,
  DFX_LIVE_FAUCET,
  FUNDING_PATHS,
  FUNDING_RPC_METHODS,
  HRP,
  PORTS,
} from '../lib/network.mjs';
import { unesc } from '../lib/pages.mjs';
import { createRpc } from '../lib/rpc.mjs';
import { bytesToHex, keyPathSigHash, p2trKey, randomSecret, serializeTx, txidOf } from '../lib/tx.mjs';

const { EVIDENCE, PLAYWRIGHT_DIR, WAYSTONE_PACKAGE, NODE_COOKIE } = process.env;
const SITE = new URL(process.env.WAYSTONE_SITE_URL ?? 'http://127.0.0.1:4080/');
const BASE = SITE.href;
const FRONT_API = process.env.WAYSTONE_FRONT_API_URL ?? 'http://127.0.0.1:3000';
const REQUIRE_FRONT_API = process.env.WAYSTONE_REQUIRE_FRONT_API === '1';
const w = createRequire(join(WAYSTONE_PACKAGE, 'package.json'))('./dist/index.js');
const { chromium } = createRequire(join(PLAYWRIGHT_DIR, 'package.json'))('playwright');
const shots = join(EVIDENCE, 'screenshots');
mkdirSync(shots, { recursive: true });

// The isolated setup's private RPC (loopback, cookie): only this harness uses it, never through the site.
const [cookieUser, cookiePassword] = readFileSync(NODE_COOKIE, 'utf8').trim().split(':');
const nodeRpc = createRpc({
  url: `http://127.0.0.1:${process.env.NODE_RPC_PORT ?? PORTS.rpc}/`,
  user: cookieUser,
  password: cookiePassword,
});

const results = [];
const facts = {};
/** Whether the site's producer is off (status.json); then the smoke mines the blocks it waits for itself. */
let producerOff = false;
const apiBodies = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function check(name, fn) {
  try {
    const detail = await fn();
    const skipped = detail?.skipped === true;
    results.push({ name, pass: true, skipped, detail });
    console.log(`${skipped ? 'SKIP' : 'PASS'} ${name}${skipped ? `: ${detail.reason}` : ''}`);
  } catch (error) {
    results.push({ name, pass: false, error: error.message });
    console.log(`FAIL ${name}: ${error.message}`);
  }
}
function must(condition, what) {
  if (!condition) throw new Error(what);
}

/** One HTTP request to `origin` (default: the site). */
function call(method, path, { body, headers = {}, origin = BASE } = {}) {
  const target = new URL(path, origin);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: target.hostname, port: target.port || 80, method, path: target.pathname + target.search, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }),
        );
      },
    );
    req.on('error', reject);
    req.setTimeout(30_000, () => req.destroy(new Error(`timeout ${method} ${target.href}`)));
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
async function waitFor(what, fn, timeoutMs = 150_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(2000);
  }
}
/** The coins of an address as the site's API counts them (chain and mempool). */
async function received(address) {
  const info = await json(`/api/address/${address}`);
  return info.chain_stats.funded_txo_sum + info.mempool_stats.funded_txo_sum;
}

// 1. Routes.
const PAGES = ['/', '/docs/', '/network/', '/node/', '/status', '/licenses/', '/tx/0000'];
for (const path of PAGES) {
  await check(`page ${path}`, async () => {
    const response = await call('GET', path);
    must(response.status === 200, `HTTP ${response.status}`);
    must(/waystone/i.test(response.text), 'no Waystone identity in the page');
    must(
      !/mempool\.space|mutinynet|fractal/i.test(response.text.replace(/Mempool Space K\.K\./g, '')),
      'third-party branding',
    );
    must(!/href="\/faucet|faucet\/api/i.test(response.text), 'a faucet link or API on the page');
    return { bytes: response.text.length };
  });
}
for (const path of ['/status.json', '/api/blocks/tip/height', '/api/blocks', '/api/mempool', '/api/v1/backend-info']) {
  await check(`route ${path}`, async () => ({ bytes: (await api(path)).length }));
}
await check('route /api/v1/fees/recommended', async () => ({ bytes: (await api('/api/v1/fees/recommended')).length }));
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
  'closed routes: external-data, services, mining, statistics, lightning, accelerations, internals; huge histories',
  async () => {
    const answers = {};
    for (const path of CLOSED_PATHS) {
      const response = await call('GET', path);
      answers[path] = response.status;
      must(response.status === 404, `${path}: HTTP ${response.status}`);
    }
    const many = await call('GET', `/api/address/${p2mrAddress()}/txs?max_txs=5000`);
    must(many.status === 400, `max_txs=5000: ${many.status}`);
    return { ...answers, maxTxs: many.status };
  },
);
await check('status.json: every service ok, Waystone network, experimental rules on, no faucet', async () => {
  const status = await json('/status.json');
  must(status.ok === true, `not ok: ${JSON.stringify(status.services)}`);
  must(status.network.name === 'Waystone' && status.services.node.waystoneExperimental === true, 'network facts');
  must(!('faucet' in status.services), 'a faucet service');
  facts.statusAtStart = status;
  producerOff = status.services.producer.intervalS === 0;
  return { tip: status.tip, producerIntervalS: status.services.producer.intervalS };
});

/**
 * Runs `fn` while new blocks come: from the site's producer, or, when it is off (WAYSTONE_BLOCK_INTERVAL_S=0, as the
 * live harness runs it), from the smoke itself: one block every 5 s to the burn address over the node's private
 * loopback RPC (the isolated setup's test path, never a public route), only for the duration of `fn`.
 */
async function withBlocks(fn) {
  if (!producerOff) return fn();
  const mine = () =>
    nodeRpc('generatetoaddress', [1, BURN_ADDRESS]).then(
      () => (facts.smokeMinedBlocks += 1),
      () => {},
    );
  facts.smokeMinedBlocks ??= 0;
  const timer = setInterval(mine, 5000);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

/** One docs example as a child process: its exit code and output, at most 180 s. */
function runExample(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 180_000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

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
    must(!/faucet|generatetoaddress|sendtoaddress/i.test(source), `${id}: a funding call in the docs`);
    // Asynchronous, so the smoke's own block timer (withBlocks) keeps mining while an example waits for a block.
    const run = await withBlocks(() =>
      lang === 'sh'
        ? runExample('bash', ['-c', source])
        : runExample(process.execPath, ['--input-type=module', '-e', source]),
    );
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

// 3. An anonymous client cannot obtain coins.
const attacker = p2trKey(randomSecret(), HRP);
const rpcBody = (method) =>
  JSON.stringify({
    jsonrpc: '1.0',
    id: 'anon',
    method,
    params: method === 'generatetoaddress' ? [101, attacker.address] : [attacker.address, 1],
  });
await check('no faucet, mining, RPC, wallet or admin path: 404/405 for GET and POST', async () => {
  const answers = {};
  for (const path of FUNDING_PATHS) {
    for (const method of ['GET', 'POST']) {
      const response = await call(method, path, {
        headers: { 'content-type': 'application/json' },
        body: method === 'POST' ? JSON.stringify({ address: attacker.address, amount: 100_000 }) : undefined,
      });
      answers[`${method} ${path}`] = response.status;
      must([404, 405].includes(response.status), `${method} ${path}: HTTP ${response.status}`);
      must(!/"(result|txid)"\s*:/.test(response.text), `${method} ${path}: answered with a result`);
    }
  }
  return answers;
});
await check('node RPC methods through any path of the site: no answer of the node', async () => {
  const answers = {};
  const paths = ['/', '/api/', '/api/v1/', '/api/tx', '/status.json', '/docs/', '/rpc', '/api/rpc', '/wallet/x'];
  for (const path of paths) {
    for (const method of FUNDING_RPC_METHODS) {
      const response = await call('POST', path, {
        headers: { 'content-type': 'application/json', authorization: 'Basic X19jb29raWVfXzp4' },
        body: rpcBody(method),
      });
      answers[`${path} ${method}`] = response.status;
      must(response.status !== 200, `${path} ${method}: HTTP 200 ${response.text.slice(0, 200)}`);
      must(!/"result"\s*:/.test(response.text), `${path} ${method}: a JSON-RPC result`);
    }
  }
  // An absolute-form request naming the node's RPC port is still answered by the site itself, not by the node.
  const absolute = await new Promise((resolve) => {
    const req = httpRequest(
      {
        host: SITE.hostname,
        port: SITE.port || 80,
        method: 'POST',
        path: `http://127.0.0.1:${PORTS.rpc}/`,
        headers: { 'content-type': 'application/json', host: `127.0.0.1:${PORTS.rpc}` },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on('error', (error) => resolve({ status: 0, text: error.message }));
    req.end(rpcBody('getblockchaininfo'));
  });
  must(!/"result"\s*:/.test(absolute.text), 'the node answered through the site');
  return { requests: Object.keys(answers).length, absoluteForm: absolute.status };
});

// The isolated setup's own test coins: mined to the smoke's test keys over the private loopback RPC.
const owner = p2trKey(randomSecret(), HRP);
const coinbaseOf = async (hash) => (await nodeRpc('getblock', [hash, 2])).tx[0];
const [ownerBlock] = await nodeRpc('generatetoaddress', [1, owner.address]);
const ownerCoinbase = await coinbaseOf(ownerBlock);
await nodeRpc('generatetoaddress', [100, BURN_ADDRESS]);
const ownerCoin = {
  txid: ownerCoinbase.txid,
  vout: 0,
  amount: BigInt(Math.round(ownerCoinbase.vout[0].value * 1e8)),
  script: owner.script,
};
facts.testFunding = { address: owner.address, coinbase: ownerCoin.txid, via: 'private loopback RPC of the harness' };

function spendOf(coin, outputs, witness) {
  return {
    version: 2,
    inputs: [{ txid: coin.txid, vout: coin.vout, sequence: 0xfffffffd, witness }],
    outputs,
    lockTime: 0,
  };
}
async function relay(tx) {
  return call('POST', '/api/tx', { body: bytesToHex(serializeTx(tx)) });
}

await check(
  'POST /api/tx gains an anonymous client nothing: unsigned, foreign-signed, value-creating, no-input and anyone-can-spend-style transactions are refused',
  async () => {
    await waitFor('electrs to see the test coin', async () => (await received(owner.address)) > 0);
    const toAttacker = [{ amount: ownerCoin.amount - 1_000n, script: attacker.script }];
    const unsigned = spendOf(ownerCoin, toAttacker, []);
    const foreign = spendOf(ownerCoin, toAttacker, []);
    foreign.inputs[0].witness = [
      attacker.sign(keyPathSigHash(foreign, 0, [{ amount: ownerCoin.amount, script: owner.script }])),
    ];
    const answers = {
      unsigned: await relay(unsigned),
      foreignSignature: await relay(foreign),
      noInputs: await call('POST', '/api/tx', {
        body: bytesToHex(serializeTx({ version: 2, inputs: [], outputs: toAttacker, lockTime: 0 })),
      }),
      notATransaction: await call('POST', '/api/tx', { body: JSON.stringify({ address: attacker.address }) }),
    };
    // The owner's own coin, correctly signed, but paying out more than it holds.
    const inflating = spendOf(ownerCoin, [{ amount: ownerCoin.amount + 1n, script: attacker.script }], []);
    inflating.inputs[0].witness = [
      owner.sign(keyPathSigHash(inflating, 0, [{ amount: ownerCoin.amount, script: owner.script }])),
    ];
    answers.outputsAboveInputs = await relay(inflating);
    // The scenario's P2MR coins under an OP_TRUE leaf are anyone-can-spend in consensus; the mempool refuses the spend
    // (P2MR spends are non-standard), and the producer mines only what the mempool holds.
    const opTrue = w.p2mrTree({ script: Uint8Array.of(0x51), leafVersion: 0xc0 });
    const opTrueAddress = w.p2mrAddress(opTrue.merkleRoot, 'regtest');
    const [loose] = await json(`/api/address/${opTrueAddress}/utxo`);
    if (loose) {
      const leaf = opTrue.leaves[0];
      answers.anyoneCanSpendP2mr = await relay(
        spendOf(
          { txid: loose.txid, vout: loose.vout },
          [{ amount: BigInt(loose.value) - 1_000n, script: attacker.script }],
          [leaf.script, leaf.controlBlock],
        ),
      );
    }
    for (const [name, response] of Object.entries(answers)) {
      must(response.status >= 400, `${name}: HTTP ${response.status} ${response.text.slice(0, 200)}`);
    }
    await sleep(2 * 1000);
    must((await received(attacker.address)) === 0, 'the attacker address received coins');
    return Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, `${v.status} ${v.text.slice(0, 120)}`]));
  },
);

await check('the DFX wallet-api faucet answers 401 without a session (through front-api)', async () => {
  const response = await call('POST', DFX_LIVE_FAUCET, {
    origin: FRONT_API,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address: attacker.address }),
  }).catch((error) => ({ status: 0, text: error.message }));
  if (response.status === 0 && !REQUIRE_FRONT_API) {
    return { skipped: true, reason: `front-api does not run at ${FRONT_API} (run with the live harness)` };
  }
  must(response.status === 401, `HTTP ${response.status} ${response.text.slice(0, 200)}`);
  return { status: response.status };
});

// 4. Relay: the owner spends its own coin to a P2MR address through POST /api/tx; the producer mines it.
const leafKey = schnorr.utils.randomPrivateKey();
const tree = w.p2mrTree({ script: w.checksigLeafScript(schnorr.getPublicKey(leafKey)), leafVersion: 0xc0 });
const p2mr = { address: w.p2mrAddress(tree.merkleRoot, 'regtest'), script: w.p2mrScriptPubKey(tree.merkleRoot) };
let relayed;
await check('relay: POST /api/tx relays a transaction its sender signed', async () => {
  const tx = spendOf(ownerCoin, [{ amount: ownerCoin.amount - 1_000n, script: p2mr.script }], []);
  tx.inputs[0].witness = [owner.sign(keyPathSigHash(tx, 0, [{ amount: ownerCoin.amount, script: owner.script }]))];
  const response = await relay(tx);
  must(
    response.status === 200 && response.text.trim() === txidOf(tx),
    `POST /api/tx: ${response.status} ${response.text}`,
  );
  const mempool = await json('/api/mempool/txids');
  relayed = { txid: txidOf(tx), amount: ownerCoin.amount - 1_000n, address: p2mr.address };
  return { txid: relayed.txid, inMempoolList: mempool.includes(relayed.txid) };
});
await check('relay: the producer mines it; the API shows it in its block and in the address history', async () => {
  must(relayed, 'nothing relayed');
  const status = await withBlocks(() =>
    waitFor('the confirmation', async () => {
      const s = JSON.parse((await call('GET', `/api/tx/${relayed.txid}/status`)).text);
      return s.confirmed ? s : undefined;
    }),
  );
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
    outputs: [{ amount: relayed.amount - 1_000n, script: owner.script }],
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

// 5. Explorer UI and the site's pages in a browser (Playwright, Chromium). Every request and WebSocket the pages open
// is recorded: the viewer's browser must load nothing from any origin but the site's (the firewall cannot see it).
const browser = await chromium.launch({
  args: [
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-domain-reliability',
    '--disable-sync',
    '--no-pings',
    '--metrics-recording-only',
  ],
});
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const loads = [];
context.on('request', (request) => loads.push(request.url()));
const page = await context.newPage();
page.on('websocket', (socket) => loads.push(socket.url()));
const sameOrigin = (url) => {
  const u = new URL(url);
  if (u.protocol === 'data:' || u.protocol === 'blob:') return true;
  const secure = SITE.protocol === 'https:';
  return (
    u.host === SITE.host && u.protocol === (u.protocol.startsWith('ws') ? (secure ? 'wss:' : 'ws:') : SITE.protocol)
  );
};
const shot = async (name) => {
  const file = join(shots, `${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  return file;
};
await check('explorer UI: the relayed transaction and its P2MR address', async () => {
  must(relayed?.blockHash, 'no confirmed relay');
  const showing = async (what, path, needles) => {
    await page.goto(`${BASE}${path}`);
    // Lists below the fold (the block's transactions) render only once they scroll into view.
    await page.waitForTimeout(3000);
    await page.mouse.wheel(0, 2000);
    await page
      .waitForFunction((n) => n.every((needle) => document.body.innerText.includes(needle)), needles, {
        timeout: 60_000,
      })
      .catch(() => {
        throw new Error(`the ${what} page does not show ${needles.join(', ')}`);
      });
  };
  await showing('tx', `tx/${relayed.txid}`, [relayed.txid]);
  await page.waitForFunction(() => /confirm/i.test(document.body.innerText), null, { timeout: 60_000 });
  const tx = await shot('01-explorer-tx');
  await showing('address', `address/${relayed.address}`, [relayed.address, relayed.txid]);
  const address = await shot('02-explorer-address');
  const links = await page.locator('#waystone-site-links a').allTextContents();
  must(links.length >= 4, `the site's links on the explorer page: ${links}`);
  must(!links.some((l) => /faucet/i.test(l)), 'a faucet link');
  // The block page shortens the block hash; its transaction list shows the relayed txid.
  await showing('block', `block/${relayed.blockHash}`, [relayed.txid.slice(0, 16)]);
  const block = await shot('02b-explorer-block');
  return { tx, address, block, links };
});
// A 64-hex search goes to the block route on regtest (upstream: every 64-hex string can be a regtest block hash), so a
// txid is found through its address or block; the search covers addresses and heights.
await check('explorer search: regtest addresses (bcrt1p…, P2MR bcrt1z…) and a block height', async () => {
  must(relayed?.blockHash, 'no confirmed relay');
  const found = {};
  for (const [what, query, expected] of [
    ['p2tr', owner.address, `/address/${owner.address}`],
    ['p2mr', relayed.address, `/address/${relayed.address}`],
    ['height', String(relayed.height), `/block/`],
  ]) {
    await page.goto(BASE);
    const input = page.locator('app-search-form input').first();
    await input.waitFor({ timeout: 60_000 });
    await input.fill(query);
    await input.press('Enter');
    await page.waitForURL((url) => url.pathname.startsWith(expected), { timeout: 30_000 });
    found[what] = new URL(page.url()).pathname;
  }
  return found;
});
for (const [name, path, text] of [
  ['03-status', 'status', 'Overall'],
  ['04-network', 'network/', 'all services up'],
  ['05-docs', 'docs/', 'Examples'],
  ['06-node', 'node/', 'waystoneexperimental'],
  ['07-licenses', 'licenses/', 'AGPL'],
  ['08-explorer-home', '', 'waystone'],
]) {
  await check(`page in a browser: /${path}`, async () => {
    await page.goto(`${BASE}${path}`);
    await page.waitForFunction((t) => document.body.innerText.toLowerCase().includes(t.toLowerCase()), text, {
      timeout: 60_000,
    });
    return { screenshot: await shot(name) };
  });
}
await check(
  'the viewer’s browser loaded nothing from another origin (/, block, tx, address, search, site pages)',
  async () => {
    const foreign = loads.filter((url) => !sameOrigin(url));
    facts.browserLoads = { total: loads.length, foreign };
    must(loads.length > 20, `only ${loads.length} requests recorded`);
    must(foreign.length === 0, `requests to other origins: ${[...new Set(foreign)].slice(0, 10).join(', ')}`);
    return { requests: loads.length, websockets: loads.filter((u) => u.startsWith('ws')).length };
  },
);
await check('explorer branding: own title, logo and icon; no upstream logo, meta or statistics script', async () => {
  await page.goto(BASE);
  await page.waitForSelector('img[src="/resources/waystone-logo.svg"]', { timeout: 60_000 });
  const html = await page.content();
  must(/<title>[^<]*waystone\.info/i.test(html), 'title');
  must(!/mempool\.space|stats\.mempool|matomo|twitter:site/i.test(html), 'upstream meta or statistics in the page');
  must(html.includes('/resources/waystone-icon.svg'), 'icon');
  return { title: await page.title() };
});
await browser.close();

// 6. No mainnet strings in the API answers.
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
const skipped = results.filter((r) => r.skipped).length;
console.log(
  `== smoke.mjs: ${results.filter((r) => r.pass && !r.skipped).length}/${results.length} passed, ${skipped} skipped`,
);
process.exitCode = passed ? 0 : 1;
