// Test fixtures of the snapshot: a minimal DOM (only what view.mjs uses) and a small chain in the explorer API's shape.

class FakeNode {
  constructor(tagName) {
    this.tagName = tagName;
    this.attributes = {};
    this.children = [];
    this.listeners = {};
    this.value = '';
    this.text = undefined;
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
  }
  append(child) {
    this.children.push(child);
  }
  replaceChildren(...children) {
    this.children = children;
  }
  addEventListener(type, listener) {
    (this.listeners[type] ??= []).push(listener);
  }
  get textContent() {
    return this.text ?? this.children.map((child) => child.textContent).join('');
  }
  set textContent(text) {
    this.text = text;
    this.children = [];
  }
}

export function fakeDocument(ids = {}) {
  const byId = Object.fromEntries(Object.entries(ids).map(([id, node]) => [id, node ?? new FakeNode('div')]));
  return {
    byId,
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => ({ textContent: text }),
    getElementById: (id) => byId[id],
  };
}

export function fakeNode(tag = 'div', text) {
  const node = new FakeNode(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Every node below `node` (itself included) for which `test` holds. */
export function findAll(node, test) {
  const found = test(node) ? [node] : [];
  for (const child of node.children ?? []) found.push(...findAll(child, test));
  return found;
}

export const links = (node) => findAll(node, (n) => n.tagName === 'a').map((a) => [a.attributes.href, a.textContent]);

const h = (byte) => byte.repeat(64);
export const P2MR_SPK = `5220${h('7')}`;
export const ids = {
  b0: h('0'),
  b1: h('1'),
  b2: h('2'),
  cb0: h('a'),
  cb1: h('b'),
  cb2: h('c'),
  spend: h('d'),
  live: h('e'),
  lone: h('f'),
};

const p2mrPrevout = {
  scriptpubkey: P2MR_SPK,
  scriptpubkey_type: 'unknown',
  scriptpubkey_address: 'bcrt1zfake',
  value: 5_000_000_000,
};
const coinbase = (txid, height, hash) => ({
  txid,
  version: 2,
  locktime: 0,
  size: 100,
  weight: 400,
  fee: 0,
  vin: [
    {
      txid: h('0'),
      vout: 4294967295,
      is_coinbase: true,
      sequence: 4294967295,
      scriptsig: '51',
      witness: [h('0')],
      prevout: null,
      extra: 'dropped',
    },
  ],
  vout: [
    { scriptpubkey: P2MR_SPK, scriptpubkey_type: 'unknown', scriptpubkey_address: 'bcrt1zfake', value: 5_000_000_000 },
  ],
  status: { confirmed: true, block_height: height, block_hash: hash, block_time: 1_700_000_000 + height },
});

// A spend with P2MR inputs: secp521r1 (push 0x43), the triple key (OP_PUSHDATA1), secp256k1 with an annex, one without a
// script path, one non-P2MR input, an undefined leaf version, an unknown key type and one without a witness.
const p2mrSpend = {
  txid: ids.spend,
  version: 2,
  locktime: 0,
  size: 900,
  weight: 1500,
  fee: 10_000,
  vin: [
    {
      txid: ids.cb0,
      vout: 0,
      is_coinbase: false,
      sequence: 4294967293,
      witness: ['aa'.repeat(132), `4302${'08'.repeat(66)}ac`, `c2${'11'.repeat(32)}`],
      prevout: p2mrPrevout,
    },
    {
      txid: ids.cb1,
      vout: 0,
      is_coinbase: false,
      sequence: 4294967293,
      witness: ['bb'.repeat(5973), `4c9343${'00'.repeat(146)}ac`, 'c2'],
      prevout: p2mrPrevout,
    },
    {
      txid: ids.cb1,
      vout: 1,
      is_coinbase: false,
      sequence: 4294967293,
      witness: ['cc'.repeat(65), `2101${'22'.repeat(32)}ac`, `c2${'11'.repeat(32)}`, '50d5f0'],
      prevout: p2mrPrevout,
    },
    { txid: ids.cb1, vout: 2, is_coinbase: false, sequence: 4294967293, witness: ['dd'], prevout: p2mrPrevout },
    {
      txid: ids.cb1,
      vout: 3,
      is_coinbase: false,
      sequence: 4294967293,
      prevout: { scriptpubkey: `0014${'33'.repeat(20)}`, scriptpubkey_type: 'v0_p2wpkh', value: 1 },
    },
    {
      txid: ids.cb1,
      vout: 4,
      is_coinbase: false,
      sequence: 4294967293,
      witness: [`c0${'11'.repeat(32)}`, `20${'22'.repeat(32)}ac`, `c0${'11'.repeat(32)}`],
      prevout: p2mrPrevout,
    },
    {
      txid: ids.cb1,
      vout: 5,
      is_coinbase: false,
      sequence: 4294967293,
      witness: [`4304${'00'.repeat(66)}ac`, `c2${'11'.repeat(32)}`],
      prevout: p2mrPrevout,
    },
    { txid: ids.cb1, vout: 6, is_coinbase: false, sequence: 4294967293, prevout: p2mrPrevout },
  ],
  vout: [
    { scriptpubkey: P2MR_SPK, scriptpubkey_type: 'unknown', scriptpubkey_address: 'bcrt1zfake', value: 99_000 },
    { scriptpubkey: '6a0568656c6c6f', scriptpubkey_type: 'op_return', value: 0 },
    { scriptpubkey: '51', value: 0 },
  ],
  status: { confirmed: true, block_height: 2, block_hash: ids.b2, block_time: 1_700_000_002 },
};

const block = (height, id, previous, txCount) => ({
  id,
  height,
  version: 536870912,
  timestamp: 1_700_000_000 + height,
  tx_count: txCount,
  size: 300,
  weight: 1200,
  merkle_root: h('9'),
  previousblockhash: previous,
  nonce: 1,
  bits: 545259519,
  difficulty: 4.6e-10,
  mediantime: 1,
  extras: { dropped: true },
});

/** The chain as the explorer API answers it. */
export const chain = {
  tip: 2,
  blocks: [block(2, ids.b2, ids.b1, 2), block(1, ids.b1, ids.b0, 1), block(0, ids.b0, undefined, 1)],
  blockTxs: {
    [ids.b2]: [coinbase(ids.cb2, 2, ids.b2), p2mrSpend],
    [ids.b1]: [coinbase(ids.cb1, 1, ids.b1)],
    [ids.b0]: [coinbase(ids.cb0, 0, ids.b0)],
  },
  // A transaction named by the evidence that is in no captured block (unconfirmed at capture).
  extra: {
    [ids.live]: {
      ...coinbase(ids.live, 0, ids.b0),
      fee: undefined,
      vin: [{ ...p2mrSpend.vin[4], txid: ids.lone }],
      status: { confirmed: false },
    },
  },
};
