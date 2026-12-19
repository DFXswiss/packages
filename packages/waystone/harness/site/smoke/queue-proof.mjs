// EXPERIMENTAL, LOCALHOST ONLY: the end-to-end proof of the producer's private submission queue on a real patched
// regtest node (run by queue-proof.sh, see README.md "Private submission queue"). It starts its own isolated node (no
// P2P, RPC on 127.0.0.1) with a producer login limited by rpcwhitelist exactly as lib/network.mjs says, starts the
// producer (bin/site.mjs producer) with a submission token, and asserts:
// - operator funding: `site.mjs fund <P2MR address>` gives exactly one coinbase at the next tick; a second request is
//   refused while one is pending; the coinbase is not spendable before maturity (rejected by the node's reason);
// - the mempool policy: a valid P2MR spend is refused by sendrawtransaction (non-standard), the producer's login
//   cannot call sendrawtransaction at all;
// - the queue: the valid spend and a tampered one in one batch, the node refuses the block, isolation mines the valid
//   one and rejects the tampered one with the consensus reason; the same txid with another witness answers its record;
// - bounds (401, 400, 413, queue full, rate) and restart persistence.
// Every expectation is asserted; evidence goes to $EVIDENCE (JSON). Keys are synthetic CSPRNG keys of this run.
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RPC_WHITELIST } from '../lib/network.mjs';
import { createRpc, newRpcLogin } from '../lib/rpc.mjs';

const require = createRequire(import.meta.url);
const w = require('../../../dist/index.js'); // @dfx.swiss/waystone, built before
const { schnorr } = require('@noble/curves/secp256k1');

const BIN = process.env.CORE_BIN;
const EVIDENCE = process.env.EVIDENCE ?? join(tmpdir(), 'waystone-queue-proof.json');
const SITE = fileURLToPath(new URL('../bin/site.mjs', import.meta.url));
const INTERVAL_S = 1; // the proof's cadence; the behaviour per block is the same as at 30 s
const evidence = { label: 'EXPERIMENTAL Waystone private submission queue on an isolated patched regtest node' };

function must(condition, what) {
  if (!condition) throw new Error(`proof expectation failed: ${what}`);
  (evidence.asserted ??= []).push(what);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const freePort = () =>
  Number(
    spawnSync('python3', ['-c', 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])'], {
      encoding: 'utf8',
    }).stdout,
  );

const root = mkdtempSync(join(tmpdir(), 'waystone-queue-proof-'));
const datadir = join(root, 'node');
const producerDir = join(root, 'producer');
mkdirSync(datadir, { mode: 0o700 });
const rpcPort = freePort();
const producerPort = freePort();
const submitPort = freePort();

// The node: the main node's isolation flags, plus a producer login with exactly the producer's whitelist.
const producerAuth = spawnSync(process.execPath, [SITE, 'rpcauth', 'producer', join(producerDir, 'rpc.json')], {
  encoding: 'utf8',
}).stdout.trim();
writeFileSync(
  join(datadir, 'bitcoin.conf'),
  [
    'regtest=1',
    'rpcwhitelistdefault=0',
    '[regtest]',
    `rpcauth=${producerAuth}`,
    `rpcwhitelist=producer:${RPC_WHITELIST.producer.join(',')}`,
    '',
  ].join('\n'),
);
const bitcoind = spawn(
  join(BIN, 'bitcoind'),
  [
    `-datadir=${datadir}`,
    '-regtest',
    '-waystoneexperimental=1',
    '-listen=0',
    '-connect=0',
    '-dnsseed=0',
    '-fixedseeds=0',
    '-natpmp=0',
    '-server=1',
    '-rpcbind=127.0.0.1',
    '-rpcallowip=127.0.0.1',
    `-rpcport=${rpcPort}`,
    '-printtoconsole=0',
  ],
  { stdio: 'ignore' },
);
const cookieRpc = () => {
  const [user, password] = readFileSync(join(datadir, 'regtest', '.cookie'), 'utf8')
    .trim()
    .split(':');
  return createRpc({ url: `http://127.0.0.1:${rpcPort}/`, user, password });
};
let admin;
for (let i = 0; i < 120 && !admin; i++) {
  await sleep(500);
  try {
    const candidate = cookieRpc();
    await candidate('getblockcount');
    admin = candidate;
  } catch {
    // not up yet
  }
}
must(admin !== undefined, 'the patched node answers');
const chain = await admin('getblockchaininfo');
must(chain.chain === 'regtest' && chain.waystone_experimental === true, 'regtest with the experimental rules');
const login = JSON.parse(readFileSync(join(producerDir, 'rpc.json'), 'utf8'));
const producerRpc = createRpc({ url: `http://127.0.0.1:${rpcPort}/`, user: login.user, password: login.password });

