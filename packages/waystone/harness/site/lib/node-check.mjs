// Whether a node is a node of this network: chain regtest, the rules version and the genesis block of lib/network.mjs.
// The status service, every producer tick, the submission listener and `site.mjs fund` ask it first and refuse every
// other node (an earlier network, an unpatched node, a patched node with the rules off).
import { CHAIN, GENESIS_HASH, RULES_VERSION } from './network.mjs';

export class WrongNodeError extends Error {}

/** The node's getblockchaininfo; throws a {@link WrongNodeError} that names every difference. */
export async function requireNetworkNode(rpc) {
  const info = await rpc('getblockchaininfo');
  const genesis = await rpc('getblockhash', [0]);
  const differences = [
    ['chain', info.chain, CHAIN],
    ['waystone_rules_version', info.waystone_rules_version, RULES_VERSION],
    ['genesis', genesis, GENESIS_HASH],
  ].filter(([, actual, expected]) => actual !== expected);
  if (differences.length > 0) {
    const text = differences.map(([name, actual, expected]) => `${name} ${actual} instead of ${expected}`).join(', ');
    throw new WrongNodeError(`wrong node: ${text}`);
  }
  return info;
}

/** Hex characters before the coinbase in a block of one transaction: the 80-byte header and the count `01`. */
const COINBASE_AT = 2 * 81;

/**
 * The satoshis a coinbase of the next block would pay: the node assembles that block without submitting it
 * (generateblock with submit false) and decodes its only transaction, so its own halving rules answer.
 */
export async function nextSubsidySats(rpc, address) {
  const { hex } = await rpc('generateblock', [address, [], false]);
  const coinbase = await rpc('decoderawtransaction', [hex.slice(COINBASE_AT)]);
  return coinbase.vout.reduce((sum, out) => sum + Math.round(out.value * 1e8), 0);
}
