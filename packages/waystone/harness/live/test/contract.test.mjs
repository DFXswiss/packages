// node:test of lib/contract.mjs: the routes, the selectors, the parsers of the UI texts and the address pattern.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import {
  API_ORIGIN,
  APP_ORIGIN,
  EXPECT,
  heightOfStatus,
  KEY_TYPE,
  LIVE_BASE,
  LIVE_MAX_FEE_SATS,
  P2MR_REGTEST_ADDRESS,
  PORTS,
  ROUTES,
  RULES_VERSION,
  satsOfBalance,
  TXID,
  UI,
  WALLET_API_ORIGIN,
} from '../lib/contract.mjs';

const require = createRequire(import.meta.url);
const w = require('../../../dist/index.js');

test('the live routes lie below the live base, which front-api forwards (/v1/wallet/*)', () => {
  assert.equal(LIVE_BASE, '/v1/wallet/waystone/regtest/live');
  for (const route of Object.values(ROUTES)) assert.ok(route.startsWith(`${LIVE_BASE}/`), route);
  assert.deepEqual(Object.keys(ROUTES), ['address', 'faucet', 'prepare', 'submit', 'account']);
});

test('the app and the API are the loc relying party on localhost; every port once', () => {
  assert.equal(APP_ORIGIN, `http://localhost:${PORTS.app}`);
  assert.equal(API_ORIGIN, `http://localhost:${PORTS.frontApi}`);
  assert.equal(new Set(Object.values(PORTS)).size, Object.values(PORTS).length);
});

test('the key type is the triple key of @dfx.swiss/waystone, under the rules version of the standard', () => {
  assert.equal(KEY_TYPE, w.WAYSTONE_TRIPLE_KEY_TYPE);
  const definition = require('../../../src/__tests__/fixtures/waystone.info/sources.json');
  assert.equal(RULES_VERSION, definition.rulesVersion);
  assert.equal(new Set(Object.values(UI)).size, Object.values(UI).length);
});

test('the highest fee covers eight triple inputs and two P2MR outputs at 1 sat/vB', () => {
  // Per input: outpoint, empty scriptSig and sequence; witness count, signature, script and control block with lengths.
  const witness = 1 + 3 + w.WAYSTONE_TRIPLE_SIGNATURE_BYTES + 1 + w.WAYSTONE_TRIPLE_SCRIPT_BYTES + 1 + 1;
  const feeOf = (inputs) => Math.ceil(((4 + 1 + inputs * 41 + 1 + 2 * 43 + 4) * 4 + 2 + inputs * witness) / 4);
  assert.equal(feeOf(1), 1670);
  assert.equal(feeOf(w.WAYSTONE_TRIPLE_MAX_INPUTS), LIVE_MAX_FEE_SATS);
});

test('the expected answers name a status and a code', () => {
  assert.equal(EXPECT.anonymous.status, 401);
  assert.equal(WALLET_API_ORIGIN, `http://127.0.0.1:${PORTS.walletApi}`);
  for (const name of [
    'addressMissing',
    'replay',
    'doubleSpend',
    'faucetLimit',
    'switchOff',
    'notPatched',
    'tampered',
  ]) {
    assert.equal(typeof EXPECT[name].status, 'number', name);
    assert.match(EXPECT[name].code, /^[A-Z]\w+$/, name);
  }
});

test('satsOfBalance and heightOfStatus read the texts of the live section', () => {
  assert.equal(satsOfBalance('5000000000 sats'), 5_000_000_000);
  assert.equal(satsOfBalance(' 1’000 sats '), 1000);
  assert.equal(satsOfBalance('–'), undefined);
  assert.equal(satsOfBalance(null), undefined);
  assert.equal(heightOfStatus('Confirmed in block 412'), 412);
  assert.equal(heightOfStatus('Queued'), undefined);
  assert.equal(heightOfStatus(undefined), undefined);
});

test('the address pattern matches a P2MR regtest address of the package and nothing else', () => {
  const root = w.p2mrTree({ script: Uint8Array.of(0x51), leafVersion: 0xc2 }).merkleRoot;
  assert.match(w.p2mrAddress(root, 'regtest'), P2MR_REGTEST_ADDRESS);
  assert.doesNotMatch(w.p2mrAddress(root, 'mainnet'), P2MR_REGTEST_ADDRESS);
  assert.doesNotMatch('bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', P2MR_REGTEST_ADDRESS);
  assert.match('ab'.repeat(32), TXID);
});
