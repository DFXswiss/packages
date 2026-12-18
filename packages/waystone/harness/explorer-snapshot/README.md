# waystone.info SNAPSHOT (EXPERIMENTAL, static, offline)

A frozen, self-contained copy of the blocks and transactions of one run of the experimental Waystone regtest chain, as
the local explorer of [`../explorer`](../explorer/README.md) showed them. The chain's node enforced **EXPERIMENTAL**
Waystone demo rules (a patched regtest node; not Bitcoin consensus, not interoperable, synthetic keys and coins only).

- `index.html`: the whole page, one file. It makes no request at all: the data is a JSON block inside the page, the view
  ([`view.mjs`](view.mjs)) and the style ([`style.css`](style.css)) are inlined, and its Content-Security-Policy allows
  exactly these two inline parts (by hash) and nothing else (`default-src 'none'`). Every text from the data is set as
  text, never as HTML.
- `data.json`: the captured data, the same JSON the page embeds (the tests check that they are equal).

Open it on a Mac either from disk (double-click `index.html`) or with

```bash
cd packages/waystone/harness/explorer-snapshot && python3 -m http.server --bind 127.0.0.1 8080
# http://127.0.0.1:8080/
```

The page lists the blocks (the blocks of the live run marked), and shows a block with its transactions and a transaction
with its inputs and outputs: P2MR outputs (`OP_2 <32 bytes>`), and for a P2MR input its leaf version (0xc0 BIP-360
tapscript or the 0xc2 demo leaf), key type (by the demo prefix 0xa1 or 0xa3) and signature size. Search by txid, block
hash or height.

## Capture

With waystone.info running (`../explorer/run-explorer.sh up`, or `../live/run-live.sh up` and `test`):

```bash
node packages/waystone/harness/explorer-snapshot/capture.mjs --evidence ~/waystone-live-evidence/live.json
```

[`capture.mjs`](capture.mjs) reads only the explorer's API on loopback (it refuses any other host): `/api/blocks/tip/height`,
`/api/blocks[/:height]` page by page down to the genesis block (`--max-blocks` limits it), `/api/block/:hash/txs[/:start]`
for every block, and `/api/tx/:txid` for the transactions the evidence of a live run names (they are marked). It keeps
only the fields the page shows, writes `data.json` and renders `index.html` from [`template.html`](template.html).
There is no secret in either: chain data of a throwaway regtest chain only.

## Tests

```bash
bash packages/waystone/harness/explorer-snapshot/test/run.sh
```

`node:test` with a coverage gate of 100 % statements, branches, functions and lines over `capture.mjs` and `view.mjs` (the
view on a minimal DOM stand-in, the capture against a stand-in of the explorer API); the last case checks the committed
`index.html` and `data.json`. The tests run under c8 (pinned), which also measures the `capture.mjs` processes they
start; there is no coverage exclusion.
