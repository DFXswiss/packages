// waystone.info SNAPSHOT: the view of the static page. capture.mjs inlines this module into index.html (one inline
// module script under a hash-only Content-Security-Policy), so the page makes no request at all: the data is the JSON
// block in the page itself. Every text from the data is set with textContent, never parsed as HTML.

export const LABEL = 'SNAPSHOT · EXPERIMENTAL · regtest';

const HEX64 = /^[0-9a-f]{64}$/;

export const shortHash = (hash) => (hash.length > 20 ? `${hash.slice(0, 10)}…${hash.slice(-8)}` : hash);

/** Satoshis as BTC with eight decimals. */
export function formatSats(sats) {
  const value = BigInt(sats);
  const sign = value < 0n ? '-' : '';
  const abs = value < 0n ? -value : value;
  return `${sign}${abs / 100_000_000n}.${String(abs % 100_000_000n).padStart(8, '0')} BTC`;
}

export const formatTime = (seconds) => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');

/** A P2MR output: witness version 2 with a 32-byte program (`OP_2 <32 bytes>`). */
export const isP2mr = (scriptpubkey) => typeof scriptpubkey === 'string' && /^5220[0-9a-f]{64}$/.test(scriptpubkey);

export function outputType(vout) {
  return isP2mr(vout.scriptpubkey) ? 'P2MR (witness v2)' : vout.scriptpubkey_type || 'unknown';
}

// The components of a Wayscript key type, in their order; the seven combinations are the defined key types.
const COMPONENTS = [
  [0x01, 'secp256k1'],
  [0x02, 'secp521r1'],
  [0x40, 'SHRINCS'],
];

/** The key type of a public key by its first byte, which opens the key push of a `<public key> OP_CHECKSIG` leaf. */
export function keyTypeName(byte) {
  const names = COMPONENTS.filter(([bit]) => byte & bit).map(([, name]) => name);
  if (Number.isNaN(byte) || !names.length || byte & ~0x43) return 'no defined key type';
  return `${names.join(' + ')} (key type 0x${byte.toString(16).padStart(2, '0')})`;
}

/**
 * What the witness of a P2MR input shows: leaf version (the whole first byte of the control block), key type and
 * signature size, or undefined for another input. The control block is the last element, or the one before an annex: of
 * two or more elements the last one, when it begins with 0x50.
 */
export function spendInfo(vin) {
  if (!isP2mr(vin.prevout?.scriptpubkey)) return undefined;
  const witness = [...(vin.witness ?? [])];
  if (witness.length >= 2 && witness[witness.length - 1].startsWith('50')) witness.pop();
  if (witness.length < 2)
    return { leafVersion: 'no script path', keyType: '—', signatureBytes: 0, controlBlockBytes: 0 };
  const control = witness[witness.length - 1];
  const script = witness[witness.length - 2];
  const version = control.slice(0, 2);
  const wayscript = version === 'c2';
  // The key type is the first byte of the public key, right after the push opcode(s).
  const keyType = parseInt(script.startsWith('4c') ? script.slice(4, 6) : script.slice(2, 4), 16);
  const stack = witness.slice(0, -2);
  return {
    leafVersion: wayscript ? 'Wayscript 0xc2' : `0x${version} (undefined)`,
    keyType: wayscript ? keyTypeName(keyType) : '—',
    signatureBytes: stack.length ? stack[0].length / 2 : 0,
    controlBlockBytes: control.length / 2,
  };
}

/** The route of a location hash. */
export function parseRoute(hash) {
  const [, view, id] = /^#\/(block|tx|height)\/(.+)$/.exec(hash ?? '') ?? [];
  if (!view) return hash && hash !== '#' && hash !== '#/' ? { view: 'notfound', id: hash } : { view: 'blocks' };
  if (view === 'height') return /^\d+$/.test(id) ? { view, id: Number(id) } : { view: 'notfound', id };
  return HEX64.test(id) ? { view, id } : { view: 'notfound', id };
}

