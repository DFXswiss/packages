// Waystone regtest scenario (see README.md): DRAFT rules, not Bitcoin consensus; the coins have no value.
//
// Sends every transaction of ../fixtures/wayscript-cases.json to the node that run.sh started and compares its verdict,
// and the reason of every refusal, with the expectation. PHASE=enforced: the node enforces the drafts. PHASE=vanilla: the
// same binary without -waystoneexperimental, for which P2MR outputs are open to anyone, so that every case is valid.
// PHASE=library: the rules are on, and the cases are the known-answer vectors of @dfx.swiss/waystone in the file VECTORS.
//
// It talks only to 127.0.0.1 with the cookie of that node, needs a chain at height 0, uses Node.js alone and exits with a
// failure as soon as one expectation does not hold.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

import { LIBRARY_ERRORS, libraryCases } from './library-errors.mjs';

const { RPC_PORT, DATADIR, EVIDENCE, PHASE, VECTORS } = process.env;
if (!['enforced', 'vanilla', 'library'].includes(PHASE)) throw new Error('PHASE must be enforced, vanilla or library');
const enforced = PHASE !== 'vanilla';

const load = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const sources = load('../sources.json');
const own = load('../fixtures/wayscript-cases.json');
const { funding, cases } = PHASE === 'library' ? libraryCases(JSON.parse(readFileSync(VECTORS, 'utf8'))) : own;

/** The texts of the node, one of which must be its reason to refuse the case. */
const reasons = ({ expect }) => {
  const names = PHASE === 'library' ? LIBRARY_ERRORS[expect] : [expect];
  must(names, `no reason is known for ${expect}`);
  return names.map((name) => `(${own.nodeErrors[name] ?? name})`);
};
const refusedFor = (c, text) => reasons(c).some((reason) => text?.includes(reason));

const CHAIN = enforced
  ? { rules: 3, genesis: '4afd0e6341011a3e8157a2d3f29bda85344e8e16a7037236317e07e515b6f87a', time: 1798675200, nonce: 1, halving: 210000 }
  : { rules: 0, genesis: '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206', time: 1296688602, nonce: 2, halving: 150 };
const MERKLE_ROOT = '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b';
const PAY_TO_ANCHOR = 'bcrt1pfeesnyr2tx';

const cookie = readFileSync(`${DATADIR}/regtest/.cookie`, 'utf8').trim();

async function rpc(method, ...params) {
  const response = await fetch(`http://127.0.0.1:${RPC_PORT}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Basic ${Buffer.from(cookie).toString('base64')}` },
    body: JSON.stringify({ jsonrpc: '1.0', id: method, method, params }),
  });
  const { result, error } = await response.json();
  if (error) throw new Error(`${method}: ${error.message}`);
  return result;
}

function must(condition, what) {
  if (!condition) throw new Error(`expectation failed: ${what}`);
}

const equal = (actual, expected, what) =>
  must(JSON.stringify(actual) === JSON.stringify(expected), `${what}: ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`);

// ---- Blocks ----

const sha256d = (b) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest();
const reversed = (hex) => Buffer.from(hex, 'hex').reverse();
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const pair = (a, b) => sha256d(Buffer.concat([a, b]));

/** The merkle root of one or two leaves, which is all this scenario builds itself. */
const root = ([a, b]) => (b ? pair(a, b) : a);

/** A mined block with the given coinbase (without witness) and at most one more transaction. */
function block(prev, time, coinbase, coinbaseTxid, tx) {
  const header = Buffer.concat([
    u32(0x20000000), reversed(prev), root(tx ? [coinbaseTxid, reversed(tx.txid)] : [coinbaseTxid]), u32(time), u32(0x207fffff), u32(0)]);
  // The target of regtest is half of all hashes: the first bit of the (reversed) hash is 0.
  for (let nonce = 0; sha256d(header)[31] >= 0x7f; ) header.writeUInt32LE(++nonce, 76);
  return Buffer.concat([header, Buffer.from([tx ? 2 : 1]), coinbase, tx ? Buffer.from(tx.tx, 'hex') : Buffer.alloc(0)]).toString('hex');
}

