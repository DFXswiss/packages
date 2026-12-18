// EXPERIMENTAL Waystone regtest harness: the scenario (see README.md). It talks only to the local node that run.sh
// started (127.0.0.1, cookie auth) and refuses any chain other than regtest. Keys are synthetic CSPRNG keys of this run.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const w = require('../../dist/index.js'); // @dfx.swiss/waystone, built by run.sh
const { schnorr } = require('@noble/curves/secp256k1');

const { RPC_PORT, DATADIR, EVIDENCE, PHASE } = process.env;
const cookie = readFileSync(`${DATADIR}/regtest/.cookie`, 'utf8').trim();

async function rpc(method, params = []) {
  const response = await fetch(`http://127.0.0.1:${RPC_PORT}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(cookie).toString('base64')}` },
    body: JSON.stringify({ jsonrpc: '1.0', id: method, method, params }),
  });
  const body = await response.json();
  if (body.error) {
    const error = new Error(`${method}: ${body.error.message}`);
    error.rpc = body.error;
    throw error;
  }
  return body.result;
}

const hex = w.bytesToHex;
const unhex = w.hexToBytes;
const sha256d = (bytes) => createHash('sha256').update(createHash('sha256').update(bytes).digest()).digest();
const reverse = (bytes) => Uint8Array.from(bytes).reverse();
const concat = (...parts) => Uint8Array.from(Buffer.concat(parts.map((part) => Buffer.from(part))));
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};

function merkle(hashes) {
  let level = hashes;
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(sha256d(concat(level[i], level[i + 1] ?? level[i])));
    level = next;
  }
  return level[0];
}

function scriptNum(n) {
  // BIP34 height as CScript() << height: OP_1..OP_16 for small heights, else a minimal CScriptNum push.
  if (n >= 1 && n <= 16) return Uint8Array.of(0x50 + n);
  const out = [];
  let value = n;
  while (value > 0) {
    out.push(value & 0xff);
    value >>= 8;
  }
  if (out[out.length - 1] & 0x80) out.push(0);
  return Uint8Array.from([out.length, ...out]);
}

/**
 * A block on the current tip with exactly `txs` after a coinbase we build: BIP34 height, witness commitment over the
 * wtxids, merkle root over the txids, proof of work against the regtest target. The same construction serves the
 * valid and the invalid spend, so a rejection can only come from the spend itself.
 */
async function buildBlock(txs, minerScript, fees) {
  const gbt = await rpc('getblocktemplate', [{ rules: ['segwit'] }]);
  const marker = new TextEncoder().encode('dfx-waystone-harness');
  const coinbaseNoWitness = {
    version: 2,
    inputs: [
      {
        txid: new Uint8Array(32),
        vout: 0xffffffff,
        scriptSig: concat(scriptNum(gbt.height), [marker.length], marker),
        sequence: 0xffffffff,
        witness: [],
      },
    ],
    outputs: [],
    lockTime: 0,
  };
  const wtxids = [new Uint8Array(32), ...txs.map((tx) => sha256d(w.serializeRawTx(tx)))];
  const commitment = sha256d(concat(merkle(wtxids), new Uint8Array(32)));
  coinbaseNoWitness.outputs = [
    { amount: BigInt(gbt.coinbasevalue) + fees, script: minerScript },
    { amount: 0n, script: concat([0x6a, 0x24, 0xaa, 0x21, 0xa9, 0xed], commitment) },
  ];
  const coinbase = {
    ...coinbaseNoWitness,
    inputs: [{ ...coinbaseNoWitness.inputs[0], witness: [new Uint8Array(32)] }],
  };
  const txids = [coinbase, ...txs].map((tx) => sha256d(w.serializeRawTx(tx, false)));
  const target = BigInt(`0x${gbt.target}`);
  const body = concat(w.compactSize(txs.length + 1), ...[coinbase, ...txs].map((tx) => w.serializeRawTx(tx)));
  for (let nonce = 0; ; nonce++) {
    const header = concat(
      u32(gbt.version),
      reverse(unhex(gbt.previousblockhash)),
      merkle(txids),
      u32(gbt.curtime),
      reverse(unhex(gbt.bits)),
      u32(nonce),
    );
    const hash = reverse(sha256d(header));
    if (BigInt(`0x${hex(hash)}`) <= target)
      return { hex: hex(concat(header, body)), hash: hex(hash), height: gbt.height };
  }
}

