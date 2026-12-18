import test from 'node:test';
import assert from 'node:assert/strict';
import { DOCS_ADDRESS, examples } from '../lib/examples.mjs';
import { EXPLORER_SNIPPET, esc, renderSite, unesc } from '../lib/pages.mjs';
import { decodeSegwitAddress } from '../lib/bech32.mjs';
import { BURN_ADDRESS, NODE_FLAGS, PEER_FLAGS, PORTS, SOURCES } from '../lib/network.mjs';

const values = {
  siteUrl: 'http://127.0.0.1:4080/',
  appUrl: 'http://localhost:3001/',
  blockIntervalS: 30,
  corePatchSha256: 'c'.repeat(64),
  brandingPatchSha256: 'b'.repeat(64),
  sourceRef: 'feat/x',
};

test('esc and unesc are inverse', () => {
  const text = `<a href="x">'&'</a>`;
  assert.equal(esc(text), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  assert.equal(unesc(esc(text)), text);
  assert.equal(esc(5), '5');
});

test('examples: the base URL with or without a slash, websocket URL, addresses of this network', () => {
  const a = examples('http://127.0.0.1:4080');
  const b = examples('http://127.0.0.1:4080/');
  assert.deepEqual(a, b);
  assert.ok(a.find((e) => e.id === 'websocket').code.includes("new WebSocket('ws://127.0.0.1:4080/api/v1/ws')"));
  assert.equal(decodeSegwitAddress(DOCS_ADDRESS, 'bcrt').version, 2);
  assert.equal(decodeSegwitAddress(BURN_ADDRESS, 'bcrt').version, 0);
  for (const example of a) {
    assert.ok(['sh', 'js'].includes(example.lang));
    assert.doesNotThrow(() => new RegExp(example.expect));
    assert.ok(!/18443|rpc/i.test(example.code), `${example.id} uses no node RPC`);
  }
});

test('renderSite: every page, footer, links, source offer, docs examples escaped verbatim', () => {
  const files = renderSite(values);
  assert.deepEqual(Object.keys(files).sort(), [
    'docs/index.html',
    'licenses/index.html',
    'network/index.html',
    'node/index.html',
    'site-assets/nav.js',
    'site-assets/site.css',
    'site-assets/site.js',
    'status/index.html',
  ]);
  for (const [path, html] of Object.entries(files).filter(([p]) => p.endsWith('.html'))) {
    assert.match(html, /<footer>[\s\S]*source code and licenses/, path);
    assert.match(html, /DFX wallet ↗<small>separate DFX service<\/small>/, path);
    assert.ok(html.includes('href="http://localhost:3001/"'), path);
    assert.ok(!/mempool\.space|mutinynet|fractal/i.test(html), `${path}: no third-party branding`);
    assert.ok(!/mainnet/i.test(html.replace(/not Bitcoin mainnet/g, '')), `${path}: no mainnet`);
  }
  const docs = files['docs/index.html'];
  for (const example of examples(values.siteUrl)) {
    assert.ok(
      docs.includes(
        `data-example-id="${example.id}" data-lang="${example.lang}" data-expect="${esc(example.expect)}">${esc(example.code)}</pre>`,
      ),
    );
  }
  const licenses = files['licenses/index.html'];
  for (const s of [
    SOURCES.mempool.commit,
    SOURCES.mempool.tag,
    SOURCES.electrs.commit,
    SOURCES.core.sha256,
    'b'.repeat(64),
    'c'.repeat(64),
    'feat/x',
    'AGPL',
  ]) {
    assert.ok(licenses.includes(s), s);
  }
  const node = files['node/index.html'];
  for (const flag of PEER_FLAGS) assert.ok(node.includes(esc(flag)), flag);
  assert.ok(node.includes(SOURCES.core.sha256) && node.includes('c'.repeat(64)));
  assert.ok(files['network/index.html'].includes(`127.0.0.1:${PORTS.p2p}`));
  assert.ok(files['site-assets/nav.js'].includes('"/docs/"'));
  assert.equal(EXPLORER_SNIPPET, '<script src="/site-assets/nav.js" defer></script>');
  assert.match(docs, /no public faucet and no endpoint that mines, generates or pays/);
});

test('no faucet anywhere on the site: no page, link, script, route or example', () => {
  const files = renderSite(values);
  for (const [path, content] of Object.entries(files)) {
    assert.ok(!/href="\/faucet|\/faucet\/api|faucet-form|claim/i.test(content), `${path}: a faucet`);
    assert.ok(!/generatetoaddress|sendtoaddress|\/mine\b|\/generate\b/.test(content), `${path}: a mining call`);
  }
  for (const example of examples(values.siteUrl)) assert.ok(!/faucet/i.test(example.code), example.id);
});

test('network facts: the main node listens on loopback only, the peer joins it', () => {
  assert.ok(NODE_FLAGS.includes(`-bind=127.0.0.1:${PORTS.p2p}`));
  assert.ok(NODE_FLAGS.includes('-rpcbind=127.0.0.1') && NODE_FLAGS.includes('-connect=0'));
  assert.ok(PEER_FLAGS.includes(`-addnode=127.0.0.1:${PORTS.p2p}`) && PEER_FLAGS.includes('-listen=0'));
  for (const flags of [NODE_FLAGS, PEER_FLAGS]) assert.ok(flags.includes('-waystoneexperimental=1'));
});
