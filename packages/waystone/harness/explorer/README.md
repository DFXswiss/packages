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
  social links;
- the signature column of the transaction list for Waystone v2 inputs (`frontend/src/app/shared/transaction.utils.ts`
  `parseWaystoneV2Input`, used by `processInputSignatures`, and the `transactions-list` component). Upstream has no
  case for a P2MR prevout (witness version 2, type `unknown` in esplora), so every such input showed the red open lock
  "unsigned". An input is read as signed only when it spends `OP_2 OP_PUSHBYTES_32 <program>` and its witness is
  exactly `[signature, leaf script, c3]` in lower-case hex: a 150-byte leaf script `4c93a7 … ac`, whose leaf hash
  (version 0xc2, upstream `computeLeafHash`) is the program, and a 5973-byte signature whose SHRINCS part starts with
  the stateless byte `ff` and which ends in SIGHASH_ALL `01`. It then shows one green key with the tooltip
  `SIGHASH_ALL (Waystone v2: secp256k1 + P-521 + SHRINCS; not verified by the explorer)`: the explorer checks the
  encoding and the commitment and verifies no signature (the node does). Like every SIGHASH_ALL signature it hides
  the column in the default `interesting` mode; `?sigs=all` shows it. A P2MR input with no witness, or with that
  witness and an empty signature, stays "unsigned"; any other witness of a P2MR input shows a grey question mark,
  "unrecognized signature", and does not count as unsigned (`allInputsUnsigned`, which decides with the upstream rule
  whether the default mode shows the column for a transaction whose every input is unsigned). Inputs of every other
  type are read as upstream reads them.

`test/run.sh` checks the patch: it clones the pinned commit, applies the patch, bundles the patched
`transaction.utils.ts` with the frontend's locked esbuild and `@noble/secp256k1`, and runs `test/*.test.mjs` on it with
the public waystone.info transactions in `test/fixtures/` (single- and two-input Waystone v2 transfers, a P2WPKH grant)
and the Waystone v2 known-answer file of the package (`src/__tests__/fixtures/waystone-v2-triple-kat.json`: its
signed spends of one, two and eight inputs and its negative cases). Needs Node.js 22 or later, git and network access to GitHub and npm.

`test/render.sh` renders the patch: it builds the patched frontend as `../site/run-site.sh` does and runs
`test/render.e2e.mjs` in Chromium (Playwright 1.65.1) at 390 and 1280 px, in the default mode and with `?sigs=all`,
every API request answered from `test/fixtures`: the one- and two-input transfers, the grant, a malformed witness
(control block `c2`), a two-input transaction whose first witness is malformed, an input without witness, the grant
signed `SIGHASH_SINGLE | ANYONECANPAY` (shown in the default mode) and a coinbase input. It checks
the icons and their tooltips per input, in the signature column and inline in the witness rows of the details view. Needs Node.js 26 (the pinned frontend's `.nvmrc`), the root `npm ci` of this
repository, about 8 GiB of RAM and the system libraries of Chromium.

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