/** The three key types the node enforces: the BIP-360 leaf and the two EXPERIMENTAL demo leaves. */
function makeCase(kind) {
  const k1 = schnorr.utils.randomPrivateKey();
  const p521 = w.p521DemoRandomSecretKey();
  let script, leafVersion, hashType, keyVersion, sign, check;
  if (kind === 'bip360-secp256k1') {
    script = w.checksigLeafScript(schnorr.getPublicKey(k1));
    leafVersion = 0xc0;
    hashType = 0x00;
    keyVersion = 0x00;
    sign = (sighash) => schnorr.sign(sighash, k1);
    check = w.checkP2mrInput;
  } else {
    const info = w.WAYSTONE_DEMO_KEY_TYPES[kind];
    const pub =
      kind === 'secp521r1' ? w.p521DemoPublicKey(p521) : concat(schnorr.getPublicKey(k1), w.p521DemoPublicKey(p521));
    script = w.waystoneDemoLeafScript(kind, pub);
    leafVersion = w.WAYSTONE_DEMO_LEAF_VERSION;
    hashType = w.WAYSTONE_DEMO_HASH_TYPE;
    keyVersion = info.flag;
    sign = (sighash) => {
      const p = w.p521DemoSign(sighash, p521);
      return concat(kind === 'secp521r1' ? p : concat(schnorr.sign(sighash, k1), p), [hashType]);
    };
    check = w.checkWaystoneDemoInput;
  }
  const tree = w.p2mrTree([
    { script, leafVersion },
    { script: concat(w.CSV_144_DROP, script), leafVersion },
  ]);
  return {
    kind,
    tree,
    spk: w.p2mrScriptPubKey(tree.merkleRoot),
    address: w.p2mrAddress(tree.merkleRoot, 'regtest'),
    hashType,
    keyVersion,
    sign,
    check,
  };
}

function spendOf(c, funding) {
  const tx = {
    version: 2,
    inputs: [
      {
        txid: reverse(unhex(funding.txid)),
        vout: funding.vout,
        scriptSig: new Uint8Array(0),
        sequence: 0xfffffffd,
        witness: [],
      },
    ],
    outputs: [{ amount: funding.amount - 10_000n, script: c.spk }],
    lockTime: 0,
  };
  const prevouts = [{ amount: funding.amount, script: c.spk }];
  const leaf = c.tree.leaves[0];
  const sighash = w.p2mrSigHash({
    tx,
    inputIndex: 0,
    prevouts,
    hashType: c.hashType,
    keyVersion: c.keyVersion,
    leafHash: leaf.leafHash,
  });
  const signature = c.sign(sighash);
  const withWitness = (sig) => ({
    ...tx,
    inputs: [{ ...tx.inputs[0], witness: [sig, leaf.script, leaf.controlBlock] }],
  });
  const flip = (index) => {
    const copy = signature.slice();
    copy[index] ^= 0x01;
    return copy;
  };
  // The last secp521r1 signature byte sits right before the hash type; for the plain BIP-340 case it is the last byte.
  const tamperedIndex = c.hashType === 0x00 ? signature.length - 1 : signature.length - 2;
  return {
    valid: withWitness(signature),
    tampered: withWitness(flip(tamperedIndex)),
    tamperedK1: c.kind === 'secp256k1+secp521r1' ? withWitness(flip(0)) : undefined,
    prevouts,
  };
}

async function fund(c, minerScript) {
  const block = await buildBlock([], c.spk, 0n);
  const result = await rpc('submitblock', [block.hex]);
  if (result !== null) throw new Error(`funding block refused: ${result}`);
  const coinbase = (await rpc('getblock', [block.hash, 2])).tx[0];
  return {
    txid: coinbase.txid,
    vout: 0,
    amount: BigInt(Math.round(coinbase.vout[0].value * 1e8)),
    height: block.height,
  };
}