/** The hash a search leads to: a txid, a block hash or a height of the snapshot. */
export function searchRoute(data, query) {
  const q = query.trim().toLowerCase();
  // A txid or block hash first: a hash may consist of digits only.
  if (data.txs[q]) return `#/tx/${q}`;
  if (data.blocks.some((block) => block.id === q)) return `#/block/${q}`;
  if (/^\d{1,10}$/.test(q)) return `#/height/${q}`;
  return `#/notfound/${encodeURIComponent(q)}`;
}

// --- DOM -------------------------------------------------------------------------------------------------------------

/** An element with attributes and children; strings become text nodes. */
export function el(doc, tag, attributes = {}, children = []) {
  const node = doc.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  for (const child of children) node.append(typeof child === 'string' ? doc.createTextNode(child) : child);
  return node;
}

const link = (doc, href, text, className = 'mono') => el(doc, 'a', { href, class: className }, [text]);

function table(doc, head, rows) {
  return el(doc, 'table', {}, [
    el(doc, 'thead', {}, [
      el(
        doc,
        'tr',
        {},
        head.map((cell) => el(doc, 'th', {}, [cell])),
      ),
    ]),
    el(
      doc,
      'tbody',
      {},
      rows.map((row) =>
        el(
          doc,
          'tr',
          {},
          row.map((cell) => el(doc, 'td', {}, [cell])),
        ),
      ),
    ),
  ]);
}

function facts(doc, pairs) {
  return el(
    doc,
    'dl',
    {},
    pairs.flatMap(([name, value]) => [el(doc, 'dt', {}, [name]), el(doc, 'dd', {}, [value])]),
  );
}

export function renderBlocks(doc, data) {
  const highlighted = new Set(data.highlights?.blocks ?? []);
  return el(doc, 'section', { 'aria-labelledby': 'blocks-title' }, [
    el(doc, 'h2', { id: 'blocks-title' }, [`Blocks (${data.blocks.length}, tip ${data.tip})`]),
    table(
      doc,
      ['Height', 'Block hash', 'Time (UTC)', 'Transactions', 'Size'],
      data.blocks.map((block) => [
        link(doc, `#/height/${block.height}`, String(block.height), 'num'),
        el(doc, 'span', {}, [
          link(doc, `#/block/${block.id}`, shortHash(block.id)),
          ...(highlighted.has(block.id) ? [el(doc, 'span', { class: 'tag' }, ['live run'])] : []),
        ]),
        formatTime(block.timestamp),
        String(block.tx_count),
        `${block.size} B`,
      ]),
    ),
  ]);
}

function txRows(doc, data, txids) {
  const live = new Set(data.highlights?.txids ?? []);
  return txids.map((txid) => {
    const tx = data.txs[txid];
    const p2mr = tx.vout.some((vout) => isP2mr(vout.scriptpubkey)) || tx.vin.some((vin) => spendInfo(vin));
    return [
      el(doc, 'span', {}, [
        link(doc, `#/tx/${txid}`, shortHash(txid)),
        ...(live.has(txid) ? [el(doc, 'span', { class: 'tag' }, ['live run'])] : []),
      ]),
      tx.vin[0]?.is_coinbase ? 'coinbase' : `${tx.vin.length} in / ${tx.vout.length} out`,
      p2mr ? 'P2MR' : '',
      `${tx.weight} WU`,
    ];
  });
}

export function renderBlock(doc, data, hash) {
  const block = data.blocks.find((b) => b.id === hash);
  if (!block) return renderNotFound(doc, hash);
  const txids = data.blockTxids[hash] ?? [];
  return el(doc, 'section', { 'aria-labelledby': 'block-title' }, [
    el(doc, 'h2', { id: 'block-title' }, [`Block ${block.height}`]),
    facts(doc, [
      ['Hash', el(doc, 'span', { class: 'mono' }, [block.id])],
      [
        'Previous',
        block.previousblockhash ? link(doc, `#/block/${block.previousblockhash}`, block.previousblockhash) : '—',
      ],
      ['Time (UTC)', formatTime(block.timestamp)],
      ['Merkle root', el(doc, 'span', { class: 'mono' }, [block.merkle_root])],
      ['Transactions', String(block.tx_count)],
      ['Size / weight', `${block.size} B / ${block.weight} WU`],
      ['Bits / nonce', `${block.bits} / ${block.nonce}`],
    ]),
    el(doc, 'h3', {}, [`Transactions in the snapshot (${txids.length} of ${block.tx_count})`]),
    table(doc, ['Txid', 'Kind', 'Output', 'Weight'], txRows(doc, data, txids)),
  ]);
}

