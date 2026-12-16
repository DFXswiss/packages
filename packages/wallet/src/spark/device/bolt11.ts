import { bech32 } from '@scure/base';
import { WalletError } from '../../util/errors';

/**
 * Reads the amount of a BOLT11 invoice on the device, so that a send never takes the amount from the server (wallet-api
 * docs/spark-spike.md, 6.1). Only what the device needs is decoded: the bech32 checksum and the human-readable part
 * `ln` + currency + amount (BOLT #11). Only Bitcoin mainnet (`lnbc`) is accepted; regtest (`lnbcrt`), testnet (`lntb`)
 * and signet (`lntbs`) are refused.
 */

/**
 * Longest invoice accepted: the longest send destination wallet-api accepts (`POST /wallet/spark/send`, 2048
 * characters). BOLT #11 has no limit of its own; invoices seen in practice are far shorter.
 */
export const BOLT11_MAX_LENGTH = 2048;

/**
 * Fewest data words of an invoice: timestamp (7), signature with recovery id (104) and checksum (6), as wallet-api
 * requires. The bech32 decoder returns the words without the checksum.
 */
export const BOLT11_MIN_DATA_WORDS = 7 + 104 + 6;
const BECH32_CHECKSUM_WORDS = 6;

const HRP = /^lnbc(?:(0|[1-9][0-9]*)([munp]?))?$/;

/** Millisatoshis per unit of the multiplier; `p` is a tenth of a millisatoshi and handled apart. */
const MSAT_PER_UNIT: Readonly<Record<string, bigint>> = {
  '': BigInt(100_000_000_000),
  m: BigInt(100_000_000),
  u: BigInt(100_000),
  n: BigInt(100),
};

export interface Bolt11Info {
  /** The invoice in lower case, without a `lightning:` prefix. */
  invoice: string;
  /** Amount in millisatoshis; `undefined` for an invoice without amount. */
  amountMsat?: bigint;
}

function invalid(message: string): WalletError {
  return new WalletError('invalid-bolt11', message);
}

/** Normalizes and checks a BOLT11 invoice and reads its amount. Throws `invalid-bolt11`. */
export function decodeBolt11(text: string): Bolt11Info {
  if (typeof text !== 'string') throw invalid('Not a BOLT11 invoice');
  const invoice = text
    .trim()
    .toLowerCase()
    .replace(/^lightning:/, '');
  if (invoice.length > BOLT11_MAX_LENGTH) throw invalid('Invoice too long');
  let prefix: string;
  let words: number[];
  try {
    ({ prefix, words } = bech32.decode(invoice as `${string}1${string}`, BOLT11_MAX_LENGTH));
  } catch {
    throw invalid('Not a valid bech32 invoice');
  }
  if (words.length + BECH32_CHECKSUM_WORDS < BOLT11_MIN_DATA_WORDS) throw invalid('Invoice too short');
  const match = HRP.exec(prefix);
  if (!match) throw invalid('Not a Bitcoin mainnet invoice');
  const [, digits, multiplier] = match;
  if (digits === undefined) return { invoice };
  const amount = BigInt(digits);
  let amountMsat: bigint;
  if (multiplier === 'p') {
    if (amount % BigInt(10) !== BigInt(0)) throw invalid('Amount is not a whole millisatoshi');
    amountMsat = amount / BigInt(10);
  } else {
    amountMsat = amount * MSAT_PER_UNIT[multiplier];
  }
  if (amountMsat === BigInt(0)) throw invalid('Amount is zero');
  return { invoice, amountMsat };
}

/** Whole sats a payment of `amountMsat` costs: a fraction of a sat is rounded up. */
export function msatToSats(amountMsat: bigint): number {
  const sats = (amountMsat + BigInt(999)) / BigInt(1000);
  if (sats > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid('Amount too large');
  return Number(sats);
}
