import type {
  WalletBitcoinFeeRateLimits,
  WalletBitcoinPackageFee,
  WalletBitcoinPrepareInput,
  WalletBitcoinPrepareOutput,
  WalletBitcoinSale,
  WalletBitcoinSubmitResponse,
  WalletCredentialDescriptorJSON,
  WalletEmailConfirmationKeyParameters,
  WalletPassphraseKdf,
  WalletPaymentSwap,
  WalletSubmitConfirmation,
  WalletTransactionConfirmationBeginResponse,
} from '@dfx.swiss/core';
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

export type KeysOf<T> = T extends unknown ? keyof T : never;
export type Names<T> = Readonly<Record<KeysOf<T>, true>>;
/** Either form of a payment; who signs decides which part of it counts. */
type EitherSendParams = BitcoinSendParams & BitcoinAccountSendParams;

/** Without `now`, which nothing reads. */
const OPTIONS: Omit<Names<BitcoinSendOptions<WalletSubmitConfirmation>>, 'now'> = {
  api: true,
  token: true,
  scan: true,
  submitAttempts: true,
  submitBackoffMs: true,
  checkTimeoutMs: true,
  confirmTransaction: true,
  keys: true,
  account: true,
  signer: true,
  beforeSign: true,
};
const OPTION_FUNCTIONS = ['submitBackoffMs', 'confirmTransaction', 'beforeSign'] as const;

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
  swap: true,
};

const SALE: Names<WalletBitcoinSale> = { currency: true, amount: true, payoutAccount: true };
/** The fields of the swap a payment names, of a Bitcoin payment and of a Spark send; wallet-api refuses any other. */
export const SWAP: Names<WalletPaymentSwap> = { orderUid: true, targetAssetId: true, targetAmount: true };

/** Without `expiresAt`, which wallet-api does not take back. */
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
export function named<T extends object>(source: T, names: object): T {
  const copy: Record<string, unknown> = {};
  for (const name of Object.keys(names)) {
    const value = (source as Record<string, unknown>)[name];
    if (value !== undefined) copy[name] = value;
  }
  return copy as T;
}

// What wallet-api answered. The device checks such an answer and then shows, signs and sends it, so all of that must see
// one and the same: each field is read once, before the first check, and nothing reads the answer itself any more.

/** The fields of an answer; `true` for a value that is taken as it is, else the fields of the object or of each entry. */
export interface AnswerFields {
  readonly [name: string]: true | AnswerFields;
}

export const INPUT: Names<WalletBitcoinPrepareInput> = { txid: true, vout: true, value: true, address: true };
export const OUTPUT: Names<WalletBitcoinPrepareOutput> = { address: true, value: true, kind: true };
const PACKAGE_FEE: Names<WalletBitcoinPackageFee> = { fee: true, ancestorCount: true, ancestorVsize: true };
const LIMITS: Names<WalletBitcoinFeeRateLimits> = { min: true, max: true };

const PREPARE_ANSWER = {
  ...PREPARE,
  inputs: INPUT,
  outputs: OUTPUT,
  packageFee: PACKAGE_FEE,
  feeRateLimits: LIMITS,
  // Entries that are no objects: a list of its own.
  versionTransactionsHex: {},
};

const SUBMIT_ANSWER: Names<WalletBitcoinSubmitResponse> = {
  txid: true,
  prepareId: true,
  alreadySubmitted: true,
  status: true,
  historyId: true,
};

const CREDENTIAL: Names<WalletCredentialDescriptorJSON> = { id: true, type: true, transports: true };
const KDF: Names<WalletPassphraseKdf> = {
  name: true,
  version: true,
  memoryKiB: true,
  iterations: true,
  parallelism: true,
  salt: true,
};
const KEY_PARAMETERS: Record<keyof WalletEmailConfirmationKeyParameters, true | AnswerFields> = {
  kdf: KDF,
  algorithm: true,
  keyInfo: true,
};
const CONFIRM_BEGIN_ANSWER: Record<keyof WalletTransactionConfirmationBeginResponse, true | AnswerFields> = {
  challenge: true,
  timeout: true,
  rpId: true,
  allowCredentials: CREDENTIAL,
  userVerification: true,
  hints: true,
  extensions: true,
  challengeId: true,
  prepareId: true,
  txid: true,
  kind: true,
  keyParameters: KEY_PARAMETERS,
};

