import {
  DfxHttpClient,
  WalletApi,
  WalletApiUrl,
  sparkSendRequestOfDestination,
  sparkSendRequestOfSend,
  sparkSendResume,
  type SparkWalletFollowReceiveOptions,
  type SparkWalletReceiveOutcome,
  type SparkWalletReceiveResult,
  type SparkWalletSendRequest,
  type SparkWalletSendResume,
  type SparkWalletSession,
  type WalletDestination,
  type WalletDestinationAmountSource,
  type WalletSparkBalanceFiat,
  type WalletHistoryEntryDetail,
  type WalletHistorySparkPayment,
  type WalletPaymentSwap,
  type WalletSparkCreateReceiveRequest,
  type WalletSparkReceive,
  type WalletSparkSend,
  type WalletSparkSendQuery,
  type WalletSparkSends,
  type WalletSparkSendsQuery,
  type WalletSparkState,
} from '../index';

// Through the package root (CONTRIBUTING, "Adding or changing an API call"): the list of sends, the receive and
// balance fields, the amount source of a destination, and the rules a reloaded app resumes a send by.

function createMockHttpClient(resolve?: unknown) {
  const request = jest.fn().mockImplementation(() => Promise.resolve(resolve));
  return { request } as unknown as DfxHttpClient & { request: jest.Mock };
}

function lastCall(mock: ReturnType<typeof createMockHttpClient>) {
  const calls = mock.request.mock.calls;
  return calls[calls.length - 1][0];
}

const REQUEST_ID = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01';

function send(change: Partial<WalletSparkSend> = {}): WalletSparkSend {
  return {
    id: '5d3c6f0e-8f2b-4a7e-9c55-2c1d7e0a9b11',
    destination: 'spark1example',
    kind: 'sparkAddress',
    invoiceExpiresAt: null,
    amountSats: 1000,
    amountFiat: null,
    rate: null,
    clientRequestId: REQUEST_ID,
    status: 'prepared',
    package: null,
    amountSat: null,
    feeSat: null,
    target: null,
    paymentId: null,
    errorCode: null,
    createdAt: '2026-12-11T12:00:00.000Z',
    preparedAt: null,
    signedAt: null,
    publishedAt: null,
    expiresAt: null,
    updatedAt: '2026-12-11T12:00:00.000Z',
    ...change,
  };
}

describe('WalletApi.sparkSends', () => {
  it('reads the list of sends with the wallet session, with and without the open filter', async () => {
    const answer: WalletSparkSends = { sends: [send(), send({ status: 'published' })] };
    const mock = createMockHttpClient(answer);
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');

    await expect(api.sparkSends()).resolves.toEqual(answer);
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/sends', method: 'GET', token: 'wallet-token' });
    expect(WalletApiUrl.sparkSendList).toBe('wallet/spark/sends');
    // The list is not the route a send is created at.
    expect(WalletApiUrl.sparkSends).toBe('wallet/spark/send');

    const open: WalletSparkSendsQuery = { open: true };
    await api.sparkSends(open, 'other');
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/sends?open=true', method: 'GET', token: 'other' });
    await api.sparkSends({ open: false });
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/sends?open=false', method: 'GET', token: 'wallet-token' });
    await api.sparkSends({});
    expect(lastCall(mock).url).toBe('wallet/spark/sends');
  });
});

describe('WalletApi.sparkSend', () => {
  it('reads a send at once, and with a query as a long poll that a signal can end', async () => {
    const mock = createMockHttpClient(send());
    const api = new WalletApi(mock);
    api.setSessionToken('wallet-token');

    await expect(api.sparkSend('s-1')).resolves.toEqual(send());
    expect(lastCall(mock)).toStrictEqual({ url: 'wallet/spark/send/s-1', method: 'GET', token: 'wallet-token' });

    const query: WalletSparkSendQuery = { waitSeconds: 20, knownStatus: 'requested' };
    const { signal } = new AbortController();
    await api.sparkSend('s-1', 'other', query, signal);
    expect(lastCall(mock)).toStrictEqual({
      url: 'wallet/spark/send/s-1?waitSeconds=20&knownStatus=requested',
      method: 'GET',
      token: 'other',
      signal,
    });
    await api.sparkSend('s-1', undefined, { waitSeconds: 0, knownStatus: 'a&b' });
    expect(lastCall(mock).url).toBe('wallet/spark/send/s-1?waitSeconds=0&knownStatus=a%26b');
  });
});

