// The examples of /docs/. The smoke test reads them from the served page and runs each verbatim (shell with bash, JS
// with node as an ES module); `expect` is a regular expression its output must match.
import { sha256 } from '@noble/hashes/sha2';
import { encodeSegwitAddress } from './bech32.mjs';
import { BURN_ADDRESS, HRP } from './network.mjs';

/** A P2MR (witness v2) address for the docs: a Merkle root nobody knows a leaf of, so its coins stay where they are. */
export const DOCS_ADDRESS = encodeSegwitAddress(HRP, 2, sha256(new TextEncoder().encode('waystone.info docs example')));

export function examples(siteUrl) {
  const base = siteUrl.endsWith('/') ? siteUrl : `${siteUrl}/`;
  const ws = `${base.replace(/^http/, 'ws')}api/v1/ws`;
  return [
    {
      id: 'tip-height',
      lang: 'sh',
      title: 'Height of the tip',
      code: `curl -fsS ${base}api/blocks/tip/height`,
      expect: '^\\d+\\s*$',
    },
    {
      id: 'tip-block',
      lang: 'sh',
      title: 'The tip block (Esplora block object)',
      code: `HASH=$(curl -fsS ${base}api/blocks/tip/hash)\ncurl -fsS "${base}api/block/$HASH"`,
      expect: '"id":"[0-9a-f]{64}"',
    },
    {
      id: 'mempool',
      lang: 'sh',
      title: 'Mempool summary',
      code: `curl -fsS ${base}api/mempool`,
      expect: '"count":\\d+',
    },
    {
      id: 'address',
      lang: 'sh',
      title: 'Address summary and unspent outputs (the burn address of the block producer)',
      code: `curl -fsS ${base}api/address/${BURN_ADDRESS}\ncurl -fsS "${base}api/address/${BURN_ADDRESS}/utxo" | head -c 200`,
      expect: '"chain_stats"',
    },
    {
      id: 'relay-error',
      lang: 'sh',
      title: 'POST /api/tx with a transaction the node cannot decode (the error format)',
      code: `curl -sS -X POST --data-binary 00 ${base}api/tx`,
      expect: 'sendrawtransaction RPC error|TX decode failed',
    },
    {
      id: 'faucet-claim',
      lang: 'sh',
      title: 'Claim coins from the faucet to a P2MR (witness v2) address',
      code: `curl -fsS -X POST -H 'content-type: application/json' \\\n  -d '{"address":"${DOCS_ADDRESS}","amount":10000}' ${base}faucet/api/claim`,
      expect: '"txid":"[0-9a-f]{64}"',
    },
    {
      id: 'status',
      lang: 'sh',
      title: 'Network status',
      code: `curl -fsS ${base}status.json`,
      expect: '"name":"Waystone"',
    },
    {
      id: 'fetch',
      lang: 'js',
      title: 'JavaScript: fetch the tip and its transactions',
      code: [
        `const base = '${base}';`,
        `const hash = await (await fetch(base + 'api/blocks/tip/hash')).text();`,
        `const txids = await (await fetch(base + 'api/block/' + hash + '/txids')).json();`,
        `console.log('tip', hash, 'with', txids.length, 'transactions');`,
      ].join('\n'),
      expect: 'tip [0-9a-f]{64} with \\d+ transactions',
    },
    {
      id: 'websocket',
      lang: 'js',
      title: 'JavaScript: WebSocket, wait for the next block',
      code: [
        `const ws = new WebSocket('${ws}');`,
        `const timer = setTimeout(() => { console.log('no block within 120 s'); ws.close(); }, 120_000);`,
        `ws.onopen = () => ws.send(JSON.stringify({ action: 'want', data: ['blocks'] }));`,
        `ws.onmessage = (event) => {`,
        `  const message = JSON.parse(event.data);`,
        `  if (message.block) {`,
        `    console.log('new block', message.block.height, message.block.id);`,
        `    clearTimeout(timer);`,
        `    ws.close();`,
        `  }`,
        `};`,
      ].join('\n'),
      expect: 'new block \\d+ [0-9a-f]{64}',
    },
  ];
}
