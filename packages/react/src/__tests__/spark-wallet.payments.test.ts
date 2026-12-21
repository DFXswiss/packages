/**
 * The history list of a Spark wallet screen: `payments` of `SparkWalletStore` (and so of `useSparkWallet`) carries
 * the payments of `GET wallet/spark/payments` exactly as wallet-api answers them, pages on demand
 * (`loadMorePayments`), and is read again after a send ended and after a receive was paid. Nothing is derived here.
 */
import {
  SPARK_WALLET_PAYMENTS_LIMIT,
  SPARK_WALLET_PAYMENTS_MAX_LIMIT,
  SPARK_WALLET_PAYMENTS_MAX_OFFSET,
  SparkWalletStore,
  type SparkWalletSendResult,
  type SparkWalletSession,
  type SparkWalletStoreOptions,
  type WalletSparkPayment,
  type WalletSparkPaymentsQuery,
  type WalletSparkSend,
} from '../index';

const NOW = Date.parse('2026-12-14T12:00:00.000Z');

/** Payment `n` of the account as wallet-api answers it; a higher `n` is newer. */
function payment(n: number): WalletSparkPayment {
  return {
    id: `p-${n}`,
    direction: n % 2 === 0 ? 'out' : 'in',
    kind: n % 3 === 0 ? 'spark' : 'lightning',
    status: 'completed',
    amountSats: 1000 + n,
    feeSats: n % 2 === 0 ? 3 : 0,
    time: new Date(NOW - 60_000 + n).toISOString(),
    invoice: n % 3 === 0 ? null : `lnbc${n}`,
    address: n % 3 === 0 && n % 2 === 0 ? `spark1address${n}` : null,
    description: n % 5 === 0 ? `note ${n}` : null,
  };
}