export function renderTx(doc, data, txid) {
  const tx = data.txs[txid];
  if (!tx) return renderNotFound(doc, txid);
  const status = tx.status ?? {};
  const inputs = tx.vin.map((vin, index) => {
    const info = spendInfo(vin);
    return [
      String(index),
      vin.is_coinbase ? 'coinbase' : link(doc, `#/tx/${vin.txid}`, `${shortHash(vin.txid)}:${vin.vout}`),
      vin.prevout ? formatSats(vin.prevout.value) : '—',
      info
        ? `${info.leafVersion}, ${info.keyType}, signature ${info.signatureBytes} B`
        : `${(vin.witness ?? []).length} witness items`,
    ];
  });
  const outputs = tx.vout.map((vout, index) => [
    String(index),
    el(doc, 'span', { class: 'mono' }, [vout.scriptpubkey_address ?? vout.scriptpubkey]),
    outputType(vout),
    formatSats(vout.value),
  ]);
  return el(doc, 'section', { 'aria-labelledby': 'tx-title' }, [
    el(doc, 'h2', { id: 'tx-title' }, ['Transaction']),
    facts(doc, [
      ['Txid', el(doc, 'span', { class: 'mono' }, [tx.txid])],
      [
        'Status',
        status.confirmed
          ? el(doc, 'span', {}, [
              `Confirmed in block ${status.block_height} `,
              link(doc, `#/block/${status.block_hash}`, shortHash(status.block_hash)),
              `, ${data.tip - status.block_height + 1} confirmations at capture`,
            ])
          : 'Unconfirmed at capture',
      ],
      ['Fee', tx.fee === undefined ? '—' : formatSats(tx.fee)],
      ['Size / weight', `${tx.size} B / ${tx.weight} WU`],
      ['Version / lock time', `${tx.version} / ${tx.locktime}`],
    ]),
    el(doc, 'h3', {}, ['Inputs']),
    table(doc, ['#', 'Spends', 'Amount', 'Witness'], inputs),
    el(doc, 'h3', {}, ['Outputs']),
    table(doc, ['#', 'Address or script', 'Type', 'Amount'], outputs),
  ]);
}

export function renderHeight(doc, data, height) {
  const block = data.blocks.find((b) => b.height === height);
  return block ? renderBlock(doc, data, block.id) : renderNotFound(doc, String(height));
}

export function renderNotFound(doc, id) {
  return el(doc, 'section', {}, [
    el(doc, 'h2', {}, ['Not in this snapshot']),
    el(doc, 'p', {}, [`${id} is not part of the captured data.`]),
  ]);
}

export function renderRoute(doc, data, hash) {
  const route = parseRoute(hash);
  if (route.view === 'block') return renderBlock(doc, data, route.id);
  if (route.view === 'tx') return renderTx(doc, data, route.id);
  if (route.view === 'height') return renderHeight(doc, data, route.id);
  if (route.view === 'notfound') return renderNotFound(doc, route.id);
  return renderBlocks(doc, data);
}

/** Reads the data block of the page, renders the location and follows its changes and the search form. */
export function start(doc, win) {
  const data = JSON.parse(doc.getElementById('snapshot-data').textContent);
  const app = doc.getElementById('app');
  const meta = doc.getElementById('meta');
  meta.replaceChildren(
    doc.createTextNode(
      `Captured ${data.capturedAt} from ${data.source}; ${data.blocks.length} blocks, tip ${data.tip}.`,
    ),
  );
  const show = () => app.replaceChildren(renderRoute(doc, data, win.location.hash));
  win.addEventListener('hashchange', show);
  doc.getElementById('search').addEventListener('submit', (event) => {
    event.preventDefault();
    win.location.hash = searchRoute(data, doc.getElementById('query').value);
  });
  show();
  return data;
}