describe('sparkSendResume', () => {
  it.each([
    ['requested', null, REQUEST_ID, 'takeUp'],
    ['prepared', null, REQUEST_ID, 'takeUp'],
    ['requested', null, null, 'declineOnly'],
    ['prepared', null, '', 'declineOnly'],
    ['signed', '2026-12-11T12:01:00.000Z', REQUEST_ID, 'follow'],
    ['publishing', '2026-12-11T12:01:00.000Z', REQUEST_ID, 'follow'],
    ['unknown', '2026-12-11T12:01:00.000Z', REQUEST_ID, 'follow'],
    // A row that says prepared but holds a signature time is signed: never taken up or declined.
    ['prepared', '2026-12-11T12:01:00.000Z', REQUEST_ID, 'follow'],
    // A status this client does not know is never a reason to sign or pay again.
    ['settling', null, REQUEST_ID, 'follow'],
    ['published', '2026-12-11T12:01:00.000Z', REQUEST_ID, 'final'],
    ['failed', null, REQUEST_ID, 'final'],
    ['refused', null, REQUEST_ID, 'final'],
    ['expired', null, REQUEST_ID, 'final'],
    ['expired', '2026-12-11T12:01:00.000Z', REQUEST_ID, 'final'],
  ])('reads %s (signed at %s, request id %s) as %s', (status, signedAt, clientRequestId, expected) => {
    const how: SparkWalletSendResume = sparkSendResume({ status, signedAt, clientRequestId });
    expect(how).toBe(expected);
  });
});

describe('sparkSendRequestOfSend', () => {
  it('takes a send in sats up with its destination, amount and request id', () => {
    const request: SparkWalletSendRequest | undefined = sparkSendRequestOfSend(send());
    expect(request).toEqual({ destination: 'spark1example', amountSats: 1000, clientRequestId: REQUEST_ID });
  });

  it('takes a send in fiat up with the fiat amount as entered, not with the converted sats', () => {
    const row = send({
      amountSats: 14480,
      amountFiat: { amount: '10.50', currency: 'chf' },
      rate: { currency: 'chf', price: 72514.31, time: '2026-12-11T11:59:50.000Z' },
      status: 'requested',
    });
    expect(sparkSendRequestOfSend(row)).toEqual({
      destination: 'spark1example',
      amountFiat: { amount: '10.50', currency: 'chf' },
      clientRequestId: REQUEST_ID,
    });
  });

  it('takes a send without a stored amount up without one', () => {
    const row = send({ destination: 'lnbc1example', kind: 'bolt11', amountSats: null });
    expect(sparkSendRequestOfSend(row)).toEqual({ destination: 'lnbc1example', clientRequestId: REQUEST_ID });
  });

  it('takes the send of a swap through DFX up with its swap, never with its leaf swap', () => {
    const dfxSwap: WalletPaymentSwap = { orderUid: 'Q1', targetAssetId: 'Bitcoin:BTC', targetAmount: '0.00001' };
    const leafSwap = { sats: 5, confirmedAt: null };
    const amountFiat = { amount: '10.50', currency: 'chf' as const };
    const intent = { destination: 'spark1example', clientRequestId: REQUEST_ID };
    expect(sparkSendRequestOfSend(send({ dfxSwap, swap: leafSwap }))).toStrictEqual({
      ...intent,
      amountSats: 1000,
      swap: dfxSwap,
    });
    expect(sparkSendRequestOfSend(send({ dfxSwap, amountFiat }))).toStrictEqual({
      ...intent,
      amountFiat,
      swap: dfxSwap,
    });
    const ordinary = sparkSendRequestOfSend(send({ dfxSwap: null, swap: leafSwap }));
    expect(ordinary).toStrictEqual({ ...intent, amountSats: 1000 });
  });

  it.each([
    ['a send without a request id', send({ clientRequestId: null })],
    ['a signed send', send({ status: 'signed', signedAt: '2026-12-11T12:01:00.000Z' })],
    ['a send whose outcome is unknown', send({ status: 'unknown' })],
    ['a published send', send({ status: 'published' })],
    ['a refused send', send({ status: 'refused' })],
  ])('answers no request for %s', (_label, row) => {
    expect(sparkSendRequestOfSend(row)).toBeUndefined();
  });
});

