// node:test of view.mjs on a minimal DOM: formatting, P2MR spend details, routes, search and every page.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sanitizeBlock, sanitizeTx } from '../capture.mjs';
import {
  el,
  formatSats,
  formatTime,
  isP2mr,
  outputType,
  parseRoute,
  renderRoute,
  searchRoute,
  shortHash,
  spendInfo,
  start,
  templateKeyType,
} from '../view.mjs';
import { chain, fakeDocument, fakeNode, findAll, ids, links, P2MR_SPK } from './fixture.mjs';

const txs = {};
const blockTxids = {};
for (const [hash, list] of Object.entries(chain.blockTxs)) {
  blockTxids[hash] = list.map((tx) => tx.txid);
  for (const tx of list) txs[tx.txid] = sanitizeTx(tx);
}
txs[ids.live] = sanitizeTx(chain.extra[ids.live]);
const data = {
  label: 'L',
  source: 'test',
  capturedAt: '2026-12-18T00:00:00.000Z',
  tip: chain.tip,
  blocks: chain.blocks.map(sanitizeBlock),
  blockTxids,
  txs,
  highlights: { txids: [ids.spend, ids.live], blocks: [ids.b2] },
};
const spend = chain.blockTxs[ids.b2][1];

test('formatting', () => {
  assert.equal(shortHash(ids.b1), '1111111111…11111111');
  assert.equal(shortHash('abc'), 'abc');
  assert.equal(formatSats(5_000_000_000), '50.00000000 BTC');
  assert.equal(formatSats(99_000), '0.00099000 BTC');
  assert.equal(formatSats(-1), '-0.00000001 BTC');
  assert.equal(formatTime(1_700_000_000), '2023-11-14T22:13:20Z');
});

test('P2MR outputs and types', () => {
  assert.equal(isP2mr(P2MR_SPK), true);
  assert.equal(isP2mr(`5120${'7'.repeat(64)}`), false);
  assert.equal(isP2mr(undefined), false);
  assert.equal(outputType({ scriptpubkey: P2MR_SPK, scriptpubkey_type: 'unknown' }), 'P2MR (witness v2)');
  assert.equal(outputType({ scriptpubkey: '6a', scriptpubkey_type: 'op_return' }), 'op_return');
  assert.equal(outputType({ scriptpubkey: '51' }), 'unknown');
});

test('spendInfo reads leaf version, key type and signature size of P2MR inputs', () => {
  assert.deepEqual(spend.vin.map(spendInfo), [
    { leafVersion: 'Wayscript 0xc2', keyType: 'secp521r1 (key type 0x02)', signatureBytes: 132 },
    { leafVersion: 'Wayscript 0xc2', keyType: 'secp256k1 + secp521r1 + SHRINCS (key type 0x43)', signatureBytes: 5973 },
    { leafVersion: 'Wayscript 0xc2', keyType: 'secp256k1 (key type 0x01)', signatureBytes: 65 },
    undefined,
    undefined,
    { leafVersion: '0xc0 (undefined)' },
    { leafVersion: 'Wayscript 0xc2' },
    undefined,
  ]);
  assert.equal(spendInfo({ is_coinbase: true, prevout: null }), undefined);
});

const push = (key) => (key.length / 2 > 75 ? `4c${(key.length / 2).toString(16)}` : (key.length / 2).toString(16));
const publicKey = (type, bytes) => type + 'ab'.repeat(bytes);

test('templateKeyType names the seven defined key types by their exact script and no other', () => {
  const keys = [
    publicKey('01', 32),
    publicKey('02', 66),
    publicKey('03', 98),
    publicKey('40', 48),
    publicKey('41', 80),
    publicKey('42', 114),
    publicKey('43', 146),
  ];
  const names = keys.map((key) => templateKeyType(`${push(key)}${key}ac`));
  assert.deepEqual(names, [
    'secp256k1 (key type 0x01)',
    'secp521r1 (key type 0x02)',
    'secp256k1 + secp521r1 (key type 0x03)',
    'SHRINCS (key type 0x40)',
    'secp256k1 + SHRINCS (key type 0x41)',
    'secp521r1 + SHRINCS (key type 0x42)',
    'secp256k1 + secp521r1 + SHRINCS (key type 0x43)',
  ]);
});

