import {
  SparkWalletStore,
  sparkSendRequestOfDestination,
  sparkSendRequestOfSend,
  sparkSendResume,
  type SparkWalletFollowReceiveOptions,
  type SparkWalletReceiveResult,
  type SparkWalletSendResult,
  type SparkWalletSendsView,
  type SparkWalletSession,
  type WalletDestination,
  type WalletSparkBalanceFiat,
  type WalletSparkReceive,
  type WalletSparkSend,
  type WalletSparkSends,
} from '../index';

// The parts of a Spark wallet screen that need no storage of the app: the list of sends wallet-api keeps, going on
// with one of them after a reload, a receive that is followed until it is paid, the fiat value of the balance, and
// the amount a checked destination fixes.

const NOW = Date.parse('2026-12-11T12:00:00.000Z');
const REQUEST_ID = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01';

function send(id: string, status: string, change: Partial<WalletSparkSend> = {}): WalletSparkSend {
  return {
    id,
    destination: 'spark1example',
    kind: 'sparkAddress',
    invoiceExpiresAt: null,
    amountSats: 1000,
    amountFiat: null,
    rate: null,
    clientRequestId: REQUEST_ID,
    status,
    package: null,
    amountSat: null,
    feeSat: null,
    target: null,
    paymentId: null,
    errorCode: null,
    createdAt: '2026-12-11T11:00:00.000Z',
    preparedAt: null,
    signedAt: null,
    publishedAt: null,
    expiresAt: null,
    updatedAt: '2026-12-11T11:00:00.000Z',
    ...change,
  };
}

function receive(change: Partial<WalletSparkReceive> = {}): WalletSparkReceive {
  return {
    id: 'r-1',
    method: 'bolt11',
    amountSats: 1000,
    description: null,
    status: 'ready',
    paymentRequest: 'lnbc10u1example',
    errorCode: null,
    invoiceExpiresAt: '2026-12-11T13:00:00.000Z',
    paid: false,
    paidAt: null,
    paymentId: null,
    createdAt: '2026-12-11T12:00:00.000Z',
    updatedAt: '2026-12-11T12:00:00.000Z',
    ...change,
  };
}

const PAID = { paid: true, paidAt: '2026-12-11T12:03:10.000Z', paymentId: 'p-1' };

function fakeSession() {
  return {
    sessionState: { status: 'running', attempt: 0 },
    on: jest.fn(() => () => undefined),
    state: jest.fn(async () => ({
      session: null,
      wallet: {
        status: 'idle',
        errorCode: null,
        balanceSats: 2500 as number | null,
        balanceFiat: undefined as WalletSparkBalanceFiat | null | undefined,
        syncedAt: null,
      },
    })),
    payments: jest.fn(async () => ({ payments: [] })),
    sends: jest.fn(async (): Promise<WalletSparkSends> => ({ sends: [] })),
    receive: jest.fn(),
    followReceive: jest.fn(),
    send: jest.fn(),
    readSend: jest.fn(),
    followSend: jest.fn(),
    renewSend: jest.fn(),
    declineSend: jest.fn(),
  };
}

