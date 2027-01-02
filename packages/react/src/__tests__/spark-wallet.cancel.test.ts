/**
 * `cancelSend`: the user leaves a payment before their yes, while it is `checking`, `preparing` or `confirming`. The
 * screen is `idle` at once and free for the next payment; the session is told through `cancelled` of the send options
 * and closes the send itself (`@dfx.swiss/wallet`, README "Cancel before the yes"). The confirm step is not shown for a
 * cancelled send and is never answered `true`; nothing of the cancelled call reaches `sending` any more. From the
 * user's yes on, and in every other stage, a cancel has no effect.
 */
import {
  SparkWalletStore,
  type SparkWalletPreparedSend,
  type SparkWalletSendDecision,
  type SparkWalletSendOptions,
  type SparkWalletSendRequest,
  type SparkWalletSendResult,
  type SparkWalletSession,
  type WalletPaymentApproval,
  type WalletSparkSend,
} from '../index';

const REQUEST: SparkWalletSendRequest = { destination: 'spark1example', amountSats: 1000 };
const OTHER: SparkWalletSendRequest = { destination: 'spark1other', amountSats: 2000 };
const REQUEST_ID = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01';
const PUBLISHED: SparkWalletSendResult = {
  send: { id: 's-2', status: 'published' } as WalletSparkSend,
  outcome: 'published',
  final: true,
  mayPayAgain: false,
};
const PREPARED = { id: 's-1', clientRequestId: REQUEST_ID, amountSat: 1000, feeSat: 2 } as SparkWalletPreparedSend;

type Confirm = (
  prepared: SparkWalletPreparedSend,
  approval: WalletPaymentApproval,
) => SparkWalletSendDecision | Promise<SparkWalletSendDecision>;

/** One call of `session.send` the test drives. */
interface Call {
  request: SparkWalletSendRequest;
  confirm: Confirm;
  options: SparkWalletSendOptions;
  finish: (result: SparkWalletSendResult) => void;
  fail: (error: unknown) => void;
}

