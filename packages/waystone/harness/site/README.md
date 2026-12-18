# waystone.info: the Waystone network site (EXPERIMENTAL, localhost only)

waystone.info is the network site of **Waystone**, an experimental test network on a regtest chain of Bitcoin Core 31.3
with the P2MR (BIP-360) and Waystone demo rules of [`../regtest-node`](../regtest-node/README.md)
(`-waystoneexperimental=1`). It gives the experience of a custom public test network (as Mutinynet does for signet): an
explorer with an Esplora API and a WebSocket, API docs with working examples, a faucet, a block every 30 seconds, a
status page and P2P for compatible nodes. Everything runs on one machine and listens on `127.0.0.1` only: there is no
DNS name, no public deployment and no secret of anyone. The rules are not Bitcoin consensus; the coins have no value.

## Run

On a disposable machine with root (a work VM):

```bash
npm ci && npx lerna run build --scope @dfx.swiss/waystone
WAYSTONE_HARNESS=1 bash packages/waystone/harness/site/run-site.sh up      # build, start, fill the chain, fund the faucet
WAYSTONE_HARNESS=1 bash packages/waystone/harness/site/run-site.sh status  # health and tip of every service
WAYSTONE_HARNESS=1 bash packages/waystone/harness/site/run-site.sh smoke   # the end-to-end check, evidence in ~/waystone-site-evidence
WAYSTONE_HARNESS=1 bash packages/waystone/harness/site/run-site.sh logs    # the tails of every log
WAYSTONE_HARNESS=1 bash packages/waystone/harness/site/run-site.sh reset   # down, then up: a fresh chain
WAYSTONE_HARNESS=1 bash packages/waystone/harness/site/run-site.sh down    # stop everything, delete the state
```

Settings (environment): `WAYSTONE_SITE_URL` (default `http://127.0.0.1:4080/`, used in the docs examples and links),
`WAYSTONE_APP_URL` (the DFX wallet, default `http://localhost:3001/`), `WAYSTONE_BLOCK_INTERVAL_S` (default 30, 0 stops
the producer), the faucet's `FAUCET_MAX_SATS`, `FAUCET_DEFAULT_SATS`, `FAUCET_PER_IP_PER_HOUR`,
`FAUCET_PER_ADDRESS_PER_HOUR`, `FAUCET_GLOBAL_PER_HOUR` (set them for `up`), `WAYSTONE_CORE_DIR` (build cache: Core,
electrs, Playwright), `WAYSTONE_EXPLORER_DIR` and `WAYSTONE_SITE_DIR` (state), `WAYSTONE_SITE_EVIDENCE_DIR`.
To see the site from a laptop: `ssh -L 127.0.0.1:4080:127.0.0.1:4080 <host>`.

The first `up` builds the patched node (`../regtest-node/run.sh build`), electrs (Rust, toolchain of its
`rust-toolchain`), the explorer backend and frontend (Node.js) and takes about 30 minutes on 8 cores; the builds of Core
and electrs are cached in `WAYSTONE_CORE_DIR`. The live harness ([`../live`](../live/README.md)) can call
`run-site.sh up` in place of `../explorer/run-explorer.sh up`; `run-explorer.sh` is a thin wrapper of `run-site.sh`.

## Route map (one nginx on 127.0.0.1:4080)

| Route                      | What                                                                               | Served by                       |
| -------------------------- | ---------------------------------------------------------------------------------- | ------------------------------- |
| `/`                        | the explorer (blocks, transactions, addresses with history)                        | mempool frontend build (static) |
| `/api/`                    | Esplora REST: blocks, tx, address history and UTXOs, mempool, `POST /api/tx` relay | electrs `127.0.0.1:3003`        |
| `/api/v1/`, `/api/v1/ws`   | explorer backend API and WebSocket                                                 | mempool backend (Unix socket)   |
| `/docs/`                   | API docs; every example is run verbatim by `smoke`                                 | static                          |
| `/faucet/`, `/faucet/api/` | faucet page; `POST /faucet/api/claim`, `GET /faucet/api/info`                      | faucet `127.0.0.1:4081`         |
| `/network/`                | network facts and the live tip                                                     | static + `/status.json`         |
| `/node/`                   | build and connect a compatible node; the patch file                                | static                          |
| `/status`, `/status.json`  | health and tip of node, electrs, backend, faucet, producer                         | status service `127.0.0.1:4083` |
| `/licenses/`               | sources, licenses, AGPL source offer, both patch files                             | static                          |
| closed (404/400)           | `/api/internal/…`, `/api/v1/services/…`, `/api/v1/internal/…`, `max_txs` ≥ 1000    | nginx                           |

