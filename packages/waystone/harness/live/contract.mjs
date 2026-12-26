// EXPERIMENTAL Waystone live harness: the cross-repository contract test of the live path, without app or browser
// (README.md, "Contract test"). The packed @dfx.swiss/core (WalletApi) and @dfx.swiss/wallet (WaystoneLiveWallet) of
// this branch talk to the real wallet-api of its branch (live routes, Postgres), whose sync service mines on the
// patched regtest node. Accounts are registered with a software passkey (lib/soft-passkey.mjs).
//
//   WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh contract
//
// Environment (set by run-live.sh): WAYSTONE_CONTRACT_DEPS (a directory with the packed packages installed),
// WAYSTONE_CONTRACT_WALLET_API (default http://127.0.0.1:3100), WAYSTONE_CONTRACT_FRONT_API (optional; one case through
// front-api), WAYSTONE_CONTRACT_ORIGIN (wallet-api's PASSKEY_ORIGIN, default http://localhost:3001).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { accountProblems, KEY_TYPES, waitFor } from './lib/account-shape.mjs';
import { registrationResponse } from './lib/soft-passkey.mjs';

const DEPS = process.env.WAYSTONE_CONTRACT_DEPS;
if (!DEPS) throw new Error('run the contract test through run-live.sh contract (WAYSTONE_CONTRACT_DEPS)');
// The packed core, wallet and waystone, bundled by run-live.sh (bundle.cjs): core's dist is made for bundlers.
const { core, wallet, waystone } = createRequire(import.meta.url)(join(DEPS, 'bundle.cjs'));
const { WaystoneLiveWallet } = wallet;

const WALLET_API = process.env.WAYSTONE_CONTRACT_WALLET_API ?? 'http://127.0.0.1:3100';
const FRONT_API = process.env.WAYSTONE_CONTRACT_FRONT_API;
const ORIGIN = process.env.WAYSTONE_CONTRACT_ORIGIN ?? 'http://localhost:3001';
const LIVE_METHODS = [
  'waystoneLiveAddress',
  'waystoneLiveFaucet',
  'waystoneLiveAccount',
  'waystoneLivePrepare',
  'waystoneLiveSubmit',
];
const MAX_AMOUNT_SATS = 2_100_000_000_000_000;
const CASE = { timeout: 10 * 60_000 };

const walletApi = (apiUrl) => new core.WalletApi(new core.DfxHttpClient({ apiUrl }));

/** A new wallet-api account through the real passkey registration; its WalletApi carries the session. */
async function newAccount() {
  const api = walletApi(WALLET_API);
  const options = await api.registerBegin();
  const session = await api.registerFinish({
    challengeId: options.challengeId,
    response: registrationResponse({ options, origin: ORIGIN }),
  });
  api.setSessionToken(session.token);
  return { api, token: session.token, config: await api.config() };
}

/** The live API of an account, with every call and answer recorded and single methods replaced. */
function liveApi(account, replace = {}) {
  const calls = [];
  const api = {};
  for (const name of LIVE_METHODS) {
    api[name] = async (...args) => {
      const answer = await (replace[name] ?? ((...a) => account.api[name](...a)))(...args);
      calls.push({ name, args, answer });
      return answer;
    };
  }
  return { api, calls, last: (name) => calls.filter((c) => c.name === name).at(-1) };
}

const liveWallet = (account, keyType, api) =>
  new WaystoneLiveWallet({ api: api ?? account.api, env: 'loc', config: account.config, keyType });

/** The refusal of `promise`: an ApiException of wallet-api with this status and code. */
async function refused(promise, status, code) {
  const error = await promise.then(
    (value) => assert.fail(`expected ${status} ${code}, got ${JSON.stringify(value)}`),
    (e) => e,
  );
  assert.ok(error instanceof core.ApiException, `an ApiException, not ${error}`);
  assert.equal(error.statusCode, status, `${code}: ${error.message}`);
  assert.equal(error.code, code);
  return error;
}

/** The WalletError code WaystoneLiveWallet makes of the real server's refusal `apiError`. */
async function walletCodeOf(account, keyType, apiError) {
  const { api } = liveApi(account, { waystoneLiveAccount: () => Promise.reject(apiError) });
  const error = await liveWallet(account, keyType, api)
    .account()
    .then(assert.fail, (e) => e);
  assert.equal(error.cause, apiError);
  return error.code;
}

/** The WalletError code of `promise` (a WaystoneLiveWallet call). */
const codeOf = (promise) =>
  promise.then(
    (v) => assert.fail(`expected a refusal, got ${JSON.stringify(v)}`),
    (e) => e.code,
  );

