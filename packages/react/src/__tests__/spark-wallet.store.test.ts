import {
  SPARK_WALLET_PAYMENTS_LIMIT,
  SPARK_WALLET_REFRESH_MS,
  sparkSendSwapError,
  SparkWalletStore,
  type SparkWalletPreparedSend,
  type SparkWalletSendDecision,
  type SparkWalletSendOptions,
  type SparkWalletSendRequest,
  type SparkWalletSendResult,
  type SparkWalletSession,
  type SparkWalletSessionState,
  type SparkWalletState,
  type SparkWalletStoreOptions,
  type WalletDestination,
  type WalletSparkSend,
  type WalletPaymentApproval,
} from '../index';

const NOW = Date.parse('2026-12-11T12:00:00.000Z');
const REQUEST: SparkWalletSendRequest = {
  destination: 'lnbc1example',
  amountFiat: { amount: '10.50', currency: 'chf' },
};
const REQUEST_ID = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01';

const SEND = { id: 's-1', status: 'published' } as WalletSparkSend;
const PUBLISHED: SparkWalletSendResult = { send: SEND, outcome: 'published', final: true, mayPayAgain: false };

const PREPARED: SparkWalletPreparedSend = {
  id: 's-1',
  clientRequestId: REQUEST_ID,
  destination: { kind: 'bolt11', invoice: 'lnbc1example' },
  amountSat: 14480,
  feeSat: 3,
  totalSat: 14483,
  swapSats: null,
  amountFiat: { amount: '10.50', currency: 'chf' },
  rate: { currency: 'chf', price: 72514.31, time: '2026-12-11T11:59:50.000Z' },
  invoiceExpiresAt: '2026-12-11T13:00:00.000Z',
  expiresAt: '2026-12-11T12:02:00.000Z',
  renewals: 0,
};

type Confirm = (
  prepared: SparkWalletPreparedSend,
  approval: WalletPaymentApproval,
) => SparkWalletSendDecision | Promise<SparkWalletSendDecision>;