There is no route to the node's RPC, to mining or to an administration endpoint, and none to a DFX service: wallet-api,
front-api and the app stay DFX services with their own authentication; the site only links the app (labelled as a
separate DFX service). Rate limits (as Mutinynet's nginx): 20 requests/s per client for the APIs, 10/s for address
histories, 10 WebSocket connections per client, faucet requests 30/min per client.

## Ports and users

| Port (127.0.0.1)  | Service                                                       | System user         |
| ----------------- | ------------------------------------------------------------- | ------------------- |
| 4080              | nginx, waystone.info                                          | `waystone-explorer` |
| 18443             | node RPC (cookie for the explorer; one login per service)     | `waystone-explorer` |
| 18444             | node P2P, for compatible nodes on this machine                | `waystone-explorer` |
| 3003, 60401, 4224 | electrs: Esplora REST, Electrum RPC (not proxied), monitoring | `waystone-explorer` |
| 8999 + socket     | explorer backend                                              | `waystone-explorer` |
| 4081              | faucet                                                        | `waystone-faucet`   |
| 4082              | block producer health                                         | `waystone-producer` |
| 4083              | status service                                                | `waystone-site`     |
| 18643             | the second node of `smoke` (only while it runs)               | `waystone-explorer` |

Every service user has an iptables and an ip6tables owner rule that rejects every packet that does not leave over `lo`.
The faucet, the producer and the status service each have their own node login (`rpcauth`, new per run, the password
only in the service's own 0700 directory) limited by `rpcwhitelist`: the faucet may call `getblockcount`,
`scantxoutset`, `sendrawtransaction`; the producer `getblockcount`, `generatetoaddress`; the status service
`getblockchaininfo`, `getnetworkinfo`, `getmempoolinfo`. The cookie keeps full rights for the explorer's processes.

## Network

- Chain: regtest (magic `fabfb5da`, addresses `bcrt1…`, P2MR `bcrt1z…`), coinbase maturity 100, halving every 150
  blocks. `up` fills a fresh chain with the regtest-node scenario (P2MR funding, valid spends of the three key types,
  rejected blocks), then funds the faucet with 25 coinbases and matures them with 100 blocks to the burn address.
- Block production: the producer mines one block every `WAYSTONE_BLOCK_INTERVAL_S` seconds to the burn address (P2WSH
  of `OP_RETURN`, provably unspendable), so relayed transactions confirm.
- Relay: `POST /api/tx` goes through electrs to the node's mempool. The patch leaves Core's mempool policy unchanged:
  payments to P2MR addresses are standard; spends of P2MR outputs are non-standard, so the mempool refuses them (`smoke`
  asserts both). P2MR spends confirm only in a block that includes them directly (as the live harness does with
  `generateblock`).
- P2P: the main node listens on `127.0.0.1:18444`, makes no outbound connection itself and has no DNS seed; a compatible
  node connects with `-addnode=127.0.0.1:18444` and the flags on `/node/`.

## Faucet

Own process and user, own key (a P2TR key path key created by the faucet per run in its 0700 directory, never printed),
pays any segwit address of the network through the node's RPC. Limits (defaults): 10 000 to 1 000 000 sats per claim
(default 100 000), 3 claims per client address per hour, 1 per receiving address per hour, 20 per hour over all
clients, request bodies of at most 1 KiB (nginx and the faucet). Above a limit: `429` with `Retry-After` (seconds) and
`{"error":"rate-limited","reason":"ip|address|global"}`. The client address is the `X-Real-IP` nginx sets; the windows
live in memory (a restart of the faucet starts them again). It is separate from the account faucet of DFX wallet-api.

## Smoke test

`smoke` needs a running site and checks: every page and route (with a Waystone identity and no third-party branding),
the closed routes, `status.json` all ok, every docs example verbatim (curl, fetch, the WebSocket receives a new block),
the faucet's success and each limit (per address, per client address with distinct loopback addresses `127.0.0.x`,
amount, size, global), a transaction relayed with `POST /api/tx` that the producer mines and that the API and the
explorer UI show (Playwright screenshots of the tx and address pages, the site pages and a faucet claim through the
form), that a valid P2MR spend is refused by the mempool, no mainnet strings in API answers, a second patched node that
syncs over P2P without an invalid block, every listener of the service users on `127.0.0.1` (`ss`), and zero packets in
the firewall counters. Evidence: `smoke.json`, `peer.json`, `listeners.txt`, `firewall.txt`, `screenshots/`.

## Operations

| Task     | How                                                                                                                                                                                                    |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Health   | `run-site.sh status`, `curl -s http://127.0.0.1:4080/status.json`, the page `/status`                                                                                                                  |
| Logs     | `run-site.sh logs`; node `/var/lib/waystone-explorer/node/regtest/debug.log`; electrs, backend, nginx in `/var/lib/waystone-explorer/run/`; faucet, producer, status in `/var/lib/waystone-site/logs/` |
| Faucet   | `curl -s http://127.0.0.1:4080/faucet/api/info` (address, balance, limits)                                                                                                                             |
| Reset    | `run-site.sh reset` (a fresh chain, a new faucet key, new logins)                                                                                                                                      |
| Teardown | `run-site.sh down`: stops every process, removes the firewall rules, deletes both state directories; the build cache and the evidence stay                                                             |

## Tests of the code

`bash packages/waystone/harness/site/test/run.sh`: node:test with c8 at 100 % (statements, branches, functions, lines)
of `lib/` and `bin/`, and static checks of `run-site.sh`, `nginx.conf.in` and `run-explorer.sh` (ports, pins and node
flags against `lib/network.mjs`, no RPC or DFX upstream in nginx, users and firewall rules, shellcheck).

## Licensing

See [LICENSES.md](LICENSES.md) (also served at `/licenses/`): the explorer is a modified version of The Mempool Open
Source Project (AGPL-3.0; source offer with upstream, tag, commit and the patch), electrs MIT, Bitcoin Core MIT
(patched), this code MIT. No upstream logo or trademark is used.
