import type { WalletSparkSend } from '@dfx.swiss/core';
import { decodeSparkAddress } from '../../derivation/spark-keys';
import { bytesToHex } from '../../util/bytes';
import { WalletError } from '../../util/errors';
import type { SdkPrepareTransferRequest, SdkTransferTarget, SdkUnsignedTransferPackage } from '../sdk-types';
import { decodeBolt11, msatToSats } from './bolt11';
import { SPARK_SSP_IDENTITY_PUBLIC_KEY } from './spark-ssp';

/**
 * The device's check of a prepared send before it signs (wallet-api docs/spark-spike.md, 6.1): the package must pay
 * exactly what the user confirmed on this device, to the receiver the user confirmed (or, for Lightning, to the pinned
 * SSP), within the confirmed maximum, and before it expires.
 */

/**
 * A destination as the device read it from what the user pasted or scanned. These are the two kinds wallet-api accepts
 * for a send (`POST /wallet/spark/send`); it refuses everything else with `SparkDestinationUnsupported`.
 */
export type SparkDestination =
  | { kind: 'spark'; address: string; identityPublicKey: string }
  | { kind: 'bolt11'; invoice: string; amountSats?: number };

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
 * Reads a destination on the device: a plain mainnet Spark address or a mainnet BOLT11 invoice (with or without
 * `lightning:`), as wallet-api does. Lightning addresses, LNURL strings, Bitcoin addresses, Spark invoices and BIP-21
 * URIs throw `spark-destination-unsupported`: wallet-api refuses them, because paying them would make the SDK fetch
 * data from a third-party server first.
 */
export function parseSparkDestination(text: string): SparkDestination {
  if (typeof text !== 'string') throw unsupported();
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();

  if (lower.startsWith('spark1')) {
    const identity = tryDecode(() => decodeSparkAddress(lower));
    if (!identity) throw unsupported();
    return { kind: 'spark', address: lower, identityPublicKey: bytesToHex(identity) };
  }
  if (lower.startsWith('lnbc') || lower.startsWith('lightning:lnbc')) {
    const bolt11 = tryDecode(() => decodeBolt11(lower));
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
  | 'total'
  | 'receiver';

/** The prepared send does not match what the user confirmed; nothing was signed. */
export class SparkSendMismatchError extends WalletError {
  constructor(readonly mismatch: SparkSendMismatch) {
    super('spark-send-mismatch', `The prepared send does not match the confirmation (${mismatch})`);
  }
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
 * Checks a prepared send against the confirmation and returns the transfer request the device may sign. Throws
 * {@link SparkSendMismatchError} on any difference; nothing is signed then.
 */
export function checkSparkSend(
  send: Pick<WalletSparkSend, 'status' | 'expiresAt' | 'amountSat' | 'feeSat'> & { package: unknown },
  confirmation: SparkSendConfirmation,
  options: { now?: number; sspIdentityPublicKey?: string } = {},
): SdkPrepareTransferRequest {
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

  if (!targetMatches(target, confirmation.destination)) throw new SparkSendMismatchError('target');

  // The target is the invoice the user pasted, whose amount was decoded on the device (`parseSparkDestination`); the
  // server's amount is never taken. An amount-less invoice takes the amount the user entered.
  const confirmed = tryDecode(() => confirmedAmountSats(confirmation));
  if (confirmed === undefined || amountSat !== confirmed) throw new SparkSendMismatchError('amount');
  if (!isSats(confirmation.maxTotalSats) || amountSat + feeSat > confirmation.maxTotalSats) {
    throw new SparkSendMismatchError('total');
  }

  const ssp = (options.sspIdentityPublicKey ?? SPARK_SSP_IDENTITY_PUBLIC_KEY).toLowerCase();
  const expected = confirmation.destination.kind === 'spark' ? confirmation.destination.identityPublicKey : ssp;
  if (byteArrayHex(transfer.prepareTransfer.receiverPublicKey) !== expected) {
    throw new SparkSendMismatchError('receiver');
  }
  return transfer.prepareTransfer;
}

/** Hex of an SDK `number[]` byte field; `undefined` when an entry is not a byte. */
export function byteArrayHex(value: unknown): string | undefined {
  if (!Array.isArray(value) || !value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255)) {
    return undefined;
  }
  return bytesToHex(Uint8Array.from(value as number[]));
}
