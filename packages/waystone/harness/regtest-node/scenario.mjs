// EXPERIMENTAL Waystone regtest harness: the scenario (see README.md). It talks only to the local node that run.sh
// started (127.0.0.1, cookie auth) and refuses any chain other than regtest. Keys are synthetic CSPRNG keys of this run.
// Every expectation is asserted: the process exits non-zero as soon as one does not hold.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const w = require('../../dist/index.js'); // @dfx.swiss/waystone, built by run.sh
const { schnorr } = require('@noble/curves/secp256k1');
const { p521 } = require('@noble/curves/p521');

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

function must(condition, what) {
  if (!condition) throw new Error(`harness expectation failed: ${what}`);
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
const bytes66 = (n) => Uint8Array.from(Buffer.from(n.toString(16).padStart(132, '0'), 'hex'));
const toBig = (bytes) => BigInt(`0x${hex(bytes) || '0'}`);

/** The node's rejection text of a script error (Core's ScriptErrorString). */
const REASON = {
  empty: 'Witness program was passed an empty witness',
  mismatch: 'Witness program hash mismatch',
  controlSize: 'Invalid Taproot control block size',
  badOpcode: 'Opcode missing or not understood',
  cleanStack: 'Stack size must be exactly one after execution',
  evalFalse: 'Script evaluated without error but finished with a false/empty top stack element',
  pubkeyVersion: 'Public key version reserved for soft-fork upgrades',
  pubkeyType: 'Public key is neither compressed or uncompressed',
  sigSize: 'Invalid Schnorr signature size',
  sigHashType: 'Invalid Schnorr signature hash type',
  sig: 'Invalid Schnorr signature',
  leafVersion: 'Taproot version reserved for soft-fork upgrades',
};
const blockReason = (reason) => `block-script-verify-flag-failed (${reason})`;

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
 * valid and the invalid spends, so a rejection can only come from the spend itself.
 */
async function buildBlock(txs, minerScript, fees) {
  const gbt = await rpc('getblocktemplate', [{ rules: ['segwit'] }]);
  const marker = new TextEncoder().encode('dfx-waystone-harness');
  const wtxids = [new Uint8Array(32), ...txs.map((tx) => sha256d(w.serializeRawTx(tx)))];
  const commitment = sha256d(concat(merkle(wtxids), new Uint8Array(32)));
  const coinbase = {
    version: 2,
    inputs: [
      {
        txid: new Uint8Array(32),
        vout: 0xffffffff,
        scriptSig: concat(scriptNum(gbt.height), [marker.length], marker),
        sequence: 0xffffffff,
        witness: [new Uint8Array(32)],
      },
    ],
    outputs: [
      { amount: BigInt(gbt.coinbasevalue) + fees, script: minerScript },
      { amount: 0n, script: concat([0x6a, 0x24, 0xaa, 0x21, 0xa9, 0xed], commitment) },
    ],
    lockTime: 0,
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

async function fund(spk) {
  const block = await buildBlock([], spk, 0n);
  const result = await rpc('submitblock', [block.hex]);
  must(result === null, `funding block accepted (got ${result})`);
  const coinbase = (await rpc('getblock', [block.hash, 2])).tx[0];
  return {
    txid: coinbase.txid,
    vout: 0,
    amount: BigInt(Math.round(coinbase.vout[0].value * 1e8)),
    height: block.height,
    spk,
  };
}

/** A transaction spending `coins` (in order) to one output; witnesses are set by the caller. */
function txOf(coins, outputScript) {
  const total = coins.reduce((sum, coin) => sum + coin.amount, 0n);
  return {
    version: 2,
    inputs: coins.map((coin) => ({
      txid: reverse(unhex(coin.txid)),
      vout: coin.vout,
      scriptSig: new Uint8Array(0),
      sequence: 0xfffffffd,
      witness: [],
    })),
    outputs: [{ amount: total - 10_000n, script: outputScript }],
    lockTime: 0,
  };
}
const prevoutsOf = (coins) => coins.map((coin) => ({ amount: coin.amount, script: coin.spk }));
const withWitness = (tx, index, witness) => ({
  ...tx,
  inputs: tx.inputs.map((input, i) => (i === index ? { ...input, witness } : input)),
});

/** Submits a block with `tx`; returns the node's verdict and checks that a rejected block did not become the tip. */
async function submit(tx, minerScript) {
  const block = await buildBlock([tx], minerScript, 10_000n);
  const result = await rpc('submitblock', [block.hex]);
  const tip = await rpc('getbestblockhash');
  const tips = await rpc('getchaintips');
  const status = tips.find((t) => t.hash === block.hash)?.status ?? null;
  if (result !== null)
    must(tip !== block.hash && status === 'invalid', `rejected block ${block.hash} is no tip and marked invalid`);
  else must(tip === block.hash, `accepted block ${block.hash} is the tip`);
  return { blockHash: block.hash, height: block.height, submitblock: result, chainTipStatus: status };
}

const summary = ({ valid, error, leafVersion }) => ({ valid, error, leafVersion });

/** The three key types the node enforces: the BIP-360 leaf and the two EXPERIMENTAL demo leaves. */
function makeCase(kind) {
  const k1 = schnorr.utils.randomPrivateKey();
  const p521Secret = w.p521DemoRandomSecretKey();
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
    // The same helpers the wallet's live path signs with.
    const keys = { keyType: kind, secp256k1SecretKey: k1, secp521r1SecretKey: p521Secret };
    script = w.waystoneDemoLeafScript(kind, w.waystoneDemoPublicKey(keys));
    leafVersion = w.WAYSTONE_DEMO_LEAF_VERSION;
    hashType = w.WAYSTONE_DEMO_HASH_TYPE;
    keyVersion = info.flag;
    sign = (sighash) => w.waystoneDemoSignature(keys, sighash);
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

/** Phase "enforced", part 1: per key type a valid spend is mined and tampered signatures are rejected by consensus. */
async function keyTypeCases(minerSpk) {
  const cases = ['bip360-secp256k1', 'secp521r1', 'secp256k1+secp521r1'].map(makeCase);
  const funded = [];
  for (const c of cases) funded.push(await fund(c.spk));
  await rpc('generatetoaddress', [
    100,
    w.p2mrAddress(w.p2mrTree({ script: Uint8Array.of(0x51), leafVersion: 0xc0 }).merkleRoot, 'regtest'),
  ]);
  const records = [];
  for (const [index, c] of cases.entries()) {
    const coin = funded[index];
    const tx = txOf([coin], c.spk);
    const prevouts = prevoutsOf([coin]);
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
    const flip = (i) => {
      const copy = signature.slice();
      copy[i] ^= 0x01;
      return copy;
    };
    const valid = withWitness(tx, 0, [signature, leaf.script, leaf.controlBlock]);
    const tampered = withWitness(tx, 0, [
      flip(c.hashType === 0 ? signature.length - 1 : signature.length - 2),
      leaf.script,
      leaf.controlBlock,
    ]);
    const record = {
      kind: c.kind,
      address: c.address,
      funding: { ...coin, amount: String(coin.amount), spk: undefined },
    };
    record.local = { valid: summary(c.check(valid, 0, prevouts)), tampered: summary(c.check(tampered, 0, prevouts)) };
    must(record.local.valid.valid === true && record.local.tampered.valid === false, `${c.kind}: package verdicts`);
    record.mempoolPolicyValid = (await rpc('testmempoolaccept', [[hex(w.serializeRawTx(valid))]]))[0];
    try {
      await rpc('generateblock', [
        w.p2mrAddress(c.tree.merkleRoot, 'regtest'),
        [hex(w.serializeRawTx(tampered))],
        false,
      ]);
      record.generateblockTampered = 'ACCEPTED';
    } catch (error) {
      record.generateblockTampered = error.rpc?.message ?? String(error);
    }
    must(
      record.generateblockTampered.includes(blockReason(REASON.sig)),
      `${c.kind}: generateblock refuses the tampered spend`,
    );
    record.tamperedBlock = await submit(tampered, minerSpk);
    must(record.tamperedBlock.submitblock === blockReason(REASON.sig), `${c.kind}: tampered block rejected`);
    if (c.kind === 'secp256k1+secp521r1') {
      record.tamperedK1Block = await submit(withWitness(tx, 0, [flip(0), leaf.script, leaf.controlBlock]), minerSpk);
      must(
        record.tamperedK1Block.submitblock === blockReason(REASON.sig),
        `${c.kind}: secp256k1 half tampered rejected`,
      );
    }
    record.validBlock = await submit(valid, minerSpk);
    must(record.validBlock.submitblock === null, `${c.kind}: valid block accepted`);
    const mined = await rpc('getblock', [record.validBlock.blockHash, 2]);
    const spendTxid = hex(reverse(sha256d(w.serializeRawTx(valid, false))));
    record.validBlock.spendTxid = spendTxid;
    record.validBlock.confirmations = mined.confirmations;
    record.validBlock.inBlock = mined.tx.some((t) => t.txid === spendTxid);
    record.validBlock.spentOutputGone = (await rpc('gettxout', [coin.txid, 0])) === null;
    record.validBlock.newOutputValue = (await rpc('gettxout', [spendTxid, 0]))?.value ?? null;
    must(record.validBlock.inBlock && record.validBlock.confirmations >= 1, `${c.kind}: spend confirmed`);
    must(record.validBlock.spentOutputGone && record.validBlock.newOutputValue !== null, `${c.kind}: UTXO set updated`);
    records.push(record);
  }
  return records;
}

/**
 * Phase "enforced", part 2: one tree whose leaves reach every rejection branch of the patch. For each case the node's
 * verdict is compared with the package's (`checkWaystoneDemoInput` for 0xc2 and the structure, `checkP2mrInput` for
 * 0xc0). The one expected difference is a 0xc0 leaf other than `<key> OP_CHECKSIG`: the node runs it as BIP-342
 * tapscript, the package refuses to judge it.
 */
async function branchCases(minerSpk) {
  const k1 = schnorr.utils.randomPrivateKey();
  const secret = w.p521DemoRandomSecretKey();
  const P = w.p521DemoPublicKey(secret);
  const n = p521.CURVE.n;
  const G = p521.ProjectivePoint.BASE;
  const dPrime = toBig(secret);
  const d = (G.multiply(dPrime).toAffine().y & 1n) === 0n ? dPrime : n - dPrime;
  let notOnCurve = 1n;
  for (; ; notOnCurve++) {
    try {
      p521.ProjectivePoint.fromHex(concat([0x02], bytes66(notOnCurve)));
    } catch {
      break;
    }
  }
  const push = (data) => (data.length <= 75 ? concat([data.length], data) : concat([0x4c, data.length], data));
  const leafSet = {
    good: { script: w.waystoneDemoLeafScript('secp521r1', P), leafVersion: 0xc2 },
    noTemplate: { script: Uint8Array.of(0x51), leafVersion: 0xc2 },
    unknownFlag: { script: concat(push(concat([0xa5], P)), [0xac]), leafVersion: 0xc2 },
    shortKey: { script: concat(push(concat([0xa1], new Uint8Array(32).fill(7))), [0xac]), leafVersion: 0xc2 },
    keyNotOnCurve: { script: concat(push(concat([0xa1], bytes66(notOnCurve))), [0xac]), leafVersion: 0xc2 },
    leafC4: { script: Uint8Array.of(0x51), leafVersion: 0xc4 },
    tapscriptTrue: { script: Uint8Array.of(0x51), leafVersion: 0xc0 },
    checksig: { script: w.checksigLeafScript(schnorr.getPublicKey(k1)), leafVersion: 0xc0 },
    extraByte: { script: concat(push(concat([0xa1], P)), [0xac, 0xac]), leafVersion: 0xc2 },
    emptyKey: { script: Uint8Array.of(0x4c, 0x00, 0xac), leafVersion: 0xc2 },
    keyTooLarge: { script: concat(push(concat([0xa1], new Uint8Array(66).fill(0xff))), [0xac]), leafVersion: 0xc2 },
  };
  const L = leafSet;
  const tree = w.p2mrTree([
    [
      [L.good, L.noTemplate],
      [L.unknownFlag, L.shortKey],
    ],
    [
      [
        [L.keyNotOnCurve, L.leafC4],
        [L.tapscriptTrue, L.checksig],
      ],
      [[L.extraByte, L.emptyKey], L.keyTooLarge],
    ],
  ]);
  const leafOf = (input) =>
    tree.leaves.find(
      (leaf) => w.bytesToHex(leaf.script) === w.bytesToHex(input.script) && leaf.leafVersion === input.leafVersion,
    );
  const spk = w.p2mrScriptPubKey(tree.merkleRoot);
  const coins = [];
  for (let i = 0; i < 3; i++) coins.push(await fund(spk));
  await rpc('generatetoaddress', [
    100,
    w.p2mrAddress(w.p2mrTree({ script: Uint8Array.of(0x51), leafVersion: 0xc0 }).merkleRoot, 'regtest'),
  ]);

  // Spends of coin 0 (never spent): every rejection branch.
  const tx = txOf([coins[0]], spk);
  const prevouts = prevoutsOf([coins[0]]);
  const good = leafOf(L.good);
  const sighashA1 = w.p2mrSigHash({
    tx,
    inputIndex: 0,
    prevouts,
    hashType: 0x01,
    keyVersion: 0xa1,
    leafHash: good.leafHash,
  });
  const sigData = w.p521DemoSign(sighashA1, secret);
  const sig = concat(sigData, [0x01]);
  const r = toBig(sigData) >> 521n;
  const s = toBig(sigData) & ((1n << 521n) - 1n);
  const challenge = (rValue) => {
    const tag = createHash('sha256').update('WaystoneDemo/P521/challenge').digest();
    const digest = createHash('shake256', { outputLength: 98 })
      .update(concat(tag, tag, bytes66(rValue), P, sighashA1))
      .digest();
    return toBig(digest) % n;
  };
  const rInf = G.multiply(5n).toAffine().x;
  let k = 7n;
  while ((G.multiply(k).toAffine().y & 1n) === 0n) k++;
  const rOdd = G.multiply(k).toAffine().x;
  // r || s packed into 131 bytes as p521DemoSign does, followed by SIGHASH_ALL.
  const packed = (rValue, sValue) =>
    concat(Buffer.from(((rValue << 521n) | sValue).toString(16).padStart(262, '0'), 'hex'), [0x01]);
  const cb = good.controlBlock;
  const flipped = (bytes, i, mask = 0x01) => {
    const copy = bytes.slice();
    copy[i] ^= mask;
    return copy;
  };
  const W = (leaf, stack) => [...stack, leafOf(leaf).script, leafOf(leaf).controlBlock];
  const matrix = [
    ['empty witness', [], REASON.empty],
    ['one witness element', [cb], REASON.mismatch],
    ['two elements ending in an annex', [good.script, Uint8Array.of(0x50, 0x01)], REASON.mismatch],
    ['control block of 34 bytes', [sig, good.script, concat(cb, [0x00])], REASON.controlSize],
    ['control byte with the low bit 0', [sig, good.script, flipped(cb, 0)], REASON.controlSize],
    ['tampered Merkle path', [sig, good.script, flipped(cb, 1)], REASON.mismatch],
    ['0xc2 script without the template', W(L.noTemplate, [sig]), REASON.badOpcode],
    ['0xc2 template with a trailing byte', W(L.extraByte, [sig]), REASON.badOpcode],
    ['two stack elements', W(L.good, [sig, sig]), REASON.cleanStack],
    ['empty signature', W(L.good, [new Uint8Array(0)]), REASON.evalFalse],
    ['unknown prefix byte 0xa5', W(L.unknownFlag, [sig]), REASON.pubkeyVersion],
    ['key of the wrong length for 0xa1', W(L.shortKey, [sig]), REASON.pubkeyVersion],
    ['empty prefixed key (OP_PUSHDATA1 0)', W(L.emptyKey, [sig]), REASON.pubkeyType],
    ['signature one byte short', W(L.good, [concat(sigData.subarray(1), [0x01])]), REASON.sigSize],
    ['SIGHASH_DEFAULT byte', W(L.good, [concat(sigData, [0x00])]), REASON.sigHashType],
    ['undefined hash type 0x04', W(L.good, [concat(sigData, [0x04])]), REASON.sigHashType],
    ['tampered secp521r1 signature', W(L.good, [flipped(sig, 129)]), REASON.sig],
    ['packed signature above 1042 bits', W(L.good, [flipped(sig, 0, 0x80)]), REASON.sig],
    ['r not below p', W(L.good, [packed(p521.CURVE.Fp.ORDER, s)]), REASON.sig],
    ['s not below n', W(L.good, [packed(r, n)]), REASON.sig],
    ['R at infinity', W(L.good, [packed(rInf, (challenge(rInf) * d) % n)]), REASON.sig],
    ['R with odd y', W(L.good, [packed(rOdd, (k + challenge(rOdd) * d) % n)]), REASON.sig],
    ['key x not on the curve', W(L.keyNotOnCurve, [sig]), REASON.sig],
    ['key x not below p', W(L.keyTooLarge, [sig]), REASON.sig],
    ['leaf version 0xc4', W(L.leafC4, []), REASON.leafVersion],
  ];
  const results = [];
  for (const [name, witness, reason] of matrix) {
    const spend = withWitness(tx, 0, witness);
    const pkg = summary(w.checkWaystoneDemoInput(spend, 0, prevouts));
    const node = await submit(spend, minerSpk);
    must(node.submitblock === blockReason(reason), `${name}: node reason ${node.submitblock}, expected ${reason}`);
    must(pkg.valid === false, `${name}: the package refuses it too (${JSON.stringify(pkg)})`);
    results.push({ name, node: node.submitblock, chainTipStatus: node.chainTipStatus, package: pkg });
  }

  // Coins 1 and 2: SIGHASH_SINGLE without an output at the input's index (input 1 of 2, one output).
  const two = txOf([coins[1], coins[2]], spk);
  const twoPrevouts = prevoutsOf([coins[1], coins[2]]);
  const twoSighash = w.p2mrSigHash({
    tx: two,
    inputIndex: 0,
    prevouts: twoPrevouts,
    hashType: 0x01,
    keyVersion: 0xa1,
    leafHash: good.leafHash,
  });
  const single = withWitness(
    withWitness(two, 0, W(L.good, [concat(w.p521DemoSign(twoSighash, secret), [0x01])])),
    1,
    W(L.good, [concat(w.p521DemoSign(twoSighash, secret), [0x03])]),
  );
  const singlePkg = summary(w.checkWaystoneDemoInput(single, 1, twoPrevouts));
  const singleNode = await submit(single, minerSpk);
  must(
    singleNode.submitblock === blockReason(REASON.sigHashType),
    `SIGHASH_SINGLE without output: ${singleNode.submitblock}`,
  );
  must(singlePkg.valid === false && singlePkg.error === 'invalid-hash-type', 'SIGHASH_SINGLE without output: package');
  results.push({
    name: 'SIGHASH_SINGLE without an output (input 1 of 2)',
    node: singleNode.submitblock,
    chainTipStatus: singleNode.chainTipStatus,
    package: singlePkg,
  });

  // Coin 1: a 0xc0 leaf that is not `<key> OP_CHECKSIG` (OP_TRUE). Valid BIP-342 tapscript, so the node mines it; the
  // package refuses to judge it (expected difference).
  const trueSpend = withWitness(txOf([coins[1]], spk), 0, W(L.tapscriptTrue, []));
  const truePkg = summary(w.checkP2mrInput(trueSpend, 0, prevoutsOf([coins[1]])));
  const trueNode = await submit(trueSpend, minerSpk);
  must(trueNode.submitblock === null, '0xc0 OP_TRUE leaf mined (BIP-342)');
  must(
    truePkg.valid === false && truePkg.error === 'unsupported-script',
    '0xc0 OP_TRUE leaf: package refuses to judge it',
  );
  results.push({
    name: '0xc0 OP_TRUE leaf (expected difference)',
    node: 'accepted',
    height: trueNode.height,
    package: truePkg,
  });

  // Coin 2: a valid BIP-340 spend with an annex (covered by the signature).
  const annex = Uint8Array.of(0x50, 0xd5, 0xf0);
  const annexTx = txOf([coins[2]], spk);
  const annexPrevouts = prevoutsOf([coins[2]]);
  const checksigLeaf = leafOf(L.checksig);
  const annexSighash = w.p2mrSigHash({
    tx: annexTx,
    inputIndex: 0,
    prevouts: annexPrevouts,
    hashType: 0x00,
    keyVersion: 0x00,
    leafHash: checksigLeaf.leafHash,
    annex,
  });
  const annexSpend = withWitness(annexTx, 0, [
    schnorr.sign(annexSighash, k1),
    checksigLeaf.script,
    checksigLeaf.controlBlock,
    annex,
  ]);
  const annexPkg = summary(w.checkP2mrInput(annexSpend, 0, annexPrevouts));
  const annexNode = await submit(annexSpend, minerSpk);
  must(
    annexNode.submitblock === null && annexPkg.valid === true,
    'valid spend with an annex: node and package accept it',
  );
  results.push({
    name: 'valid BIP-340 spend with an annex',
    node: 'accepted',
    height: annexNode.height,
    package: annexPkg,
  });
  return results;
}

/**
 * Phase "enforced", part 3: DFX test network v2 (Waystone v2, key 0xa7, secp256k1 + secp521r1 + SHRINCS) with the keys
 * of identity 0 of the shared known-answer file. Real coins of the chain: a valid spend of one input and one of eight
 * inputs are mined; on another coin every negative case of the contract is refused by consensus with its exact reason
 * (and by the package), then the valid spend of that same coin is mined.
 */
async function tripleCases(minerSpk) {
  const kat = JSON.parse(
    readFileSync(new URL('../../src/__tests__/fixtures/waystone-v2-triple-kat.json', import.meta.url)),
  );
  const id = kat.identities[0];
  const shrincs = await w.instantiateShrincs();
  const keys = {
    secp256k1SecretKey: unhex(id.secp256k1SecretKey),
    secp521r1SecretKey: unhex(id.secp521r1SecretKey),
    shrincsSecretKey: unhex(id.shrincsSecretKey),
  };
  const output = w.waystoneTripleOutput({
    secp256k1: unhex(id.publicKey.secp256k1),
    secp521r1: unhex(id.publicKey.secp521r1),
    shrincs: unhex(id.publicKey.shrincs),
  });
  must(output.address === id.address && hex(output.leaf.controlBlock) === 'c3', 'v2: identity 0 of the KAT file');
  const { script, controlBlock, leafHash } = output.leaf;
  const spk = output.scriptPubKey;
  const coins = [];
  for (let i = 0; i < 10; i++) coins.push(await fund(spk));
  await rpc('generatetoaddress', [
    100,
    w.p2mrAddress(w.p2mrTree({ script: Uint8Array.of(0x51), leafVersion: 0xc0 }).merkleRoot, 'regtest'),
  ]);

  /** A payment of `inputs` to identity 1 of the KAT file and change back, every input signed with all three keys. */
  const pay = (inputs) => {
    const tx = txOf(inputs, spk);
    tx.outputs = [
      { amount: 10_000n, script: unhex(kat.identities[1].scriptPubKey) },
      { amount: tx.outputs[0].amount - 10_000n, script: spk },
    ];
    const prevouts = prevoutsOf(inputs);
    for (let index = 0; index < inputs.length; index++) {
      const signature = w.signWaystoneTripleInput({ tx, inputIndex: index, prevouts, script, keys, shrincs });
      tx.inputs[index].witness = [signature, script, controlBlock];
    }
    return { tx, prevouts };
  };
  const mined = async (name, { tx, prevouts }) => {
    const local = tx.inputs.map((_, index) => summary(w.checkWaystoneTripleInput(tx, index, prevouts, shrincs)));
    must(
      local.every((check) => check.valid),
      `v2 ${name}: the package accepts every input`,
    );
    const node = await submit(tx, minerSpk);
    must(node.submitblock === null, `v2 ${name}: block accepted (${node.submitblock})`);
    const serialized = w.serializeRawTx(tx);
    const base = w.serializeRawTx(tx, false).length;
    const weight = base * 4 + serialized.length - base;
    const spendTxid = hex(reverse(sha256d(w.serializeRawTx(tx, false))));
    const block = await rpc('getblock', [node.blockHash, 2]);
    must(
      block.tx.some((t) => t.txid === spendTxid),
      `v2 ${name}: spend in the block`,
    );
    for (const input of tx.inputs)
      must((await rpc('gettxout', [hex(reverse(input.txid)), input.vout])) === null, `v2 ${name}: input spent`);
    must((await rpc('gettxout', [spendTxid, 1]))?.value !== undefined, `v2 ${name}: change output exists`);
    return {
      name,
      inputs: tx.inputs.length,
      txid: spendTxid,
      bytes: serialized.length,
      weight,
      vsize: Math.ceil(weight / 4),
      witnessSignatureBytes: tx.inputs[0].witness[0].length,
      height: node.height,
      blockHash: node.blockHash,
    };
  };

  const records = { address: output.address, valid: [], negatives: [] };
  records.valid.push(await mined('one input', pay([coins[0]])));
  records.valid.push(await mined('eight inputs', pay(coins.slice(1, 9))));

  // Coin 9: every negative case, then its valid spend.
  const { tx, prevouts } = pay([coins[9]]);
  const [signature] = tx.inputs[0].witness;
  const sigHash = w.waystoneTripleSigHash(tx, 0, prevouts, script);
  const k1 = signature.subarray(0, 64);
  const p521Sig = signature.subarray(64, 195);
  const context = new TextEncoder().encode('DFX/Waystone/v2');
  const tripleOver = (hash, ctx = context, bind = true) => {
    const a = schnorr.sign(hash, keys.secp256k1SecretKey);
    const b = w.p521DemoSign(hash, keys.secp521r1SecretKey);
    const s = shrincs.signStateless(bind ? concat(hash, a, b) : hash, ctx, keys.shrincsSecretKey);
    return concat(a, b, s, [0x01]);
  };
  const flip = (bytes, i) => {
    const copy = bytes.slice();
    copy[i] ^= 0x01;
    return copy;
  };
  const sigA3 = tripleOver(w.p2mrSigHash({ tx, inputIndex: 0, prevouts, hashType: 1, keyVersion: 0xa3, leafHash }));
  // Isolated cases (as `isolated` of waystone-v2-triple-isolated-kat.json): exactly one of the three checks fails. A
  // changed secp256k1 or secp521r1 signature gets a SHRINCS signature over it, so SHRINCS and the third stay valid.
  const shrincsSig = signature.subarray(195, -1);
  const rebind = (a, b) => concat(a, b, shrincs.signStateless(concat(sigHash, a, b), context, keys.shrincsSecretKey), [0x01]);
  const otherShrincsSig = shrincs.signStateless(
    concat(sigHash, k1, p521Sig),
    context,
    unhex(kat.identities[1].shrincsSecretKey),
  );
  const publicKeys = { k1: unhex(id.publicKey.secp256k1), p521: unhex(id.publicKey.secp521r1), shrincs: unhex(id.publicKey.shrincs) };
  /** The verdict of each of the three checks on its own for a 5973-byte signature of input 0. */
  const components = (sig) => {
    const a = sig.subarray(0, 64);
    const b = sig.subarray(64, 195);
    const s = sig.subarray(195, -1);
    return {
      secp256k1: schnorr.verify(a, sigHash, publicKeys.k1),
      secp521r1: w.p521DemoVerify(b, sigHash, publicKeys.p521),
      shrincs: s[0] === 0xff && shrincs.verify(concat(sigHash, a, b), s, context, publicKeys.shrincs),
    };
  };
  const isolatedOnly = (component) => ({ secp256k1: true, secp521r1: true, shrincs: true, [component]: false });
  must(
    JSON.stringify(components(signature)) === JSON.stringify({ secp256k1: true, secp521r1: true, shrincs: true }),
    'v2 isolated: the valid control passes all three checks',
  );
  // The control itself is mined at the end (producer path, signature5973).
  records.isolatedControl = components(signature);
  // A key of 146 bytes with one part changed: byte `at` of the key data (0-31 secp256k1, 32-97 secp521r1, 98-145 SHRINCS).
  const changedKey = (at) => concat(script.subarray(0, 3), flip(script.subarray(3, 149), at), [0xac]);
  const otherKey = changedKey(40);
  const shortKeyScript = concat([0x4c, 0x92, 0xa7], script.subarray(3, 148), [0xac]);
  const single = (leafScript) => w.p2mrTree({ script: leafScript, leafVersion: 0xc2 });
  // Outputs of their own, each spent with the identity's three signatures through the leaf `reveal` of its tree.
  const others = {
    'secp256k1 part of the key changed (its own output)': { tree: single(changedKey(5)), reason: REASON.sig },
    'secp521r1 part of the key changed (its own output)': { tree: single(otherKey), reason: REASON.sig },
    'SHRINCS part of the key changed (its own output)': { tree: single(changedKey(98 + 5)), reason: REASON.sig },
    '0xa7 with a key of 145 bytes (149-byte script)': { tree: single(shortKeyScript), reason: REASON.badOpcode },
    'the triple leaf as one of two leaves (control block of 33 bytes)': {
      tree: w.p2mrTree([
        { script, leafVersion: 0xc2 },
        { script: Uint8Array.of(0x51), leafVersion: 0xc0 },
      ]),
      reason: REASON.controlSize,
    },
  };
  const matrix = [
    ['secp256k1 signature tampered', [flip(signature, 10), script, controlBlock], REASON.sig],
    ['secp521r1 signature tampered', [flip(signature, 134), script, controlBlock], REASON.sig],
    ['SHRINCS signature tampered', [flip(signature, 3195), script, controlBlock], REASON.sig],
    ['SHRINCS indicator byte not stateless', [flip(signature, 195), script, controlBlock], REASON.sig],
    [
      'hash type SIGHASH_DEFAULT',
      [concat(signature.subarray(0, -1), [0x00]), script, controlBlock],
      REASON.sigHashType,
    ],
    ['hash type 0x81', [concat(signature.subarray(0, -1), [0x81]), script, controlBlock], REASON.sigHashType],
    ['hash type 0x03', [concat(signature.subarray(0, -1), [0x03]), script, controlBlock], REASON.sigHashType],
    ['signature 5972 bytes', [signature.subarray(1), script, controlBlock], REASON.sigSize],
    ['signature 5974 bytes', [concat([0], signature), script, controlBlock], REASON.sigSize],
    ['secp256k1 signature only', [concat(k1, [0x01]), script, controlBlock], REASON.sigSize],
    ['secp256k1 and secp521r1 only', [concat(k1, p521Sig, [0x01]), script, controlBlock], REASON.sigSize],
    ['SHRINCS over the signature hash only', [tripleOver(sigHash, context, false), script, controlBlock], REASON.sig],
    [
      'SHRINCS context DFX/Waystone/v1',
      [tripleOver(sigHash, new TextEncoder().encode('DFX/Waystone/v1')), script, controlBlock],
      REASON.sig,
    ],
    ['signatures over key_version 0xa3', [sigA3, script, controlBlock], REASON.sig],
    ['annex appended', [signature, script, controlBlock, Uint8Array.of(0x50, 0x01)], REASON.controlSize],
    ['control block c2', [signature, script, Uint8Array.of(0xc2)], REASON.controlSize],
    [
      'control block with an extra node',
      [signature, script, concat(controlBlock, new Uint8Array(32))],
      REASON.mismatch,
    ],
    ['empty signature', [new Uint8Array(0), script, controlBlock], REASON.evalFalse],
    ['two stack elements', [signature, signature, script, controlBlock], REASON.cleanStack],
    ['script of another key (not the program)', [signature, otherKey, controlBlock], REASON.mismatch],
    ['leaf version 0xc0 for the triple script (control block c1)', [signature, script, Uint8Array.of(0xc1)], REASON.mismatch],
    ...Object.entries(others).map(([name, { reason }]) => [name, null, reason]),
    [
      'isolated: secp256k1 signature one bit changed, secp521r1 and SHRINCS valid',
      [rebind(flip(k1, 10), p521Sig), script, controlBlock],
      REASON.sig,
      'secp256k1',
    ],
    [
      'isolated: secp256k1 signature all zero, secp521r1 and SHRINCS valid',
      [rebind(new Uint8Array(64), p521Sig), script, controlBlock],
      REASON.sig,
      'secp256k1',
    ],
    [
      'isolated: secp521r1 signature one bit changed, secp256k1 and SHRINCS valid',
      [rebind(k1, flip(p521Sig, 70)), script, controlBlock],
      REASON.sig,
      'secp521r1',
    ],
    [
      'isolated: secp521r1 signature all zero, secp256k1 and SHRINCS valid',
      [rebind(k1, new Uint8Array(131)), script, controlBlock],
      REASON.sig,
      'secp521r1',
    ],
    [
      'isolated: SHRINCS signature one bit changed, secp256k1 and secp521r1 valid',
      [concat(k1, p521Sig, flip(shrincsSig, 3000), [0x01]), script, controlBlock],
      REASON.sig,
      'shrincs',
    ],
    [
      'isolated: SHRINCS signature of another SHRINCS key, secp256k1 and secp521r1 valid',
      [concat(k1, p521Sig, otherShrincsSig, [0x01]), script, controlBlock],
      REASON.sig,
      'shrincs',
    ],
  ];
  for (const [name, witness, reason, isolates] of matrix) {
    let checks;
    if (isolates) {
      checks = components(witness[0]);
      must(
        JSON.stringify(checks) === JSON.stringify(isolatedOnly(isolates)),
        `v2 ${name}: only the ${isolates} check fails (${JSON.stringify(checks)})`,
      );
    }
    let spend;
    let spendPrevouts = prevouts;
    if (witness) {
      spend = withWitness(tx, 0, witness);
    } else {
      // An output of its own: fund it, then spend it with the main identity's signatures through its first leaf.
      const otherTree = others[name].tree;
      const otherScript = otherTree.leaves[0].script;
      const otherSpk = w.p2mrScriptPubKey(otherTree.merkleRoot);
      const coin = await fund(otherSpk);
      await rpc('generatetoaddress', [
        100,
        w.p2mrAddress(w.p2mrTree({ script: Uint8Array.of(0x51), leafVersion: 0xc0 }).merkleRoot, 'regtest'),
      ]);
      const otherTx = txOf([coin], otherSpk);
      spendPrevouts = prevoutsOf([coin]);
      const hash = w.p2mrSigHash({
        tx: otherTx,
        inputIndex: 0,
        prevouts: spendPrevouts,
        hashType: 1,
        keyVersion: 0xa7,
        leafHash: otherTree.leaves[0].leafHash,
      });
      spend = withWitness(otherTx, 0, [tripleOver(hash), otherScript, otherTree.leaves[0].controlBlock]);
    }
    const pkg = summary(w.checkWaystoneTripleInput(spend, 0, spendPrevouts, shrincs));
    const node = await submit(spend, minerSpk);
    must(node.submitblock === blockReason(reason), `v2 ${name}: node reason ${node.submitblock}, expected ${reason}`);
    must(pkg.valid === false, `v2 ${name}: the package refuses it too (${JSON.stringify(pkg)})`);
    records.negatives.push({
      name,
      node: node.submitblock,
      chainTipStatus: node.chainTipStatus,
      package: pkg,
      ...(isolates ? { isolates, checks } : {}),
    });
  }

  // The producer path of the site (generateblock with raw transactions) and the mempool's policy, for the 5973-byte
  // signature element (above the 520-byte MAX_SCRIPT_ELEMENT_SIZE of script execution) and one byte less or more.
  const viaGenerateblock = async (spend) => {
    try {
      const { hash } = await rpc('generateblock', [w.p2mrAddress(w.p2mrTree({ script: Uint8Array.of(0x51), leafVersion: 0xc0 }).merkleRoot, 'regtest'), [hex(w.serializeRawTx(spend))]]);
      return { accepted: true, blockHash: hash };
    } catch (error) {
      return { accepted: false, reason: error.rpc?.message ?? String(error) };
    }
  };
  const producer = { mempool: (await rpc('testmempoolaccept', [[hex(w.serializeRawTx(tx))]]))[0] };
  producer.signature5972 = await viaGenerateblock(withWitness(tx, 0, [signature.subarray(1), script, controlBlock]));
  producer.signature5974 = await viaGenerateblock(withWitness(tx, 0, [concat([0], signature), script, controlBlock]));
  must(!producer.signature5972.accepted && producer.signature5972.reason.includes(REASON.sigSize), 'v2 generateblock refuses 5972');
  must(!producer.signature5974.accepted && producer.signature5974.reason.includes(REASON.sigSize), 'v2 generateblock refuses 5974');
  // The mempool refuses every spend of a witness version 2 output as non-standard (Core policy, unchanged).
  must(producer.mempool.allowed === false, 'v2 spend is non-standard for the mempool (blocks carry it)');
  producer.signature5973 = await viaGenerateblock(tx);
  must(producer.signature5973.accepted, `v2 generateblock mines the 5973-byte spend (${producer.signature5973.reason})`);
  const minedBlock = await rpc('getblock', [producer.signature5973.blockHash, 2]);
  must(minedBlock.tx.some((t) => t.txid === hex(reverse(sha256d(w.serializeRawTx(tx, false))))), 'v2 spend in the generated block');
  records.producerPath = producer;
  return records;
}

async function main() {
  const chain = await rpc('getblockchaininfo');
  must(chain.chain === 'regtest', `chain is regtest (got ${chain.chain})`);
  // The patched node reports whether it enforces the experimental rules; a client refuses a node that does not.
  const enforced = PHASE === 'enforced' || PHASE === 'history-v1';
  must(
    chain.waystone_experimental === enforced,
    `getblockchaininfo.waystone_experimental is ${enforced} (got ${chain.waystone_experimental})`,
  );
  // The capability of Waystone v2 (key 0xa7); a node of the previous patch (phase history-v1) has no such field.
  if (PHASE !== 'history-v1') {
    must(chain.waystone_triple === enforced, `getblockchaininfo.waystone_triple is ${enforced} (got ${chain.waystone_triple})`);
  } else {
    must(chain.waystone_triple === undefined, 'the previous node does not report waystone_triple');
  }
  const network = await rpc('getnetworkinfo');
  must(network.connections === 0, 'the node has no peer');
  const minerSpk = w.p2mrScriptPubKey(w.p2mrTree({ script: Uint8Array.of(0x51), leafVersion: 0xc0 }).merkleRoot);
  const evidence = {
    label: 'EXPERIMENTAL Waystone demo rules on an isolated regtest node; not Bitcoin consensus, not interoperable',
    phase: PHASE,
    node: {
      subversion: network.subversion,
      version: network.version,
      chain: chain.chain,
      waystoneExperimental: chain.waystone_experimental,
      connections: network.connections,
    },
  };
  if (PHASE === 'enforced') {
    evidence.keyTypes = await keyTypeCases(minerSpk);
    evidence.branches = await branchCases(minerSpk);
    evidence.waystoneV2 = await tripleCases(minerSpk);
  } else if (PHASE === 'history-v1') {
    // The chain of a node of the previous patch (demo keys 0xa1/0xa3 only); run.sh revalidates it with this patch.
    evidence.keyTypes = await keyTypeCases(minerSpk);
    evidence.branches = await branchCases(minerSpk);
  } else {
    // Contrast: the same binary WITHOUT -waystoneexperimental treats witness v2 as anyone-can-spend (vanilla rule).
    const c = makeCase('secp521r1');
    const coin = await fund(c.spk);
    await rpc('generatetoaddress', [100, w.p2mrAddress(c.tree.merkleRoot, 'regtest')]);
    const tx = txOf([coin], c.spk);
    const leaf = c.tree.leaves[0];
    const sighash = w.p2mrSigHash({
      tx,
      inputIndex: 0,
      prevouts: prevoutsOf([coin]),
      hashType: c.hashType,
      keyVersion: c.keyVersion,
      leafHash: leaf.leafHash,
    });
    const signature = c.sign(sighash);
    signature[signature.length - 2] ^= 0x01;
    const result = await submit(withWitness(tx, 0, [signature, leaf.script, leaf.controlBlock]), minerSpk);
    must(result.submitblock === null, 'vanilla rules accept the tampered witness v2 spend (anyone-can-spend)');
    evidence.vanilla = { kind: c.kind, note: 'tampered signature, node WITHOUT the experimental rules', ...result };
  }
  evidence.height = await rpc('getblockcount');
  evidence.passed = true;
  writeFileSync(EVIDENCE, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
