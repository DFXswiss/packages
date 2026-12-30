import type {
  WalletApi,
  WalletBitcoinDevicePrepareRequest,
  WalletOpenCryptoPayPayment,
  WalletOpenCryptoPayPrepare,
  WalletSubmitConfirmation,
} from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { base64 } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import {
  BitcoinSend,
  BitcoinSubmitError,
  KeyRing,
  mnemonicFromPrfV1,
  openCryptoPayRecoveryApi,
  openCryptoPaySendApi,
  openCryptoPaySendParams,
  PRF_OUTPUT_BYTES,
  type OpenCryptoPayRecoveryOptions,
} from '../index';
import { bitcoinOutputScript, bitcoinPsbtTxid, btcSignerNetwork } from '../signing/bitcoin-psbt';
import { FOREIGN_SCRIPT, fundingTransaction } from './bitcoin-funding';

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const NETWORK = btcSignerNetwork('regtest');
/** The address of the payment. */
const MERCHANT = 'bcrt1p8wpt9v4frpf3tkn0srd97pksgsxc5hs52lafxwru9kgeephvs7rqjeprhg';
const COIN = 100_000;
const AMOUNT = 40_000;
/** vB of the payment (one input, the merchant and the change) and of the recovery (one input, one output). */
const PAYMENT_VSIZE = 153;
const RECOVERY_VSIZE = 110;
/** The fee of a recovery that must beat the payment's: 4.6 sat/vB, above every class rate but `fast`. */
const RECOVERY_FEE = 500;
const PAYMENT_TXID = 'ab'.repeat(32);
const NOW = () => Date.parse('2026-12-30T12:00:00.000Z');
const TOKEN = 'wallet-token';
const OPTIONS = { bitcoinNetwork: 'regtest', env: 'loc' } as const;

/** The two ways an account keeps its seed; what is paid and how is the same for both. */
const PRF_RING = KeyRing.fromMnemonic(mnemonicFromPrfV1(new Uint8Array(PRF_OUTPUT_BYTES).fill(7)), OPTIONS);
const PASSWORD_RING = KeyRing.fromMnemonic(ABANDON, OPTIONS);

const own = (ring: KeyRing) => ring.bitcoinAddress(0, 0).address;
const change = (ring: KeyRing) => ring.bitcoinAddress(1, 0).address;

function payment(overrides: Partial<WalletOpenCryptoPayPayment> = {}): WalletOpenCryptoPayPayment {
  const method = {
    id: 'm-btc',
    family: 'bitcoin',
    network: 'Bitcoin',
    assetId: 'btc',
    symbol: 'BTC',
    decimals: 8,
    amount: String(AMOUNT),
    available: true,
    reason: null,
  };
  return {
    id: 'pay-1',
    status: 'ready',
    errorCode: null,
    link: 'https://api.dfx.swiss/v1/lnurlp/pl_1',
    merchant: { displayName: 'Shop', recipientName: null },
    description: 'Shop - CHF 4.5',
    requested: { currency: 'CHF', amount: '4.50' },
    quote: { id: 'plq_1', expiresAt: '2026-12-30T12:05:00.000Z' },
    methods: [{ ...method, id: 'm-ln', family: 'spark', network: 'Lightning' }, method],
    selectedMethodId: 'm-btc',
    amountChanged: false,
    lightning: null,
    bitcoin: {
      address: MERCHANT,
      amountSats: AMOUNT,
      minFeeRateSatPerVb: 1,
      txid: null,
      outcomeUnknown: false,
      recoverableAt: null,
    },
    createdAt: '2026-12-30T11:59:00.000Z',
    updatedAt: '2026-12-30T11:59:30.000Z',
    ...overrides,
  };
}

/** The payment once its outcome is unknown and its coins can be taken back. */
const unknown = (txid = PAYMENT_TXID) =>
  payment({
    status: 'submitted',
    bitcoin: { ...payment().bitcoin!, txid, outcomeUnknown: true, recoverableAt: '2026-12-30T11:59:59.000Z' },
  });

