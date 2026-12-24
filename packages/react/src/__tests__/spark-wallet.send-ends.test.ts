/**
 * Ends of a send a screen shows by their code: wallet-api limited the requests of the account
 * (`spark-send-rate-limited`), and a send it no longer stores (`spark-send-gone`: it removes a send 30 days after it
 * became final). `openSendId` is set only for the two errors that name a send on its way.
 */
import {
  SparkWalletStore,
  type SparkWalletSendOptions,
  type SparkWalletSendRequest,
  type SparkWalletSession,
  type WalletSparkSend,
} from '../index';

const REQUEST: SparkWalletSendRequest = { destination: 'spark1example', amountSats: 1000 };
const REQUEST_ID = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01';

function setup() {
  const session = {
    sessionState: { status: 'running', attempt: 0 },
    on: jest.fn(() => () => undefined),
    state: jest.fn(async () => ({
      session: null,
      wallet: { status: 'ready', errorCode: null, balanceSats: 1, syncedAt: null },
    })),
    payments: jest.fn(async () => ({ payments: [] })),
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
  });
  store.start();
  return { store, session };
}

/** A `session.send` that reports the request id of the intent and then fails with `error`. */
function failingSend(session: ReturnType<typeof setup>['session'], error: object): void {
  session.send.mockImplementation(async (_request: unknown, _confirm: unknown, options: SparkWalletSendOptions) => {
    options.onProgress?.({ stage: 'creating', clientRequestId: REQUEST_ID });
    throw Object.assign(new Error('failed'), error);
  });
}

describe('SparkWalletStore: wallet-api limited the requests of the account', () => {
  it('ends failed with spark-send-rate-limited, the sentence for the user and the hint that it can be repeated', async () => {
    const { store, session } = setup();
    failingSend(session, {
      code: 'spark-send-rate-limited',
      retryable: true,
      userMessage: 'Too many requests. Try again in a minute.',
      clientRequestId: REQUEST_ID,
    });

    await store.send(REQUEST);

    expect(store.getSnapshot().sending).toEqual({
      stage: 'failed',
      request: REQUEST,
      clientRequestId: REQUEST_ID,
      code: 'spark-send-rate-limited',
      retryable: true,
      userMessage: 'Too many requests. Try again in a minute.',
    });

    // Repeated later as the same payment intent: the same request id, so it can never be stored twice.
    void store.retrySend();
    expect(session.send).toHaveBeenLastCalledWith(
      { ...REQUEST, clientRequestId: REQUEST_ID },
      expect.any(Function),
      expect.any(Object),
    );
    store.dispose();
  });
});

describe('SparkWalletStore: a send wallet-api no longer stores', () => {
  it('ends following it failed with spark-send-gone, and names no send to follow', async () => {
    const { store, session } = setup();
    session.followSend.mockRejectedValue(Object.assign(new Error('gone'), { code: 'spark-send-gone', gone: 's-old' }));

    await store.followSend('s-old');

    expect(store.getSnapshot().sending).toEqual({ stage: 'failed', sendId: 's-old', code: 'spark-send-gone' });
    // It can be put away; nothing is open.
    store.resetSend();
    expect(store.getSnapshot().sending).toEqual({ stage: 'idle' });
    store.dispose();
  });

  it('does not resume a send that is not in the list of wallet-api any more', async () => {
    const { store, session } = setup();

    await store.resumeSend('s-old');

    expect(store.getSnapshot().sending).toEqual({ stage: 'failed', sendId: 's-old', code: 'spark-send-not-open' });
    expect(session.send).not.toHaveBeenCalled();
    expect(session.followSend).not.toHaveBeenCalled();
    store.dispose();
  });
});

describe('SparkWalletStore: openSendId names a send on its way, and nothing else', () => {
  it.each(['spark-send-open', 'SparkInvoiceSendOpen'])('is set for %s', async (code) => {
    const { store, session } = setup();
    failingSend(session, { code, sendId: 's-9' });

    await store.send(REQUEST);

    expect(store.getSnapshot().sending).toMatchObject({ stage: 'failed', code, openSendId: 's-9' });
    store.dispose();
  });

  it.each(['spark-swap-too-large', 'spark-fee-increased', 'unknown'])(
    'is not set for %s, whose send is closed',
    async (code) => {
      const { store, session } = setup();
      failingSend(session, { code, sendId: 's-9' });

      await store.send(REQUEST);

      expect(store.getSnapshot().sending).toMatchObject({ stage: 'failed', code });
      expect(store.getSnapshot().sending).not.toHaveProperty('openSendId');
      store.dispose();
    },
  );
});
