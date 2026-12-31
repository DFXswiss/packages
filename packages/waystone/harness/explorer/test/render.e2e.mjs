// Rendering test of the patched transaction list (run through test/render.sh): the built explorer of
// WAYSTONE_EXPLORER_DIST in Chromium (Playwright from WAYSTONE_PLAYWRIGHT), every API request answered from
// the transactions of spends.mjs, some of them changed for one case (another key type or leaf version, a malformed
// witness, an input without witness, the grant signed SIGHASH_SINGLE | ANYONECANPAY, a coinbase input). It checks the
// signature column, the signature icons inline in the witness rows of the details view and the panel of the revealed
// leaves. Nothing leaves this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join, normalize } from 'node:path';
import * as spends from './spends.mjs';

const DIST = process.env.WAYSTONE_EXPLORER_DIST;
const PLAYWRIGHT = process.env.WAYSTONE_PLAYWRIGHT;
if (!DIST || !PLAYWRIGHT) throw new Error('run through test/render.sh (WAYSTONE_EXPLORER_DIST, WAYSTONE_PLAYWRIGHT)');
const { chromium } = createRequire(join(PLAYWRIGHT, 'package.json'))('playwright');

const { keyInput, p2mrInput, push, checksig, wayscriptKey, wayscriptSignature, filler, transaction } = spends;
const ONE = spends.ONE.txid;
const TWO = spends.TWO.txid;
const GRANT = spends.GRANT.txid;
const TRANSACTIONS = Object.fromEntries([spends.ONE, spends.TWO, spends.ZERO, spends.GRANT].map((tx) => [tx.txid, tx]));
const fixture = (txid) => structuredClone(TRANSACTIONS[txid]);
const LABEL =
  'SIGHASH_ALL (Wayscript 0x43: secp256k1 + secp521r1 + SHRINCS stateless; not verified by the explorer)';

const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};
const server = http.createServer((req, res) => {
  const path = normalize(decodeURIComponent(req.url.split('?')[0])).replace(/^(\.\.[/\\])+/, '');
  let file = join(DIST, path);
  if (path.startsWith('/api/') || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
test.after(async () => {
  await browser.close();
  server.close();
});

/** Answers the explorer's API for `tx` from spends.mjs (a case may have changed `tx` beforehand). */
async function routeApi(page, tx) {
  await page.routeWebSocket(/\/api\/v1\/ws/, () => {});
  await page.route(/\/api\//, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === `/api/tx/${tx.txid}`) return route.fulfill({ json: tx });
    if (path === `/api/tx/${tx.txid}/outspends`) return route.fulfill({ json: tx.vout.map(() => ({ spent: false })) });
    if (path === '/api/blocks/tip/height') return route.fulfill({ body: String(tx.status.block_height + 1) });
    return route.fulfill({ status: 404, body: 'not in spends.mjs' });
  });
}

const VIEWPORTS = {
  mobile: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1280, height: 800 } },
};

/** The tooltip `icon` shows when the pointer is on it, or null. */
async function tooltipOf(page, icon, hoverFirst) {
  await icon.scrollIntoViewIfNeeded();
  if (hoverFirst) await hoverFirst.hover();
  const target = (await icon.locator('svg').count()) ? icon.locator('svg') : icon;
  const box = await target.boundingBox();
  let tooltip = null;
  // The icons take the pointer only on their paths; the question mark is a hole in the middle of its circle.
  for (const [dx, dy] of [
    [0.5, 0.5],
    [0.12, 0.5],
    [0.5, 0.15],
  ]) {
    await page.mouse.move(box.x + box.width * dx, box.y + box.height * dy);
    const tip = page.locator('ngb-tooltip-window').first();
    if (
      await tip.waitFor({ timeout: 1500 }).then(
        () => true,
        () => false,
      )
    ) {
      tooltip = (await tip.innerText()).replace(/\s+/g, ' ').trim();
      break;
    }
  }
  await page.mouse.move(0, 0);
  await page
    .locator('ngb-tooltip-window')
    .waitFor({ state: 'detached', timeout: 3000 })
    .catch(() => {});
  return tooltip;
}