/** A block with one transaction and the commitment to its witness, made without the node's help. */
function blockWith(tip, tx) {
  const wtxid = sha256d(Buffer.from(tx.tx, 'hex'));
  const nonce = Buffer.alloc(32);
  const commitment = pair(pair(Buffer.alloc(32), wtxid), nonce);
  const height = tip.height + 1;
  must(height > 128 && height < 32768, 'the height of a self-made block takes two bytes');
  const input = Buffer.concat([Buffer.from([1]), Buffer.alloc(32), u32(0xffffffff), Buffer.from([4, 2, height & 255, height >> 8, 0x51]), u32(0xffffffff)]);
  const outputs = Buffer.concat([
    Buffer.from([2]), u64(0), Buffer.from([1, 0x51]), u64(0), Buffer.from([38, 0x6a, 0x24, 0xaa, 0x21, 0xa9, 0xed]), commitment]);
  const stripped = Buffer.concat([u32(2), input, outputs, u32(0)]);
  const full = Buffer.concat([u32(2), Buffer.from([0, 1]), input, outputs, Buffer.from([1, 32]), nonce, u32(0)]);
  return block(tip.hash, tip.time + 1, full, sha256d(stripped), tx);
}

async function tipOf() {
  const { hash, height, time } = await rpc('getblockheader', await rpc('getbestblockhash'));
  return { hash, height, time };
}

// ---- Scenario ----

const evidence = { phase: PHASE, startedAt: new Date().toISOString(), cases: [] };

const info = await rpc('getblockchaininfo');
equal(info.chain, 'regtest', 'chain');
equal(info.blocks, 0, 'the scenario needs a new chain, height');
equal(info.waystone_rules_version, CHAIN.rules, 'waystone_rules_version');
equal(info.waystone_drafts, Object.fromEntries(Object.entries(sources.drafts).map(([name, draft]) => [name, draft.commit])), 'waystone_drafts');
must(!('waystone_experimental' in info) && !('waystone_triple' in info), 'the fields of the earlier rules are gone');
equal(sources.rulesVersion, 3, 'rulesVersion of sources.json');

const genesis = await rpc('getblockheader', await rpc('getblockhash', 0));
equal([genesis.hash, genesis.time, genesis.nonce, genesis.bits, genesis.version, genesis.merkleroot],
  [CHAIN.genesis, CHAIN.time, CHAIN.nonce, '207fffff', 1, MERKLE_ROOT], 'genesis block');
evidence.version = (await rpc('getnetworkinfo')).subversion;
evidence.genesis = genesis.hash;

// Block 1 is fixed apart from its time: its coinbase pays every coin of the cases.
const now = Math.floor(Date.now() / 1000);
const first = Buffer.from(funding.tx, 'hex');
const fundingTxid = sha256d(first).reverse().toString('hex');
if (funding.txid) equal(fundingTxid, funding.txid, 'txid of the funding transaction');
equal(await rpc('submitblock', block(genesis.hash, Math.max(now, CHAIN.time + 1), first, sha256d(first))), null, 'block 1');
equal((await rpc('getblock', await rpc('getblockhash', 1))).tx, [fundingTxid], 'transactions of block 1');

// Block 2 pays the anchor output for the check of the relay policy below; the rest lets the coins mature.
await rpc('generatetoaddress', 1, PAY_TO_ANCHOR);
await rpc('generatetodescriptor', 149, 'raw(51)');
const start = await tipOf();
equal(start.height, 151, 'height');
const subsidy = await rpc('getblockstats', 150, ['subsidy']);
equal(subsidy.subsidy, CHAIN.halving === 150 ? 25e8 : 50e8, 'subsidy of block 150, which depends on the halving interval');

/** The node's verdict through generateblock without submitting: 'valid' or the text of the refusal. */
async function verdict(tx) {
  try {
    await rpc('generateblock', 'raw(51)', [tx], false);
    return 'valid';
  } catch (error) {
    return error.message;
  }
}

const refused = new Set();
const failures = [];

