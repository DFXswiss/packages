import { bech32 } from '@scure/base';
import type { SparkNetwork } from '../../config/environment';
import { knownSparkNetwork, SPARK_NETWORKS } from '../../config/spark-network';
import { WalletError } from '../../util/errors';

/**
 * Reads the amount and the payment hash of a BOLT11 invoice on the device, so that a send never takes the amount from
 * the server (wallet-api docs/spark-spike.md, 6.1) and a receive shows only the invoice of its own payment hash. Only
 * what the device needs is decoded: the bech32 checksum, the human-readable part `ln` + currency + amount, the
 * timestamp and the tagged fields `p` (payment hash), `h` (description hash) and `x` (expiry) (BOLT #11); the last
 * two for the check of a scanned LNURL-pay invoice (`spark-lnurl-check.ts`). The signature of the invoice is not checked. Only the currency of the given Spark network is accepted: Bitcoin mainnet
 * (`lnbc`) by default, regtest (`lnbcrt`) for a regtest session; an invoice of the other network, testnet (`lntb`) and
 * signet (`lntbs`) are refused.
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

/** The human-readable part per network: its currency prefix (`SPARK_NETWORKS`), then an optional amount. */
function hrpPattern(network: SparkNetwork): RegExp {
  return new RegExp(`^${SPARK_NETWORKS[network].bolt11Hrp}(?:(0|[1-9][0-9]*)([munp]?))?$`);
}

const HRP: Readonly<Record<SparkNetwork, RegExp>> = Object.freeze({
  mainnet: hrpPattern('mainnet'),
  regtest: hrpPattern('regtest'),
});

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
  /**
   * The payment hash (tagged field `p`), 32 bytes as lower-case hex; `undefined` when the invoice does not carry
   * exactly one ({@link bolt11PaymentHash}).
   */
  paymentHash?: string;
  /** When the invoice was made, Unix seconds. */
  timestamp: number;
  /** Its expiry in seconds ({@link bolt11ExpirySeconds}); `undefined` when the device cannot read it beyond doubt. */
  expirySeconds?: number;
  /** The description hash (tagged field `h`), lower-case hex; `undefined` without exactly one. */
  descriptionHash?: string;
}

/** Data words of the timestamp (35 bits) and of the signature with its recovery id (520 bits). */
const TIMESTAMP_WORDS = 7;
const SIGNATURE_WORDS = 104;
/** Words of the type (one) and of the length (two) in front of every tagged field. */
const TAG_HEADER_WORDS = 3;
/** The tagged field `p`, the payment hash: type 1 and 52 words, 256 bits and four bits of padding. */
const PAYMENT_HASH_TAG = 1;
const PAYMENT_HASH_WORDS = 52;
const PAYMENT_HASH_BYTES = 32;

/**
 * Reads the payment hash from the data words of an invoice (without the checksum): the words between the timestamp
 * and the signature are tagged fields, each a type, a length in words and that many words (BOLT #11). The payment
 * hash is the field `p` of 52 words; as the specification asks of a reader, a `p` of another length is skipped.
 *
 * Returns the hash only when it is beyond doubt: the fields fill the space between timestamp and signature exactly,
 * and exactly one of them is a payment hash. An invoice with two is no valid invoice, and readers differ in which
 * one they take, so the device takes neither.
 */
export function bolt11PaymentHash(words: readonly number[]): string | undefined {
  return bolt11TaggedHash(words, PAYMENT_HASH_TAG);
}

/** The tagged field `h`, the SHA-256 of the description (LUD-06: of the LNURL metadata): type 23, 52 words. */
const DESCRIPTION_HASH_TAG = 23;
/** The tagged field `x`, the expiry in seconds from the timestamp: type 6. */
const EXPIRY_TAG = 6;
/** BOLT #11: an invoice without `x` expires one hour after its timestamp. */
export const BOLT11_DEFAULT_EXPIRY_SECONDS = 3600;
/** A longer expiry is held at 100 years (as wallet-api does), so it stays a safe integer and a date. */
export const BOLT11_MAX_EXPIRY_SECONDS = 100 * 365 * 24 * 60 * 60;

/**
 * Walks the tagged fields between timestamp and signature and calls `visit` with each type, length and data; false
 * when the fields do not fill that space exactly (a field runs into the signature).
 */
function walkTaggedFields(
  words: readonly number[],
  visit: (tag: number, length: number, data: readonly number[]) => void,
): boolean {
  const end = words.length - SIGNATURE_WORDS;
  let at = TIMESTAMP_WORDS;
  while (at < end) {
    // The type and the length of a field that starts in the last words before the signature are read from the
    // signature; the field then ends behind `end`.
    const tag = words[at];
    const length = words[at + 1] * 32 + words[at + 2];
    const start = at + TAG_HEADER_WORDS;
    at = start + length;
    if (at > end) return false;
    visit(tag, length, words.slice(start, at));
  }
  return true;
}

