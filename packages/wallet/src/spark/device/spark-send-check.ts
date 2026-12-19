import type {
  SparkWalletDestination,
  WalletFiatCurrency,
  WalletSparkAmountFiat,
  WalletSparkSend,
} from '@dfx.swiss/core';
import type { SparkNetwork } from '../../config/environment';
import { knownSparkNetwork, SPARK_NETWORKS } from '../../config/spark-network';
import type { SparkOperatorSet } from '../../config/spark-network';
import { decodeSparkAddress } from '../../derivation/spark-keys';
import { bytesToHex } from '../../util/bytes';
import { WalletError } from '../../util/errors';
import type { SdkPrepareTransferRequest, SdkTransferTarget, SdkUnsignedTransferPackage } from '../sdk-types';
import { decodeBolt11, msatToSats } from './bolt11';
import { checkSparkOperatorRecipients } from './spark-operators';

/**
 * The device's check of a prepared send before it signs (wallet-api docs/spark-spike.md, 6.1): the package must pay
 * exactly what the user confirmed on this device, to the receiver the user confirmed (or, for Lightning, to the pinned
 * SSP), without a fee for a Spark address, within the confirmed maximum, and before it expires.
 */

/**
 * A destination as the device read it from what the user pasted or scanned. These are the two kinds wallet-api accepts
 * for a send (`POST /wallet/spark/send`); it refuses everything else with `SparkDestinationUnsupported`.
 */
export type SparkDestination = SparkWalletDestination;

function unsupported(): WalletError {
  return new WalletError('spark-destination-unsupported', 'This destination cannot be paid from Spark');
}

function tryDecode<T>(decode: () => T): T | undefined {
  try {
    return decode();
  } catch {
    return undefined;
  }
}

/**
 * Reads a destination on the device: a plain Spark address or a BOLT11 invoice (with or without `lightning:`) of
 * `network` (default mainnet: `spark1…`, `lnbc…`; regtest: `sparkrt1…`, `lnbcrt…`), as wallet-api does. A destination
 * of the other network, Lightning addresses, LNURL strings, Bitcoin addresses, Spark invoices and BIP-21 URIs throw
 * `spark-destination-unsupported`: wallet-api refuses them, because paying them would make the SDK fetch data from a
 * third-party server first. An unknown network throws `invalid-network`.
 */
export function parseSparkDestination(text: string, network?: SparkNetwork): SparkDestination {
  const known = knownSparkNetwork(network);
  const { addressHrp, bolt11Hrp } = SPARK_NETWORKS[known];
  if (typeof text !== 'string') throw unsupported();
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();

  if (lower.startsWith(`${addressHrp}1`)) {
    const identity = tryDecode(() => decodeSparkAddress(lower, known));
    if (!identity) throw unsupported();
    return { kind: 'spark', address: lower, identityPublicKey: bytesToHex(identity) };
  }
  if (lower.startsWith(bolt11Hrp) || lower.startsWith(`lightning:${bolt11Hrp}`)) {
    const bolt11 = tryDecode(() => decodeBolt11(lower, known));
    if (!bolt11) throw unsupported();
    return bolt11.amountMsat === undefined
      ? { kind: 'bolt11', invoice: bolt11.invoice }
      : { kind: 'bolt11', invoice: bolt11.invoice, amountSats: msatToSats(bolt11.amountMsat) };
  }
  throw unsupported();
}

/** What the user confirmed on this device before the send was created. */
export interface SparkSendConfirmation {
  destination: SparkDestination;
  /**
   * The amount to send in sats. Required for every destination except a BOLT11 invoice that carries its own amount;
   * for such an invoice it must be absent or equal to the invoice amount.
   */
  amountSats?: number;
  /** Most the user agreed to pay in total (amount plus fee), in sats. */
  maxTotalSats: number;
}

export type SparkSendMismatch =
  | 'not-prepared'
  | 'expired'
  | 'package-type'
  | 'package-invalid'
  | 'amount-invalid'
  | 'target'
  | 'amount'
  /** A send to a Spark address carries a fee: its leaves all go to the receiver, so the fee would be theirs too. */
  | 'fee'
  | 'total'
  | 'receiver'
  /** The transfer names other operators or another threshold than the pinned ones. */
  | 'operators'
  | 'network'
  | 'fiat'
  | 'rate'
  /** The confirmed invoice carries no payment hash the device can read beyond doubt, so it builds no refund for it. */
  | 'payment-hash'
  /** A prepared send without a package names no leaf swap the user could confirm: no value in whole sats above zero. */
  | 'swap'
  /** wallet-api answered with another send than the one the device works on (a renewal, a read, a confirmation). */
  | 'send'
  /** The destination the send stores is not the destination the device shows. */
  | 'destination';

