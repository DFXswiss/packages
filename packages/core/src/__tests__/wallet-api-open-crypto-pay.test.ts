import { DfxHttpClient } from '../client/DfxHttpClient';
import {
  WalletApi,
  WalletApiUrl,
  isWalletFeatureEnabled,
  unfinishedOpenCryptoPayIds,
  walletApiRefusal,
  type WalletApiErrorCode,
  type WalletBitcoinOutgoing,
  type WalletDestination,
  type WalletOpenCryptoPayBitcoin,
  type WalletOpenCryptoPayCreateRequest,
  type WalletOpenCryptoPayErrorCode,
  type WalletOpenCryptoPayMethod,
  type WalletOpenCryptoPayPayment,
  type WalletOpenCryptoPayPrepare,
  type WalletOpenCryptoPayPrepareRequest,
  type WalletOpenCryptoPayRecoverPrepare,
  type WalletOpenCryptoPayRecoverRequest,
  type WalletOpenCryptoPaySelectRequest,
  type WalletOpenCryptoPayStatus,
  type WalletOpenCryptoPaySubmitRequest,
  type WalletOpenCryptoPaySubmitResponse,
} from '../index';

// Through the package root (CONTRIBUTING, "Adding or changing an API call"): the routes of wallet-api's feature
// `openCryptoPay`.

const ID = '0193002d-0000-7000-8000-0000000000c1';
const ROUTE = `wallet/open-crypto-pay/payments/${ID}`;

const METHOD: WalletOpenCryptoPayMethod = {
  id: 'Bitcoin:BTC',
  family: 'bitcoin',
  network: 'Bitcoin',
  assetId: 'Bitcoin:BTC',
  symbol: 'BTC',
  decimals: 8,
  amount: '5742',
  available: true,
  reason: null,
};

const BITCOIN: WalletOpenCryptoPayBitcoin = {
  address: 'bc1qexample',
  amountSats: 5742,
  minFeeRateSatPerVb: 1.5,
  txid: null,
  outcomeUnknown: false,
  recoverableAt: null,
};

const STATUS: WalletOpenCryptoPayStatus = 'ready';

const PAYMENT: WalletOpenCryptoPayPayment = {
  id: ID,
  status: STATUS,
  errorCode: null,
  link: 'https://api.dfx.swiss/v1/lnurlp/pl_1',
  merchant: { displayName: 'Shop', recipientName: null },
  description: 'Shop - CHF 4.5',
  requested: { currency: 'CHF', amount: '4.50' },
  quote: { id: 'plq_1', expiresAt: '2026-12-30T11:55:00.000Z' },
  methods: [METHOD],
  selectedMethodId: METHOD.id,
  amountChanged: false,
  lightning: null,
  bitcoin: BITCOIN,
  createdAt: '2026-12-30T11:50:00.000Z',
  updatedAt: '2026-12-30T11:50:01.000Z',
};

function client(answer: unknown) {
  const request = jest.fn((_config: unknown) => Promise.resolve(answer));
  return { api: new WalletApi({ request } as unknown as DfxHttpClient), request };
}