/**
 * An honest prepare of wallet-api for the ring's coin; `to` and `amount` are what the transaction really pays. The rate
 * of a recovery is its fee over its size, rounded up to 0.1 (wallet-api's `replacementFee`).
 */
function prepared(
  ring: KeyRing,
  options: { recover?: boolean; rate?: number; to?: string; amount?: number } = {},
): WalletOpenCryptoPayPrepare {
  const { recover = false } = options;
  const vsize = recover ? RECOVERY_VSIZE : PAYMENT_VSIZE;
  const rate = options.rate ?? (recover ? Math.ceil((RECOVERY_FEE * 10) / vsize) / 10 : 2);
  const fee = recover ? RECOVERY_FEE : Math.ceil(rate * vsize);
  const to = options.to ?? (recover ? change(ring) : MERCHANT);
  const amount = options.amount ?? (recover ? COIN - fee : AMOUNT);
  const rest = COIN - amount - fee;
  const script = bitcoinOutputScript(own(ring), 'regtest');
  const coin = fundingTransaction([
    { script: FOREIGN_SCRIPT, amount: 1_000n },
    { script, amount: BigInt(COIN) },
  ]);
  const tx = new Transaction();
  tx.addInput({
    txid: coin.txid,
    index: 1,
    sequence: 0xfffffffd,
    witnessUtxo: { script, amount: BigInt(COIN) },
    nonWitnessUtxo: coin.raw,
  });
  tx.addOutputAddress(to, BigInt(amount), NETWORK);
  if (!recover) tx.addOutputAddress(change(ring), BigInt(rest), NETWORK);
  const psbt = base64.encode(tx.toPSBT(0));
  return {
    paymentId: 'pay-1',
    prepareId: 'prepare-1',
    expiresAt: '2026-12-30T12:10:00.000Z',
    blockchain: 'BitcoinRegtest',
    psbt,
    txid: bitcoinPsbtTxid(psbt),
    destination: to,
    amount,
    fee,
    feeRate: rate,
    change: recover ? 0 : rest,
    changeAddress: recover ? null : change(ring),
    changeAddedToFee: 0,
    vsize,
    rbf: true,
    totalInput: COIN,
    uneconomicalUtxos: 0,
    inputs: [{ txid: coin.txid, vout: 1, value: COIN, address: own(ring) }],
    outputs: [
      { address: to, value: amount, kind: 'destination' },
      ...(recover ? [] : [{ address: change(ring), value: rest, kind: 'change' as const }]),
    ],
  };
}

function server(answer: WalletOpenCryptoPayPrepare) {
  const submit = jest.fn(async (_id: string, _request: unknown, _token?: string) => ({
    paymentId: 'pay-1',
    prepareId: answer.prepareId,
    txid: answer.txid,
    status: 'submitted',
    alreadySubmitted: false,
  }));
  return {
    // The routes of an ordinary payment, which a payment of a link never uses.
    bitcoinPrepare: jest.fn(),
    bitcoinSubmit: jest.fn(),
    bitcoinCancelPrepare: jest.fn(async (): Promise<void> => undefined),
    bitcoinFees: jest.fn(async () => ({ rates: { fast: 5, normal: 2, slow: 0.5 } })),
    openCryptoPayPrepare: jest.fn(async (_id: string, _request: unknown, _token?: string) => answer),
    openCryptoPaySubmit: submit,
    openCryptoPayRecoverPrepare: jest.fn(async (_id: string, _request: unknown, _token?: string) => answer),
    openCryptoPayRecoverSubmit: jest.fn(submit.getMockImplementation()),
  };
}

function sender(
  api: ReturnType<typeof server>,
  ring: KeyRing,
  options: {
    of?: WalletOpenCryptoPayPayment;
    recovery?: OpenCryptoPayRecoveryOptions;
    gate?: () => Promise<WalletSubmitConfirmation>;
  } = {},
) {
  const { of = payment(), recovery } = options;
  const walletApi = api as unknown as WalletApi;
  return new BitcoinSend<WalletSubmitConfirmation>({
    api: recovery ? openCryptoPayRecoveryApi(walletApi, of, recovery) : openCryptoPaySendApi(walletApi, of),
    keys: ring,
    token: TOKEN,
    now: NOW,
    submitBackoffMs: () => 0,
    confirmTransaction: options.gate,
  });
}