/** The prepared send does not match what the user confirmed; nothing was signed. */
export class SparkSendMismatchError extends WalletError {
  constructor(readonly mismatch: SparkSendMismatch) {
    super('spark-send-mismatch', `The prepared send does not match the confirmation (${mismatch})`);
  }
}

/**
 * The destination a send stores at wallet-api (an invoice in lower case, or the Spark address), refused with mismatch
 * `destination` unless it names exactly the destination the device shows: the Spark address, or the invoice in lower
 * case without a `lightning:` prefix (bech32 is case-insensitive, so the text is compared in lower case). Answers the
 * stored text, which the passkey confirmation of the send is bound to (`sparkSendConfirmationDigest`).
 */
export function checkSparkStoredDestination(destination: SparkDestination, stored: unknown): string {
  const shown = destination.kind === 'spark' ? destination.address : destination.invoice;
  if (typeof stored !== 'string' || stored.toLowerCase() !== shown.toLowerCase()) {
    throw new SparkSendMismatchError('destination');
  }
  return stored;
}

function isSats(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The amount the confirmation fixes: the invoice's own amount, or the amount the user entered. */
export function confirmedAmountSats(confirmation: SparkSendConfirmation): number | undefined {
  const { destination, amountSats } = confirmation;
  if (destination.kind === 'bolt11' && destination.amountSats !== undefined) {
    if (amountSats !== undefined && amountSats !== destination.amountSats) {
      throw new WalletError('spark-amount-invalid', 'The amount differs from the amount of the invoice');
    }
    return destination.amountSats;
  }
  return amountSats;
}

/** The currencies wallet-api converts a send amount from. */
export const SPARK_FIAT_CURRENCIES: readonly WalletFiatCurrency[] = Object.freeze(['chf', 'eur', 'usd'] as const);

/** At most nine digits before the point and two after it, no sign, no leading zero (as wallet-api reads it). */
const FIAT_AMOUNT = /^(0|[1-9][0-9]{0,8})(?:\.([0-9]{1,2}))?$/;

/**
 * The cents of a fiat amount the user entered (`"10.5"` and `"10.50"` are 1050). Throws `spark-amount-invalid` for
 * anything wallet-api would refuse as `SparkAmountInvalid`: another shape, an unknown currency, or zero.
 */
export function fiatAmountCents(amountFiat: unknown): number {
  const invalid = () => new WalletError('spark-amount-invalid', 'Not a fiat amount wallet-api converts');
  if (!isRecord(amountFiat) || typeof amountFiat.amount !== 'string') throw invalid();
  if (!(SPARK_FIAT_CURRENCIES as readonly unknown[]).includes(amountFiat.currency)) throw invalid();
  const match = FIAT_AMOUNT.exec(amountFiat.amount);
  if (!match) throw invalid();
  const cents = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  if (cents === 0) throw invalid();
  return cents;
}

/** Sats per bitcoin. */
const SATS_PER_BTC = 100_000_000;

/**
 * Checks the quote of a send whose amount the user entered in fiat, before the user is asked to confirm its sats:
 * the send must carry the fiat amount the user entered (`fiat` otherwise), a price of that currency (`rate`), and an
 * amount in sats that is this fiat amount at this price, rounded up as wallet-api does, the same in the stored
 * request and in the package (`rate`). The device cannot know the market price; it checks that what the user is
 * shown (fiat amount, price, sats) fits together, and the user confirms the sats. Returns the sats.
 */
export function checkSparkFiatQuote(
  send: Pick<WalletSparkSend, 'amountSats' | 'amountFiat' | 'rate' | 'amountSat'>,
  entered: WalletSparkAmountFiat,
): number {
  const cents = fiatAmountCents(entered);
  const stored = tryDecode(() => fiatAmountCents(send.amountFiat));
  if (stored !== cents || send.amountFiat?.currency !== entered.currency) throw new SparkSendMismatchError('fiat');

  const { rate, amountSat } = send;
  if (
    !isRecord(rate) ||
    rate.currency !== entered.currency ||
    typeof rate.price !== 'number' ||
    !Number.isFinite(rate.price) ||
    rate.price <= 0 ||
    typeof rate.time !== 'string'
  ) {
    throw new SparkSendMismatchError('rate');
  }
  if (!isSats(amountSat) || amountSat === 0 || send.amountSats !== amountSat) throw new SparkSendMismatchError('rate');
  // The exact conversion is wallet-api's (decimal arithmetic, rounded up to the next sat). Here: the same value in
  // floating point, so the sats may differ by the rounding step and by the error of a double.
  const expected = (cents / 100 / rate.price) * SATS_PER_BTC;
  if (Math.abs(amountSat - expected) > 1 + expected * 1e-9) throw new SparkSendMismatchError('rate');
  return amountSat;
}

/** Whether `target` is the destination the user confirmed. */
function targetMatches(target: SdkTransferTarget, destination: SparkDestination): boolean {
  switch (destination.kind) {
    case 'spark':
      return target.type === 'spark' && target.address === destination.address && !target.sparkInvoice;
    case 'bolt11':
      return (
        target.type === 'lightning' &&
        !target.lnurlPay &&
        typeof target.bolt11 === 'string' &&
        target.bolt11.toLowerCase() === destination.invoice
      );
  }
}

/**
 * Whether a send to `destination` may carry the fee `feeSat`. A transfer to a Spark address costs nothing: SDK 0.28.3
 * builds its package with a fee of 0 (`build_spark_package`), and the leaves of the package, worth amount plus fee, all
 * go to the receiver. A fee there would be more money for the receiver, shown to the user as a fee. A Lightning
 * payment pays its fee to the service provider; the user confirms it.
 */
function feeAllowed(destination: SparkDestination, feeSat: number): boolean {
  return destination.kind !== 'spark' || feeSat === 0;
}

/** Whether `destination` is one of `network`: the prefix of its address, or the currency of its invoice. */
function destinationOf(destination: SparkDestination, network: SparkNetwork): boolean {
  const decoded =
    destination.kind === 'spark'
      ? tryDecode(() => decodeSparkAddress(destination.address, network))
      : tryDecode(() => decodeBolt11(destination.invoice, network));
  return decoded !== undefined;
}

/**
 * Checks a prepared send against the confirmation and returns the transfer request the device may sign. Throws
 * {@link SparkSendMismatchError} on any difference; nothing is signed then. `network` (default mainnet) is the Spark
 * network of the session: the confirmed destination must be one of that network (`network` otherwise, so a package of
 * the other network is never signed), and the SSP a Lightning payment goes to is the one pinned for that network
 * unless `sspIdentityPublicKey` names another key. An unknown network throws `invalid-network`.
 */
export function checkSparkSend(
  send: Pick<WalletSparkSend, 'status' | 'expiresAt' | 'amountSat' | 'feeSat'> & { package: unknown },
  confirmation: SparkSendConfirmation,
  options: { now?: number; sspIdentityPublicKey?: string; network?: SparkNetwork; operators?: SparkOperatorSet } = {},
): SdkPrepareTransferRequest {
  const network = knownSparkNetwork(options.network);
  const now = options.now ?? Date.now();
  if (send.status !== 'prepared') throw new SparkSendMismatchError('not-prepared');
  const expiresAt = send.expiresAt ? Date.parse(send.expiresAt) : NaN;
  if (!(expiresAt > now)) throw new SparkSendMismatchError('expired');

  const pkg = send.package as SdkUnsignedTransferPackage;
  if (!isRecord(pkg)) throw new SparkSendMismatchError('package-invalid');
  if (pkg.type !== 'transfer') throw new SparkSendMismatchError('package-type');
  const transfer = pkg as Extract<SdkUnsignedTransferPackage, { type: 'transfer' }>;
  if (!isRecord(transfer.prepareTransfer) || !isRecord(transfer.target) || typeof transfer.target.type !== 'string') {
    throw new SparkSendMismatchError('package-invalid');
  }
  const { amountSat, feeSat, target } = transfer;
  // The row repeats amount and fee for display; both must be the package's.
  if (
    !isSats(amountSat) ||
    amountSat === 0 ||
    !isSats(feeSat) ||
    send.amountSat !== amountSat ||
    send.feeSat !== feeSat
  ) {
    throw new SparkSendMismatchError('amount-invalid');
  }

  if (!destinationOf(confirmation.destination, network)) throw new SparkSendMismatchError('network');
  if (!targetMatches(target, confirmation.destination)) throw new SparkSendMismatchError('target');
  if (!feeAllowed(confirmation.destination, feeSat)) throw new SparkSendMismatchError('fee');

  // The target is the invoice the user pasted, whose amount was decoded on the device (`parseSparkDestination`); the
  // server's amount is never taken. An amount-less invoice takes the amount the user entered.
  const confirmed = tryDecode(() => confirmedAmountSats(confirmation));
  if (confirmed === undefined || amountSat !== confirmed) throw new SparkSendMismatchError('amount');
  if (!isSats(confirmation.maxTotalSats) || amountSat + feeSat > confirmation.maxTotalSats) {
    throw new SparkSendMismatchError('total');
  }

  const ssp = (options.sspIdentityPublicKey ?? SPARK_NETWORKS[network].sspIdentityPublicKey).toLowerCase();
  const expected = confirmation.destination.kind === 'spark' ? confirmation.destination.identityPublicKey : ssp;
  if (byteArrayHex(transfer.prepareTransfer.receiverPublicKey) !== expected) {
    throw new SparkSendMismatchError('receiver');
  }
  // The signer encrypts the shares of the leaf key tweaks to the operator keys the package names and splits them
  // with its threshold: both must be the pinned ones (or those of a local network the session accepted).
  const operators = options.operators ?? SPARK_NETWORKS[network].operators;
  if (checkSparkOperatorRecipients(transfer.prepareTransfer, operators) !== undefined) {
    throw new SparkSendMismatchError('operators');
  }
  return transfer.prepareTransfer;
}

/**
 * Checks a prepared send that waits for its leaf swap (no package yet, `swap` set) against what the user asked for,
 * before the user is asked to confirm it, and returns what to show: the amount, the fee and the value the swap gives
 * to the service provider. The amount checks are those of {@link checkSparkSend}: the amount is the one the user
 * entered or the invoice carries (`amount`), amount plus fee stay within the confirmed maximum (`total`), and the
 * prepared send has not run out (`expired`). There is no package yet, so no receiver and no leaf is checked here: the
 * package that follows the swap goes through {@link checkSparkSend} like any other. Throws
 * {@link SparkSendMismatchError}; nothing is confirmed or signed then.
 */
export function checkSparkSwapSend(
  send: Pick<WalletSparkSend, 'status' | 'expiresAt' | 'amountSat' | 'feeSat' | 'swap'>,
  confirmation: SparkSendConfirmation,
  options: { now?: number } = {},
): { amountSat: number; feeSat: number; swapSats: number } {
  const now = options.now ?? Date.now();
  if (send.status !== 'prepared') throw new SparkSendMismatchError('not-prepared');
  const expiresAt = send.expiresAt ? Date.parse(send.expiresAt) : NaN;
  if (!(expiresAt > now)) throw new SparkSendMismatchError('expired');

  const { amountSat, feeSat } = send;
  if (!isSats(amountSat) || amountSat === 0 || !isSats(feeSat)) throw new SparkSendMismatchError('amount-invalid');
  const swapSats = isRecord(send.swap) ? send.swap.sats : undefined;
  if (!isSats(swapSats) || swapSats === 0) throw new SparkSendMismatchError('swap');
  if (!feeAllowed(confirmation.destination, feeSat)) throw new SparkSendMismatchError('fee');

  const confirmed = tryDecode(() => confirmedAmountSats(confirmation));
  if (confirmed === undefined || amountSat !== confirmed) throw new SparkSendMismatchError('amount');
  if (!isSats(confirmation.maxTotalSats) || amountSat + feeSat > confirmation.maxTotalSats) {
    throw new SparkSendMismatchError('total');
  }
  return { amountSat, feeSat, swapSats };
}

/** Hex of an SDK `number[]` byte field; `undefined` when an entry is not a byte. */
export function byteArrayHex(value: unknown): string | undefined {
  if (!Array.isArray(value) || !value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)) {
    return undefined;
  }
  return bytesToHex(Uint8Array.from(value as number[]));
}
