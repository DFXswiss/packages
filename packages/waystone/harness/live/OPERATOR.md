# Operator guide: Waystone live regtest harness

> **EXPERIMENTAL. Regtest only. Localhost only.** The node of this harness enforces the published Waystone BIP drafts
> through the patch of [waystoneinfo/waystone.info](https://waystone.info/standard/). They are not active on Bitcoin and may still change; the coins have no value. Every key is a disposable key of one browser tab, every coin is regtest money of a throwaway chain. Nothing
> listens beyond `127.0.0.1`, nothing is published or deployed, no mainnet, no shared service, no DNS name.

The harness runs the passkey wallet's Waystone path end to end on one disposable machine: the patched Bitcoin Core node
and the waystone.info explorer, Postgres, wallet-api and its sync service, front-api and the app, built from
`develop` (or `WAYSTONE_LIVE_BRANCH`); the node and the site come from waystoneinfo/waystone.info at the commit this package
pins. [`README.md`](README.md) describes the design; this guide is for running it.

## 1. Prerequisites

| Item           | Requirement                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine        | Ubuntu 24.04, disposable, root (for example a work VM); never a shared or production host                                                                                                                                                                                                                                                                                                                  |
| Size           | minimum 2 cores, 4 GiB RAM, 30 GiB disk (`agent-resources: cpus=2` in `run-live.sh`, the smallest size that works; the builds take much longer); 4 cores, 8 GiB, 60 GiB are faster, 8 cores, 16 GiB, 120 GiB recommended. The app's production build needs about 10 GB of memory: below 12 GiB RAM `up` adds an 8 GiB swap file (`/swapfile-waystone-live`)                                                |
| Node.js        | 24 or newer (`run-live.sh` refuses older)                                                                                                                                                                                                                                                                                                                                                                  |
| Docker         | for Postgres; `run-live.sh` installs `docker.io` from Ubuntu when missing and starts the daemon                                                                                                                                                                                                                                                                                                            |
| Rust           | for the explorer backend's `rust-gbt`; `up` installs it for root when `cargo` is missing (pinned rustup-init and toolchain, section 2)                                                                                                                                                                                                                                                                     |
| git, curl, ss  | installed from Ubuntu when missing (`git rsync curl iproute2 python3 util-linux`)                                                                                                                                                                                                                                                                                                                          |
| Build packages | `build-essential cmake pkgconf libevent-dev libboost-dev libssl-dev` (installed by `run.sh` of the node), `nginx-light iptables clang` (by `run-site.sh`)                                                                                                                                                                                                                                                  |
| Playwright     | the version the app's `e2e-stack/package.json` pins (1.56.0 at writing), installed without a browser download (`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`); the browser is a Chromium already on the machine (`$PLAYWRIGHT_BROWSERS_PATH`, work VMs: `/opt/playwright-browsers`, Chrome for Testing 159 in the acceptance run), only without one `npx playwright install --no-shell chromium` (bounded to 900 s) |
| Internet       | outbound during `up` only, for the source tarballs, npm and the Docker image; the services themselves talk only to loopback                                                                                                                                                                                                                                                                                |

## 2. Pinned versions and hashes

| What                                 | Pin                                                                                                                                                                                                                                                                   |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node, explorer and site              | the commit of waystoneinfo/waystone.info in `src/__tests__/fixtures/waystone.info/manifest.json`; that commit pins Bitcoin Core, the node patch, mempool and electrs, and its scripts check them                                                                      |
| Postgres                             | `postgres:16@sha256:93ae0bbaa24901043cb60b584589bc6b899e162bce714b9a78b2d4db5bbce11a` (linux/amd64 manifest of tag 16 on 2026-12-18); on arm64 `postgres:16@sha256:7229cf5d4a92515ec73652a78deff3f5de4ee54d2b7f304c38a8805fb9b7f579` (linux/arm64/v8 of the same tag) |
| rustup-init                          | 1.29.4, x86_64-unknown-linux-gnu, SHA-256 `dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13`; aarch64-unknown-linux-gnu, SHA-256 `62688ed6e38d7331725d3d7d6029811188350be85d74f07f6edf22929a8a9125` (checked by `up`)                                 |
| Rust toolchain                       | `1.84`, as mempool v3.3.2 names it in `rust/gbt/rust-toolchain`; profile minimal, in `~/.cargo` and `~/.rustup` of root                                                                                                                                               |
| c8 (coverage of the harness tooling) | `10.1.3`                                                                                                                                                                                                                                                              |
| Branches                             | `develop` of DFXswiss/wallet-api, front-api and app, or `WAYSTONE_LIVE_BRANCH`                                                                                                                                                                                        |
| Heads                                | cloned at their current head by every `up`; the commit of each is printed by `status` and stored in `live.json` (`commits`)                                                                                                                                           |

## 3. Setup: one command

```bash
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh up
```

Run it as root from a checkout of DFXswiss/packages. Without `WAYSTONE_HARNESS=1` every command refuses to
start (exit 2). `up` first installs what is missing (Ubuntu packages, Docker, and Rust from the pinned rustup-init with
the pinned toolchain), then builds and starts, in this order:

1. `@dfx.swiss/core`, `react`, `wallet`, `waystone` of the checkout (`npm ci`, Lerna build) and their `npm pack`
   tarballs (never published);
2. the patched node (Core build about 15 min on 8 cores, about twice that on 4 and four times on 2, cached in `~/.cache/dfx-waystone-core`) and waystone.info
   (`harness/site/run-site.sh up` of the waystone.info checkout: electrs, the mempool backend and frontend, nginx, the status service and the block
   producer, each as its own system user), and the site fills a fresh chain. `run-live.sh` runs the site with
   `WAYSTONE_BLOCK_INTERVAL_S=0` (no block producer, so the tests see only their own blocks; set it to override) and
   `WAYSTONE_SYNC_USER=root`. The site writes `/var/lib/waystone-site/node-target` (`18443 <path of the walletsync login>`); `run-live.sh` copies it, and the sync service reads the node through that login only, never the node's
   cookie;
3. clones of wallet-api, front-api and app in `/var/lib/waystone-live/src` (or copies of local checkouts
   named by `WAYSTONE_WALLET_API_DIR`, `WAYSTONE_FRONT_API_DIR`, `WAYSTONE_APP_DIR`), next to the checkout of
   waystone.info (or a copy of `WAYSTONE_INFO_DIR`);
4. Postgres in Docker with wallet-api's group roles and per-run logins;
5. wallet-api with its migrations, the switch `waystoneRegtest` on in the harness copy of `loc.ts` only, and its sync
   service;
6. front-api with its own local backend stub;
7. the app built against the packed packages, its static server, and Playwright's Chromium;
8. the site's own smoke against the running front-api (`run-live.sh site-smoke`: `run-site.sh smoke` with
   `WAYSTONE_REQUIRE_FRONT_API=1`, evidence in `<evidence>/site-smoke`);