/** A wallet-api that holds `count` payments and answers them newest first, paged as its route does. */
function setup(count: number, options: Partial<SparkWalletStoreOptions> = {}) {
  const stored: WalletSparkPayment[] = Array.from({ length: count }, (_, index) => payment(count - index));
  const session = {
    sessionState: { status: 'running', attempt: 0 },
    on: jest.fn(() => () => undefined),
    state: jest.fn(async () => ({
      session: null,
      wallet: { status: 'ready', errorCode: null, balanceSats: 1, syncedAt: null },
    })),
    payments: jest.fn(async (query: WalletSparkPaymentsQuery = {}) => {
      const offset = query.offset ?? 0;
      return { payments: stored.slice(offset, offset + (query.limit ?? 20)) };
    }),
    sends: jest.fn(async () => ({ sends: [] as WalletSparkSend[] })),
    receive: jest.fn(),
    followReceive: jest.fn(),
    send: jest.fn(),
    readSend: jest.fn(),
    followSend: jest.fn(),
    renewSend: jest.fn(),
    declineSend: jest.fn(),
  };
  const store = new SparkWalletStore({
    session: session as unknown as SparkWalletSession,
    checkDestination: jest.fn(),
    refreshMs: 0,
    now: () => NOW,
    ...options,
  });
  const queries = () => session.payments.mock.calls.map(([query]) => query);
  const ids = () => store.getSnapshot().payments.items.map((item) => item.id);
  return { store, session, stored, queries, ids };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function started(count: number, options: Partial<SparkWalletStoreOptions> = {}) {
  const context = setup(count, options);
  context.store.start();
  await flush();
  return context;
}

describe('SparkWalletStore: the history list', () => {
  it('reads the first page when it starts and carries each payment unchanged, in the order of wallet-api', async () => {
    const { store, stored, queries } = await started(3);

    expect(queries()).toEqual([{ offset: 0, limit: SPARK_WALLET_PAYMENTS_LIMIT }]);
    const { items } = store.getSnapshot().payments;
    expect(items).toEqual(stored);
    // The very objects wallet-api answered: nothing is added, renamed or computed.
    items.forEach((item, index) => expect(item).toBe(stored[index]));
    expect(Object.keys(items[0]).sort()).toEqual(
      [
        'address',
        'amountSats',
        'description',
        'direction',
        'feeSats',
        'id',
        'invoice',
        'kind',
        'status',
        'time',
      ].sort(),
    );
    expect(store.getSnapshot().payments).toEqual({
      items: stored,
      hasMore: false,
      loadedAt: NOW,
      loading: false,
      loadingMore: false,
    });
    store.dispose();
  });

  it('says that there may be more when the page is full', async () => {
    const full = await started(SPARK_WALLET_PAYMENTS_LIMIT);
    expect(full.store.getSnapshot().payments.hasMore).toBe(true);
    full.store.dispose();

    const short = await started(SPARK_WALLET_PAYMENTS_LIMIT - 1);
    expect(short.store.getSnapshot().payments.hasMore).toBe(false);
    short.store.dispose();
  });

  it('loads more: the next page is appended, until a page is not full', async () => {
    const { store, stored, queries, ids } = await started(45);
    expect(ids()).toEqual(stored.slice(0, 20).map((item) => item.id));

    const loading = store.loadMorePayments();
    expect(store.getSnapshot().payments).toMatchObject({ loadingMore: true, loading: false, hasMore: true });
    await loading;
    expect(queries()[1]).toEqual({ offset: 20, limit: 20 });
    expect(ids()).toEqual(stored.slice(0, 40).map((item) => item.id));
    expect(store.getSnapshot().payments).toMatchObject({ loadingMore: false, hasMore: true });

    await store.loadMorePayments();
    expect(queries()[2]).toEqual({ offset: 40, limit: 20 });
    expect(store.getSnapshot().payments.items).toEqual(stored);
    expect(store.getSnapshot().payments.hasMore).toBe(false);

    // Nothing more to load: no further request.
    await store.loadMorePayments();
    expect(queries()).toHaveLength(3);
    store.dispose();
  });

  it('learns that the list has ended from an empty page', async () => {
    const { store, queries } = await started(20);
    expect(store.getSnapshot().payments.hasMore).toBe(true);

    await store.loadMorePayments();

    expect(queries()[1]).toEqual({ offset: 20, limit: 20 });
    expect(store.getSnapshot().payments).toMatchObject({ hasMore: false, loadingMore: false });
    expect(store.getSnapshot().payments.items).toHaveLength(20);
    store.dispose();
  });

  it('takes the page size from the options, within what wallet-api takes', async () => {
    const five = await started(12, { paymentsLimit: 5 });
    await five.store.loadMorePayments();
    expect(five.queries()).toEqual([
      { offset: 0, limit: 5 },
      { offset: 5, limit: 5 },
    ]);
    five.store.dispose();

    const tooLarge = await started(1, { paymentsLimit: 500 });
    expect(tooLarge.queries()).toEqual([{ offset: 0, limit: SPARK_WALLET_PAYMENTS_MAX_LIMIT }]);
    tooLarge.store.dispose();
    const tooSmall = await started(1, { paymentsLimit: 0 });
    expect(tooSmall.queries()).toEqual([{ offset: 0, limit: 1 }]);
    tooSmall.store.dispose();
  });

  it('reads everything it shows again with a refresh, so loaded pages stay and get their current state', async () => {
    const { store, stored, queries, ids } = await started(45);
    await store.loadMorePayments();
    expect(ids()).toHaveLength(40);
    // A pending payment became final meanwhile, and a new payment arrived.
    stored[30] = { ...stored[30], status: 'failed' };
    stored.unshift(payment(46));

    await store.refresh();

    expect(queries()[2]).toEqual({ offset: 0, limit: 40 });
    expect(ids()).toEqual(stored.slice(0, 40).map((item) => item.id));
    expect(store.getSnapshot().payments.items[0]).toBe(stored[0]);
    // The payment that became final is one place further down now, behind the new one.
    expect(store.getSnapshot().payments.items[31]).toBe(stored[31]);
    expect(store.getSnapshot().payments.items[31].status).toBe('failed');
    expect(store.getSnapshot().payments.hasMore).toBe(true);
    store.dispose();
  });

  it('reads a long list again in pages of at most 100', async () => {
    const { store, queries, ids } = await started(260, { paymentsLimit: 100 });
    await store.loadMorePayments();
    await store.loadMorePayments();
    expect(ids()).toHaveLength(260);
    expect(store.getSnapshot().payments.hasMore).toBe(false);
    const before = queries().length;

    await store.refresh();

    expect(queries().slice(before)).toEqual([
      { offset: 0, limit: 100 },
      { offset: 100, limit: 100 },
      { offset: 200, limit: 60 },
    ]);
    expect(ids()).toHaveLength(260);
    store.dispose();
  });

  it('does not show a payment twice when a new one moved the pages by one', async () => {
    const { store, stored, ids } = await started(45);
    // A payment arrives after the first page was read: the second page starts with the last one of the first.
    stored.unshift(payment(46));

    await store.loadMorePayments();

    expect(new Set(ids()).size).toBe(ids().length);
    expect(ids()).toHaveLength(39);
    // The next refresh brings the new payment to the top.
    await store.refresh();
    expect(ids()[0]).toBe('p-46');
    store.dispose();
  });

  it('keeps the list and names the code when loading more fails, and loads on the next try', async () => {
    const { store, session, ids } = await started(45);
    session.payments.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'NetworkError' }));

    await store.loadMorePayments();

    expect(ids()).toHaveLength(20);
    expect(store.getSnapshot().payments).toMatchObject({
      loadingMore: false,
      hasMore: true,
      errorCode: 'NetworkError',
    });

    await store.loadMorePayments();
    expect(ids()).toHaveLength(40);
    expect(store.getSnapshot().payments.errorCode).toBeUndefined();
    store.dispose();
  });

  it('keeps the list and names the code when a refresh of it fails', async () => {
    const { store, session, ids } = await started(45);
    session.payments.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'NetworkError' }));

    await store.refresh();

    expect(ids()).toHaveLength(20);
    expect(store.getSnapshot().payments).toMatchObject({ loading: false, hasMore: true, errorCode: 'NetworkError' });
    store.dispose();
  });

  it('starts one read at a time, and lets a refresh that started meanwhile count', async () => {
    const { store, session, queries, ids } = await started(45);

    // Twice in a row: one request.
    const first = store.loadMorePayments();
    const second = store.loadMorePayments();
    await Promise.all([first, second]);
    expect(queries()).toHaveLength(2);

    // While a refresh reads the list, nothing more is loaded.
    const refreshing = store.refresh();
    await store.loadMorePayments();
    await refreshing;
    expect(queries()).toHaveLength(3);

    // A refresh that starts while more is loading reads the whole list; the page that arrives late is dropped.
    let arrive!: (page: { payments: WalletSparkPayment[] }) => void;
    session.payments.mockReturnValueOnce(new Promise((resolve) => (arrive = resolve)));
    const more = store.loadMorePayments();
    await store.refresh();
    arrive({ payments: [payment(9999)] });
    await more;
    expect(ids()).not.toContain('p-9999');
    expect(store.getSnapshot().payments).toMatchObject({ loading: false, loadingMore: false });
    store.dispose();
  });

  it('loads nothing without a session, before it started and after it was disposed', async () => {
    const without = new SparkWalletStore({
      checkDestination: jest.fn(),
    });
    without.start();
    await without.loadMorePayments();
    expect(without.getSnapshot().payments).toEqual({
      items: [],
      hasMore: false,
      loadedAt: null,
      loading: false,
      loadingMore: false,
    });
    without.dispose();

    const { store, queries } = setup(45);
    await store.loadMorePayments();
    expect(queries()).toHaveLength(0);
    store.start();
    await flush();
    store.dispose();
    await store.loadMorePayments();
    expect(queries()).toHaveLength(1);
  });

  it(`pages no further than wallet-api's largest offset of ${SPARK_WALLET_PAYMENTS_MAX_OFFSET}`, async () => {
    const count = SPARK_WALLET_PAYMENTS_MAX_OFFSET + 2 * SPARK_WALLET_PAYMENTS_MAX_LIMIT;
    const { store, queries, ids } = await started(count, { paymentsLimit: 100 });
    while (store.getSnapshot().payments.hasMore) await store.loadMorePayments();

    const offsets = queries().map((query) => query.offset as number);
    expect(Math.max(...offsets)).toBe(SPARK_WALLET_PAYMENTS_MAX_OFFSET);
    expect(ids()).toHaveLength(SPARK_WALLET_PAYMENTS_MAX_OFFSET + SPARK_WALLET_PAYMENTS_MAX_LIMIT);
    store.dispose();
  });
});

