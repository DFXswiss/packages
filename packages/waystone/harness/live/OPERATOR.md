# Operator guide: Waystone live regtest harness

> **EXPERIMENTAL. Regtest only. Localhost only.** The node of this harness enforces Waystone _demo_ rules from a patch
> (`../regtest-node`). They are not Bitcoin consensus, not interoperable with any network, and not a specification of
> Waystone. Every key is a disposable key of one browser tab, every coin is regtest money of a throwaway chain. Nothing
> listens beyond `127.0.0.1`, nothing is published or deployed, no mainnet, no shared service, no DNS name.

The harness runs the passkey wallet's Waystone path end to end on one disposable machine: the patched Bitcoin Core node
and the waystone.info explorer, Postgres, wallet-api and its sync service, front-api and the app, all built from the
experiment's branches. [`README.md`](README.md) describes the design; this guide is for running it.

## 1. Prerequisites

| Item           | Requirement                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine        | Ubuntu 24.04, disposable, root (for example a work VM); never a shared or production host                                                                                                                                                                                                                                                                                                                  |
| Size           | minimum 2 cores, 4 GiB RAM, 30 GiB disk (`agent-resources: cpus=2` in `run-live.sh`, the smallest size that works; the builds take much longer); 4 cores, 8 GiB, 60 GiB are faster, 8 cores, 16 GiB, 120 GiB recommended. The app's production build needs about 10 GB of memory: below 12 GiB RAM `up` adds an 8 GiB swap file (`/swapfile-waystone-live`)                                                |
| Node.js        | 24 or newer (`run-live.sh` refuses older)                                                                                                                                                                                                                                                                                                                                                                  |
| Docker         | for Postgres; `run-live.sh` installs `docker.io` from Ubuntu when missing and starts the daemon                                                                                                                                                                                                                                                                                                            |
| Rust           | for the explorer backend's `rust-gbt`; `up` installs it for root when `cargo` is missing (pinned rustup-init and toolchain, section 2)                                                                                                                                                                                                                                                                     |
| git, curl, ss  | installed from Ubuntu when missing (`git rsync curl iproute2 python3 util-linux`)                                                                                                                                                                                                                                                                                                                          |
| Build packages | `build-essential cmake pkgconf libevent-dev libboost-dev libssl-dev` (installed by `../regtest-node/run.sh`), `nginx-light iptables` (by `../explorer/run-explorer.sh`)                                                                                                                                                                                                                                    |
| Playwright     | the version the app's `e2e-stack/package.json` pins (1.56.0 at writing), installed without a browser download (`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`); the browser is a Chromium already on the machine (`$PLAYWRIGHT_BROWSERS_PATH`, work VMs: `/opt/playwright-browsers`, Chrome for Testing 159 in the acceptance run), only without one `npx playwright install --no-shell chromium` (bounded to 900 s) |
| Internet       | outbound during `up` only, for the source tarballs, npm and the Docker image; the services themselves talk only to loopback                                                                                                                                                                                                                                                                                |

## 2. Pinned versions and hashes

| What                                 | Pin                                                                                                                                                               |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bitcoin Core release tarball         | `bitcoin-31.3.tar.gz`, SHA-256 `f8fcd5f3dac6bde0b6de7ea3f4b3b72aa2c302d858e20830757df2201d9b3550` (checked by `run.sh`)                                           |
| Node patch                           | `waystone-experimental-v31.3.patch`, SHA-256 `f3495af1054b7187cddbaa6f21e6d3e2999a192fb8a786ff67c7d22491db0d93` (at `42c37bd`; `run.sh` rebuilds when it changes) |
| mempool/mempool                      | tag `v3.3.2`, commit `9b75f724f8002fdb78d6e6e5ba004cc75b06bf51` (checked by `run-explorer.sh`)                                                                    |
| Explorer branding patch              | `waystone-branding-v3.3.2.patch`, SHA-256 `111b2072b59798e87e9b303bdaa36ac2edb87c867f388bd62194b682e6815131`                                                      |
| Postgres                             | `postgres:16@sha256:93ae0bbaa24901043cb60b584589bc6b899e162bce714b9a78b2d4db5bbce11a` (linux/amd64 manifest of tag 16 on 2026-12-18)                              |
| rustup-init                          | 1.29.4, x86_64-unknown-linux-gnu, SHA-256 `dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13` (checked by `up`)                                    |
| Rust toolchain                       | `1.84`, as mempool v3.3.2 names it in `rust/gbt/rust-toolchain`; profile minimal, in `~/.cargo` and `~/.rustup` of root                                           |
| c8 (coverage of the harness tooling) | `10.1.3`                                                                                                                                                          |
| Branches                             | `feat/waystone-regtest-01a286a3` of DFXswiss/packages, wallet-api, front-api and app                                                                              |
| Heads                                | cloned at their current head by every `up`; the commit of each is printed by `status` and stored in `live.json` (`commits`)                                       |

