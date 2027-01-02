import type { WalletSubmitConfirmation, WalletUltraCombineResponse, WalletUltraPrepare } from '@dfx.swiss/core';
import type { AnswerFields, Names } from './bitcoin-send-input';
import { answered, detached, INPUT, named, OUTPUT, ownPayment } from './bitcoin-send-input';
import type {
  MultisigSendOptions,
  MultisigSendParams,
  MultisigSendWallet,
  PreparedMultisigSend,
  SignedMultisigTransaction,
  SubmittableMultisigPayment,
} from './multisig-send';

// What `MultisigSend` keeps of the objects a caller or wallet-api hands it, by the rules of `bitcoin-send-input.ts`: each
// property is read once and by its name, and the lists are complete by their types.

/** Without `now`, which nothing reads. */
const OPTIONS: Omit<Names<MultisigSendOptions<WalletSubmitConfirmation>>, 'now'> = {
  api: true,
  token: true,
  bitcoinNetwork: true,
  gate: true,
  submitAttempts: true,
  submitBackoffMs: true,
  checkTimeoutMs: true,
  confirmTransaction: true,
  beforeSign: true,
};
const OPTION_FUNCTIONS = ['submitBackoffMs', 'confirmTransaction', 'beforeSign'] as const;

const PARAMS: Names<MultisigSendParams> = {
  wallet: true,
  destination: true,
  amount: true,
  feeRate: true,
  feeRateSatPerVb: true,
  maxFee: true,
};

const WALLET: Names<MultisigSendWallet> = { id: true, descriptor: true, addresses: true };

const PAYMENT: Names<PreparedMultisigSend> = {
  blockchain: true,
  descriptor: true,
  request: true,
  prepare: true,
  summary: true,
  feeRate: true,
  vsize: true,
};

const PREPARE: Record<keyof WalletUltraPrepare, true | AnswerFields> = {
  preparedId: true,
  psbt: true,
  txid: true,
  expiresAt: true,
  destination: true,
  amount: true,
  fee: true,
  feeRate: true,
  change: true,
  changeAddress: true,
  vsize: true,
  inputs: INPUT,
  outputs: OUTPUT,
};

const COMBINED: Names<WalletUltraCombineResponse> = { psbt: true, signatures: true, complete: true };

const SIGNED: Names<SignedMultisigTransaction> = { psbt: true, txid: true, signedBy: true };

/** The options of a send, its functions bound to the caller's object: a method of a class keeps its `this`. */
export function multisigSendOptions<C extends WalletSubmitConfirmation>(
  given: MultisigSendOptions<C>,
): MultisigSendOptions<C> {
  const options = named(given, OPTIONS);
  for (const name of OPTION_FUNCTIONS) {
    const run = options[name] as unknown;
    if (typeof run === 'function') options[name] = run.bind(given) as never;
  }
  return options;
}

/** The parameters of a payment, with its wallet as the view had it when the payment was asked for. */
export function multisigSendParams(given: MultisigSendParams): MultisigSendParams {
  const params = named(given, PARAMS);
  const wallet = named(params.wallet, WALLET);
  return { ...params, wallet: { ...wallet, addresses: detached(wallet.addresses) } };
}

/** The answer to a prepare, each field read once. */
export function multisigPrepareAnswer(answer: WalletUltraPrepare): WalletUltraPrepare {
  return answered(answer, PREPARE);
}

/** The answer to a combine, each field and each count read once. */
export function combineAnswer(answer: WalletUltraCombineResponse): WalletUltraCombineResponse {
  return detached(answered(answer, COMBINED));
}

/** A prepared payment and its signed PSBT as a caller hands them back, which nothing outside can change. */
export function signedMultisigPayment<P extends SubmittableMultisigPayment>(
  prepared: P,
  signed: SignedMultisigTransaction,
): { payment: P; transaction: SignedMultisigTransaction } {
  const payment = named(prepared, PAYMENT);
  payment.prepare = named(payment.prepare, PREPARE);
  const transaction = detached(named(signed, SIGNED));
  return { payment: Object.freeze(ownPayment(payment)), transaction: Object.freeze(transaction) };
}
