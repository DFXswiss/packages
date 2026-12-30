import type {
  SparkWalletLnurlInvoice,
  SparkWalletLnurlShown,
  WalletLnurlLookup,
  WalletLnurlOffer,
  WalletSparkSend,
} from '@dfx.swiss/core';
import { sha256 } from '@noble/hashes/sha2';
import { bech32 } from '@scure/base';
import type { SparkNetwork, WalletEnv } from '../../config/environment';
import { knownSparkNetwork, SPARK_NETWORKS } from '../../config/spark-network';
import { bytesToHex, utf8ToBytes } from '../../util/bytes';
import { WalletError } from '../../util/errors';
import { Bolt11Info, bolt11ExpiresAt, decodeBolt11, msatToSats } from './bolt11';
import type { SparkDestination } from './spark-send-check';

/**
 * The device's check of a scanned LNURL-pay or OpenCryptoPay link (README "Scan to pay"; wallet-api
 * docs/spark-scan-to-pay.md, section 2). wallet-api resolves the link in its sync service and hands the device an
 * offer with an invoice; the device trusts none of it. Before the user is asked it decodes the invoice itself and
 * checks it against the offer; before it signs it checks the expiry again and that the prepared send pays exactly this
 * invoice. What these checks cannot see, an invoice of the sync service's own with the genuine amount and metadata,
 * only the direct check (D1) at the end of this file catches. It is required for every send of a lookup: without the
 * app's `get` (`lnurlDirectCheck` of the session) such a send ends unsigned before anything is created.
 */

export type SparkLnurlMismatch =
  /** The lookup is not resolved to an offer with an invoice, or the offer is malformed (metadata, expiry). */
  | 'lnurl-offer'
  /** The invoice is no BOLT11 invoice the device can read, or its expiry cannot be read beyond doubt. */
  | 'lnurl-invoice'
  /** The invoice belongs to another Spark network than the session's. */
  | 'lnurl-network'
  /** The invoice's amount is missing, not whole sats, or not the amount of the offer. */
  | 'lnurl-amount'
  /** The invoice's description hash is not the SHA-256 of the offer's metadata. */
  | 'lnurl-description'
  /** The invoice carries no payment hash beyond doubt, or another one than the offer names. */
  | 'lnurl-payment-hash'
  /** The invoice or the offer's quote has run out (at the confirmation or before the signature). */
  | 'lnurl-expired'
  /** The send wallet-api prepared is not the send of this lookup and this invoice. */
  | 'lnurl-send'
  /** The direct check (D1) did not get exactly this invoice from the DFX API. */
  | 'lnurl-direct';

/** The scanned link's invoice does not pass the device's check; nothing was signed. */
export class SparkLnurlMismatchError extends WalletError {
  constructor(readonly mismatch: SparkLnurlMismatch) {
    super('spark-lnurl-mismatch', `The payment request does not pass the check of the device (${mismatch})`);
  }
}

function fail(mismatch: SparkLnurlMismatch): never {
  throw new SparkLnurlMismatchError(mismatch);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The DFX API's `text/plain` metadata of a payment link: `<payee> - <CCY> <amount>` (for example
 * `Coffeeshop - CHF 4.5`). Only this text names a payee and a fiat amount the invoice binds.
 */
export const DFX_PAYMENT_TEXT = /^(\S(?:.*\S)?) - ([A-Z]{3}) (\d+(?:\.\d+)?)$/;

/** What the device checked of a lookup: the invoice it pays, what the user is shown, and until when it may sign. */
export interface SparkLnurlCheck {
  /** The invoice in lower case: the destination of the send, and the only invoice the device pays for this lookup. */
  invoice: string;
  destination: Extract<SparkDestination, { kind: 'bolt11' }>;
  /** Unix milliseconds: the earliest of the invoice's expiry and the offer's. */
  expiresAt: number;
  shown: SparkWalletLnurlShown;
  /** The offer as checked; the direct check reads the quote from it. */
  offer: WalletLnurlOffer;
}

/** The one `text/plain` entry of LNURL metadata (LUD-06), or `undefined`. */
function plainDescription(metadata: string): string | undefined {
  let entries: unknown;
  try {
    entries = JSON.parse(metadata);
  } catch {
    return undefined;
  }
  if (!Array.isArray(entries)) return undefined;
  const plain = entries.filter(
    (entry) => Array.isArray(entry) && entry.length === 2 && entry[0] === 'text/plain' && typeof entry[1] === 'string',
  );
  return plain.length === 1 ? (plain[0][1] as string) : undefined;
}