describe('sparkSendRequestOfDestination', () => {
  const invoice: WalletDestination = { kind: 'bolt11', family: 'spark', normalized: 'lnbc1example' };
  const address: WalletDestination = { kind: 'sparkAddress', family: 'spark', normalized: 'spark1example' };
  const source = (value: WalletDestinationAmountSource) => value;

  it('sends no amount for an invoice that carries its own, whatever the URI named or the user entered', () => {
    const answer: WalletDestination = {
      ...invoice,
      amountSats: 2500,
      amountSource: source('invoice'),
      uriAmountSats: 9999,
    };
    expect(sparkSendRequestOfDestination(answer)).toEqual({ destination: 'lnbc1example' });
    expect(sparkSendRequestOfDestination(answer, { amountSats: 7 })).toEqual({ destination: 'lnbc1example' });
  });

  it.each([
    ['an invoice without an amount', invoice],
    ['a Spark address', address],
  ])('sends the amount of the BIP-21 URI for %s', (_label, destination) => {
    const answer: WalletDestination = { ...destination, amountSats: 100_000, amountSource: source('uri') };
    // Marked as the code's: the device sends it only when the scanned text names it.
    expect(sparkSendRequestOfDestination(answer)).toEqual({
      destination: destination.normalized,
      amountSats: 100_000,
      amountFromCode: true,
    });
    // The amount of the URI is the one that is shown and confirmed; another entry does not replace it.
    expect(sparkSendRequestOfDestination(answer, { amountSats: 7 })?.amountSats).toBe(100_000);
    expect(sparkSendRequestOfDestination(answer, { amountFiat: { amount: '1', currency: 'chf' } })).toEqual({
      destination: destination.normalized,
      amountSats: 100_000,
      amountFromCode: true,
    });
  });

  it('sends what the user entered when the answer names no amount: sats, fiat, or nothing yet', () => {
    expect(sparkSendRequestOfDestination(address, { amountSats: 1000 })).toEqual({
      destination: 'spark1example',
      amountSats: 1000,
    });
    expect(sparkSendRequestOfDestination(invoice, { amountFiat: { amount: '10.50', currency: 'eur' } })).toEqual({
      destination: 'lnbc1example',
      amountFiat: { amount: '10.50', currency: 'eur' },
    });
    expect(sparkSendRequestOfDestination(address)).toEqual({ destination: 'spark1example' });
  });

  it('sends the scanned text with the request, so the device pays only what it reads there', () => {
    expect(sparkSendRequestOfDestination(address, { amountSats: 1000 }, 'spark1scanned')).toEqual({
      destination: 'spark1example',
      scanned: 'spark1scanned',
      amountSats: 1000,
    });
    const answer: WalletDestination = { ...invoice, amountSats: 2500, amountSource: source('invoice') };
    expect(sparkSendRequestOfDestination(answer, {}, 'lnbc1scanned')).toEqual({
      destination: 'lnbc1example',
      scanned: 'lnbc1scanned',
    });
  });

  it('sends an amount of a wallet-api that does not name its source yet, as before', () => {
    expect(sparkSendRequestOfDestination({ ...invoice, amountSats: 2500 })).toEqual({
      destination: 'lnbc1example',
      amountSats: 2500,
      amountFromCode: true,
    });
  });

  it.each([
    [
      'a Bitcoin address',
      { kind: 'bitcoinAddress', family: 'bitcoin', normalized: 'bc1qexample', amountSats: 1, amountSource: 'uri' },
    ],
    ['a kind this client does not know', { kind: 'lnurl', family: 'spark', normalized: 'lnurl1example' }],
    ['a Spark kind of another family', { kind: 'bolt11', family: 'bitcoin', normalized: 'lnbc1example' }],
  ])('answers no Spark send for %s', (_label, destination) => {
    expect(sparkSendRequestOfDestination(destination, { amountSats: 5 })).toBeUndefined();
  });
});

