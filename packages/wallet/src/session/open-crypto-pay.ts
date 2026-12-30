import type {
  WalletApi,
  WalletBitcoinBlockchain,
  WalletBitcoinCancelPrepare,
  WalletOpenCryptoPayBitcoin,
  WalletOpenCryptoPayPayment,
  WalletOpenCryptoPayPrepare,
  WalletOpenCryptoPayPrepareRequest,
  WalletOpenCryptoPaySubmitResponse,
} from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { parsePsbt } from '../signing/bitcoin-psbt';
import { WalletError } from '../util/errors';
import type { BitcoinPaymentParams, BitcoinSendParams } from './bitcoin-send';
import { FEE_RATE_STEPS_PER_SAT, MAX_PREPARE_FEE_RATE, toSats } from './bitcoin-send';
import { addressList, detached } from './bitcoin-send-input';

// An OpenCryptoPay payment on Bitcoin on-chain (wallet-api feature `openCryptoPay`; README, "OpenCryptoPay on Bitcoin").
// Only two calls differ from every other Bitcoin payment: the prepare and the submit, which go to the routes of the
// payment. So `BitcoinSend` runs it, with all its checks, its confirmation gate and its rules of a lost answer, over an
// `api` whose two calls lead there. The provider of the link broadcasts the transaction; this device never does.

/** The lowest input sequence that does not signal a replacement (BIP 125). */
const FIRST_FINAL_SEQUENCE = 0xfffffffe;

/** What the wallet itself decides about the payment; destination and amount are the payment's. */
export type OpenCryptoPaySendOptions = Pick<BitcoinSendParams, 'addresses' | 'changeAddress'> &
  Pick<BitcoinPaymentParams, 'feeRate' | 'feeRateSatPerVb' | 'includeUnconfirmed' | 'maxFee'>;

/** Where the coins of a recovery go, an address of this wallet, and the fee rate it pays at least. */
export type OpenCryptoPayRecoveryOptions = Pick<BitcoinSendParams, 'changeAddress'> &
  Pick<BitcoinPaymentParams, 'feeRate' | 'feeRateSatPerVb'>;

function notReady(message: string): WalletError {
  return new WalletError('open-crypto-pay-not-ready', message);
}

function mismatch(message: string): WalletError {
  return new WalletError('open-crypto-pay-mismatch', message);
}

function bitcoinOf(payment: WalletOpenCryptoPayPayment): WalletOpenCryptoPayBitcoin {
  if (!payment.bitcoin) throw notReady('This payment has no Bitcoin on-chain part');
  return payment.bitcoin;
}

/**
 * The provider's minimum as a fee rate of wallet-api, rounded up to 0.1 sat/vB as wallet-api does. Refused when it is no
 * rate wallet-api prepares with: it would raise the fee bound of the device without a limit, or remove it.
 */
function minimumRate({ minFeeRateSatPerVb: minimum }: WalletOpenCryptoPayBitcoin): number {
  if (!(Number.isFinite(minimum) && minimum >= 0 && minimum <= MAX_PREPARE_FEE_RATE)) {
    throw mismatch('The payment names no valid minimum fee rate');
  }
  return Math.ceil(minimum * FEE_RATE_STEPS_PER_SAT - 1e-9) / FEE_RATE_STEPS_PER_SAT;
}

/**
 * What a new transaction for `payment` pays, and until when. Only a payment nothing was submitted for may get one: an
 * answer that says `ready` next to a transaction or an unknown outcome contradicts itself, and paying it could pay twice.
 */
function payable(payment: WalletOpenCryptoPayPayment): { address: string; amount: bigint; quoteEnd: string } {
  const bitcoin = bitcoinOf(payment);
  if (payment.status !== 'ready') throw notReady(`The payment is ${payment.status}`);
  if (bitcoin.outcomeUnknown !== false || bitcoin.txid !== null) {
    throw notReady('A transaction of this payment was submitted already');
  }
  const quoteEnd = payment.quote?.expiresAt;
  if (typeof quoteEnd !== 'string' || !Number.isFinite(Date.parse(quoteEnd))) {
    throw notReady('The payment has no valid quote');
  }
  const chosen = payment.methods.find(({ id }) => id === payment.selectedMethodId);
  const amount = toSats(bitcoin.amountSats, 'amount');
  if (chosen?.family !== 'bitcoin' || toSats(chosen.amount, 'amount') !== amount) {
    throw mismatch('The payment does not ask for the amount of the chosen method');
  }
  minimumRate(bitcoin);
  return { address: bitcoin.address, amount, quoteEnd };
}

/**
 * What `BitcoinSend.send` takes to pay `payment`: its address and its amount, which the device then requires of the
 * transaction it signs. Refused (`open-crypto-pay-not-ready`) unless the payment is `ready` on Bitcoin with a valid quote
 * and nothing was submitted for it, and (`open-crypto-pay-mismatch`) when its amount is not the one of the method the
 * user chose or its minimum fee rate is none.
 */
