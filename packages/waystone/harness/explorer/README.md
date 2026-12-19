# waystone.info local explorer (EXPERIMENTAL, localhost only)

The explorer is one part of the waystone.info network site; [`../site`](../site/README.md) builds and runs it together
with electrs, the block producer, the status service and the static pages (no public faucet).
`run-explorer.sh up|status|down` remains as a thin wrapper of `../site/run-site.sh`.

It is a local, unofficial fork of [The Mempool Open Source Project](https://github.com/mempool/mempool) (GNU AGPL v3),
pinned to tag `v3.3.2`, commit `9b75f724f8002fdb78d6e6e5ba004cc75b06bf51`, on top of the experimental Waystone regtest
node of [`../regtest-node`](../regtest-node/README.md). It shows only that isolated chain; its Waystone rules are not
Bitcoin consensus. Not affiliated with or endorsed by Mempool Space K.K.

No upstream source is vendored here. `../site/run-site.sh` clones the pinned tag, checks the commit and applies
`waystone-branding-v3.3.2.patch`, which is this fork's whole source change:

- the backend's HTTP port bound to `127.0.0.1` (upstream listens on every interface);
- the AGPL source notice in the footer (upstream, tag, commit, where the changes live) in place of the upstream's
  social links.

Everything else is configuration:

- `mempool-frontend-config.json`: regtest only (root network), without mainnet, mining dashboard, prices, accelerator
  or lightning; `SERVICES_API` `/api/v1/services` (closed by the site's nginx); `CUSTOMIZATION`
  `waystone-customize.json`;
- `waystone-customize.json`: mempool's enterprise customization with the waystone.info title, header and footer logo
  and a dashboard of safe widgets; no `site_id` (it would load statistics from the upstream);
- `assets/`: the site's icon and logo, copied into the build; the upstream favicons are removed from the build;
- `../site/lib/pages.mjs` `brandExplorerIndex`: the built `index.html` files get the site's title, descriptions,
  canonical link and icon, lose the upstream meta tags (images, accounts, domain) and get the links to the site's pages.

The backend runs in esplora mode on electrs of the site, with its own read-only node login, no database, no price feed,
no pool list download and no fallback server.
