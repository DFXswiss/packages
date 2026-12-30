import type { WalletDestination } from '@dfx.swiss/core';
import type { BitcoinNetwork, SparkNetwork, WalletEnv } from '../../config/environment';
import { bitcoinOutputScript } from '../../signing/bitcoin-psbt';
import { bytesToHex } from '../../util/bytes';
import { WalletError } from '../../util/errors';
import {
  isSparkOpenCryptoPayUrl,
  readSparkLnurlTarget,
  sparkLnurlDirectHost,
  sparkLnurlServerHost,
} from './spark-lnurl-check';
import { parseSparkDestination, type SparkDestination } from './spark-send-check';

/**
 * The binding of a payment to what the user scanned (README "Scanned destination"). wallet-api's destination answer
 * (`POST /wallet/destination`) says what a scanned text is; the device does not take that answer's word for it. It
 * reads the scanned text itself and pays only what it read: the same invoice, Spark address or Bitcoin address, the
 * amount of the invoice or of a BIP-21 URI, and an LNURL-pay or a Lightning address only through the device's own
 * checks (a lookup of the DFX API with the direct check, D1, or the device's own fetch of a third-party server, D2).
 * Whatever the device cannot read is refused.
 */

/** A Lightning or Spark destination as the device read it. */
export type SparkScannedLightning =
  | { kind: 'bolt11'; network: SparkNetwork; invoice: string; amountSats?: number }
  | { kind: 'sparkAddress'; network: SparkNetwork; address: string }
  | {
      kind: 'lnurlPay' | 'lightningAddress';
      /** The URL of the pay request, as wallet-api names it in `normalized`. */
      url: string;
      address?: string;
      /** `service`: a link of the DFX API (a lookup with the direct check, D1); `device`: a third-party server (D2). */
      resolver: 'service' | 'device';
    };

/** A Bitcoin address as the device read it. */
export interface SparkScannedBitcoin {
  kind: 'bitcoinAddress';
  network: BitcoinNetwork;
  /** The address as scanned (a bech32 address in lower case); compared by its output script. */
  address: string;
}

/** A BIP-21 URI as the device read it: its address (if any), its `amount` in sats and its readable `lightning` value. */
export interface SparkScannedBip21 {
  kind: 'bip21';
  address?: SparkScannedBitcoin;
  amountSats?: number;
  lightning?: SparkScannedLightning;
}

export type SparkScannedDestination = SparkScannedLightning | SparkScannedBitcoin | SparkScannedBip21;

/** What a destination answer bound to the scanned text pays, as the device read it, with the amount of a URI. */
export interface SparkBoundDestination {
  read: SparkScannedDestination;
  paid: SparkScannedLightning | SparkScannedBitcoin;
  /** The `amount` of a scanned BIP-21 URI, in sats. */
  uriAmountSats?: number;
}

export type SparkScannedMismatch =
  /** The device cannot read the scanned text as anything it pays. */
  | 'unreadable'
  /** wallet-api names another kind of destination than the device read (a BOLT11 for a Lightning address, …). */
  | 'kind'
  /** wallet-api names another invoice, address or pay request than the scanned one. */
  | 'destination'
  /** wallet-api names another amount than the scanned invoice or URI. */
  | 'amount'
  /** wallet-api names another way to resolve an LNURL than the device's host rules give. */
  | 'resolver';

/** The destination to pay is not the one the user scanned; nothing was created or signed. */
export class SparkDestinationMismatchError extends WalletError {
  constructor(readonly mismatch: SparkScannedMismatch) {
    super('spark-destination-mismatch', `The destination is not the one that was scanned (${mismatch})`);
  }
}

function fail(mismatch: SparkScannedMismatch): never {
  throw new SparkDestinationMismatchError(mismatch);
}

export interface SparkScannedOptions {
  /** The environment: it decides which LNURL hosts are the DFX API (D1) and which third-party servers the device asks. */
  env: WalletEnv;
  /** The Bitcoin network of the wallet; without it a Bitcoin address of any network is read. */
  bitcoinNetwork?: BitcoinNetwork;
}

const SPARK_NETWORK_LIST: readonly SparkNetwork[] = ['mainnet', 'regtest'];
const BITCOIN_NETWORK_LIST: readonly BitcoinNetwork[] = ['mainnet', 'testnet4', 'regtest'];
const BTC_AMOUNT = /^(\d{1,8})(?:\.(\d{1,8}))?$/;

function sparkOf(destination: SparkDestination, network: SparkNetwork): SparkScannedLightning {
  if (destination.kind === 'spark') return { kind: 'sparkAddress', network, address: destination.address };
  return {
    kind: 'bolt11',
    network,
    invoice: destination.invoice,
    ...(destination.amountSats === undefined ? {} : { amountSats: destination.amountSats }),
  };
}