Recompute a patch hash with `sha256sum packages/waystone/harness/regtest-node/waystone-experimental-v31.3.patch`.

## 3. Setup: one command

```bash
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh up
```

Run it as root from a checkout of DFXswiss/packages at the branch. Without `WAYSTONE_HARNESS=1` every command refuses to
start (exit 2). `up` first installs what is missing (Ubuntu packages, Docker, and Rust from the pinned rustup-init with
the pinned toolchain), then builds and starts, in this order:

1. `@dfx.swiss/core`, `react`, `wallet`, `waystone` of the checkout (`npm ci`, Lerna build) and their `npm pack`
   tarballs (never published);
2. the patched node (Core build about 15 min on 8 cores, about twice that on 4 and four times on 2, cached in `~/.cache/dfx-waystone-core`) and waystone.info
   (`../explorer/run-explorer.sh up`: the mempool backend and frontend, nginx), and the explorer scenario fills a fresh
   chain;
3. clones of wallet-api, front-api and app at the branch in `/var/lib/waystone-live/src` (or copies of local checkouts
   named by `WAYSTONE_WALLET_API_DIR`, `WAYSTONE_FRONT_API_DIR`, `WAYSTONE_APP_DIR`);
4. Postgres in Docker with wallet-api's group roles and per-run logins;
5. wallet-api with its migrations, the switch `waystoneRegtest` on in the harness copy of `loc.ts` only, and its sync
   service;
6. front-api with its own local backend stub;
7. the app built against the packed packages, its static server, and Playwright's Chromium;
8. `check` (listeners on loopback only), then `status`.

Override the state directory with `WAYSTONE_LIVE_DIR` (default `/var/lib/waystone-live`), the evidence directory with
`WAYSTONE_EVIDENCE_DIR` (default `~/waystone-live-evidence`), the branch with `WAYSTONE_LIVE_BRANCH`.

### Ports (all `127.0.0.1`)