describe('SparkWalletStore: the history list is read again when a payment ended', () => {
  it('reads it again after a send ended', async () => {
    const { store, session, stored, queries, ids } = await started(3);
    const published: SparkWalletSendResult = {
      send: { id: 's-1', status: 'published', paymentId: 'p-4' } as WalletSparkSend,
      outcome: 'published',
      final: true,
      mayPayAgain: false,
    };
    session.send.mockImplementation(async () => {
      // wallet-api stores the payment of the send before it answers it as published.
      stored.unshift({ ...payment(4), direction: 'out' });
      return published;
    });

    await store.send({ destination: 'spark1example', amountSats: 1000 });
    await flush();

    expect(store.getSnapshot().sending).toMatchObject({ stage: 'done', result: published });
    expect(queries()).toHaveLength(2);
    expect(ids()).toEqual(['p-4', 'p-3', 'p-2', 'p-1']);
    store.dispose();
  });

  it('reads it again after a send failed, too', async () => {
    const { store, session, queries } = await started(3);
    session.send.mockRejectedValue(Object.assign(new Error('declined'), { code: 'spark-send-declined' }));

    await store.send({ destination: 'spark1example', amountSats: 1000 });
    await flush();

    expect(store.getSnapshot().sending).toMatchObject({ stage: 'failed', code: 'spark-send-declined' });
    expect(queries()).toHaveLength(2);
    store.dispose();
  });

  it('reads it again after a receive was paid', async () => {
    const { store, session, stored, queries, ids } = await started(3);
    const ready = {
      id: 'r-1',
      method: 'bolt11',
      status: 'ready',
      paymentRequest: 'lnbc1example',
      paid: false,
      paidAt: null,
      paymentId: null,
      invoiceExpiresAt: new Date(NOW + 3_600_000).toISOString(),
    };
    session.receive.mockResolvedValue(ready);
    let paid!: () => void;
    session.followReceive.mockImplementation(
      (_id: string, options: { onUpdate: (receive: unknown) => void }) =>
        new Promise((resolve) => {
          paid = () => {
            // wallet-api stores the payment and reports the receive as paid.
            stored.unshift({ ...payment(4), direction: 'in' });
            const receive = { ...ready, paid: true, paidAt: new Date(NOW).toISOString(), paymentId: 'p-4' };
            options.onUpdate(receive);
            resolve({ receive, outcome: 'paid' });
          };
        }),
    );

    await store.receive('bolt11', 1000);
    await flush();
    expect(store.getSnapshot().receiving).toMatchObject({ status: 'ready', paid: false });
    const reads = queries().length;
    expect(ids()[0]).toBe('p-3');

    paid();
    await flush();

    expect(store.getSnapshot().receiving).toMatchObject({ status: 'ready', paid: true, paymentId: 'p-4' });
    expect(queries()).toHaveLength(reads + 1);
    expect(ids()[0]).toBe('p-4');
    store.dispose();
  });
});
