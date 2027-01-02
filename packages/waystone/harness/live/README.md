# EXPERIMENTAL Waystone live end-to-end harness (opt-in, localhost only)

**The published Waystone BIP drafts, not active on Bitcoin; the coins have no value.** This harness runs the whole Waystone regtest experiment on real services
with a real browser on one disposable machine, and records what it proves. Synthetic keys and regtest coins only;
nothing is published, deployed or exposed beyond `127.0.0.1`.

Operators: see [`OPERATOR.md`](OPERATOR.md) for prerequisites, pinned versions, health checks, the browser walkthrough,
logs, reset and teardown.

## Path under test

The app's passkey wallet → `/wallet/waystone`, its live section (only while wallet-api's switch `waystoneRegtest` is on)
→ `WaystoneLiveWallet` of `@dfx.swiss/wallet` (disposable keys on the device only) → front-api (forwards `/v1/wallet/*`
to `WALLET_API_URL`) → wallet-api `POST /v1/wallet/waystone/regtest/live/{address,faucet,prepare,submit}` and
`GET …/live/account` → the sync service, which relays to the patched node only through `generateblock` → the patched
node and the site of [waystoneinfo/waystone.info](https://github.com/waystoneinfo/waystone.info/blob/develop/harness/site/README.md).

That repository holds the network's own code and defines the Waystone standard
(<https://waystone.info/standard/>); there is no copy of the code here. [`waystone-info.sh`](waystone-info.sh) fetches
the commit that `src/__tests__/fixtures/waystone.info/manifest.json` names, or copies the local checkout in
`WAYSTONE_INFO_DIR`, which must be outside the state directory's own checkout. A failed fetch keeps the checkout before.
Below, `run-site.sh` is `harness/site/run-site.sh` of that checkout.

The parts are this checkout of DFXswiss/packages and `develop` of DFXswiss/wallet-api, front-api and app
(`WAYSTONE_LIVE_BRANCH` names another branch that all three have). Every request and answer of the live path names the
rules version of the [standard](https://waystone.info/standard/) (`rulesVersion`).

## Run (root on a disposable Ubuntu machine, for example a work VM; Node.js 24)

```bash
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh up      # build and start everything
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh test    # the spec, evidence and summary
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh down    # stop and delete everything
```

`up` does, in this order:

1. `npm ci` and the build of `@dfx.swiss/core`, `react`, `wallet` and `waystone` of this checkout, then `npm pack` of
   the four into the state directory (never published);
2. the checkout of waystone.info, then `run-site.sh up` with `WAYSTONE_BLOCK_INTERVAL_S=0` (no block producer during the tests) and
   `WAYSTONE_SYNC_USER=root` (patched node `-waystoneexperimental=1` on `127.0.0.1:18443`, waystone.info on
   `127.0.0.1:4080`, electrs, explorer backend, status service, each as its own system user behind the site's
   loopback-only firewall rules); the site's `node-target` (`18443 <path of the walletsync login>`) becomes the sync
   service's node login, never the node's own cookie;
3. clones wallet-api, front-api and the app at the branch (or copies a local checkout named by `WAYSTONE_WALLET_API_DIR`,
   `WAYSTONE_FRONT_API_DIR`, `WAYSTONE_APP_DIR`) into the state directory; the commit of each is part of the evidence;
4. Postgres 16 in Docker (pinned by digest), published on `127.0.0.1:55432` only, with wallet-api's two group roles and one login each;
5. wallet-api (`ENVIRONMENT=loc`) with the switch `waystoneRegtest` turned on **in the harness copy of
   `src/config/environments/loc.ts` only** (never committed), its migrations, the API on `127.0.0.1:3100` and the sync
   service (health `127.0.0.1:3101`), both with `WAYSTONE_REGTEST_NODE_RPC_PORT`, `WAYSTONE_REGTEST_NODE_COOKIE_PATH`
   (always the least-privilege `walletsync` login, never the node's cookie: the site's, or for `--services-only` and the
   vanilla node one the harness creates the same way; `check` proves `403` for `stop` and `sendtoaddress`)
   and `WAYSTONE_REGTEST_EXPLORER_URL=http://127.0.0.1:4080/`; wallet-api listens on all interfaces by itself, so it
   and front-api run with the preload [`lib/loopback-only.cjs`](lib/loopback-only.cjs), which binds every TCP
   listener of the process to `127.0.0.1`;
6. front-api `scripts/start-local.js` on `127.0.0.1:3000` with `WALLET_API_URL` the local wallet-api and `BACKEND_URL`
   empty, so front-api answers the DFX API paths from its own local stub (`127.0.0.1:3104`);
7. the app with the four packed packages installed into its harness copy (`npm install --no-save`), built as the app's
   e2e frontend image builds it (API `http://localhost:3000`, the tests' switch set), served by
   [`lib/static-server.mjs`](lib/static-server.mjs) on `127.0.0.1:3001` (the loc relying party `localhost` of the
   passkey wallet), and Playwright with Chromium of the app's `e2e-stack`;
8. the site's own smoke against the running front-api (`run-site.sh smoke` with `WAYSTONE_REQUIRE_FRONT_API=1`; again
   with `run-live.sh site-smoke`), evidence in `site-smoke/` of the evidence directory;
9. `check`: every listener of these ports and processes is on loopback (`ss -ltnpH` through
   [`lib/listeners.mjs`](lib/listeners.mjs)), and no TCP or UDP socket of nginx, bitcoind, electrs, node, postgres or
   Chromium on the whole machine is outside loopback, whoever runs it (`ss -tulnpH`, `--machine`; other programs are
   listed as info).

The per-run database passwords and session secret are random, stay in `<state>/run/env` (mode 0600) and are never
printed. State: `WAYSTONE_LIVE_DIR` (default `/var/lib/waystone-live`), marked by `up` with the file
`.created-by-run-live`; a directory without that file is never used, changed or deleted. `down` stops every process, removes the
database container, runs `run-site.sh down` and deletes the state directory; the evidence directory
stays. The build cache of the patched node (`WAYSTONE_CORE_DIR`, see its [README](https://github.com/waystoneinfo/waystone.info/blob/develop/harness/regtest-node/README.md)) stays as well.

## Contract test

```bash
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh up --services-only   # node, Postgres, wallet-api, sync
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh contract
```

[`contract.mjs`](contract.mjs) (node:test) checks the request/response contract of the live path between the packed
`@dfx.swiss/core` (`WalletApi`) and `@dfx.swiss/wallet` (`WaystoneLiveWallet`) of this branch and the real wallet-api of
its branch (live routes, Postgres, the sync service, the patched node), without app or browser, so that a drift such as
a missing field of an answer fails in minutes. First, there is no anonymous funding: the live faucet answers `401`
without a session (the packed `WalletApi` without a token) and with a forged bearer or basic credential, at wallet-api
and, with the full stack, through front-api. Accounts are registered through wallet-api's real passkey ceremony with a
software passkey ([`lib/soft-passkey.mjs`](lib/soft-passkey.mjs): P-256, attestation `none`, origin
`http://localhost:3001`). For the one key type, that of the wallet profile of the
[standard](https://waystone.info/standard/): `address()` answers exactly the address, scriptPubKey and key type the
client computed; faucet to `paid`; every field and type of the account answer ([`lib/account-shape.mjs`](lib/account-shape.mjs));
a payment whose tampered copy wallet-api refuses first (`400 WaystoneWitnessInvalid` → `waystone-live-submit-refused`)
to `confirmed` with txid and block hash; requests of an earlier rules generation (`503 WaystoneNodeUnavailable`) and its
key types (`400 WaystoneKeyTypeRetired`), which change nothing; and the mapping of the real server's refusals by `WaystoneLiveWallet`:
`WaystoneAddressMissing` (faucet before the address) → `waystone-live-no-address`, `WaystoneDestinationInvalid` →
`waystone-live-destination-invalid`, `WaystoneAmountInvalid` below 1000 and above the maximum →
`waystone-live-amount-invalid`, `WaystonePrepareNotFound` → `waystone-live-prepare-expired`, a replayed submit `409
WaystonePrepareUsed` with no second payment in the account, `409 WaystoneUtxoLocked` → `waystone-live-utxo-locked`, the third
faucet request `429 WaystoneFaucetLimited` with `retryAfter` → `waystone-faucet-limited`. With the full stack (`up`) one
case runs through front-api. `up --services-only` skips front-api, the app and the explorer: it starts the patched node
alone, as the explorer would (same user, firewall rule, data directory and flags). `test` runs the contract test first
and starts the browser suite only when it passed. Its report: `contract.junit.xml` in the evidence directory.

## The spec

**It does not run against the present app.** The app replaced its live section (`waystone-live-*`) by the Waystone row of
the wallet, and the spec still drives the former section: `test` runs the contract test, then the browser suite fails at
its first look at that section. The app covers its own Waystone path in `e2e-stack/specs/`. The spec follows the contract
of the present rules version and needs only the new names of the UI in `lib/contract.mjs` and the steps around them.

`test` copies [`waystone-live.spec.ts`](waystone-live.spec.ts), its configuration and `lib/` into the harness copy of
the app as `e2e-stack/waystone-live/` and runs it with the app's own Playwright, so that it imports the app's passkey
fixtures (`installPrfAuthenticator`, `openWallet`, `registerWallet`, `loginWallet` of
`e2e-stack/specs/fixtures/passkey-wallet.ts`: the Chromium virtual authenticator with PRF and the real registration)
from that checkout instead of copying them. Two browser contexts each register their own passkey wallet: wallet A gets
the faucet and makes the payments, wallet B is the second own P2MR address they go to (the live wallet has one address
per account). The cases run in this order:

| Case                        | What it proves                                                                                                                                                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `anonymous-funding-refused` | no public faucet: the live faucet without a session and with a forged bearer answers `401`, at wallet-api and through front-api; A's fresh passkey session without a registered address gets `409 WaystoneAddressMissing`                  |
| `receive-and-faucet`        | two new passkey wallets, the live section reached through Settings, P2MR receive addresses, A's faucet request `paid` and A's balance                                                                                                      |
| `tampered-signature`        | A's submit is intercepted in the browser and one signature byte flipped ([`lib/tamper.mjs`](lib/tamper.mjs)); wallet-api checks the witness and answers `400 WaystoneWitnessInvalid`, so it never reaches the node                         |
| `confirmed-payment`         | A pays B: the row is `confirmed`; txid, block hash and height from the UI equal the explorer API's (`/api/tx/:txid`, `/api/block/:hash`, `/txids`); the app's explorer links open the tx and block pages; B's balance shows the coins      |
| `replay-submit`             | the submit of the confirmed payment sent again: `409 WaystonePrepareUsed`                                                                                                                                                                  |
| `double-spend-lock`         | while A's prepared payment's submit is held, a prepare that needs every coin of the account: `409 WaystoneUtxoLocked`; then the held payment confirms                                                                                      |
| `node-outage`               | `sync stop`, a payment is submitted (`queued`), `node stop`, `sync start`: the section shows the node as unavailable and the payment stays `queued` for 20 s; `node start`: it confirms                                                    |
| `vanilla-node-503`          | `vanilla on` (the same binary with `-waystoneexperimental=0` on `127.0.0.1:18543`; wallet-api and the sync service restarted against it): `503 WaystoneNodeUnavailable`, the section shows the node as unavailable; `vanilla off` restores |
| `switch-off`                | `switch off` sets the switch in the built `loc.js` of the harness copy and restarts: `403 WalletFeatureDisabled` on the live routes, no settings entry, no live section; `switch on` restores                                              |
| `faucet-limit`              | further faucet calls of A end with `429 WaystoneFaucetLimited` and its `retryAfter`                                                                                                                                                        |

Evidence goes to `WAYSTONE_EVIDENCE_DIR` (default `~/waystone-live-evidence`): `live.json` (rewritten after every
case: txids, block hashes, heights, statuses, codes, reasons, commits), screenshots of each step, the Playwright report,
the service logs, the site's logs and the tail of the node's `debug.log` (`site-logs/`); `test` prints a summary and exits non-zero unless every case
passed. `WAYSTONE_LIVE_AMOUNT_SATS` (default `100000`) chooses the payment.

## Contract

The spec relies only on the names in [`lib/contract.mjs`](lib/contract.mjs), taken from the code of the branch: the five
live routes (`submit` answers `paymentId` and `txid`), the ports, wallet-api's highest fee of 12 685 sats (one input 1670), the answers of the
negative cases (status and `code`) and the `data-testid`s of the app's former live section:
`waystone-live` (the section),
`waystone-live-address`, `waystone-live-balance` ("… sats"), `waystone-live-faucet`, the rows
`waystone-live-faucet-request` and `waystone-live-payment` (`data-id` the id, `data-status`; inside `-status` with
"Confirmed in block <height>", `-txid`, `-block-hash`, `-reason`, `-tx-link`, `-block-link`),
`waystone-live-destination`, `waystone-live-amount`, `waystone-live-send` and `waystone-live-node-unavailable`. A change
of the app or of wallet-api is one change in that file.

## Tests of the harness itself

```bash
npx lerna run build --scope @dfx.swiss/waystone   # the tamper and contract tests use the package's dist
bash packages/waystone/harness/live/test/run.sh
```

`node:test` under c8 (pinned): 100 % statements, branches, functions and lines of every file of `lib/`, without any
exclusion. c8 measures every Node process of the run, so the CLI entry points count through the processes the tests
start (the static server ends normally on SIGTERM for that). `run-live.sh` is checked by
`shellcheck` and by `test/run-live.test.mjs` (opt-in, usage, ports against the contract, node flags against
the site's `run-site.sh`, for which `run.sh` fetches waystone.info as `up` does); its service commands run only in the harness itself, and the spec only against the running stack.
`test/run.sh` fetches the pinned waystone.info checkout and installs its dependencies, so it is the one test runner of
this package that needs the network for its subject (`npx` may load the pinned c8 for any harness runner), while the
package's comparison tests (`src/__tests__/waystone-info.test.ts`) are offline.