async function rejection(tx, minerScript, fees) {
  const block = await buildBlock([tx], minerScript, fees);
  const result = await rpc('submitblock', [block.hex]);
  const tip = await rpc('getbestblockhash');
  const tips = await rpc('getchaintips');
  return {
    blockHash: block.hash,
    submitblock: result,
    tipUnchanged: tip !== block.hash,
    chainTip: tips.find((t) => t.hash === block.hash) ?? null,
  };
}

async function main() {
  const chain = await rpc('getblockchaininfo');
  if (chain.chain !== 'regtest') throw new Error(`refusing chain ${chain.chain}`);
  const network = await rpc('getnetworkinfo');
  const minerCase = makeCase('bip360-secp256k1');
  const evidence = {
    label: 'EXPERIMENTAL Waystone demo rules on an isolated regtest node; not Bitcoin consensus, not interoperable',
    phase: PHASE,
    node: {
      subversion: network.subversion,
      version: network.version,
      chain: chain.chain,
      connections: network.connections,
      localservices: network.localservicesnames,
    },
    cases: [],
  };

  if (PHASE === 'enforced') {
    const cases = ['bip360-secp256k1', 'secp521r1', 'secp256k1+secp521r1'].map(makeCase);
    const funded = [];
    for (const c of cases) funded.push(await fund(c, minerCase.spk));
    await rpc('generatetoaddress', [100, minerCase.address]); // coinbase maturity
    for (const [index, c] of cases.entries()) {
      const s = spendOf(c, funded[index]);
      const summary = ({ valid, error, leafVersion }) => ({ valid, error, leafVersion });
      const local = {
        valid: summary(c.check(s.valid, 0, s.prevouts)),
        tampered: summary(c.check(s.tampered, 0, s.prevouts)),
      };
      const record = {
        kind: c.kind,
        address: c.address,
        funding: { ...funded[index], amount: String(funded[index].amount) },
        local,
      };
      record.mempoolPolicyValid = (await rpc('testmempoolaccept', [[hex(w.serializeRawTx(s.valid))]]))[0];
      // generateblock validates the block with TestBlockValidity (consensus) without the mempool.
      try {
        await rpc('generateblock', [minerCase.address, [hex(w.serializeRawTx(s.tampered))], false]);
        record.generateblockTampered = 'ACCEPTED (unexpected)';
      } catch (error) {
        record.generateblockTampered = error.rpc?.message ?? String(error);
      }
      record.tamperedBlock = await rejection(s.tampered, minerCase.spk, 10_000n);
      if (s.tamperedK1) record.tamperedK1Block = await rejection(s.tamperedK1, minerCase.spk, 10_000n);
      const block = await buildBlock([s.valid], minerCase.spk, 10_000n);
      record.validBlock = {
        blockHash: block.hash,
        height: block.height,
        submitblock: await rpc('submitblock', [block.hex]),
      };
      const mined = await rpc('getblock', [block.hash, 2]);
      const spendTxid = hex(reverse(sha256d(w.serializeRawTx(s.valid, false))));
      record.validBlock.confirmations = mined.confirmations;
      record.validBlock.spendTxid = spendTxid;
      record.validBlock.inBlock = mined.tx.some((tx) => tx.txid === spendTxid);
      record.validBlock.spentOutputGone = (await rpc('gettxout', [funded[index].txid, 0])) === null;
      record.validBlock.newOutput = await rpc('gettxout', [spendTxid, 0]);
      evidence.cases.push(record);
    }
  } else {
    // Contrast: the same binary WITHOUT -waystoneexperimental treats witness v2 as anyone-can-spend (vanilla rule).
    const c = makeCase('secp521r1');
    const funding = await fund(c, minerCase.spk);
    await rpc('generatetoaddress', [100, minerCase.address]);
    const s = spendOf(c, funding);
    const block = await buildBlock([s.tampered], minerCase.spk, 10_000n);
    evidence.cases.push({
      kind: c.kind,
      note: 'tampered signature submitted to the node WITHOUT the experimental rules',
      submitblock: await rpc('submitblock', [block.hex]),
      acceptedAsTip: (await rpc('getbestblockhash')) === block.hash,
    });
  }
  evidence.height = await rpc('getblockcount');
  writeFileSync(EVIDENCE, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
