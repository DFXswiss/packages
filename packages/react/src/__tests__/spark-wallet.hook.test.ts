const mockCheckDestination = jest.fn();
const mockTokens: (string | undefined)[] = [];
let mockEffects: (() => void | (() => void))[] = [];

// The hook is called as a function: `useMemo` runs its factory, `useEffect` is collected and run by the test, and
// `useSyncExternalStore` answers the store's snapshot. spark-wallet.context.test.ts renders it through real React.
jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useMemo: (factory: () => unknown) => factory(),
  useRef: (initial: unknown) => ({ current: initial }),
  useEffect: (effect: () => void | (() => void)) => {
    mockEffects.push(effect);
  },
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));

jest.mock('../hooks/wallet-api.hook', () => ({
  useWalletApi: (token?: string) => {
    mockTokens.push(token);
    return { checkDestination: mockCheckDestination };
  },
}));

import { useSparkWallet, type SparkWalletSession, type SparkWalletSessionState } from '../index';

function fakeSession() {
  const listeners = new Set<(state: SparkWalletSessionState) => void>();
  const session = {
    sessionState: { status: 'running', attempt: 0 } as SparkWalletSessionState,
    on: jest.fn((_event: 'state', listener: (state: SparkWalletSessionState) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    state: jest.fn(async () => ({
      session: null,
      wallet: { status: 'idle', errorCode: null, balanceSats: 7, syncedAt: null },
    })),
    payments: jest.fn(async () => ({ payments: [] })),
    receive: jest.fn(),
    send: jest.fn(),
    readSend: jest.fn(),
    followSend: jest.fn(),
    renewSend: jest.fn(),
    sends: jest.fn(async () => ({ sends: [] as unknown[] })),
    declineSend: jest.fn(),
    followReceive: jest.fn(),
  };
  return { session: session as unknown as SparkWalletSession, mocks: session, listeners };
}

function mount(): () => void {
  const cleanups = mockEffects.map((effect) => effect());
  mockEffects = [];
  return () =>
    cleanups.forEach((cleanup) => {
      if (typeof cleanup === 'function') cleanup();
    });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockTokens.length = 0;
  mockEffects = [];
});

describe('useSparkWallet', () => {
  it('answers the state of the wallet and the actions of a screen', () => {
    const { session } = fakeSession();
    const wallet = useSparkWallet(session, { sessionToken: 'wallet-token' });

    expect(wallet.session).toEqual({ status: 'running', attempt: 0 });
    expect(wallet.balance.sats).toBeNull();
    expect(wallet.payments.items).toEqual([]);
    expect(wallet.sends).toEqual({ open: [], recent: [], loadedAt: null, loading: false });
    expect(wallet.balance.fiat).toBeNull();
    expect(wallet.receiving).toEqual({ status: 'idle' });
    expect(wallet.destination).toEqual({ status: 'idle' });
    expect(wallet.sending).toEqual({ stage: 'idle' });
    for (const action of [
      'refresh',
      'receive',
      'resetReceive',
      'checkDestination',
      'resetDestination',
      'send',
      'sendDestination',
      'resumeSend',
      'declineOpenSend',
      'confirmSend',
      'declineSend',
      'cancelSend',
      'renewSend',
      'retrySend',
      'followSend',
      'resetSend',
    ] as const) {
      expect(typeof wallet[action]).toBe('function');
    }
    expect(mockTokens).toEqual(['wallet-token']);
  });

  it('follows the session while mounted and stops when it unmounts, without ending the session', async () => {
    const { session, mocks, listeners } = fakeSession();
    useSparkWallet(session, { refreshMs: 0 });
    expect(mocks.on).not.toHaveBeenCalled();

    const unmount = mount();
    expect(listeners.size).toBe(1);
    expect(mocks.state).toHaveBeenCalledTimes(1);
    expect(mocks.payments).toHaveBeenCalledWith({ offset: 0, limit: 20 });

    unmount();
    expect(listeners.size).toBe(0);
    expect(Object.keys(mocks)).not.toContain('disconnect');
  });

  it('checks a destination through useWalletApi with the wallet session and the blockchain it was given', async () => {
    const { session } = fakeSession();
    mockCheckDestination.mockResolvedValue({ kind: 'bitcoinAddress', family: 'bitcoin', normalized: 'bcrt1qexample' });
    const wallet = useSparkWallet(session, {
      sessionToken: 't',
      blockchain: 'BitcoinRegtest',
      paymentsLimit: 5,
    });
    const unmount = mount();

    await wallet.checkDestination('bcrt1qexample');
    expect(mockCheckDestination).toHaveBeenCalledWith({ input: 'bcrt1qexample', blockchain: 'BitcoinRegtest' });
    unmount();
  });

  it('works without a session and without options: every action ends in a failed state', async () => {
    const wallet = useSparkWallet(undefined, {});
    const unmount = mount();
    expect(wallet.session).toEqual({ status: 'idle', attempt: 0 });
    expect(mockTokens).toEqual([undefined]);

    await wallet.receive('bolt11', 1);
    await wallet.send({ destination: 'spark1example', amountSats: 1, maxTotalSats: 2 });
    unmount();
  });
});