describe('the payments of an OpenCryptoPay link', () => {
  it('starts, reads, renews and chooses a payment with the wallet session', async () => {
    const { api, request } = client(PAYMENT);
    const create: WalletOpenCryptoPayCreateRequest = { input: 'LNURL1XYZ' };
    const select: WalletOpenCryptoPaySelectRequest = { methodId: METHOD.id };

    await expect(api.openCryptoPayCreate(create, 't')).resolves.toEqual(PAYMENT);
    await api.openCryptoPayPayment(ID, { waitSeconds: 20 }, 't');
    await api.openCryptoPayPayment(ID, { waitSeconds: 0 }, 't');
    await api.openCryptoPayPayment(ID, undefined, 't');
    await api.openCryptoPayRenew(ID, 't');
    await api.openCryptoPaySelect(ID, select, 't');

    expect(request.mock.calls.map(([config]) => config)).toEqual([
      { url: 'wallet/open-crypto-pay/payments', method: 'POST', data: create, token: 't' },
      { url: `${ROUTE}?waitSeconds=20`, method: 'GET', token: 't' },
      { url: `${ROUTE}?waitSeconds=0`, method: 'GET', token: 't' },
      { url: ROUTE, method: 'GET', token: 't' },
      { url: `${ROUTE}/renew`, method: 'POST', token: 't' },
      { url: `${ROUTE}/select`, method: 'POST', data: select, token: 't' },
    ]);
  });

  it('prepares and submits a payment and its recovery at their own routes', async () => {
    const answer: WalletOpenCryptoPaySubmitResponse = {
      paymentId: ID,
      prepareId: 'p-1',
      txid: 'ab'.repeat(32),
      status: 'queued',
      alreadySubmitted: false,
    };
    // @ts-expect-error The status of a submit is the one of the transaction, not the one of the payment.
    const ofPayment: WalletOpenCryptoPaySubmitResponse = { ...answer, status: 'submitted' };
    expect(ofPayment.status).not.toBe(answer.status);
    const { api, request } = client(answer);
    const prepare: WalletOpenCryptoPayPrepareRequest = {
      addresses: ['bc1qown'],
      changeAddress: 'bc1qchange',
      feeRate: 'normal',
    };
    const recover: WalletOpenCryptoPayRecoverRequest = { changeAddress: 'bc1qchange', feeRateSatPerVb: 3 };
    const submit: WalletOpenCryptoPaySubmitRequest = { prepareId: 'p-1', transactionHex: '02' };

    await api.openCryptoPayPrepare(ID, prepare, 't');
    await expect(api.openCryptoPaySubmit(ID, submit, 't')).resolves.toEqual(answer);
    await api.openCryptoPayRecoverPrepare(ID, recover, 't');
    await api.openCryptoPayRecoverSubmit(ID, submit, 't');

    expect(request.mock.calls.map(([config]) => config)).toEqual([
      { url: `${ROUTE}/prepare`, method: 'POST', data: prepare, token: 't' },
      { url: `${ROUTE}/submit`, method: 'POST', data: submit, token: 't' },
      { url: `${ROUTE}/recover/prepare`, method: 'POST', data: recover, token: 't' },
      { url: `${ROUTE}/recover/submit`, method: 'POST', data: submit, token: 't' },
    ]);
  });

  it('answers a recovery with the payment it takes back, which a prepare does not name', async () => {
    // Every field of wallet-api's OpenCryptoPayRecoverPrepareResponseDto that is always there.
    const prepare: WalletOpenCryptoPayPrepare = {
      paymentId: ID,
      prepareId: 'p-2',
      expiresAt: '2026-12-30T13:00:00.000Z',
      blockchain: 'Bitcoin',
      psbt: 'cHNidP8=',
      txid: 'cd'.repeat(32),
      destination: 'bc1qchange',
      amount: 99683,
      fee: 317,
      feeRate: 2.9,
      change: 0,
      changeAddress: null,
      changeAddedToFee: 0,
      vsize: 110,
      rbf: true,
      totalInput: 100000,
      uneconomicalUtxos: 0,
      inputs: [{ txid: 'ef'.repeat(32), vout: 1, value: 100000, address: 'bc1qown' }],
      outputs: [{ address: 'bc1qchange', value: 99683, kind: 'destination' }],
    };
    // @ts-expect-error A recovery always names both.
    const bare: WalletOpenCryptoPayRecoverPrepare = prepare;
    const answer: WalletOpenCryptoPayRecoverPrepare = { ...bare, originalFee: 306, originalTransaction: '0200' };
    const { api } = client(answer);
    const { originalFee, originalTransaction } = await api.openCryptoPayRecoverPrepare(ID, {
      changeAddress: 'bc1qchange',
      feeRate: 'normal',
    });
    expect([originalFee, originalTransaction]).toEqual([306, '0200']);
  });

  it('takes the methods of a local stack, a Lightning without a payment to pay and a renewed lookup', async () => {
    const regtest: WalletOpenCryptoPayMethod = {
      ...METHOD,
      network: 'BitcoinRegtest',
      assetId: 'BitcoinRegtest:BTC',
    };
    const lightning: WalletOpenCryptoPayMethod = {
      ...METHOD,
      id: 'Lightning:BTC',
      family: 'spark',
      network: 'Lightning',
      assetId: 'Spark:BTC',
      available: false,
      reason: 'providerUnavailable',
    };
    // The lookup of a signed Spark send stands beside the chosen Bitcoin.
    const answer: WalletOpenCryptoPayPayment = {
      ...PAYMENT,
      status: 'submitted',
      methods: [lightning, regtest],
      lightning: { lookupId: '0193002d-0000-7000-8000-0000000000d2' },
    };
    await expect(client(answer).api.openCryptoPayPayment(ID)).resolves.toEqual(answer);
  });

  it('keeps an id inside its route', async () => {
    const { api, request } = client(PAYMENT);
    expect(WalletApiUrl.openCryptoPayPayment('a/b')).toBe('wallet/open-crypto-pay/payments/a%2Fb');
    await expect(api.openCryptoPayPayment('..')).rejects.toThrow('Path segment leaves wallet-api');
    expect(request).not.toHaveBeenCalled();
  });

  it('is off unless wallet-api says that it is on', () => {
    const config = { families: { bitcoin: true, spark: true, evm: false } };
    expect(isWalletFeatureEnabled({ ...config, features: { openCryptoPay: true } }, 'openCryptoPay')).toBe(true);
    expect(isWalletFeatureEnabled({ ...config, features: { openCryptoPay: false } }, 'openCryptoPay')).toBe(false);
    expect(isWalletFeatureEnabled(config, 'openCryptoPay')).toBe(false);
  });

  it('names the link in a destination answer and the codes of a refusal', () => {
    const destination: WalletDestination = {
      kind: 'lnurlPay',
      family: 'bitcoin',
      resolver: 'service',
      openCryptoPay: true,
      normalized: PAYMENT.link,
    };
    const refusal: WalletApiErrorCode = 'OpenCryptoPayUnresolved';
    const end: WalletOpenCryptoPayErrorCode = 'amountChanged';
    expect([destination.openCryptoPay, refusal, end]).toEqual([true, 'OpenCryptoPayUnresolved', 'amountChanged']);
  });

  it.each([
    ['PaymentUnresolved', 409],
    ['OpenCryptoPayUnresolved', 409],
    ['OpenCryptoPayMethodUnavailable', 409],
    ['OpenCryptoPayExpired', 410],
  ] as const)('reads the refusal %s, with the unfinished payment when it names one', (code, statusCode) => {
    const refusal = { statusCode, code, userMessage: 'Wait.', retryable: false };
    expect(walletApiRefusal(refusal)).toEqual(refusal);
    expect(walletApiRefusal({ ...refusal, openCryptoPayId: ID })).toEqual({ ...refusal, openCryptoPayId: ID });
    expect(walletApiRefusal({ ...refusal, openCryptoPayId: 7 })).toEqual(refusal);
  });
});