function setup(withSession = true) {
  const session = fakeSession();
  const checkDestination = jest.fn();
  const store = new SparkWalletStore({
    ...(withSession ? { session: session as unknown as SparkWalletSession } : {}),
    checkDestination,
    refreshMs: 0,
    now: () => NOW,
  });
  return { store, session, checkDestination };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** A `session.followReceive` the test drives. */
function drivenFollow(session: ReturnType<typeof fakeSession>) {
  let options!: SparkWalletFollowReceiveOptions;
  let finish!: (result: SparkWalletReceiveResult) => void;
  let fail!: (error: unknown) => void;
  session.followReceive.mockImplementation((_id: string, given: SparkWalletFollowReceiveOptions) => {
    options = given;
    return new Promise<SparkWalletReceiveResult>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
  });
  return {
    update: (row: WalletSparkReceive) => options.onUpdate?.(row),
    stopped: () => options.stopped?.(),
    finish: (result: SparkWalletReceiveResult) => finish(result),
    fail: (error: unknown) => fail(error),
  };
}

const PUBLISHED: SparkWalletSendResult = {
  send: send('s-1', 'published'),
  outcome: 'published',
  final: true,
  mayPayAgain: false,
};

describe('SparkWalletStore: the fiat value of the balance', () => {
  it('passes through what wallet-api computed, and null where it has none', async () => {
    const { store, session } = setup();
    const balanceFiat: WalletSparkBalanceFiat = {
      chf: '1.81',
      eur: null,
      usd: '2.26',
      priceTime: '2026-12-11T11:59:50.000Z',
      stale: true,
    };
    session.state.mockResolvedValue({
      session: null,
      wallet: { status: 'idle', errorCode: null, balanceSats: 2500, balanceFiat, syncedAt: null },
    });
    store.start();
    await flush();
    expect(store.getSnapshot().balance.fiat).toBe(balanceFiat);
    expect(store.getSnapshot().balance.sats).toBe(2500);

    session.state.mockResolvedValue({
      session: null,
      wallet: { status: 'idle', errorCode: null, balanceSats: null, balanceFiat: null, syncedAt: null },
    });
    await store.refresh();
    expect(store.getSnapshot().balance.fiat).toBeNull();

    // A wallet-api before the field.
    session.state.mockResolvedValue({
      session: null,
      wallet: { status: 'idle', errorCode: null, balanceSats: 1, balanceFiat: undefined, syncedAt: null },
    });
    await store.refresh();
    expect(store.getSnapshot().balance.fiat).toBeNull();
    store.dispose();
  });
});

describe('SparkWalletStore: the sends wallet-api lists', () => {
  const OPEN = [
    send('s-5', 'prepared'),
    send('s-4', 'requested'),
    send('s-3', 'signed', { signedAt: '2026-12-11T11:01:00.000Z' }),
    send('s-2', 'unknown', { signedAt: '2026-12-11T11:01:00.000Z' }),
  ];
  const RECENT = [send('s-1', 'published'), send('s-0', 'refused')];

  it('reads the list when it starts and keeps open and recently ended sends apart, in the order of wallet-api', async () => {
    const { store, session } = setup();
    session.sends.mockResolvedValue({ sends: [OPEN[0], RECENT[0], OPEN[1], OPEN[2], RECENT[1], OPEN[3]] });
    store.start();
    expect(store.getSnapshot().sends.loading).toBe(true);
    await flush();

    expect(session.sends).toHaveBeenCalledTimes(1);
    expect(session.sends).toHaveBeenCalledWith();
    const view: SparkWalletSendsView = store.getSnapshot().sends;
    expect(view).toEqual({ open: OPEN, recent: RECENT, loadedAt: NOW, loading: false });
    store.dispose();
  });

  it('reads the list again with every refresh and when the session starts to run', async () => {
    const session = fakeSession();
    let listener!: (state: { status: string; attempt: number }) => void;
    session.sessionState = { status: 'starting', attempt: 0 };
    session.on.mockImplementation(((_event: string, given: typeof listener) => {
      listener = given;
      return () => undefined;
    }) as never);
    const store = new SparkWalletStore({
      session: session as unknown as SparkWalletSession,
      checkDestination: jest.fn(),
      refreshMs: 0,
    });
    store.start();
    await flush();
    expect(session.sends).toHaveBeenCalledTimes(1);

    session.sends.mockResolvedValue({ sends: [OPEN[0]] });
    listener({ status: 'running', attempt: 0 });
    await flush();
    expect(session.sends).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().sends.open).toEqual([OPEN[0]]);

    await store.refresh();
    expect(session.sends).toHaveBeenCalledTimes(3);
    store.dispose();
  });

  it('keeps the lists of the read before and names the code when a read fails', async () => {
    const { store, session } = setup();
    session.sends.mockResolvedValue({ sends: [OPEN[0], RECENT[0]] });
    store.start();
    await flush();
    session.sends.mockRejectedValue({ code: 'SessionInvalid' });

    await store.refresh();

    expect(store.getSnapshot().sends).toEqual({
      open: [OPEN[0]],
      recent: [RECENT[0]],
      loadedAt: NOW,
      loading: false,
      errorCode: 'SessionInvalid',
    });
    // The other reads of the refresh are not affected.
    expect(store.getSnapshot().balance.errorCode).toBeUndefined();
    store.dispose();
  });

  it('follows a signed send of the list and never sends it again', async () => {
    const { store, session } = setup();
    session.sends.mockResolvedValue({ sends: OPEN });
    session.followSend.mockResolvedValue(PUBLISHED);
    store.start();
    await flush();

    for (const id of ['s-3', 's-2']) {
      expect(sparkSendResume(store.getSnapshot().sends.open.find((row) => row.id === id) as WalletSparkSend)).toBe(
        'follow',
      );
      await store.resumeSend(id);
      expect(session.followSend).toHaveBeenLastCalledWith(id);
      expect(store.getSnapshot().sending).toEqual({ stage: 'done', sendId: id, result: PUBLISHED });
    }
    expect(session.send).not.toHaveBeenCalled();
    store.dispose();
  });

  it('takes an unsigned send of the list up again with the request of its row, through confirming', async () => {
    const { store, session } = setup();
    const fiat = send('s-6', 'requested', {
      amountSats: 14480,
      amountFiat: { amount: '10.50', currency: 'chf' },
      rate: { currency: 'chf', price: 72514.31, time: '2026-12-11T11:59:50.000Z' },
    });
    session.sends.mockResolvedValue({ sends: [OPEN[0], fiat] });
    session.send.mockResolvedValue(PUBLISHED);
    store.start();
    await flush();

    await store.resumeSend('s-5');
    expect(session.send).toHaveBeenLastCalledWith(
      { destination: 'spark1example', amountSats: 1000, clientRequestId: REQUEST_ID },
      expect.any(Function),
      expect.any(Object),
    );
    expect(session.send.mock.calls[0][0]).toEqual(sparkSendRequestOfSend(OPEN[0]));
    expect(store.getSnapshot().sending).toMatchObject({ stage: 'done', clientRequestId: REQUEST_ID });

    await store.resumeSend('s-6');
    expect(session.send).toHaveBeenLastCalledWith(
      { destination: 'spark1example', amountFiat: { amount: '10.50', currency: 'chf' }, clientRequestId: REQUEST_ID },
      expect.any(Function),
      expect.any(Object),
    );
    expect(session.followSend).not.toHaveBeenCalled();
    store.dispose();
  });

  it('names why a send cannot be resumed: not in the list, or unsigned without a request id', async () => {
    const { store, session } = setup();
    session.sends.mockResolvedValue({ sends: [send('s-7', 'prepared', { clientRequestId: null }), RECENT[0]] });
    store.start();
    await flush();

    await store.resumeSend('s-7');
    expect(store.getSnapshot().sending).toEqual({ stage: 'failed', sendId: 's-7', code: 'spark-send-not-resumable' });
    // A send that ended is not open, and neither is an id wallet-api does not list.
    await store.resumeSend('s-1');
    expect(store.getSnapshot().sending).toEqual({ stage: 'failed', sendId: 's-1', code: 'spark-send-not-open' });
    await store.resumeSend('nope');
    expect(store.getSnapshot().sending).toEqual({ stage: 'failed', sendId: 'nope', code: 'spark-send-not-open' });
    expect(session.send).not.toHaveBeenCalled();
    expect(session.followSend).not.toHaveBeenCalled();
    store.dispose();
  });

  // R1 of the security review: a send the device cannot bind to a record of its own is refused by the session
  // (`spark-send-unbound`); the screen ends failed with that code and nothing is paid.
  it("ends failed with the session's refusal of a send it holds no record of", async () => {
    const { store, session } = setup();
    session.sends.mockResolvedValue({ sends: OPEN });
    session.send.mockRejectedValue(Object.assign(new Error('unbound'), { code: 'spark-send-unbound' }));
    store.start();
    await flush();
    await store.resumeSend('s-5');
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().sending).toMatchObject({ stage: 'failed', code: 'spark-send-unbound' });
    store.dispose();
  });

  it('resumes nothing while a send of this screen is on its way', async () => {
    const { store, session } = setup();
    session.sends.mockResolvedValue({ sends: OPEN });
    session.send.mockReturnValue(new Promise(() => undefined));
    store.start();
    await flush();
    void store.send({ destination: 'spark1other', amountSats: 5 });

    await store.resumeSend('s-5');
    await store.resumeSend('s-3');
    await store.sendDestination();

    expect(session.send).toHaveBeenCalledTimes(1);
    expect(session.followSend).not.toHaveBeenCalled();
    expect(store.getSnapshot().sending.stage).toBe('checking');
    store.dispose();
  });

  it('declines an open send as the user and reads the list again', async () => {
    const { store, session } = setup();
    session.sends.mockResolvedValue({ sends: [OPEN[0]] });
    store.start();
    await flush();
    session.declineSend.mockResolvedValue(send('s-5', 'refused'));
    session.sends.mockResolvedValue({ sends: [send('s-5', 'refused')] });

    await store.declineOpenSend('s-5');

    expect(session.declineSend).toHaveBeenCalledWith('s-5');
    expect(store.getSnapshot().sends).toEqual({
      open: [],
      recent: [send('s-5', 'refused')],
      loadedAt: NOW,
      loading: false,
    });
    store.dispose();
  });

  it('names the code when wallet-api does not close the send, with the list as it is now', async () => {
    const { store, session } = setup();
    session.sends.mockResolvedValue({ sends: [OPEN[2]] });
    store.start();
    await flush();
    session.declineSend.mockRejectedValue({ code: 'SparkRequestClosed' });

    await store.declineOpenSend('s-3');

    expect(store.getSnapshot().sends).toMatchObject({ open: [OPEN[2]], errorCode: 'SparkRequestClosed' });
    store.dispose();
  });

  it('declines nothing without a session, before it started or after it was disposed', async () => {
    const without = setup(false);
    without.store.start();
    await without.store.declineOpenSend('s-5');
    expect(without.store.getSnapshot().sends).toEqual({ open: [], recent: [], loadedAt: null, loading: false });

    const { store, session } = setup();
    await store.declineOpenSend('s-5');
    store.start();
    await flush();
    store.dispose();
    await store.declineOpenSend('s-5');
    expect(session.declineSend).not.toHaveBeenCalled();
  });
});

