// The block producer of the Waystone network: one block every `intervalMs`, so transactions relayed through POST
// /api/tx confirm (as Mutinynet's 30-second blocks). In a shared install it is the only process that mines (the
// wallet-api sync login of such an install has no mining method; only the isolated harness's own `walletsync` login and
// its smoke test mine besides it). Each tick first requires a node of this network (lib/node-check.mjs) and mines
// nothing on any other; then it mines exactly one block:
// - a pending operator funding request (site.mjs fund): generatetoaddress(1, <that address>), one coinbase, nothing else;
//   the request is dropped and logged when that coinbase would pay nothing;
// - else, with transactions in the private submission queue (lib/queue.mjs, off unless configured):
//   generateblock(<burn address>, [their raw hex, oldest first]); when the node refuses that block, the batch is
//   isolated (one transaction per block in the next ticks) and this tick mines the burn block, so the cadence holds;
// - else generatetoaddress(1, <burn address>).
// A block is recorded as soon as the node answers its hash (height: the tip before + 1). A lost answer (timeout,
// connection) is never taken for a refusal: the next tick first looks for the block in the chain (getblockhash,
// getblock) before it asks again, so a funding request gives one coinbase and a mined transaction stays mined. A batch
// that keeps failing without a refusal while the node answers is refused after MAX_ATTEMPTS ticks, so no content wedges
// the producer. Its login may call only getblockchaininfo, getblockhash, getblock, generatetoaddress, generateblock and
// decoderawtransaction. Health on 127.0.0.1 for the status service: the burn address (a constant) and counters, no
// submitted transaction and no funding address.
import { createServer } from 'node:http';
import { sendJson } from './http.mjs';
import { nextSubsidySats, requireNetworkNode } from './node-check.mjs';
import { COINBASE_MATURITY, finishFundRequest, markFundAttempt, readFundRequest, scriptHexOf } from './queue.mjs';

/**
 * RPC error codes with which the node refuses a block or one of its transactions (RPC_VERIFY_ERROR,
 * RPC_VERIFY_REJECTED, RPC_DESERIALIZATION_ERROR, RPC_INVALID_PARAMETER, RPC_INVALID_ADDRESS_OR_KEY: generateblock
 * takes a 64-hex string as a mempool txid). Any other failure is transient or counted (MAX_ATTEMPTS).
 */