/** A BOLT11 invoice, a Spark address, or an LNURL-pay target of a host the device asks; undefined for anything else. */
function readLightning(text: string, env: WalletEnv): SparkScannedLightning | undefined {
  for (const network of SPARK_NETWORK_LIST) {
    try {
      return sparkOf(parseSparkDestination(text, network), network);
    } catch {
      // Not of this network.
    }
  }
  const target = readSparkLnurlTarget(text);
  if (!target) return undefined;
  const resolver = sparkLnurlDirectHost(target.url, env)
    ? 'service'
    : sparkLnurlServerHost(target.url, env)
      ? 'device'
      : undefined;
  if (!resolver) return undefined;
  return {
    kind: target.kind,
    url: target.url.toString(),
    ...(target.address ? { address: target.address } : {}),
    resolver,
  };
}

/** `address` as a Bitcoin address of `only` (or of any network), or undefined. */
function readBitcoin(address: string, only?: BitcoinNetwork): SparkScannedBitcoin | undefined {
  const network = (only ? [only] : BITCOIN_NETWORK_LIST).find((candidate) => {
    try {
      bitcoinOutputScript(address, candidate);
      return true;
    } catch {
      return false;
    }
  });
  // A bech32 address in its canonical lower case (an all-upper QR code reads the same).
  const canonical = /^(?:bc|tb|bcrt)1/i.test(address) ? address.toLowerCase() : address;
  return network ? { kind: 'bitcoinAddress', network, address: canonical } : undefined;
}

/** Whole sats of a BIP-21 `amount` in BTC (at most eight decimals); undefined for anything else. */
function btcToSats(text: string): number | undefined {
  const match = BTC_AMOUNT.exec(text);
  if (!match) return undefined;
  return Number(match[1]) * 100_000_000 + Number((match[2] ?? '').padEnd(8, '0'));
}

function readBip21(text: string, options: SparkScannedOptions): SparkScannedBip21 | undefined {
  const query = text.indexOf('?');
  const path = text.slice('bitcoin:'.length, query < 0 ? undefined : query);
  const params = new Map<string, string>();
  for (const pair of query < 0 ? [] : text.slice(query + 1).split('&')) {
    const equals = pair.indexOf('=');
    const key = (equals < 0 ? pair : pair.slice(0, equals)).toLowerCase();
    let value: string;
    try {
      value = decodeURIComponent(equals < 0 ? '' : pair.slice(equals + 1));
    } catch {
      return undefined;
    }
    // A parameter given twice, or a required one the device does not know, makes the URI unreadable (BIP-21).
    if (params.has(key) || key.startsWith('req-')) return undefined;
    params.set(key, value);
  }
  const amountText = params.get('amount');
  const amountSats = amountText === undefined ? undefined : btcToSats(amountText);
  const address = path === '' ? undefined : readBitcoin(path, options.bitcoinNetwork);
  const lightningText = params.get('lightning');
  const lightning = lightningText === undefined ? undefined : readLightning(lightningText, options.env);
  if ((amountText !== undefined && amountSats === undefined) || (path !== '' && !address) || (!address && !lightning)) {
    return undefined;
  }
  return {
    kind: 'bip21',
    ...(address ? { address } : {}),
    ...(amountSats === undefined ? {} : { amountSats }),
    ...(lightning ? { lightning } : {}),
  };
}

/**
 * Reads a scanned, pasted or typed text on the device, without any server: a BOLT11 invoice or a Spark address (of
 * either Spark network), an LNURL-pay or a Lightning address of a host the device asks (`resolver` `service` for the
 * DFX API of `env`, `device` for a public third-party server), a Bitcoin address (of `bitcoinNetwork`, or of any
 * network without it), or a BIP-21 URI with its address, `amount` and readable `lightning` value. Throws
 * {@link SparkDestinationMismatchError} `unreadable` for every other text.
 */
export function readSparkScannedDestination(text: string, options: SparkScannedOptions): SparkScannedDestination {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  const read = /^bitcoin:/i.test(trimmed)
    ? readBip21(trimmed, options)
    : (readLightning(trimmed, options.env) ?? readBitcoin(trimmed, options.bitcoinNetwork));
  return read ?? fail('unreadable');
}

function sameAmount(answered: unknown, expected: number | undefined): boolean {
  return answered === expected;
}

/**
 * wallet-api's answer names exactly this Lightning or Spark destination, with the amount `uriAmount` of a URI. Only what
 * the device reads as an OpenCryptoPay link may be marked as one, and only such a link may be one Bitcoin on-chain alone
 * pays (`family` `bitcoin`).
 */
