import test from 'node:test';
import assert from 'node:assert/strict';
import { GRANT, ONE, TWO, ZERO, filler, keyInput, p2mrInput } from './spends.mjs';

const { flow, walletHistory, reveal, waystoneAddress, waystoneScript, resolveWaystone, firstValueFrom, of, throwError }
  = await import(process.env.WAYSTONE_EXPLORER_UTILS);
const fixture = (tx) => structuredClone(tx);
const transfer = fixture(ONE);
const address = transfer.vin[0].prevout.scriptpubkey_address;
const script = transfer.vin[0].prevout.scriptpubkey;

test('the address must encode this exact test-network program and checksum', () => {
  assert.equal(waystoneAddress(script), address);
  assert.equal(waystoneScript(address.toUpperCase()), script);
  assert.equal(waystoneScript(address), script);
  for (const invalid of ['B' + address.slice(1), address.slice(0, -1) + 'a', 'bc' + address.slice(4), 'bcrt1z', '']) {
    assert.equal(waystoneScript(invalid), null);
  }
  assert.equal(waystoneAddress('5120' + script.slice(4)), null);
});

test('one commitment per input, no inferred rule at receipt', () => {
  const f = flow(transfer);
  assert.equal(f.amount, 10000);
  assert.equal(f.total, 8330);
  assert.equal(f.fee, 1670);
  assert.equal(f.outputs.find(v => v.returning).value, 4330);
  assert.equal(f.inputs[0].proof.title, 'All 3 signatures are required');
  assert.equal(f.inputs[0].proof.leaf, f.inputs[0].proof.root);
  assert.equal(flow(fixture(TWO)).inputs.filter(i => i.proof).length, 2);
  const first = walletHistory(address, [fixture(GRANT)], [{value: 10000}]);
  assert.equal(first.moves[0].delta, 10000);
  assert.equal(first.unspent, 10000);
  assert.deepEqual(first.proofs, []);
  const history = walletHistory(address, [transfer, transfer, fixture(GRANT)], null);
  assert.equal(history.moves.length, 2);
  assert.equal(history.moves[0].delta, -5670);
  assert.equal(history.moves[0].fee, 1670);
  assert.equal(history.proofs.length, 1);
  const mixed = fixture(TWO);
  mixed.vin[1].prevout = transfer.vin[0].prevout;
  assert.equal(walletHistory(mixed.vin[0].prevout.scriptpubkey_address, [mixed], []).moves[0].fee, null);
});

test('flow totals conserve sats for a spend, a reward and an incomplete input', () => {
  const tx = fixture(ONE);
  const f = flow(tx);
  assert.equal(f.total - f.returned, 4000);
  assert.equal(f.returned, 4330);
  assert.equal(f.fee, 1670);
  assert.equal(f.total + f.fee, f.amount);
  assert.deepEqual(flow(fixture(TWO)).p2mrInputs.map(i => i.index), [0, 1]);
  tx.vin[0].prevout = null;
  for (const is_coinbase of [false, true]) {
    tx.vin[0].is_coinbase = is_coinbase;
    assert.equal(flow(tx).total, 8330);
    assert.equal(flow(tx).amount, null);
    assert.equal(flow(tx).fee, null);
  }
  tx.vout.forEach(v => { v.value = 0; });
  assert.equal(flow(tx).total, 0);
});

test('unavailable inputs, unconfirmed transactions and block rewards remain distinct', () => {
  const tx = fixture(ONE);
  tx.status = { confirmed: false };
  tx.vin[0].prevout = null;
  assert.equal(flow(tx).fee, null);
  const h = walletHistory(address, [tx], []);
  assert.equal(h.incomplete, true);
  assert.equal(h.moves[0].delta, null);
  assert.equal(h.moves[0].pending, true);
  tx.vin[0].is_coinbase = true;
  assert.equal(flow(tx).coinbase, true);
  assert.equal(flow(tx).fee, null);
});

test('a revealed leaf needs the committed path; a leaf without a readable signature is still shown', () => {
  const sibling = filler('sibling', 32);
  const v = keyInput(0x02, { path: [sibling] });
  const proof = reveal(v, transfer.txid, 0);
  assert.equal(proof.title, 'One signature is required');
  assert.deepEqual(proof.path, [sibling]);
  assert.equal(proof.root, v.prevout.scriptpubkey.slice(4));
  assert.notEqual(proof.leaf, proof.root);
  for (const index of [1, 2]) {
    const copy = structuredClone(v);
    copy.witness[index] = copy.witness[index].slice(2);
    assert.equal(reveal(copy, transfer.txid, 0), null);
  }
  const other = structuredClone(v);
  other.witness[2] = 'c2' + '00'.repeat(32);
  assert.equal(reveal(other, transfer.txid, 0), null);
  const short = structuredClone(v);
  short.witness[0] = short.witness[0].slice(2);
  assert.equal(reveal(short, transfer.txid, 0).title, 'Script revealed');
  assert.equal(reveal(keyInput(0x43, { version: 0xc0 }), transfer.txid, 0).title, 'Undefined leaf version 0xc0');
  assert.equal(reveal(p2mrInput('02' + '04aa' + 'ac', ['01']), transfer.txid, 0).title, 'Unknown key type 0x04');
});

test('hash resolution, ambiguity, not found, failures, heights, outpoints and addresses', async () => {
  const missing = (status = 404) => throwError(() => ({status}));
  const api = {
    getTransaction$: hash => of({txid:hash}),
    getBlock$: () => missing(),
    getAddressesByPrefix$: () => of([address]),
  };
  const search = q => firstValueFrom(resolveWaystone(api, q, 9000, /^never$/));
  assert.ok(ZERO.txid.startsWith('00'));
  for (const id of [ZERO.txid, TWO.txid, ONE.txid]) {
    assert.equal((await search(id.toUpperCase())).options[0].path, '/tx/');
    assert.equal((await search(id + ':0')).options[0].value, id + ':0');
  }
  assert.equal((await search('7127')).options[0].path, '/block/');
  assert.deepEqual((await search('9010')).options, []);
  assert.equal((await search(address.slice(0, 15))).options[0].value, address);
  assert.equal((await search(address.toUpperCase())).options[0].value, address);
  assert.deepEqual((await search('B' + address.slice(1))).options, []);
  api.getBlock$ = id => of({id});
  const hash = transfer.status.block_hash;
  assert.equal((await search(hash)).options.length, 2);
  api.getTransaction$ = () => missing();
  assert.equal((await search(hash)).options[0].path, '/block/');
  api.getBlock$ = () => missing();
  assert.deepEqual((await search(hash)).options, []);
  api.getBlock$ = () => missing(503);
  assert.equal((await search(hash)).retry, true);
});