async function check(c) {
  const expected = enforced ? c.expect : 'valid';
  const what = `${c.id} (${c.rule})`;
  const { txid, vin } = await rpc('decoderawtransaction', c.tx);
  if (c.txid) equal(txid, c.txid, `${what}: txid`);
  c.txid = txid;
  c.spends = vin.map((input) => `${input.txid}:${input.vout}`);
  const answer = await verdict(c.tx);
  const entry = { id: c.id, expect: expected, node: answer };
  if (expected === 'valid') {
    equal(answer, 'valid', what);
  } else {
    must(refusedFor(c, answer), `${what}: expected ${reasons(c).join(' or ')}, the node says "${answer}"`);
    must(answer.includes(`input ${c.input} of ${c.txid}`), `${what}: another input fails: "${answer}"`);
    // The same transaction in a mined block of our own: refused for the same reason, and the chain stays where it is.
    must(!refused.has(c.tx), `${what}: the same transaction twice`);
    refused.add(c.tx);
    const reply = await rpc('submitblock', blockWith(start, c));
    must(refusedFor(c, reply), `${what}: submitblock says "${reply}"`);
    equal((await tipOf()).hash, start.hash, `${what}: tip after the refused block`);
    entry.block = reply;
  }
  evidence.cases.push(entry);
}

// Every case is checked before the scenario fails, so that one run shows every difference.
for (const c of cases) await check(c).catch((error) => failures.push(error.message));
must(failures.length === 0, `${failures.length} of ${cases.length} cases:\n${failures.join('\n')}`);

// Policy: Core's rules are unchanged. A payment to a P2MR output relays, a spend of one does not.
const anchor = (await rpc('getblock', await rpc('getblockhash', 2), 2)).tx[0];
const p2mr = cases[0].prevouts[0].scriptPubKey;
const payment = await rpc('createrawtransaction', [{ txid: anchor.txid, vout: 0 }], [
  { [(await rpc('decodescript', p2mr)).address]: 49.999 }, { data: '00'.repeat(20) }]);
equal((await rpc('testmempoolaccept', [payment]))[0].allowed, true, 'the mempool takes a payment to a P2MR output');
const [spend] = await rpc('testmempoolaccept', [cases[0].tx]);
equal([spend.allowed, spend['reject-reason']], [false, 'bad-txns-nonstandard-inputs'], 'the mempool refuses a spend of a P2MR output');

// The valid cases in one block, and once more when the chain is checked from the blocks on disk. The library's vectors
// share coins; there the first case that spends a coin is mined.
const spent = new Set();
const valid = cases.filter((c) => {
  if (enforced && c.expect !== 'valid') return false;
  const free = c.spends.every((coin) => !spent.has(coin));
  must(free || PHASE === 'library', `${c.id}: spends the coin of another case`);
  if (free) c.spends.forEach((coin) => spent.add(coin));
  return free;
});
const { hash } = await rpc('generateblock', 'raw(51)', valid.map((c) => c.tx));
const mined = await rpc('getblock', hash);
equal(mined.tx.slice(1), valid.map((c) => c.txid), 'transactions of the block with every valid case');
equal((await tipOf()).hash, hash, 'tip');
must(await rpc('verifychain', 4, 0), 'verifychain');
if (enforced) {
  equal((await rpc('getchaintips')).filter((t) => t.status === 'invalid').length, refused.size, 'invalid blocks the node remembers');
}

evidence.block = { hash, height: mined.height, weight: mined.weight, transactions: mined.tx.length };
evidence.finishedAt = new Date().toISOString();
if (EVIDENCE) writeFileSync(EVIDENCE, `${JSON.stringify(evidence, null, 1)}\n`);
const groups = Map.groupBy(cases, (c) => c.group);
for (const [group, list] of groups) {
  console.log(`   ${group}: ${list.length} cases, ${enforced ? list.filter((c) => c.expect !== 'valid').length : 0} refused`);
}
console.log(`== ${PHASE}: ${cases.length} cases as expected; ${valid.length} mined in block ${mined.height} (${mined.weight} weight units)`);