/** The invoice decoded for `network`; another known network's invoice is `lnurl-network`, anything else `lnurl-invoice`. */
function decodeFor(bolt11: string, network: SparkNetwork): Bolt11Info {
  try {
    return decodeBolt11(bolt11, network);
  } catch {
    const elsewhere = (Object.keys(SPARK_NETWORKS) as SparkNetwork[]).some((other) => {
      try {
        decodeBolt11(bolt11, other);
        return true;
      } catch {
        return false;
      }
    });
    return fail(elsewhere ? 'lnurl-network' : 'lnurl-invoice');
  }
}

/**
 * Checks the offer of a resolved lookup before the user is asked (README "Scan to pay"): the device decodes the
 * invoice itself and requires an invoice of the session's network, with an amount in whole sats equal to the offer's,
 * a description hash equal to the SHA-256 of the offer's metadata (so the metadata text shown is the one the invoice
 * commits to), exactly one payment hash, the one the offer names, and an expiry that has not passed, nor has the
 * offer's. Throws {@link SparkLnurlMismatchError}.
 *
 * What it answers to show (`shown`) is only what the device verified: the description and, for a scanned link of the
 * DFX API of `env` ({@link sparkLnurlDirectHost}) whose description is its text of a payment link
 * (`<payee> - <CCY> <amount>`, {@link DFX_PAYMENT_TEXT}), the payee as `merchant` and the fiat amount as `fiat`, both
 * bound by the description hash; `merchant` and `fiat` are `null` otherwise, whatever wallet-api's offer names. `host`
 * is the host of the scanned text (`scanned`), empty without one; never the offer's `host`.
 */
export function checkSparkLnurlOffer(
  lookup: Pick<WalletLnurlLookup, 'id' | 'status' | 'offer'>,
  options: { network?: SparkNetwork; now?: number; scanned?: string; env?: WalletEnv } = {},
): SparkLnurlCheck {
  const network = knownSparkNetwork(options.network);
  const now = options.now ?? Date.now();
  const offer: unknown = lookup.offer;
  // A lookup names itself with a non-empty text id; anything else is a malformed answer, refused before it is shown.
  if (typeof lookup.id !== 'string' || lookup.id === '') fail('lnurl-offer');
  if (lookup.status !== 'invoice' || !isRecord(offer) || !isRecord(offer.invoice)) fail('lnurl-offer');
  const invoice = offer.invoice as Record<string, unknown>;
  const metadata = offer.metadata;
  if (typeof invoice.bolt11 !== 'string' || typeof metadata !== 'string') fail('lnurl-offer');
  const description = plainDescription(metadata);
  if (description === undefined) fail('lnurl-offer');

  const decoded = decodeFor(invoice.bolt11, network);
  const msat = decoded.amountMsat;
  if (
    msat === undefined ||
    !Number.isSafeInteger(invoice.amountMsat) ||
    msat % BigInt(1000) !== BigInt(0) ||
    msat !== BigInt(invoice.amountMsat as number) ||
    msatToSats(msat) !== invoice.amountSats
  ) {
    fail('lnurl-amount');
  }
  if (decoded.descriptionHash !== bytesToHex(sha256(utf8ToBytes(metadata)))) fail('lnurl-description');
  if (decoded.paymentHash === undefined || decoded.paymentHash !== invoice.paymentHash) fail('lnurl-payment-hash');

  const invoiceExpiry = bolt11ExpiresAt(decoded);
  if (invoiceExpiry === undefined) fail('lnurl-invoice');
  const offerExpiresAt = offer.expiresAt;
  if (offerExpiresAt !== undefined && typeof offerExpiresAt !== 'string') fail('lnurl-offer');
  const offerExpiry = offerExpiresAt === undefined ? undefined : Date.parse(offerExpiresAt);
  if (offerExpiry !== undefined && Number.isNaN(offerExpiry)) fail('lnurl-offer');
  const expiresAt = offerExpiry !== undefined && offerExpiry < invoiceExpiry ? offerExpiry : invoiceExpiry;
  if (!(expiresAt > now)) fail('lnurl-expired');

  const amountSats = msatToSats(msat as bigint);
  // Shown only what the device verified (README "Scan to pay"): payee and fiat amount from the metadata text the
  // invoice's description hash binds, never wallet-api's `merchant` and `fiat` next to it; the host from the scanned
  // text, never the offer's `host`.
  const link = options.scanned === undefined ? undefined : sparkLnurlPayRequestUrl(options.scanned);
  // The payee and fiat amount of the DFX API's text, only for a link the device itself reads as one of the DFX API.
  const dfx = link !== undefined && options.env !== undefined && sparkLnurlDirectHost(link, options.env);
  const bound = dfx ? DFX_PAYMENT_TEXT.exec(description) : null;
  return {
    invoice: decoded.invoice,
    destination: { kind: 'bolt11', invoice: decoded.invoice, amountSats },
    expiresAt,
    offer: offer as unknown as WalletLnurlOffer,
    shown: {
      lookupId: lookup.id,
      kind: String(offer.kind),
      description,
      merchant: bound ? { displayName: bound[1] } : null,
      fiat: bound ? { asset: bound[2], amount: Number(bound[3]) } : null,
      host: link?.hostname ?? '',
      amountSats,
      paymentHash: decoded.paymentHash as string,
      expiresAt: new Date(expiresAt).toISOString(),
    },
  };
}

