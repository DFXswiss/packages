// The private submission queue of the block producer (DEV only, off unless WAYSTONE_SUBMIT_TOKEN_FILE is set) and the
// operator's one-shot funding request. Spends of P2MR outputs are non-standard on the patched node, so the mempool
// refuses them; the producer mines queued transactions itself, one block per tick, with generateblock. The state lives
// in the producer's own 0700 directory and is written atomically after every change, so a restart keeps it.
import {
  chownSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { decodeSegwitAddress } from './bech32.mjs';
import { HRP } from './network.mjs';

export const QUEUE_FILE = 'queue.json';
export const FUND_REQUEST_FILE = 'fund-request.json';
export const FUND_LAST_FILE = 'fund-last.json';
/** Finished (mined or rejected) records kept for GET /v1/submit/<txid>; older ones are dropped, oldest first. */
export const FINISHED_KEEP = 1000;
/** Coinbase maturity of regtest: a coinbase output is spendable once its block has 100 confirmations. */
export const COINBASE_MATURITY = 100;

/** Writes `text` to `file` atomically (temporary file, fsync, rename), 0600. */
export function writeAtomic(file, text) {
  const temporary = `${file}.tmp`;
  const fd = openSync(temporary, 'w', 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, file);
}

/** The answer of the API for a record: everything but the raw transaction and the internal isolation mark. */
export function publicRecord(entry) {
  return {
    txid: entry.txid,
    wtxid: entry.wtxid,
    status: entry.status,
    blockhash: entry.blockhash,
    height: entry.height,
    reason: entry.reason,
    submittedAt: entry.submittedAt,
    updatedAt: entry.updatedAt,
  };
}

/**
 * The queue. `max` bounds the transactions waiting (status queued), `keep` the finished records. Every change is
 * persisted to `<dir>/queue.json` before the call returns.
 */
export function createQueue({ dir, max = 100, keep = FINISHED_KEEP, now = Date.now }) {
  const file = join(dir, QUEUE_FILE);
  let entries = [];
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (saved.version !== 1 || !Array.isArray(saved.entries)) throw new Error(`${file}: unknown format`);
    entries = saved.entries;
  }
  const byTxid = new Map(entries.map((entry) => [entry.txid, entry]));

  function persist() {
    const finished = entries.filter((entry) => entry.status !== 'queued');
    for (const old of finished.slice(0, Math.max(0, finished.length - keep))) byTxid.delete(old.txid);
    entries = entries.filter((entry) => byTxid.has(entry.txid));
    writeAtomic(file, JSON.stringify({ version: 1, entries }));
  }

  const waiting = () => entries.filter((entry) => entry.status === 'queued');

  function finish(entry, fields) {
    Object.assign(entry, fields, { updatedAt: now(), isolate: false, hex: null });
  }

  return {
    get: (txid) => byTxid.get(txid),
    full: () => waiting().length >= max,
    /** Adds a decoded transaction; the caller checked that its txid is new and that the queue is not full. */
    add({ txid, wtxid, hex }) {
      const at = now();
      const entry = {
        txid,
        wtxid,
        hex,
        status: 'queued',
        isolate: false,
        blockhash: null,
        height: null,
        reason: null,
        submittedAt: at,
        updatedAt: at,
      };
      entries.push(entry);
      byTxid.set(txid, entry);
      persist();
      return entry;
    },
    /**
     * The transactions of the next block, oldest first: while a refused batch is isolated, exactly one of it; else
     * up to `maxTxs` waiting transactions within `maxBytes` of raw transaction (the first one always). Null: none.
     */
    nextBatch({ maxTxs, maxBytes }) {
      const queued = waiting();
      const isolated = queued.find((entry) => entry.isolate);
      if (isolated) return { isolate: true, entries: [isolated] };
      if (queued.length === 0) return null;
      const batch = [];
      let bytes = 0;
      for (const entry of queued) {
        const size = entry.hex.length / 2;
        if (batch.length === maxTxs || (batch.length > 0 && bytes + size > maxBytes)) break;
        batch.push(entry);
        bytes += size;
      }
      return { isolate: false, entries: batch };
    },
    markMined(batch, blockhash, height) {
      for (const entry of batch) finish(entry, { status: 'mined', blockhash, height });
      persist();
    },
    /**
     * The node refused the block of `batch`: a single transaction is rejected for good with the node's `reason`; the
     * transactions of a larger batch are each tried alone in the next ticks.
     */
    markRefused(batch, reason) {
      if (batch.length === 1) finish(batch[0], { status: 'rejected', reason });
      else for (const entry of batch) entry.isolate = true;
      persist();
    },
    counts() {
      const count = (test) => entries.filter(test).length;
      return {
        queued: count((entry) => entry.status === 'queued' && !entry.isolate),
        isolating: count((entry) => entry.status === 'queued' && entry.isolate),
        mined: count((entry) => entry.status === 'mined'),
        rejected: count((entry) => entry.status === 'rejected'),
      };
    },
  };
}

/** Whether `address` is a segwit address of this chain (bcrt1…). */
export const isChainAddress = (address) => decodeSegwitAddress(address, HRP) !== undefined;

/**
 * The operator's request to fund `address` with the next block's coinbase (site.mjs fund, root). Refuses a second
 * request while one is pending. The file belongs to the owner of `dir` (the producer's user), which reads and removes it.
 */
export function writeFundRequest(dir, address, now = Date.now) {
  if (!isChainAddress(address)) throw new Error(`not a ${HRP}1… address: ${address}`);
  const file = join(dir, FUND_REQUEST_FILE);
  let fd;
  try {
    fd = openSync(file, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('a funding request is already pending');
    throw error;
  }
  try {
    writeSync(fd, JSON.stringify({ address, requestedAt: now() }));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const owner = statSync(dir);
  chownSync(file, owner.uid, owner.gid);
  return file;
}

/** The pending funding request of `dir`: `{ address }`, null when none, `{ error }` when it is unusable. */
export function readFundRequest(dir) {
  const file = join(dir, FUND_REQUEST_FILE);
  if (!existsSync(file)) return null;
  try {
    const { address } = JSON.parse(readFileSync(file, 'utf8'));
    if (!isChainAddress(address)) throw new Error(`not a ${HRP}1… address`);
    return { address };
  } catch (error) {
    return { error: `funding request refused: ${error.message}` };
  }
}

/** Removes the pending request and, after a coinbase was mined, records it in fund-last.json. */
export function finishFundRequest(dir, record) {
  if (record) writeAtomic(join(dir, FUND_LAST_FILE), JSON.stringify(record));
  unlinkSync(join(dir, FUND_REQUEST_FILE));
}