export function openCryptoPaySendParams(
  payment: WalletOpenCryptoPayPayment,
  options: OpenCryptoPaySendOptions,
): BitcoinSendParams {
  const { address, amount } = payable(payment);
  return { ...options, destination: address, amount };
}

/** The fee rate of a request: the entered one, or the chosen class. */
function rateOf({ feeRate, feeRateSatPerVb }: Pick<BitcoinPaymentParams, 'feeRate' | 'feeRateSatPerVb'>) {
  return feeRateSatPerVb === undefined ? { feeRate } : { feeRateSatPerVb };
}

/**
 * Whether an input signals that the transaction may be replaced (BIP 125: a sequence below 0xfffffffe). A PSBT that
 * cannot be read says nothing here: `BitcoinSend` refuses and releases it with its own code.
 */
function signalsReplacement(psbt: string): boolean {
  let tx: ReturnType<typeof parsePsbt>;
  try {
    tx = parsePsbt(psbt);
  } catch {
    return false;
  }
  return Array.from({ length: tx.inputsLength }, (_, i) => tx.getInput(i).sequence).some(
    (sequence) => sequence !== undefined && sequence < FIRST_FINAL_SEQUENCE,
  );
}

/**
 * wallet-api's prepared transaction, read once. One that names another payment, or a payment that could be replaced, is
 * released and never shown or signed.
 */
async function preparedFor(
  id: string,
  given: WalletOpenCryptoPayPrepare,
  release: (prepareId: string) => Promise<void>,
  recovery = false,
): Promise<WalletOpenCryptoPayPrepare> {
  const answer = { ...given };
  const other = answer.paymentId !== id;
  if (!other && (recovery || (answer.rbf === false && !signalsReplacement(answer.psbt)))) return answer;
  // The refusal is the error, also when the release fails: wallet-api ends the prepared transaction by itself.
  await release(answer.prepareId).catch(() => undefined);
  throw mismatch(`wallet-api prepared a transaction ${other ? 'of another payment' : 'that could be replaced'}`);
}

/** `api` whose Bitcoin submit is `submit`, a route of the payment `id`. */
function submittingTo(
  api: WalletApi,
  id: string,
  submit: (
    request: Parameters<WalletApi['openCryptoPaySubmit']>[1],
    token?: string,
  ) => Promise<WalletOpenCryptoPaySubmitResponse>,
): WalletApi {
  const own = Object.create(api) as WalletApi;
  own.bitcoinSubmit = async (_blockchain, request, token) => {
    const { prepareId, transactionHex, confirmation } = request;
    if (transactionHex === undefined) {
      throw new WalletError('open-crypto-pay-outcome', 'Read the payment for its outcome');
    }
    const answer = {
      ...(await submit({ prepareId, transactionHex, ...(confirmation ? { confirmation } : {}) }, token)),
    };
    // `BitcoinSend` takes an error that is no answer of wallet-api as a lost answer: the outcome is unknown.
    if (answer.paymentId !== id || answer.prepareId !== prepareId) {
      throw mismatch('wallet-api answered the submit of another payment');
    }
    return answer;
  };
  return own;
}

/**
 * `api` for the `BitcoinSend` that pays `payment` (`send`), as the payment is now. Its prepare and submit are the ones of
 * the payment; every other call is `api`'s, the confirmation and the release of a prepared payment included.
 *
 * - A prepare is refused under the conditions of {@link openCryptoPaySendParams}, and (`open-crypto-pay-mismatch`) for a
 *   destination or an amount that is not the payment's. A signed transaction is submitted again whatever the payment says.
 * - The merchant's quote ends, although a prepared payment has no time limit of its own: from the quote's end on, by the
 *   clock of this device, the check before the signature is refused as wallet-api refuses the submit (410
 *   `OpenCryptoPayExpired`), so `BitcoinSend` signs nothing (`prepare-expired`). `expiresAt` of the prepared transaction
 *   is the quote's end at the latest, for display alone.
 * - An answer of another payment is refused before the review (`open-crypto-pay-mismatch`); as the answer of a submit it
 *   leaves the outcome unknown (`submit-unknown`).
 * - A prepared transaction that could be replaced (`rbf` other than false, or an input that signals BIP 125) is refused
 *   before the review (`open-crypto-pay-mismatch`): wallet-api answers `rbf: false` for every payment of a link.
 * - `fees()` answers no class rate below the provider's minimum, which wallet-api prepares with then: the device bounds
 *   the fee by that rate and the user sees it.
 * - `outcome()` is refused (`open-crypto-pay-outcome`): read the payment instead, its `status` says how it ended. A
 *   payment that is still signed on this device is submitted again.
 * - A device account is refused (`invalid-options`): the routes take addresses, no wallet of the list.
 */