/** Throws `lnurl-expired` once the invoice or the offer's quote has run out: no signature after that. */
export function checkSparkLnurlStillValid(check: Pick<SparkLnurlCheck, 'expiresAt'>, now: number): void {
  if (!(check.expiresAt > now)) fail('lnurl-expired');
}

/**
 * Throws `lnurl-send` unless the send wallet-api prepared is the send of this lookup and pays exactly the checked
 * invoice: its destination, and the invoice of the offer it stored with the send.
 */
export function checkSparkLnurlSend(
  check: Pick<SparkLnurlCheck, 'invoice' | 'shown'>,
  send: Pick<WalletSparkSend, 'destination' | 'lnurl'>,
): void {
  const stored = send.lnurl?.offer?.invoice?.bolt11;
  if (
    send.lnurl?.lookupId !== check.shown.lookupId ||
    send.destination !== check.invoice ||
    typeof stored !== 'string' ||
    stored.toLowerCase() !== check.invoice
  ) {
    fail('lnurl-send');
  }
}

// --- The direct check (owner decision D1 of 17.12.: yes) --------------------------------------------------------

/**
 * The direct check of wallet-api docs/spark-scan-to-pay.md, section 3: from the user's confirming click on, the
 * device asks the DFX API itself for the invoice of the scanned link and requires exactly the invoice it is about to
 * pay, before a leaf swap is confirmed and before the package is signed (a package after a swap is asked for anew). It is the only check that catches an invoice the sync
 * service made itself with the genuine amount and metadata. It is the second exception to rule 8 of wallet-api's
 * REVIEW.md (owner decision D1). This package sends nothing itself: the app passes `get` (its `fetch`); the hosts are
 * the package's own list per environment ({@link SPARK_LNURL_DIRECT_HOSTS}), never a host of a server's answer. The
 * check is required for every lookup, whatever its kind: without `get` a send of a lookup is refused with `spark-lnurl-unreachable` before the send is created, so nothing is created, asked or signed.
 */
export interface SparkLnurlDirectCheck {
  /** Sends one GET to `url` and answers its JSON; throws when no JSON answer came (a network error, CORS, a 4xx). */
  get: (url: string) => Promise<unknown>;
}

/**
 * The hosts of the DFX API the device asks itself, one per environment, fixed here as in wallet-api's
 * `src/config/lnurl-hosts.ts`: https, the default port, no user info. `loc` has none; there the local DFX API of the
 * Full-Stack harness is reached as {@link SPARK_LNURL_LOCAL_HOSTS} (http or https, any port), in `loc` only.
 */
export const SPARK_LNURL_DIRECT_HOSTS: Readonly<Record<WalletEnv, readonly string[]>> = Object.freeze({
  prd: Object.freeze(['api.dfx.swiss']),
  stg: Object.freeze(['stg.api.dfx.swiss']),
  dev: Object.freeze(['dev.api.dfx.swiss']),
  loc: Object.freeze([]),
});
export const SPARK_LNURL_LOCAL_HOSTS: readonly string[] = Object.freeze(['localhost', '127.0.0.1']);

/** The device's own request (D1) failed: no answer it could read came back. Nothing was signed. */
export class SparkLnurlUnreachableError extends WalletError {
  constructor() {
    super('spark-lnurl-unreachable', 'The device could not ask the server of the payment request itself');
  }
}