/**
 * The transaction list of `tx` in `mode`: its input rows, the icons of the signature column with their tooltips, and,
 * after the page's Details button, the signature icons inline in the witness rows of the inputs with their tooltips.
 */
async function render(size, tx, mode) {
  const context = await browser.newContext(VIEWPORTS[size]);
  const page = await context.newPage();
  try {
    await routeApi(page, tx);
    // Below 768 px upstream opens the simplified tracker on the first load; mode=details is its details view.
    const query = [size === 'mobile' ? 'mode=details' : null, mode === 'all' ? 'sigs=all' : null].filter(Boolean);
    await page.goto(`${BASE}/tx/${tx.txid}${query.length ? `?${query.join('&')}` : ''}`);
    const list = page.locator('app-transactions-list').first();
    const inputs = list.locator('table.table-tx-vin').first();
    await inputs.locator('tr').first().waitFor({ state: 'attached', timeout: 60000 });
    await page.waitForTimeout(1000);
    const rows = await inputs.locator(':scope > tbody > tr:has(td.arrow-td)').count();
    const icons = [];
    for (const icon of await list.locator('td.sig-td .sig-stack > .sig').all()) {
      const kind = await icon.evaluate((el) =>
        el.classList.contains('sig-unrecognized')
          ? 'unrecognized'
          : el.classList.contains('sig-no-lock')
            ? 'unsigned'
            : [...el.classList].find((c) => c.startsWith('sighash-')),
      );
      icons.push({ kind, tooltip: await tooltipOf(page, icon, icon.locator('xpath=ancestor::td[1]')) });
    }
    await page.locator('button:has-text("Details")').first().click();
    await inputs.locator('.details-table').first().waitFor({ state: 'attached', timeout: 10000 });
    const inline = [];
    // The key before a signature item, and the sighash byte at the end of an item of up to 1000 hex characters.
    for (const icon of await inputs.locator('.details-table p.witness-item .sig').all()) {
      const kind = await icon.evaluate((el) => (el.classList.contains('sig-inline') ? 'inline key' : 'sighash byte'));
      inline.push({ kind, tooltip: await tooltipOf(page, icon) });
    }
    return { rows, icons, inline };
  } finally {
    await context.close();
  }
}