describe('the receive, balance and session shapes', () => {
  it('reads a paid BOLT11 receive and one of a wallet-api before the fields', async () => {
    const paid: WalletSparkReceive = {
      id: 'r-1',
      method: 'bolt11',
      amountSats: 1000,
      description: null,
      status: 'ready',
      paymentRequest: 'lnbc10u1example',
      errorCode: null,
      invoiceExpiresAt: '2026-12-11T13:00:00.000Z',
      paid: true,
      paidAt: '2026-12-11T12:03:10.000Z',
      paymentId: '0198f1c2-0000-7000-8000-000000000001',
      createdAt: '2026-12-11T12:00:00.000Z',
      updatedAt: '2026-12-11T12:00:01.000Z',
    };
    const mock = createMockHttpClient(paid);
    const api = new WalletApi(mock);

    const answer = await api.sparkReceive('r-1', 't');
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/receive/r-1', method: 'GET', token: 't' });
    expect([answer.paid, answer.paidAt, answer.paymentId, answer.invoiceExpiresAt]).toEqual([
      true,
      '2026-12-11T12:03:10.000Z',
      '0198f1c2-0000-7000-8000-000000000001',
      '2026-12-11T13:00:00.000Z',
    ]);

    const address: WalletSparkReceive = { ...paid, method: 'sparkAddress', invoiceExpiresAt: null, paid: null };
    expect(address.paid).toBeNull();
    const { invoiceExpiresAt, paid: _paid, paidAt, paymentId, ...before } = paid;
    const old: WalletSparkReceive = before;
    expect([old.paid, invoiceExpiresAt, _paid, paidAt, paymentId].length).toBe(5);
  });

  it('asks for an invoice in fiat and reads its converted sats, amount and price', async () => {
    const answered: WalletSparkReceive = {
      id: 'r-2',
      method: 'bolt11',
      amountSats: 14480,
      description: null,
      status: 'requested',
      paymentRequest: null,
      errorCode: null,
      amountFiat: { amount: '10.50', currency: 'chf' },
      rate: { currency: 'chf', price: 72514.31, time: '2026-12-17T10:00:00.000Z' },
      createdAt: '2026-12-17T10:00:01.000Z',
      updatedAt: '2026-12-17T10:00:01.000Z',
    };
    const mock = createMockHttpClient(answered);
    const api = new WalletApi(mock);
    const request: WalletSparkCreateReceiveRequest = {
      method: 'bolt11',
      amountFiat: { amount: '10.50', currency: 'chf' },
    };

    const answer = await api.sparkCreateReceive(request, 't');
    expect(lastCall(mock)).toEqual({ url: 'wallet/spark/receive', method: 'POST', data: request, token: 't' });
    expect([answer.amountSats, answer.amountFiat, answer.rate?.price]).toEqual([
      14480,
      { amount: '10.50', currency: 'chf' },
      72514.31,
    ]);
  });

  it('reads a Spark payment of the merged history with what it names', async () => {
    const spark: WalletHistorySparkPayment = {
      paymentId: 'p-1',
      method: 'lightning',
      invoice: 'lnbc10u1example',
      address: null,
      description: 'Coffee',
    };
    const entry: WalletHistoryEntryDetail = {
      id: 's-abc',
      kind: 'receive',
      state: 'completed',
      time: '2026-12-17T10:00:00.000Z',
      legs: [{ assetId: 'Spark:BTC', amount: '0.00001', direction: 'in' }],
      fiatLegs: [],
      chainTxIds: [],
      dfxReference: null,
      fees: [],
      rates: [],
      paymentMethod: null,
      times: { created: '2026-12-17T10:00:00.000Z', updated: '2026-12-17T10:00:00.000Z', completed: null },
      chainTransactions: [],
      dfx: null,
      spark,
    };
    const mock = createMockHttpClient(entry);
    const answer = await new WalletApi(mock).historyEntry('s-abc', 't');
    expect(lastCall(mock)).toEqual({ url: 'wallet/history/s-abc', method: 'GET', token: 't' });
    expect(answer.spark).toEqual(spark);
  });

  it('reads the fiat value of the balance as wallet-api computed it', async () => {
    const balanceFiat: WalletSparkBalanceFiat = {
      chf: '1.81',
      eur: null,
      usd: '2.26',
      priceTime: '2026-12-11T11:59:50.000Z',
      stale: true,
    };
    const state: WalletSparkState = {
      session: null,
      wallet: { status: 'idle', errorCode: null, balanceSats: 2500, balanceFiat, syncedAt: null },
    };
    const mock = createMockHttpClient(state);

    const answer = await new WalletApi(mock).sparkState('t');
    expect(answer.wallet.balanceFiat).toEqual(balanceFiat);
    const none: WalletSparkState = { session: null, wallet: { ...state.wallet, balanceSats: null, balanceFiat: null } };
    expect(none.wallet.balanceFiat).toBeNull();
  });

  it('names what a session offers a screen for the list of sends and a receive', () => {
    const options: SparkWalletFollowReceiveOptions = { intervalMs: 1, stopped: () => false, onUpdate: () => undefined };
    const outcome: SparkWalletReceiveOutcome = 'paid';
    const session: Pick<SparkWalletSession, 'sends' | 'declineSend' | 'followReceive'> = {
      sends: async () => ({ sends: [] }),
      declineSend: async () => send({ status: 'refused' }),
      followReceive: async (): Promise<SparkWalletReceiveResult> => ({ receive: {} as WalletSparkReceive, outcome }),
    };
    expect(Object.keys(session)).toEqual(['sends', 'declineSend', 'followReceive']);
    expect(options.stopped?.()).toBe(false);
  });
});
