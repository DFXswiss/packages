import type { WalletBitcoinSale, WalletSubmitConfirmation } from '@dfx.swiss/core';
import type { SignedBitcoinTransaction } from '../signing/bitcoin-psbt';
import type {
  BitcoinAccountSendParams,
  BitcoinSendOptions,
  BitcoinSendParams,
  PreparedBitcoinAccountSend,
  PreparedBitcoinCancel,
  PreparedBitcoinSend,
  PreparedBitcoinSpeedUp,
  SubmittableBitcoinPayment,
} from './bitcoin-send';

// What `BitcoinSend` keeps of the objects a caller hands it. Each property is read once and by its name, so an inherited
// one, a getter and one that is not enumerable count like any other: a limit or a check that a copy misses is one that
// does not hold. The lists are complete by their types: a new option or parameter fails the build until it is named here.

type KeysOf<T> = T extends unknown ? keyof T : never;
type Names<T> = Readonly<Record<KeysOf<T>, true>>;
/** Either form of a payment; who signs decides which part of it counts. */
type EitherSendParams = BitcoinSendParams & BitcoinAccountSendParams;

const OPTIONS: Names<BitcoinSendOptions<WalletSubmitConfirmation>> = {
  api: true,
  token: true,
  scan: true,
  submitAttempts: true,
  submitBackoffMs: true,
  now: true,
  confirmTransaction: true,
  keys: true,
  account: true,
  signer: true,
  beforeSign: true,
};
const OPTION_FUNCTIONS = ['submitBackoffMs', 'now', 'confirmTransaction', 'beforeSign'] as const;

const PARAMS: Names<BitcoinSendParams | BitcoinAccountSendParams> = {
  addresses: true,
  changeAddress: true,
  wallet: true,
  destination: true,
  amount: true,
  feeRate: true,
  feeRateSatPerVb: true,
  rbf: true,
  includeUnconfirmed: true,
  allowOwnDestination: true,
  maxFee: true,
  sale: true,
};

const SALE: Names<WalletBitcoinSale> = { currency: true, amount: true, payoutAccount: true };

/** Without `expiresAt`, which is for this device alone. */
const CONFIRMATION: Omit<Names<WalletSubmitConfirmation>, 'expiresAt'> = {
  challengeId: true,
  response: true,
  signature: true,
};

type Prepared = PreparedBitcoinSend | PreparedBitcoinAccountSend | PreparedBitcoinCancel | PreparedBitcoinSpeedUp;

const PAYMENT: Names<Prepared> = {
  blockchain: true,
  request: true,
  prepare: true,
  summary: true,
  feeRate: true,
  vsize: true,
  replaced: true,
  direction: true,
  originalFee: true,
  originalVsize: true,
  originalTxid: true,
  destination: true,
  amount: true,
};

const PREPARE: Names<Prepared['prepare']> = {
  prepareId: true,
  expiresAt: true,
  blockchain: true,
  psbt: true,
  txid: true,
  destination: true,
  amount: true,
  fee: true,
  feeRate: true,
  change: true,
  changeAddress: true,
  changeAddedToFee: true,
  vsize: true,
  rbf: true,
  totalInput: true,
  uneconomicalUtxos: true,
  inputs: true,
  outputs: true,
  feeRateLimits: true,
  fiat: true,
  packageFee: true,
  replacesTxid: true,
  refundAddress: true,
  refund: true,
  originalFee: true,
  originalAmount: true,
  originalTransaction: true,
  kind: true,
  currentTxid: true,
  parentTxid: true,
  currentFee: true,
  currentFeeRate: true,
  additionalFee: true,
  remaining: true,
  originalTransactionHex: true,
  addedInputs: true,
  versionTransactionsHex: true,
};

const SIGNED: Names<SignedBitcoinTransaction> = {
  network: true,
  inputs: true,
  outputs: true,
  fee: true,
  psbt: true,
  hex: true,
  txid: true,
};

/** The properties of `source` that `names` lists, each read once; what it does not have is absent. */
function named<T extends object>(source: T, names: object): T {
  const copy: Record<string, unknown> = {};
  for (const name of Object.keys(names)) {
    const value = (source as Record<string, unknown>)[name];
    if (value !== undefined) copy[name] = value;
  }
  return copy as T;
}

/** The options of a send, its functions bound to the caller's object: a method of a class keeps its `this`. */
export function sendOptions<C extends WalletSubmitConfirmation>(given: BitcoinSendOptions<C>): BitcoinSendOptions<C> {
  const options = named(given, OPTIONS);
  for (const name of OPTION_FUNCTIONS) {
    const run = options[name] as unknown;
    if (typeof run === 'function') options[name] = run.bind(given) as never;
  }
  return options;
}

/** The parameters of a payment, with its addresses and its sale as they are now. */
export function sendParams(given: BitcoinSendParams | BitcoinAccountSendParams): EitherSendParams {
  const params = named(given, PARAMS) as EitherSendParams;
  params.addresses = addressList(params.addresses);
  if (params.sale) params.sale = named(params.sale, SALE);
  return params;
}

/** A list of its own; anything else goes on as it is, for wallet-api to refuse. */
export function addressList(addresses: string[]): string[] {
  return Array.isArray(addresses) ? addresses.slice() : addresses;
}

/** The confirmation as wallet-api takes it. */
export function sentConfirmation(confirmation: WalletSubmitConfirmation): WalletSubmitConfirmation {
  return named(confirmation, CONFIRMATION);
}

/** A prepared payment and its signed transaction as a caller hands them back, which nothing outside can change. */
export function signedPayment<P extends SubmittableBitcoinPayment>(
  prepared: P,
  signed: SignedBitcoinTransaction,
): { payment: P; transaction: SignedBitcoinTransaction } {
  const payment = named(prepared, PAYMENT);
  payment.prepare = named(payment.prepare, PREPARE);
  const transaction = named(signed, SIGNED);
  for (const copy of [payment.prepare, payment, transaction]) Object.freeze(copy);
  return { payment, transaction };
}
