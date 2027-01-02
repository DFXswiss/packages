// node:test of capture.mjs against a stand-in of the explorer API: paging, sanitising, the evidence highlights, the
// rendered page (inline data equal to data.json, hash-only CSP, no external reference) and the committed snapshot.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  capture,
  checkBase,
  DEFAULT_BASE,
  highlightsFromEvidence,
  LABEL,
  main,
  MAX_ATTEMPTS,
  parseArgs,
  retryDelayMs,
  renderIndex,
  sanitizeBlock,
  sanitizeTx,
} from '../capture.mjs';
import { chain, ids } from './fixture.mjs';

const HERE = fileURLToPath(new URL('..', import.meta.url));

/** The explorer API of the fixture chain; `/api/blocks` answers two blocks per page to exercise the paging. */
function explorerApi(api = chain, perPage = 2) {
  const calls = [];
  const answer = (path) => {
    calls.push(path);
    if (path === '/api/blocks/tip/height') return api.tip;
    const blocks = /^\/api\/blocks(?:\/(\d+))?$/.exec(path);
    if (blocks) {
      const top = blocks[1] === undefined ? api.tip : Number(blocks[1]);
      return api.blocks.filter((b) => b.height <= top).slice(0, perPage);
    }
    const txs = /^\/api\/block\/([0-9a-f]{64})\/txs(?:\/(\d+))?$/.exec(path);
    if (txs) return api.blockTxs[txs[1]].slice(Number(txs[2] ?? 0), Number(txs[2] ?? 0) + 25);
    const tx = /^\/api\/tx\/([0-9a-f]{64})$/.exec(path);
    if (tx)
      return (
        api.extra[tx[1]] ??
        Object.values(api.blockTxs)
          .flat()
          .find((t) => t.txid === tx[1])
      );
    throw new Error(`unexpected ${path}`);
  };
  return { calls, getJson: async (path) => structuredClone(answer(path)) };
}

test('checkBase allows only the loopback explorer', () => {
  assert.equal(checkBase(DEFAULT_BASE), 'http://127.0.0.1:4080');
  assert.equal(checkBase('http://localhost:4080/'), 'http://localhost:4080');
  assert.equal(checkBase('http://[::1]:4080'), 'http://[::1]:4080');
  for (const base of ['https://127.0.0.1:4080', 'http://mempool.space', 'http://10.0.0.1:4080']) {
    assert.throws(() => checkBase(base), /only from the local explorer/, base);
  }
});

test('sanitize keeps only the fields of the page', () => {
  const block = sanitizeBlock(chain.blocks[0]);
  assert.equal(block.extras, undefined);
  assert.equal(block.mediantime, undefined);
  assert.equal(block.id, ids.b2);
  const tx = sanitizeTx(chain.blockTxs[ids.b2][0]);
  assert.equal(tx.vin[0].extra, undefined);
  assert.equal(tx.vin[0].prevout, null);
  assert.deepEqual(sanitizeTx({ txid: 'a', vin: [], vout: [] }), { txid: 'a', vin: [], vout: [], status: {} });
});

test('highlightsFromEvidence finds txids and block hashes at any depth', () => {
  const evidence = {
    cases: {
      a: { txid: ids.spend, blockHash: ids.b2, payment: { txid: ids.live }, note: null, list: [1, 'x'] },
      b: { txid: 'not a txid', blockHash: 7 },
      c: { txid: ids.spend },
    },
  };
  assert.deepEqual(highlightsFromEvidence(evidence), { txids: [ids.spend, ids.live], blocks: [ids.b2] });
  assert.deepEqual(highlightsFromEvidence(null), { txids: [], blocks: [] });
});

test('capture pages through the blocks and their transactions and fetches the named transactions', async () => {
  const api = explorerApi();
  const data = await capture({
    getJson: api.getJson,
    source: 'stand-in',
    highlights: { txids: [ids.live], blocks: [] },
    now: () => 'NOW',
  });
  assert.equal(data.label, LABEL);
  assert.equal(data.capturedAt, 'NOW');
  assert.equal(data.tip, 2);
  assert.deepEqual(
    data.blocks.map((b) => b.height),
    [2, 1, 0],
  );
  assert.deepEqual(data.blockTxids[ids.b2], [ids.cb2, ids.spend]);
  assert.equal(data.txs[ids.live].status.confirmed, false);
  assert.ok(api.calls.includes('/api/blocks/0'));
  assert.ok(api.calls.includes(`/api/tx/${ids.live}`));
});

test('capture stops at maxBlocks and at an empty page', async () => {
  const limited = await capture({ getJson: explorerApi().getJson, source: 's', maxBlocks: 1, now: () => 'NOW' });
  assert.deepEqual(
    limited.blocks.map((b) => b.height),
    [2],
  );
  const empty = { ...chain, blocks: [] };
  const none = await capture({ getJson: explorerApi(empty).getJson, source: 's', now: () => 'NOW' });
  assert.deepEqual(none.blocks, []);
  // A chain whose pages end before height 0 (the explorer answered nothing below height 1).
  const api = explorerApi({ ...chain, blocks: chain.blocks.slice(0, 2) });
  assert.equal((await capture({ getJson: api.getJson, source: 's', now: () => 'NOW' })).blocks.length, 2);
});