const params = (ring: KeyRing) => ({ addresses: [own(ring)], changeAddress: change(ring) });
const YES = () => true;

describe.each([
  ['a PRF session', PRF_RING, { challengeId: 'c', response: { id: 'passkey' } }],
  ['a password session', PASSWORD_RING, { challengeId: 'c', response: { id: 'passkey' } }],
  ['an e-mail session', PASSWORD_RING, { challengeId: 'c', signature: 'sig' }],
])('an OpenCryptoPay payment on Bitcoin with %s', (_name, ring, given) => {
  const confirmation = given as unknown as WalletSubmitConfirmation;

  it('signs the payment of the link and hands it to wallet-api only', async () => {
    const answer = prepared(ring);
    const api = server(answer);
    const gate = jest.fn(async () => confirmation);
    const confirm = jest.fn(YES);
    const send = sender(api, ring, { gate });

    const result = await send.send(openCryptoPaySendParams(payment(), params(ring)), confirm);

    // Neither address nor amount is asked for: they are the payment's, and checked on this device.
    expect(api.openCryptoPayPrepare).toHaveBeenCalledWith('pay-1', { ...params(ring), feeRate: 'normal' }, TOKEN);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(gate).toHaveBeenCalledWith({ blockchain: 'BitcoinRegtest', prepareId: 'prepare-1', txid: answer.txid });
    expect(api.openCryptoPaySubmit).toHaveBeenCalledWith(
      'pay-1',
      { prepareId: 'prepare-1', transactionHex: result.signed.hex, confirmation },
      TOKEN,
    );
    expect(result).toMatchObject({ txid: answer.txid, status: 'queued', paymentId: 'pay-1' });
    expect(api.bitcoinPrepare).not.toHaveBeenCalled();
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('takes the coins back to an own address', async () => {
    const api = server(prepared(ring, { recover: true }));
    const recovery = { changeAddress: change(ring), feeRate: 'normal' as const };
    const send = sender(api, ring, { of: unknown(), recovery, gate: async () => confirmation });
    const result = await send.cancelPayment(PAYMENT_TXID, YES);

    expect(api.openCryptoPayRecoverPrepare).toHaveBeenCalledWith('pay-1', recovery, TOKEN);
    expect(result.prepared.summary.outputs).toHaveLength(1);
    // Without the payment's own fee, the most it can be is named: all its coins.
    expect(result.prepared.prepare).toMatchObject({
      refund: COIN - RECOVERY_FEE,
      refundAddress: change(ring),
      originalFee: COIN,
      originalAmount: AMOUNT,
    });
    expect(result.prepared.replaced).toBeUndefined();
    expect(api.openCryptoPayRecoverSubmit).toHaveBeenCalledWith(
      'pay-1',
      { prepareId: 'prepare-1', transactionHex: result.signed.hex, confirmation },
      TOKEN,
    );
    expect(api.openCryptoPaySubmit).not.toHaveBeenCalled();
  });

  it('proves the payment a recovery takes back once wallet-api sends it', async () => {
    const paid = await sender(server(prepared(ring)), ring).send(openCryptoPaySendParams(payment(), params(ring)), YES);
    const answer = { ...prepared(ring, { recover: true }), originalTransaction: paid.signed.hex };
    const recovery = { changeAddress: change(ring), feeRateSatPerVb: 1 };
    const recover = (originalFee: number, txid = paid.txid) => {
      const api = server({ ...answer, originalFee });
      return sender(api, ring, { of: unknown(txid), recovery }).prepareCancel(txid);
    };
    await expect(recover(306)).resolves.toMatchObject({ replaced: { fee: 306n } });
    await expect(recover(305)).rejects.toMatchObject({ code: 'cancel-mismatch' });
    await expect(recover(306, PAYMENT_TXID)).rejects.toMatchObject({ code: 'cancel-mismatch' });
  });
});

describe('what the device refuses of an OpenCryptoPay payment', () => {
  const ring = PASSWORD_RING;
  const send = (api: ReturnType<typeof server>) => sender(api, ring);

  it.each([
    ['another address', { to: own(PRF_RING) }],
    ['another amount', { amount: AMOUNT + 1 }],
    ['a rate above the chosen one', { rate: 3 }],
  ])('signs nothing that pays %s, and releases it', async (_what, options) => {
    const api = server(prepared(ring, options));
    const paying = send(api).send(openCryptoPaySendParams(payment(), params(ring)), YES);
    await expect(paying).rejects.toMatchObject({ code: 'prepare-mismatch' });
    expect(api.openCryptoPaySubmit).not.toHaveBeenCalled();
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', 'prepare-1', TOKEN);
  });

  it.each([
    ['anybody else', change(ring), MERCHANT],
    ['another address of this wallet than asked for', change(ring), own(ring)],
    ['an address of somebody else that was asked for', MERCHANT, MERCHANT],
  ])('signs no recovery to %s, and releases it', async (_what, changeAddress, to) => {
    const api = server(prepared(ring, { recover: true, to }));
    const recovering = sender(api, ring, { of: unknown(), recovery: { changeAddress } });
    await expect(recovering.cancelPayment(PAYMENT_TXID, YES)).rejects.toMatchObject({ code: 'cancel-mismatch' });
    expect(api.openCryptoPayRecoverSubmit).not.toHaveBeenCalled();
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', 'prepare-1', TOKEN);
  });

  it('recovers nothing of a payment that was not submitted', () => {
    const recover = (of: WalletOpenCryptoPayPayment) => () =>
      openCryptoPayRecoveryApi({} as WalletApi, of, { changeAddress: change(ring) });
    const notReady = expect.objectContaining({ code: 'open-crypto-pay-not-ready' });
    expect(recover(payment())).toThrow(notReady);
    expect(recover(payment({ bitcoin: null }))).toThrow(notReady);
  });

  it('releases a payment the user declines', async () => {
    const api = server(prepared(ring));
    const paying = send(api).send(openCryptoPaySendParams(payment(), params(ring)), () => false);
    await expect(paying).rejects.toMatchObject({ code: 'send-cancelled' });
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
    expect(api.openCryptoPaySubmit).not.toHaveBeenCalled();
  });

  it('builds no payment of one that is not ready, without a Bitcoin part, or of another amount than chosen', () => {
    const build = (overrides: Partial<WalletOpenCryptoPayPayment>) => () =>
      openCryptoPaySendParams(payment(overrides), params(ring));
    const notReady = expect.objectContaining({ code: 'open-crypto-pay-not-ready' });
    const mismatch = expect.objectContaining({ code: 'open-crypto-pay-mismatch' });
    expect(build({ status: 'submitted' })).toThrow(notReady);
    expect(build({ status: 'expired' })).toThrow(notReady);
    expect(build({ bitcoin: null })).toThrow(notReady);
    expect(build({ selectedMethodId: null })).toThrow(mismatch);
    expect(build({ selectedMethodId: 'm-ln' })).toThrow(mismatch);
    const [, method] = payment().methods;
    expect(build({ methods: [{ ...method, amount: '39999' }] })).toThrow(mismatch);
    expect(() => openCryptoPaySendApi({} as WalletApi, payment({ bitcoin: null }))).toThrow(notReady);
  });

  it('refuses a payment by a wallet of the list, whose addresses the routes do not know', async () => {
    const api = openCryptoPaySendApi(server(prepared(ring)) as unknown as WalletApi, payment());
    const request = { importId: 'w-1' } as WalletBitcoinDevicePrepareRequest;
    await expect(api.bitcoinPrepare('BitcoinRegtest', request)).rejects.toMatchObject({ code: 'invalid-options' });
  });
});

describe('the fee rate of an OpenCryptoPay payment', () => {
  const ring = PASSWORD_RING;

  it("is never below the provider's minimum, rounded up to a rate of wallet-api", async () => {
    const bitcoin = { ...payment().bitcoin!, minFeeRateSatPerVb: 2.31 };
    const of = payment({ bitcoin });
    const send = sender(server(prepared(ring, { rate: 2.4 })), ring, { of });
    await expect(send.fees()).resolves.toEqual({ rates: { fast: 5, normal: 2.4, slow: 2.4 } });
    const slow = await send.prepare(openCryptoPaySendParams(of, { ...params(ring), feeRate: 'slow' }));
    expect(slow.feeRate).toEqual({ satPerVb: 2.4, exact: false });
  });

  it('keeps the class rates of a recovery, which no provider takes', async () => {
    const send = sender(server(prepared(ring)), ring, { of: unknown(), recovery: { changeAddress: change(ring) } });
    await expect(send.fees()).resolves.toEqual({ rates: { fast: 5, normal: 2, slow: 0.5 } });
  });

  it('goes to wallet-api as the user entered it, with unconfirmed coins when the user allows them', async () => {
    const api = server(prepared(ring, { rate: 3 }));
    const options = { ...params(ring), feeRateSatPerVb: 3, includeUnconfirmed: true };
    await sender(api, ring).prepare(openCryptoPaySendParams(payment(), options));
    expect(api.openCryptoPayPrepare).toHaveBeenCalledWith('pay-1', options, TOKEN);
  });
});

describe('the outcome of an OpenCryptoPay payment', () => {
  const ring = PRF_RING;
  const pay = (api: ReturnType<typeof server>) =>
    sender(api, ring).send(openCryptoPaySendParams(payment(), params(ring)), YES);

  it.each([
    ['submitted', 'queued'],
    ['accepted', 'broadcast'],
    ['confirmed', 'confirmed'],
  ])('tells a payment that is %s as %s', async (status, told) => {
    const answer = prepared(ring);
    const api = server(answer);
    api.openCryptoPaySubmit.mockResolvedValueOnce({
      paymentId: 'pay-1',
      prepareId: 'prepare-1',
      txid: answer.txid,
      status,
      alreadySubmitted: true,
    });
    await expect(pay(api)).resolves.toMatchObject({ status: told, alreadySubmitted: true });
  });

  it('hands the same signed transaction in again after a lost answer, and prepares none anew', async () => {
    const api = server(prepared(ring));
    api.openCryptoPaySubmit.mockRejectedValue(new ApiException(0, 'offline'));
    const error = (await pay(api).catch((caught: unknown) => caught)) as BitcoinSubmitError;
    expect(error).toBeInstanceOf(BitcoinSubmitError);
    expect(error.code).toBe('submit-unknown');

    const again = server(prepared(ring));
    await sender(again, ring).submit(error.prepared, error.signed, { outcomeUnknown: true });
    expect(again.openCryptoPaySubmit).toHaveBeenCalledWith(
      'pay-1',
      { prepareId: 'prepare-1', transactionHex: error.signed.hex },
      TOKEN,
    );
    expect(again.openCryptoPayPrepare).not.toHaveBeenCalled();
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('is final when the quote ran out before the submit', async () => {
    const api = server(prepared(ring));
    const expired = new ApiException(410, 'expired', 'OpenCryptoPayExpired', undefined, false, undefined, 'Too late.');
    api.openCryptoPaySubmit.mockRejectedValue(expired);
    await expect(pay(api)).rejects.toMatchObject({ code: 'submit-refused', refusal: { code: 'OpenCryptoPayExpired' } });
    expect(api.openCryptoPaySubmit).toHaveBeenCalledTimes(1);
  });

  it('is not asked from the routes of an ordinary payment', async () => {
    const api = server(prepared(ring));
    await expect(sender(api, ring).outcome('prepare-1')).rejects.toMatchObject({ code: 'open-crypto-pay-outcome' });
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
  });
});
