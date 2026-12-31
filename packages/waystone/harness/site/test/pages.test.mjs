import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { DOCS_ADDRESS, examples } from '../lib/examples.mjs';
import { BRANDED, brandExplorerIndex, esc, renderSite, unesc } from '../lib/pages.mjs';
import { decodeSegwitAddress } from '../lib/bech32.mjs';
import {
  BURN_ADDRESS,
  DRAFTS,
  GENESIS_HASH,
  NODE_FLAGS,
  PEER_FLAGS,
  PORTS,
  SOURCES,
} from '../lib/network.mjs';
import { KEY_TYPES } from '../lib/wayscript.mjs';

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
  assert.ok(licenses.includes(`href="${SOURCES.repository.url}"`));
  const sourceRef = 'a'.repeat(40);
  const release = renderSite({ ...values, sourceRef });
  assert.ok(release['licenses/index.html'].includes(`href="${SOURCES.repository.url}/tree/${sourceRef}"`));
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
  assert.ok(node.includes('&quot;waystone_rules_version&quot;: 3') && node.includes(GENESIS_HASH));
  const network = files['network/index.html'];
  assert.ok(network.includes(`127.0.0.1:${PORTS.p2p}`));
  for (const fact of ['The DFX test network v3', GENESIS_HASH, 'd7c1d9b3', 'every 210000 blocks']) {
    assert.ok(network.includes(fact), fact);
  }
  for (const key of KEY_TYPES) assert.ok(network.includes(`<td><code>${key.type}</code></td>`), key.type);
  for (const draft of Object.values(DRAFTS)) {
    for (const page of [network, node]) assert.ok(page.includes(`href="${draft.url}"`), draft.title);
  }
  // nothing of the earlier rules generations is left on a page
  for (const [path, content] of Object.entries(files)) {
    assert.ok(!/0xa[137]\b|Waystone v2|waystone_experimental|fabfb5da/.test(content), path);
  }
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

test('brandExplorerIndex: own title and descriptions, no upstream meta or icons, canonical, icon, links; idempotent', () => {
  // The head of mempool v3.3.2 frontend/src/index.mempool.html (lines 6-45), as the build emits it.
  const upstream = `<html><head>
  <title>mempool - Bitcoin Explorer</title>
  <meta name="description" content="Explore the full Bitcoin ecosystem with The Mempool Open Source Project®." />
  <meta property="og:image" content="https://mempool.space/resources/previews/mempool-space-preview.jpg" />
  <meta property="og:image:width" content="2000" />
  <meta property="og:description" content="Explore the full Bitcoin ecosystem." />
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:site" content="@mempool">
  <meta name="twitter:creator" content="@mempool">
  <meta name="twitter:title" content="The Mempool Open Source Project®">
  <meta name="twitter:description" content="Explore the full Bitcoin ecosystem." />
  <meta name="twitter:image" content="https://mempool.space/resources/previews/mempool-space-preview.jpg" />
  <meta name="twitter:domain" content="mempool.space">
  <link rel="apple-touch-icon" sizes="180x180" href="/resources/favicons/apple-touch-icon.png">
  <link rel="shortcut icon" href="/resources/favicons/favicon.ico">
  <link id="canonical" rel="canonical" href="https://mempool.space">
  <script src="/resources/customize.js"></script>
  <meta name="msapplication-config" content="/resources/favicons/browserconfig.xml">
</head><body><app-root></app-root></body></html>`;
  const branded = brandExplorerIndex(upstream, 'http://127.0.0.1:4080/');
  assert.equal(brandExplorerIndex(upstream, 'http://127.0.0.1:4080'), branded);
  assert.match(branded, /<title>waystone\.info - Public test network explorer<\/title>/);
  assert.ok(!/mempool\.space|@mempool|favicons|og:image:|Mempool Open Source Project®/.test(branded), branded);
  const config = readFileSync(new URL('../../explorer/waystone-customize.json', import.meta.url));
  const revision = createHash('sha256').update(config).digest('hex').slice(0, 12);
  assert.ok(branded.includes(`src="/resources/customize.js?v=${revision}"`));
  assert.deepEqual(
    [...branded.matchAll(/<meta property="og:image" content="([^"]*)">/g)].map((m) => m[1]),
    ['http://127.0.0.1:4080' + JSON.parse(config).branding.header_img],
  );
  assert.match(branded, /<meta name="description" content="Waystone public test network/);
  assert.match(branded, /<meta name="twitter:title" content="waystone\.info">/);
  assert.match(branded, /<link id="canonical" rel="canonical" href="http:\/\/127\.0\.0\.1:4080\/">/);
  assert.match(branded, /<link rel="icon" type="image\/svg\+xml" href="\/resources\/waystone-icon\.svg">/);
  assert.ok(branded.includes('<link rel="stylesheet" href="/resources/waystone-network.css">'));
  assert.ok(branded.includes(`${BRANDED}</body>`));
  assert.equal(brandExplorerIndex(branded, 'http://other/'), branded);
});

test('network facts: the main node listens on loopback only, the peer joins it', () => {
  assert.ok(NODE_FLAGS.includes(`-bind=127.0.0.1:${PORTS.p2p}`));
  assert.ok(NODE_FLAGS.includes('-rpcbind=127.0.0.1') && NODE_FLAGS.includes('-connect=0'));
  assert.ok(PEER_FLAGS.includes(`-addnode=127.0.0.1:${PORTS.p2p}`) && PEER_FLAGS.includes('-listen=0'));
  for (const flags of [NODE_FLAGS, PEER_FLAGS]) assert.ok(flags.includes('-waystoneexperimental=1'));
});