describe('SparkWalletStore: a receive that is followed until it is paid', () => {
  async function ready(row = receive()) {
    const context = setup();
    const driven = drivenFollow(context.session);
    context.session.receive.mockResolvedValue(row);
    context.store.start();
    await flush();
    await context.store.receive('bolt11', 1000);
    await flush();
    return { ...context, driven };
  }

  it('shows the invoice unpaid with its expiry, follows it, and shows the payment and the new balance once paid', async () => {
    const { store, session, driven } = await ready();

    expect(store.getSnapshot().receiving).toEqual({
      status: 'ready',
      request: { method: 'bolt11', amountSats: 1000 },
      receive: receive(),
      paymentRequest: 'lnbc10u1example',
      paid: false,
      paidAt: null,
      paymentId: null,
      invoiceExpiresAt: '2026-12-11T13:00:00.000Z',
      expired: false,
    });
    expect(session.followReceive).toHaveBeenCalledTimes(1);
    expect(session.followReceive).toHaveBeenCalledWith('r-1', {
      stopped: expect.any(Function),
      onUpdate: expect.any(Function),
    });
    expect(driven.stopped()).toBe(false);
    const reads = session.state.mock.calls.length;

    driven.update(receive());
    expect(store.getSnapshot().receiving).toMatchObject({ paid: false });
    driven.update(receive(PAID));
    expect(store.getSnapshot().receiving).toMatchObject({ status: 'ready', ...PAID, expired: false });
    driven.finish({ receive: receive(PAID), outcome: 'paid' });
    await flush();

    // Balance, payments and sends are read again: the payment is in them now.
    expect(session.state).toHaveBeenCalledTimes(reads + 1);
    expect(session.payments).toHaveBeenCalledTimes(reads + 1);
    store.dispose();
  });

  it('marks the invoice expired when it ran out unpaid, and reads nothing again for it', async () => {
    const { store, session, driven } = await ready();
    const reads = session.state.mock.calls.length;

    driven.finish({ receive: receive(), outcome: 'expired' });
    await flush();

    expect(store.getSnapshot().receiving).toMatchObject({ status: 'ready', paid: false, expired: true });
    expect(session.state).toHaveBeenCalledTimes(reads);
    store.dispose();
  });

  it('keeps the payment request and names the code when following fails', async () => {
    const { store, driven } = await ready();
    driven.update(receive({ updatedAt: '2026-12-11T12:00:30.000Z' }));

    driven.fail({ code: 'SessionInvalid' });
    await flush();

    expect(store.getSnapshot().receiving).toMatchObject({
      status: 'ready',
      paymentRequest: 'lnbc10u1example',
      receive: { updatedAt: '2026-12-11T12:00:30.000Z' },
      paid: false,
      expired: false,
      followErrorCode: 'SessionInvalid',
    });
    store.dispose();
  });

  it.each([
    [
      'a Spark address',
      receive({ method: 'sparkAddress', paymentRequest: 'spark1example', invoiceExpiresAt: null, paid: null }),
    ],
    ['an invoice that is paid already', receive(PAID)],
  ])('follows nothing for %s', async (_label, row) => {
    const { store, session } = await ready(row);

    expect(session.followReceive).not.toHaveBeenCalled();
    expect(store.getSnapshot().receiving).toMatchObject({ status: 'ready', paid: row.paid, expired: false });
    store.dispose();
  });

  it('stops following when the receive is reset, replaced, or the screen goes away', async () => {
    const reset = await ready();
    reset.store.resetReceive();
    expect(reset.driven.stopped()).toBe(true);
    // What still arrives for it changes nothing.
    reset.driven.update(receive(PAID));
    reset.driven.finish({ receive: receive(), outcome: 'expired' });
    await flush();
    expect(reset.store.getSnapshot().receiving).toEqual({ status: 'idle' });
    reset.store.dispose();

    const replaced = await ready();
    const first = replaced.driven;
    // The second receive gets its own follow; the handlers of the first stay those of the first.
    drivenFollow(replaced.session);
    replaced.session.receive.mockResolvedValue(receive({ id: 'r-2', paymentRequest: 'lnbc20u1other' }));
    await replaced.store.receive('bolt11', 2000);
    expect(first.stopped()).toBe(true);
    first.update(receive(PAID));
    first.fail({ code: 'late' });
    await flush();
    expect(replaced.store.getSnapshot().receiving).toMatchObject({ paymentRequest: 'lnbc20u1other', paid: false });
    expect(replaced.store.getSnapshot().receiving).not.toHaveProperty('followErrorCode');
    replaced.store.dispose();

    const gone = await ready();
    gone.store.dispose();
    expect(gone.driven.stopped()).toBe(true);
    gone.driven.finish({ receive: receive(), outcome: 'stopped' });
    await flush();
  });

  it('does nothing more when the follow was stopped', async () => {
    const { store, session, driven } = await ready();
    const reads = session.state.mock.calls.length;

    driven.finish({ receive: receive(), outcome: 'stopped' });
    await flush();

    expect(store.getSnapshot().receiving).toMatchObject({ paid: false, expired: false });
    expect(session.state).toHaveBeenCalledTimes(reads);
    store.dispose();
  });
});

