import type {
  WalletApi,
  WalletBitcoinCancelPrepare,
  WalletBitcoinSubmitResponse,
  WalletOpenCryptoPayBitcoin,
  WalletOpenCryptoPayPayment,
  WalletOpenCryptoPayPrepareRequest,
  WalletOpenCryptoPaySubmitResponse,
} from '@dfx.swiss/core';
import { WalletError } from '../util/errors';
import type { BitcoinPaymentParams, BitcoinSendParams } from './bitcoin-send';
import { FEE_RATE_STEPS_PER_SAT, toSats } from './bitcoin-send';
import { addressList } from './bitcoin-send-input';

// An OpenCryptoPay payment on Bitcoin on-chain (wallet-api feature `openCryptoPay`; README, "OpenCryptoPay on Bitcoin").
// Only two calls differ from every other Bitcoin payment: the prepare and the submit, which go to the routes of the
// payment. So `BitcoinSend` runs it, with all its checks, its confirmation gate and its rules of a lost answer, over an
// `api` whose two calls lead there. The provider of the link broadcasts the transaction; this device never does.

/** What the wallet itself decides about the payment; destination and amount are the payment's. */
export type OpenCryptoPaySendOptions = Pick<BitcoinSendParams, 'addresses' | 'changeAddress'> &
  Pick<BitcoinPaymentParams, 'feeRate' | 'feeRateSatPerVb' | 'includeUnconfirmed' | 'maxFee'>;

/** Where the coins of a recovery go, an address of this wallet, and the fee rate it pays at least. */
export type OpenCryptoPayRecoveryOptions = Pick<BitcoinSendParams, 'changeAddress'> &
  Pick<BitcoinPaymentParams, 'feeRate' | 'feeRateSatPerVb'>;

function bitcoinOf(payment: WalletOpenCryptoPayPayment): WalletOpenCryptoPayBitcoin {
  if (!payment.bitcoin) {
    throw new WalletError('open-crypto-pay-not-ready', 'This payment has no Bitcoin on-chain part');
  }
  return payment.bitcoin;
}

/**
 * What `BitcoinSend.send` takes to pay `payment`: its address and its amount, which the device then requires of the
 * transaction it signs. Refused (`open-crypto-pay-not-ready`) unless the payment is `ready` on Bitcoin, and
 * (`open-crypto-pay-mismatch`) when its amount is not the one of the method the user chose.
 */
export function openCryptoPaySendParams(
  payment: WalletOpenCryptoPayPayment,
  options: OpenCryptoPaySendOptions,
): BitcoinSendParams {
  const { address, amountSats } = bitcoinOf(payment);
  if (payment.status !== 'ready') {
    throw new WalletError('open-crypto-pay-not-ready', `The payment is ${payment.status}`);
  }
  const chosen = payment.methods.find(({ id }) => id === payment.selectedMethodId);
  const amount = toSats(amountSats, 'amount');
  if (chosen?.family !== 'bitcoin' || toSats(chosen.amount, 'amount') !== amount) {
    throw new WalletError('open-crypto-pay-mismatch', 'The payment does not ask for the amount of the chosen method');
  }
  return { ...options, destination: address, amount };
}

/** The provider's minimum as a fee rate of wallet-api: a multiple of 0.1 sat/vB, never below the minimum. */
function minimumRate({ minFeeRateSatPerVb }: WalletOpenCryptoPayBitcoin): number {
  return Math.ceil(minFeeRateSatPerVb * FEE_RATE_STEPS_PER_SAT - 1e-6) / FEE_RATE_STEPS_PER_SAT;
}

/** The payment's answer in the words of a Bitcoin submit; it is on the network once the provider took it. */
function submitted(answer: WalletOpenCryptoPaySubmitResponse): WalletBitcoinSubmitResponse {
  const status = answer.status === 'confirmed' ? 'confirmed' : answer.status === 'accepted' ? 'broadcast' : 'queued';
  return { ...answer, status };
}