/** A session of the shape `SparkWalletSession`; nothing of `@dfx.swiss/wallet` is imported here. */
function fakeSession(initial: SparkWalletSessionState = { status: 'running', attempt: 0 }) {
  const listeners = new Set<(state: SparkWalletSessionState) => void>();
  let current = initial;
  const session = {
    get sessionState() {
      return current;
    },
    on: jest.fn((_event: 'state', listener: (state: SparkWalletSessionState) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    state: jest.fn(async () => ({
      session: null,
      wallet: { status: 'idle', errorCode: null, balanceSats: 21_000, syncedAt: '2026-12-11T11:59:00.000Z' },
    })),
    payments: jest.fn(async () => ({ payments: [{ id: 'p-1' }] })),
    receive: jest.fn(),
    send: jest.fn(),
    readSend: jest.fn(),
    followSend: jest.fn(),
    renewSend: jest.fn(),
    sends: jest.fn(async () => ({ sends: [] as unknown[] })),
    declineSend: jest.fn(),
    followReceive: jest.fn(),
  };
  return {
    session,
    listeners,
    emit(state: SparkWalletSessionState) {
      current = state;
      listeners.forEach((listener) => listener(state));
    },
  };
}

function setup(
  options: Partial<SparkWalletStoreOptions> & { withSession?: boolean; initial?: SparkWalletSessionState } = {},
) {
  const { withSession = true, initial, ...rest } = options;
  const fake = fakeSession(initial);
  const checkDestination = jest.fn();
  const store = new SparkWalletStore({
    ...(withSession ? { session: fake.session as unknown as SparkWalletSession } : {}),
    checkDestination,
    now: () => NOW,
    ...rest,
  });
  const seen: SparkWalletState[] = [];
  const unsubscribe = store.subscribe(() => seen.push(store.getSnapshot()));
  return { ...fake, store, checkDestination, seen, unsubscribe };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** A `session.send` the test drives: it reports progress, asks for the confirmation and ends when told. */
function drivenSend(fake: ReturnType<typeof fakeSession>) {
  let confirm!: Confirm;
  let options!: SparkWalletSendOptions;
  let finish!: (result: SparkWalletSendResult) => void;
  let fail!: (error: unknown) => void;
  fake.session.send.mockImplementation(
    (_request: SparkWalletSendRequest, ask: Confirm, given: SparkWalletSendOptions) => {
      confirm = ask;
      options = given;
      return new Promise<SparkWalletSendResult>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
    },
  );
  return {
    progress: (stage: Parameters<NonNullable<SparkWalletSendOptions['onProgress']>>[0]['stage'], sendId?: string) =>
      options.onProgress?.({ stage, clientRequestId: REQUEST_ID, ...(sendId ? { sendId } : {}) }),
    ask: (
      prepared = PREPARED,
      approval: WalletPaymentApproval = { passkeyRequired: false, approve: () => undefined },
    ) => Promise.resolve(confirm(prepared, approval)),
    finish: (result: SparkWalletSendResult = PUBLISHED) => finish(result),
    fail: (error: unknown) => fail(error),
  };
}

afterEach(() => {
  jest.useRealTimers();
});

describe('SparkWalletStore: session, balance and payments', () => {
  it('starts idle and empty, and takes the status of the session it is given', () => {
    expect(setup({ withSession: false }).store.getSnapshot()).toEqual({
      session: { status: 'idle', attempt: 0 },
      balance: {
        sats: null,
        fiat: null,
        walletStatus: null,
        walletErrorCode: null,
        syncedAt: null,
        loadedAt: null,
        loading: false,
      },
      payments: { items: [], hasMore: false, loadedAt: null, loading: false, loadingMore: false },
      sends: { open: [], recent: [], loadedAt: null, loading: false },
      receiving: { status: 'idle' },
      destination: { status: 'idle' },
      sending: { stage: 'idle' },
    });
    const stopped = setup({ initial: { status: 'stopped', attempt: 0, error: 'locked' } });
    expect(stopped.store.getSnapshot().session).toEqual({ status: 'stopped', attempt: 0, stopReason: 'locked' });
  });

  it('reads balance and payments when it starts, with their freshness', async () => {
    const { store, session, seen } = setup();
    store.start();
    expect(store.getSnapshot().balance.loading).toBe(true);
    expect(store.getSnapshot().payments.loading).toBe(true);
    await flush();

    expect(store.getSnapshot().balance).toEqual({
      sats: 21_000,
      fiat: null,
      walletStatus: 'idle',
      walletErrorCode: null,
      syncedAt: '2026-12-11T11:59:00.000Z',
      loadedAt: NOW,
      loading: false,
    });
    expect(store.getSnapshot().payments).toEqual({
      items: [{ id: 'p-1' }],
      hasMore: false,
      loadedAt: NOW,
      loading: false,
      loadingMore: false,
    });
    expect(session.payments).toHaveBeenCalledWith({ offset: 0, limit: SPARK_WALLET_PAYMENTS_LIMIT });
    expect(seen.length).toBeGreaterThanOrEqual(2);
    store.dispose();
  });

  it('takes the number of payments from the options and the clock by default', async () => {
    const { store, session } = setup({ paymentsLimit: 5, now: undefined });
    const before = Date.now();
    store.start();
    await flush();

    expect(session.payments).toHaveBeenCalledWith({ offset: 0, limit: 5 });
    expect(store.getSnapshot().balance.loadedAt).toBeGreaterThanOrEqual(before);
    store.dispose();
  });

  it('keeps the last values and names the code when a read fails', async () => {
    const { store, session } = setup();
    store.start();
    await flush();
    session.state.mockRejectedValueOnce({ code: 'SessionInvalid' });
    session.payments.mockRejectedValueOnce(new Error('offline'));
    await store.refresh();

    expect(store.getSnapshot().balance).toMatchObject({ sats: 21_000, loading: false, errorCode: 'SessionInvalid' });
    expect(store.getSnapshot().payments).toMatchObject({
      items: [{ id: 'p-1' }],
      loading: false,
      errorCode: 'unknown',
    });

    await store.refresh();
    expect(store.getSnapshot().balance.errorCode).toBeUndefined();
    expect(store.getSnapshot().payments.errorCode).toBeUndefined();
    store.dispose();
  });

  it('lets the newest refresh win', async () => {
    const { store, session } = setup();
    let first!: (value: unknown) => void;
    session.state.mockImplementationOnce(() => new Promise((resolve) => (first = resolve)) as never);
    store.start();
    await store.refresh();
    expect(store.getSnapshot().balance.sats).toBe(21_000);

    first({ session: null, wallet: { status: 'idle', errorCode: null, balanceSats: 1, syncedAt: null } });
    await flush();
    expect(store.getSnapshot().balance.sats).toBe(21_000);
    store.dispose();
  });

  it('follows the session and reads again when it starts to run', async () => {
    const { store, session, emit } = setup({ initial: { status: 'starting', attempt: 0 } });
    store.start();
    await flush();
    expect(session.state).toHaveBeenCalledTimes(1);

    emit({ status: 'running', attempt: 0 });
    expect(store.getSnapshot().session).toEqual({ status: 'running', attempt: 0 });
    await flush();
    expect(session.state).toHaveBeenCalledTimes(2);

    emit({ status: 'running', attempt: 0 });
    emit({ status: 'retrying', attempt: 2 });
    emit({ status: 'stopped', attempt: 0, error: 'unauthorized' });
    await flush();
    expect(session.state).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().session).toEqual({ status: 'stopped', attempt: 0, stopReason: 'unauthorized' });
    store.dispose();
  });

  it('reads again periodically, only while the session runs', async () => {
    jest.useFakeTimers({ now: NOW });
    const { store, session, emit } = setup();
    store.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(session.state).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(SPARK_WALLET_REFRESH_MS);
    expect(session.state).toHaveBeenCalledTimes(2);

    emit({ status: 'paused', attempt: 0 });
    await jest.advanceTimersByTimeAsync(3 * SPARK_WALLET_REFRESH_MS);
    expect(session.state).toHaveBeenCalledTimes(2);
    store.dispose();
  });

  it('takes the interval from the options, and 0 switches it off', async () => {
    jest.useFakeTimers({ now: NOW });
    const fast = setup({ refreshMs: 1_000 });
    fast.store.start();
    await jest.advanceTimersByTimeAsync(2_000);
    expect(fast.session.state).toHaveBeenCalledTimes(3);
    fast.store.dispose();

    const off = setup({ refreshMs: 0 });
    off.store.start();
    await jest.advanceTimersByTimeAsync(10 * SPARK_WALLET_REFRESH_MS);
    expect(off.session.state).toHaveBeenCalledTimes(1);
    off.store.dispose();
  });

  it('stops everything when it is disposed, and can start again', async () => {
    jest.useFakeTimers({ now: NOW });
    const { store, session, listeners, emit, seen } = setup();
    store.start();
    store.start();
    expect(session.on).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(0);
    const before = store.getSnapshot();
    const notified = seen.length;

    store.dispose();
    expect(listeners.size).toBe(0);
    emit({ status: 'stopped', attempt: 0, error: 'locked' });
    await jest.advanceTimersByTimeAsync(5 * SPARK_WALLET_REFRESH_MS);
    await store.refresh();
    expect(session.state).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toBe(before);
    expect(seen).toHaveLength(notified);

    store.start();
    expect(store.getSnapshot().session).toEqual({ status: 'stopped', attempt: 0, stopReason: 'locked' });
    expect(listeners.size).toBe(1);
    store.dispose();
  });

  it('changes nothing when a read arrives after it was disposed', async () => {
    const { store, session } = setup();
    let answer!: (value: unknown) => void;
    session.state.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)) as never);
    store.start();
    store.dispose();
    answer({ session: null, wallet: { status: 'idle', errorCode: null, balanceSats: 5, syncedAt: null } });
    await flush();

    expect(store.getSnapshot().balance.sats).toBeNull();
  });

  it('starts and stops without a session, and stops notifying a listener that left', async () => {
    const { store, seen, unsubscribe } = setup({ withSession: false });
    store.start();
    await store.refresh();
    expect(store.getSnapshot().balance.loadedAt).toBeNull();

    store.resetReceive();
    expect(seen).toHaveLength(1);
    unsubscribe();
    store.resetReceive();
    expect(seen).toHaveLength(1);
    store.dispose();
  });
});