// The producer's login: its four methods only.
try {
  await producerRpc('sendrawtransaction', ['00']);
  must(false, 'the producer login cannot relay');
} catch (error) {
  evidence.producerLoginSendrawtransaction = error.message;
  must(/HTTP 403/.test(error.message), 'the producer login cannot call sendrawtransaction (403)');
}
await admin('generatetoaddress', [
  1,
  w.p2mrAddress(w.p2mrTree({ script: Uint8Array.of(0x51), leafVersion: 0xc0 }).merkleRoot, 'regtest'),
]);

// The producer service.
const tokenFile = join(root, 'submit.token');
spawnSync(process.execPath, [SITE, 'submit-token', tokenFile]);
const token = readFileSync(tokenFile, 'utf8').trim();
let producer;
const producerLog = [];
async function startProducer(extra) {
  producer = spawn(process.execPath, [SITE, 'producer'], {
    env: {
      ...process.env,
      PRODUCER_DIR: producerDir,
      PRODUCER_PORT: String(producerPort),
      WAYSTONE_RPC_PORT: String(rpcPort),
      WAYSTONE_SUBMIT_TOKEN_FILE: tokenFile,
      WAYSTONE_SUBMIT_PORT: String(submitPort),
      WAYSTONE_BLOCK_INTERVAL_S: String(INTERVAL_S),
      ...extra,
    },
  });
  producer.stdout.on('data', (d) => producerLog.push(...String(d).trim().split('\n')));
  producer.stderr.on('data', (d) => producerLog.push(...String(d).trim().split('\n')));
  await new Promise((resolve) => producer.stdout.on('data', (d) => /producer on/.test(String(d)) && resolve()));
}
async function stopProducer() {
  producer.kill('SIGTERM');
  await new Promise((resolve) => producer.on('exit', resolve));
}
const api = async (method, path, body, auth = token) => {
  const response = await fetch(`http://127.0.0.1:${submitPort}${path}`, {
    method,
    headers: auth ? { authorization: `Bearer ${auth}` } : {},
    body,
  });
  return { status: response.status, retryAfter: response.headers.get('retry-after'), json: await response.json() };
};
const submit = (hex) => api('POST', '/v1/submit', JSON.stringify({ hex }));
async function waitFor(what, test, seconds = 60) {
  for (let i = 0; i < seconds * 4; i++) {
    const value = await test();
    if (value) return value;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const statusOf = async (txid) => (await api('GET', `/v1/submit/${txid}`)).json;

// A P2MR (BIP-360) key: a leaf `<key> OP_CHECKSIG`, leaf version 0xc0.
const secret = schnorr.utils.randomPrivateKey();
const leafScript = w.checksigLeafScript(schnorr.getPublicKey(secret));
const tree = w.p2mrTree([
  { script: leafScript, leafVersion: 0xc0 },
  { script: Uint8Array.of(0x51), leafVersion: 0xc4 },
]);
const spk = w.p2mrScriptPubKey(tree.merkleRoot);
const address = w.p2mrAddress(tree.merkleRoot, 'regtest');
const hex = w.bytesToHex;
const sha256d = (bytes) => createHash('sha256').update(createHash('sha256').update(bytes).digest()).digest();
const txidOf = (tx) => hex(Uint8Array.from(sha256d(w.serializeRawTx(tx, false))).reverse());

/** A spend of `coin` paying `amount` back to the same P2MR script, signed (or with a flipped signature byte). */
function spend(coin, amount, { tamper = false } = {}) {
  const tx = {
    version: 2,
    inputs: [
      {
        txid: w.hexToBytes(coin.txid).reverse(),
        vout: coin.vout,
        scriptSig: new Uint8Array(0),
        sequence: 0xfffffffd,
        witness: [],
      },
    ],
    outputs: [{ amount, script: spk }],
    lockTime: 0,
  };
  const leaf = tree.leaves[0];
  const sighash = w.p2mrSigHash({
    tx,
    inputIndex: 0,
    prevouts: [{ amount: coin.amount, script: spk }],
    hashType: 0x00,
    keyVersion: 0x00,
    leafHash: leaf.leafHash,
  });
  const signature = schnorr.sign(sighash, secret);
  if (tamper) signature[63] ^= 0x01;
  tx.inputs[0].witness = [signature, leaf.script, leaf.controlBlock];
  return { hex: hex(w.serializeRawTx(tx)), txid: txidOf(tx) };
}

try {
  // 1. Operator funding: one pending request at a time, one coinbase at the next tick.
  await startProducer({ WAYSTONE_BLOCK_INTERVAL_S: '0' });
  const fund = spawnSync(process.execPath, [SITE, 'fund', address], {
    env: { ...process.env, PRODUCER_DIR: producerDir, WAYSTONE_BLOCK_INTERVAL_S: '30' },
    encoding: 'utf8',
  });
  const again = spawnSync(process.execPath, [SITE, 'fund', address], {
    env: { ...process.env, PRODUCER_DIR: producerDir },
    encoding: 'utf8',
  });
  evidence.fund = { stdout: fund.stdout.trim(), secondExit: again.status, secondStderr: again.stderr.trim() };
  must(
    fund.status === 0 && again.status === 1 && /already pending/.test(again.stderr),
    'one funding request at a time',
  );
  await stopProducer();
  await startProducer();
  const funded = await waitFor(
    'the funding block',
    () =>
      existsSync(join(producerDir, 'fund-last.json')) &&
      JSON.parse(readFileSync(join(producerDir, 'fund-last.json'), 'utf8')),
  );
  const fundBlock = await admin('getblock', [funded.blockhash, 2]);
  const coinbase = fundBlock.tx[0];
  const paid = coinbase.vout.filter((out) => out.scriptPubKey.hex === hex(spk));
  must(paid.length === 1, 'exactly one coinbase output pays the operator address');
  const coin = { txid: coinbase.txid, vout: paid[0].n, amount: BigInt(Math.round(paid[0].value * 1e8)) };
  evidence.funding = { ...funded, coinbaseTxid: coin.txid, amount: String(coin.amount) };

  // 2. Before maturity: the producer's node refuses the spend of the young coinbase; it is rejected for good.
  const premature = spend(coin, coin.amount - 20_000n);
  const prematureAnswer = await submit(premature.hex);
  must(prematureAnswer.status === 202, 'a premature spend is queued (202)');
  const prematureRecord = await waitFor('the premature spend', async () => {
    const r = await statusOf(premature.txid);
    return r.status !== 'queued' && r;
  });
  evidence.premature = prematureRecord;
  must(
    prematureRecord.status === 'rejected' && /bad-txns-premature-spend-of-coinbase/.test(prematureRecord.reason),
    'before maturity the spend is rejected with bad-txns-premature-spend-of-coinbase',
  );

  // 3. Maturity: 100 confirmations of the producer's blocks.
  await waitFor(
    'maturity',
    async () => (await admin('getblockcount')) >= funded.matureAtHeight - 1,
    (funded.matureAtHeight - funded.height) * INTERVAL_S * 3 + 60,
  );
  evidence.maturity = {
    fundHeight: funded.height,
    matureAtHeight: funded.matureAtHeight,
    tipWhenSubmitted: await admin('getblockcount'),
  };
  // every block after the funding block paid the burn address again: the operator address got exactly one coinbase
  let paidAgain = 0;
  for (let h = funded.height + 1; h <= evidence.maturity.tipWhenSubmitted; h++) {
    const block = await admin('getblock', [await admin('getblockhash', [h]), 2]);
    if (block.tx[0].vout.some((out) => out.scriptPubKey.hex === hex(spk))) paidAgain += 1;
  }
  must(paidAgain === 0, 'no further coinbase paid the operator address');

  // 4. The mempool policy: the valid P2MR spend is refused by sendrawtransaction (non-standard).
  const valid = spend(coin, coin.amount - 10_000n);
  const tampered = spend(coin, coin.amount - 11_000n, { tamper: true });
  try {
    await admin('sendrawtransaction', [valid.hex]);
    must(false, 'sendrawtransaction refuses the P2MR spend');
  } catch (error) {
    evidence.sendrawtransaction = error.message;
    must(
      /non-?standard|non-mandatory|reserved for soft-fork/i.test(error.message),
      'sendrawtransaction refuses the valid P2MR spend by policy',
    );
  }
  evidence.testmempoolaccept = (await admin('testmempoolaccept', [[valid.hex]]))[0];

  // 5. The queue: tampered and valid in one batch; isolation mines the valid one and rejects the tampered one.
  await stopProducer();
  await startProducer({ WAYSTONE_BLOCK_INTERVAL_S: '0' });
  const t = await submit(tampered.hex);
  const v = await submit(valid.hex);
  must(t.status === 202 && v.status === 202, 'both spends queued (202)');
  // the same txid with another witness: 200 with the first record, no second entry
  const sameTxidOtherWitness = spend(coin, coin.amount - 10_000n, { tamper: true });
  must(sameTxidOtherWitness.txid === valid.txid, 'the tampered witness keeps the txid');
  const dup = await submit(sameTxidOtherWitness.hex);
  evidence.idempotence = { first: v.json, sameTxidOtherWitness: dup };
  must(
    dup.status === 200 && dup.json.wtxid === v.json.wtxid && dup.json.status === 'queued',
    'same txid answers its record',
  );
  must((await submit(valid.hex)).status === 200, 'the same transaction again answers 200');
  await stopProducer();
  await startProducer();
  const validRecord = await waitFor('the valid spend', async () => {
    const r = await statusOf(valid.txid);
    return r.status !== 'queued' && r;
  });
  const tamperedRecord = await waitFor('the tampered spend', async () => {
    const r = await statusOf(tampered.txid);
    return r.status !== 'queued' && r;
  });
  evidence.valid = validRecord;
  evidence.tampered = tamperedRecord;
  must(validRecord.status === 'mined' && validRecord.height > 0, 'the valid P2MR spend is mined by the producer');
  const minedBlock = await admin('getblock', [validRecord.blockhash, 1]);
  must(minedBlock.tx.includes(valid.txid) && minedBlock.height === validRecord.height, 'the block holds the spend');
  must((await admin('gettxout', [coin.txid, coin.vout])) === null, 'the coin is spent');
  must(
    tamperedRecord.status === 'rejected' &&
      /block-script-verify-flag-failed \(Invalid Schnorr signature\)/.test(tamperedRecord.reason),
    'the tampered spend is rejected with the consensus reason',
  );
  evidence.isolationLog = producerLog.filter((line) => /refused|queued tx/.test(line));
  must(
    evidence.isolationLog.some((line) => /block of 2 queued tx refused .*isolating the batch/.test(line)),
    'the batch was isolated',
  );

  // 6. Bounds, with a stopped cadence so the queue fills.
  await stopProducer();
  await startProducer({ WAYSTONE_BLOCK_INTERVAL_S: '0', WAYSTONE_SUBMIT_QUEUE_MAX: '3', WAYSTONE_SUBMIT_BURST: '6' });
  const restarted = await statusOf(valid.txid);
  must(restarted.status === 'mined' && restarted.blockhash === validRecord.blockhash, 'records survive a restart');
  const bounds = {};
  bounds.noToken = (await api('POST', '/v1/submit', '{"hex":"00"}', null)).status;
  bounds.wrongToken = (await api('GET', `/v1/submit/${valid.txid}`, undefined, 'f'.repeat(64))).status;
  bounds.notATransaction = await submit('deadbeef'); // 1
  bounds.tooLarge = (await api('POST', '/v1/submit', JSON.stringify({ hex: 'ab'.repeat(60_000) }))).status; // 2
  const ghosts = [1, 2, 3, 4].map((n) => spend({ txid: `${n}`.repeat(64), vout: 0, amount: 100_000n }, 50_000n));
  bounds.queued = [];
  for (const ghost of ghosts.slice(0, 3)) bounds.queued.push((await submit(ghost.hex)).status); // 3..5
  const full = await submit(ghosts[3].hex); // 6
  bounds.queueFull = full;
  const rate = await submit(ghosts[3].hex); // 7: above the burst of 6
  bounds.rateLimited = rate;
  evidence.bounds = bounds;
  must(bounds.noToken === 401 && bounds.wrongToken === 401, '401 without or with a wrong token');
  must(
    bounds.notATransaction.status === 400 && bounds.notATransaction.json.error === 'not-a-transaction',
    '400 non-tx',
  );
  must(bounds.tooLarge === 413, '413 above 100 kB');
  must(bounds.queued.every((s) => s === 202) && full.status === 429 && full.json.error === 'queue-full', 'queue bound');
  must(rate.status === 429 && rate.json.error === 'rate-limited' && Number(rate.retryAfter) >= 1, 'rate bound');

  // 7. Restart persistence of waiting entries: the three queued spends of missing coins are processed after a restart
  //    (batch refused, isolated, each rejected with the node's reason).
  await stopProducer();
  await startProducer();
  const ghostRecords = [];
  for (const ghost of ghosts.slice(0, 3)) {
    ghostRecords.push(
      await waitFor('a persisted entry', async () => {
        const r = await statusOf(ghost.txid);
        return r.status !== 'queued' && r;
      }),
    );
  }
  evidence.persisted = ghostRecords.map(({ status, reason }) => ({ status, reason }));
  must(
    ghostRecords.every((r) => r.status === 'rejected' && /bad-txns-inputs-missingorspent/.test(r.reason)),
    'queued entries survive a restart and are processed',
  );
  evidence.health = await (await fetch(`http://127.0.0.1:${producerPort}/health`)).json();
  evidence.height = await admin('getblockcount');
  evidence.passed = true;
} finally {
  if (producer && producer.exitCode === null) await stopProducer();
  evidence.producerLogTail = producerLog.slice(-40);
  await admin?.('stop').catch(() => {});
  await new Promise((resolve) => (bitcoind.exitCode === null ? bitcoind.on('exit', resolve) : resolve()));
  writeFileSync(EVIDENCE, JSON.stringify(evidence, null, 2));
  rmSync(root, { recursive: true, force: true });
}
console.log(JSON.stringify(evidence, null, 2));
