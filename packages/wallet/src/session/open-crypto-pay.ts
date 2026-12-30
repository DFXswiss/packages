import type {
  WalletApi,
  WalletBitcoinSubmitResponse,
  WalletOpenCryptoPayBitcoin,
  WalletOpenCryptoPayPayment,
  WalletOpenCryptoPayPrepareRequest,
  WalletOpenCryptoPayRecoverRequest,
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

/** `pay`: the payment itself. `recover`: its coins back to this wallet, once its outcome stays unknown. */
export type OpenCryptoPayStep = 'pay' | 'recover';

/** What the wallet itself decides about the payment; destination and amount are the payment's. */
export type OpenCryptoPaySendOptions = Pick<BitcoinSendParams, 'addresses' | 'changeAddress'> &
  Pick<BitcoinPaymentParams, 'feeRate' | 'feeRateSatPerVb' | 'includeUnconfirmed' | 'maxFee'>;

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

/**
 * What `BitcoinSend.send` takes to recover the coins of a payment: everything the transaction spends goes to
 * `changeAddress`, an address of this wallet, and to nobody else.
 */
export function openCryptoPayRecoveryParams(options: OpenCryptoPaySendOptions): BitcoinSendParams {
  const { addresses, changeAddress, feeRate, feeRateSatPerVb, maxFee } = options;
  const own = { destination: changeAddress, amount: 'max', allowOwnDestination: true } as const;
  return { addresses, changeAddress, feeRate, feeRateSatPerVb, maxFee, ...own };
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

/**
 * `api` for the `BitcoinSend` of one payment. Its prepare and submit are the ones of the payment, or of its recovery;
 * every other call is `api`'s, the confirmation and the release of a prepared payment included.
 *
 * - `fees()` answers no class rate below the provider's minimum, which wallet-api prepares with then: the device bounds
 *   the fee by that rate and the user sees it.
 * - `outcome()` is refused (`open-crypto-pay-outcome`): read the payment instead, its `status` says how it ended. A
 *   payment that is still signed on this device is submitted again.
 * - A device account is refused (`invalid-options`): the routes take addresses, no wallet of the list.
 */
export function openCryptoPaySendApi(
  api: WalletApi,
  payment: WalletOpenCryptoPayPayment,
  step: OpenCryptoPayStep = 'pay',
): WalletApi {
  const { id } = payment;
  const minimum = step === 'pay' ? minimumRate(bitcoinOf(payment)) : 0;
  const own = Object.create(api) as WalletApi;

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
    const rate =
      request.feeRateSatPerVb === undefined
        ? { feeRate: request.feeRate }
        : { feeRateSatPerVb: request.feeRateSatPerVb };
    if (step === 'recover') {
      const recovery: WalletOpenCryptoPayRecoverRequest = { changeAddress, ...rate };
      return api.openCryptoPayRecoverPrepare(id, recovery, token);
    }
    const unconfirmed = includeUnconfirmed === undefined ? {} : { includeUnconfirmed };
    const pay: WalletOpenCryptoPayPrepareRequest = {
      addresses: addressList(addresses),
      changeAddress,
      ...unconfirmed,
      ...rate,
    };
    return api.openCryptoPayPrepare(id, pay, token);
  };

  own.bitcoinSubmit = async (_blockchain, request, token) => {
    const { prepareId, transactionHex, confirmation } = request;
    if (transactionHex === undefined) {
      throw new WalletError('open-crypto-pay-outcome', 'Read the payment for its outcome');
    }
    const signed = { prepareId, transactionHex, ...(confirmation ? { confirmation } : {}) };
    return submitted(
      step === 'recover'
        ? await api.openCryptoPayRecoverSubmit(id, signed, token)
        : await api.openCryptoPaySubmit(id, signed, token),
    );
  };

  return own;
}