describe('SparkWalletStore: paying the destination wallet-api classified', () => {
  async function checked(destination: WalletDestination) {
    const context = setup();
    context.checkDestination.mockResolvedValue(destination);
    context.session.send.mockResolvedValue(PUBLISHED);
    context.store.start();
    await flush();
    await context.store.checkDestination('scanned');
    return context;
  }

  it.each([
    [
      'no amount for an invoice with its own amount',
      { kind: 'bolt11', family: 'spark', normalized: 'lnbc1example', amountSats: 2500, amountSource: 'invoice' },
      { amountSats: 7 },
      { destination: 'lnbc1example' },
    ],
    [
      'the amount of the URI for an invoice without one',
      { kind: 'bolt11', family: 'spark', normalized: 'lnbc1example', amountSats: 100_000, amountSource: 'uri' },
      undefined,
      { destination: 'lnbc1example', amountSats: 100_000, amountFromCode: true },
    ],
    [
      'the amount of the URI for a Spark address',
      { kind: 'sparkAddress', family: 'spark', normalized: 'spark1example', amountSats: 100_000, amountSource: 'uri' },
      { amountSats: 7 },
      { destination: 'spark1example', amountSats: 100_000, amountFromCode: true },
    ],
    [
      'what the user entered in sats when the answer names no amount',
      { kind: 'sparkAddress', family: 'spark', normalized: 'spark1example' },
      { amountSats: 1000 },
      { destination: 'spark1example', amountSats: 1000 },
    ],
    [
      'what the user entered in fiat when the answer names no amount',
      { kind: 'bolt11', family: 'spark', normalized: 'lnbc1example' },
      { amountFiat: { amount: '10.50', currency: 'chf' as const } },
      { destination: 'lnbc1example', amountFiat: { amount: '10.50', currency: 'chf' } },
    ],
  ])('sends %s', async (_label, destination, entered, request) => {
    const { store, session } = await checked(destination);

    await store.sendDestination(entered);

    expect(session.send).toHaveBeenCalledTimes(1);
    // The scanned text goes with the request: the device pays only what it reads there itself.
    expect(session.send).toHaveBeenCalledWith(
      { ...request, scanned: 'scanned' },
      expect.any(Function),
      expect.any(Object),
    );
    expect(request).toEqual(sparkSendRequestOfDestination(destination, entered));
    expect({ ...request, scanned: 'scanned' }).toEqual(sparkSendRequestOfDestination(destination, entered, 'scanned'));
    expect(store.getSnapshot().sending.stage).toBe('done');
    store.dispose();
  });

  it('pays nothing that the Spark wallet does not pay, and nothing without a checked destination', async () => {
    const bitcoin = await checked({
      kind: 'bitcoinAddress',
      family: 'bitcoin',
      normalized: 'bc1qexample',
      blockchain: 'Bitcoin',
      amountSats: 100_000,
      amountSource: 'uri',
    });
    await bitcoin.store.sendDestination();
    expect(bitcoin.session.send).not.toHaveBeenCalled();
    expect(bitcoin.store.getSnapshot().sending).toEqual({ stage: 'failed', code: 'spark-destination-not-payable' });
    bitcoin.store.dispose();

    const none = setup();
    none.store.start();
    await flush();
    await none.store.sendDestination({ amountSats: 5 });
    expect(none.session.send).not.toHaveBeenCalled();
    expect(none.store.getSnapshot().sending).toEqual({ stage: 'failed', code: 'spark-destination-not-payable' });
    none.store.dispose();
  });
});