function bindLightning(
  read: SparkScannedLightning,
  answer: WalletDestination,
  uriAmount: number | undefined,
  env: WalletEnv,
): void {
  const link = read.kind === 'lnurlPay' && isSparkOpenCryptoPayUrl(new URL(read.url), env);
  if (answer.openCryptoPay && !link) fail('kind');
  const bitcoinOnly = answer.openCryptoPay === true && answer.family === 'bitcoin';
  if ((answer.family !== 'spark' && !bitcoinOnly) || answer.kind !== read.kind) fail('kind');
  if (read.kind === 'bolt11') {
    if (answer.normalized !== read.invoice) fail('destination');
    const own = read.amountSats;
    const source = own !== undefined ? 'invoice' : uriAmount !== undefined ? 'uri' : undefined;
    const other = own !== undefined && uriAmount !== undefined && uriAmount !== own ? uriAmount : undefined;
    if (
      !sameAmount(answer.amountSats, own ?? uriAmount) ||
      answer.amountSource !== source ||
      !sameAmount(answer.uriAmountSats, other)
    ) {
      fail('amount');
    }
    return;
  }
  if (read.kind === 'sparkAddress') {
    if (answer.normalized !== read.address) fail('destination');
  } else {
    if (answer.normalized !== read.url || answer.address !== read.address) fail('destination');
    if (answer.resolver !== undefined && answer.resolver !== read.resolver) fail('resolver');
  }
  if (!sameAmount(answer.amountSats, uriAmount)) fail('amount');
}

function bindBitcoin(read: SparkScannedBitcoin, answer: WalletDestination, uriAmount: number | undefined): void {
  if (answer.family !== 'bitcoin' || answer.openCryptoPay) fail('kind');
  const script = (address: string) => bytesToHex(bitcoinOutputScript(address, read.network));
  let answered: string;
  try {
    answered = script(answer.normalized);
  } catch {
    return fail('destination');
  }
  if (answered !== script(read.address)) fail('destination');
  if (!sameAmount(answer.amountSats, uriAmount)) fail('amount');
}

/**
 * Binds wallet-api's destination answer to the scanned text: the device reads the text itself
 * ({@link readSparkScannedDestination}) and requires the answer to name exactly what it read: the same kind, the same
 * invoice, Spark address or pay request (and Lightning address), the same Bitcoin address (by its output script), the
 * amount of the invoice or of the BIP-21 URI and no other, and for an LNURL the `resolver` the device's host rules
 * give. `openCryptoPay` is taken only for a link the device reads as one itself. Of a BIP-21 URI the answer may name the
 * address or the readable `lightning` value, nothing else. Returns what is paid, as the device read it. Throws
 * {@link SparkDestinationMismatchError}: the payment is not offered.
 */
export function bindSparkScannedDestination(
  text: string,
  answer: WalletDestination,
  options: SparkScannedOptions,
): SparkBoundDestination {
  const read = readSparkScannedDestination(text, options);
  if (read.kind !== 'bip21') {
    if (read.kind === 'bitcoinAddress') bindBitcoin(read, answer, undefined);
    else bindLightning(read, answer, undefined, options.env);
    return { read, paid: read };
  }
  const uri = read.amountSats === undefined ? {} : { uriAmountSats: read.amountSats };
  if (answer.kind === 'bitcoinAddress') {
    if (!read.address) fail('kind');
    bindBitcoin(read.address, answer, read.amountSats);
    return { read, paid: read.address, ...uri };
  }
  if (!read.lightning) fail('kind');
  bindLightning(read.lightning, answer, read.amountSats, options.env);
  return { read, paid: read.lightning, ...uri };
}

/**
 * The binding inside the signer: a send of a destination that names the scanned text (`scanned` of the request) pays
 * only what the device reads in that text. The destination must be the scanned invoice or Spark address (or the
 * `lightning` value of a scanned BIP-21 URI), never a text the device reads as an LNURL or a Lightning address (those
 * are paid only through a lookup with the direct check, D1, or the device's own fetch, D2), and the amount of a BIP-21
 * URI is the amount sent. Throws {@link SparkDestinationMismatchError} before anything is created.
 */
export function checkSparkScannedSend(
  scanned: string,
  destination: SparkDestination,
  request: { amountSats?: number; amountFiat?: unknown; amountFromCode?: boolean },
  options: SparkScannedOptions,
): void {
  const read = readSparkScannedDestination(scanned, options);
  const target = read.kind === 'bip21' ? read.lightning : read;
  if (!target || (target.kind !== 'bolt11' && target.kind !== 'sparkAddress')) fail('kind');
  const paid = destination.kind === 'spark' ? destination.address : destination.invoice;
  if ((target.kind === 'bolt11' ? target.invoice : target.address) !== paid) fail('destination');
  const own = destination.kind === 'bolt11' ? destination.amountSats : undefined;
  const uri = read.kind === 'bip21' ? read.amountSats : undefined;
  if (own !== undefined) {
    if (request.amountFiat !== undefined || (request.amountSats ?? own) !== own) fail('amount');
  } else if (uri !== undefined) {
    if (request.amountFiat !== undefined || request.amountSats !== uri) fail('amount');
  } else if (request.amountFromCode) {
    // wallet-api named an amount for a destination whose scanned text names none: only an amount the user entered
    // goes with it.
    fail('amount');
  }
}