describe('SparkWalletStore: receive', () => {
  it('goes pending, then ready with the payment request, and reads the wallet again', async () => {
    const { store, session } = setup();
    store.start();
    await flush();
    let answer!: (value: unknown) => void;
    session.receive.mockReturnValue(new Promise((resolve) => (answer = resolve)));

    const receiving = store.receive('bolt11', 1000, 'Coffee');
    const request = { method: 'bolt11', amountSats: 1000, description: 'Coffee' };
    expect(store.getSnapshot().receiving).toEqual({ status: 'pending', request });
    expect(session.receive).toHaveBeenCalledWith(request);

    const receive = { id: 'r-1', status: 'ready', paymentRequest: 'lnbc10u1example' };
    answer(receive);
    await receiving;
    expect(store.getSnapshot().receiving).toEqual({
      status: 'ready',
      request,
      receive,
      paymentRequest: 'lnbc10u1example',
      // A wallet-api that does not answer `paid` yet: nothing is known and nothing is followed.
      paid: null,
      paidAt: null,
      paymentId: null,
      invoiceExpiresAt: null,
      expired: false,
    });
    await flush();
    expect(session.followReceive).not.toHaveBeenCalled();
    expect(session.state).toHaveBeenCalledTimes(2);
    store.dispose();
  });

  it('asks for an invoice in fiat with the amount as entered, and none in sats', async () => {
    const { store, session } = setup();
    store.start();
    const answered = { id: 'r-3', status: 'ready', paymentRequest: 'lnbc1example', amountSats: 14480 };
    session.receive.mockResolvedValue(answered);
    await store.receive('bolt11', { amount: '10.50', currency: 'chf' }, 'Coffee');

    const request = { method: 'bolt11', amountFiat: { amount: '10.50', currency: 'chf' }, description: 'Coffee' };
    expect(session.receive).toHaveBeenCalledWith(request);
    expect(store.getSnapshot().receiving).toMatchObject({ status: 'ready', request, receive: answered });
    store.dispose();
  });

  it('asks for the Spark address without amount or description', async () => {
    const { store, session } = setup();
    store.start();
    session.receive.mockResolvedValue({ id: 'r-2', paymentRequest: 'spark1example' });
    await store.receive('sparkAddress');

    expect(session.receive).toHaveBeenCalledWith({ method: 'sparkAddress' });
    expect(store.getSnapshot().receiving).toMatchObject({ status: 'ready', paymentRequest: 'spark1example' });
    store.dispose();
  });

  it.each([
    ['the code of the failure', { code: 'spark-timeout' }, 'spark-timeout'],
    ['unknown for an error without a code', new Error('x'), 'unknown'],
    ['unknown for an empty code', { code: '' }, 'unknown'],
    ['unknown for a failure that is no object', 'offline', 'unknown'],
    ['unknown for no failure value at all', null, 'unknown'],
  ])('fails with %s', async (_label, failure, code) => {
    const { store, session } = setup();
    store.start();
    session.receive.mockRejectedValue(failure);
    await store.receive('bolt11', 1);

    expect(store.getSnapshot().receiving).toEqual({
      status: 'failed',
      request: { method: 'bolt11', amountSats: 1 },
      code,
    });
    store.dispose();
  });

  it('fails when the answer carries no payment request, and without a session', async () => {
    const withSession = setup();
    withSession.store.start();
    withSession.session.receive.mockResolvedValue({ id: 'r-3', paymentRequest: null });
    await withSession.store.receive('bolt11');
    expect(withSession.store.getSnapshot().receiving).toMatchObject({ status: 'failed', code: 'spark-receive-failed' });
    withSession.store.dispose();

    const without = setup({ withSession: false });
    without.store.start();
    await without.store.receive('bolt11');
    expect(without.store.getSnapshot().receiving).toMatchObject({ status: 'failed', code: 'spark-session-missing' });
  });

  it('lets the newest receive win, and a reset drops a receive that is on its way', async () => {
    const { store, session } = setup();
    store.start();
    let first!: (value: unknown) => void;
    let failFirst!: (error: unknown) => void;
    session.receive
      .mockReturnValueOnce(new Promise((resolve) => (first = resolve)))
      .mockResolvedValueOnce({ id: 'r-2', paymentRequest: 'second' })
      .mockReturnValueOnce(new Promise((_resolve, reject) => (failFirst = reject)));

    const one = store.receive('bolt11', 1);
    await store.receive('bolt11', 2);
    first({ id: 'r-1', paymentRequest: 'first' });
    await one;
    expect(store.getSnapshot().receiving).toMatchObject({ status: 'ready', paymentRequest: 'second' });

    const three = store.receive('bolt11', 3);
    store.resetReceive();
    failFirst({ code: 'late' });
    await three;
    expect(store.getSnapshot().receiving).toEqual({ status: 'idle' });
    store.dispose();
  });
});

