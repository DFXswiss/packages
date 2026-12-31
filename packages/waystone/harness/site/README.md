# waystone.info: the site of the DFX test network v3 (EXPERIMENTAL)

<https://waystone.info/> is the public site; once the rollout below is done on its host it serves the network this
directory describes, the **DFX test network v3**, a regtest chain of Bitcoin Core 31.3 whose
nodes enforce the published BIP drafts for Waystone (P2MR), Wayscript, secp521r1 Schnorr signatures and SHRINCS
([`../regtest-node`](../regtest-node/README.md), commits in [`../sources.json`](../sources.json)). The drafts are not
active on Bitcoin, the rules are not Bitcoin consensus and the coins have no value. The site has an explorer with an
Esplora API and a WebSocket, API docs with working examples, a block every 30 seconds and a status page.

This directory holds its code, and `run-site.sh`, which starts a disposable copy of everything on one machine. Every
process listens on `127.0.0.1` only; a public deployment puts its own web server in front of nginx (port 4080) and
publishes nothing else. The runbook of the change to this network is
[`docs/rollout-bip-drafts.md`](https://github.com/waystoneinfo/waystone.info/blob/develop/docs/rollout-bip-drafts.md).

**Only a node of this network is accepted.** The status service, every producer tick, the submission queue and
`site.mjs fund` first require `getblockchaininfo` with chain `regtest` and `waystone_rules_version` 3, and `getblockhash
0` equal to `4afd0e6341011a3e8157a2d3f29bda85344e8e16a7037236317e07e515b6f87a` (`lib/node-check.mjs`). On any other node
the status is degraded, nothing is mined, a submission answers 503, and the error names each difference.

**There is no public faucet.** The site has no faucet page, API or service and no path that mines, generates, pays or
reaches the node's RPC, a wallet or an administration endpoint; `POST /api/tx` only relays a transaction its sender
signed. Test coins exist only

1. inside the isolated test setup: the harness itself mines to its own test addresses over the node's private
   loopback RPC (cookie, root), which nginx does not expose (the regtest-node scenario during `up`, `smoke` for its own
   relay test), and
2. in the authenticated private regtest workflow of the DFX wallet: the wallet-api live faucet behind a passkey session
   with per-account limits (a separate DFX service, see [wallet integration](https://github.com/DFXswiss/packages/tree/1d96ad8fe187feb987eed6d58d37cd2336be124e/packages/waystone/harness/live)), and
3. for the operator of a DEV install: one producer coinbase to one disposable test address, requested as root on the
   machine (`site.mjs fund`, see "Private submission queue"); there is no HTTP route for it.

## Run

On a disposable machine with root (a work VM), never on a host whose chain must be kept: `reset` and `down` delete it.
`up` creates the two state directories itself and puts the file `.created-by-run-site` into each. `up`,
`smoke`, `reset` and `down` refuse an existing directory without that file before they stop, change or delete anything;
remove the state of an older version of this script by hand. `status` and `logs` only read and do not ask for it. When
neither directory exists, `down` does nothing and `smoke` refuses.

```bash
npm ci
WAYSTONE_HARNESS=1 bash harness/site/run-site.sh up      # build, start, fill the chain
WAYSTONE_HARNESS=1 bash harness/site/run-site.sh status  # health and tip of every service
WAYSTONE_HARNESS=1 bash harness/site/run-site.sh smoke   # the end-to-end check, evidence in ~/waystone-site-evidence
WAYSTONE_HARNESS=1 bash harness/site/run-site.sh logs    # the tails of every log
WAYSTONE_HARNESS=1 bash harness/site/run-site.sh reset   # down, then up: a fresh chain
WAYSTONE_HARNESS=1 bash harness/site/run-site.sh down    # stop everything, delete the state
```

Settings (environment): `WAYSTONE_SITE_URL` (default `http://127.0.0.1:4080/`, used in the docs examples and links),
`WAYSTONE_APP_URL` (the DFX wallet, default `http://localhost:3001/`), `WAYSTONE_BLOCK_INTERVAL_S` (default 30, 0 stops
the producer), `WAYSTONE_CORE_DIR` (build cache: Core, electrs, Playwright), `WAYSTONE_EXPLORER_DIR` and
`WAYSTONE_SITE_DIR` (state), `WAYSTONE_SITE_EVIDENCE_DIR`; for `smoke` also `WAYSTONE_FRONT_API_URL` (default
`http://127.0.0.1:3000`) and `WAYSTONE_REQUIRE_FRONT_API=1` (the live harness sets it: front-api must run). To see the
site from a laptop: `ssh -L 127.0.0.1:4080:127.0.0.1:4080 <host>`.

The first `up` builds the patched node (`../regtest-node/run.sh build`), electrs (Rust, toolchain of its
`rust-toolchain`), the explorer backend and frontend (Node.js) and takes about an hour on 4 cores and longer on 2 (the scripts declare the smallest size that works, `agent-resources:
cpus=2`; on a VM below 7 GiB RAM the frontend build gets a temporary 4 GiB swap file, removed after it); the builds of Core
and electrs are cached in `WAYSTONE_CORE_DIR`. The live harness can call `run-site.sh up` in place of
`../explorer/run-explorer.sh up`; `run-explorer.sh` is a thin wrapper of `run-site.sh`.

## Interface for the live harness

The live harness ([DFX integration](https://github.com/DFXswiss/packages/tree/1d96ad8fe187feb987eed6d58d37cd2336be124e/packages/waystone/harness/live)) runs the real site and explorer together with the app UI
and the live wallet on the same chain: its `up` calls `run-site.sh up` (directly or through `../explorer/run-explorer.sh
up`), its `down` calls `run-site.sh down`. `up` is idempotent: when `status.json` already answers it only prints the
status, after it has checked that the state directories are its own and that their node runs this network (chain
`regtest`, rules version 3, the genesis block). It fails for any other site on the port and changes nothing.

| What                         | Value                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Commands                     | `WAYSTONE_HARNESS=1 bash harness/site/run-site.sh up\|status\|smoke\|logs\|reset\|down` (root)                                                                                                                                                                                                                                                                                           |
| Chain                        | regtest with `-waystoneexperimental=1`; flags in `lib/network.mjs` `NODE_FLAGS` (the restart of the live harness uses exactly these)                                                                                                                                                                                                                                                                       |
| Node data directory          | `${WAYSTONE_EXPLORER_DIR:-/var/lib/waystone-explorer}/node` (0700, user `waystone-explorer`; `bitcoin.conf` there holds the logins)                                                                                                                                                                                                                                                                        |
| Node RPC                     | `127.0.0.1:18443`; P2P `127.0.0.1:18444`                                                                                                                                                                                                                                                                                                                                                                   |
| Login of the wallet-api sync | `${WAYSTONE_SITE_DIR:-/var/lib/waystone-site}/walletsync/.cookie`: `walletsync:<password>` (cookie-file form, new per `up`), 0600 of `WAYSTONE_SYNC_USER` (default `root`, the user the sync service runs as); `rpcwhitelist` exactly wallet-api's allow-list: `getblockchaininfo`, `getblockcount`, `getblockhash`, `getblock`, `generatetoaddress`, `generateblock`, `scantxoutset`, `getrawtransaction` |
| Node target for the sync     | `${WAYSTONE_SITE_DIR}/node-target`: `18443 <path of that login>` (the format of the live harness's `node-target`; no secret)                                                                                                                                                                                                                                                                               |
| Explorer / API               | `http://127.0.0.1:4080/` (`WAYSTONE_SITE_URL`), Esplora under `/api/`                                                                                                                                                                                                                                                                                                                                      |
| DFX wallet link              | `WAYSTONE_APP_URL` (default `http://localhost:3001/`)                                                                                                                                                                                                                                                                                                                                                      |
| Block producer               | `WAYSTONE_BLOCK_INTERVAL_S` (default 30; `0` stops it): the subsidy halves every 210000 blocks (about 73 days at 30 s)                                                                                                                                                                                                                                                                              |
| Smoke against the live stack | `WAYSTONE_FRONT_API_URL` (default `http://127.0.0.1:3000`) and `WAYSTONE_REQUIRE_FRONT_API=1`: the wallet-api live faucet must answer 401 without a session                                                                                                                                                                                                                                                |
| Logs                         | `${WAYSTONE_EXPLORER_DIR}/logs/` (electrs, backend, producer, status), `${WAYSTONE_EXPLORER_DIR}/web/` (nginx); node `node/regtest/debug.log`                                                                                                                                                                                                                                                              |
| Users                        | `waystone-explorer` (node), `waystone-electrs`, `waystone-mempool`, `waystone-web`, `waystone-site`, `waystone-producer`                                                                                                                                                                                                                                                                                   |

With the producer off (`WAYSTONE_BLOCK_INTERVAL_S=0`), `smoke` mines the blocks it waits for itself (relay
confirmation, the WebSocket example): one block every 5 s to the burn address over the node's private loopback RPC, only
while such a check runs; the live harness needs no mining loop of its own.

nginx runs only as the site's own program: `up` installs the Ubuntu package with a `policy-rc.d` that refuses service
starts, then stops and disables the distro `nginx` service and removes its default site (also when nginx was installed
before); `down` leaves no nginx running. `status` and `smoke` fail when any listener of the site's binaries (nginx,
bitcoind, electrs, node, whoever runs them, root and www-data included) or of its service users is bound to a
non-loopback address, IPv4 or IPv6 (`site.mjs listeners` on `ss -H -lntup`); every other non-loopback listener of the
machine (sshd, the platform's guest agent) is listed as `INFO` in the output and the evidence (`listeners.txt`) without
failing. In the combined run this includes the live stack's Node.js servers, which must therefore bind to loopback.

The wallet-api sync must not use the node's cookie: it reads the `walletsync` login (or, as the second option the owner
allows, a cookie readable only by the sync service user, which this layout does not need). `smoke` checks the login:
every method of the allow-list is accepted, any other (`sendtoaddress`, `stop`, `getnetworkinfo`, `invalidateblock`)
is refused with 403, and no service user of the site can read it.

## Route map (one nginx on 127.0.0.1:4080)

| Route                          | What                                                                                                                                                                                            | Served by                        |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `/`                            | the explorer (blocks, transactions, addresses with history)                                                                                                                                     | mempool frontend build (static)  |
| `/api/` (GET)                  | Esplora REST: blocks, tx, address history and UTXOs, mempool                                                                                                                                    | electrs `127.0.0.1:3003`         |
| `POST /api/tx`                 | relay of a transaction its sender signed (the only write of the site)                                                                                                                           | electrs → node mempool           |
| `/api/v1/` (GET), `/api/v1/ws` | explorer backend API and WebSocket                                                                                                                                                              | mempool backend `127.0.0.1:8999` |
| `/docs/`                       | API docs; every example is run verbatim by `smoke`                                                                                                                                              | static                           |
| `/network/`                    | network facts and the live tip                                                                                                                                                                  | static + `/status.json`          |
| `/node/`                       | build and connect a compatible node; the patch file                                                                                                                                             | static                           |
| `/status`, `/status.json`      | health and tip of node, electrs, backend, producer                                                                                                                                              | status service `127.0.0.1:4083`  |
| `/licenses/`                   | sources, licenses, AGPL source offer, both patch files                                                                                                                                          | static                           |
| 404 for every method           | `/faucet…`, `/mine`, `/generate`, `/rpc`, `/wallet`, `/admin`, `/submit`, `/v1/…` (also `/v1/submit…`), `/api/(v1/)?(faucet\|mine\|generate\|rpc\|wallet\|admin\|internal\|services\|submit)…`  | nginx                            |
| 405                            | any method but GET/HEAD on `/api/…`, `/api/v1/…`, `/status.json` and the static pages; any method but POST on `/api/tx`                                                                         | nginx                            |
| 404 for every method           | `/api/v1/(donations\|contributors\|translators)…` (they proxy to the upstream's external data server), `/api/v1/(mining\|statistics\|lightning\|accelerations)…` (as Mutinynet), `/favicon.ico` | nginx                            |
| 400                            | `max_txs` of 1000 or more on address histories                                                                                                                                                  | nginx                            |

There is no route to the node's RPC (port 18443 is never proxied), to mining, to the producer's submission queue (port 4084) or to an administration endpoint, and none
to a DFX service: wallet-api, front-api and the app stay DFX services with their own authentication; the site only
links the app (labelled as a separate DFX service). Rate limits (as Mutinynet's nginx): 20 requests/s per client for the
APIs, 10/s for address histories, 2/s for relays, 10 WebSocket connections per client.

## Ports and users

| Port (127.0.0.1)  | Service                                                                           | System user         |
| ----------------- | --------------------------------------------------------------------------------- | ------------------- |
| 4080              | nginx, waystone.info                                                              | `waystone-web`      |
| 18443             | node RPC, private (cookie: node user and the harness only; one login per service) | `waystone-explorer` |
| 18444             | node P2P, for compatible nodes on this machine                                    | `waystone-explorer` |
| 3003, 60401, 4224 | electrs: Esplora REST, Electrum RPC (not proxied), monitoring                     | `waystone-electrs`  |
| 8999              | explorer backend                                                                  | `waystone-mempool`  |
| 4082              | block producer health                                                             | `waystone-producer` |
| 4084              | private submission queue of the producer (off unless configured, never proxied)   | `waystone-producer` |
| 4083              | status service                                                                    | `waystone-site`     |
| 18643             | the second node of `smoke` (only while it runs)                                   | `waystone-explorer` |

One system user per process (`lib/network.mjs` `SERVICE_USERS`). Only the node's user (`waystone-explorer`, the name
the live harness knows) can read the node's 0700 directory and its cookie; the harness itself uses the cookie as root.
Each other service has its own node login (`rpcauth`, new per run, the password only in its own 0700 directory) limited
by `rpcwhitelist` (`RPC_WHITELIST`, taken from the RPC calls of the pinned sources):

- electrs (`waystone-electrs`, login in the cookie-file form in its own daemon directory): the read calls of
  mempool/electrs v3.3.0 plus `sendrawtransaction` and `testmempoolaccept` for `POST /api/tx`;
- the explorer backend (`waystone-mempool`, user name and password in its own 0600 configuration): read calls only;
- the producer: `getblockchaininfo`, `getblockhash`, `getblock`, `generatetoaddress`, `generateblock`,
  `decoderawtransaction` (its coinbases go to the burn address, a constant of its code, except the one coinbase of an
  operator funding request; see "Private submission queue");
- the status service: `getblockchaininfo`, `getblockhash`, `getnetworkinfo`, `getmempoolinfo`;
- nginx (`waystone-web`): no login; it reads only the world-readable web roots.

Per service user and address family, owner rules reject every packet that does not leave over `lo` and every DNS
packet (port 53, also to the local resolver over `lo`); `smoke` asserts their counters stay 0. The firewall does not
cover the viewer's browser: there only configuration and code keep the pages from loading anything elsewhere, which
`smoke` checks with Playwright.

## Network

- Chain: regtest with its own genesis block and magic `d7c1d9b3` (addresses `bcrt1…`, P2MR `bcrt1z…`), coinbase maturity
  100, halving every 210000 blocks. `up` fills a fresh chain with the regtest-node scenario (P2MR funding, valid spends,
  rejected blocks); its coins stay with the scenario's synthetic keys. Nothing of an earlier test network is valid here:
  it had the genesis block of standard regtest, and its node, data directory, electrs database and `queue.json` are not
  used again.
- Block production: the producer mines one block every `WAYSTONE_BLOCK_INTERVAL_S` seconds to the burn address (P2WSH
  of `OP_RETURN`, provably unspendable), so relayed transactions confirm. It takes no address from anyone over the
  network. In a shared install it is the only process that mines (a shared wallet-api sync login has no mining method;
  only this isolated harness's own `walletsync` login and `smoke` mine besides it); with the private submission queue
  configured it also mines the queued transactions (below).
- Relay: `POST /api/tx` goes through electrs to the node's mempool. The patch leaves Core's mempool policy unchanged:
  payments to P2MR addresses are standard; spends of P2MR outputs are non-standard, so the mempool refuses them (`smoke`
  asserts both, including that a P2MR coin under an undefined leaf version cannot be taken through the relay).
- P2P: the main node listens on `127.0.0.1:18444`, makes no outbound connection itself and has no DNS seed; a compatible
  node connects with `-addnode=127.0.0.1:18444` and the flags on `/node/`.

## Private submission queue (DEV only, off by default)

Spends of P2MR outputs are non-standard on the patched node, so the mempool (and `POST /api/tx`) refuses them; the
mempool policy stays unchanged (no `-acceptnonstdtxn`). For the DEV passkey wallet, the producer can take signed
transactions over a private, authenticated listener and mine them itself, at its cadence. wallet-api only submits and
asks for the state; it never mines. `run-site.sh` and the live harness never configure it.

| What        | Value                                                                                                                                                                                                                                                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Switch      | `WAYSTONE_SUBMIT_TOKEN_FILE` set: the producer opens the listener (else none)                                                                                                                                                                                                                                                  |
| Listener    | `127.0.0.1:${WAYSTONE_SUBMIT_PORT:-4084}` only; nginx never proxies it (404 pins in `nginx.conf.in`, `FUNDING_PATHS`); the operator exposes it to the DEV wallet-api only through an authenticated private tunnel                                                                                                              |
| Token       | `Authorization: Bearer <64 hex>`, from the 0600 file `site.mjs submit-token <file>` writes (32 random bytes, generated per install, never printed); compared in constant time                                                                                                                                                  |
| Submit      | `POST /v1/submit` `{"hex":"<signed raw tx>"}` → `202 {txid, wtxid, status:"queued", submittedAt}`; the same txid again (also with another witness) → `200` with its record, never a second entry                                                                                                                               |
| State       | `GET /v1/submit/<txid>` → `200 {txid, wtxid, status: queued\|mined\|rejected, blockhash, height, reason, submittedAt, updatedAt}`, `404` unknown, `400` not 64 hex                                                                                                                                                             |
| Refusals    | `401` (`WWW-Authenticate: Bearer`), `400` `invalid-json` / `invalid-hex` / `not-a-transaction` (`decoderawtransaction` fails, exactly 64 hex characters, which `generateblock` would take as a txid, or no input), `413` body above 100 kB, `429` `queue-full` (`Retry-After` one interval) or `rate-limited`, `503` `node-unavailable` (node down, or with a `reason`: a node of another network). Witnesses are not judged here: the outputs a transaction spends are not in it; the node judges them when it mines |
| Bounds      | `WAYSTONE_SUBMIT_QUEUE_MAX` (100 waiting, at most 1000: `queue.json` is rewritten whole on every change), `WAYSTONE_SUBMIT_RATE_PER_S` / `WAYSTONE_SUBMIT_BURST` (1/s, burst 10, POST, per token; GET 10/s, burst 50), `WAYSTONE_SUBMIT_BLOCK_MAX_TXS` (25 per block, 400 kB)                                                  |
| Persistence | `${PRODUCER_DIR}/queue.json`, written atomically after every change; a restart keeps it; the newest 1000 finished records are kept. The directory belongs to one chain, also without the submission queue: the first start writes the genesis hash into `${PRODUCER_DIR}/genesis`, and the producer refuses a directory of another chain, or one with a queue or funding record but without that file; it needs a new `PRODUCER_DIR` with nothing but its `rpc.json` then                                                                                                                                                                                             |

Each tick mines exactly one block: `generateblock(<burn address>, [queued raw txs, oldest first])` while transactions
wait, else the burn block. When the node refuses that block, the tick mines the burn block instead (the cadence holds)
and the batch is isolated: the next ticks mine one of its transactions per block, oldest first. A transaction the node
refuses alone is `rejected` with the node's reason (for example `TestBlockValidity failed:
block-script-verify-flag-failed (Invalid secp256k1 component signature)` or `bad-txns-premature-spend-of-coinbase`)
and never retried. A block is recorded as soon as the node answers its hash (height: the tip before + 1). An answer that is lost
(timeout, connection) is never taken for a refusal: the next tick first looks for the transactions (or the funding
coinbase) in the blocks since the attempt (`getblockhash`, `getblock`, at most the newest 1000) before anything is sent
again, also after a restart, and a transaction the node refuses alone because it is already in the chain is `mined`.
A batch that fails without a refusal while the node answers (the burn block of the same tick succeeds) is refused after
3 such ticks, so no content can stop the producer; a node that does not answer counts no attempt. `/health` adds
counters only (`queue`, `fundingPending`) to the burn address.

**Operator funding** (no faucet: root on the machine, one request at a time): `PRODUCER_DIR=<producer dir> node
bin/site.mjs fund <bcrt1… address>` writes `fund-request.json` (owned by the producer's user); a second request is
refused while it is pending, and so is one for a directory no producer of this network has started with. It exits with 1 and requests nothing when the coinbase of the next block would pay 0 sats:
it lets the node assemble that block without submitting it (`generateblock` with `submit` false) and reads its coinbase.
The producer asks the same before it mines the funding block. The next tick mines `generatetoaddress(1, <address>)` instead of any other block: exactly
one coinbase. The result is in `${PRODUCER_DIR}/fund-last.json` (`blockhash`, `height`, `matureAtHeight`). The coinbase
is spendable after 100 confirmations, about 50 minutes at 30 s per block; a spend submitted earlier is rejected
(`bad-txns-premature-spend-of-coinbase`).

The proof on a real patched node: `WAYSTONE_HARNESS=1 bash harness/site/smoke/queue-proof.sh` (its
own node and producer at 1 s per block; funding, maturity, the refused `sendrawtransaction`, isolation with a tampered
spend, idempotence, bounds, restart; evidence `/tmp/waystone-queue-proof.json`).

## Smoke test

`smoke` needs a running site and checks:

- every page and route (Waystone identity, no third-party branding, no faucet link), the closed routes, `status.json`
  all ok and without a faucet, every docs example verbatim (curl, fetch, the WebSocket receives a new block);
- **no anonymous funding**: every faucet-like path (`/faucet`, `/faucet/api…`, `/api/faucet`, `/api/v1/faucet`,
  `/mine`, `/generate`, `/rpc`, `/api/rpc`, wallet, admin, backend and electrs internals, the DFX faucet route) answers
  404/405 to GET and POST; JSON-RPC calls of `generatetoaddress`, `generateblock`, `sendtoaddress`, `submitblock`,
  `getblocktemplate`, `createwallet`, `stop` to any path (also with an absolute-form request naming the RPC port) get no
  node answer; `POST /api/tx` refuses an unsigned spend, a spend signed with a foreign key, outputs above the inputs, a
  transaction without inputs, a non-transaction and the spend of an anyone-can-spend-style P2MR coin, and the attacker
  address receives nothing; the DFX wallet-api faucet answers `401` without a session through front-api (skipped when
  front-api does not run, unless `WAYSTONE_REQUIRE_FRONT_API=1`);
- a transaction the smoke signed with its own key (its coin mined over the private RPC of the isolated setup) relayed
  with `POST /api/tx`, mined by the producer and shown by the API and the explorer UI (Playwright screenshots of the tx,
  address and block pages and of the site's pages); the explorer's search finds `bcrt1p…` and P2MR `bcrt1z…`
  addresses, a txid and a height (the enterprise customization switches the explorer's subnetworks off; the root
  network stays regtest); the explorer shows its own title, logo and icon and no upstream meta or statistics script; a
  valid P2MR spend refused by the mempool; no mainnet strings in API answers;
- **the viewer's browser**: every request and WebSocket of the pages above (/, block, tx, address, search, site pages)
  goes to the site's own origin, nothing else;
- **no DNS**: `tcpdump` sees no packet on port 53 on any interface while `smoke.mjs` runs, and the DNS owner rules of
  the service users count 0;
- a second patched node that syncs over P2P without an invalid block, every listener of the service users on
  `127.0.0.1` (`ss`), zero packets in the firewall counters, and that only the node's user can read the cookie and
  each login only its own service.

Evidence: `smoke.json`, `dns.pcap`, `peer.json`, `listeners.txt`, `firewall.txt`, `secrets.txt`, `screenshots/`.

## Operations

| Task     | How                                                                                                                                                                                                |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Health   | `run-site.sh status`, `curl -s http://127.0.0.1:4080/status.json`, the page `/status`                                                                                                              |
| Logs     | `run-site.sh logs`; node `/var/lib/waystone-explorer/node/regtest/debug.log`; electrs, backend, producer, status in `/var/lib/waystone-explorer/logs/`; nginx in `/var/lib/waystone-explorer/web/` |
| Reset    | `run-site.sh reset` (a fresh chain, new logins)                                                                                                                                                    |
| Teardown | `run-site.sh down`: stops every process, removes the firewall rules, deletes both state directories; the build cache and the evidence stay                                                         |

## Tests of the code

`bash harness/site/test/run.sh`: node:test with c8 at 100 % (statements, branches, functions, lines)
of `lib/` and `bin/`, and static checks of `run-site.sh`, `nginx.conf.in` and `run-explorer.sh` (ports, pins and node
flags against `lib/network.mjs`; no RPC, DFX or faucet upstream in nginx; every funding path of `lib/network.mjs`
resolved to a 404 location; method limits; users, firewall rules and RPC whitelists; the explorer's customization,
patch and assets; shellcheck). One test runs `up`, `smoke`, `reset` and `down` with stubs in place of every program that could
change the machine: they touch only state directories that `up` created.

## Build resources

The builds run strictly one after another (Core, electrs, explorer backend, explorer frontend), each only when its
cached output in `WAYSTONE_CORE_DIR` is missing: Core per patch hash, the electrs binary per commit (its build tree is
removed), the explorer build per input (commit, patch, configuration, assets, site URL), so `reset`, `down` and `up`
rebuild nothing. On two cores or fewer cargo runs one job; the Angular build runs with one worker
(`NG_BUILD_MAX_WORKERS=1`) and a Node heap of the RAM minus 1.5 GiB (1.5 to 4 GiB); a VM below 7 GiB RAM gets a swap
file (up to 4 GiB, leaving 3 GiB of disk) for the build. Recommended: 4 cores / 8 GiB; 2 cores / 4 GiB with swap works
but is slow (a 2-core VM once stopped answering in an Angular build with a fixed 4 GiB heap, before these limits).

## Explorer identity

Branding is configuration of the pinned mempool build, not patch hunks: `../explorer/mempool-frontend-config.json`
names `CUSTOMIZATION` `waystone-customize.json` (mempool's enterprise customization: own title, header and footer logo,
a dashboard of fees, difficulty, blocks, transactions, incoming, replacements and goggles; never `site_id`, which would
load statistics from the upstream; `branding` is always set, else the explorer would look up enterprise info upstream),
`SERVICES_API` `/api/v1/services` (closed by nginx), the icon and logo in `../explorer/assets/`, and `site.mjs brand`
rewrites the built `index.html` files (title, descriptions, no upstream meta tags or icons, canonical link, the site's
links). The patch keeps only the backend's listener on 127.0.0.1, the footer's AGPL source notice in place of the
upstream's social links and the display of P2MR inputs and Wayscript signatures (see
[`../explorer/README.md`](../explorer/README.md)).

## Licensing

See [LICENSES.md](LICENSES.md) (also served at `/licenses/`): the explorer is a modified version of The Mempool Open
Source Project (AGPL-3.0; source offer with upstream, tag, commit and the patch), electrs MIT, Bitcoin Core MIT
(patched), this code MIT. No upstream logo or trademark is used.
