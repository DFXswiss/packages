// waystone.info SNAPSHOT: captures blocks and transactions from the local explorer's API (harness/explorer of waystoneinfo/waystone.info, loopback only)
// into data.json and renders index.html, one self-contained page with the same data inlined (README.md).
//
//   node capture.mjs [--base http://127.0.0.1:4080] [--out <dir>] [--evidence <live.json>] [--max-blocks <n>]
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_BASE = 'http://127.0.0.1:4080';
export const LABEL = 'SNAPSHOT · EXPERIMENTAL · regtest';
export const NOTE =
  'A frozen copy of an isolated, ephemeral regtest chain whose patched node enforced the published Waystone BIP drafts ' +
  '(not active on Bitcoin). Synthetic keys, coins without value; nothing here is live.';
const PAGE = 25; // transactions per page of /api/block/:hash/txs/:start
const HEX64 = /^[0-9a-f]{64}$/;
const HERE = dirname(fileURLToPath(import.meta.url));

/** Only the local explorer: http on a loopback host. */
export function checkBase(base) {
  const url = new URL(base);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error(`capture only from the local explorer on loopback, not ${url.origin}`);
  }
  return url.origin;
}

const pick = (object, keys) =>
  Object.fromEntries(keys.filter((key) => object[key] !== undefined).map((key) => [key, object[key]]));

const BLOCK_KEYS = [
  'id',
  'height',
  'version',
  'timestamp',
  'tx_count',
  'size',
  'weight',
  'merkle_root',
  'previousblockhash',
  'nonce',
  'bits',
  'difficulty',
];
const OUT_KEYS = ['scriptpubkey', 'scriptpubkey_type', 'scriptpubkey_address', 'value'];

export const sanitizeBlock = (block) => pick(block, BLOCK_KEYS);

/** The fields the page shows; nothing else of the API's answer is kept. */
export function sanitizeTx(tx) {
  return {
    ...pick(tx, ['txid', 'version', 'locktime', 'size', 'weight', 'fee']),
    vin: tx.vin.map((vin) => ({
      ...pick(vin, ['txid', 'vout', 'is_coinbase', 'sequence', 'scriptsig', 'witness']),
      prevout: vin.prevout ? pick(vin.prevout, OUT_KEYS) : null,
    })),
    vout: tx.vout.map((vout) => pick(vout, OUT_KEYS)),
    status: pick(tx.status ?? {}, ['confirmed', 'block_height', 'block_hash', 'block_time']),
  };
}

/** The txids and block hashes a live run's evidence names (fields `txid` and `blockHash`, at any depth). */
export function highlightsFromEvidence(evidence) {
  const txids = new Set();
  const blocks = new Set();
  const visit = (node) => {
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'txid' && HEX64.test(value)) txids.add(value);
      else if (key === 'blockHash' && HEX64.test(value)) blocks.add(value);
      else visit(value);
    }
  };
  visit(evidence);
  return { txids: [...txids], blocks: [...blocks] };
}

/** Reads the chain through `getJson(path)` (an API path such as `/api/blocks`). */
export async function capture({ getJson, source, maxBlocks = 5000, highlights = { txids: [], blocks: [] }, now }) {
  const tip = Number(await getJson('/api/blocks/tip/height'));
  const byId = new Map();
  let page = await getJson('/api/blocks');
  while (page.length && byId.size < maxBlocks) {
    for (const block of page) byId.set(block.id, sanitizeBlock(block));
    const next = Math.min(...page.map((block) => block.height)) - 1;
    if (next < 0) break;
    page = await getJson(`/api/blocks/${next}`);
  }
  const blocks = [...byId.values()].sort((a, b) => b.height - a.height).slice(0, maxBlocks);
  const txs = {};
  const blockTxids = {};
  for (const block of blocks) {
    blockTxids[block.id] = [];
    for (let start = 0; start < block.tx_count; start += PAGE) {
      for (const tx of await getJson(`/api/block/${block.id}/txs${start ? `/${start}` : ''}`)) {
        txs[tx.txid] = sanitizeTx(tx);
        blockTxids[block.id].push(tx.txid);
      }
    }
  }
  for (const txid of highlights.txids) txs[txid] = sanitizeTx(await getJson(`/api/tx/${txid}`));
  return { label: LABEL, note: NOTE, source, capturedAt: now(), tip, blocks, blockTxids, txs, highlights };
}

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('base64');

