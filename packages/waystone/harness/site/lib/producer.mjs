// The block producer of the Waystone network: one block every `intervalMs`, so transactions relayed through POST
// /api/tx confirm (as Mutinynet's 30-second blocks). It is the only process that mines. Each tick mines exactly one
// block:
// - a pending operator funding request (site.mjs fund): generatetoaddress(1, <that address>), one coinbase, nothing else;
// - else, with transactions in the private submission queue (lib/queue.mjs, off unless configured):
//   generateblock(<burn address>, [their raw hex, oldest first]); when the node refuses that block, the batch is
//   isolated (one transaction per block in the next ticks) and this tick mines the burn block, so the cadence holds;
// - else generatetoaddress(1, <burn address>).
// Its login may call only getblockchaininfo, generatetoaddress, generateblock and decoderawtransaction. Health on
// 127.0.0.1 for the status service: counters only, no address and no transaction.
import { createServer } from 'node:http';
import { sendJson } from './http.mjs';
import { COINBASE_MATURITY, finishFundRequest, readFundRequest } from './queue.mjs';

/**
 * RPC error codes with which the node refuses a block or one of its transactions (RPC_VERIFY_ERROR,
 * RPC_VERIFY_REJECTED, RPC_DESERIALIZATION_ERROR, RPC_INVALID_PARAMETER). Any other failure (node down, HTTP error) is
 * transient: nothing is marked, the next tick tries again.
 */
export const REFUSAL_CODES = Object.freeze([-25, -26, -22, -8]);

/** The node's reason without the method prefix of RpcError. */
const reasonOf = (error) => error.message.replace(/^generateblock: /, '');

export const DEFAULT_BLOCK_LIMITS = Object.freeze({ maxTxs: 25, maxBytes: 400_000 });

export function createProducer({
  rpc,
  address,
  intervalMs,
  log = () => {},
  now = Date.now,
  queue = null,
  fundDir = null,
  blockLimits = DEFAULT_BLOCK_LIMITS,
}) {
  const state = { blocks: 0, lastHash: null, lastHeight: null, lastAt: null, lastError: null, startedAt: now() };
  let timer;

  async function height() {
    return (await rpc('getblockchaininfo')).blocks;
  }

  async function burnBlock() {
    const [hash] = await rpc('generatetoaddress', [1, address]);
    return hash;
  }

  /** One coinbase to the operator's address; null when there is no usable request. */
  async function fundingBlock() {
    const request = fundDir && readFundRequest(fundDir);
    if (!request) return null;
    if (request.error) {
      finishFundRequest(fundDir, null);
      log(`producer: ${request.error}`);
      return null;
    }
    const [hash] = await rpc('generatetoaddress', [1, request.address]);
    const at = await height();
    finishFundRequest(fundDir, {
      address: request.address,
      blockhash: hash,
      height: at,
      matureAtHeight: at + COINBASE_MATURITY,
      at: now(),
    });
    log(`producer: funding block ${at} ${hash}, spendable from height ${at + COINBASE_MATURITY}`);
    return { hash, height: at };
  }

  async function queueBlock() {
    const batch = queue?.nextBatch(blockLimits);
    if (!batch) return null;
    let hash;
    try {
      ({ hash } = await rpc('generateblock', [address, batch.entries.map((entry) => entry.hex)]));
    } catch (error) {
      if (!REFUSAL_CODES.includes(error.code)) throw error;
      const reason = reasonOf(error);
      queue.markRefused(batch.entries, reason);
      const what = batch.entries.length === 1 ? `rejected ${batch.entries[0].txid}` : 'isolating the batch';
      log(`producer: block of ${batch.entries.length} queued tx refused (${reason}); ${what}`);
      return null;
    }
    const at = await height();
    queue.markMined(batch.entries, hash, at);
    log(`producer: block ${at} ${hash} with ${batch.entries.length} queued tx`);
    return { hash, height: at };
  }

  let running = false;

  async function tick() {
    // A tick that is still waiting for the node is never overlapped: a batch is mined at most once.
    if (running) return state;
    running = true;
    try {
      const block = (await fundingBlock()) ??
        (await queueBlock()) ?? { hash: await burnBlock(), height: await height() };
      state.lastHeight = block.height;
      state.lastHash = block.hash;
      state.lastAt = now();
      state.blocks += 1;
      state.lastError = null;
      log(`producer: block ${state.lastHeight} ${block.hash}`);
    } catch (error) {
      state.lastError = error.message;
      log(`producer: ${error.message}`);
    } finally {
      running = false;
    }
    return state;
  }

  function health() {
    const since = state.lastAt ?? state.startedAt;
    const late = intervalMs > 0 && now() - since > 3 * intervalMs;
    const extra = {};
    if (queue) extra.queue = queue.counts();
    if (fundDir) extra.fundingPending = readFundRequest(fundDir) !== null;
    return { ok: state.lastError === null && !late, intervalS: intervalMs / 1000, address, ...state, ...extra };
  }

  return {
    tick,
    health,
    start() {
      if (intervalMs > 0) timer = setInterval(tick, intervalMs);
    },
    stop() {
      clearInterval(timer);
    },
  };
}

export function createProducerServer(producer) {
  return createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') sendJson(res, 200, producer.health());
    else sendJson(res, 404, { error: 'not-found' });
  });
}