| Port  | Service                                                                        | Runs as             |
| ----- | ------------------------------------------------------------------------------ | ------------------- |
| 3000  | front-api (`http://localhost:3000`, the app's API URL)                         | root                |
| 3001  | the app (`http://localhost:3001`, passkey relying party `localhost`)           | root                |
| 3100  | wallet-api                                                                     | root                |
| 3101  | sync service health                                                            | root                |
| 3104  | DFX API stand-in: front-api's local backend with CORS (`lib/dfx-api-stub.mjs`) | root                |
| 55432 | Postgres (Docker, published on loopback only)                                  | Docker              |
| 4080  | waystone.info (nginx)                                                          | `waystone-explorer` |
| 8999  | explorer backend (plus a Unix socket)                                          | `waystone-explorer` |
| 18443 | patched node RPC (cookie auth, no P2P socket, no peer)                         | `waystone-explorer` |
| 18543 | vanilla node RPC, only during the `vanilla on` case                            | `waystone-explorer` |

wallet-api and front-api run with the preload `lib/loopback-only.cjs`, which binds every TCP listener of the process to
`127.0.0.1`. The explorer's processes run as `waystone-explorer`, whose packets an iptables/ip6tables owner rule keeps
on the loopback interface.

### Time limits and heartbeats

Every long step runs with a time limit and prints `== <step>: still running after <n> s (limit <m> s)` every 60 s, so a
stall shows in the log and ends: npm installs and builds 900 s each (packages, wallet-api, front-api, app, the app's
production build, a Chromium download), the site (Core, electrs, explorer) and the node build 3600 s, the browser suite
2400 s (each case 15 min, each expectation 30 s). A step over its limit ends with `run-live.sh: <step> did not end
within <m> s`.

## 4. Health checks after startup

```bash
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh status   # URLs, node target, commits, evidence dir
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh check    # exit 0: every listener on loopback
```

`check` prints one `ok   127.0.0.1:<port>` line for each of 3000, 3001, 3100, 3101, 3104, 55432, 4080 and 18443 (and
for every other listener of the harness's processes); any `FAIL` line, or a port nothing listens on, exits 1.

| Check                        | Command                                                                                                                                                         | Expected                                              |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Patched node                 | `runuser -u waystone-explorer -- /var/lib/waystone-explorer/bin/bitcoin-cli -regtest -datadir=/var/lib/waystone-explorer/node -rpcport=18443 getblockchaininfo` | `"chain": "regtest"`, `"waystone_experimental": true` |
| No peer                      | same with `getnetworkinfo`                                                                                                                                      | `"connections": 0`                                    |
| wallet-api switch            | `curl -s http://127.0.0.1:3100/v1/wallet/config`                                                                                                                | `"features": {… "waystoneRegtest": true …}`           |
| front-api forwards to it     | `curl -s http://127.0.0.1:3000/v1/wallet/config`                                                                                                                | the same body as wallet-api's                         |
| Live routes reach wallet-api | `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/v1/wallet/waystone/regtest/live/account`                                                        | `401` (no session; with the switch off it is `403`)   |
| Sync service                 | `curl -s http://127.0.0.1:3101/health`                                                                                                                          | a JSON health answer                                  |
| Explorer API                 | `curl -s http://127.0.0.1:4080/api/blocks/tip/height`                                                                                                           | the node's height (same as `getblockcount`)           |

## 5. Reaching it

Nothing is reachable from outside the machine, by design. On a work VM, open pages with the work VM's own browser
(`workvm_browse` or a Playwright script in the VM), which reaches `localhost` directly. An operator who has SSH access to
the machine (there is none by default) may forward the three ports to their own loopback, never to another interface:

```bash
ssh -L 127.0.0.1:3000:127.0.0.1:3000 -L 127.0.0.1:3001:127.0.0.1:3001 -L 127.0.0.1:4080:127.0.0.1:4080 <host>
```

Both 3000 and 3001 are needed: the app calls its API at `http://localhost:3000`, and the passkey relying party is
`localhost` on port 3001.

## 6. Test funding

There is no public faucet: waystone.info offers none, and nothing pays coins to an anonymous caller. Coins exist only in
two ways:

- **The authenticated live faucet of the DFX wallet-api**, through the app (section 7): it needs a passkey session of
  the wallet and the account's registered live address. Without a session it answers `401` (directly and through
  front-api), without a registered address `409 WaystoneAddressMissing`, over its limits `429 WaystoneFaucetLimited`
  with `retryAfter`. Limits: 2 faucet payments per account per hour, 20 per hour over all accounts. A payment is one
  coinbase: the sync service mines one block to the live address over the node's private loopback RPC and then 100
  blocks to a burn address, so the coins are spendable at once (101 confirmations, coinbase maturity 100).
- **Harness-internal mining** for the tests only: the explorer scenario (`../regtest-node/scenario.mjs`) mines over the
  same private loopback RPC with the node's cookie, which only root and `waystone-explorer` on this machine can read.
  There is no route to it from outside the machine.

Regtest halves the block subsidy every 150 blocks (50 BTC >> ⌊height / 150⌋). The explorer scenario starts the chain at
a few hundred blocks and every faucet payment adds 101, so a faucet payment is worth less with every round and nothing
at all from height 4950 on (33 halvings of 5 000 000 000 sats). When it pays too little, reset (section 10).

- Every payment is mined alone into one block (`generateblock`) to the burn address; the fee is 1000 sats.

## 7. Browser walkthrough

1. Open `http://localhost:3001/wallet?lang=en`, choose **Log in**, then **Create a new wallet**, name it and confirm:
   the browser creates a passkey (relying party `localhost`) and the wallet desk opens.
2. **Settings** → **Waystone experiment (regtest)** (shown only while the switch is on). The page states the limits;
   the section **Live regtest wallet** is near the bottom.
3. Choose the key type (`secp521r1 only` or `Hybrid: secp256k1 and secp521r1`). Its keys exist only in this tab; another
   key type, another session or leaving the page wipes them and registers a new address.
4. The test address (`bcrt1z…`, P2MR) appears once wallet-api registered it.
5. **Get regtest coins from the faucet** (the wallet's authenticated live faucet, not a public one): the faucet row turns `Paid in block …` and the balance shows the sats.
6. **Send regtest coins**: a `bcrt1z…` destination and at least 1000 sats. The payment row goes from `Queued` to
   `Confirmed in block <height>` (or `Rejected` with the node's reason) and shows the txid and block hash.
7. **Transaction in the explorer** and **Block in the explorer** open the same tx and block on `http://127.0.0.1:4080/`.
8. If the node cannot be reached, the section says so and offers **Try again**; queued payments stay queued.

## 8. Node and explorer

```bash
CLI="runuser -u waystone-explorer -- /var/lib/waystone-explorer/bin/bitcoin-cli -regtest -datadir=/var/lib/waystone-explorer/node -rpcport=18443"
$CLI getblockcount
$CLI getblock "$($CLI getbestblockhash)" 2
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh node stop     # or start (same flags as run-explorer.sh)
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh sync stop     # or start
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh switch off    # or on; restarts wallet-api and sync
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh vanilla on    # or off; relay to an unpatched node
```

waystone.info: `http://127.0.0.1:4080/` (blocks, `/tx/<txid>`, `/block/<hash>`); its API under `/api/`
(`/api/blocks`, `/api/block/<hash>`, `/api/block/<hash>/txids`, `/api/tx/<txid>`, `/api/blocks/tip/height`).

## 9. Logs

| Source                  | Path                                                                                |
| ----------------------- | ----------------------------------------------------------------------------------- |
| wallet-api              | `/var/lib/waystone-live/logs/wallet-api.log`                                        |
| sync service            | `/var/lib/waystone-live/logs/wallet-sync.log`                                       |
| front-api and its stub  | `/var/lib/waystone-live/logs/front-api.log`                                         |
| app static server       | `/var/lib/waystone-live/logs/app.log`                                               |
| Postgres                | `docker logs waystone-live-db`                                                      |
| patched node            | `/var/lib/waystone-explorer/node/regtest/debug.log`                                 |
| explorer backend, nginx | `/var/lib/waystone-explorer/run/backend.log`, `nginx-access.log`, `nginx-error.log` |
| explorer scenario       | `/var/lib/waystone-explorer/run/evidence.json`                                      |

`test` copies the service logs and the scenario evidence into the evidence directory.

## 10. Reset and teardown

```bash
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh down   # teardown
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh up     # reset = down, then up: a fresh chain
```

`down` stops the app, front-api, the sync service and wallet-api (process groups), stops and deletes the vanilla node,
removes the Postgres container, runs `../explorer/run-explorer.sh down` (stops nginx, the explorer backend and the
patched node, removes the iptables/ip6tables owner rule, deletes `/var/lib/waystone-explorer`), and deletes
`/var/lib/waystone-live` with the clones, the per-run credentials and the packed tarballs. It keeps the evidence
directory, the Core build cache (`~/.cache/dfx-waystone-core`; delete it by hand to rebuild from the tarball) and a
Rust installed by `up` (`~/.cargo`, `~/.rustup`; remove it with `rustup self uninstall -y`) and a swap file `up` added
(`swapoff /swapfile-waystone-live && rm /swapfile-waystone-live`). The
system user `waystone-explorer` stays.

## 11. Contract test and integration suite (`contract`, `test`)

```bash
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh up --services-only   # lighter: no explorer, front-api, app
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh contract            # minutes, no browser
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh test                # contract first, then the browser
```

`contract` runs `contract.mjs`: the packed `@dfx.swiss/core` and `@dfx.swiss/wallet` against the real wallet-api, sync
service, Postgres and patched node, per key type (README.md, "Contract test"); it registers two accounts with a software
passkey and takes two faucet payments of each (four of the 20 per hour; the e2e suite takes two more). Its report is `contract.junit.xml` in the evidence directory. `test`
stops when the contract test fails.

Two passkey wallets in two browser contexts; the cases (README.md, "The spec"): `anonymous-funding-refused`,
`receive-and-faucet`,
`tampered-signature`, `confirmed-payment`, `replay-submit`, `double-spend-lock`, `node-outage`, `vanilla-node-503`,
`switch-off`, `faucet-limit`. The command prints one `PASS`/`FAIL` line per case and exits non-zero unless all passed.

Evidence directory (`WAYSTONE_EVIDENCE_DIR`, default `~/waystone-live-evidence`):

| File                                                            | Content                                                                                                                                                    |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `live.json`                                                     | label, commits, key type, amount, per case its facts (txid, blockHash, height, status, code, reason, screenshots) and `passed`; rewritten after every case |
| `01-receive-address.png` … `12-….png`                           | the screens of each step; `<case>-failure.png` for a failed case                                                                                           |
| `playwright-report.json`, `playwright-output/`                  | Playwright's report, traces of failed cases                                                                                                                |
| `wallet-api.log`, `wallet-sync.log`, `front-api.log`, `app.log` | the service logs of the run                                                                                                                                |
| `explorer-scenario.json`                                        | the evidence of the explorer's scenario that filled the chain                                                                                              |

The harness's own tooling has its tests in `test/run.sh` (node:test under c8, 100 % without exclusions).

## 12. Explorer snapshot

```bash
node packages/waystone/harness/explorer-snapshot/capture.mjs --evidence ~/waystone-live-evidence/live.json
```

reads only the loopback explorer API and writes `harness/explorer-snapshot/data.json` and `index.html` (the blocks of
the live run marked). On a Mac, open `index.html` from disk, or serve it on loopback only:

```bash
cd packages/waystone/harness/explorer-snapshot && python3 -m http.server --bind 127.0.0.1 8080   # http://127.0.0.1:8080/
```

The page makes no request at all (inline data under a hash-only Content-Security-Policy, `default-src 'none'`), and is
labelled SNAPSHOT and EXPERIMENTAL.

## 13. Measurements

To be filled from the real runs.

| Measurement                                      | Value |
| ------------------------------------------------ | ----- |
| Machine (cores / RAM / disk)                     | _TBD_ |
| `up` total duration (cold, Core not cached)      | _TBD_ |
| `up` duration with Core cached                   | _TBD_ |
| Core build duration                              | _TBD_ |
| Explorer build duration                          | _TBD_ |
| App build duration                               | _TBD_ |
| `test` duration                                  | _TBD_ |
| Chain height after `up` / after `test`           | _TBD_ |
| Faucet: request to `Paid` (s)                    | _TBD_ |
| Payment: submit to `Confirmed` (s)               | _TBD_ |
| Tampered payment: submit to `Rejected` (s)       | _TBD_ |
| Node outage: restart to `Confirmed` (s)          | _TBD_ |
| Signature / witness size per key type (bytes)    | _TBD_ |
| Heads run (packages, wallet-api, front-api, app) | _TBD_ |
| Peak RAM, disk used                              | _TBD_ |
| Tooling tests: cases, coverage                   | _TBD_ |
| Integration suite: cases passed                  | _TBD_ |

## 14. Residual gaps

- Node.js is taken as installed (only its major version is checked). The Postgres digest is the linux/amd64 image of
  `postgres:16` (the harness targets x86_64 machines); Docker pulls it over the internet during `up`.
- A `cargo` already on the `PATH` without rustup is used as it is (its version is not checked).
- The harness clones the branch heads current at `up`; a run is reproducible only through the commits it records.
- The sync service runs without electrs and without Bitcoin chains (`SYNC_BITCOIN_BLOCKCHAINS` empty): the wallet desk's
  ordinary Bitcoin balance is not synced; only the Waystone live path is.
- front-api answers the DFX API paths from its local stub, so DFX account functions of the app are not exercised.
- The spec relies on the names in `lib/contract.mjs`; a renamed `data-testid`, route or error code of the app or
  wallet-api fails the run until the contract is updated.
- The spec type-checks only inside the app checkout; it is not type-checked in this repository.
- The vanilla-node case shows the refusal of an unpatched node; a node of another chain is refused by the same check
  (`chain` not `regtest`) but is not started by the harness.
- The mempool frontend may truncate long ids visually; the spec checks ids through the explorer API and the page text.
- Rules are a demo of the patch only: nothing here says anything about Bitcoin consensus or the final Waystone design.