const withWitness = (txid, change) => {
  const tx = fixture(txid);
  change(tx);
  return tx;
};
/** A transaction that spends `vin` alone. */
const spending = (vin) => transaction([vin], [spends.ONE.vout[0]]);
const PATH = [filler('step 1', 32), filler('step 2', 32)];
const SINGLE = spending(keyInput(0x01, { path: PATH, annex: '50aabb' }));
const STATEFUL = spending(keyInput(0x42, { depth: 20, hashType: 0x83 }));
const UNDEFINED = spending(keyInput(0x43, { version: 0xc0 }));
const UNKNOWN = spending(p2mrInput(checksig('04aa'), ['01']));
/** A mandatory SHRINCS key, then one of two secp256k1 keys. */
const MIXED = spending(
  p2mrInput(
    `${push(wayscriptKey(0x40, 'a'))}ad${checksig(wayscriptKey(0x01, 'b'))}${push(wayscriptKey(0x01, 'c'))}ba519c`,
    ['', wayscriptSignature(0x01), wayscriptSignature(0x40)],
  ),
);
/** A mandatory check of an unknown key type, then one of a secp256k1 key and another unknown one. */
const MIXED_UNKNOWN = spending(
  p2mrInput(`${push('04aa')}ad${checksig(wayscriptKey(0x01, 'b'))}${push('04bb')}ba51a2`, [
    '',
    wayscriptSignature(0x01),
    'ff',
  ]),
);
const DEEP = spending(keyInput(0x02, { path: Array.from({ length: 128 }, (_, i) => filler(`deep ${i}`, 32)) }));
const NOTE = (tooltip) => ({ kind: 'unrecognized', tooltip });
const KEY = { kind: 'sighash-1', tooltip: LABEL };
const INLINE = { kind: 'inline key', tooltip: LABEL };
const ACP = { kind: 'sighash-131', tooltip: 'SIGHASH_SINGLE | ACP' };
const CASES = [
  // [name, tx, column in the default mode, column with ?sigs=all, inline icons of the details view]
  ['one-input transfer', fixture(ONE), [], [KEY], [INLINE]],
  ['two-input transfer', fixture(TWO), [], [KEY, KEY], [INLINE, INLINE]],
  [
    'P2WPKH grant',
    fixture(GRANT),
    [],
    [{ kind: 'sighash-1', tooltip: 'SIGHASH_ALL' }],
    [
      { kind: 'inline key', tooltip: 'SIGHASH_ALL' },
      { kind: 'sighash byte', tooltip: 'SIGHASH_ALL' },
    ],
  ],
  [
    'malformed witness (control block c3)',
    withWitness(ONE, (tx) => (tx.vin[0].witness[2] = 'c3')),
    [],
    [{ kind: 'unrecognized', tooltip: 'unrecognized signature' }],
    [],
  ],
  [
    'two inputs, the first malformed',
    withWitness(TWO, (tx) => (tx.vin[0].witness[2] = 'c3')),
    [],
    [{ kind: 'unrecognized', tooltip: 'unrecognized signature' }, KEY],
    [INLINE],
  ],
  [
    'key type 0x42, stateful SHRINCS, SIGHASH_SINGLE | ANYONECANPAY',
    STATEFUL,
    [
      {
        kind: 'sighash-131',
        tooltip:
          'SIGHASH_SINGLE | ACP (Wayscript 0x42: secp521r1 + SHRINCS stateful, depth 20; not verified by the explorer)',
      },
    ],
    [
      {
        kind: 'sighash-131',
        tooltip:
          'SIGHASH_SINGLE | ACP (Wayscript 0x42: secp521r1 + SHRINCS stateful, depth 20; not verified by the explorer)',
      },
    ],
    [
      {
        kind: 'inline key',
        tooltip:
          'SIGHASH_SINGLE | ACP (Wayscript 0x42: secp521r1 + SHRINCS stateful, depth 20; not verified by the explorer)',
      },
    ],
  ],
  [
    'undefined leaf version 0xc0',
    UNDEFINED,
    [],
    [NOTE('undefined leaf version 0xc0: the script does not run')],
    [],
  ],
  [
    'unknown key type 0x04',
    UNKNOWN,
    [],
    [NOTE('unknown key type 0x04: every non-empty element succeeds, no signature is needed')],
    [],
  ],
  [
    'an input without witness',
    withWitness(ONE, (tx) => delete tx.vin[0].witness),
    [{ kind: 'unsigned', tooltip: 'unsigned' }],
    [{ kind: 'unsigned', tooltip: 'unsigned' }],
    [],
  ],
  [
    // An interesting sighash shows the column in the default mode (the left side of the default-mode rule).
    'P2WPKH grant signed SIGHASH_SINGLE | ANYONECANPAY',
    withWitness(GRANT, (tx) => (tx.vin[0].witness[0] = `${tx.vin[0].witness[0].slice(0, -2)}83`)),
    [ACP],
    [ACP],
    [
      { kind: 'inline key', tooltip: 'SIGHASH_SINGLE | ACP' },
      { kind: 'sighash byte', tooltip: 'SIGHASH_SINGLE | ACP' },
    ],
  ],
  [
    // A coinbase input: upstream reads no signature data at all (no _sigs, no _sigNotes), as before the patch.
    'coinbase input',
    withWitness(GRANT, (tx) => {
      tx.vin[0] = {
        txid: '00'.repeat(32),
        vout: 4294967295,
        prevout: null,
        scriptsig: '03d01b00',
        scriptsig_asm: 'OP_PUSHBYTES_3 d01b00',
        witness: ['00'.repeat(32)],
        is_coinbase: true,
        sequence: 4294967295,
      };
    }),
    [],
    [{ kind: 'unsigned', tooltip: 'unsigned' }],
    [],
  ],
];