test('capture reads the transactions of a large block page by page', async () => {
  const many = Array.from({ length: 30 }, (_, i) => ({
    ...chain.blockTxs[ids.b0][0],
    txid: i.toString(16).padStart(64, '0'),
  }));
  const api = explorerApi({
    ...chain,
    tip: 0,
    blocks: [{ ...chain.blocks[2], tx_count: 30 }],
    blockTxs: { [ids.b0]: many },
  });
  const data = await capture({ getJson: api.getJson, source: 's', now: () => 'NOW' });
  assert.equal(data.blockTxids[ids.b0].length, 30);
  assert.ok(api.calls.includes(`/api/block/${ids.b0}/txs`));
  assert.ok(api.calls.includes(`/api/block/${ids.b0}/txs/25`));
});

const sha = (text) => createHash('sha256').update(text, 'utf8').digest('base64');

/** The inline data, style and script of a rendered page. */
function partsOf(html) {
  return {
    data: /<script id="snapshot-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html)[1],
    style: /<style>([\s\S]*?)<\/style>/.exec(html)[1],
    script: /<script type="module">([\s\S]*?)<\/script>/.exec(html)[1],
    csp: /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)[1],
  };
}

test('renderIndex inlines data, style and view under a CSP that allows exactly them', () => {
  const template = readFileSync(join(HERE, 'template.html'), 'utf8');
  const data = { text: '</script><script>alert(1)</script>', price: '$&' };
  const html = renderIndex(template, { data, view: 'export const x = "$1";', style: 'body{color:red}' });
  const parts = partsOf(html);
  assert.deepEqual(JSON.parse(parts.data), data);
  assert.doesNotMatch(parts.data, /<\/script/);
  assert.equal(parts.style, 'body{color:red}');
  assert.equal(parts.script, 'export const x = "$1";\nstart(document, window);\n');
  assert.match(parts.csp, new RegExp(`script-src 'sha256-${sha(parts.script).replace(/[+/]/g, '\\$&')}'`));
  assert.match(parts.csp, new RegExp(`style-src 'sha256-${sha(parts.style).replace(/[+/]/g, '\\$&')}'`));
  assert.match(parts.csp, /default-src 'none'/);
  assert.throws(() => renderIndex(template, { data, view: '</script>', style: '' }), /closes its element/);
  assert.throws(() => renderIndex(template, { data, view: '', style: '</style>' }), /closes its element/);
});

test('parseArgs', () => {
  assert.deepEqual(parseArgs([]), {
    base: DEFAULT_BASE,
    out: HERE.replace(/\/$/, ''),
    evidence: undefined,
    maxBlocks: 5000,
  });
  assert.deepEqual(
    parseArgs(['--base', 'http://localhost:1', '--out', '/o', '--evidence', 'e.json', '--max-blocks', '9']),
    {
      base: 'http://localhost:1',
      out: '/o',
      evidence: 'e.json',
      maxBlocks: 9,
    },
  );
  assert.throws(() => parseArgs(['--base']), /needs a value/);
  assert.throws(() => parseArgs(['--max-blocks', 'many']), /unknown option/);
  assert.throws(() => parseArgs(['--port', '1']), /unknown option/);
});

test('main captures through fetch, writes data.json and index.html and refuses a remote base', async () => {
  const out = mkdtempSync(join(tmpdir(), 'waystone-snapshot-'));
  const evidence = join(out, 'live.json');
  writeFileSync(evidence, JSON.stringify({ cases: { p: { txid: ids.spend, blockHash: ids.b2 } } }));
  const api = explorerApi();
  const requested = [];
  const fetchImpl = async (url, init) => {
    requested.push([url, init.redirect]);
    return { ok: true, json: () => api.getJson(new URL(url).pathname) };
  };
  const lines = [];
  const data = await main(['--out', out, '--evidence', evidence], {
    fetchImpl,
    now: () => 'NOW',
    log: (l) => lines.push(l),
  });
  assert.deepEqual(data.highlights, { txids: [ids.spend], blocks: [ids.b2] });
  assert.ok(requested.every(([url, redirect]) => url.startsWith('http://127.0.0.1:4080/api/') && redirect === 'error'));
  assert.deepEqual(lines, ['captured 3 blocks and 4 transactions (tip 2)']);
  const html = readFileSync(join(out, 'index.html'), 'utf8');
  assert.deepEqual(JSON.parse(partsOf(html).data), JSON.parse(readFileSync(join(out, 'data.json'), 'utf8')));

  const failing = async () => ({ ok: false, status: 502 });
  await assert.rejects(main(['--out', out], { fetchImpl: failing, log: () => undefined }), /HTTP 502/);
  await assert.rejects(main(['--base', 'http://example.com']), /only from the local explorer/);
  const plain = await main(['--out', out], { fetchImpl, log: () => undefined });
  assert.deepEqual(plain.highlights, { txids: [], blocks: [] });
  assert.match(plain.capturedAt, /^\d{4}-/);
});