test('a script that only looks like a template is not described', () => {
  const key = publicKey('01', 32);
  const triple = publicKey('43', 146);
  const scripts = {
    'another opcode after the key': `21${key}ad`,
    'more after OP_CHECKSIG': `21${key}ac51`,
    'something before the key': `5121${key}ac`,
    'a key of the size of another type': `21${publicKey('02', 32)}ac`,
    'an undefined key type': `21${publicKey('04', 32)}ac`,
    'a longer push than needed': `4c21${key}ac`,
    'a push with OP_PUSHDATA2': `4d9300${triple}ac`,
    'another length than the push names': `4c92${triple}ac`,
    'a key hash': `a820${'01'.repeat(32)}87`,
    'an empty script': '',
  };
  const spendOf = (...witness) => spendInfo({ prevout: { scriptpubkey: P2MR_SPK }, witness });
  for (const [name, script] of Object.entries(scripts)) {
    assert.equal(templateKeyType(script), undefined, name);
    assert.deepEqual(spendOf('aa'.repeat(65), script, 'c2'), { leafVersion: 'Wayscript 0xc2' }, name);
  }
  // The template with no element or more than one is not described either, and a malformed control block shows nothing.
  assert.deepEqual(spendOf(`21${key}ac`, 'c2'), { leafVersion: 'Wayscript 0xc2' });
  assert.deepEqual(spendOf('aa', 'bb', `21${key}ac`, 'c2'), { leafVersion: 'Wayscript 0xc2' });
  assert.equal(spendOf('aa', `21${key}ac`, 'c2ff'), undefined);
  assert.equal(spendOf('aa', `21${key}ac`, ''), undefined);
});

test('parseRoute', () => {
  assert.deepEqual(parseRoute(''), { view: 'blocks' });
  assert.deepEqual(parseRoute(undefined), { view: 'blocks' });
  assert.deepEqual(parseRoute('#'), { view: 'blocks' });
  assert.deepEqual(parseRoute('#/'), { view: 'blocks' });
  assert.deepEqual(parseRoute(`#/block/${ids.b1}`), { view: 'block', id: ids.b1 });
  assert.deepEqual(parseRoute(`#/tx/${ids.spend}`), { view: 'tx', id: ids.spend });
  assert.deepEqual(parseRoute('#/height/12'), { view: 'height', id: 12 });
  assert.deepEqual(parseRoute('#/height/x'), { view: 'notfound', id: 'x' });
  assert.deepEqual(parseRoute('#/tx/xyz'), { view: 'notfound', id: 'xyz' });
  assert.deepEqual(parseRoute('#/other'), { view: 'notfound', id: '#/other' });
});

test('searchRoute', () => {
  assert.equal(searchRoute(data, ' 7 '), '#/height/7');
  assert.equal(searchRoute(data, ids.spend.toUpperCase()), `#/tx/${ids.spend}`);
  assert.equal(searchRoute(data, ids.b1), `#/block/${ids.b1}`);
  assert.equal(searchRoute(data, '<b>'), '#/notfound/%3Cb%3E');
  // A hash of digits only is a hash, not a height: in the snapshot it leads to its block, else to not found.
  assert.equal(searchRoute(data, ids.b1), `#/block/${ids.b1}`);
  assert.equal(searchRoute(data, '9'.repeat(64)), `#/notfound/${'9'.repeat(64)}`);
});

test('el sets attributes and text without parsing HTML', () => {
  const doc = fakeDocument();
  const node = el(doc, 'p', { class: 'x', 'data-n': 1 }, ['<img src=x>', el(doc, 'b')]);
  assert.deepEqual(node.attributes, { class: 'x', 'data-n': '1' });
  assert.equal(node.children[0].textContent, '<img src=x>');
  assert.equal(el(doc, 'br').children.length, 0);
});

const render = (hash, input = data) => renderRoute(fakeDocument(), input, hash);
const textOf = (node) => node.textContent;

test('the block list links every block and marks the blocks of the live run', () => {
  const page = render('');
  assert.match(textOf(page), /Blocks \(3, tip 2\)/);
  assert.deepEqual(
    links(page).map(([href]) => href),
    ['#/height/2', `#/block/${ids.b2}`, '#/height/1', `#/block/${ids.b1}`, '#/height/0', `#/block/${ids.b0}`],
  );
  assert.equal(findAll(page, (n) => n.attributes?.class === 'tag').length, 1);
  const plain = render('', { ...data, highlights: undefined });
  assert.equal(findAll(plain, (n) => n.attributes?.class === 'tag').length, 0);
});