describe('the unfinished payments of an account', () => {
  const row = (id?: string, status: WalletBitcoinOutgoing['status'] = 'queued'): WalletBitcoinOutgoing => ({
    txid: 'ab'.repeat(32),
    prepareId: 'p-1',
    status,
    amount: 5742,
    fee: 200,
    destination: 'bc1qexample',
    createdAt: '2026-12-30T11:50:00.000Z',
    broadcastAt: null,
    confirmedAt: null,
    blockHeight: null,
    attempts: 1,
    reason: null,
    ...(id === undefined ? {} : { openCryptoPayId: id }),
  });

  it('are found while they are sent, oldest first and each once', () => {
    const outgoing = [row('c'), row('b'), row(), row('d', 'broadcast'), row('e', 'rejected'), row('a')];
    expect(unfinishedOpenCryptoPayIds({ unresolvedPayment: row('a'), outgoing })).toEqual(['a', 'b', 'c']);
    // An hour after the last hand-over a payment holds back no other one: then only `outgoing` names it.
    expect(unfinishedOpenCryptoPayIds({ unresolvedPayment: null, outgoing: [row('b')] })).toEqual(['b']);
  });

  it('are ordered by their time, also when a newer one holds back the others', () => {
    const at = (id: string, time: string) => ({ ...row(id), createdAt: `2026-12-30T${time}:00.000Z` });
    // `a` was handed over more than an hour ago, so `b` could be sent after it and is the unresolved one.
    const a = at('a', '09:10');
    const b = at('b', '11:50');
    expect(unfinishedOpenCryptoPayIds({ unresolvedPayment: b, outgoing: [b, a] })).toEqual(['a', 'b']);
    // Also when `outgoing` does not name the unresolved one, and in whichever order it comes; it stays as it was.
    const outgoing = [a, at('c', '12:30'), b];
    expect(unfinishedOpenCryptoPayIds({ unresolvedPayment: at('d', '10:00'), outgoing })).toEqual(['a', 'd', 'b', 'c']);
    expect(outgoing.map(({ openCryptoPayId }) => openCryptoPayId)).toEqual(['a', 'c', 'b']);
    // The payment and the transaction that takes its coins back are one payment, as old as the first.
    const back = { ...at('a', '12:00'), replacesTxid: a.txid };
    expect(unfinishedOpenCryptoPayIds({ unresolvedPayment: back, outgoing: [back, b, a] })).toEqual(['a', 'b']);
  });

  it('are none for ordinary payments and an answer without the fields', () => {
    expect(unfinishedOpenCryptoPayIds({ unresolvedPayment: row(), outgoing: [row()] })).toEqual([]);
    expect(unfinishedOpenCryptoPayIds({})).toEqual([]);
  });
});
