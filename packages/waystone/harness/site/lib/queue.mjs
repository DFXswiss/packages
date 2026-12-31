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
import { decodeSegwitAddress, segwitScript } from './bech32.mjs';
import { GENESIS_HASH, HRP } from './network.mjs';

export const QUEUE_FILE = 'queue.json';
/** Format 2 names the genesis block of its chain; format 1 belonged to the earlier network. */
const QUEUE_FORMAT = 2;
export const FUND_REQUEST_FILE = 'fund-request.json';
export const FUND_LAST_FILE = 'fund-last.json';
/** Names the genesis block of the chain a producer directory belongs to. */
export const GENESIS_FILE = 'genesis';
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

const anotherChain = (dir) =>
  new Error(`${dir}: the directory of a producer of another chain; start the producer with a new, empty PRODUCER_DIR`);

/** The genesis block the producer directory `dir` is bound to, null when it is not bound. */
function boundGenesis(dir) {
  const file = join(dir, GENESIS_FILE);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
}

/**
 * Binds the producer directory to this chain: the first start writes the genesis hash into it, every later start
 * requires it. A directory without the hash that holds a queue or a funding record is the one of an earlier network.
 * The producer calls it at every start, with and without the submission queue.
 */
export function bindProducerDir(dir) {
  const genesis = boundGenesis(dir);
  if (genesis === GENESIS_HASH) return;
  const used = [QUEUE_FILE, FUND_REQUEST_FILE, FUND_LAST_FILE].some((name) => existsSync(join(dir, name)));
  if (genesis !== null || used) throw anotherChain(dir);
  writeAtomic(join(dir, GENESIS_FILE), `${GENESIS_HASH}\n`);
}

/** Requires a directory that a producer of this chain has bound; writes nothing (the caller may be root). */
export function requireProducerDir(dir) {
  const genesis = boundGenesis(dir);
  if (genesis === null) throw new Error(`${dir}: no producer of this network has started with it; start it first`);
  if (genesis !== GENESIS_HASH) throw anotherChain(dir);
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

/** The entries of a queue file; refuses the queue of another chain, whose transactions spend nothing on this one. */
function loadEntries(file) {
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  if (saved.version === 1 || (saved.version === QUEUE_FORMAT && saved.genesis !== GENESIS_HASH)) {
    throw new Error(`${file}: the queue of another chain; start the producer with a new, empty PRODUCER_DIR`);
  }
  if (saved.version !== QUEUE_FORMAT || !Array.isArray(saved.entries)) throw new Error(`${file}: unknown format`);
  return saved.entries;
}

/**
 * The queue. `max` bounds the transactions waiting (status queued), `keep` the finished records. Every change is
 * persisted to `<dir>/queue.json` before the call returns.
 */
export function createQueue({ dir, max = 100, keep = FINISHED_KEEP, now = Date.now }) {
  const file = join(dir, QUEUE_FILE);
  let entries = existsSync(file) ? loadEntries(file) : [];
  const byTxid = new Map(entries.map((entry) => [entry.txid, entry]));

  function persist() {
    const finished = entries.filter((entry) => entry.status !== 'queued');
    for (const old of finished.slice(0, Math.max(0, finished.length - keep))) byTxid.delete(old.txid);
    entries = entries.filter((entry) => byTxid.has(entry.txid));
    writeAtomic(file, JSON.stringify({ version: QUEUE_FORMAT, genesis: GENESIS_HASH, entries }));
  }

  const waiting = () => entries.filter((entry) => entry.status === 'queued');

  function finish(entry, fields) {
    Object.assign(entry, fields, { updatedAt: now(), isolate: false, uncertain: false, hex: null });
  }

  /** Applies `change` to each of `entries` and persists once. */
  function update(entries, change) {
    for (const entry of entries) change(entry);
    persist();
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
        // The tip before the first block that carried it (where a search for it in the chain starts), whether the
        // answer of the last attempt was lost (it may be mined), and the failed attempts with the node up.
        triedFrom: null,
        uncertain: false,
        attempts: 0,
        lastError: null,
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
      update(batch, (entry) => finish(entry, { status: 'mined', blockhash, height }));
    },
    /**
     * The node refused the block of `batch`: a single transaction is rejected for good with the node's `reason`; the
     * transactions of a larger batch are each tried alone in the next ticks (their attempts count anew).
     */
    markRefused(batch, reason) {
      if (batch.length === 1) update(batch, (entry) => finish(entry, { status: 'rejected', reason }));
      else
        update(batch, (entry) => {
          entry.isolate = true;
          entry.attempts = 0;
        });
    },
    /** Before a block carries `batch`: the tip it is searched from after a lost answer. */
    markTried(batch, tip) {
      update(batch, (entry) => {
        entry.triedFrom ??= tip;
      });
    },
    /** The block of `batch` failed without a refusal: it may be mined (lost answer); `counted` when the node was up. */
    markFailed(batch, reason, counted) {
      update(batch, (entry) => {
        entry.uncertain = true;
        entry.lastError = reason;
        if (counted) entry.attempts += 1;
      });
    },
    /** The waiting entries whose last block answer was lost. */
    uncertain: () => waiting().filter((entry) => entry.uncertain),
    clearUncertain(batch) {
      update(batch, (entry) => {
        entry.uncertain = false;
      });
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

export function assertChainAddress(address) {
  if (!isChainAddress(address)) throw new Error(`not a ${HRP}1… address: ${address}`);
}

/**
 * The operator's request to fund `address` with the next block's coinbase (site.mjs fund, root). Refuses a second
 * request while one is pending. The file belongs to the owner of `dir` (the producer's user), which reads and removes it.
 */
export function writeFundRequest(dir, address, now = Date.now) {
  assertChainAddress(address);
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

/** The output script of a chain address as hex. */
export function scriptHexOf(address) {
  const { version, program } = decodeSegwitAddress(address, HRP);
  return Buffer.from(segwitScript(version, program)).toString('hex');
}

/**
 * The pending funding request of `dir`: `{ address, attemptFrom }` (attemptFrom: the tip before a coinbase was asked
 * for, null before the first attempt), null when none, `{ error }` when it is unusable.
 */
export function readFundRequest(dir) {
  const file = join(dir, FUND_REQUEST_FILE);
  if (!existsSync(file)) return null;
  try {
    const request = JSON.parse(readFileSync(file, 'utf8'));
    if (!isChainAddress(request.address)) throw new Error(`not a ${HRP}1… address`);
    const attemptFrom = request.attemptFrom ?? null;
    if (attemptFrom !== null && !Number.isSafeInteger(attemptFrom)) throw new Error('attemptFrom is no height');
    return { ...request, attemptFrom };
  } catch (error) {
    return { error: `funding request refused: ${error.message}` };
  }
}

/** Records in the request, before the coinbase is asked for, the tip it is searched from after a lost answer. */
export function markFundAttempt(dir, request, tip) {
  writeAtomic(join(dir, FUND_REQUEST_FILE), JSON.stringify({ ...request, attemptFrom: tip }));
}

/** Removes the pending request and, after a coinbase was mined, records it in fund-last.json. */
export function finishFundRequest(dir, record) {
  if (record) writeAtomic(join(dir, FUND_LAST_FILE), JSON.stringify(record));
  unlinkSync(join(dir, FUND_REQUEST_FILE));
}
