# waystone.info local explorer (EXPERIMENTAL, localhost only)

The explorer is one part of the waystone.info network site; [`../site`](../site/README.md) builds and runs it together
with electrs, the block producer, the status service and the static pages (no public faucet). `run-explorer.sh up|status|down`
remains as a thin wrapper of `../site/run-site.sh`.

It is a local, unofficial fork of [The Mempool Open Source Project](https://github.com/mempool/mempool) (GNU AGPL v3),
pinned to tag `v3.3.2`, commit `9b75f724f8002fdb78d6e6e5ba004cc75b06bf51`, on top of the experimental Waystone regtest
node of [`../regtest-node`](../regtest-node/README.md). It shows only that isolated chain; its Waystone rules are not
Bitcoin consensus. Not affiliated with or endorsed by Mempool Space K.K.

No upstream source is vendored here. `../site/run-site.sh` clones the pinned tag, checks the commit and applies
`waystone-branding-v3.3.2.patch`, which is this fork's whole source change:

- the waystone.info wordmark with the label `EXPERIMENTAL · regtest` instead of the mempool logos (header, preview,
  footer), an own favicon, own titles and descriptions, no upstream taglines, no upstream social links;
- the AGPL source notice in the footer (upstream, tag, commit, where this patch lives);
- the backend's HTTP port bound to `127.0.0.1` (upstream listens on every interface).

Everything else is configuration: `mempool-frontend-config.json` enables regtest only (root network), without mainnet,
mining dashboard, prices, accelerator or services; the backend runs with `NETWORK` regtest, `BACKEND` esplora (electrs
of the site), the node's RPC with its cookie, no database, no price feed, no pool list download and no fallback server;
the links to the site's pages on the explorer pages come from one script tag that `run-site.sh` adds to the built
`index.html` files.
