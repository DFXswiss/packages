# waystone.info local explorer (EXPERIMENTAL, localhost only)

A local, unofficial fork of [The Mempool Open Source Project](https://github.com/mempool/mempool) (GNU AGPL v3), pinned to
tag `v3.3.2`, commit `9b75f724f8002fdb78d6e6e5ba004cc75b06bf51`, on top of the experimental Waystone regtest node of
[`../regtest-node`](../regtest-node/README.md). It shows only that isolated regtest chain; its Waystone rules are not
Bitcoin consensus. Not affiliated with or endorsed by Mempool Space K.K.

No upstream source is vendored here. `run-explorer.sh` clones the pinned tag, checks the commit and applies
`waystone-branding-v3.3.2.patch`, which is this fork's whole change:

- the waystone.info wordmark with the label `EXPERIMENTAL · regtest` instead of the mempool logos (header, preview,
  footer), an own favicon, own titles and descriptions, no upstream taglines, no upstream social links;
- the AGPL source notice in the footer (upstream, tag, commit, where this patch lives);
- the backend's HTTP port bound to `127.0.0.1` (upstream listens on every interface).

`mempool-frontend-config.json` enables regtest only (root network), without mainnet, mining dashboard, prices,
accelerator or services. The backend runs with `NETWORK` regtest, `BACKEND` none (the node's RPC with its cookie), no
database, no price feed, no pool list download and no fallback server.

## Run (on a disposable machine with root, for example a work VM)

```bash
npm ci && npx lerna run build --scope @dfx.swiss/waystone
WAYSTONE_HARNESS=1 bash packages/waystone/harness/explorer/run-explorer.sh up       # http://127.0.0.1:4080/
WAYSTONE_HARNESS=1 bash packages/waystone/harness/explorer/run-explorer.sh status
WAYSTONE_HARNESS=1 bash packages/waystone/harness/explorer/run-explorer.sh down     # stops and deletes everything
```

`up` builds the patched node (`../regtest-node/run.sh build`), the backend and the frontend (Node.js 24, Rust for the
backend's `rust-gbt`; the upstream asset sync that downloads from the upstream CDN is never run), starts the node with
`-waystoneexperimental=1 -txindex=1` and fills a fresh chain with the harness scenario, then starts the backend and
nginx.

Isolation: the node, the backend and nginx run as the system user `waystone-explorer`; an iptables/ip6tables owner rule
rejects every packet of that user that does not use the loopback interface. Listeners: nginx `127.0.0.1:4080`, the
backend `127.0.0.1:8999` and a Unix socket, the node's RPC `127.0.0.1:18443`; the node has no P2P socket and no peer.
`down` stops everything, removes the firewall rule and deletes the state directory (`/var/lib/waystone-explorer`).
