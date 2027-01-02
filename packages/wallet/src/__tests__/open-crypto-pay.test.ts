import type {
  WalletApi,
  WalletBitcoinDevicePrepareRequest,
  WalletOpenCryptoPayPayment,
  WalletOpenCryptoPayPrepare,
  WalletOpenCryptoPayRecoverPrepare,
  WalletOpenCryptoPaySubmitResponse,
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
import { RECOVERY_RATE } from '../session/recovery-rate';
import { bitcoinOutputScript, bitcoinPsbtTxid, btcSignerNetwork, signBitcoinPsbt } from '../signing/bitcoin-psbt';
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
/** The fee of the payment at 2 sat/vB, and of a recovery that must replace it: 0.1 sat/vB for its own size on top. */
const PAYMENT_FEE = 306;
const RECOVERY_FEE = 317;
const PAYMENT_TXID = 'ab'.repeat(32);
const NOW = Date.parse('2026-12-30T12:00:00.000Z');
const TOKEN = 'wallet-token';
const OPTIONS = { bitcoinNetwork: 'regtest', env: 'loc' } as const;

/** The clock of the device: only the end of the merchant's quote is measured by it. */
let clock: jest.SpyInstance<number, []>;
beforeEach(() => {
  clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
});
afterEach(() => clock.mockRestore());

/** The two ways an account keeps its seed; what is paid and how is the same for both. */
const PRF_RING = KeyRing.fromMnemonic(mnemonicFromPrfV1(new Uint8Array(PRF_OUTPUT_BYTES).fill(7)), OPTIONS);
const PASSWORD_RING = KeyRing.fromMnemonic(ABANDON, OPTIONS);

const own = (ring: KeyRing) => ring.bitcoinAddress(0, 0).address;
const change = (ring: KeyRing) => ring.bitcoinAddress(1, 0).address;

/** As wallet-api answers on `loc`: the id of the Bitcoin method stays, its network and asset are those of regtest. */
function payment(overrides: Partial<WalletOpenCryptoPayPayment> = {}): WalletOpenCryptoPayPayment {
  const method = {
    id: 'Bitcoin:BTC',
    family: 'bitcoin',
    network: 'BitcoinRegtest',
    assetId: 'BitcoinRegtest:BTC',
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
    methods: [{ ...method, id: 'Lightning:BTC', family: 'spark', network: 'Lightning', assetId: 'Spark:BTC' }, method],
    selectedMethodId: 'Bitcoin:BTC',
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

interface PreparedOptions {
  recover?: boolean;
  rate?: number;
  /** Of a recovery. */
  fee?: number;
  to?: string;
  amount?: number;
  sequence?: number;
  /** Another coin of the ring than the one every transaction here spends. */
  seed?: number;
}

/**
 * An honest prepare of wallet-api for the ring's coin; `to` and `amount` are what the transaction really pays. The rate
 * of a recovery is its fee over its size, rounded up to 0.1 (wallet-api's `replacementFee`). Only a recovery signals
 * that it may be replaced.
 */
function prepared(ring: KeyRing, options: PreparedOptions = {}): WalletOpenCryptoPayPrepare {
  const { recover = false } = options;
  const vsize = recover ? RECOVERY_VSIZE : PAYMENT_VSIZE;
  const recoveryFee = options.fee ?? RECOVERY_FEE;
  const rate = options.rate ?? (recover ? Math.ceil((recoveryFee * 10) / vsize) / 10 : 2);
  const fee = recover ? recoveryFee : Math.ceil(rate * vsize);
  const to = options.to ?? (recover ? change(ring) : MERCHANT);
  const amount = options.amount ?? (recover ? COIN - fee : AMOUNT);
  const rest = COIN - amount - fee;
  const script = bitcoinOutputScript(own(ring), 'regtest');
  const funding = [
    { script: FOREIGN_SCRIPT, amount: 1_000n },
    { script, amount: BigInt(COIN) },
  ];
  const coin = fundingTransaction(funding, options.seed === undefined ? {} : { seed: options.seed });
  const tx = new Transaction();
  tx.addInput({
    txid: coin.txid,
    index: 1,
    sequence: options.sequence ?? (recover ? 0xfffffffd : 0xffffffff),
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
    rbf: recover,
    totalInput: COIN,
    uneconomicalUtxos: 0,
    inputs: [{ txid: coin.txid, vout: 1, value: COIN, address: own(ring) }],
    outputs: [
      { address: to, value: amount, kind: 'destination' },
      ...(recover ? [] : [{ address: change(ring), value: rest, kind: 'change' as const }]),
    ],
  };
}

/** The payment as the ring signed it earlier. */
const signedBy = (ring: KeyRing, options: PreparedOptions = {}) => signBitcoinPsbt(ring, prepared(ring, options).psbt);

/** wallet-api's answer to `recover/prepare` for the payment {@link signedBy} the ring. */
function recovery(ring: KeyRing, options: PreparedOptions = {}): WalletOpenCryptoPayRecoverPrepare {
  return {
    ...prepared(ring, { ...options, recover: true }),
    originalFee: PAYMENT_FEE,
    originalTransaction: signedBy(ring).hex,
  };
}

/** wallet-api with this prepared transaction; `submitted` is what its answer to a submit says otherwise. */
function server(answer: WalletOpenCryptoPayPrepare, submitted: Partial<WalletOpenCryptoPaySubmitResponse> = {}) {
  const submit = jest.fn(async (_id: string, _request: unknown, _token?: string) => ({
    paymentId: 'pay-1',
    prepareId: 'prepare-1',
    txid: answer.txid,
    status: 'queued',
    alreadySubmitted: false,
    ...submitted,
  }));
  return {
    // The routes of an ordinary payment, which a payment of a link never uses.
    bitcoinPrepare: jest.fn(),
    bitcoinSubmit: jest.fn(),
    bitcoinCancelPrepare: jest.fn(async (): Promise<void> => undefined),
    bitcoinCheckPrepare: jest.fn(async (): Promise<void> => undefined),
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
    checkTimeoutMs?: number;
  } = {},
) {
  const { of = payment(), recovery } = options;
  const walletApi = api as unknown as WalletApi;
  return new BitcoinSend<WalletSubmitConfirmation>({
    api: recovery ? openCryptoPayRecoveryApi(walletApi, of, recovery) : openCryptoPaySendApi(walletApi, of),
    keys: ring,
    token: TOKEN,
    submitBackoffMs: () => 0,
    checkTimeoutMs: options.checkTimeoutMs,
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

  it('proves the payment whose coins it takes back, and pays them to an own address', async () => {
    const api = server(recovery(ring));
    const { txid } = signedBy(ring);
    const options = { of: unknown(txid), recovery: { changeAddress: change(ring) } };
    const result = await sender(api, ring, { ...options, gate: async () => confirmation }).cancelPayment(txid, YES);

    // The rate wallet-api is asked for is the one the device bounds the fee with.
    const request = { changeAddress: change(ring), feeRate: 'normal' };
    expect(api.openCryptoPayRecoverPrepare).toHaveBeenCalledWith('pay-1', request, TOKEN);
    expect(result.prepared.summary.outputs).toHaveLength(1);
    expect(result.prepared.prepare).toMatchObject({
      replacesTxid: txid,
      refund: COIN - RECOVERY_FEE,
      refundAddress: change(ring),
      originalFee: PAYMENT_FEE,
      originalAmount: AMOUNT,
    });
    expect(result.prepared.replaced).toMatchObject({ fee: BigInt(PAYMENT_FEE) });
    expect(api.openCryptoPayRecoverSubmit).toHaveBeenCalledWith(
      'pay-1',
      { prepareId: 'prepare-1', transactionHex: result.signed.hex, confirmation },
      TOKEN,
    );
    expect(api.openCryptoPaySubmit).not.toHaveBeenCalled();
  });
});

describe('the recovery of an OpenCryptoPay payment', () => {
  const ring = PASSWORD_RING;
  const MISMATCH = { code: 'cancel-mismatch' };

  /** Refused before the review, the confirmation and the signature, and released. */
  async function refused(
    answer: WalletOpenCryptoPayRecoverPrepare,
    expected: object,
    { rate = {}, txid = signedBy(ring).txid, fees }: { rate?: object; txid?: string; fees?: () => Promise<never> } = {},
  ) {
    const api = server(answer);
    if (fees) api.bitcoinFees.mockImplementation(fees);
    const confirm = jest.fn(YES);
    const gate = jest.fn();
    const send = sender(api, ring, { of: unknown(txid), recovery: { changeAddress: change(ring), ...rate }, gate });
    const sign = jest.spyOn(send, 'sign');
    await expect(send.cancelPayment(txid, confirm)).rejects.toMatchObject(expected);
    for (const step of [confirm, gate, sign, api.openCryptoPayRecoverSubmit]) expect(step).not.toHaveBeenCalled();
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', 'prepare-1', TOKEN);
  }

  it.each([
    ['no payment', { originalTransaction: undefined }],
    ['a payment that is null', { originalTransaction: null }],
    ['a payment that cannot be read', { originalTransaction: '0200' }],
    ['another payment', { originalTransaction: signedBy(ring, { amount: AMOUNT - 1 }).hex }],
    ['another fee than the payment has', { originalFee: PAYMENT_FEE - 1 }],
  ])('is refused when wallet-api names %s', async (_what, other) => {
    await refused({ ...recovery(ring), ...(other as Partial<WalletOpenCryptoPayRecoverPrepare>) }, MISMATCH);
  });

  it('is refused when wallet-api names no fee of the payment', async () => {
    const answer = { ...recovery(ring), originalFee: undefined as unknown as number };
    await refused(answer, { code: 'invalid-amount' });
  });

  it('is refused when it spends other coins of this wallet, which would leave the payment valid', async () => {
    await refused(recovery(ring, { seed: 0x55 }), MISMATCH);
    const elsewhere = signedBy(ring, { seed: 0x55 });
    await refused({ ...recovery(ring), originalTransaction: elsewhere.hex }, MISMATCH, { txid: elsewhere.txid });
  });

  it('pays no less than it takes to replace the payment, and no more than that and the asked rate', async () => {
    await refused(recovery(ring, { fee: RECOVERY_FEE - 1 }), MISMATCH);
    // `normal` is 2 sat/vB, less than the replacement costs.
    await refused(recovery(ring, { fee: RECOVERY_FEE + 1 }), MISMATCH);
    // 5 sat/vB for 110 vB, as an own rate and as a class rate.
    const rates = [{ feeRateSatPerVb: 5 }, { feeRate: 'fast' }];
    for (const rate of rates) {
      await refused(recovery(ring, { fee: 551 }), MISMATCH, { rate });
      const { txid } = signedBy(ring);
      const options = { of: unknown(txid), recovery: { changeAddress: change(ring), ...rate } };
      const send = sender(server(recovery(ring, { fee: 550 })), ring, options as Parameters<typeof sender>[2]);
      await expect(send.prepareCancel(txid)).resolves.toMatchObject({ summary: { fee: 550n } });
      await expect(send.prepareCancel(txid, { maxFee: 549 })).rejects.toMatchObject(MISMATCH);
    }
  });

  it('is refused without a class rate of wallet-api, or with one above every rate a payment may ask for', async () => {
    const rates = (normal?: number) => () => Promise.resolve({ rates: { fast: 5, normal, slow: 0.5 } } as never);
    await refused(recovery(ring), MISMATCH, { fees: rates(1000.1) });
    await refused(recovery(ring), { code: 'invalid-fee-rate' }, { fees: rates() });
    const offline = new ApiException(0, 'offline');
    await refused(recovery(ring), offline, { fees: () => Promise.reject(offline) });
  });

  it('reads the class rates alongside the prepare, so a change after it refuses no honest recovery', async () => {
    const { txid } = signedBy(ring);
    const answer = recovery(ring, { fee: 550 });
    const api = server(answer);
    // wallet-api prices the recovery at 5 sat/vB, and names 2 sat/vB from then on.
    let normal = 5;
    api.bitcoinFees.mockImplementation(async () => ({ rates: { fast: 5, normal, slow: 0.5 } }));
    api.openCryptoPayRecoverPrepare.mockImplementation(async () => {
      normal = 2;
      return answer;
    });
    const send = sender(api, ring, { of: unknown(txid), recovery: { changeAddress: change(ring) } });
    await expect(send.prepareCancel(txid)).resolves.toMatchObject({ summary: { fee: 550n } });
    expect(api.bitcoinFees).toHaveBeenCalledTimes(1);
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();

    // An own rate needs no class rate.
    const exact = { changeAddress: change(ring), feeRateSatPerVb: 5 };
    await sender(api, ring, { of: unknown(txid), recovery: exact }).prepareCancel(txid);
    expect(api.bitcoinFees).toHaveBeenCalledTimes(1);
  });

  it('prepares nothing when it is ended while the class rates are asked for', async () => {
    const { txid } = signedBy(ring);
    const api = server(recovery(ring));
    const send = sender(api, ring, { of: unknown(txid), recovery: { changeAddress: change(ring) } });
    api.bitcoinFees.mockImplementation(async () => {
      send.end();
      throw new Error('offline');
    });
    await expect(send.prepareCancel(txid)).rejects.toMatchObject({ code: 'sign-check-refused' });
    expect(api.openCryptoPayRecoverPrepare).not.toHaveBeenCalled();
  });

  it('is refused and released when its asked rate does not reach the device', async () => {
    const { txid } = signedBy(ring);
    const api = server(recovery(ring));
    const adapter = openCryptoPayRecoveryApi(api as unknown as WalletApi, unknown(txid), {
      changeAddress: change(ring),
    });
    // As an adapter of an older version of this package answers.
    const rateless = Object.create(adapter, { [RECOVERY_RATE]: { value: undefined } }) as WalletApi;
    const gate = jest.fn();
    const send = new BitcoinSend({ api: rateless, keys: ring, token: TOKEN, confirmTransaction: gate });
    const sign = jest.spyOn(send, 'sign');
    const confirm = jest.fn(YES);
    await expect(send.cancelPayment(txid, confirm)).rejects.toMatchObject({
      ...MISMATCH,
      message: expect.stringContaining('names no requested fee rate'),
    });
    for (const step of [confirm, gate, sign, api.openCryptoPayRecoverSubmit]) expect(step).not.toHaveBeenCalled();
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', 'prepare-1', TOKEN);
  });

  it('is checked the same when the app loaded this package twice', async () => {
    let copy!: { openCryptoPayRecoveryApi: typeof openCryptoPayRecoveryApi };
    jest.isolateModules(() => {
      copy = jest.requireActual('../session/open-crypto-pay');
    });
    expect(copy.openCryptoPayRecoveryApi).not.toBe(openCryptoPayRecoveryApi);

    const { txid } = signedBy(ring);
    const recover = (answer: WalletOpenCryptoPayRecoverPrepare) => {
      const api = server(answer) as unknown as WalletApi;
      const adapter = copy.openCryptoPayRecoveryApi(api, unknown(txid), { changeAddress: change(ring) });
      return new BitcoinSend({ api: adapter, keys: ring, token: TOKEN }).prepareCancel(txid);
    };
    await expect(recover(recovery(ring))).resolves.toMatchObject({ replaced: { fee: BigInt(PAYMENT_FEE) } });
    await expect(recover(recovery(ring, { fee: RECOVERY_FEE + 1 }))).rejects.toThrow(`exceeds ${RECOVERY_FEE} sat`);
    const unproven = { ...recovery(ring), originalTransaction: undefined as unknown as string };
    await expect(recover(unproven)).rejects.toThrow('did not send the payment');
  });

  it('is not asked for with a rate that is none', () => {
    const recover = (rate: object) => () =>
      openCryptoPayRecoveryApi({} as WalletApi, unknown(), { changeAddress: change(ring), ...rate });
    const invalid = expect.objectContaining({ code: 'invalid-fee-rate' });
    for (const rate of [{ feeRateSatPerVb: 1000.1 }, { feeRate: 'faster' }]) expect(recover(rate)).toThrow(invalid);
  });

  it('takes the coins of an accepted payment back as well, which is recoverable later', async () => {
    const { txid } = signedBy(ring);
    const bitcoin = { ...payment().bitcoin!, txid, outcomeUnknown: false, recoverableAt: '2027-01-13T12:00:00.000Z' };
    const of = payment({ status: 'accepted', bitcoin });
    const api = server(recovery(ring));
    await sender(api, ring, { of, recovery: { changeAddress: change(ring) } }).cancelPayment(txid, YES);
    // wallet-api alone decides from when on.
    expect(api.openCryptoPayRecoverSubmit).toHaveBeenCalledTimes(1);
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
    const api = server(recovery(ring, { to }));
    const { txid } = signedBy(ring);
    const recovering = sender(api, ring, { of: unknown(txid), recovery: { changeAddress } });
    await expect(recovering.cancelPayment(txid, YES)).rejects.toMatchObject({ code: 'cancel-mismatch' });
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
    expect(build({ selectedMethodId: 'Lightning:BTC' })).toThrow(mismatch);
    const [, method] = payment().methods;
    expect(build({ methods: [{ ...method, amount: '39999' }] })).toThrow(mismatch);
    expect(() => openCryptoPaySendApi({} as WalletApi, payment({ bitcoin: null }))).toThrow(notReady);
  });

  it('refuses a payment by a wallet of the list, whose addresses the routes do not know', async () => {
    const api = openCryptoPaySendApi(server(prepared(ring)) as unknown as WalletApi, payment());
    const request = { importId: 'w-1' } as WalletBitcoinDevicePrepareRequest;
    await expect(api.bitcoinPrepare('BitcoinRegtest', request)).rejects.toMatchObject({ code: 'invalid-options' });
  });

  it.each([
    ['an unknown outcome', { bitcoin: { ...payment().bitcoin!, outcomeUnknown: true } }],
    ['a transaction', { bitcoin: { ...payment().bitcoin!, txid: PAYMENT_TXID } }],
    ['no quote', { quote: null }],
    ['a quote without a readable end', { quote: { id: 'plq_1', expiresAt: 'soon' } }],
    ['another state', { status: 'submitted' }],
    // Chosen before Bitcoin, and named by the lookup of its send, which may be a renewed one.
    ['a Lightning send that may still pay', { status: 'submitted', lightning: { lookupId: 'lookup-2' } }],
  ])('prepares no transaction for a payment with %s, also through the api itself', async (_what, overrides) => {
    const of = payment(overrides);
    const notReady = { code: 'open-crypto-pay-not-ready' };
    expect(() => openCryptoPaySendParams(of, params(ring))).toThrow(expect.objectContaining(notReady));
    const api = server(prepared(ring));
    // The parameters of the payment as it was before.
    const paying = sender(api, ring, { of }).send(openCryptoPaySendParams(payment(), params(ring)), YES);
    await expect(paying).rejects.toMatchObject(notReady);
    expect(api.openCryptoPayPrepare).not.toHaveBeenCalled();
  });

  it.each([
    ['another address', { destination: own(PRF_RING) }],
    ['another amount', { amount: AMOUNT - 1 }],
    ['every coin', { amount: 'max' as const }],
  ])('asks for no transaction that pays %s instead of what the payment asks for', async (_what, other) => {
    const api = server(prepared(ring));
    const paying = send(api).send({ ...openCryptoPaySendParams(payment(), params(ring)), ...other }, YES);
    await expect(paying).rejects.toMatchObject({ code: 'open-crypto-pay-mismatch' });
    expect(api.openCryptoPayPrepare).not.toHaveBeenCalled();
  });

  it.each(['payment', 'recovery'])('releases a prepared %s of another payment, unseen and unsigned', async (what) => {
    const recover = what === 'recovery';
    const api = server({ ...prepared(ring, { recover }), paymentId: 'pay-2' });
    // The refusal stays the error when the release fails.
    api.bitcoinCancelPrepare.mockRejectedValueOnce(new ApiException(0, 'offline'));
    const confirm = jest.fn(YES);
    const running = recover
      ? sender(api, ring, { of: unknown(), recovery: { changeAddress: change(ring) } }).cancelPayment(
          PAYMENT_TXID,
          confirm,
        )
      : send(api).send(openCryptoPaySendParams(payment(), params(ring)), confirm);
    await expect(running).rejects.toMatchObject({ code: 'open-crypto-pay-mismatch' });
    expect(confirm).not.toHaveBeenCalled();
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', 'prepare-1', TOKEN);
    expect(api.openCryptoPaySubmit).not.toHaveBeenCalled();
    expect(api.openCryptoPayRecoverSubmit).not.toHaveBeenCalled();
  });

  it.each([
    ['says that it may be replaced', { rbf: true }, {}],
    ['does not say whether it may be replaced', { rbf: undefined as unknown as boolean }, {}],
    ['signals BIP 125 in an input', {}, { sequence: 0xfffffffd }],
  ])('releases a payment that %s, unseen and unsigned', async (_what, answer, options) => {
    const api = server({ ...prepared(ring, options), ...answer });
    const confirm = jest.fn(YES);
    const paying = send(api).send(openCryptoPaySendParams(payment(), params(ring)), confirm);
    await expect(paying).rejects.toMatchObject({ code: 'open-crypto-pay-mismatch' });
    for (const step of [confirm, api.openCryptoPaySubmit]) expect(step).not.toHaveBeenCalled();
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', 'prepare-1', TOKEN);
  });

  it('pays on Bitcoin when the offer names no payment for Lightning', async () => {
    const [lightning, method] = payment().methods;
    const off = { ...lightning, available: false, reason: 'providerUnavailable' };
    const of = payment({ methods: [off, method] });
    const api = server(prepared(ring));
    await sender(api, ring, { of }).send(openCryptoPaySendParams(of, params(ring)), YES);
    expect(api.openCryptoPaySubmit).toHaveBeenCalledTimes(1);
  });

  it('signs a payment whose inputs only carry a lock time, which signals no replacement', async () => {
    const api = server(prepared(ring, { sequence: 0xfffffffe }));
    await send(api).send(openCryptoPaySendParams(payment(), params(ring)), YES);
    expect(api.openCryptoPaySubmit).toHaveBeenCalledTimes(1);
  });

  it('refuses and releases a payment whose PSBT cannot be read', async () => {
    const api = server({ ...prepared(ring), psbt: 'cHNidA==' });
    const paying = send(api).send(openCryptoPaySendParams(payment(), params(ring)), YES);
    await expect(paying).rejects.toMatchObject({ code: 'invalid-psbt' });
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
    expect(api.openCryptoPaySubmit).not.toHaveBeenCalled();
  });

  it.each([
    ['OpenCryptoPayUnresolved', 409],
    ['OpenCryptoPayMethodUnavailable', 409],
    ['OpenCryptoPayExpired', 410],
  ])('hands the refusal %s of the prepare to the caller, and nothing is confirmed or signed', async (code, status) => {
    const api = server(prepared(ring));
    const refusal = new ApiException(status, code, code, undefined, false, undefined, 'Not now.');
    api.openCryptoPayPrepare.mockRejectedValue(refusal);
    const confirm = jest.fn(YES);
    const gate = jest.fn();
    const paying = sender(api, ring, { gate }).send(openCryptoPaySendParams(payment(), params(ring)), confirm);
    // The refusal itself, no error with a signed transaction: there was nothing to sign.
    await expect(paying).rejects.toBe(refusal);
    for (const step of [confirm, gate, api.openCryptoPaySubmit]) expect(step).not.toHaveBeenCalled();
  });
});

describe('the end of the quote of an OpenCryptoPay payment', () => {
  const ring = PASSWORD_RING;
  const AFTER_QUOTE = Date.parse('2026-12-30T12:05:00.000Z');
  const ENDED = {
    code: 'prepare-expired',
    cause: { statusCode: 410, code: 'OpenCryptoPayExpired', prepareId: 'prepare-1' },
  };

  it.each(['the review', 'the confirmation of the account'])('ends the payment during %s', async (step) => {
    const api = server(prepared(ring));
    const gate = jest.fn(async () => {
      clock.mockReturnValue(AFTER_QUOTE);
      return { challengeId: 'c', signature: 'sig' } as WalletSubmitConfirmation;
    });
    const confirm = () => {
      if (step === 'the review') clock.mockReturnValue(AFTER_QUOTE);
      return true;
    };
    const send = sender(api, ring, { gate });
    const sign = jest.spyOn(send, 'sign');
    const paying = send.send(openCryptoPaySendParams(payment(), params(ring)), confirm);
    await expect(paying).rejects.toMatchObject(ENDED);
    // Nobody is asked to confirm a payment whose quote ended before.
    expect(gate).toHaveBeenCalledTimes(step === 'the review' ? 0 : 1);
    for (const fn of [sign, api.bitcoinCheckPrepare, api.openCryptoPaySubmit]) expect(fn).not.toHaveBeenCalled();
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => Promise<void>]>([
    ['is allowed', async () => undefined],
    ['is not answered', () => Promise.reject(new ApiException(0, 'offline'))],
    ['takes too long', () => new Promise(() => undefined)],
    ['finds no such route', () => Promise.reject(new ApiException(404, 'Cannot POST'))],
  ])("ends the payment during wallet-api's check, also when it %s", async (_what, answer) => {
    const api = server(prepared(ring));
    const check = () => {
      clock.mockReturnValue(AFTER_QUOTE);
      return answer();
    };
    const send = sender(api, ring, { checkTimeoutMs: 1 });
    const sign = jest.spyOn(send, 'sign');
    api.bitcoinCheckPrepare.mockImplementationOnce(check);
    const paying = send.send(openCryptoPaySendParams(payment(), params(ring)), YES);
    await expect(paying).rejects.toMatchObject(ENDED);
    expect(api.bitcoinCheckPrepare).toHaveBeenCalledTimes(1);
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);

    // The same for a flow that signs by itself, which releases nothing.
    clock.mockReturnValue(NOW);
    const shown = await send.prepare(openCryptoPaySendParams(payment(), params(ring)));
    api.bitcoinCheckPrepare.mockImplementationOnce(check);
    await expect(send.signAsync(shown)).rejects.toMatchObject(ENDED);
    expect(api.bitcoinCheckPrepare).toHaveBeenCalledTimes(2);
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
    for (const fn of [sign, api.openCryptoPaySubmit]) expect(fn).not.toHaveBeenCalled();
  });

  it('is left to wallet-api until then, and for a payment without a quote', async () => {
    const api = server(prepared(ring));
    clock.mockReturnValue(AFTER_QUOTE - 1);
    const paid = await sender(api, ring).send(openCryptoPaySendParams(payment(), params(ring)), YES);
    const asked = ['BitcoinRegtest', 'prepare-1', TOKEN, expect.any(AbortSignal)];
    expect(api.bitcoinCheckPrepare).toHaveBeenCalledWith(...asked);
    expect(api.openCryptoPaySubmit).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(AFTER_QUOTE);
    const without = sender(api, ring, { of: payment({ quote: null }) });
    await expect(without.signAsync(paid.prepared)).resolves.toMatchObject({ txid: paid.txid });
    expect(api.bitcoinCheckPrepare).toHaveBeenCalledTimes(2);
  });

  it('is shown as the end of the prepared transaction, whose own end stops nothing', async () => {
    const prepare = (expiresAt: string) =>
      sender(server({ ...prepared(ring), expiresAt }), ring).prepare(openCryptoPaySendParams(payment(), params(ring)));
    const early = '2026-12-30T12:03:00.000Z';
    expect((await prepare(early)).prepare.expiresAt).toBe(early);
    expect((await prepare('2026-12-30T12:10:00.000Z')).prepare.expiresAt).toBe('2026-12-30T12:05:00.000Z');

    for (const expiresAt of ['soon', '2026-12-30T11:00:00.000Z']) {
      const api = server({ ...prepared(ring), expiresAt });
      await sender(api, ring).send(openCryptoPaySendParams(payment(), params(ring)), YES);
      expect(api.openCryptoPaySubmit).toHaveBeenCalledTimes(1);
    }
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

  it('takes a minimum that is a rate but for its floating-point error as that rate', async () => {
    const of = payment({ bitcoin: { ...payment().bitcoin!, minFeeRateSatPerVb: 1 + Number.EPSILON } });
    await expect(sender(server(prepared(ring)), ring, { of }).fees()).resolves.toMatchObject({ rates: { slow: 1 } });
  });

  it.each([NaN, Infinity, -1, 1000.1, '1' as unknown as number])('has no minimum of %s', async (minFeeRateSatPerVb) => {
    const of = payment({ bitcoin: { ...payment().bitcoin!, minFeeRateSatPerVb } });
    const mismatch = { code: 'open-crypto-pay-mismatch' };
    expect(() => openCryptoPaySendParams(of, params(ring))).toThrow(expect.objectContaining(mismatch));
    const api = server(prepared(ring));
    const send = sender(api, ring, { of });
    await expect(send.fees()).rejects.toMatchObject(mismatch);
    await expect(send.prepare(openCryptoPaySendParams(payment(), params(ring)))).rejects.toMatchObject(mismatch);
    expect(api.openCryptoPayPrepare).not.toHaveBeenCalled();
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

  it.each(['queued', 'broadcast', 'confirmed'] as const)('is told as wallet-api names it: %s', async (status) => {
    const api = server(prepared(ring), { status, alreadySubmitted: true });
    await expect(pay(api)).resolves.toMatchObject({ status, alreadySubmitted: true });
  });

  it.each([
    ['payment', { paymentId: 'pay-2' }],
    ['payment', { prepareId: 'prepare-2' }],
    ['recovery', { paymentId: 'pay-2' }],
    ['recovery', { prepareId: 'prepare-2' }],
  ])('is unknown when the answer to a submitted %s names %j', async (what, submitted) => {
    const recover = what === 'recovery';
    const api = server(recover ? recovery(ring) : prepared(ring), submitted);
    const { txid } = signedBy(ring);
    const running = recover
      ? sender(api, ring, { of: unknown(txid), recovery: { changeAddress: change(ring) } }).cancelPayment(txid, YES)
      : pay(api);
    const error = (await running.catch((caught: unknown) => caught)) as BitcoinSubmitError;
    expect(error).toBeInstanceOf(BitcoinSubmitError);
    expect(error.code).toBe('submit-unknown');
    // The signed transaction stays with the caller, and its coins stay reserved.
    expect(error.signed.hex).toBeTruthy();
    expect(recover ? api.openCryptoPayRecoverSubmit : api.openCryptoPaySubmit).toHaveBeenCalledTimes(1);
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('hands the same signed transaction in again after a lost answer, and prepares none anew', async () => {
    const api = server(prepared(ring));
    api.openCryptoPaySubmit.mockRejectedValue(new ApiException(0, 'offline'));
    const error = (await pay(api).catch((caught: unknown) => caught)) as BitcoinSubmitError;
    expect(error).toBeInstanceOf(BitcoinSubmitError);
    expect(error.code).toBe('submit-unknown');

    const again = server(prepared(ring));
    // The payment has its transaction and an unknown outcome by now, which refuses only a new one.
    const of = unknown(error.signed.txid);
    await sender(again, ring, { of }).submit(error.prepared, error.signed, { outcomeUnknown: true });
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