/**
 * index.html from the template: the style, the data (as a JSON block, `<` escaped) and the view module with its start
 * call, under a Content-Security-Policy that allows exactly these inline parts and nothing else (no request at all).
 */
export function renderIndex(template, { data, view, style }) {
  if (/<\/script/i.test(view) || /<\/style/i.test(style)) throw new Error('the view or the style closes its element');
  const script = `${view}\nstart(document, window);\n`;
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  const parts = {
    __STYLE_HASH__: sha256(style),
    __SCRIPT_HASH__: sha256(script),
    __STYLE__: style,
    __DATA__: json,
    __SCRIPT__: script,
  };
  return template.replace(/__(STYLE_HASH|SCRIPT_HASH|STYLE|DATA|SCRIPT)__/g, (name) => parts[name]);
}

/** Attempts of one API path while the site answers 429. */
export const MAX_ATTEMPTS = 10;

/** The pause before attempt `attempt + 1`: the Retry-After seconds of the answer (at most 60), else attempt seconds. */
export function retryDelayMs(retryAfter, attempt) {
  const seconds = /^\d+$/.test(retryAfter ?? '') ? Math.min(Number(retryAfter), 60) : attempt;
  return seconds * 1000;
}

export function parseArgs(argv) {
  const options = { base: DEFAULT_BASE, out: HERE, evidence: undefined, maxBlocks: 5000 };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === '--base') options.base = value;
    else if (flag === '--out') options.out = value;
    else if (flag === '--evidence') options.evidence = value;
    else if (flag === '--max-blocks' && /^\d+$/.test(value)) options.maxBlocks = Number(value);
    else throw new Error(`unknown option ${flag} ${value}`);
  }
  return options;
}

export async function main(argv, deps = {}) {
  const {
    fetchImpl = fetch,
    now = () => new Date().toISOString(),
    log = console.log,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = deps;
  const options = parseArgs(argv);
  const origin = checkBase(options.base);
  // The site's API limits the request rate (429): wait as it says (Retry-After) or a growing pause, then ask again.
  const getJson = async (path, attempt = 1) => {
    const response = await fetchImpl(`${origin}${path}`, { redirect: 'error' });
    if (response.status === 429 && attempt < MAX_ATTEMPTS) {
      await sleep(retryDelayMs(response.headers?.get('retry-after'), attempt));
      return getJson(path, attempt + 1);
    }
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response.json();
  };
  const highlights = options.evidence
    ? highlightsFromEvidence(JSON.parse(readFileSync(options.evidence, 'utf8')))
    : { txids: [], blocks: [] };
  const data = await capture({
    getJson,
    source: `waystone.info local explorer API (${origin}/api, regtest)`,
    maxBlocks: options.maxBlocks,
    highlights,
    now,
  });
  writeFileSync(join(options.out, 'data.json'), `${JSON.stringify(data, null, 2)}\n`);
  const html = renderIndex(readFileSync(join(HERE, 'template.html'), 'utf8'), {
    data,
    view: readFileSync(join(HERE, 'view.mjs'), 'utf8'),
    style: readFileSync(join(HERE, 'style.css'), 'utf8'),
  });
  writeFileSync(join(options.out, 'index.html'), html);
  log(`captured ${data.blocks.length} blocks and ${Object.keys(data.txs).length} transactions (tip ${data.tip})`);
  return data;
}

// The entry point; the tests run it as a process against a stand-in explorer (test/capture.test.mjs), c8 measures it.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