test('retryDelayMs follows Retry-After (at most 60 s), else grows with the attempt', () => {
  assert.equal(retryDelayMs('3', 1), 3000);
  assert.equal(retryDelayMs('120', 1), 60_000);
  assert.equal(retryDelayMs(undefined, 2), 2000);
  assert.equal(retryDelayMs('soon', 3), 3000);
  assert.equal(MAX_ATTEMPTS, 10);
});

test('main waits on 429 and asks again, and gives up after the last attempt', async () => {
  const out = mkdtempSync(join(tmpdir(), 'waystone-snapshot-429-'));
  const api = explorerApi();
  let refusals = 2;
  const slept = [];
  const fetchImpl = async (url) => {
    if (refusals > 0) {
      refusals -= 1;
      return { ok: false, status: 429, headers: { get: () => (refusals === 1 ? '2' : null) } };
    }
    return { ok: true, json: () => api.getJson(new URL(url).pathname) };
  };
  const data = await main(['--out', out], { fetchImpl, sleep: async (ms) => slept.push(ms), log: () => undefined });
  assert.equal(data.blocks.length, 3);
  assert.deepEqual(slept, [2000, 2000]);
  const always = async () => ({ ok: false, status: 429 });
  const pauses = [];
  await assert.rejects(
    main(['--out', out], { fetchImpl: always, sleep: async (ms) => pauses.push(ms), log: () => undefined }),
    /HTTP 429/,
  );
  assert.equal(pauses.length, MAX_ATTEMPTS - 1);
});

/** Runs capture.mjs as a process; resolves its exit code, stdout and stderr. */
function runScript(args) {
  const child = spawn(process.execPath, [join(HERE, 'capture.mjs'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => (stdout += data));
  child.stderr.on('data', (data) => (stderr += data));
  return new Promise((resolve) => child.once('exit', (code) => resolve({ code, stdout, stderr })));
}

test('the script captures from a stand-in explorer on 127.0.0.1 and writes both files', async () => {
  const api = explorerApi();
  let limited = true; // the first request is answered 429 with Retry-After 0, as a rate-limited site does
  const server = createServer(async (req, res) => {
    if (limited) {
      limited = false;
      res.writeHead(429, { 'retry-after': '0' }).end();
      return;
    }
    try {
      const body = JSON.stringify(await api.getJson(req.url));
      res.writeHead(200, { 'content-type': 'application/json' }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const out = mkdtempSync(join(tmpdir(), 'waystone-snapshot-cli-'));
  try {
    const result = await runScript(['--base', `http://127.0.0.1:${server.address().port}`, '--out', out]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'captured 3 blocks and 4 transactions (tip 2)');
    const data = JSON.parse(readFileSync(join(out, 'data.json'), 'utf8'));
    assert.match(data.source, /127\.0\.0\.1/);
    assert.match(readFileSync(join(out, 'index.html'), 'utf8'), /SNAPSHOT/);
  } finally {
    server.close();
  }
});

test('the script exits 1 with the reason for a remote base', async () => {
  const result = await runScript(['--base', 'http://example.com']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /only from the local explorer/);
});

// The committed snapshot of a real run (README.md): present, labelled, self-contained and consistent.
const committed = join(HERE, 'data.json');
test(
  'the committed snapshot is self-contained and consistent',
  { skip: !existsSync(committed) && 'no capture committed yet' },
  () => {
    const data = JSON.parse(readFileSync(committed, 'utf8'));
    const html = readFileSync(join(HERE, 'index.html'), 'utf8');
    const parts = partsOf(html);
    assert.deepEqual(JSON.parse(parts.data), data);
    assert.equal(data.label, LABEL);
    assert.match(html, /SNAPSHOT/);
    assert.match(html, /EXPERIMENTAL/);
    assert.equal(parts.script, `${readFileSync(join(HERE, 'view.mjs'), 'utf8')}\nstart(document, window);\n`);
    assert.equal(parts.style, readFileSync(join(HERE, 'style.css'), 'utf8'));
    // No reference to anything outside the page: no src or href with a scheme, no fetch, no import of a URL.
    assert.doesNotMatch(html.replace(parts.data, ''), /(src|href)="(https?:)?\/\//);
    assert.doesNotMatch(parts.script, /fetch\(|XMLHttpRequest|import\(|WebSocket/);
    assert.match(data.source, /127\.0\.0\.1/);
    for (const block of data.blocks) for (const txid of data.blockTxids[block.id]) assert.ok(data.txs[txid], txid);
    for (const txid of data.highlights.txids) assert.ok(data.txs[txid], txid);
  },
);