/** 52 words of five bits as the 32 bytes they carry (the last four bits are padding), lower-case hex. */
function hashOfWords(data: readonly number[]): string {
  let bits = '';
  for (const word of data) bits += word.toString(2).padStart(5, '0');
  let hash = '';
  for (let byte = 0; byte < PAYMENT_HASH_BYTES; byte++) {
    hash += parseInt(bits.slice(byte * 8, byte * 8 + 8), 2)
      .toString(16)
      .padStart(2, '0');
  }
  return hash;
}

/**
 * The 256-bit hash of the tagged field `tag` (52 words), only when it is beyond doubt: the fields fill the space
 * exactly and exactly one field of that type has 52 words (a field of another length is skipped, as BOLT #11 asks).
 */
function bolt11TaggedHash(words: readonly number[], tag: number): string | undefined {
  const found: string[] = [];
  const whole = walkTaggedFields(words, (type, length, data) => {
    if (type === tag && length === PAYMENT_HASH_WORDS) found.push(hashOfWords(data));
  });
  return whole && found.length === 1 ? found[0] : undefined;
}

/**
 * The description hash (tagged field `h`, the SHA-256 of the LNURL metadata for an LNURL-pay invoice), lower-case hex;
 * `undefined` unless the invoice carries exactly one, beyond doubt as for the payment hash.
 */
export function bolt11DescriptionHash(words: readonly number[]): string | undefined {
  return bolt11TaggedHash(words, DESCRIPTION_HASH_TAG);
}

/**
 * The expiry in seconds (tagged field `x`), {@link BOLT11_DEFAULT_EXPIRY_SECONDS} without one; `undefined` when the
 * fields do not fill their space or the invoice carries more than one `x` (readers differ in which one they take, so
 * the device takes none and treats the invoice as one whose expiry it cannot read).
 */
export function bolt11ExpirySeconds(words: readonly number[]): number | undefined {
  const found: number[] = [];
  const whole = walkTaggedFields(words, (type, _length, data) => {
    if (type === EXPIRY_TAG) {
      found.push(data.reduce((value, word) => Math.min(value * 32 + word, BOLT11_MAX_EXPIRY_SECONDS), 0));
    }
  });
  if (!whole || found.length > 1) return undefined;
  return found.length === 1 ? found[0] : BOLT11_DEFAULT_EXPIRY_SECONDS;
}

/** The timestamp of the invoice, Unix seconds: its first seven words (35 bits). */
export function bolt11Timestamp(words: readonly number[]): number {
  return words.slice(0, TIMESTAMP_WORDS).reduce((value, word) => value * 32 + word, 0);
}

/**
 * When the invoice expires, Unix milliseconds: its timestamp plus its expiry; `undefined` when its expiry cannot be
 * read beyond doubt ({@link bolt11ExpirySeconds}). From then on it can no longer be paid.
 */
export function bolt11ExpiresAt(info: Pick<Bolt11Info, 'timestamp' | 'expirySeconds'>): number | undefined {
  return info.expirySeconds === undefined ? undefined : (info.timestamp + info.expirySeconds) * 1000;
}

function invalid(message: string): WalletError {
  return new WalletError('invalid-bolt11', message);
}

/**
 * Normalizes and checks a BOLT11 invoice of `network` (default mainnet) and reads its amount. Throws
 * `invalid-bolt11`, also for an invoice of another network; an unknown network throws `invalid-network`.
 */
export function decodeBolt11(text: string, network?: SparkNetwork): Bolt11Info {
  const known = knownSparkNetwork(network);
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
  const match = HRP[known].exec(prefix);
  if (!match) throw invalid(`Not a Bitcoin ${known} invoice`);
  const [, digits, multiplier] = match;
  const hash = bolt11PaymentHash(words);
  const description = bolt11DescriptionHash(words);
  const expiry = bolt11ExpirySeconds(words);
  const fields = {
    ...(hash === undefined ? {} : { paymentHash: hash }),
    timestamp: bolt11Timestamp(words),
    ...(expiry === undefined ? {} : { expirySeconds: expiry }),
    ...(description === undefined ? {} : { descriptionHash: description }),
  };
  if (digits === undefined) return { invoice, ...fields };
  const amount = BigInt(digits);
  let amountMsat: bigint;
  if (multiplier === 'p') {
    if (amount % BigInt(10) !== BigInt(0)) throw invalid('Amount is not a whole millisatoshi');
    amountMsat = amount / BigInt(10);
  } else {
    amountMsat = amount * MSAT_PER_UNIT[multiplier];
  }
  if (amountMsat === BigInt(0)) throw invalid('Amount is zero');
  return { invoice, amountMsat, ...fields };
}

/** Whole sats a payment of `amountMsat` costs: a fraction of a sat is rounded up. */
export function msatToSats(amountMsat: bigint): number {
  const sats = (amountMsat + BigInt(999)) / BigInt(1000);
  if (sats > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid('Amount too large');
  return Number(sats);
}
