// EXPERIMENTAL Waystone live harness: the shape of wallet-api's live account answer (contract v2: WalletWaystoneLiveAccount
// of @dfx.swiss/core), checked field by field. `accountProblems` lists every field that is missing, extra or of another
// type, so that a contract drift between wallet-api and the packages fails with its name.

const HEX64 = /^[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const KEY_TYPES = Object.freeze(['secp521r1', 'secp256k1+secp521r1']);

const is = {
  int: (v) => Number.isSafeInteger(v) && v >= 0,
  hex64: (v) => typeof v === 'string' && HEX64.test(v),
  iso: (v) => typeof v === 'string' && ISO.test(v),
  uuid: (v) => typeof v === 'string' && UUID.test(v),
  string: (v) => typeof v === 'string' && v.length > 0,
  orNull: (check) => (v) => v === null || check(v),
  oneOf: (values) => (v) => values.includes(v),
};

const UTXO = { txid: is.hex64, vout: is.int, amountSats: is.int, height: is.int, confirmations: is.int };
const FAUCET_ENTRY = {
  id: is.uuid,
  status: is.oneOf(['queued', 'paid', 'failed']),
  txid: is.orNull(is.hex64),
  blockHash: is.orNull(is.hex64),
  height: is.orNull(is.int),
  reason: is.orNull(is.string),
  createdAt: is.iso,
};
const PAYMENT = {
  id: is.uuid,
  txid: is.hex64,
  status: is.oneOf(['queued', 'confirmed', 'rejected']),
  blockHash: is.orNull(is.hex64),
  height: is.orNull(is.int),
  reason: is.orNull(is.string),
  createdAt: is.iso,
};

/** The problems of `value` against `shape` (an object of checks or nested shapes), each with its path. */
export function shapeProblems(value, shape, path = '') {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [`${path || '.'}: not an object`];
  const problems = [];
  for (const [key, check] of Object.entries(shape)) {
    const here = path ? `${path}.${key}` : key;
    if (!Object.hasOwn(value, key)) problems.push(`${here}: missing`);
    else if (typeof check === 'function') {
      if (!check(value[key])) problems.push(`${here}: unexpected ${JSON.stringify(value[key])}`);
    } else if (Array.isArray(check)) {
      if (!Array.isArray(value[key])) problems.push(`${here}: not an array`);
      else value[key].forEach((item, i) => problems.push(...shapeProblems(item, check[0], `${here}[${i}]`)));
    } else problems.push(...shapeProblems(value[key], check, here));
  }
  for (const key of Object.keys(value))
    if (!Object.hasOwn(shape, key)) problems.push(`${path ? `${path}.` : ''}${key}: not in the contract`);
  return problems;
}

/** The contract v2 account; `explorerUrl` is http://127.0.0.1:<port>/ or null. */
export const ACCOUNT_SHAPE = Object.freeze({
  address: is.orNull((v) => typeof v === 'string' && v.startsWith('bcrt1z')),
  keyType: is.orNull(is.oneOf(KEY_TYPES)),
  balanceSats: is.int,
  utxos: [UTXO],
  faucet: { remaining: is.int, nextAt: is.orNull(is.iso), requests: [FAUCET_ENTRY] },
  payments: [PAYMENT],
  node: { status: is.oneOf(['ok', 'unavailable']), height: is.orNull(is.int) },
  explorerUrl: is.orNull((v) => typeof v === 'string' && /^http:\/\/127\.0\.0\.1:\d{2,5}\/$/.test(v)),
});

export const accountProblems = (account) => shapeProblems(account, ACCOUNT_SHAPE);

/** Calls `read` until `done(value)` holds; the last value, or an error naming `what` after `timeoutMs`. */
export async function waitFor(read, done, { what, timeoutMs = 300_000, intervalMs = 2_000, sleep } = {}) {
  const pause = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() - started >= timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await pause(intervalMs);
  }
}
