// The public faucet of the Waystone network (EXPERIMENTAL, regtest coins without value). It pays from its own P2TR
// key through the node's RPC on the loopback interface, with its own login that may call only getblockcount,
// scantxoutset and sendrawtransaction. It is separate from the account faucet of DFX wallet-api.
import { createServer } from 'node:http';
import { decodeSegwitAddress, segwitScript } from './bech32.mjs';
import { buildPayment, bytesToHex } from './tx.mjs';
import { HttpError, clientIp, readBody, sendJson } from './http.mjs';
import { COINBASE_MATURITY, HRP } from './network.mjs';

export const FAUCET_DEFAULTS = Object.freeze({
  defaultSats: 100_000,
  minSats: 10_000,
  maxSats: 1_000_000,
  feeSats: 1_000,
  perIpPerHour: 3,
  perAddressPerHour: 1,
  globalPerHour: 20,
  maxBodyBytes: 1024,
});

/** Inputs of the node that mean the coin is gone (spent elsewhere or never there). */
const GONE = /missing-inputs|bad-txns-inputs-missingorspent|txn-mempool-conflict|already in block chain/i;

export function createFaucet({ rpc, key, limiter, config = FAUCET_DEFAULTS, log = () => {} }) {
  let coins = [];
  let queue = Promise.resolve();
  const spendable = (coin, tip) => !coin.coinbase || tip + 1 - coin.height >= COINBASE_MATURITY;

  async function load() {
    const scan = await rpc('scantxoutset', ['start', [`raw(${bytesToHex(key.script)})`]]);
    coins = scan.unspents.map((u) => ({
      txid: u.txid,
      vout: u.vout,
      amount: BigInt(Math.round(u.amount * 1e8)),
      height: u.height,
      coinbase: u.coinbase === true,
    }));
    log(`faucet: ${coins.length} coins at height ${scan.height}`);
    return coins.length;
  }

  const balance = () => coins.reduce((sum, coin) => sum + coin.amount, 0n);

  function info() {
    return {
      network: 'Waystone (regtest-based, EXPERIMENTAL)',
      address: key.address,
      balanceSats: balance().toString(),
      coins: coins.length,
      amounts: { defaultSats: config.defaultSats, minSats: config.minSats, maxSats: config.maxSats },
      feeSats: config.feeSats,
      limits: {
        perIpPerHour: config.perIpPerHour,
        perAddressPerHour: config.perAddressPerHour,
        globalPerHour: config.globalPerHour,
        maxBodyBytes: config.maxBodyBytes,
      },
    };
  }

  function parseClaim(body) {
    let request;
    try {
      request = JSON.parse(body);
    } catch {
      throw new HttpError(400, 'invalid-json');
    }
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new HttpError(400, 'invalid-json');
    const decoded = decodeSegwitAddress(request.address, HRP);
    if (!decoded) throw new HttpError(400, 'invalid-address', { expected: `a segwit address of ${HRP} (bcrt1…)` });
    const amount = request.amount ?? config.defaultSats;
    if (!Number.isSafeInteger(amount) || amount < config.minSats || amount > config.maxSats) {
      throw new HttpError(400, 'invalid-amount', { minSats: config.minSats, maxSats: config.maxSats });
    }
    return { address: request.address.toLowerCase(), script: segwitScript(decoded.version, decoded.program), amount };
  }

  async function pay(ip, claim) {
    const verdict = limiter.check(ip, claim.address);
    if (!verdict.ok) {
      throw new HttpError(429, 'rate-limited', { reason: verdict.reason, retryAfter: verdict.retryAfter });
    }
    const tip = await rpc('getblockcount');
    const amount = BigInt(claim.amount);
    const need = amount + BigInt(config.feeSats);
    const candidates = coins
      .filter((coin) => coin.amount >= need && spendable(coin, tip))
      .sort((a, b) => Number(b.height > 0) - Number(a.height > 0) || (a.amount < b.amount ? 1 : -1));
    const coin = candidates[0];
    if (!coin) throw new HttpError(503, 'faucet-empty');
    const payment = buildPayment({ key, coin, toScript: claim.script, amount, fee: BigInt(config.feeSats) });
    try {
      await rpc('sendrawtransaction', [payment.hex]);
    } catch (error) {
      if (GONE.test(error.message)) coins = coins.filter((c) => c !== coin);
      log(`faucet: relay failed: ${error.message}`);
      throw new HttpError(502, 'relay-failed', { message: error.message });
    }
    coins = coins.filter((c) => c !== coin);
    if (payment.change) coins.push(payment.change);
    limiter.record(ip, claim.address);
    log(`faucet: paid ${claim.amount} sats to ${claim.address} in ${payment.txid}`);
    return { txid: payment.txid, address: claim.address, amountSats: claim.amount };
  }

  /** One claim at a time, so two claims never pick the same coin. */
  function claim(ip, body) {
    const run = queue.then(() => pay(ip, parseClaim(body)));
    queue = run.catch(() => {});
    return run;
  }

  return { load, info, claim, coins: () => coins };
}

export function createFaucetServer(faucet, config = FAUCET_DEFAULTS) {
  return createServer(async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    try {
      if (path === '/faucet/api/info' || path === '/faucet/api/health') {
        if (req.method !== 'GET') throw new HttpError(405, 'method-not-allowed');
        sendJson(res, 200, path.endsWith('health') ? { ok: true } : faucet.info());
      } else if (path === '/faucet/api/claim') {
        if (req.method !== 'POST') throw new HttpError(405, 'method-not-allowed');
        if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
          throw new HttpError(415, 'content-type-must-be-json');
        }
        const body = await readBody(req, config.maxBodyBytes);
        sendJson(res, 200, await faucet.claim(clientIp(req), body));
      } else {
        throw new HttpError(404, 'not-found');
      }
    } catch (error) {
      const known = error instanceof HttpError;
      const headers = known && error.status === 429 ? { 'retry-after': String(error.body.retryAfter) } : {};
      sendJson(res, known ? error.status : 500, known ? error.body : { error: 'internal-error' }, headers);
    }
  });
}