describe('SparkWalletStore: destination check', () => {
  const DESTINATION: WalletDestination = {
    kind: 'bolt11',
    family: 'spark',
    normalized: 'lnbc1example',
    amountSats: 1000,
  };

  it('asks wallet-api with the text as it is and answers what it classified', async () => {
    const { store, checkDestination } = setup();
    store.start();
    let answer!: (value: WalletDestination) => void;
    checkDestination.mockReturnValue(new Promise((resolve) => (answer = resolve)));

    const checking = store.checkDestination(' LIGHTNING:LNBC1EXAMPLE ');
    expect(store.getSnapshot().destination).toEqual({ status: 'checking', input: ' LIGHTNING:LNBC1EXAMPLE ' });
    expect(checkDestination).toHaveBeenCalledWith({ input: ' LIGHTNING:LNBC1EXAMPLE ' });
    answer(DESTINATION);
    await checking;

    expect(store.getSnapshot().destination).toEqual({
      status: 'ready',
      input: ' LIGHTNING:LNBC1EXAMPLE ',
      destination: DESTINATION,
    });
    store.dispose();
  });

  it('names the blockchain of the Bitcoin routes when it is given one', async () => {
    const { store, checkDestination } = setup({ blockchain: 'BitcoinRegtest' });
    store.start();
    checkDestination.mockResolvedValue(DESTINATION);
    await store.checkDestination('bcrt1qexample');

    expect(checkDestination).toHaveBeenCalledWith({ input: 'bcrt1qexample', blockchain: 'BitcoinRegtest' });
    store.dispose();
  });

  it('fails with the code, the sentence for the user and the retry hint of wallet-api', async () => {
    const { store, checkDestination } = setup();
    store.start();
    checkDestination.mockRejectedValue({
      statusCode: 400,
      code: 'DestinationOtherNetwork',
      userMessage: 'This is a test network invoice.',
      retryable: false,
    });
    await store.checkDestination('lntb1example');

    expect(store.getSnapshot().destination).toEqual({
      status: 'failed',
      input: 'lntb1example',
      code: 'DestinationOtherNetwork',
      userMessage: 'This is a test network invoice.',
      retryable: false,
    });

    checkDestination.mockRejectedValue({ code: 'WalletFeatureDisabled' });
    await store.checkDestination('x');
    expect(store.getSnapshot().destination).toEqual({ status: 'failed', input: 'x', code: 'WalletFeatureDisabled' });
    store.dispose();
  });

  it('lets the newest check win, and a reset drops a check that is on its way', async () => {
    const { store, checkDestination } = setup();
    store.start();
    let first!: (value: WalletDestination) => void;
    checkDestination.mockReturnValueOnce(new Promise((resolve) => (first = resolve))).mockResolvedValue(DESTINATION);

    const one = store.checkDestination('a');
    await store.checkDestination('b');
    first({ ...DESTINATION, normalized: 'late' });
    await one;
    expect(store.getSnapshot().destination).toMatchObject({ status: 'ready', input: 'b' });

    let late!: (value: WalletDestination) => void;
    checkDestination.mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
    const three = store.checkDestination('c');
    store.resetDestination();
    late(DESTINATION);
    await three;
    expect(store.getSnapshot().destination).toEqual({ status: 'idle' });
    store.dispose();
  });
});