9. `check` (listeners on loopback only), then `status`.

Override the state directory with `WAYSTONE_LIVE_DIR` (default `/var/lib/waystone-live`), the evidence directory with
`WAYSTONE_EVIDENCE_DIR` (default `~/waystone-live-evidence`), the branch with `WAYSTONE_LIVE_BRANCH`.

### Ports (all `127.0.0.1`)

| Port              | Service                                                                        | Runs as             |
| ----------------- | ------------------------------------------------------------------------------ | ------------------- |
| 3000              | front-api (`http://localhost:3000`, the app's API URL)                         | root                |
| 3001              | the app (`http://localhost:3001`, passkey relying party `localhost`)           | root                |
| 3100              | wallet-api                                                                     | root                |
| 3101              | sync service health                                                            | root                |
| 3104              | DFX API stand-in: front-api's local backend with CORS (`lib/dfx-api-stub.mjs`) | root                |
| 55432             | Postgres (Docker, published on loopback only)                                  | Docker              |
| 4080              | waystone.info (nginx)                                                          | `waystone-web`      |
| 8999              | explorer backend                                                               | `waystone-mempool`  |
| 3003, 60401, 4224 | electrs: Esplora REST, Electrum RPC (not proxied), monitoring                  | `waystone-electrs`  |
| 4082              | block producer health (stopped while `WAYSTONE_BLOCK_INTERVAL_S=0`)            | `waystone-producer` |
| 4083              | site status service                                                            | `waystone-site`     |
| 18443             | patched node RPC (one login per service; the sync's is `walletsync`)           | `waystone-explorer` |
| 18444             | patched node P2P, bound to 127.0.0.1, no peer                                  | `waystone-explorer` |
| 18543             | vanilla node RPC, only during the `vanilla on` case                            | `waystone-explorer` |
| 18643             | the site smoke's second node, only while it runs                               | `waystone-explorer` |

wallet-api and front-api run with the preload `lib/loopback-only.cjs`, which binds every TCP listener of the process to
`127.0.0.1`. The site runs each process as its own system user, six in all: `waystone-explorer` (the node),
`waystone-electrs`, `waystone-mempool` (explorer backend), `waystone-web` (nginx), `waystone-site` (status service) and
`waystone-producer` (block producer); an iptables/ip6tables owner rule keeps their packets on the loopback interface.
Only the node's user and root read the node's own cookie (full rights; the node controls of the harness and the site use
it). wallet-api and the sync service never get it: at every start and restart they read the `walletsync` login, an
rpcauth user limited by `rpcwhitelist` to exactly wallet-api's eight RPC methods (`getblockchaininfo`, `getblockcount`,
`getblockhash`, `getblock`, `generatetoaddress`, `generateblock`, `scantxoutset`, `getrawtransaction`), new per `up`,
0600 of root (the user the sync runs as). With the site it is the site's (`/var/lib/waystone-site/walletsync/.cookie`,
named by the site's `node-target`; `up` fails without it); for `up --services-only` and for the vanilla node the harness
creates the same login itself (`/var/lib/waystone-live/walletsync/.cookie`, `/var/lib/waystone-live/vanilla-login/.cookie`;
only its hash goes into that node's `bitcoin.conf`). `check`, the start of `test` and every `vanilla on|off` prove it on
the running node: an allowed method answers, `stop` and `sendtoaddress` are refused with `403`
(`<evidence>/walletsync-login.txt`).

### Time limits and heartbeats

Every long step runs with a time limit and prints `== <step>: still running after <n> s (limit <m> s)` every 60 s, so a
stall shows in the log and ends: npm installs and builds 900 s each (packages, wallet-api, front-api, app, the app's
production build, a Chromium download), the site (Core, electrs, explorer) 10 800 s (3 h) and the services-only node build 7200 s (2 h), long enough
for a cold build on the smallest size of 2 cores (with warm build caches both end within minutes), the browser suite
2400 s (each case 15 min, each expectation 30 s). A step over its limit ends with `run-live.sh: <step> did not end
within <m> s`.

## 4. Health checks after startup

```bash
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh status   # URLs, node target, commits, evidence dir
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh check    # exit 0: every listener on loopback
```

`check` prints one `ok   127.0.0.1:<port>` line for each of 3000, 3001, 3100, 3101, 3104, 55432, 4080 and 18443 (and
for every other listener of the harness's processes), then every TCP listener and UDP socket of the whole machine
(`ss -tulnpH`, IPv4 and IPv6): `ok`/`FAIL` for each socket of nginx, bitcoind, electrs, node, postgres (and
docker-proxy) and Chromium, whoever runs it (so also a distro service such as nginx's default site on `0.0.0.0:80`),
`info` for everything else (sshd, the platform's guest agent, the resolver); then the proof of the sync's
least-privilege node login (section 3). Any `FAIL` line, or a port nothing listens on, exits 1.

| Check                        | Command                                                                                                                                                         | Expected                                                                                                                    |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Patched node                 | `runuser -u waystone-explorer -- /var/lib/waystone-explorer/bin/bitcoin-cli -regtest -datadir=/var/lib/waystone-explorer/node -rpcport=18443 getblockchaininfo` | `"chain": "regtest"` and, as `waystone_rules_version`, the rules version of the [standard](https://waystone.info/standard/) |
| No peer                      | same with `getnetworkinfo`                                                                                                                                      | `"connections": 0`                                                                                                          |
| wallet-api switch            | `curl -s http://127.0.0.1:3100/v1/wallet/config`                                                                                                                | `"features": {… "waystoneRegtest": true …}`                                                                                 |
| front-api forwards to it     | `curl -s http://127.0.0.1:3000/v1/wallet/config`                                                                                                                | the same body as wallet-api's                                                                                               |
| Live routes reach wallet-api | `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/v1/wallet/waystone/regtest/live/account`                                                        | `401` (no session; with the switch off it is `403`)                                                                         |
| Sync service                 | `curl -s http://127.0.0.1:3101/health`                                                                                                                          | a JSON health answer                                                                                                        |
| Explorer API                 | `curl -s http://127.0.0.1:4080/api/blocks/tip/height`                                                                                                           | the node's height (same as `getblockcount`)                                                                                 |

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
  coinbase: the sync service mines one block to the live address over the node's private loopback RPC (with its
  `walletsync` login, section 3) and then 100
  blocks to a burn address, so the coins are spendable at once.
- **Harness-internal mining** for the tests only: the site's chain fill mines over the same private loopback RPC with
  the node's cookie, which only root and `waystone-explorer` on this machine can read; its block producer is off during
  the harness's runs (`WAYSTONE_BLOCK_INTERVAL_S=0`), so the site smoke mines the blocks its checks wait for itself,
  and the tests mine through the faucet and payment paths only.
  There is no route to it from outside the machine.

A run is far too short to reach a halving, so every faucet payment is worth the initial block subsidy of the
[standard](https://waystone.info/standard/).

- Every payment is mined alone into one block (`generateblock`) to the burn address; the fee is 1 sat/vB of the signed
  size (1670 sats for one input).

## 7. Browser walkthrough

These are the steps of the app's former live section; the present app shows Waystone as a row of the wallet instead
(README.md, "The spec").

1. Open `http://localhost:3001/wallet?lang=en`, choose **Log in**, then **Create a new wallet**, name it and confirm:
   the browser creates a passkey (relying party `localhost`) and the wallet desk opens.
2. **Settings** → **Waystone experiment (regtest)** (shown only while the switch is on). The page states the limits;
   the section **Live regtest wallet** is near the bottom.
3. The keys (one of each scheme of the wallet profile, [standard](https://waystone.info/standard/)) exist only in this tab; another session or leaving the page
   wipes them and registers a new address.
4. The test address (P2MR) appears once wallet-api registered it.
5. **Get regtest coins from the faucet** (the wallet's authenticated live faucet, not a public one): the faucet row turns `Paid in block …` and the balance shows the sats.
6. **Send regtest coins**: a P2MR address of the test network as destination and at least 1000 sats. The payment row goes from `Queued` to
   `Confirmed in block <height>` (or `Rejected` with the node's reason) and shows the txid and block hash.
7. **Transaction in the explorer** and **Block in the explorer** open the same tx and block on `http://127.0.0.1:4080/`.
8. If the node cannot be reached, the section says so and offers **Try again**; queued payments stay queued.

## 8. Node and explorer

```bash
CLI="runuser -u waystone-explorer -- /var/lib/waystone-explorer/bin/bitcoin-cli -regtest -datadir=/var/lib/waystone-explorer/node -rpcport=18443"
$CLI getblockcount
$CLI getblock "$($CLI getbestblockhash)" 2
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh node stop     # or start (same flags as run-site.sh)
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh sync stop     # or start
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh switch off    # or on; restarts wallet-api and sync
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh vanilla on    # or off; relay to an unpatched node
```

Put nothing into `/var/lib/waystone-explorer/node/regtest`, and let no RPC such as `dumptxoutset` write there: the patched
node refuses to start with a file or directory in it that it does not create itself ([its README](https://github.com/waystoneinfo/waystone.info/blob/develop/harness/regtest-node/README.md), "Data
directory").

waystone.info: `http://127.0.0.1:4080/` (blocks, `/tx/<txid>`, `/block/<hash>`); its API under `/api/`
(`/api/blocks`, `/api/block/<hash>`, `/api/block/<hash>/txids`, `/api/tx/<txid>`, `/api/blocks/tip/height`).

## 9. Logs

| Source                                                    | Path                                                                                        |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| wallet-api                                                | `/var/lib/waystone-live/logs/wallet-api.log`                                                |
| sync service                                              | `/var/lib/waystone-live/logs/wallet-sync.log`                                               |
| front-api and its stub                                    | `/var/lib/waystone-live/logs/front-api.log`                                                 |
| app static server                                         | `/var/lib/waystone-live/logs/app.log`                                                       |
| Postgres                                                  | `docker logs waystone-live-db`                                                              |
| patched node                                              | `/var/lib/waystone-explorer/node/regtest/debug.log`                                         |
| electrs, explorer backend, block producer, status service | `/var/lib/waystone-explorer/logs/` (one `.log` each; `run-site.sh logs` prints their tails) |
| nginx                                                     | `/var/lib/waystone-explorer/web/`                                                           |
| site smoke                                                | `<evidence>/site-smoke/`                                                                    |

`test` copies the harness's service logs, the site's logs (`<evidence>/site-logs/`) and the last 2000 lines of the
node's `debug.log` (`site-logs/node-debug.log`) into the evidence directory.

## 10. Reset and teardown

```bash
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh down   # teardown
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh up     # reset = down, then up: a fresh chain
```

`down` stops the app, front-api, the sync service and wallet-api (process groups), stops and deletes the vanilla node,
removes the Postgres container, runs `run-site.sh down` (stops every site service and the
patched node, removes the iptables/ip6tables owner rules, deletes `/var/lib/waystone-explorer` and `/var/lib/waystone-site`), and deletes
`/var/lib/waystone-live` with the clones, the per-run credentials and the packed tarballs. It keeps the evidence
directory, the Core build cache (`~/.cache/dfx-waystone-core`; delete it by hand to rebuild from the tarball) and a
Rust installed by `up` (`~/.cargo`, `~/.rustup`; remove it with `rustup self uninstall -y`) and a swap file `up` added
(`swapoff /swapfile-waystone-live && rm /swapfile-waystone-live`). The
six system users of the site stay.

`up` marks `/var/lib/waystone-live` with the file `.created-by-run-live`, and `/var/lib/waystone-explorer` (and the site
its `/var/lib/waystone-site`) with the file `.created-by-run-site`. A directory without its file is never used, stopped or deleted: `up` and `down` end with an error that names it. Remove
the state of a harness with an earlier rules version by hand; its chain is another one and cannot be continued.

## 11. Contract test and integration suite (`contract`, `test`)

```bash
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh up --services-only   # lighter: no explorer, front-api, app
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh contract            # minutes, no browser
WAYSTONE_HARNESS=1 bash packages/waystone/harness/live/run-live.sh test                # contract first, then the browser
```

`contract` runs `contract.mjs`: the packed `@dfx.swiss/core` and `@dfx.swiss/wallet` against the real wallet-api, sync
service, Postgres and patched node (README.md, "Contract test"); it registers an account with a software passkey and
takes two faucet payments (of the 20 per hour; the e2e suite takes two more). Its report is `contract.junit.xml` in the evidence directory. `test`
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

From the acceptance run of 2026-12-18 with the rules of generation 1, before the BIP drafts (two starts on one work VM,
the site through `run-site.sh`, key type `secp521r1`, 100 000 sats). The present rules were not measured. "not measured" marks what this run did not time on its own.

| Measurement                                      | Value                                                                                                             |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Machine (cores / RAM / disk)                     | 4 cores aarch64, 8 GiB RAM plus the 8 GiB swap file of `up`, 58 GB root disk (state and caches on a 42 GB volume) |
| `up` total duration (first start of the VM)      | about 13 min to the site smoke (packages, Core, electrs, explorer, wallet-api, front-api, app)                    |
| `up` duration with the build caches warm         | about 2 min (start 1, second attempt, and start 2), the site smoke included                                       |
| Core, explorer and app build durations           | not measured separately                                                                                           |
| `test` duration                                  | about 2.2 min: contract test, then the browser suite (1.6 min for 10 cases)                                       |
| Chain height after `test`                        | 927 (payments confirmed at 824, 825 and 826; the faucet adds 101 blocks per payment)                              |
| Faucet, payment, tampered payment, node outage   | per case in `live.json` (`at`); the whole suite of 10 cases took 94 s per start                                   |
| Signature / witness size per key type (bytes)    | not measured                                                                                                      |
| Heads run (packages, wallet-api, front-api, app) | this branch's harness checkout; wallet-api `77b9feb`, front-api `5a884b5`, app `f48f466`                          |
| Peak RAM, disk used                              | not measured                                                                                                      |
| Tooling tests: cases, coverage                   | `live/test`: 64 cases, 100 % (shellcheck included); `explorer-snapshot/test`: 25 cases, 100 %                     |
| Integration suite: cases passed                  | per start: site smoke 37/37 and 6 site checks, contract test 23/23, browser suite 10/10                           |

## 14. Residual gaps

- Node.js is taken as installed (only its major version is checked). The Postgres digests are pinned per architecture
  (amd64, arm64); Docker pulls the image over the internet during `up`.
- The browser is the Chromium already on the machine (Chrome for Testing 159 in the acceptance run), not the build that
  the app's Playwright version names.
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
- The rules are drafts: they are not active on Bitcoin, and the drafts may change.
- The browser suite does not run against the present app (README.md, "The spec").