/** The fee rate of a request: the entered one, or the chosen class. */
function rateOf({ feeRate, feeRateSatPerVb }: Pick<BitcoinPaymentParams, 'feeRate' | 'feeRateSatPerVb'>) {
  return feeRateSatPerVb === undefined ? { feeRate } : { feeRateSatPerVb };
}

/** `api` whose Bitcoin submit is `submit`, a route of the payment. */
function submittingTo(
  api: WalletApi,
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
    return submitted(await submit({ prepareId, transactionHex, ...(confirmation ? { confirmation } : {}) }, token));
  };
  return own;
}

/**
 * `api` for the `BitcoinSend` that pays `payment` (`send`). Its prepare and submit are the ones of the payment; every
 * other call is `api`'s, the confirmation and the release of a prepared payment included.
 *
 * - `fees()` answers no class rate below the provider's minimum, which wallet-api prepares with then: the device bounds
 *   the fee by that rate and the user sees it.
 * - `outcome()` is refused (`open-crypto-pay-outcome`): read the payment instead, its `status` says how it ended. A
 *   payment that is still signed on this device is submitted again.
 * - A device account is refused (`invalid-options`): the routes take addresses, no wallet of the list.
 */
export function openCryptoPaySendApi(api: WalletApi, payment: WalletOpenCryptoPayPayment): WalletApi {
  const { id } = payment;
  const minimum = minimumRate(bitcoinOf(payment));
  const own = submittingTo(api, (request, token) => api.openCryptoPaySubmit(id, request, token));

  own.bitcoinFees = async (blockchain, token) => {
    const fees = await api.bitcoinFees(blockchain, token);
    const { fast, normal, slow } = fees.rates;
    const atLeast = (rate: number) => Math.max(rate, minimum);
    return { ...fees, rates: { ...fees.rates, fast: atLeast(fast), normal: atLeast(normal), slow: atLeast(slow) } };
  };

  own.bitcoinPrepare = async (_blockchain, request, token) => {
    if (!('addresses' in request)) {
      throw new WalletError('invalid-options', 'An OpenCryptoPay payment is made from addresses');
    }
    const { addresses, changeAddress, includeUnconfirmed } = request;
    const pay: WalletOpenCryptoPayPrepareRequest = {
      addresses: addressList(addresses),
      changeAddress,
      ...(includeUnconfirmed === undefined ? {} : { includeUnconfirmed }),
      ...rateOf(request),
    };
    return api.openCryptoPayPrepare(id, pay, token);
  };

  return own;
}

/**
 * `api` for the `BitcoinSend` that takes the coins of `payment` back once its outcome stays unknown, with
 * `cancelPayment(payment.bitcoin.txid, confirm)`: a recovery replaces the payment, so wallet-api prices it as a
 * cancellation and the device checks it as one (`verifyBitcoinCancelPrepare`): one output, to `changeAddress`, with
 * every coin of this wallet. Refused (`open-crypto-pay-not-ready`) for a payment that was never submitted.
 *
 * Its fee can be above the requested rate, up to what replacing the payment asks for. While wallet-api does not name the
 * payment's fee, `originalFee` is the most it can be, all its coins: the caller caps the fee of the recovery itself, as
 * for a cancellation. With `originalTransaction` the device proves the payment, its fee and its coins.
 */
export function openCryptoPayRecoveryApi(
  api: WalletApi,
  payment: WalletOpenCryptoPayPayment,
  options: OpenCryptoPayRecoveryOptions,
): WalletApi {
  const { id } = payment;
  const { txid, amountSats } = bitcoinOf(payment);
  if (txid === null) throw new WalletError('open-crypto-pay-not-ready', 'This payment was not submitted');
  const { changeAddress } = options;
  const own = submittingTo(api, (request, token) => api.openCryptoPayRecoverSubmit(id, request, token));

  own.bitcoinPrepareCancel = async (_blockchain, _txid, token): Promise<WalletBitcoinCancelPrepare> => {
    const answer = await api.openCryptoPayRecoverPrepare(id, { changeAddress, ...rateOf(options) }, token);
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