for (const size of Object.keys(VIEWPORTS)) {
  for (const [name, tx, inDefault, inAll, inline] of CASES) {
    test(`${size}: ${name}`, async () => {
      const shown = await render(size, tx, 'default');
      assert.equal(shown.rows, tx.vin.length, 'one row per input');
      assert.deepEqual(shown.icons, inDefault, 'default mode');
      assert.deepEqual(shown.inline, inline, 'details view, default mode');
      const forced = await render(size, tx, 'all');
      assert.deepEqual(forced.icons, inAll, '?sigs=all');
      assert.deepEqual(forced.inline, inline, 'details view, ?sigs=all');
    });
  }
}

for (const [name, viewport] of Object.entries(VIEWPORTS)) {
  test(name + ': signature diagram directly below the Details table even when native Flow is hidden', async () => {
    const context = await browser.newContext(viewport);
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(7000);
      const errors = [];
      page.on('pageerror', err => errors.push(err.message));
      await routeApi(page, fixture(TWO));
      const url = BASE + '/tx/' + TWO + '?mode=details&showFlow=false';
      await page.goto(url);
      const panel = page.locator('#waystone');
      await panel.waitFor();
      const trees = panel.locator('app-taproot-address-scripts .echarts svg');
      await trees.nth(1).waitFor();
      assert.equal(await trees.count(), 2);
      for (const tree of await trees.all()) {
        for (const label of ['secp256k1', 'secp521r1', 'SHRINCS']) await tree.getByText(label, { exact: false }).first().waitFor();
      }
      assert.equal(await page.locator('tx-bowtie-graph').count(), 0);
      assert.ok(await panel.evaluate(el => el.previousElementSibling.innerText.includes('Transaction hex')));
      assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      const visible = () => page.waitForFunction(() => {
        const r = document.querySelector('#waystone .proof .echarts')?.getBoundingClientRect();
        return r && r.top >= 55 && r.bottom <= innerHeight;
      });
      await page.locator('a[href$="#waystone"]').click();
      await visible();
      assert.equal(new URL(page.url()).hash, '#waystone');
      await page.reload();
      await visible();
      // Same URL navigation also triggers Angular's scroll restoration.
      await page.locator('a[href$="#waystone"]').click();
      await visible();
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(name + ': native flow, proof, working Transaction hex link and first receipt', async () => {
    const context = await browser.newContext(viewport);
    try {
      const page = await context.newPage();
      const one = fixture(ONE);
      const grant = fixture(GRANT);
      const address = grant.vout[0].scriptpubkey_address;
      await routeApi(page, one);
      const path = '/api/address/' + address;
      const zero = { funded_txo_count: 0, funded_txo_sum: 0, spent_txo_count: 0, spent_txo_sum: 0, tx_count: 0 };
      await page.route('**' + path + '**', route => {
        const url = new URL(route.request().url()).pathname;
        if (url === path) return route.fulfill({json: {address, mempool_stats: zero,
          chain_stats: {...zero, funded_txo_count: 1, funded_txo_sum: 10000, tx_count: 1}}});
        if (url.endsWith('/utxo')) return route.fulfill({json: [{txid: GRANT, vout: 0, value: 10000, status: grant.status}]});
        return route.fulfill({json: [grant]});
      });
      page.setDefaultTimeout(9000);
      const hexPath = '/api/tx/' + ONE + '/hex';
      // Only the actual API route may return this payload. Wrong paths fall back to the SPA.
      const hex = '020000000001';
      await context.route(BASE + hexPath, route => route.fulfill({contentType: 'text/plain', body: hex}));
      await page.goto(BASE + '/tx/' + ONE + '?mode=details&showFlow=true');
      const graph = page.locator('tx-bowtie-graph');
      await graph.locator('svg').first().waitFor();
      assert.equal(await graph.count(), 1);
      assert.ok(await graph.locator('svg').first().evaluate(svg => svg.getBoundingClientRect().width > 100));
      await page.locator('#waystone .proof').waitFor();
      assert.match(await page.locator('#waystone').innerText(), /SHRINCS/);
      const amounts = page.locator('.amounts');
      assert.match(await amounts.innerText(), /Returned/);
      assert.equal(await amounts.locator('app-amount').count(), 4);
      assert.ok(await amounts.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      const link = page.getByRole('link', {name: 'Transaction hex', exact: true});
      assert.equal(await link.getAttribute('href'), hexPath);
      const [tab] = await Promise.all([context.waitForEvent('page'), link.click()]);
      await tab.waitForLoadState('domcontentloaded');
      assert.equal(tab.url(), BASE + hexPath);
      assert.equal(await tab.locator('body').innerText(), hex);
      await tab.close();
      for (const path of ['/docs/', '/network/', '/node/', '/status']) {
        assert.ok(await page.locator(`.link-tree a[href="${path}"]`).count());
      }
      if (name === 'mobile') {
        await page.goto(BASE + '/tx/' + ONE + '?mode=tracker');
        const actions = page.locator('app-tracker a[href$="/hex"]');
        await actions.waitFor();
        assert.equal(await actions.getAttribute('href'), hexPath);
        const row = actions.locator('..');
        const boxes = await row.locator('a').evaluateAll(links => links.map(link => link.getBoundingClientRect().toJSON()));
        assert.equal(boxes.length, 3);
        assert.ok(boxes.slice(1).every((box, i) => box.left > boxes[i].right + 4));
        const [raw] = await Promise.all([context.waitForEvent('page'), actions.click()]);
        await raw.waitForLoadState('domcontentloaded');
        assert.equal(await raw.locator('body').innerText(), hex);
        await raw.close();
      }
      await page.goto(BASE + '/address/' + address);
      const card = page.locator('app-waystone-overview');
      await card.locator('.move').first().waitFor();
      assert.equal(await card.locator('.move app-amount').count(), 1);
      assert.equal(await card.locator('.unspent a[href$="#vout=0"]').count(), 1);
      assert.equal(await card.locator('.proof').count(), 0);
      assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    } finally { await context.close(); }
  });
}

test('the panel of a revealed leaf: Merkle path, control block, annex, key type, signature parts and the recommendation', async () => {
  const context = await browser.newContext(VIEWPORTS.desktop);
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(9000);
    const open = async (tx) => {
      await page.unrouteAll();
      await routeApi(page, tx);
      await page.goto(`${BASE}/tx/${tx.txid}?mode=details`);
      const panel = page.locator('#waystone .proof').first();
      await panel.locator('.echarts svg').waitFor();
      await panel.locator('summary').click();
      return { panel, text: (await panel.innerText()).replace(/\s+/g, ' '), chart: panel.locator('.echarts svg') };
    };
    const single = await open(SINGLE);
    assert.match(single.text, /One signature is required/);
    assert.match(single.text, /recommend that every spending path requires at least one secp521r1 or SHRINCS signature/);
    assert.match(single.text, /65 bytes · leaf version 0xc2 · 2 Merkle path hashes/);
    assert.match(single.text, /3 bytes · 50aabb/);
    assert.match(single.text, /0x01 · secp256k1/);
    assert.equal(await single.panel.locator('tr.path').count(), 2);
    assert.equal(await single.chart.getByText('Hidden path', { exact: false }).count(), 2);
    const stateful = await open(STATEFUL);
    assert.match(stateful.text, /secp521r1 131 bytes/);
    assert.match(stateful.text, /SHRINCS 854 bytes · stateful, depth 20/);
    assert.match(stateful.text, /SIGHASH_SINGLE \| ACP \(0x83\)/);
    const triple = await open(spends.ONE);
    assert.match(triple.text, /5,973 bytes · SIGHASH_ALL \(0x01\)/);
    assert.match(triple.text, /1 byte · leaf version 0xc2 · 0 Merkle path hashes/);
    assert.match(triple.text, /SHRINCS 5,777 bytes · stateless/);
    assert.equal(await triple.panel.locator('tr.annex').count(), 0);
    const undefinedLeaf = await open(UNDEFINED);
    assert.match(undefinedLeaf.text, /Undefined leaf version 0xc0/);
    assert.equal(await undefinedLeaf.panel.locator('tr.key').count(), 0);
    assert.match((await open(UNKNOWN)).text, /Unknown key type 0x04/);
    const mixed = await open(MIXED);
    assert.match(mixed.text, /Key 0x40 required, and exactly 1 of 2 other keys/);
    assert.doesNotMatch(mixed.text, /recommend that every spending path/);
    assert.match(mixed.text, /0x40 · SHRINCS · required/);
    assert.match(mixed.text, /0x01 · secp256k1 · exactly 1 of 2/);
    await mixed.chart.getByText('1 required + exactly 1 of 2', { exact: false }).waitFor();
    const mixedUnknown = await open(MIXED_UNKNOWN);
    assert.match(mixedUnknown.text, /Check of key 0x04 required, and at least 1 of 2 other key checks/);
    assert.match(mixedUnknown.text, /its check needs no signature/);
    assert.match(mixedUnknown.text, /0x04 · unknown key type · check required/);
    assert.match(mixedUnknown.text, /0x01 · secp256k1 · at least 1 of 2/);
    await mixedUnknown.chart.getByText('1 required + at least 1 of 2', { exact: false }).waitFor();
    assert.match(mixedUnknown.text, /Element 1 bytes/);
    assert.match(mixedUnknown.text, /Element Empty/);
    assert.doesNotMatch(mixedUnknown.text, /must sign/);
    const deep = await open(DEEP);
    assert.equal(await deep.panel.locator('tr.path').count(), 128);
    await deep.chart.getByText('123 more levels', { exact: false }).waitFor();
  } finally {
    await context.close();
  }
});

test('small screens keep address changes, fees and expanded script hashes within the content area', async () => {
  const context = await browser.newContext({ ...VIEWPORTS.mobile, viewport: { width: 360, height: 800 } });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const one = fixture(ONE);
    const grant = fixture(GRANT);
    const address = grant.vout[0].scriptpubkey_address;
    const path = '/api/address/' + address;
    await routeApi(page, one);
    const zero = { funded_txo_count: 0, funded_txo_sum: 0, spent_txo_count: 0, spent_txo_sum: 0, tx_count: 0 };
    await page.route('**' + path + '**', route => {
      const url = new URL(route.request().url()).pathname;
      if (url === path) return route.fulfill({ json: { address, mempool_stats: zero,
        chain_stats: { funded_txo_count: 2, funded_txo_sum: 14330, spent_txo_count: 1, spent_txo_sum: 10000, tx_count: 2 } } });
      if (url.endsWith('/utxo')) return route.fulfill({ json: [{ txid: ONE, vout: 1, value: 4330, status: one.status }] });
      return route.fulfill({ json: [one, grant] });
    });
    await page.goto(BASE + '/address/' + address);
    const overview = page.locator('app-waystone-overview');
    await overview.locator('.proof summary').click();
    await overview.locator('.hash').first().waitFor();
    assert.equal(await overview.locator('.move').count(), 2);
    assert.equal(await overview.locator('.move small app-amount').count(), 1);
    assert.ok(await overview.evaluate(el => [...el.querySelectorAll('table,td,app-amount')].every(item =>
      item.getBoundingClientRect().right <= Math.min(innerWidth, el.getBoundingClientRect().right) + 1)));
  } finally { await context.close(); }
});

test('search sends a zero-prefixed transaction and nonzero block to the correct routes', async () => {
  const id = spends.ZERO.txid;
  const context = await browser.newContext(VIEWPORTS.desktop);
  try {
    const page = await context.newPage();
    const tx = fixture(id);
    await routeApi(page, tx);
    const hash = tx.status.block_hash;
    await page.route('**/api/block/' + hash, route => route.fulfill({json: {id: hash, height: tx.status.block_height}}));
    await page.goto(BASE + '/tx/' + ONE);
    const field = page.locator('input[formcontrolname=searchText]:visible').first();
    await field.fill(id);
    await field.press('Enter');
    await page.waitForURL(BASE + '/tx/' + id);
    await field.fill(hash.toUpperCase());
    await page.locator('button.dropdown-item:visible').filter({hasText:'Block'}).first().click();
    await page.waitForURL(BASE + '/block/' + hash);
  } finally { await context.close(); }
});