export const REFUSAL_CODES = Object.freeze([-25, -26, -22, -8, -5]);
/** Failed blocks of one batch (node up, no refusal) before the batch is refused. */
export const MAX_ATTEMPTS = 3;
/** The most blocks a search for a lost answer reads (the newest ones). */
export const SCAN_LIMIT = 1000;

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

  /** Calls `found(block, height)` for the blocks above `from` up to `tip` (the newest SCAN_LIMIT) until it is true. */
  async function scan(from, tip, found) {
    for (let height = Math.max(from + 1, tip - SCAN_LIMIT + 1); height <= tip; height++) {
      const block = await rpc('getblock', [await rpc('getblockhash', [height]), 2]);
      if (found(block, height)) return;
    }
  }

  /** Marks the entries found in blocks above their `triedFrom` as mined; answers how many were found. */
  async function findMined(entries, tip) {
    const from = Math.min(...entries.map((entry) => entry.triedFrom));
    const left = new Map(entries.map((entry) => [entry.txid, entry]));
    let count = 0;
    await scan(from, tip, (block, height) => {
      const found = block.tx.map((tx) => left.get(tx.txid)).filter(Boolean);
      if (found.length > 0) {
        queue.markMined(found, block.hash, height);
        for (const entry of found) left.delete(entry.txid);
        count += found.length;
        log(`producer: ${found.length} queued tx found in block ${height} ${block.hash} (lost answer)`);
      }
      return left.size === 0;
    });
    return count;
  }

  function recordFunding(request, hash, height) {
    finishFundRequest(fundDir, {
      address: request.address,
      blockhash: hash,
      height,
      matureAtHeight: height + COINBASE_MATURITY,
      at: now(),
    });
    log(`producer: funding block ${height} ${hash}, spendable from height ${height + COINBASE_MATURITY}`);
  }

  /** One coinbase to the operator's address; null when there is no usable request (or it was found mined). */
  async function fundingBlock(tip) {
    const request = fundDir && readFundRequest(fundDir);
    if (!request) return null;
    if (request.error) {
      finishFundRequest(fundDir, null);
      log(`producer: ${request.error}`);
      return null;
    }
    if (request.attemptFrom !== null) {
      // The answer of an earlier attempt was lost: its coinbase may be in the chain.
      const script = scriptHexOf(request.address);
      let found = null;
      await scan(request.attemptFrom, tip, (block, height) => {
        if (block.tx[0].vout.some((out) => out.scriptPubKey.hex === script)) found = { hash: block.hash, height };
        return found !== null;
      });
      if (found) {
        recordFunding(request, found.hash, found.height);
        return null;
      }
    }
    if ((await nextSubsidySats(rpc, request.address)) === 0) {
      finishFundRequest(fundDir, null);
      log(`producer: funding request for ${request.address} dropped: the coinbase of block ${tip + 1} pays 0 sats`);
      return null;
    }
    markFundAttempt(fundDir, request, tip);
    const [hash] = await rpc('generatetoaddress', [1, request.address]);
    recordFunding(request, hash, tip + 1);
    return { hash, height: tip + 1 };
  }

  /** The queue's block; null when nothing waits or the node refused it; `{ failed, error }` for any other failure. */
  async function queueBlock(tip) {
    if (!queue) return null;
    const uncertain = queue.uncertain();
    if (uncertain.length > 0) {
      await findMined(uncertain, tip);
      queue.clearUncertain(queue.uncertain());
    }
    const batch = queue.nextBatch(blockLimits);
    if (!batch) return null;
    const refuse = (reason) => {
      queue.markRefused(batch.entries, reason);
      const what = batch.entries.length === 1 ? `rejected ${batch.entries[0].txid}` : 'isolating the batch';
      log(`producer: block of ${batch.entries.length} queued tx refused (${reason}); ${what}`);
      return null;
    };
    if (batch.entries[0].attempts >= MAX_ATTEMPTS) {
      return refuse(`${batch.entries[0].lastError} (failed ${MAX_ATTEMPTS} times)`);
    }
    queue.markTried(batch.entries, tip);
    let hash;
    try {
      ({ hash } = await rpc('generateblock', [address, batch.entries.map((entry) => entry.hex)]));
    } catch (error) {
      if (!REFUSAL_CODES.includes(error.code)) return { failed: batch.entries, error };
      // A single transaction that is already in the chain (a resend after a lost answer) is mined, not rejected.
      if (batch.entries.length === 1 && (await findMined(batch.entries, tip)) === 1) return null;
      return refuse(reasonOf(error));
    }
    queue.markMined(batch.entries, hash, tip + 1);
    log(`producer: block ${tip + 1} ${hash} with ${batch.entries.length} queued tx`);
    return { hash, height: tip + 1 };
  }

  let running = false;

  async function tick() {
    // A tick that is still waiting for the node is never overlapped: a batch is mined at most once.
    if (running) return state;
    running = true;
    try {
      const tip = (await requireNetworkNode(rpc)).blocks;
      let block = await fundingBlock(tip);
      const result = block ? null : await queueBlock(tip);
      const failure = result?.failed ? result : null;
      if (result && !failure) block = result;
      if (!block) {
        let hash;
        try {
          [hash] = await rpc('generatetoaddress', [1, address]);
        } catch (error) {
          // The node is not answering: the failed batch counts no attempt.
          if (failure) queue.markFailed(failure.failed, reasonOf(failure.error), false);
          throw failure ? failure.error : error;
        }
        if (failure) {
          queue.markFailed(failure.failed, reasonOf(failure.error), true);
          log(`producer: block of ${failure.failed.length} queued tx failed (${reasonOf(failure.error)})`);
        }
        // After a failed queue block the height is not known (its answer may have been lost).
        block = { hash, height: failure ? null : tip + 1 };
      }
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