/** The origin of `url` is one the device asks itself in `env`: a listed DFX API host, or a local one in `loc`. */
export function sparkLnurlDirectHost(url: URL, env: WalletEnv): boolean {
  if (url.username !== '' || url.password !== '') return false;
  if (env === 'loc' && SPARK_LNURL_LOCAL_HOSTS.includes(url.hostname)) {
    return url.protocol === 'http:' || url.protocol === 'https:';
  }
  return url.protocol === 'https:' && url.port === '' && SPARK_LNURL_DIRECT_HOSTS[env].includes(url.hostname);
}

const LNURL_BECH32 = /^lnurl1[02-9ac-hj-np-z]+$/;
const LNURLP_PATH = /^(.*\/lnurlp)\/([A-Za-z0-9_-]+)$/;

/** The URL inside a scanned text: an LNURL, a link with an LNURL in `lightning`, or the URL itself. */
function scannedUrl(scanned: string): URL | undefined {
  const textOf = (raw: string) => raw.trim().replace(/^lightning:/i, '');
  const fromLnurl = (lnurl: string): URL | undefined => {
    const lower = lnurl.toLowerCase();
    if ((lnurl !== lower && lnurl !== lnurl.toUpperCase()) || !LNURL_BECH32.test(lower)) return undefined;
    try {
      const { words } = bech32.decode(lower as `${string}1${string}`, 4096);
      return new URL(new TextDecoder().decode(bech32.fromWords(words)));
    } catch {
      return undefined;
    }
  };
  const raw = textOf(scanned);
  if (/^lnurl1/i.test(raw)) return fromLnurl(raw);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const embedded = url.searchParams.get('lightning');
  return embedded === null ? url : fromLnurl(embedded);
}

/**
 * The URL of the device's own request (D1), built from what the user scanned, never from the server: the host must be
 * one the device asks itself in `env` ({@link sparkLnurlDirectHost}), the link a DFX pay request `…/lnurlp/<id>`; the
 * request is its callback `…/lnurlp/cb/<id>` on the scanned origin with the amount of the checked invoice and the
 * offer's quote. Throws `lnurl-direct` for a scanned text it cannot read that way (also the compact `plp` form, which
 * names no id).
 */
export function sparkLnurlDirectRequest(
  check: Pick<SparkLnurlCheck, 'destination' | 'offer'>,
  scanned: string | undefined,
  env: WalletEnv,
): string {
  const url = scanned === undefined ? undefined : scannedUrl(scanned);
  const path = url ? LNURLP_PATH.exec(url.pathname) : null;
  if (!url || !path || !sparkLnurlDirectHost(url, env)) {
    fail('lnurl-direct');
  }
  const request = new URL(`${url.origin}${path[1]}/cb/${path[2]}`);
  request.searchParams.set('amount', String((check.destination.amountSats as number) * 1000));
  if (check.offer.quote?.id) request.searchParams.set('quote', check.offer.quote.id);
  return request.toString();
}

// --- The direct check of a Lightning address or an LNURL-pay (owner decision D2 of 17.12.) ------------------------

/** Name suffixes of networks that are no public internet, as wallet-api's `publicLnurlHost`. */
const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.intranet', '.lan', '.home', '.corp', '.home.arpa'];
const HOST_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const LIGHTNING_ADDRESS = /^([a-z0-9._+-]+)@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/;

/**
 * A third-party LNURL server the device asks itself (owner decision D2): https, the default port, no user info, a public
 * name (two labels at least, no number as the top label, no local suffix; no IP literal), the same rule
 * as wallet-api's `publicLnurlHost`; also a DFX API host of {@link sparkLnurlDirectHost}.
 */
export function sparkLnurlServerHost(url: URL, env: WalletEnv): boolean {
  if (sparkLnurlDirectHost(url, env)) return true;
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') return false;
  const name = url.hostname.replace(/\.$/, '');
  const labels = name.split('.');
  return (
    labels.length >= 2 &&
    labels.every((label) => HOST_LABEL.test(label)) &&
    !/^\d+$/.test(labels[labels.length - 1]) &&
    !LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix))
  );
}

/** The pay request URL of a Lightning address (LUD-16), `https://<domain>/.well-known/lnurlp/<user>`. */
function addressOf(text: string): { url: URL; address: string } | undefined {
  const match = LIGHTNING_ADDRESS.exec(text.trim().toLowerCase());
  return match
    ? { url: new URL(`https://${match[2]}/.well-known/lnurlp/${match[1]}`), address: `${match[1]}@${match[2]}` }
    : undefined;
}