// No public faucet: funding needs a passkey session (401 without one), a registered address (409, per key type below)
// and stays within its limits (429, per key type below).
test(
  'anonymous funding fails: the live faucet without a session is 401, directly and through front-api',
  CASE,
  async () => {
    for (const base of [WALLET_API, FRONT_API].filter(Boolean)) {
      // The packed WalletApi without a session token sends no Authorization header at all.
      const error = await walletApi(base)
        .waystoneLiveFaucet()
        .then(
          (value) => assert.fail(`${base}: anonymous faucet answered ${JSON.stringify(value)}`),
          (e) => e,
        );
      assert.ok(error instanceof core.ApiException, `an ApiException, not ${error}`);
      assert.equal(error.statusCode, 401, `${base}: anonymous faucet`);
      for (const authorization of ['Bearer not-a-wallet-session', 'Basic d2FsbGV0OndhbGxldA==']) {
        const response = await fetch(`${base}/v1/wallet/waystone/regtest/live/faucet`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization },
          body: '{}',
        });
        assert.equal(response.status, 401, `${base}: faucet with ${authorization.split(' ')[0]}`);
      }
    }
  },
);

for (const keyType of KEY_TYPES) {
  describe(`live contract, key type ${keyType}`, { concurrency: false }, () => {
    let acc;
    let recorder;
    let wallet;
    let own;
    const other = () => liveWallet(acc, keyType).ownAddress; // a regtest P2MR address of another disposable key

    test(
      'a fresh account: faucet before address is WaystoneAddressMissing -> waystone-live-no-address',
      CASE,
      async () => {
        acc = await newAccount();
        assert.equal(acc.config.features.waystoneRegtest, true, 'wallet-api answers the switch on');
        const error = await refused(acc.api.waystoneLiveFaucet(), 409, 'WaystoneAddressMissing');
        assert.equal(await walletCodeOf(acc, keyType, error), 'waystone-live-no-address');
        recorder = liveApi(acc);
        wallet = liveWallet(acc, keyType, recorder.api);
        assert.equal(await codeOf(wallet.faucet()), 'waystone-live-no-address'); // the device refuses before the call
        const empty = await wallet.account();
        assert.deepEqual(accountProblems(empty), []);
        assert.equal(empty.address, null);
      },
    );

    test(
      'address(): the server answers exactly the address, scriptPubKey and key type the client computed',
      CASE,
      async () => {
        own = await wallet.address();
        const decoded = waystone.decodeP2mrAddress(wallet.ownAddress);
        const expected = {
          address: wallet.ownAddress,
          scriptPubKey: waystone.bytesToHex(waystone.p2mrScriptPubKey(decoded.merkleRoot)),
          keyType,
        };
        assert.deepEqual(own, expected);
        assert.deepEqual(recorder.last('waystoneLiveAddress').answer, expected, 'the raw answer of wallet-api');
        assert.equal(recorder.last('waystoneLiveAddress').args[0].keyType, keyType);
        const listed = await wallet.account();
        assert.equal(listed.address, own.address);
        assert.equal(listed.keyType, keyType);
      },
    );

    test('faucet -> paid, and the account answer has every contract v2 field and type', CASE, async () => {
      const queued = await wallet.faucet();
      assert.equal(queued.status, 'queued');
      assert.match(queued.requestId, /^[0-9a-f-]{36}$/);
      const funded = await waitFor(
        () => wallet.account(),
        (a) => a.faucet.requests.some((r) => r.id === queued.requestId && r.status === 'paid') && a.balanceSats > 0,
        { what: 'the faucet payment' },
      );
      assert.deepEqual(accountProblems(funded), []);
      const paid = funded.faucet.requests.find((r) => r.id === queued.requestId);
      assert.match(paid.txid, /^[0-9a-f]{64}$/);
      assert.match(paid.blockHash, /^[0-9a-f]{64}$/);
      assert.ok(
        funded.utxos.every((u) => u.confirmations >= 100),
        'the coinbase is mature',
      );
      assert.equal(funded.node.status, 'ok');
      assert.equal(funded.faucet.remaining, 1);
    });

    test('send -> confirmed with txid and block hash', CASE, async () => {
      const sent = await wallet.send({ destination: other(), amountSats: 10_000 });
      assert.equal(sent.status, 'queued');
      assert.match(sent.paymentId, /^[0-9a-f-]{36}$/);
      assert.match(sent.txid, /^[0-9a-f]{64}$/);
      const done = await waitFor(
        () => wallet.account(),
        (a) => a.payments.some((p) => p.id === sent.paymentId && p.status !== 'queued'),
        { what: 'the payment' },
      );
      assert.deepEqual(accountProblems(done), []);
      const payment = done.payments.find((p) => p.id === sent.paymentId);
      assert.equal(payment.status, 'confirmed', payment.reason ?? '');
      assert.equal(payment.txid, sent.txid);
      assert.match(payment.blockHash, /^[0-9a-f]{64}$/);
      assert.ok(payment.height > 0);
    });

    test('replay of the submit: 409 WaystonePrepareUsed -> waystone-live-prepare-used', CASE, async () => {
      const submitted = recorder.last('waystoneLiveSubmit').args[0];
      const error = await refused(acc.api.waystoneLiveSubmit(submitted), 409, 'WaystonePrepareUsed');
      assert.equal(await walletCodeOf(acc, keyType, error), 'waystone-live-prepare-used');
    });

    test('unknown prepare: 404 WaystonePrepareNotFound -> waystone-live-prepare-expired', CASE, async () => {
      const { signedTx } = recorder.last('waystoneLiveSubmit').args[0];
      const error = await refused(
        acc.api.waystoneLiveSubmit({ prepareId: randomUUID(), signedTx }),
        404,
        'WaystonePrepareNotFound',
      );
      assert.equal(await walletCodeOf(acc, keyType, error), 'waystone-live-prepare-expired');
    });

    test('destination invalid: 400 WaystoneDestinationInvalid -> waystone-live-destination-invalid', CASE, async () => {
      const error = await refused(
        acc.api.waystoneLivePrepare({ destination: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', amountSats: 5000 }),
        400,
        'WaystoneDestinationInvalid',
      );
      assert.equal(await walletCodeOf(acc, keyType, error), 'waystone-live-destination-invalid');
      assert.equal(
        await codeOf(wallet.send({ destination: 'bc1qnotregtest', amountSats: 5000 })),
        'waystone-live-destination-invalid',
      );
    });

    test(
      'amount below 1000 and above the maximum: 400 WaystoneAmountInvalid -> waystone-live-amount-invalid',
      CASE,
      async () => {
        const low = await refused(
          acc.api.waystoneLivePrepare({ destination: other(), amountSats: 999 }),
          400,
          'WaystoneAmountInvalid',
        );
        assert.equal(await walletCodeOf(acc, keyType, low), 'waystone-live-amount-invalid');
        assert.equal(
          await codeOf(wallet.send({ destination: other(), amountSats: 999 })),
          'waystone-live-amount-invalid',
        );
        // Above the maximum the device sends it, and the server's refusal reaches the caller through the wallet.
        assert.equal(
          await codeOf(wallet.send({ destination: other(), amountSats: MAX_AMOUNT_SATS + 1 })),
          'waystone-live-amount-invalid',
        );
        await refused(
          acc.api.waystoneLivePrepare({ destination: other(), amountSats: MAX_AMOUNT_SATS + 1 }),
          400,
          'WaystoneAmountInvalid',
        );
      },
    );

    test(
      'coins of a prepared payment are locked: 409 WaystoneUtxoLocked -> waystone-live-utxo-locked',
      CASE,
      async () => {
        const before = await wallet.account();
        await acc.api.waystoneLivePrepare({ destination: other(), amountSats: 1000 });
        const error = await refused(
          acc.api.waystoneLivePrepare({ destination: other(), amountSats: before.balanceSats - 1000 }),
          409,
          'WaystoneUtxoLocked',
        );
        assert.equal(await walletCodeOf(acc, keyType, error), 'waystone-live-utxo-locked');
      },
    );

    test('faucet limit: the third request of the hour is 429 WaystoneFaucetLimited with retryAfter', CASE, async () => {
      await wallet.faucet(); // the second of two per account and hour
      const error = await refused(acc.api.waystoneLiveFaucet(), 429, 'WaystoneFaucetLimited');
      assert.ok(Number.isSafeInteger(error.retryAfter) && error.retryAfter > 0, `retryAfter ${error.retryAfter}`);
      assert.equal(await walletCodeOf(acc, keyType, error), 'waystone-faucet-limited');
      assert.equal(await codeOf(wallet.faucet()), 'waystone-faucet-limited');
    });

    test(
      'through front-api: the same account answer on the proxy path',
      { ...CASE, skip: !FRONT_API && 'no front-api (up --services-only)' },
      async () => {
        const proxied = walletApi(FRONT_API);
        proxied.setSessionToken(acc.token);
        const direct = await wallet.account();
        const viaProxy = await liveWallet(acc, keyType, proxied).account();
        assert.deepEqual(accountProblems(viaProxy), []);
        assert.equal(viaProxy.address, direct.address);
        assert.equal(viaProxy.keyType, keyType);
        await refused(
          proxied.waystoneLivePrepare({ destination: other(), amountSats: 999 }),
          400,
          'WaystoneAmountInvalid',
        );
      },
    );
  });
}
