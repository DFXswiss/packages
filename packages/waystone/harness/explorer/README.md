# Waystone explorer

The transaction overview groups inputs, outputs and fees without attributing individual coins. On an address the movement is the sum of matching outputs minus matching prevouts. Only loaded spends with a matching commitment reveal a rule. The native search resolves both block and transaction candidates and verifies address checksums before navigation.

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
- the reading of P2MR inputs under the BIP drafts Waystone and Wayscript
  (`frontend/src/app/shared/waystone/wayscript.ts` `parseP2mrInput`), used by the signature column of the transaction
  list and by the panel "Waystone · P2MR" of a transaction and an address. Upstream has no case for a P2MR prevout
  (witness version 2, type `unknown` in esplora), so every such input showed the red open lock "unsigned".

What the explorer proves and what it only shows:

- It strips the annex (last of two or more elements, first byte `0x50`), takes the whole first byte of the control
  block as the leaf version (no parity bit) and the rest as the Merkle path (0 to 128 hashes), and proves that the
  spent output commits to the leaf. Without that proof the input is an "unrecognized signature" and no rule is shown.
- A leaf version other than `0xc2` is undefined: its script does not run and the spend succeeds.
- Under `0xc2` it reads the scripts that check keys in a fixed order (`<key> CHECKSIG`, `CHECKSIGVERIFY` chains,
  `CHECKSIGADD` thresholds, with time locks). Keys checked with `CHECKSIGVERIFY` before a threshold are shown as required
  next to it, not counted in it. A threshold below the number of its keys reads "exactly n of m" with `NUMEQUAL` and
  "at least n of m" with `GREATERTHANOREQUAL`. Any other script, also one that repeats a key, shows its leaf without a decoded rule.
- Each key is one of the seven defined key types or an unknown one, whose check needs no signature: every non-empty
  element succeeds. With an unknown key type in a script the panel counts checks that must succeed, not keys that must
  sign. The signature of a defined key type is split by the fixed sizes into secp256k1 (64), secp521r1 (131) and SHRINCS (the
  remainder: stateless with first byte `0xff`, else stateful with the depth that byte gives), followed by the hash type.
  A size or hash type that no node accepts makes the input "unrecognized".
- **It verifies no signature; the node does.** Every label says so.
- Where secp256k1 keys or unknown key types alone can satisfy a decoded script, the panel repeats the drafts'
  recommendation that every spending path requires at least one secp521r1 or SHRINCS signature.

In the signature column a signed input shows one key per signature with a tooltip such as `SIGHASH_ALL (Wayscript 0x43:
secp256k1 + secp521r1 + SHRINCS stateless; not verified by the explorer)`. An input without a witness or with only empty
signatures stays "unsigned"; undefined leaf versions, unknown key types and unrecognized witnesses show a grey question
mark with the reason and do not count as unsigned (`allInputsUnsigned`). Like upstream, the default `interesting` mode
hides the column when every signature is SIGHASH_ALL; `?sigs=all` shows it. Inputs of every other type are read as
upstream reads them.

`test/run.sh` checks the patch: it clones the pinned commit, applies the patch, bundles the patched
`transaction.utils.ts` and `waystone/` with the frontend's locked esbuild and `@noble/secp256k1`, and runs
`test/*.test.mjs` on it. The transactions come from `test/spends.mjs`, which builds them from the encoding rules of the
drafts, independent of the patch: scripts, commitments, addresses and sizes are real, keys and signatures are filler
bytes, because the explorer verifies none. The known-answer files of `../fixtures`, which the node of `../regtest-node`
judges, are read as well: the explorer has to agree wherever the witness and the spent output alone decide. Needs Node.js 22 or later, git and network access to GitHub and npm.

`test/render.sh` renders the patch: it builds the patched frontend as `../site/run-site.sh` does and runs
`test/render.e2e.mjs` in Chromium (Playwright 1.65.1) at 390 and 1280 px, in the default mode and with `?sigs=all`,
every API request answered from `test/spends.mjs`. It checks the icons and their tooltips per input, in the signature
column and inline in the witness rows of the details view, and the panel of the revealed leaves (Merkle path, control
block, annex, key type, signature parts). Needs Node.js 26 (the pinned frontend's `.nvmrc`), the root `npm ci` of this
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