/**
 * A copy of an answer, in which every field was read once: the ones `fields` lists by their name, and every other one
 * the answer has, so a field this package does not know stays. With `listedOnly` the other ones are neither read nor
 * copied. What is no object goes on as it is.
 */
export function answered<T>(answer: T, fields: AnswerFields, listedOnly = false): T {
  if (Array.isArray(answer)) return answer.map((entry) => answered(entry, fields, listedOnly)) as T;
  if (typeof answer !== 'object' || answer === null) return answer;
  const entries: [name: string, value: unknown][] = [];
  for (const name of new Set([...Object.keys(fields), ...(listedOnly ? [] : Object.keys(answer))])) {
    const value = (answer as Record<string, unknown>)[name];
    const inner = Object.prototype.hasOwnProperty.call(fields, name) ? fields[name] : true;
    if (value !== undefined) entries.push([name, inner === true ? value : answered(value, inner, listedOnly)]);
  }
  return Object.fromEntries(entries) as T;
}

/** The answer to a prepare of any kind. */
export function prepareAnswer<T extends Prepared['prepare']>(answer: T): T {
  return answered(answer, PREPARE_ANSWER);
}

/** The answer to a submit. */
export function submitAnswer(answer: WalletBitcoinSubmitResponse): WalletBitcoinSubmitResponse {
  return answered(answer, SUBMIT_ANSWER);
}

/**
 * The answer to `confirm/begin` of a prepared payment; that of an EVM payment has no `txid`. Only the fields the
 * confirmation uses: any other one (an `expiresAt`, which has no meaning) is not read, so it can neither stop a valid
 * confirmation nor get into it.
 */
export function confirmBeginAnswer<T extends Omit<WalletTransactionConfirmationBeginResponse, 'txid'>>(answer: T): T {
  return answered(answer, CONFIRM_BEGIN_ANSWER, true);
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

/** The parameters of a payment, with its addresses and its sale or swap as they are now. */
export function sendParams(given: BitcoinSendParams | BitcoinAccountSendParams): EitherSendParams {
  const params = named(given, PARAMS) as EitherSendParams;
  params.addresses = addressList(params.addresses);
  if (params.sale) params.sale = named(params.sale, SALE);
  if (params.swap) params.swap = named(params.swap, SWAP);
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

/**
 * A copy of `value` that shares no list and no plain object with it, so nobody who has one of the two can change the
 * other. Anything else (a text, a number, bytes, an instance of a class) is taken as it is.
 */
export function detached<T>(value: T): T {
  if (Array.isArray(value)) return value.map((entry) => detached(entry)) as T;
  if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, detached(entry)])) as T;
}

/** A {@link detached} copy of a prepared payment with every field it has; its `prepare` is frozen. */
export function ownPayment<P extends { prepare: object }>(prepared: P): P {
  const { prepare, ...rest } = prepared;
  return { ...detached(rest), prepare: Object.freeze(detached({ ...prepare })) } as unknown as P;
}

/** A prepared payment and its signed transaction as a caller hands them back, which nothing outside can change. */
export function signedPayment<P extends SubmittableBitcoinPayment>(
  prepared: P,
  signed: SignedBitcoinTransaction,
): { payment: P; transaction: SignedBitcoinTransaction } {
  const payment = named(prepared, PAYMENT);
  payment.prepare = named(payment.prepare, PREPARE);
  const transaction = detached(named(signed, SIGNED));
  return { payment: Object.freeze(ownPayment(payment)), transaction: Object.freeze(transaction) };
}