/** The pay request the user scanned: its URL and, for a Lightning address, the address. */
function scannedPayRequest(scanned: string): { url: URL; address?: string } | undefined {
  const text = scanned.trim().replace(/^lightning:/i, '');
  const address = addressOf(text);
  if (address) return address;
  if (/^lnurlp:\/\//i.test(text)) {
    try {
      return { url: new URL(text.replace(/^lnurlp:\/\//i, 'https://')) };
    } catch {
      return undefined;
    }
  }
  if (!/^lnurl1/i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return undefined;
    }
    const embedded = url.searchParams.get('lightning');
    if (embedded !== null && !/^lnurl1/i.test(embedded.trim())) return addressOf(embedded);
  }
  const url = scannedUrl(text);
  return url ? { url } : undefined;
}

/**
 * The URL of the pay request the user scanned, read on the device, never from a server answer: a Lightning address, an
 * LNURL, an `lnurlp://` URI (as https), a link or BIP-21 URI with one of them in `lightning`, or the URL itself.
 */
export function sparkLnurlPayRequestUrl(scanned: string): URL | undefined {
  return scannedPayRequest(scanned)?.url;
}

/** The `tag` values of LNURLs that are no pay request (LUD-04 login, LUD-08 fast withdraw, LUD-07 channel). */
const NOT_PAY_TAGS: readonly string[] = ['withdrawRequest', 'login', 'channelRequest'];
/** The paths of DFX API payment links that are pay requests as plain URLs, as wallet-api reads them. */
const DFX_PAY_PATH = /^\/v1\/(?:lnurlp\/[A-Za-z0-9_-]+|plp|paymentLink\/payment)$/;
/** Those of them that are an OpenCryptoPay link, as wallet-api's `openCryptoPayTarget` reads them. */
const OPEN_CRYPTO_PAY_PATH = /^\/v1\/(?:lnurlp\/plp?_[A-Za-z0-9_-]+|plp|paymentLink\/payment)$/;

/** Whether a pay request URL is an OpenCryptoPay link: a payment link or a payment of the DFX API of `env`. */
export function isSparkOpenCryptoPayUrl(url: URL, env: WalletEnv): boolean {
  return sparkLnurlDirectHost(url, env) && OPEN_CRYPTO_PAY_PATH.test(url.pathname);
}

/** An LNURL-pay or a Lightning address as the device reads it from the scanned text. */
export interface SparkLnurlTarget {
  kind: 'lnurlPay' | 'lightningAddress';
  /** The URL of the pay request, as wallet-api names it in `normalized`. */
  url: URL;
  /** For a Lightning address: the address in lower case. */
  address?: string;
}

/**
 * Reads the scanned text as an LNURL-pay target on the device, by the rules of wallet-api's `readLnurlTarget`: a
 * Lightning address (LUD-16), an LNURL in bech32 (LUD-01), an `lnurlp://` URI (as https), an https link with an LNURL in
 * its `lightning` parameter, or a DFX API payment-link URL. `undefined` for every other text, also for an LNURL that is
 * no pay request (withdraw, login, channel) or that is broken: such a text is never paid as an LNURL.
 */
export function readSparkLnurlTarget(scanned: string): SparkLnurlTarget | undefined {
  const text = scanned.trim().replace(/^lightning:/i, '');
  const address = addressOf(text);
  if (address) return { kind: 'lightningAddress', url: address.url, address: address.address };
  let url: URL | undefined;
  if (/^lnurl1/i.test(text)) {
    url = scannedUrl(text);
  } else if (/^lnurlp:\/\//i.test(text)) {
    url = httpUrl(text.replace(/^lnurlp:\/\//i, 'https://'));
  } else if (/^https?:\/\//i.test(text)) {
    const outer = httpUrl(text);
    const embedded = outer?.searchParams.get('lightning');
    if (embedded === null || embedded === undefined) {
      url = outer && DFX_PAY_PATH.test(outer.pathname) ? outer : undefined;
    } else {
      url = /^lnurl1/i.test(embedded) ? scannedUrl(embedded) : undefined;
    }
  }
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) return undefined;
  const tag = url.searchParams.get('tag');
  return tag !== null && NOT_PAY_TAGS.includes(tag) ? undefined : { kind: 'lnurlPay', url };
}

function httpUrl(text: string): URL | undefined {
  try {
    return new URL(text);
  } catch {
    return undefined;
  }
}

/** One GET of the device; every failure to get an answer is {@link SparkLnurlUnreachableError}. */
async function askServer(direct: SparkLnurlDirectCheck, url: URL): Promise<unknown> {
  try {
    return await direct.get(url.toString());
  } catch {
    throw new SparkLnurlUnreachableError();
  }
}

/** The callback URL of a pay request answer (`tag` `payRequest`), or `undefined`. */
function payRequestCallback(payRequest: unknown): URL | undefined {
  if (!isRecord(payRequest) || payRequest.tag !== 'payRequest' || typeof payRequest.callback !== 'string') {
    return undefined;
  }
  try {
    return new URL(payRequest.callback);
  } catch {
    return undefined;
  }
}

/**
 * The callback of a pay request answer, only on the origin of the pay request itself. The direct check of a DFX API
 * lookup keeps this rule: its pay request and callback are both the DFX API's.
 */
function sameOriginCallback(payRequest: unknown, origin: string): URL | undefined {
  const callback = payRequestCallback(payRequest);
  return callback && callback.origin === origin && callback.username === '' && callback.password === ''
    ? callback
    : undefined;
}

/**
 * Whether the device asks `callback` for the invoice of the pay request at `link` that it fetched itself (owner decision
 * D2, extended on 21.12.): LUD-06 lets a pay request name its callback on any host (Wallet of Satoshi answers on
 * `walletofsatoshi.com` with a callback on `livingroomofsatoshi.com`), so the callback is a server the device asks
 * itself ({@link sparkLnurlServerHost}: https, the default port, no user info, a public name), on the pay request's
 * origin or on another one. A local host of `loc` ({@link SPARK_LNURL_LOCAL_HOSTS}) is a callback only on the pay
 * request's own origin, never another server's. The invoice it answers is checked like every other
 * ({@link checkSparkLnurlInvoice}).
 */
function acceptedCallback(callback: URL, link: URL, env: WalletEnv): boolean {
  if (callback.username !== '' || callback.password !== '' || !sparkLnurlServerHost(callback, env)) return false;
  return callback.origin === link.origin || !SPARK_LNURL_LOCAL_HOSTS.includes(callback.hostname);
}

/** The invoice of a callback answer in lower case, or `undefined`. */
function callbackInvoice(answer: unknown): string | undefined {
  const pr = isRecord(answer) && typeof answer.pr === 'string' ? answer.pr.trim().toLowerCase() : undefined;
  return pr?.replace(/^lightning:/, '');
}

/**
 * The direct check of a lookup that is no OpenCryptoPay link: since the reversed flow of D2 wallet-api resolves only
 * links of the DFX API, so the device asks only a DFX API host ({@link sparkLnurlDirectHost}) for the pay request and its
 * callback and signs only exactly the invoice that callback answers. A Lightning address or an LNURL-pay of any other
 * server is no lookup: the device fetches its invoice itself ({@link fetchSparkLnurlInvoice}).
 */
async function checkSparkLnurlServer(
  check: Pick<SparkLnurlCheck, 'invoice' | 'destination'>,
  scanned: string | undefined,
  direct: SparkLnurlDirectCheck,
  env: WalletEnv,
): Promise<void> {
  const payUrl = scanned === undefined ? undefined : sparkLnurlPayRequestUrl(scanned);
  if (!payUrl || !sparkLnurlDirectHost(payUrl, env)) fail('lnurl-direct');
  const callback = sameOriginCallback(await askServer(direct, payUrl), payUrl.origin);
  if (!callback) fail('lnurl-direct');
  callback.searchParams.set('amount', String((check.destination.amountSats as number) * 1000));
  if (callbackInvoice(await askServer(direct, callback)) !== check.invoice) fail('lnurl-direct');
}

/**
 * The direct check of a lookup: for an OpenCryptoPay link (D1) the DFX API's callback of the scanned link with the
 * offer's quote, for every other lookup the pay request and callback of the DFX API. Throws `lnurl-direct` unless the
 * answer's `pr` is exactly the checked invoice, and {@link SparkLnurlUnreachableError} when no answer came: in both
 * cases nothing is signed.
 */
export async function checkSparkLnurlDirect(
  check: Pick<SparkLnurlCheck, 'invoice' | 'destination' | 'offer' | 'shown'>,
  scanned: string | undefined,
  direct: SparkLnurlDirectCheck,
  env: WalletEnv,
): Promise<void> {
  if (check.shown.kind !== 'openCryptoPay') {
    await checkSparkLnurlServer(check, scanned, direct, env);
    return;
  }
  const url = new URL(sparkLnurlDirectRequest(check, scanned, env));
  if (callbackInvoice(await askServer(direct, url)) !== check.invoice) fail('lnurl-direct');
}

// --- The reversed flow of a third-party Lightning address or LNURL-pay (owner decision D2 of 17.12.) ---------------

/**
 * The pay request of a Lightning address or an LNURL-pay that the device fetched itself from the server the user
 * scanned (owner decision D2): what the user is shown before entering the amount. `minSats` and `maxSats` are the whole
 * sats the server accepts.
 */
export interface SparkLnurlPayRequest {
  kind: 'lightningAddress' | 'lnurlPay';
  address?: string;
  /** The URL of the pay request, read from the scanned text. */
  link: string;
  host: string;
  /** The metadata exactly as the server answered: the invoice's description hash must be its SHA-256. */
  metadata: string;
  /** The one `text/plain` entry of `metadata`. */
  description: string;
  minSats: number;
  maxSats: number;
  /**
   * The callback: a host {@link sparkLnurlServerHost} accepts, on the pay request's origin or another one; a local host
   * of `loc` only on the pay request's own origin ({@link acceptedCallback}).
   */
  callback: string;
}

/** What the device checked of an invoice it fetched itself: the invoice it pays, what the user is shown, its expiry. */
export type SparkLnurlInvoiceCheck = Omit<SparkLnurlCheck, 'offer'>;

/**
 * Fetches the pay request of a scanned Lightning address or LNURL-pay from the scanned server itself (owner decision
 * D2): the URL comes from the scanned text, never from a server; the server must be a public https name
 * ({@link sparkLnurlServerHost}); the answer must be a pay request whose callback is a host {@link sparkLnurlServerHost}
 * accepts too (on the same origin or another host, LUD-06; a local host of `loc` only on the same origin;
 * {@link acceptedCallback}), metadata with exactly one `text/plain` entry, and a range
 * of at least one whole sat. Throws `lnurl-offer` for a scanned text it does
 * not read or a server or answer it does not accept, and {@link SparkLnurlUnreachableError} when no answer came.
 */
export async function fetchSparkLnurlPayRequest(
  scanned: string,
  direct: SparkLnurlDirectCheck,
  env: WalletEnv,
): Promise<SparkLnurlPayRequest> {
  const target = scannedPayRequest(scanned);
  if (!target || !sparkLnurlServerHost(target.url, env)) fail('lnurl-offer');
  const answer = (await askServer(direct, target.url)) as Record<string, unknown>;
  const callback = payRequestCallback(answer);
  if (!callback || !acceptedCallback(callback, target.url, env) || typeof answer.metadata !== 'string') {
    fail('lnurl-offer');
  }
  const metadata = answer.metadata;
  const description = plainDescription(metadata);
  const min = answer.minSendable;
  const max = answer.maxSendable;
  if (description === undefined || !Number.isSafeInteger(min) || !Number.isSafeInteger(max)) fail('lnurl-offer');
  const minSats = Math.max(1, Math.ceil((min as number) / 1000));
  const maxSats = Math.floor((max as number) / 1000);
  if (minSats > maxSats) fail('lnurl-offer');
  return {
    kind: target.address ? 'lightningAddress' : 'lnurlPay',
    ...(target.address ? { address: target.address } : {}),
    link: target.url.toString(),
    host: target.url.hostname,
    metadata,
    description,
    minSats,
    maxSats,
    callback: callback.toString(),
  };
}

/**
 * Checks an invoice the device fetched itself (owner decision D2), without any server: the pay request's URL is one the
 * device asks ({@link sparkLnurlServerHost}) and names `host`; the invoice is a BOLT11 of the session's network, for
 * exactly `amountSats` whole sats, with a description hash equal to the SHA-256 of `metadata` (which has one
 * `text/plain` entry), exactly one payment hash, and an expiry that has not passed. Throws
 * {@link SparkLnurlMismatchError}. The session runs it again on what the app hands over, so a changed invoice, amount
 * or metadata is refused before wallet-api is asked.
 */
export function checkSparkLnurlInvoice(
  invoice: SparkWalletLnurlInvoice,
  options: { env: WalletEnv; network?: SparkNetwork; now?: number },
): SparkLnurlInvoiceCheck {
  const network = knownSparkNetwork(options.network);
  const now = options.now ?? Date.now();
  if (!isRecord(invoice) || typeof invoice.bolt11 !== 'string' || typeof invoice.metadata !== 'string') {
    fail('lnurl-offer');
  }
  let link: URL;
  try {
    link = new URL(invoice.link);
  } catch {
    return fail('lnurl-offer');
  }
  if (!sparkLnurlServerHost(link, options.env) || link.hostname !== invoice.host) fail('lnurl-offer');
  const description = plainDescription(invoice.metadata);
  if (description === undefined) fail('lnurl-offer');
  if (!Number.isSafeInteger(invoice.amountSats) || invoice.amountSats < 1) fail('lnurl-amount');

  const decoded = decodeFor(invoice.bolt11.trim().replace(/^lightning:/i, ''), network);
  if (decoded.amountMsat !== BigInt(invoice.amountSats) * BigInt(1000)) fail('lnurl-amount');
  if (decoded.descriptionHash !== bytesToHex(sha256(utf8ToBytes(invoice.metadata)))) fail('lnurl-description');
  if (decoded.paymentHash === undefined) fail('lnurl-payment-hash');
  const expiresAt = bolt11ExpiresAt(decoded);
  if (expiresAt === undefined) fail('lnurl-invoice');
  if (!(expiresAt > now)) fail('lnurl-expired');

  const address = typeof invoice.address === 'string' ? invoice.address : undefined;
  return {
    invoice: decoded.invoice,
    destination: { kind: 'bolt11', invoice: decoded.invoice, amountSats: invoice.amountSats },
    expiresAt,
    shown: {
      lookupId: '',
      kind: address ? 'lightningAddress' : 'lnurlPay',
      ...(address ? { address } : {}),
      description,
      merchant: null,
      fiat: null,
      host: invoice.host,
      amountSats: invoice.amountSats,
      paymentHash: decoded.paymentHash as string,
      expiresAt: new Date(expiresAt).toISOString(),
    },
  };
}

/**
 * Fetches the invoice for `amountSats` from the callback of a pay request the device fetched itself (owner decision D2):
 * the amount must be whole sats within the server's range; the pay request and its callback must be servers the device
 * asks ({@link acceptedCallback}); the callback gets only the amount; the answer's invoice is
 * checked at once with {@link checkSparkLnurlInvoice}. Answers exactly what the app hands to `send({ lnurlInvoice })`.
 * Throws `lnurl-amount` for an amount out of range, `lnurl-offer` for a server that refuses or answers no invoice, a
 * mismatch of the check, and {@link SparkLnurlUnreachableError} when no answer came.
 */
export async function fetchSparkLnurlInvoice(
  payRequest: SparkLnurlPayRequest,
  amountSats: number,
  direct: SparkLnurlDirectCheck,
  options: { env: WalletEnv; network?: SparkNetwork; now?: number },
): Promise<SparkWalletLnurlInvoice> {
  if (!Number.isSafeInteger(amountSats) || amountSats < payRequest.minSats || amountSats > payRequest.maxSats) {
    fail('lnurl-amount');
  }
  let link: URL;
  let callback: URL;
  try {
    link = new URL(payRequest.link);
    callback = new URL(payRequest.callback);
  } catch {
    return fail('lnurl-offer');
  }
  if (!sparkLnurlServerHost(link, options.env) || !acceptedCallback(callback, link, options.env)) fail('lnurl-offer');
  callback.searchParams.set('amount', String(amountSats * 1000));
  const bolt11 = callbackInvoice(await askServer(direct, callback));
  if (bolt11 === undefined) fail('lnurl-offer');
  const invoice: SparkWalletLnurlInvoice = {
    kind: payRequest.kind,
    ...(payRequest.address ? { address: payRequest.address } : {}),
    link: payRequest.link,
    host: payRequest.host,
    metadata: payRequest.metadata,
    bolt11,
    amountSats,
  };
  checkSparkLnurlInvoice(invoice, options);
  return invoice;
}

/**
 * Throws `lnurl-send` unless the send wallet-api prepared pays exactly the invoice the device fetched itself: its
 * destination is that invoice, and it is no send of a lookup.
 */
export function checkSparkLnurlInvoiceSend(
  check: Pick<SparkLnurlInvoiceCheck, 'invoice'>,
  send: Pick<WalletSparkSend, 'destination' | 'lnurl'>,
): void {
  if (send.destination !== check.invoice || (send.lnurl !== undefined && send.lnurl !== null)) fail('lnurl-send');
}
