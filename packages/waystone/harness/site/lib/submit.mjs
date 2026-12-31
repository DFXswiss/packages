// The private submission listener of the producer (DEV only): 127.0.0.1, off unless WAYSTONE_SUBMIT_TOKEN_FILE is set.
// The operator exposes it to the DEV wallet-api only through an authenticated private tunnel; nginx never proxies it.
// No faucet: it takes only transactions their sender signed, and mines nothing itself (the producer does, at its
// cadence).
//
//   POST /v1/submit {"hex":"<signed raw tx>"}  202 queued | 200 known txid (its record) | 400 | 401 | 413 | 429 | 503
//   GET  /v1/submit/<txid>                     200 record | 400 | 401 | 404 | 429
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { sendJson } from './http.mjs';
import { WrongNodeError, requireNetworkNode } from './node-check.mjs';
import { publicRecord } from './queue.mjs';

export const MAX_BODY_BYTES = 102_400;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const HEX_PATTERN = /^(?:[0-9a-f]{2})+$/;
const TXID_PATTERN = /^[0-9a-f]{64}$/;

/** A new token: 32 random bytes as 64 hex characters (site.mjs submit-token writes it 0600, never printed). */
export const newSubmitToken = (random = randomBytes) => random(32).toString('hex');

/** The token of `file`; refuses anything but 64 hex characters (a trailing newline is allowed). */
export function readSubmitToken(file) {
  const token = readFileSync(file, 'utf8').trim();
  if (!TOKEN_PATTERN.test(token)) throw new Error(`${file}: not a submission token (64 hex characters)`);
  return token;
}

/** A token bucket: `ratePerS` tokens per second, at most `burst`. `take()` answers 0, or the seconds to wait. */
export function createBucket({ ratePerS, burst, now = Date.now }) {
  let tokens = burst;
  let at = now();
  return {
    take() {
      const t = now();
      tokens = Math.min(burst, tokens + ((t - at) / 1000) * ratePerS);
      at = t;
      if (tokens >= 1) {
        tokens -= 1;
        return 0;
      }
      return Math.max(1, Math.ceil((1 - tokens) / ratePerS));
    },
  };
}

const digest = (text) => createHash('sha256').update(text).digest();

/**
 * Reads the body; null when it is larger than `limit` bytes (the caller answers 413, after the whole request was read
 * so the client receives the answer; nothing above the limit is kept) or when the request broke off.
 */
export function readBody(req, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    req.on('end', () => resolve(size > limit ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

/** `{ hex }` of a body, or the error code of the 400 answer. */
function parseSubmission(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { error: 'invalid-json' };
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).join() !== 'hex') {
    return { error: 'invalid-json' };
  }
  if (typeof body.hex !== 'string') return { error: 'invalid-hex' };
  const lower = body.hex.toLowerCase();
  if (!HEX_PATTERN.test(lower) || (body.hex !== lower && body.hex !== body.hex.toUpperCase())) {
    return { error: 'invalid-hex' };
  }
  return { hex: lower };
}

/**
 * The listener. `queue` is lib/queue.mjs, `rpc` the producer's node login (the node check, decoderawtransaction). It
 * does not judge witnesses: the outputs a transaction spends are not in it, and the node does when it mines. One token per
 * install, so the buckets are per token: POST `rate` (default 1/s, burst 10), GET `readRate` (10/s, burst 50).
 */
export function createSubmitServer({
  queue,
  rpc,
  token,
  rate = { ratePerS: 1, burst: 10 },
  readRate = { ratePerS: 10, burst: 50 },
  intervalS = 30,
  now = Date.now,
  log = () => {},
}) {
  const expected = digest(token);
  const writes = createBucket({ ...rate, now });
  const reads = createBucket({ ...readRate, now });

  function authorized(req) {
    const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '');
    return match !== null && timingSafeEqual(digest(match[1]), expected);
  }

  function limited(res, bucket) {
    const wait = bucket.take();
    if (wait === 0) return false;
    res.setHeader('retry-after', String(wait));
    sendJson(res, 429, { error: 'rate-limited' });
    return true;
  }

  async function submit(req, res) {
    const text = await readBody(req, MAX_BODY_BYTES);
    if (text === null) {
      sendJson(res, 413, { error: 'too-large' });
      return;
    }
    const parsed = parseSubmission(text);
    if (parsed.error) {
      sendJson(res, 400, { error: parsed.error });
      return;
    }
    // generateblock takes a 64-hex string as a mempool txid, never as a transaction (and such a transaction has no
    // input): refused before the node sees it.
    if (parsed.hex.length === 64) {
      sendJson(res, 400, { error: 'not-a-transaction', reason: 'a 32-byte transaction is not accepted' });
      return;
    }
    let decoded;
    try {
      await requireNetworkNode(rpc);
      decoded = await rpc('decoderawtransaction', [parsed.hex]);
    } catch (error) {
      if (error instanceof WrongNodeError) sendJson(res, 503, { error: 'node-unavailable', reason: error.message });
      else if (error.code === -22) sendJson(res, 400, { error: 'not-a-transaction', reason: error.message });
      else sendJson(res, 503, { error: 'node-unavailable' });
      return;
    }
    if (!Array.isArray(decoded.vin) || decoded.vin.length === 0) {
      sendJson(res, 400, { error: 'not-a-transaction', reason: 'a transaction without inputs is not accepted' });
      return;
    }
    const known = queue.get(decoded.txid);
    if (known) {
      sendJson(res, 200, publicRecord(known));
      return;
    }
    if (queue.full()) {
      res.setHeader('retry-after', String(intervalS));
      sendJson(res, 429, { error: 'queue-full' });
      return;
    }
    const entry = queue.add({ txid: decoded.txid, wtxid: decoded.hash, hex: parsed.hex });
    log(`submit: queued ${entry.txid}`);
    sendJson(res, 202, {
      txid: entry.txid,
      wtxid: entry.wtxid,
      status: entry.status,
      submittedAt: entry.submittedAt,
    });
  }

  function lookup(res, txid) {
    if (!TXID_PATTERN.test(txid)) {
      sendJson(res, 400, { error: 'invalid-txid' });
      return;
    }
    const entry = queue.get(txid);
    if (entry) sendJson(res, 200, publicRecord(entry));
    else sendJson(res, 404, { error: 'not-found' });
  }

  return createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    const one = /^\/v1\/submit\/([^/]+)$/.exec(path);
    if (path !== '/v1/submit' && !one) {
      sendJson(res, 404, { error: 'not-found' });
      return;
    }
    if (req.method !== (one ? 'GET' : 'POST')) {
      res.setHeader('allow', one ? 'GET' : 'POST');
      sendJson(res, 405, { error: 'method-not-allowed' });
      return;
    }
    if (!authorized(req)) {
      res.setHeader('www-authenticate', 'Bearer');
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }
    if (one) {
      if (!limited(res, reads)) lookup(res, one[1].toLowerCase());
      return;
    }
    if (!limited(res, writes)) await submit(req, res);
  });
}