export function openCryptoPaySendApi(api: WalletApi, given: WalletOpenCryptoPayPayment): WalletApi {
  const payment = detached(given);
  const { id } = payment;
  const bitcoin = bitcoinOf(payment);
  const own = submittingTo(api, id, (request, token) => api.openCryptoPaySubmit(id, request, token));

  own.bitcoinFees = async (blockchain, token) => {
    const minimum = minimumRate(bitcoin);
    const fees = await api.bitcoinFees(blockchain, token);
    const { fast, normal, slow } = fees.rates;
    const atLeast = (rate: number) => Math.max(rate, minimum);
    return { ...fees, rates: { ...fees.rates, fast: atLeast(fast), normal: atLeast(normal), slow: atLeast(slow) } };
  };

  own.bitcoinPrepare = async (blockchain, request, token) => {
    if (!('addresses' in request)) {
      throw new WalletError('invalid-options', 'An OpenCryptoPay payment is made from addresses');
    }
    const { address, amount, quoteEnd } = payable(payment);
    if (request.destination !== address || String(request.amount) !== String(amount)) {
      throw mismatch('The payment asks for another address or amount');
    }
    const { addresses, changeAddress, includeUnconfirmed } = request;
    const pay: WalletOpenCryptoPayPrepareRequest = {
      addresses: addressList(addresses),
      changeAddress,
      ...(includeUnconfirmed === undefined ? {} : { includeUnconfirmed }),
      ...rateOf(request),
    };
    const prepared = await preparedFor(id, await api.openCryptoPayPrepare(id, pay, token), (prepareId) =>
      api.bitcoinCancelPrepare(blockchain, prepareId, token),
    );
    // For display alone: the quote's end is checked before the signature, by `bitcoinCheckPrepare`.
    const outlives = Date.parse(prepared.expiresAt) > Date.parse(quoteEnd);
    return outlives ? { ...prepared, expiresAt: quoteEnd } : prepared;
  };

  own.bitcoinCheckPrepare = async (blockchain, prepareId, token) => {
    // Without a quote only wallet-api can tell.
    if (Date.now() >= Date.parse(payment.quote?.expiresAt ?? '')) {
      const code = 'OpenCryptoPayExpired';
      const userMessage = 'The quote of this payment has ended. Nothing was sent.';
      throw new ApiException(410, code, code, undefined, false, prepareId, userMessage);
    }
    await api.bitcoinCheckPrepare(blockchain, prepareId, token);
  };

  return own;
}

/**
 * `api` for the `BitcoinSend` that takes the coins of `payment` back once its outcome stays unknown, with
 * `cancelPayment(payment.bitcoin.txid, confirm)`. A recovery spends the same coins as the payment, so only one of the two
 * can ever be in a block; the payment itself signals no replacement, and a node that knows it may refuse the recovery.
 * wallet-api prices it as a cancellation and the device checks it as one (`verifyBitcoinCancelPrepare`): one output, to
 * `changeAddress`, with every coin of this wallet. Refused (`open-crypto-pay-not-ready`) for a payment that was never
 * submitted; an answer of another payment is refused as for {@link openCryptoPaySendApi}.
 *
 * Its fee can be above the requested rate, as that of a cancellation. While wallet-api does not name the payment's fee, `originalFee` is the most it can be, all its coins: the caller caps the fee of the recovery itself, as
 * for a cancellation. With `originalTransaction` the device proves the payment, its fee and its coins.
 */
export function openCryptoPayRecoveryApi(
  api: WalletApi,
  payment: WalletOpenCryptoPayPayment,
  options: OpenCryptoPayRecoveryOptions,
): WalletApi {
  const { id } = payment;
  const { txid, amountSats } = bitcoinOf(payment);
  if (txid === null) throw notReady('This payment was not submitted');
  const { changeAddress } = options;
  const own = submittingTo(api, id, (request, token) => api.openCryptoPayRecoverSubmit(id, request, token));

  own.bitcoinPrepareCancel = async (
    blockchain: WalletBitcoinBlockchain,
    _txid,
    token,
  ): Promise<WalletBitcoinCancelPrepare> => {
    const request = { changeAddress, ...rateOf(options) };
    const given = await api.openCryptoPayRecoverPrepare(id, request, token);
    const release = (prepareId: string) => api.bitcoinCancelPrepare(blockchain, prepareId, token);
    const answer = await preparedFor(id, given, release, true);
    const { amount, originalFee = answer.totalInput, originalTransaction, ...prepared } = answer;
    return {
      ...prepared,
      replacesTxid: txid,
      refundAddress: changeAddress,
      refund: amount,
      originalFee,
      originalAmount: amountSats,
      ...(originalTransaction === undefined ? {} : { originalTransaction }),
    };
  };

  return own;
}
