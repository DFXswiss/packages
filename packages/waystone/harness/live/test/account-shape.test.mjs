// node:test of lib/account-shape.mjs: the contract v2 account shape and the polling helper.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountProblems, ACCOUNT_SHAPE, KEY_TYPES, shapeProblems, waitFor } from '../lib/account-shape.mjs';

const H = (c) => c.repeat(64);
const account = () => ({
  address: 'bcrt1zexample',
  keyType: 'secp521r1',
  balanceSats: 4_999_989_000,
  utxos: [{ txid: H('a'), vout: 1, amountSats: 4_999_989_000, height: 330, confirmations: 2 }],
  faucet: {
    remaining: 1,
    nextAt: null,
    requests: [
      {
        id: '0193002d-0000-7000-8000-000000000042',
        status: 'paid',
        txid: H('b'),
        blockHash: H('c'),
        height: 228,
        reason: null,
        createdAt: '2026-12-18T03:00:00.000Z',
      },
    ],
  },
  payments: [
    {
      id: '0193002d-0000-7000-8000-000000000043',
      txid: H('d'),
      status: 'rejected',
      blockHash: null,
      height: null,
      reason: 'block-script-verify-flag-failed (Invalid Schnorr signature)',
      createdAt: '2026-12-18T03:01:00Z',
    },
  ],
  node: { status: 'ok', height: 331 },
  explorerUrl: 'http://127.0.0.1:4080/',
});

test('a contract v2 account has no problem; an empty one neither', () => {
  assert.deepEqual(accountProblems(account()), []);
  const empty = {
    ...account(),
    address: null,
    keyType: null,
    balanceSats: 0,
    utxos: [],
    payments: [],
    explorerUrl: null,
  };
  empty.faucet = { remaining: 2, nextAt: null, requests: [] };
  empty.node = { status: 'unavailable', height: null };
  assert.deepEqual(accountProblems(empty), []);
  assert.deepEqual(KEY_TYPES, ['secp521r1', 'secp256k1+secp521r1']);
  assert.ok(Object.isFrozen(ACCOUNT_SHAPE));
});

test('every drift is named with its path', () => {
  const drifted = account();
  delete drifted.keyType;
  drifted.extra = 1;
  drifted.balanceSats = '5';
  drifted.utxos[0].vout = -1;
  drifted.faucet.requests[0].status = 'done';
  drifted.faucet.extra = true;
  drifted.payments = {};
  drifted.node = null;
  drifted.explorerUrl = 'http://example.com/';
  assert.deepEqual(accountProblems(drifted), [
    'keyType: missing',
    'balanceSats: unexpected "5"',
    'utxos[0].vout: unexpected -1',
    'faucet.requests[0].status: unexpected "done"',
    'faucet.extra: not in the contract',
    'payments: not an array',
    'node: not an object',
    'explorerUrl: unexpected "http://example.com/"',
    'extra: not in the contract',
  ]);
  assert.deepEqual(accountProblems(null), ['.: not an object']);
  assert.deepEqual(accountProblems([]), ['.: not an object']);
  assert.deepEqual(shapeProblems({ a: 'x' }, { a: (v) => v === 'x' }), []);
});

test('the field checks', () => {
  const bad = account();
  bad.utxos[0].txid = 'xyz';
  bad.faucet.requests[0].createdAt = 'yesterday';
  bad.faucet.requests[0].id = 'not-a-uuid';
  bad.payments[0].reason = '';
  bad.address = 'bc1zmainnet';
  assert.deepEqual(accountProblems(bad), [
    'address: unexpected "bc1zmainnet"',
    'utxos[0].txid: unexpected "xyz"',
    'faucet.requests[0].id: unexpected "not-a-uuid"',
    'faucet.requests[0].createdAt: unexpected "yesterday"',
    'payments[0].reason: unexpected ""',
  ]);
});

test('waitFor returns the first value that is done and times out with the name of what it waited for', async () => {
  assert.equal(
    await waitFor(
      async () => 7,
      (v) => v === 7,
    ),
    7,
  );
  let reads = 0;
  const slept = [];
  const value = await waitFor(
    async () => ++reads,
    (v) => v === 3,
    { what: 'three', intervalMs: 5, sleep: async (ms) => slept.push(ms) },
  );
  assert.equal(value, 3);
  assert.deepEqual(slept, [5, 5]);
  await assert.rejects(
    waitFor(
      async () => 0,
      () => false,
      { what: 'never', timeoutMs: 0 },
    ),
    /timed out after 0 ms waiting for never/,
  );
  let ticks = 0;
  assert.equal(
    await waitFor(
      async () => ++ticks,
      (v) => v === 2,
      { intervalMs: 1 },
    ),
    2,
  ); // the real pause
});
