import type {
  WalletEvmAction,
  WalletEvmPayment,
  WalletEvmPaymentFee,
  WalletEvmPaymentKind,
  WalletEvmSigning,
  WalletEvmUnsignedTransaction,
} from '@dfx.swiss/core';
import type { WalletEnv } from '../config/environment';
import type { EvmAddress } from '../derivation/evm-keys';
import { bytesToHex, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import { EVM_CALLS } from './evm-calls';
import { checkEvmTransactionWith, EvmTransactionSummary, PreparedEvmTransaction } from './evm-check';
import {
  checkFields,
  isObject,
  MAX_CALL_DATA_BYTES,
  parseAmount,
  parseEvmAddress,
  readFields,
  UINT256_LIMIT,
} from './evm-fields';
import type { EvmIntent, EvmTransferIntent } from './evm-intent';
import { evmAssetId, EvmNetwork, findEvmAsset } from './evm-networks';
import { decodeEvmTransaction, EvmTransactionFields } from './evm-transaction';

// What the device checks of a payment wallet-api prepared, before the user is asked and before anything is signed
// (`docs/evm-foundation.md` of DFXswiss/wallet-api, "What the device checks"). Pure functions; `EvmSend` calls them.

interface EvmAsset {
  asset: 'native' | { token: EvmAddress };
  recipient: EvmAddress;
}

/** What a payment did, as the app can keep it: JSON-safe. Nothing in it is secret. */
export interface EvmKeptPayment {
  asset: 'native' | { token: string };
  recipient: string;
  /** Base units as a decimal text. */
  amount: string;
  /** Decimal text. */
  nonce: string;
}

export interface EvmPaymentExpectation {
  kind: WalletEvmPaymentKind;
  network: Readonly<EvmNetwork>;
  env: WalletEnv;
  /** The address of the key that signs. */
  from: EvmAddress;
  /** What the user asked for; only for a payment. `max`: wallet-api names the amount, and the user confirms it. */
  asked?: EvmAsset & { amount: bigint | 'max' };
  /** What the app kept of the payment to replace; only for a speed-up or a cancel, and optional there. */
  kept?: EvmKeptPayment;
  /** The most the whole payment may cost in fees; without it only the ceiling of the answer counts. */
  maxFee?: bigint;
}

export interface CheckedEvmPayment {
  /** What is signed: built from what the user confirms, never read from the prepared transaction. */
  intent: EvmIntent;
  prepared: PreparedEvmTransaction;
  summary: Readonly<EvmTransactionSummary>;
  /** The highest fee of the payment, gas and L1 data fee together: the number the user confirms. */
  feeCeiling: bigint;
  l1DataFee: bigint;
  /** What the payment itself does, also for a cancel, whose own transaction moves nothing. */
  payment: Readonly<EvmKeptPayment>;
}

/** One payment has at most this many versions. */
const MAX_VERSIONS = 25;
/** The longest signed transaction that is decoded at all: the call data, and room for every other field. */
const MAX_TRANSACTION_BYTES = MAX_CALL_DATA_BYTES + 512;

const COMMON_FIELDS = ['type', 'chainId', 'nonce', 'to', 'value', 'data', 'gasLimit'] as const;
const FEE_FIELDS = {
  eip1559: ['maxFeePerGas', 'maxPriorityFeePerGas'],
  legacy: ['gasPrice'],
} as const;
const ALL_FIELDS = [...COMMON_FIELDS, ...FEE_FIELDS.eip1559, ...FEE_FIELDS.legacy] as const;

/**
 * The unsigned transaction of wallet-api as `checkEvmTransaction` takes it: every number of the answer (decimal text,
 * and a JSON number for the chain id and the nonce) as its one hex spelling. The transaction names no sender, so `from`
 * is the address that will sign; `checkEvmPayment` compares the one the payment names with it. A field the device does
 * not know is refused, as is any other spelling of a number.
 */
export function readUnsignedTransaction(given: WalletEvmUnsignedTransaction, from: EvmAddress): PreparedEvmTransaction {
  if (!isObject(given)) throw new WalletError('evm-unsupported-type', 'There is no unsigned transaction');
  const read = readFields(given, ALL_FIELDS);
  const { type } = read;
  if (type !== 'eip1559' && type !== 'legacy') {
    throw new WalletError('evm-unsupported-type', 'The transaction type is neither eip1559 nor legacy');
  }
  checkFields(given, read, [...COMMON_FIELDS, ...FEE_FIELDS[type]], `an unsigned ${type} transaction`);
  if (read.nonce === undefined || read.nonce === null) {
    throw new WalletError('evm-missing-nonce', 'The transaction has no nonce');
  }
  const common = {
    chainId: numberQuantity(read.chainId, 'chainId'),
    from,
    nonce: numberQuantity(read.nonce, 'nonce'),
    // The check reads both and refuses what is no address and no call data.
    to: read.to as string,
    data: read.data as string,
    value: decimalQuantity(read.value, 'value'),
    gasLimit: decimalQuantity(read.gasLimit, 'gasLimit'),
  };
  if (type === 'legacy') return { type: '0x0', ...common, gasPrice: decimalQuantity(read.gasPrice, 'gasPrice') };
  return {
    type: '0x2',
    ...common,
    maxFeePerGas: decimalQuantity(read.maxFeePerGas, 'maxFeePerGas'),
    maxPriorityFeePerGas: decimalQuantity(read.maxPriorityFeePerGas, 'maxPriorityFeePerGas'),
  };
}

/**
 * Checks a prepared payment against what was asked for and returns what will be signed. Everything that differs throws a
 * `WalletError`:
 *
 * 1. it is a payment, a speed-up or a cancel, as asked, was prepared for the address of the key that signs (`from`), and
 *    names what it does (`action`) as asked;
 * 2. the unsigned transaction does exactly that, on the chain of the environment, by the check of `checkEvmTransaction`;
 * 3. the highest gas fee and the L1 data fee together are within the ceiling the user will confirm;
 * 4. the signing hash of the answer is the one this device computes;
 * 5. for a speed-up or a cancel, transactions this device signed itself prove what is replaced ({@link proveReplaced}).
 */
export function checkEvmPayment(
  answer: Readonly<WalletEvmPayment>,
  expected: Readonly<EvmPaymentExpectation>,
): CheckedEvmPayment {
  const { network, env, from, kind } = expected;
  const { chainId } = network;
  if (answer.kind !== kind) throw mismatch(`The answer is no ${kind}`);
  // The nonce was read for this address; for the key of another one it says nothing.
  if (parseEvmAddress(answer.from, 'from') !== from) {
    throw new WalletError('evm-wrong-sender', `The payment was not prepared for ${from}`);
  }
  const action = readAction(answer.action, expected);

  const { feeCeiling, l1DataFee } = readFee(answer.fee, expected);
  // What the L1 data fee takes of the ceiling is not there for gas. The device cannot verify that fee itself: the
  // network charges it from the size of the transaction, and no field of the signature bounds it.
  const maxFee = feeCeiling - l1DataFee;

  const transfer: EvmTransferIntent = { action: 'transfer', chainId, from, ...action, maxFee };
  const signing = answer.signing as WalletEvmSigning | null;
  if (!isObject(signing)) throw mismatch('The answer has nothing to sign');
  const prepared = readUnsignedTransaction(signing.transaction, from);

  let intent: EvmIntent = transfer;
  let replaced: EvmTransactionFields | undefined;
  if (kind !== 'payment') {
    replaced = proveReplaced(answer.versionTransactions, transfer, kind, env);
    const { nonce: replacedNonce } = replaced;
    intent =
      kind === 'speedUp'
        ? { ...transfer, action: 'speedUp', replacedNonce }
        : { action: 'cancel', chainId, from, maxFee, replacedNonce };
  }
  const { summary, transaction } = checkEvmTransactionWith(EVM_CALLS, intent, prepared, env);
  if (typeof signing.signingHash !== 'string' || signing.signingHash.toLowerCase() !== summary.signingHash) {
    throw new WalletError('evm-wrong-signing-hash', 'The signing hash of the answer is not that of its transaction');
  }
  if (replaced) checkRaised(replaced, transaction);
  // The review shows it and the app keeps it: frozen as a whole, and its token is an object of its own.
  const payment = Object.freeze({
    asset: action.asset === 'native' ? action.asset : Object.freeze({ ...action.asset }),
    recipient: action.recipient,
    amount: action.amount.toString(),
    nonce: summary.nonce.toString(),
  });
  if (expected.kept) checkKept(payment, expected.kept);
  return { intent, prepared, summary, feeCeiling, l1DataFee, payment };
}

/** What the payment does, by the assets this package knows; compared with what was asked for. */
function readAction(action: WalletEvmAction, { network, asked }: EvmPaymentExpectation): EvmAsset & { amount: bigint } {
  if (!isObject(action) || action.type !== 'transfer') {
    throw new WalletError('evm-unknown-action', 'The payment does something this device does not know');
  }
  const asset = findEvmAsset(network, action.assetId);
  if (!asset) throw new WalletError('evm-contract-not-pinned', 'The asset is none this device knows on the network');
  // The spelling is checked with the intent.
  const recipient = action.recipient as EvmAddress;
  const amount = readDecimal(action.amount, 'amount');
  if (asked) {
    const contract = asked.asset === 'native' ? undefined : asked.asset.token;
    if (action.assetId !== evmAssetId(network, contract)) throw mismatch('The answer is about another asset');
    if (recipient !== asked.recipient) throw mismatch('The answer is about another recipient');
    if (asked.amount !== 'max' && amount !== asked.amount) throw mismatch('The answer is about another amount');
  }
  return { asset, recipient, amount };
}

function readFee(fee: WalletEvmPaymentFee | null, { network, maxFee }: EvmPaymentExpectation) {
  if (!isObject(fee)) throw mismatch('The answer names no fee');
  if (fee.assetId !== evmAssetId(network)) throw mismatch('The fee is not in the coin of the network');
  const feeCeiling = readDecimal(fee.ceiling, 'fee.ceiling');
  const l1DataFee = readDecimal(fee.l1DataFee, 'fee.l1DataFee');
  if (l1DataFee > feeCeiling) {
    throw new WalletError('evm-fee-too-high', `The L1 data fee ${l1DataFee} is above the ceiling ${feeCeiling}`);
  }
  if (maxFee !== undefined && feeCeiling > maxFee) {
    throw new WalletError('evm-fee-too-high', `The fee can reach ${feeCeiling} wei, allowed are ${maxFee}`);
  }
  return { feeCeiling, l1DataFee };
}

/**
 * Proves with this device's own signatures what a speed-up or a cancel replaces, so that no answer can make a second
 * payment of it. `versions` are the signed transactions of the payment so far, from the payment itself to the newest.
 * Each is signed by the own key for the same chain and nonce. Each does what `payment` says; for a cancel all but the
 * first may be an earlier cancel instead. Returns the newest one. It needs nothing the app kept, so it holds on a second
 * device as well.
 *
 * Its limit: it proves what is in the list, not that the list is complete. A version wallet-api leaves out, such as an
 * earlier cancel, goes unnoticed, and `kept` does not help: it names the payment (asset, recipient, amount, nonce), which
 * a cancel shares, and no version of it. A speed-up can then revive a payment the user had stopped, and the fees are
 * compared with the newest listed version only. The nonce is that of the payment all the same, so at most one of all
 * versions, listed or not, gets into a block, and the user confirms the payment in the review again. The device holds
 * nothing it could check this with: it stores no version it signed.
 */
function proveReplaced(
  versions: readonly string[],
  payment: EvmTransferIntent,
  kind: 'speedUp' | 'cancel',
  env: WalletEnv,
): EvmTransactionFields {
  if (!Array.isArray(versions) || versions.length === 0 || versions.length > MAX_VERSIONS) {
    throw unproven('The answer does not have the transactions it replaces');
  }
  const { chainId, from } = payment;
  const maxFee = UINT256_LIMIT - 1n;
  let nonce: bigint | undefined;
  let newest: EvmTransactionFields | undefined;
  for (const [i, version] of versions.entries()) {
    try {
      const { sender, transaction } = decodeEvmTransaction(readTransactionBytes(version));
      if (sender !== from) throw new WalletError('evm-wrong-sender', 'Another key signed it');
      nonce ??= transaction.nonce;
      if (transaction.nonce !== nonce) throw new WalletError('evm-wrong-nonce', 'It has another nonce');
      const isCancel = kind === 'cancel' && i > 0 && transaction.to === from && transaction.value === 0n;
      const intent: EvmIntent = isCancel
        ? { action: 'cancel', chainId, from, maxFee, replacedNonce: nonce }
        : { ...payment, maxFee };
      checkEvmTransactionWith(EVM_CALLS, intent, preparedOf(transaction, from), env);
      newest = transaction;
    } catch (cause) {
      throw unproven('A transaction the answer names as replaced is not one of this payment', cause);
    }
  }
  return newest as EvmTransactionFields;
}

/** The bytes of a signed transaction in hex. */
export function readTransactionBytes(text: unknown): Uint8Array {
  if (typeof text !== 'string' || text.length > 2 + 2 * MAX_TRANSACTION_BYTES || !/^0x(?:[0-9a-f]{2})+$/.test(text)) {
    throw new WalletError('invalid-evm-transaction', 'It is no 0x-prefixed lower-case hex, or too long');
  }
  return hexToBytes(text.slice(2));
}

function preparedOf(transaction: EvmTransactionFields, from: EvmAddress): PreparedEvmTransaction {
  const common = {
    chainId: quantity(BigInt(transaction.chainId)),
    from,
    nonce: quantity(transaction.nonce),
    to: transaction.to,
    value: quantity(transaction.value),
    data: `0x${bytesToHex(transaction.data)}`,
    gasLimit: quantity(transaction.gasLimit),
  };
  if (transaction.type === 'legacy') return { type: '0x0', ...common, gasPrice: quantity(transaction.gasPrice) };
  return {
    type: '0x2',
    ...common,
    maxFeePerGas: quantity(transaction.maxFeePerGas),
    maxPriorityFeePerGas: quantity(transaction.maxPriorityFeePerGas),
  };
}

/** A network takes a replacement only when it pays more, in both fees; how much more is up to its nodes. */
function checkRaised(replaced: EvmTransactionFields, by: EvmTransactionFields): void {
  const [oldFee, oldTip] = feesOf(replaced);
  const [newFee, newTip] = feesOf(by);
  if (newFee <= oldFee || newTip <= oldTip) {
    throw new WalletError('evm-fee-not-raised', 'The transaction does not pay more than the one it replaces');
  }
}

/** The whole gas price of a legacy transaction is its tip. */
function feesOf(transaction: EvmTransactionFields): [maxFeePerGas: bigint, maxPriorityFeePerGas: bigint] {
  return transaction.type === 'legacy'
    ? [transaction.gasPrice, transaction.gasPrice]
    : [transaction.maxFeePerGas, transaction.maxPriorityFeePerGas];
}

/** The payment wallet-api replaces must be the one the app meant. */
function checkKept(payment: EvmKeptPayment, kept: EvmKeptPayment): void {
  const line = ({ asset, recipient, amount, nonce }: EvmKeptPayment) =>
    [asset === 'native' ? asset : asset.token, recipient, amount, nonce].join(' ').toLowerCase();
  if (line(payment) !== line(kept)) throw mismatch('The answer replaces another payment than the one that was kept');
}

function readDecimal(value: unknown, field: string): bigint {
  if (typeof value !== 'string') throw invalidNumber(field);
  try {
    return parseAmount(value, field);
  } catch {
    throw invalidNumber(field);
  }
}

function decimalQuantity(value: unknown, field: string): string {
  return quantity(readDecimal(value, field));
}

function numberQuantity(value: unknown, field: string): string {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw invalidNumber(field);
  return quantity(BigInt(value as number));
}

function quantity(value: bigint): string {
  return `0x${value.toString(16)}`;
}

function invalidNumber(field: string): WalletError {
  return new WalletError('evm-invalid-number', `${field} is not a whole number as wallet-api writes it`);
}

function unproven(message: string, cause?: unknown): WalletError {
  return new WalletError('evm-replacement-unproven', message, cause === undefined ? undefined : { cause });
}

function mismatch(message: string): WalletError {
  return new WalletError('prepare-mismatch', message);
}