test('a block page shows its facts and transactions', () => {
  const page = render(`#/block/${ids.b2}`);
  const text = textOf(page);
  assert.match(text, /Block 2/);
  assert.match(text, /Transactions in the snapshot \(2 of 2\)/);
  assert.match(text, /coinbase/);
  assert.match(text, /8 in \/ 3 out/);
  assert.match(text, /P2MR/);
  assert.ok(links(page).some(([href]) => href === `#/block/${ids.b1}`));
  assert.match(textOf(render(`#/block/${ids.b0}`)), /Previous—/);
  const missing = render(`#/block/${ids.b1}`, { ...data, blockTxids: {} });
  assert.match(textOf(missing), /\(0 of 1\)/);
  // A block whose only transaction neither pays nor spends P2MR.
  const plainTxs = { ...txs, [ids.cb1]: { ...txs[ids.cb1], vout: [{ scriptpubkey: '51', value: 1 }] } };
  assert.doesNotMatch(
    textOf(render(`#/block/${ids.b1}`, { ...data, txs: plainTxs, highlights: undefined })),
    /P2MR|live run/,
  );
  // A block whose only transaction spends P2MR and pays none is marked.
  const [input] = txs[ids.spend].vin;
  const spendTxs = { ...txs, [ids.cb1]: { ...plainTxs[ids.cb1], vin: [input] } };
  const spending = textOf(render(`#/block/${ids.b1}`, { ...data, txs: spendTxs }));
  assert.match(spending, /1 in \/ 1 out/);
  assert.match(spending, /P2MR/);
});

test('a transaction page shows status, inputs with their spend details and outputs', () => {
  const page = render(`#/tx/${ids.spend}`);
  const text = textOf(page);
  assert.match(text, /Confirmed in block 2/);
  assert.match(text, /1 confirmations at capture/);
  assert.match(text, /0\.00010000 BTC/);
  assert.match(text, /Wayscript 0xc2, secp521r1 \(key type 0x02\), signature 132 B/);
  assert.match(text, /0 witness items/);
  assert.match(text, /0xc0 \(undefined\)(?!,)/);
  assert.equal(text.match(/, signature \d+ B/g).length, 3);
  assert.match(text, /P2MR \(witness v2\)/);
  assert.match(text, /op_return/);
  assert.match(text, /6a0568656c6c6f/);
  const coinbasePage = textOf(render(`#/tx/${ids.cb2}`));
  assert.match(coinbasePage, /coinbase/);
  assert.match(coinbasePage, /1 witness items/);
  const live = textOf(render(`#/tx/${ids.live}`));
  assert.match(live, /Unconfirmed at capture/);
  assert.match(live, /Fee—/);
  const noStatus = { ...data, txs: { ...txs, [ids.cb0]: { ...txs[ids.cb0], status: undefined } } };
  assert.match(textOf(render(`#/tx/${ids.cb0}`, noStatus)), /Unconfirmed at capture/);
});

test('heights and unknown ids', () => {
  assert.match(textOf(render('#/height/1')), /Block 1/);
  assert.match(textOf(render('#/height/9')), /9 is not part of the captured data/);
  assert.match(textOf(render(`#/tx/${'0'.repeat(64)}`)), /Not in this snapshot/);
  assert.match(textOf(render(`#/block/${'5'.repeat(64)}`)), /Not in this snapshot/);
  assert.match(textOf(render('#/nothing')), /#\/nothing is not part/);
});

test('start renders the location, follows hash changes and searches', () => {
  const doc = fakeDocument({
    'snapshot-data': fakeNode('script', JSON.stringify(data)),
    app: null,
    meta: null,
    search: null,
    query: fakeNode('input'),
  });
  const win = { location: { hash: `#/tx/${ids.spend}` }, listeners: {} };
  win.addEventListener = (type, listener) => (win.listeners[type] = listener);
  const started = start(doc, win);
  assert.equal(started.tip, 2);
  assert.match(doc.byId.meta.textContent, /Captured 2026-12-18T00:00:00\.000Z from test; 3 blocks, tip 2\./);
  assert.match(doc.byId.app.textContent, /Transaction/);
  win.location.hash = '#/height/0';
  win.listeners.hashchange();
  assert.match(doc.byId.app.textContent, /Block 0/);
  doc.byId.query.value = ids.b1;
  let prevented = false;
  doc.byId.search.listeners.submit[0]({ preventDefault: () => (prevented = true) });
  assert.equal(prevented, true);
  assert.equal(win.location.hash, `#/block/${ids.b1}`);
});