function setup() {
  const calls: Call[] = [];
  const session = {
    sessionState: { status: 'running', attempt: 0 },
    on: jest.fn(() => () => undefined),
    state: jest.fn(async () => ({
      session: null,
      wallet: { status: 'idle', errorCode: null, balanceSats: 1, syncedAt: null },
    })),
    payments: jest.fn(async () => ({ payments: [] })),
    sends: jest.fn(async () => ({ sends: [] as WalletSparkSend[] })),
    receive: jest.fn(),
    followReceive: jest.fn(),
    send: jest.fn(
      (request: SparkWalletSendRequest, confirm: Confirm, options: SparkWalletSendOptions) =>
        new Promise<SparkWalletSendResult>((finish, fail) => calls.push({ request, confirm, options, finish, fail })),
    ),
    readSend: jest.fn(),
    followSend: jest.fn(),
    renewSend: jest.fn(),
    declineSend: jest.fn(),
  };
  const store = new SparkWalletStore({
    session: session as unknown as SparkWalletSession,
    checkDestination: jest.fn(),
    refreshMs: 0,
  });
  store.start();
  const progress = (
    call: Call,
    stage: 'creating' | 'preparing' | 'confirming' | 'signing' | 'following',
    sendId?: string,
  ) => call.options.onProgress?.({ stage, clientRequestId: REQUEST_ID, ...(sendId ? { sendId } : {}) });
  const approval = (): WalletPaymentApproval & { approve: jest.Mock } => ({
    passkeyRequired: false,
    approve: jest.fn(),
  });
  return { store, session, calls, progress, approval };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

const cancelledError = () => Object.assign(new Error('cancelled'), { code: 'spark-send-cancelled', sendId: 's-1' });

describe('SparkWalletStore.cancelSend before the yes', () => {
  it.each([
    ['checking', (_h: ReturnType<typeof setup>) => undefined],
    ['preparing', (h: ReturnType<typeof setup>) => h.progress(h.calls[0], 'preparing', 's-1')],
  ])('frees the screen at once while %s and tells the session', async (stage, reach) => {
    const h = setup();
    void h.store.send(REQUEST);
    h.progress(h.calls[0], 'creating');
    reach(h);
    expect(h.store.getSnapshot().sending).toMatchObject({ stage });
    expect(h.calls[0].options.cancelled?.()).toBe(false);

    h.store.cancelSend();
    expect(h.store.getSnapshot().sending).toEqual({ stage: 'idle' });
    expect(h.calls[0].options.cancelled?.()).toBe(true);

    // The session still reports and asks for the cancelled call: none of it reaches the screen, and the confirm step
    // is answered `false` without being shown.
    h.progress(h.calls[0], 'preparing', 's-1');
    await expect(Promise.resolve(h.calls[0].confirm(PREPARED, h.approval()))).resolves.toBe(false);
    expect(h.store.getSnapshot().sending).toEqual({ stage: 'idle' });

    // Its end does not reach the screen either; the list of sends is read again.
    const reads = h.session.sends.mock.calls.length;
    h.calls[0].fail(cancelledError());
    await flush();
    expect(h.store.getSnapshot().sending).toEqual({ stage: 'idle' });
    expect(h.session.sends.mock.calls.length).toBe(reads + 1);
    h.store.dispose();
  });

  it('answers the confirm step `false` while confirming, and never asks the passkey', async () => {
    const h = setup();
    void h.store.send(REQUEST);
    h.progress(h.calls[0], 'confirming', 's-1');
    const approval = h.approval();
    const decision = Promise.resolve(h.calls[0].confirm(PREPARED, approval));
    expect(h.store.getSnapshot().sending).toMatchObject({ stage: 'confirming', sendId: 's-1' });

    h.store.cancelSend();
    await expect(decision).resolves.toBe(false);
    expect(h.store.getSnapshot().sending).toEqual({ stage: 'idle' });
    expect(h.calls[0].options.cancelled?.()).toBe(true);
    // A late tap on the button of the gone confirm step confirms nothing.
    h.store.confirmSend();
    expect(approval.approve).not.toHaveBeenCalled();
    h.store.dispose();
  });

  it('lets the next payment start while the cancelled one is still closing, and keeps the two apart', async () => {
    const h = setup();
    void h.store.send(REQUEST);
    h.progress(h.calls[0], 'preparing', 's-1');
    h.store.cancelSend();

    const next = h.store.send(OTHER);
    expect(h.session.send).toHaveBeenCalledTimes(2);
    expect(h.store.getSnapshot().sending).toEqual({ stage: 'checking', request: OTHER });
    expect(h.calls[1].options.cancelled?.()).toBe(false);

    // The cancelled call ends meanwhile: the new payment's state is untouched.
    h.calls[0].fail(cancelledError());
    await flush();
    expect(h.store.getSnapshot().sending).toEqual({ stage: 'checking', request: OTHER });

    h.progress(h.calls[1], 'confirming', 's-2');
    const approval = h.approval();
    const decision = Promise.resolve(h.calls[1].confirm({ ...PREPARED, id: 's-2' }, approval));
    h.store.confirmSend();
    await expect(decision).resolves.toBe(true);
    expect(approval.approve).toHaveBeenCalledTimes(1);
    h.calls[1].finish(PUBLISHED);
    await next;
    expect(h.store.getSnapshot().sending).toMatchObject({ stage: 'done', request: OTHER, result: PUBLISHED });
    h.store.dispose();
  });

  it('ignores a result of the cancelled call too', async () => {
    const h = setup();
    const first = h.store.send(REQUEST);
    h.store.cancelSend();
    h.calls[0].finish({ ...PUBLISHED, outcome: 'refused', final: true, mayPayAgain: true });
    await first;
    expect(h.store.getSnapshot().sending).toEqual({ stage: 'idle' });
    h.store.dispose();
  });
});

describe('SparkWalletStore.cancelSend has no effect', () => {
  it('from the yes on: the send goes on and the session is never told', async () => {
    const h = setup();
    void h.store.send(REQUEST);
    h.progress(h.calls[0], 'confirming', 's-1');
    const decision = Promise.resolve(h.calls[0].confirm(PREPARED, h.approval()));
    h.store.confirmSend();
    await expect(decision).resolves.toBe(true);

    // Still `confirming` until the session reports the next stage: the yes counts already.
    h.store.cancelSend();
    expect(h.store.getSnapshot().sending).toMatchObject({ stage: 'confirming' });
    h.progress(h.calls[0], 'preparing', 's-1');
    h.store.cancelSend();
    h.progress(h.calls[0], 'signing', 's-1');
    h.store.cancelSend();
    expect(h.store.getSnapshot().sending).toMatchObject({ stage: 'signing', sendId: 's-1' });
    expect(h.calls[0].options.cancelled?.()).toBe(false);

    // An unmount after the yes leaves the send to the session as well.
    h.store.dispose();
    expect(h.calls[0].options.cancelled?.()).toBe(false);
  });

  it('for a send the session only follows (signed before), and while idle', () => {
    const h = setup();
    h.store.cancelSend();
    h.store.confirmSend();
    expect(h.store.getSnapshot().sending).toEqual({ stage: 'idle' });

    void h.store.send(REQUEST);
    h.progress(h.calls[0], 'following', 's-1');
    h.store.cancelSend();
    expect(h.store.getSnapshot().sending).toMatchObject({ stage: 'following', sendId: 's-1' });
    expect(h.calls[0].options.cancelled?.()).toBe(false);
    h.store.dispose();
  });

  it('on a send that ended: resetSend puts it away as before', async () => {
    const h = setup();
    const sending = h.store.send(REQUEST);
    h.calls[0].fail({ code: 'spark-send-mismatch' });
    await sending;
    h.store.cancelSend();
    expect(h.store.getSnapshot().sending).toMatchObject({ stage: 'failed', code: 'spark-send-mismatch' });
    h.store.resetSend();
    expect(h.store.getSnapshot().sending).toEqual({ stage: 'idle' });
    h.store.dispose();
  });
});

describe('SparkWalletStore: unmount and declineSend', () => {
  it('cancels a send without a yes when the screen goes away', async () => {
    const h = setup();
    void h.store.send(REQUEST);
    h.progress(h.calls[0], 'preparing', 's-1');
    h.store.dispose();
    expect(h.calls[0].options.cancelled?.()).toBe(true);
    await expect(Promise.resolve(h.calls[0].confirm(PREPARED, h.approval()))).resolves.toBe(false);
    h.calls[0].fail(cancelledError());
    await flush();
  });

  it('is free for the next payment when started again before the cancelled call ended', async () => {
    const h = setup();
    void h.store.send(REQUEST);
    h.progress(h.calls[0], 'preparing', 's-1');
    h.store.dispose();
    expect(h.store.getSnapshot().sending).toEqual({ stage: 'idle' });

    // Mounted again (as React's strict mode does) while the session still closes the cancelled send.
    h.store.start();
    void h.store.send(OTHER);
    expect(h.session.send).toHaveBeenCalledTimes(2);
    expect(h.store.getSnapshot().sending).toEqual({ stage: 'checking', request: OTHER });
    h.calls[0].fail(cancelledError());
    await flush();
    expect(h.store.getSnapshot().sending).toEqual({ stage: 'checking', request: OTHER });
    h.store.dispose();
  });

  it('declineSend still waits for the session and ends failed with spark-send-declined', async () => {
    const h = setup();
    const sending = h.store.send(REQUEST);
    h.progress(h.calls[0], 'confirming', 's-1');
    const decision = Promise.resolve(h.calls[0].confirm(PREPARED, h.approval()));
    h.store.declineSend();
    await expect(decision).resolves.toBe(false);
    expect(h.calls[0].options.cancelled?.()).toBe(false);
    expect(h.store.getSnapshot().sending).toMatchObject({ stage: 'confirming' });

    h.calls[0].fail({ code: 'spark-send-declined' });
    await sending;
    expect(h.store.getSnapshot().sending).toMatchObject({ stage: 'failed', code: 'spark-send-declined' });
    h.store.dispose();
  });
});