describe('SparkWalletStore: send', () => {
  it('goes through checking, preparing, confirming, signing and following, and ends done with the final status', async () => {
    const fake = setup();
    const { store, session } = fake;
    store.start();
    await flush();
    const driven = drivenSend(fake);

    const sending = store.send(REQUEST);
    expect(store.getSnapshot().sending).toEqual({ stage: 'checking', request: REQUEST });
    expect(session.send).toHaveBeenCalledWith(REQUEST, expect.any(Function), {
      onProgress: expect.any(Function),
      cancelled: expect.any(Function),
    });

    driven.progress('creating');
    expect(store.getSnapshot().sending).toEqual({ stage: 'checking', request: REQUEST, clientRequestId: REQUEST_ID });
    driven.progress('preparing', 's-1');
    expect(store.getSnapshot().sending).toEqual({
      stage: 'preparing',
      request: REQUEST,
      clientRequestId: REQUEST_ID,
      sendId: 's-1',
    });

    driven.progress('confirming', 's-1');
    const decision = driven.ask();
    expect(store.getSnapshot().sending).toEqual({
      stage: 'confirming',
      request: REQUEST,
      clientRequestId: REQUEST_ID,
      sendId: 's-1',
      prepared: PREPARED,
      passkeyRequired: false,
    });
    store.confirmSend();
    await expect(decision).resolves.toBe(true);

    driven.progress('signing');
    expect(store.getSnapshot().sending).toMatchObject({ stage: 'signing', sendId: 's-1' });
    driven.progress('following', 's-1');
    expect(store.getSnapshot().sending).toMatchObject({ stage: 'following', sendId: 's-1' });

    driven.finish();
    await sending;
    expect(store.getSnapshot().sending).toEqual({
      stage: 'done',
      request: REQUEST,
      clientRequestId: REQUEST_ID,
      sendId: 's-1',
      result: PUBLISHED,
    });
    await flush();
    expect(session.state).toHaveBeenCalledTimes(2);
    store.dispose();
  });

  it('shows the value of a leaf swap while confirming, then swapping, and signs without a second confirm step', async () => {
    const fake = setup();
    const { store } = fake;
    store.start();
    await flush();
    const driven = drivenSend(fake);
    const sending = store.send(REQUEST);
    driven.progress('creating');
    driven.progress('preparing', 's-1');

    // The payment needs a leaf swap: the confirm step carries what goes to the service provider first.
    const prepared: SparkWalletPreparedSend = { ...PREPARED, swapSats: 16_384 };
    driven.progress('confirming', 's-1');
    const decision = driven.ask(prepared);
    expect(store.getSnapshot().sending).toEqual({
      stage: 'confirming',
      request: REQUEST,
      clientRequestId: REQUEST_ID,
      sendId: 's-1',
      prepared,
      passkeyRequired: false,
    });
    expect(store.getSnapshot().sending).toMatchObject({ prepared: { swapSats: 16_384, totalSat: 14483 } });
    store.confirmSend();
    await expect(decision).resolves.toBe(true);

    driven.progress('swapping', 's-1');
    expect(store.getSnapshot().sending).toEqual({
      stage: 'swapping',
      request: REQUEST,
      clientRequestId: REQUEST_ID,
      sendId: 's-1',
    });
    // The package after the swap is signed without another question: no second confirm step.
    driven.progress('signing', 's-1');
    expect(store.getSnapshot().sending).toMatchObject({ stage: 'signing', sendId: 's-1' });
    driven.progress('following', 's-1');
    driven.finish();
    await sending;
    expect(store.getSnapshot().sending).toMatchObject({ stage: 'done', result: PUBLISHED });
    expect(fake.seen.filter((state) => state.sending.stage === 'confirming')).toHaveLength(1);
    store.dispose();
  });

  it('carries no swap value for a payment that needs none', async () => {
    const fake = setup();
    fake.store.start();
    const driven = drivenSend(fake);
    void fake.store.send(REQUEST);
    driven.progress('confirming', 's-1');
    void driven.ask();
    expect(fake.store.getSnapshot().sending).toMatchObject({ stage: 'confirming', prepared: { swapSats: null } });
    fake.store.dispose();
  });

  it.each([
    ['spark-swap-too-large', { swapSats: 2_000_000, maxSwapSats: 1_000_000 }],
    ['spark-swap-changed', { confirmedFeeSat: 3, feeSat: 4 }],
  ])('ends failed with the code %s of a leaf swap the device refuses', async (code, fields) => {
    const fake = setup();
    fake.store.start();
    const driven = drivenSend(fake);
    const sending = fake.store.send(REQUEST);
    driven.progress('creating');
    driven.progress('preparing', 's-1');
    driven.fail(Object.assign(new Error('refused'), { code, sendId: 's-1', ...fields }));
    await sending;
    expect(fake.store.getSnapshot().sending).toEqual({
      stage: 'failed',
      request: REQUEST,
      clientRequestId: REQUEST_ID,
      sendId: 's-1',
      code,
    });
    fake.store.dispose();
  });

  it.each(['swap-cap', 'swap-changed', 'swap-incomplete', 'swap-interrupted', 'sign-context', 'package-value'])(
    'ends done with a failed send whose error code is %s, for the app to read',
    async (errorCode) => {
      const fake = setup();
      fake.store.start();
      const failed: SparkWalletSendResult = {
        send: { ...SEND, status: 'failed', errorCode },
        outcome: 'failed',
        final: true,
        mayPayAgain: true,
      };
      fake.session.send.mockResolvedValue(failed);
      await fake.store.send(REQUEST);
      const { sending } = fake.store.getSnapshot();
      expect(sending).toMatchObject({ stage: 'done', result: { outcome: 'failed', mayPayAgain: true } });
      expect(sparkSendSwapError((sending as { result: SparkWalletSendResult }).result.send)).toBe(errorCode);
      fake.store.dispose();
    },
  );

  it('keeps an unknown outcome apart from a failed one in the final status', async () => {
    const fake = setup();
    fake.store.start();
    const unknown: SparkWalletSendResult = {
      send: { ...SEND, status: 'unknown' },
      outcome: 'unknown',
      final: false,
      mayPayAgain: false,
    };
    fake.session.send.mockResolvedValue(unknown);
    await fake.store.send(REQUEST);

    const { sending } = fake.store.getSnapshot();
    expect(sending).toMatchObject({ stage: 'done', result: { outcome: 'unknown', mayPayAgain: false } });
    expect(sending).not.toHaveProperty('clientRequestId');
    fake.store.dispose();
  });

  it.each([
    ['declines', 'declineSend' as const, false],
    ['asks for a current package', 'renewSend' as const, 'renew' as const],
  ])('answers the session when the user %s', async (_label, action, expected) => {
    const fake = setup();
    fake.store.start();
    const driven = drivenSend(fake);
    void fake.store.send(REQUEST);
    const decision = driven.ask();

    fake.store[action]();
    await expect(decision).resolves.toBe(expected);
    // Answered once: a second tap does nothing.
    fake.store.confirmSend();
    fake.store.dispose();
  });

  it('shows the renewed package again after the user asked for a current one', async () => {
    const fake = setup();
    fake.store.start();
    const driven = drivenSend(fake);
    void fake.store.send(REQUEST);
    const first = driven.ask();
    fake.store.renewSend();
    await first;
    driven.progress('preparing', 's-1');
    expect(fake.store.getSnapshot().sending).toMatchObject({ stage: 'preparing' });

    const renewed = { ...PREPARED, feeSat: 4, totalSat: 14484, renewals: 1 };
    const second = driven.ask(renewed);
    expect(fake.store.getSnapshot().sending).toMatchObject({ stage: 'confirming', prepared: renewed });
    fake.store.confirmSend();
    await expect(second).resolves.toBe(true);
    fake.store.dispose();
  });

  it.each([
    ['a declined send', { code: 'spark-send-declined' }, { code: 'spark-send-declined' }],
    [
      'a mismatch with its part',
      { code: 'spark-send-mismatch', mismatch: 'rate' },
      { code: 'spark-send-mismatch', detail: 'rate' },
    ],
    [
      'a send that is already on its way',
      { code: 'spark-send-open', sendId: 's-9' },
      { code: 'spark-send-open', openSendId: 's-9' },
    ],
    [
      'a refusal of wallet-api with its sentence',
      { code: 'PricesNotSynced', userMessage: 'Try again in a moment.', retryable: true },
      { code: 'PricesNotSynced', userMessage: 'Try again in a moment.', retryable: true },
    ],
    ['an error without a code', new Error('x'), { code: 'unknown' }],
  ])('ends failed with a code the app can translate for %s', async (_label, failure, shown) => {
    const fake = setup();
    fake.store.start();
    const driven = drivenSend(fake);
    const sending = fake.store.send(REQUEST);
    driven.progress('creating');
    driven.progress('preparing', 's-1');
    driven.fail(failure);
    await sending;

    expect(fake.store.getSnapshot().sending).toEqual({
      stage: 'failed',
      request: REQUEST,
      clientRequestId: REQUEST_ID,
      sendId: 's-1',
      ...shown,
    });
    fake.store.dispose();
  });

  it('fails before any progress without ids, and without a session', async () => {
    const fake = setup();
    fake.store.start();
    fake.session.send.mockRejectedValue({ code: 'spark-destination-unsupported' });
    await fake.store.send(REQUEST);
    expect(fake.store.getSnapshot().sending).toEqual({
      stage: 'failed',
      request: REQUEST,
      code: 'spark-destination-unsupported',
    });
    fake.store.dispose();

    const without = setup({ withSession: false });
    without.store.start();
    await without.store.send(REQUEST);
    expect(without.store.getSnapshot().sending).toEqual({
      stage: 'failed',
      request: REQUEST,
      code: 'spark-session-missing',
    });
    await without.store.followSend('s-1');
    expect(without.store.getSnapshot().sending).toEqual({
      stage: 'failed',
      sendId: 's-1',
      code: 'spark-session-missing',
    });
  });

  it('sends an amount in sats without a maximum: the session gets the request as it is and the screen shows the total', async () => {
    const fake = setup();
    const { store, session } = fake;
    store.start();
    await flush();
    const driven = drivenSend(fake);
    const request: SparkWalletSendRequest = { destination: 'spark1example', amountSats: 1000 };

    const sending = store.send(request);
    expect(session.send).toHaveBeenCalledWith(request, expect.any(Function), expect.any(Object));
    expect(session.send.mock.calls[0][0]).not.toHaveProperty('maxTotalSats');

    driven.progress('confirming', 's-1');
    const prepared = { ...PREPARED, amountSat: 1000, feeSat: 5, totalSat: 1005, amountFiat: null, rate: null };
    const decision = driven.ask(prepared);
    expect(store.getSnapshot().sending).toMatchObject({
      stage: 'confirming',
      prepared: { amountSat: 1000, feeSat: 5, totalSat: 1005 },
    });
    store.confirmSend();
    await expect(decision).resolves.toBe(true);
    driven.finish();
    await sending;
    store.dispose();
  });

  it('repeats a failed send as the same payment intent, with the request id of the failed attempt', async () => {
    const fake = setup();
    const { store, session } = fake;
    store.start();
    const driven = drivenSend(fake);
    const first = store.send(REQUEST);
    driven.progress('creating');
    driven.fail({ code: 'Network error', statusCode: 0 });
    await first;
    expect(store.getSnapshot().sending).toMatchObject({ stage: 'failed', clientRequestId: REQUEST_ID });

    session.send.mockResolvedValue(PUBLISHED);
    await store.retrySend();
    expect(session.send).toHaveBeenLastCalledWith(
      { ...REQUEST, clientRequestId: REQUEST_ID },
      expect.any(Function),
      expect.anything(),
    );
    expect(store.getSnapshot().sending).toMatchObject({ stage: 'done', clientRequestId: REQUEST_ID });
    store.dispose();
  });

  it('starts a send closed for want of the passkey confirmation again as a new intent, without its request id', async () => {
    const fake = setup();
    const { store, session } = fake;
    store.start();
    const driven = drivenSend(fake);
    const first = store.send(REQUEST);
    driven.progress('creating');
    driven.fail({ code: 'transaction-confirmation-restart' });
    await first;
    expect(store.getSnapshot().sending).toMatchObject({ stage: 'failed', code: 'transaction-confirmation-restart' });

    session.send.mockResolvedValue(PUBLISHED);
    await store.retrySend();
    const [request] = session.send.mock.calls[session.send.mock.calls.length - 1];
    expect(request).toEqual(expect.not.objectContaining({ clientRequestId: REQUEST_ID }));
    expect(store.getSnapshot().sending).toMatchObject({ stage: 'done' });
    store.dispose();
  });

  it('repeats a send that failed before it had a request id as it was, and keeps an id the caller gave', async () => {
    const fake = setup();
    const { store, session } = fake;
    store.start();
    session.send.mockRejectedValue({ code: 'spark-amount-invalid' });
    await store.send(REQUEST);
    await store.retrySend();
    expect(session.send).toHaveBeenLastCalledWith(REQUEST, expect.any(Function), expect.anything());

    store.resetSend();
    const own = { ...REQUEST, clientRequestId: REQUEST_ID };
    const driven = drivenSend(fake);
    const sending = store.send(own);
    expect(store.getSnapshot().sending).toEqual({ stage: 'checking', request: own, clientRequestId: REQUEST_ID });
    driven.fail({ code: 'x' });
    await sending;
    store.dispose();
  });

  it('has nothing to repeat unless a send with a request failed', async () => {
    const fake = setup();
    const { store, session } = fake;
    store.start();
    await store.retrySend();
    expect(session.send).not.toHaveBeenCalled();

    session.followSend.mockRejectedValue({ code: 'SparkRequestNotFound' });
    await store.followSend('s-404');
    expect(store.getSnapshot().sending).toEqual({ stage: 'failed', sendId: 's-404', code: 'SparkRequestNotFound' });
    await store.retrySend();
    expect(session.send).not.toHaveBeenCalled();
    store.dispose();
  });

  it('starts no second send, follow or reset while one is on its way', async () => {
    const fake = setup();
    const { store, session } = fake;
    store.start();
    const driven = drivenSend(fake);
    const sending = store.send(REQUEST);

    await store.send({ destination: 'other', amountSats: 1, maxTotalSats: 2 });
    await store.followSend('s-2');
    store.resetSend();
    expect(session.send).toHaveBeenCalledTimes(1);
    expect(session.followSend).not.toHaveBeenCalled();
    expect(store.getSnapshot().sending).toMatchObject({ stage: 'checking', request: REQUEST });

    driven.finish();
    await sending;
    store.resetSend();
    expect(store.getSnapshot().sending).toEqual({ stage: 'idle' });
    store.dispose();
  });

  it('follows a send by its id to its end, for example after a reload', async () => {
    const { store, session } = setup();
    store.start();
    await flush();
    let answer!: (result: SparkWalletSendResult) => void;
    session.followSend.mockReturnValue(new Promise((resolve) => (answer = resolve)));

    const following = store.followSend('s-1');
    expect(store.getSnapshot().sending).toEqual({ stage: 'following', sendId: 's-1' });
    expect(session.followSend).toHaveBeenCalledWith('s-1');
    answer(PUBLISHED);
    await following;

    expect(store.getSnapshot().sending).toEqual({ stage: 'done', sendId: 's-1', result: PUBLISHED });
    await flush();
    expect(session.state).toHaveBeenCalledTimes(2);
    store.dispose();
  });

  it('declines a send that waits for the user when the screen goes away', async () => {
    const fake = setup();
    fake.store.start();
    const driven = drivenSend(fake);
    const sending = fake.store.send(REQUEST);
    const decision = driven.ask();
    expect(fake.store.getSnapshot().sending).toMatchObject({ stage: 'confirming' });

    fake.store.dispose();
    await expect(decision).resolves.toBe(false);
    // The send without a yes is cancelled and detached, as by `cancelSend`.
    const gone = fake.store.getSnapshot();
    expect(gone.sending).toEqual({ stage: 'idle' });
    driven.fail({ code: 'spark-send-declined' });
    await sending;
    // Nothing changes after the screen is gone.
    expect(fake.store.getSnapshot()).toBe(gone);
  });

  it('confirms nothing for a screen that went away before the package was prepared', async () => {
    const fake = setup();
    fake.store.start();
    const driven = drivenSend(fake);
    void fake.store.send(REQUEST);
    fake.store.dispose();

    await expect(driven.ask()).resolves.toBe(false);
    fake.store.confirmSend();
  });
});
