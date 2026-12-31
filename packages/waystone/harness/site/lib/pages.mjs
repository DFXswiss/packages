// The static pages of waystone.info (everything but the explorer at /): rendered once by `run-site.sh up` into the
// web root of nginx. The values come from the run (site URL, app URL, patch hashes, block interval). The site has no
// faucet and no funding endpoint of any kind.
import { examples } from './examples.mjs';
import {
  BURN_ADDRESS,
  CHAIN,
  DRAFTS,
  GENESIS_HASH,
  HALVING_INTERVAL,
  HRP,
  MAGIC,
  NETWORK_NAME,
  PEER_FLAGS,
  PORTS,
  RULES_VERSION,
  SITE_NAME,
  SOURCES,
} from './network.mjs';
import { KEY_TYPES } from './wayscript.mjs';

export function esc(value) {
  return String(value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

/** Inverse of {@link esc}: the smoke test reads the examples back from the served page with it. */
export function unesc(value) {
  return value.replace(
    /&(amp|lt|gt|quot|#39);/g,
    (_, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[name],
  );
}

const NAV = [
  ['/', 'Explorer'],
  ['/docs/', 'API'],
  ['/network/', 'Network'],
  ['/node/', 'Run a node'],
  ['/status', 'Status'],
];

function layout(v, { path, title, body, page = '' }) {
  const nav = NAV.map(
    ([href, label]) => `<a href="${href}"${href === path ? ' aria-current="page"' : ''}>${esc(label)}</a>`,
  ).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · ${SITE_NAME}</title>
<link rel="icon" href="/resources/waystone-icon.svg">
<link rel="stylesheet" href="/site-assets/site.css">
<script src="/site-assets/site.js" defer></script>
</head>
<body data-page="${esc(page)}">
<header class="top">
<a class="brand" href="/">${SITE_NAME}</a><span class="badge">Public test network · Test coins have no value</span>
<nav>${nav}<a class="external" href="${esc(v.appUrl)}" rel="noopener">DFX wallet ↗<small>separate DFX service</small></a></nav>
</header>
<main>
<h1>${esc(title)}</h1>
${body}
</main>
<footer>
<p>The ${NETWORK_NAME} is an experimental ${CHAIN} chain whose patched nodes enforce the published BIP drafts for
Waystone (P2MR), Wayscript, secp521r1 Schnorr signatures and SHRINCS. The drafts are not active on Bitcoin and may still
change. The coins have no value. It is not Bitcoin mainnet, and its rules are not Bitcoin consensus.</p>
<p>Built from open source: <a href="/licenses/">source code and licenses</a> (explorer: The Mempool Open Source
Project, AGPL-3.0, modified; electrs, MIT; Bitcoin Core, MIT, patched). Not affiliated with or endorsed by those
projects.</p>
</footer>
</body>
</html>
`;
}

const table = (rows) =>
  `<table>${rows.map(([key, value]) => `<tr><th>${esc(key)}</th><td>${value}</td></tr>`).join('')}</table>`;
const code = (text) => `<code>${esc(text)}</code>`;
const pre = (text) => `<pre>${esc(text)}</pre>`;
const draftsTable = () =>
  table(
    Object.values(DRAFTS).map(({ title, commit, url }) => [title, `<a href="${esc(url)}">${esc(url)}</a> (${code(commit)})`]),
  );
const keyTypesTable = () =>
  `<table><tr><th>Key type</th><th>Signatures required</th><th>Public key</th><th>Signature</th></tr>${KEY_TYPES.map(
    (key) =>
      `<tr><td>${code(key.type)}</td><td>${esc(key.components)}</td><td>${key.publicKeyBytes} bytes</td><td>${
        key.signatureBytes
      } bytes</td></tr>`,
  ).join('')}</table>`;

function docs(v) {
  const routes = [
    ['GET /api/blocks/tip/height, /api/blocks/tip/hash', 'tip of the chain'],
    ['GET /api/blocks[/:start_height]', 'the newest blocks'],
    ['GET /api/block/:hash, …/txids, …/txs[/:start_index], …/status, …/raw', 'one block'],
    ['GET /api/block-height/:height', 'hash of the block at a height'],
    ['GET /api/tx/:txid, …/status, …/hex, …/raw, …/outspends', 'one transaction'],
    [
      'POST /api/tx',
      'relay a raw transaction you signed yourself (hex in the body) to the node’s mempool; answers the txid. It only relays: it spends nothing but the inputs the transaction itself names and signs, and funds nobody',
    ],
    ['GET /api/address/:address, …/txs, …/txs/chain[/:last_seen_txid], …/txs/mempool, …/utxo', 'one address'],
    ['GET /api/scripthash/:hash/…', 'the same by script hash'],
    ['GET /api/mempool, /api/mempool/txids, /api/mempool/recent', 'the mempool'],
    ['GET /api/v1/…', 'the explorer backend (fees, mempool blocks, difficulty, …)'],
    ['WebSocket /api/v1/ws', 'live data: send {"action":"want","data":["blocks"]}'],
    ['GET /status.json', 'health and tip of every service'],
  ];
  const list = examples(v.siteUrl)
    .map(
      (example) => `<section class="example"><h3>${esc(example.title)}</h3>
<pre class="example" data-example-id="${esc(example.id)}" data-lang="${esc(example.lang)}" data-expect="${esc(
        example.expect,
      )}">${esc(example.code)}</pre></section>`,
    )
    .join('\n');
  return layout(v, {
    path: '/docs/',
    title: 'API',
    body: `<p>The public API of ${SITE_NAME} is the Esplora REST API of electrs under ${code('/api/')} and the API and
WebSocket of the explorer backend under ${code('/api/v1/')}. Base URL: ${code(v.siteUrl)}. There is no node RPC, no
mining, wallet or administration endpoint, no faucet, and no DFX service is behind this site.</p>
<h2>Test coins</h2>
<p>${SITE_NAME} gives no coins to anyone: there is no public faucet and no endpoint that mines, generates or pays.
The DFX wallet can distribute test coins to signed-in accounts under its own limits.
This explorer cannot create coins or access your wallet.</p>
<h2>Routes</h2>
${table(routes.map(([route, what]) => [route, esc(what)]))}
<p>Limits: 20 requests per second per client (burst 40), address histories at most 999 transactions per request
(${code('max_txs')}), request bodies at most 256 KiB, at most 10 WebSocket connections per client.</p>
<h2>Examples</h2>
<p>Each example runs as shown (shell: curl; JavaScript: Node.js 22 or later, as an ES module). The smoke test of the
site runs exactly these.</p>
${list}`,
  });
}

function network(v) {
  return layout(v, {
    path: '/network/',
    page: 'network',
    title: `The ${NETWORK_NAME}`,
    body: `${table([
      ['Name', esc(NETWORK_NAME)],
      ['Chain', `${esc(CHAIN)} (Bitcoin Core 31.3 with the Waystone patch)`],
      ['Genesis block', code(GENESIS_HASH)],
      [
        'Rules',
        `EXPERIMENTAL, not Bitcoin consensus: ${code('-waystoneexperimental=1')} enforces the BIP drafts below (rules
version ${RULES_VERSION}). The network started again with its own genesis block; nothing of an earlier test network is
valid here`,
      ],
      [
        'Outputs',
        `P2MR, witness version 2: the 32-byte program is the root of a Merkle tree of scripts; there is no key path`,
      ],
      [
        'Leaf versions',
        `the whole first byte of the control block; ${code('0xc2')} is Wayscript. Every other one, also ${code('0xc0')},
is undefined: its script is not run and the spend succeeds after the Merkle proof, so nobody should send coins there`,
      ],
      [
        'DFX wallet',
        `one leaf ${code('4c 93 43 || secp256k1 (32) || secp521r1 (66) || SHRINCS (48) || ac')} with key type
${code('0x43')}, control block ${code('c2')}, witness ${code('[signature, script, c2]')}. The signature has 5973 bytes:
secp256k1 (64) || secp521r1 (131) || stateless SHRINCS (5777) || hash type ${code('01')} (SIGHASH_ALL)`,
      ],
      ['Message start (magic)', code(MAGIC)],
      ['P2P', `${code(`127.0.0.1:${PORTS.p2p}`)} (this machine only)`],
      ['Addresses', `${code(`${HRP}1…`)}; P2MR ${code(`${HRP}1z…`)}`],
      ['Block interval', `${esc(v.blockIntervalS)} s (a block producer mines to a burn address)`],
      ['Test coins', 'none from this site: no faucet, no mining or wallet endpoint (see the API page)'],
      ['Burn address', code(BURN_ADDRESS)],
      ['Coinbase maturity / halving', `100 blocks / every ${HALVING_INTERVAL} blocks`],
      [
        'Mempool policy',
        `Bitcoin Core 31.3 policy, unchanged by the patch: payments to P2MR addresses are standard and relayed
through ${code('POST /api/tx')}; spends of P2MR outputs are non-standard (Core treats witness version 2 inputs as
reserved for upgrades), so the mempool refuses them and only a block that includes them directly confirms them`,
      ],
      ['Tip', '<span data-live="tip">…</span>'],
      ['Status', '<span data-live="ok">…</span> (<a href="/status">details</a>)'],
    ])}
<h2>BIP drafts</h2>
<p>The node enforces exactly these versions of the drafts. None of them is active on any Bitcoin network.</p>
${draftsTable()}
<h2>Key types of Wayscript</h2>
<p>The first byte of a public key names the signature schemes; all of them have to sign. The sizes include the key type
byte and the hash type byte and count a stateless SHRINCS signature (a stateful one is shorter). Any other first byte is
an unknown key type: every non-empty signature succeeds.</p>
${keyTypesTable()}
<p>Key type ${code('0x01')} (secp256k1 alone) is valid, but the drafts recommend that every spending path requires at
least one secp521r1 or SHRINCS signature.</p>`,
  });
}

function node(v) {
  const s = SOURCES.core;
  const own = [`-datadir=$HOME/.waystone-v${RULES_VERSION}`, `-rpcport=${PORTS.peerRpc}`];
  const flags = [...PEER_FLAGS, ...own].join(' \\\n  ');
  const cli = `build/bin/bitcoin-cli -${CHAIN} ${own.join(' ')}`;
  return layout(v, {
    path: '/node/',
    title: 'Run a compatible node',
    body: `<p>A node of the ${NETWORK_NAME} is Bitcoin Core ${esc(s.version)} from the release tarball with the Waystone
patch. The network publishes no P2P address, so a node joins only on the machine of the main node; anywhere else the same
binary starts a chain of its own with the same genesis block and rules.</p>
${table([
  ['Tarball', `<a href="${esc(s.url)}">${esc(s.url)}</a>`],
  ['Tarball SHA-256', code(s.sha256)],
  [
    'Patch',
    `<a href="/node/waystone-experimental-v${esc(s.version)}.patch">waystone-experimental-v${esc(s.version)}.patch</a> (${code(s.patch)})`,
  ],
  ['Patch SHA-256', code(v.corePatchSha256)],
])}
<h2>Rules</h2>
<p>The patch enforces these drafts, each at the commit in its link (see <a href="/network/">Network</a>):</p>
${draftsTable()}
<h2>Build</h2>
${pre(`curl -fsSLO ${s.url}
echo "${s.sha256}  bitcoin-${s.version}.tar.gz" | sha256sum -c -
curl -fsSLO ${v.siteUrl}node/waystone-experimental-v${s.version}.patch
echo "${v.corePatchSha256}  waystone-experimental-v${s.version}.patch" | sha256sum -c -
tar xzf bitcoin-${s.version}.tar.gz && cd bitcoin-${s.version}
patch -p1 < ../waystone-experimental-v${s.version}.patch
cmake -B build -DBUILD_GUI=OFF -DENABLE_WALLET=OFF -DBUILD_TESTS=OFF -DBUILD_BENCH=OFF \\
  -DBUILD_FUZZ_BINARY=OFF -DENABLE_IPC=OFF -DWITH_ZMQ=OFF -DBUILD_UTIL=OFF -DBUILD_TX=OFF -DBUILD_WALLET_TOOL=OFF \\
  -DBUILD_KERNEL_LIB=OFF
cmake --build build -j"$(nproc)" --target bitcoind bitcoin-cli`)}
<p>Build packages (Ubuntu): ${code('build-essential cmake pkgconf python3 libevent-dev libboost-dev libssl-dev')}.
The same steps build on x86-64 and arm64 (aarch64) Linux. One file needs about 2.1 GB of memory: with less, add swap and
build with ${code('-j1')}. The patch carries SHRINCS (shrincs-c, MIT, C99) under
${code('src/waystone/shrincs/')} and compiles it with the C compiler of ${code('build-essential')}; nothing is
downloaded during the build.</p>
<h2>Run and connect</h2>
${pre(`mkdir -p $HOME/.waystone-v${RULES_VERSION}
build/bin/bitcoind ${flags}`)}
<p>${code('-waystoneexperimental=1')} is required: without it the binary is a standard ${CHAIN} node with another
genesis block. The node refuses a data directory of another chain, so start with a new one. Check
${code(`${cli} getblockchaininfo`)}: ${code(`"waystone_rules_version": ${RULES_VERSION}`)} and the commits above under
${code('"waystone_drafts"')}; and ${code(`${cli} getblockhash 0`)}: ${code(GENESIS_HASH)}.</p>`,
  });
}

function status(v) {
  return layout(v, {
    path: '/status',
    page: 'status',
    title: 'Status',
    body: `<p>Live health of every service of ${SITE_NAME}; JSON: <a href="/status.json">/status.json</a>.</p>
<table id="status-table"><tr><td>loading…</td></tr></table>`,
  });
}

function licenses(v) {
  const { core, mempool, electrs, repository } = SOURCES;
  const sourceUrl = /^[0-9a-f]{40}$/.test(v.sourceRef) ? `${repository.url}/tree/${v.sourceRef}` : repository.url;
  return layout(v, {
    path: '/licenses/',
    title: 'Source code and licenses',
    body: `<h2>Explorer (GNU AGPL-3.0, modified)</h2>
<p>The explorer at <a href="/">/</a> is a modified version of ${esc(mempool.name)}, licensed under the GNU Affero
General Public License v3.0. Corresponding source: upstream <a href="${esc(mempool.url)}">${esc(mempool.url)}</a> at
tag ${code(mempool.tag)}, commit ${code(mempool.commit)}, plus the modification
<a href="/licenses/waystone-branding-${esc(mempool.tag)}.patch">waystone-branding-${esc(mempool.tag)}.patch</a>
(${code(mempool.patch)} in <a href="${esc(sourceUrl)}">${esc(repository.name)}</a>, ${code(v.sourceRef)}, SHA-256
${code(v.brandingPatchSha256)}) and the build configuration in ${code(repository.path)}. No upstream logo or trademark is
used; ${SITE_NAME} is not affiliated with or endorsed by Mempool Space K.K.</p>
<h2>Esplora API (MIT)</h2>
<p>${esc(electrs.name)} at tag ${code(electrs.tag)}, commit ${code(electrs.commit)}, unmodified:
<a href="${esc(electrs.url)}">${esc(electrs.url)}</a>.</p>
<h2>Node (MIT, patched)</h2>
<p>Bitcoin Core ${esc(core.version)} from ${code(core.url)} (SHA-256 ${code(core.sha256)}) with
<a href="/node/waystone-experimental-v${esc(core.version)}.patch">waystone-experimental-v${esc(core.version)}.patch</a>
(${code(core.patch)}, SHA-256 ${code(v.corePatchSha256)}). The patch includes SHRINCS from
<a href="https://github.com/21Fruits/shrincs-c">21Fruits/shrincs-c</a> at commit
${code('34992dc17533c29c7f61d58eebd37ee740e4ab3a')}, unmodified, MIT License, Copyright (c) 2026 21 Fruits (its
${code('LICENSE')} is part of the patch, in ${code('src/waystone/shrincs/')}).</p>
<h2>Site, block producer, status (MIT)</h2>
<p>${code(repository.path)} in <a href="${esc(sourceUrl)}">${esc(repository.name)}</a> (${code(v.sourceRef)}),
MIT License, Copyright (c) DFX. They use @noble/curves and @noble/hashes (MIT). nginx (BSD-2-Clause) serves the
site.</p>`,
  });
}

const CSS = `:root{color-scheme:dark;--bg:#0f1420;--fg:#e6e9f0;--muted:#9aa3b5;--accent:#4fd1a5;--line:#263049}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
a{color:var(--accent)}.top{display:flex;flex-wrap:wrap;gap:12px;align-items:center;padding:12px 20px;border-bottom:1px solid var(--line)}
.brand{font-weight:700;font-size:20px;text-decoration:none;color:var(--fg)}.badge{font-size:12px;color:#111;background:#f5c542;border-radius:4px;padding:2px 6px}
nav{display:flex;flex-wrap:wrap;gap:14px;margin-left:auto}nav a{text-decoration:none}nav a[aria-current]{text-decoration:underline}
nav .external small{display:block;font-size:10px;color:var(--muted)}main{max-width:960px;margin:0 auto;padding:20px}
table{border-collapse:collapse;width:100%;margin:12px 0}th,td{border:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
th{width:30%;color:var(--muted);font-weight:500}pre{background:#151c2c;border:1px solid var(--line);padding:12px;overflow:auto}
code{overflow-wrap:anywhere}form{display:grid;gap:10px;max-width:640px}input{width:100%;padding:8px;background:#151c2c;color:var(--fg);border:1px solid var(--line)}
button{padding:8px 14px;background:var(--accent);border:0;color:#111;font-weight:600;cursor:pointer}
footer{max-width:960px;margin:24px auto;padding:0 20px;color:var(--muted);font-size:13px;border-top:1px solid var(--line)}
.ok{color:var(--accent)}.bad{color:#ff6b6b}`;

const JS = `(() => {
  const page = document.body.dataset.page;
  const el = (id) => document.getElementById(id);
  const text = (node, value) => { node.textContent = value; return node; };
  if (page === 'network' || page === 'status') {
    fetch('/status.json').then((r) => r.json()).then((status) => {
      if (page === 'network') {
        document.querySelectorAll('[data-live="tip"]').forEach((n) => text(n, status.tip ? status.tip.height + ' ' + status.tip.hash : 'unknown'));
        document.querySelectorAll('[data-live="ok"]').forEach((n) => { text(n, status.ok ? 'all services up' : 'degraded'); n.className = status.ok ? 'ok' : 'bad'; });
        return;
      }
      const table = el('status-table');
      table.replaceChildren();
      const row = (name, value, ok) => {
        const tr = table.insertRow();
        text(tr.insertCell(), name);
        const td = tr.insertCell();
        text(td, value);
        if (ok !== undefined) td.className = ok ? 'ok' : 'bad';
      };
      row('Overall', status.ok ? 'ok' : 'degraded', status.ok);
      row('Tip', status.tip ? status.tip.height + ' ' + status.tip.hash : 'unknown');
      for (const [name, service] of Object.entries(status.services)) {
        const details = Object.entries(service).filter(([key]) => key !== 'ok').map(([key, value]) => key + ': ' + (value instanceof Object ? JSON.stringify(value) : value)).join(', ');
        row(name, (service.ok ? 'ok' : 'down') + (details ? ' (' + details + ')' : ''), service.ok);
      }
      row('Checked', status.checkedAt);
    });
  }
})();`;

/**
 * Every file of the site's web root (path relative to the root, content), for `v`: `{ siteUrl, appUrl, blockIntervalS,
 * corePatchSha256, brandingPatchSha256, sourceRef }`.
 */
export function renderSite(v) {
  return {
    'docs/index.html': docs(v),
    'network/index.html': network(v),
    'node/index.html': node(v),
    'status/index.html': status(v),
    'licenses/index.html': licenses(v),
    'site-assets/site.css': CSS,
    'site-assets/site.js': JS,
  };
}

const EXPLORER_DESCRIPTION =
  'Waystone public test network explorer (unofficial fork of The Mempool Open Source Project, AGPL-3.0).';
export const BRANDED = '<!-- waystone.info -->';

/**
 * The built index.html of the explorer with the identity of waystone.info, as configuration of the build (no patch
 * hunk): title, descriptions, no meta tag or icon of the upstream site (og/twitter images, twitter accounts, domain,
 * favicons), the canonical link to `siteUrl`, the site's icon. Idempotent.
 */
export function brandExplorerIndex(html, siteUrl) {
  if (html.includes(BRANDED)) return html;
  const base = siteUrl.endsWith('/') ? siteUrl : `${siteUrl}/`;
  const description = (attr, name) => new RegExp(`(<meta ${attr}="${name}" content=")[^"]*(")`, 'g');
  // Both the customization script and its logo are cached independently by browsers and the CDN.
  return html
    .replace('src="/resources/customize.js"', 'src="/resources/customize.js?v=d53571e1bce5"')
    .replace(/<title>[^<]*<\/title>/, '<title>waystone.info - Public test network explorer</title>')
    .replace(description('name', 'description'), `$1${EXPLORER_DESCRIPTION}$2`)
    .replace(description('property', 'og:description'), `$1${EXPLORER_DESCRIPTION}$2`)
    .replace(description('name', 'twitter:description'), `$1${EXPLORER_DESCRIPTION}$2`)
    .replace(description('name', 'twitter:title'), '$1waystone.info$2')
    .replace(/[ \t]*<meta [^>]*(mempool\.space|"@mempool"|\/favicons\/|og:image)[^>]*>\n?/g, '')
    .replace(/[ \t]*<link [^>]*\/favicons\/[^>]*>\n?/g, '')
    .replace(
      /<link id="canonical" rel="canonical" href="[^"]*">/,
      // The explorer's OpenGraphService takes the template's og:image as its default image and falls back to an
      // upstream URL without one, so the template keeps an og:image: the site's own logo.
      `<link id="canonical" rel="canonical" href="${esc(base)}"><link rel="icon" type="image/svg+xml" href="/resources/waystone-icon.svg"><link rel="stylesheet" href="/resources/waystone-network.css"><meta property="og:image" content="${esc(base)}resources/waystone-logo.svg?v=70bb86459cb4">`,
    )
    .replace('</body>', `${BRANDED}</body>`);
}
