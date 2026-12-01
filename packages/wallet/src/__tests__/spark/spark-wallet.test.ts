import { SparkSdkUnavailableError } from '../../spark/loader';
import type { SdkPayment } from '../../spark/sdk-types';
import { preparedFromResponse, PreparedSend, SparkSdk } from '../../spark/spark-sdk';
import {
  browserEnvironment,
  classifySparkError,
  SPARK_CONNECT_DEADLINE_MS,
  SPARK_KNOWN_PAYMENTS,
  SPARK_LATE_SENT_CHECK_MS,
  SPARK_PENDING_CHECK_MS,
  SPARK_PENDING_CHECKS,
  SPARK_RETRY_MAX_MS,
  SPARK_SEND_ANSWER_MAX_MS,
  SPARK_SEND_TIMEOUT_MS,
  sparkRetryDelay,
  SparkEnvironment,
  SparkReport,
  SparkWallet,
  SparkWalletOptions,
  SparkWalletState,
} from '../../spark/spark-wallet';
import { WalletError } from '../../util/errors';
import {
  bolt11PrepareResponse,
  deferred,
  fakeInstance,
  fakeLoader,
  fakeModule,
  FakeSdkInstance,
  KAT_IDENTITY,
  KAT_MNEMONIC,
  katKeys,
  onchainPrepareResponse,
  OTHER_IDENTITY,
  otherKeys,
  sdkPayment,
  sparkPrepareResponse,
} from './fake-breez';

const NOW = 1_700_000_000_000;

type FakeEnvironment = SparkEnvironment & {
  state: { visible: boolean; online: boolean };
  set(next: Partial<{ visible: boolean; online: boolean }>): void;
  subscribe: jest.Mock;
  unsubscribe: jest.Mock;
};

function fakeEnvironment(visible = true, online = true): FakeEnvironment {
  const listeners = new Set<() => void>();
  const unsubscribe = jest.fn();
  const env: FakeEnvironment = {
    state: { visible, online },
    visible: () => env.state.visible,
    online: () => env.state.online,
    subscribe: jest.fn((listener: () => void) => {
      listeners.add(listener);
      return () => {
        unsubscribe();
        listeners.delete(listener);
      };
    }),
    unsubscribe,
    set(next) {
      Object.assign(env.state, next);
      for (const listener of Array.from(listeners)) listener();
    },
  };
  return env;
}

interface Setup {
  wallet: SparkWallet;
  instance: FakeSdkInstance;
  module: ReturnType<typeof fakeModule>;
  loader: { load: jest.Mock };
  env: FakeEnvironment;
  reports: SparkReport[];
  states: SparkWalletState[];
}

function setup(
  options: Partial<SparkWalletOptions> & { instances?: FakeSdkInstance[]; env?: FakeEnvironment } = {},
): Setup {
  const { instances = [fakeInstance()], env = fakeEnvironment(), ...rest } = options;
  const module = fakeModule(...instances);
  const loader = fakeLoader(module);
  const reports: SparkReport[] = [];
  const wallet = new SparkWallet({
    enabled: true,
    apiKey: 'breez-key',
    loader,
    environment: env,
    report: (report) => reports.push(report),
    random: () => 0.5,
    ...rest,
  });
  const states: SparkWalletState[] = [];
  wallet.on('state', (state) => states.push(state));
  return { wallet, instance: instances[0], module, loader, env, reports, states };
}

/** Lets every pending promise settle (fake timers yield to the real event loop). */
const settle = () => jest.advanceTimersByTimeAsync(0);

async function ready(options: Parameters<typeof setup>[0] = {}): Promise<Setup> {
  const context = setup(options);
  await context.wallet.connect(katKeys());
  expect(context.wallet.state.status).toBe('ready');
  return context;
}

function failingSync(instance: FakeSdkInstance, failures: number, error: unknown = new Error('Failed to fetch')): void {
  let left = failures;
  instance.getInfo.mockImplementation(async ({ ensureSynced }: { ensureSynced?: boolean }) => {
    if (ensureSynced && left-- > 0) throw error;
    return { identityPubkey: KAT_IDENTITY, balanceSats: 1000 };
  });
}

function sparkSend(): PreparedSend {
  return preparedFromResponse('spark1receiver', sparkPrepareResponse(1, 500));
}

function sentPayment(overrides: Partial<SdkPayment> = {}): SdkPayment {
  return sdkPayment({
    id: 'sent-1',
    paymentType: 'send',
    method: 'spark',
    amount: 500,
    details: { type: 'spark' },
    timestamp: NOW / 1000,
    ...overrides,
  });
}

/** Records the payment announcements of `wallet` as `event:id:status`. */
function record(wallet: SparkWallet): string[] {
  const events: string[] = [];
  for (const name of ['payment', 'sentAnyway', 'pendingCompleted', 'pendingFailed'] as const) {
    wallet.on(name, (payment) => events.push(`${name}:${payment.id}:${payment.status}`));
  }
  return events;
}

function lightningSent(id: string, invoice: string, paymentHash = 'h'): SdkPayment {
  return sentPayment({
    id,
    method: 'lightning',
    details: { type: 'lightning', invoice, htlcDetails: { paymentHash } },
  });
}

function expectNoSecrets(reports: SparkReport[], ...texts: string[]): void {
  const json = JSON.stringify(reports);
  for (const text of [KAT_MNEMONIC, 'aa'.repeat(32), ...texts]) expect(json).not.toContain(text);
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
});

afterEach(() => {
  jest.useRealTimers();
});

// ---------------------------------------------------------------------------------------------------------------

describe('sparkRetryDelay', () => {
  it('doubles from 2 s up to 60 s', () => {
    const half = () => 0.5;
    expect([0, 1, 2, 3, 4, 5, 6, 7, 100].map((attempt) => sparkRetryDelay(attempt, half))).toEqual([
      2_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000,
    ]);
  });

  it('varies by up to ±20 %', () => {
    expect(sparkRetryDelay(1, () => 0)).toBe(1_600);
    expect(sparkRetryDelay(1, () => 1)).toBe(2_400);
    expect(sparkRetryDelay(10, () => 1)).toBe(SPARK_RETRY_MAX_MS * 1.2);
    const delay = sparkRetryDelay(1);
    expect(delay).toBeGreaterThanOrEqual(1_600);
    expect(delay).toBeLessThanOrEqual(2_400);
  });
});

describe('classifySparkError', () => {
  it.each([
    ['spark-timeout', 'timeout'],
    ['spark-identity-mismatch', 'identity-mismatch'],
    ['spark-sdk-unavailable', 'sdk-unavailable'],
    ['spark-api-key-missing', 'not-configured'],
    ['keyring-wiped', 'locked'],
    ['spark-amount-invalid', 'invalid'],
    ['spark-token-unsupported', 'invalid'],
    ['login-text-refused', 'invalid'],
  ])('classifies wallet error %s as %s', (code, kind) => {
    expect(classifySparkError(new WalletError(code))).toEqual({ kind });
  });

  it.each([
    ['Insufficient funds for this payment', { kind: 'insufficient' }],
    ['Amount is below the minimum of 330 sats', { kind: 'below-minimum', minimumSats: 330 }],
    ['Fee quote expired', { kind: 'expired' }],
    ['TypeError: Failed to fetch', { kind: 'network' }],
    ['network error', { kind: 'network' }],
    ['The device is offline', { kind: 'network' }],
    ['connection reset', { kind: 'network' }],
    ['request timed out', { kind: 'network' }],
    ['gRPC timeout', { kind: 'network' }],
    ['boom', { kind: 'unknown' }],
  ])('classifies the SDK message "%s"', (message, expected) => {
    expect(classifySparkError(new Error(message))).toEqual(expected);
    expect(classifySparkError(message)).toEqual(expected);
    expect(classifySparkError({ message })).toEqual(expected);
  });

  it('matches the message of a wallet error with another code', () => {
    expect(classifySparkError(new WalletError('spark-not-connected', 'insufficient'))).toEqual({
      kind: 'insufficient',
    });
  });

  it.each([42, null, undefined, { message: 5 }, {}])('classifies %p as unknown', (error) => {
    expect(classifySparkError(error)).toEqual({ kind: 'unknown' });
  });
});

describe('browserEnvironment', () => {
  function scope(visibilityState: string, onLine: boolean) {
    return {
      document: { visibilityState, addEventListener: jest.fn(), removeEventListener: jest.fn() },
      navigator: { onLine },
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    };
  }

  it('reads visibility and connectivity and follows their events', () => {
    const browser = scope('visible', true);
    const env = browserEnvironment(browser);
    expect(env.visible()).toBe(true);
    expect(env.online()).toBe(true);

    const onChange = jest.fn();
    const unsubscribe = env.subscribe(onChange);
    expect(browser.document.addEventListener).toHaveBeenCalledWith('visibilitychange', onChange);
    expect(browser.addEventListener).toHaveBeenCalledWith('online', onChange);
    expect(browser.addEventListener).toHaveBeenCalledWith('offline', onChange);
    unsubscribe();
    expect(browser.document.removeEventListener).toHaveBeenCalledWith('visibilitychange', onChange);
    expect(browser.removeEventListener).toHaveBeenCalledWith('online', onChange);
    expect(browser.removeEventListener).toHaveBeenCalledWith('offline', onChange);
  });

  it('is hidden and offline when the browser says so', () => {
    const env = browserEnvironment(scope('hidden', false));
    expect(env.visible()).toBe(false);
    expect(env.online()).toBe(false);
  });

  it('assumes visible and online without a browser', () => {
    const env = browserEnvironment({});
    expect(env.visible()).toBe(true);
    expect(env.online()).toBe(true);
    expect(() => env.subscribe(jest.fn())()).not.toThrow();
    expect(browserEnvironment().visible()).toBe(true);
  });
});

describe('SparkWallet connect', () => {
  it('starts idle with default dependencies', () => {
    const wallet = new SparkWallet({ apiKey: 'k' });
    expect(wallet.state).toEqual({ status: 'idle', attempt: 0 });
    expect(() => wallet.client()).toThrow(WalletError);
  });

  it('opens the wallet, reads the synced balance and turns private mode on', async () => {
    const instance = fakeInstance(KAT_IDENTITY, 2500);
    const { wallet, module, states } = await ready({
      instances: [instance],
      lnurlDomain: 'app.dfx.swiss',
      storagePrefix: 'test-db',
    });

    expect(module.connect.mock.calls[0][0]).toMatchObject({
      config: { network: 'mainnet', apiKey: 'breez-key', lnurlDomain: 'app.dfx.swiss' },
      storageDir: `test-db-mainnet-${KAT_IDENTITY}`,
    });
    expect(instance.getInfo).toHaveBeenCalledWith({ ensureSynced: true });
    expect(instance.addEventListener).toHaveBeenCalledTimes(1);
    expect(instance.listPayments).toHaveBeenCalledWith(expect.objectContaining({ limit: SPARK_KNOWN_PAYMENTS }));
    expect(instance.updateUserSettings).toHaveBeenCalledWith({ sparkPrivateModeEnabled: true });
    expect(states.map((state) => state.status)).toEqual(['connecting', 'ready']);
    expect(wallet.state).toEqual({ status: 'ready', attempt: 1, balanceSats: 2500 });
    expect(wallet.client()).toBeInstanceOf(SparkSdk);
  });

  it('uses an injected connect function', async () => {
    const instance = fakeInstance();
    const connectSdk = jest.fn((options) => SparkSdk.connect(options));
    const { wallet } = await ready({ instances: [instance], connectSdk });
    expect(connectSdk).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'breez-key' }));
    expect(connectSdk.mock.calls[0][0]).not.toHaveProperty('lnurlDomain');
    expect(wallet.client().identityPublicKey).toBe(KAT_IDENTITY);
  });

  it('keeps the wallet open when private mode cannot be set, and reports it', async () => {
    const instance = fakeInstance();
    instance.updateUserSettings.mockRejectedValue(new Error('settings: network unreachable'));
    const { reports } = await ready({ instances: [instance] });
    expect(reports).toEqual([{ event: 'settings-not-updated', errorClass: 'network' }]);
    expectNoSecrets(reports, 'unreachable');
  });

  it('retries with backoff and reports only the first failure of a streak', async () => {
    const instance = fakeInstance();
    failingSync(instance, 2);
    const { wallet, module, reports, states } = setup({ instances: [instance] });

    const connecting = wallet.connect(katKeys());
    await settle();
    expect(wallet.state).toEqual({ status: 'retrying', attempt: 1, error: 'network', nextAttemptAt: NOW + 2_000 });
    expect(reports).toEqual([
      {
        event: 'wallet-not-opened',
        stage: 'sync',
        errorClass: 'network',
        errorName: 'Error',
        attempt: 1,
        elapsedMs: 0,
        online: true,
        visible: true,
      },
    ]);
    expect(instance.disconnect).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1_999);
    expect(module.connect).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(module.connect).toHaveBeenCalledTimes(2);
    expect(wallet.state).toMatchObject({ status: 'retrying', attempt: 2, nextAttemptAt: NOW + 2_000 + 4_000 });

    await jest.advanceTimersByTimeAsync(4_000);
    await connecting;
    expect(wallet.state.status).toBe('ready');
    expect(reports).toHaveLength(1);
    expect(states.map((state) => state.status)).toEqual([
      'connecting',
      'retrying',
      'connecting',
      'retrying',
      'connecting',
      'ready',
    ]);
    expectNoSecrets(reports, 'Failed to fetch');
  });

  it('gives up an attempt after the deadline and closes a connect that finishes late', async () => {
    const late = deferred<FakeSdkInstance>();
    const lateInstance = fakeInstance();
    const { wallet, module, reports } = setup();
    module.connect.mockImplementationOnce(() => late.promise);

    const connecting = wallet.connect(katKeys());
    await jest.advanceTimersByTimeAsync(SPARK_CONNECT_DEADLINE_MS - 1);
    expect(wallet.state.status).toBe('connecting');
    await jest.advanceTimersByTimeAsync(1);
    expect(wallet.state).toMatchObject({ status: 'retrying', error: 'timeout' });
    expect(reports[0]).toMatchObject({
      stage: 'connect',
      errorClass: 'timeout',
      errorName: 'WalletError',
      code: 'spark-timeout',
      elapsedMs: SPARK_CONNECT_DEADLINE_MS,
    });

    late.resolve(lateInstance);
    await settle();
    expect(lateInstance.disconnect).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(2_000);
    await connecting;
    expect(wallet.state.status).toBe('ready');
  });

  it('ignores a connect that fails after the deadline', async () => {
    const late = deferred<FakeSdkInstance>();
    const { wallet, module } = setup();
    module.connect.mockImplementationOnce(() => late.promise);

    const connecting = wallet.connect(katKeys());
    await jest.advanceTimersByTimeAsync(SPARK_CONNECT_DEADLINE_MS);
    late.reject(new Error('too late'));
    await jest.advanceTimersByTimeAsync(2_000);
    await connecting;
    expect(wallet.state.status).toBe('ready');
  });

  it('reports a failed SDK download as the load stage and retries', async () => {
    const { wallet, loader, reports } = setup();
    loader.load.mockRejectedValueOnce(new SparkSdkUnavailableError('TypeError'));

    const connecting = wallet.connect(katKeys());
    await settle();
    expect(reports[0]).toMatchObject({
      stage: 'load',
      errorClass: 'sdk-unavailable',
      errorName: 'SparkSdkUnavailableError',
      code: 'spark-sdk-unavailable',
      causeKind: 'TypeError',
    });
    await jest.advanceTimersByTimeAsync(2_000);
    await connecting;
    expect(wallet.state.status).toBe('ready');
  });

  it.each([
    ['a string', 'secret sdk text', { errorName: 'string' }],
    ['an error with an odd name', Object.assign(new Error('x'), { name: 'Bad Name!' }), { errorName: 'Error' }],
    ['a wallet error with a null cause', new WalletError('spark-x', 'x', { cause: null }), { causeKind: 'null' }],
    ['an error with a plain cause', new Error('x', { cause: { reason: 'secret' } }), { causeKind: 'object' }],
  ])('reports %s without its text', async (_label, error, expected) => {
    const { wallet, loader, reports } = setup();
    loader.load.mockRejectedValueOnce(error);
    const connecting = wallet.connect(katKeys());
    await settle();
    expect(reports[0]).toMatchObject({
      event: 'wallet-not-opened',
      stage: 'connect',
      errorClass: 'unknown',
      ...expected,
    });
    expectNoSecrets(reports, 'secret');
    await wallet.disconnect();
    await connecting;
  });

  it('stops for good when the SDK identity is not the wallet’s', async () => {
    const { wallet, module, reports } = setup({ instances: [fakeInstance(OTHER_IDENTITY)] });
    await wallet.connect(katKeys());
    expect(wallet.state).toEqual({ status: 'failed', attempt: 1, error: 'identity-mismatch' });
    await jest.advanceTimersByTimeAsync(SPARK_RETRY_MAX_MS * 2);
    expect(module.connect).toHaveBeenCalledTimes(1);
    expect(reports).toHaveLength(1);
  });

  it('stops for good when the keys were wiped or no API key is configured', async () => {
    const keys = katKeys();
    keys.wipe();
    const locked = setup();
    await locked.wallet.connect(keys);
    expect(locked.wallet.state).toMatchObject({ status: 'failed', error: 'locked' });

    const unconfigured = setup({ apiKey: '' });
    await unconfigured.wallet.connect(katKeys());
    expect(unconfigured.wallet.state).toMatchObject({ status: 'failed', error: 'not-configured' });
    expect(unconfigured.loader.load).not.toHaveBeenCalled();
  });

  it('waits while the page is hidden or offline', async () => {
    const env = fakeEnvironment(false, true);
    const { wallet, module } = setup({ env });

    const connecting = wallet.connect(katKeys());
    await settle();
    expect(wallet.state).toEqual({ status: 'waiting', attempt: 0 });
    expect(module.connect).not.toHaveBeenCalled();

    env.set({ visible: true, online: false });
    await settle();
    expect(module.connect).not.toHaveBeenCalled();

    env.set({ online: true });
    await connecting;
    expect(wallet.state.status).toBe('ready');
    expect(env.unsubscribe).toHaveBeenCalledTimes(1);

    // A late callback of the finished wait changes nothing.
    env.subscribe.mock.calls[0][0]();
    expect(env.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('pauses the retries while the page is hidden', async () => {
    const instance = fakeInstance();
    failingSync(instance, 1);
    const env = fakeEnvironment();
    const { wallet, module } = setup({ instances: [instance], env });

    const connecting = wallet.connect(katKeys());
    await settle();
    env.set({ visible: false });
    await jest.advanceTimersByTimeAsync(10_000);
    expect(wallet.state).toMatchObject({ status: 'waiting', attempt: 1 });
    expect(module.connect).toHaveBeenCalledTimes(1);

    env.set({ visible: true });
    await connecting;
    expect(wallet.state).toMatchObject({ status: 'ready', attempt: 2 });
  });

  it('copes with an environment that changes while it subscribes', async () => {
    // Called back synchronously during subscribe.
    let checks = 0;
    const unsubscribe = jest.fn();
    const eager: SparkEnvironment = {
      visible: () => checks++ > 0,
      online: () => true,
      subscribe: (onChange) => {
        onChange();
        return unsubscribe;
      },
    };
    const first = setup({ env: eager as FakeEnvironment });
    await first.wallet.connect(katKeys());
    expect(first.wallet.state.status).toBe('ready');
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    // Changed without a callback between the first check and the subscription.
    let quietChecks = 0;
    const quietUnsubscribe = jest.fn();
    const quiet: SparkEnvironment = {
      visible: () => quietChecks++ > 0,
      online: () => true,
      subscribe: () => quietUnsubscribe,
    };
    const second = setup({ env: quiet as FakeEnvironment });
    await second.wallet.connect(katKeys());
    expect(second.wallet.state.status).toBe('ready');
    expect(quietUnsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('SparkWallet newest call wins', () => {
  it('stops waiting on disconnect', async () => {
    const { wallet, module, env } = setup({ env: fakeEnvironment(false) });
    const connecting = wallet.connect(katKeys());
    await settle();
    await wallet.disconnect();
    await connecting;
    expect(wallet.state).toEqual({ status: 'idle', attempt: 0 });
    env.set({ visible: true });
    await settle();
    expect(module.connect).not.toHaveBeenCalled();
  });

  it('stops retrying on disconnect', async () => {
    const instance = fakeInstance();
    failingSync(instance, 5);
    const { wallet, module } = setup({ instances: [instance] });
    const connecting = wallet.connect(katKeys());
    await settle();
    await wallet.disconnect();
    await connecting;
    await jest.advanceTimersByTimeAsync(SPARK_RETRY_MAX_MS);
    expect(module.connect).toHaveBeenCalledTimes(1);
    expect(wallet.state.status).toBe('idle');
  });

  it('closes an SDK that opens after a disconnect', async () => {
    const opening = deferred<FakeSdkInstance>();
    const instance = fakeInstance();
    const { wallet, module } = setup({ instances: [instance] });
    module.connect.mockImplementationOnce(() => opening.promise);

    const connecting = wallet.connect(katKeys());
    await settle();
    await wallet.disconnect();
    opening.resolve(instance);
    await connecting;
    expect(instance.disconnect).toHaveBeenCalledTimes(1);
    expect(wallet.state.status).toBe('idle');
    expect(() => wallet.client()).toThrow(WalletError);
  });

  it('closes an SDK whose private-mode update finishes after a disconnect', async () => {
    const settings = deferred<void>();
    const instance = fakeInstance();
    instance.updateUserSettings.mockImplementationOnce(() => settings.promise);
    const { wallet } = setup({ instances: [instance] });

    const connecting = wallet.connect(katKeys());
    await settle();
    await wallet.disconnect();
    settings.resolve();
    await connecting;
    expect(instance.disconnect).toHaveBeenCalledTimes(1);
    expect(wallet.state.status).toBe('idle');
  });

  it('does not report an attempt that fails after a disconnect', async () => {
    const opening = deferred<FakeSdkInstance>();
    const { wallet, module, reports } = setup();
    module.connect.mockImplementationOnce(() => opening.promise);

    const connecting = wallet.connect(katKeys());
    await settle();
    await wallet.disconnect();
    opening.reject(new Error('aborted'));
    await connecting;
    expect(reports).toEqual([]);
  });

  it('closes the previous SDK when connecting again', async () => {
    const first = fakeInstance();
    const second = fakeInstance();
    const { wallet, module } = await ready({ instances: [first, second] });
    await wallet.connect(katKeys());
    expect(first.disconnect).toHaveBeenCalledTimes(1);
    expect(module.connect).toHaveBeenCalledTimes(2);
    expect(wallet.state.status).toBe('ready');
  });

  it('lets a disconnect during the teardown of a reconnect win', async () => {
    const closing = deferred<void>();
    const instance = fakeInstance();
    const { wallet, module } = await ready({ instances: [instance] });
    instance.disconnect.mockImplementationOnce(() => closing.promise);

    const reconnecting = wallet.connect(katKeys());
    const disconnecting = wallet.disconnect();
    closing.resolve();
    await Promise.all([reconnecting, disconnecting]);
    expect(module.connect).toHaveBeenCalledTimes(1);
    expect(wallet.state.status).toBe('idle');
  });

  it('lets a connect during the teardown of a disconnect win', async () => {
    const closing = deferred<void>();
    const first = fakeInstance();
    const second = fakeInstance();
    const { wallet } = await ready({ instances: [first, second] });
    first.disconnect.mockImplementationOnce(() => closing.promise);

    const disconnecting = wallet.disconnect();
    const reconnecting = wallet.connect(katKeys());
    closing.resolve();
    await Promise.all([disconnecting, reconnecting]);
    expect(wallet.state.status).toBe('ready');
  });

  it('survives an SDK that fails to unsubscribe or close, and ignores its later events', async () => {
    const instance = fakeInstance();
    instance.removeEventListener.mockRejectedValue(new Error('gone'));
    instance.disconnect.mockRejectedValue(new Error('gone'));
    const { wallet } = await ready({ instances: [instance] });
    const payments = jest.fn();
    wallet.on('payment', payments);

    await wallet.disconnect();
    expect(wallet.state.status).toBe('idle');
    instance.emit({ type: 'paymentSucceeded', payment: sdkPayment({ id: 'after' }) });
    instance.emit({ type: 'synced' });
    await settle();
    expect(payments).not.toHaveBeenCalled();
  });
});

describe('SparkWallet events', () => {
  it('announces each new payment once, never the ones held at connect, and refreshes the balance', async () => {
    const instance = fakeInstance();
    instance.listPayments.mockResolvedValue({ payments: [sdkPayment({ id: 'old' })] });
    const { wallet } = await ready({ instances: [instance] });
    const announced: string[] = [];
    wallet.on('payment', (payment) => announced.push(payment.id));

    instance.getInfo.mockResolvedValue({ identityPubkey: KAT_IDENTITY, balanceSats: 7777 });
    instance.emit({ type: 'paymentSucceeded', payment: sdkPayment({ id: 'old' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sdkPayment({ id: 'new' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sdkPayment({ id: 'new' }) });
    instance.emit({ type: 'paymentFailed', payment: sdkPayment({ id: 'lost', status: 'failed' }) });
    instance.emit({
      type: 'paymentSucceeded',
      payment: sdkPayment({ id: 'token', method: 'token', details: undefined }),
    });
    await settle();

    expect(announced).toEqual(['new']);
    expect(wallet.state.balanceSats).toBe(7777);
  });

  it('announces payments that arrive while the wallet is opening, after it is ready', async () => {
    const history = deferred<{ payments: SdkPayment[] }>();
    const instance = fakeInstance();
    instance.listPayments.mockImplementationOnce(() => history.promise);
    const { wallet } = setup({ instances: [instance] });
    const announced: string[] = [];
    wallet.on('payment', (payment) => announced.push(payment.id));

    const connecting = wallet.connect(katKeys());
    await settle();
    instance.emit({ type: 'paymentSucceeded', payment: sdkPayment({ id: 'early' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sdkPayment({ id: 'known' }) });
    expect(announced).toEqual([]);

    history.resolve({ payments: [sdkPayment({ id: 'known' })] });
    await connecting;
    expect(announced).toEqual(['early']);
  });

  it('refreshes the balance on sync and after claimed deposits, and passes deposits on', async () => {
    const { wallet, instance } = await ready();
    const deposits = jest.fn();
    wallet.on('deposits', deposits);

    instance.getInfo.mockResolvedValue({ identityPubkey: KAT_IDENTITY, balanceSats: 50 });
    instance.emit({ type: 'synced' });
    await settle();
    expect(wallet.state.balanceSats).toBe(50);

    instance.getInfo.mockResolvedValue({ identityPubkey: KAT_IDENTITY, balanceSats: 60 });
    instance.emit({ type: 'claimedDeposits', claimedDeposits: [] });
    await settle();
    expect(wallet.state.balanceSats).toBe(60);

    instance.emit({ type: 'unclaimedDeposits', unclaimedDeposits: [{ txid: 'a', vout: 0, amountSats: 10 }] });
    instance.emit({ type: 'newDeposits', newDeposits: [{ txid: 'b', vout: 1, amountSats: BigInt(20) }] });
    instance.emit({ type: 'paymentPending', payment: sdkPayment({ id: 'p' }) });
    expect(deposits.mock.calls).toEqual([
      [[{ txid: 'a', vout: 0, amountSats: 10, claimable: true }]],
      [[{ txid: 'b', vout: 1, amountSats: 20, claimable: true }]],
    ]);
  });

  it('ignores a failed balance refresh', async () => {
    const { wallet, instance } = await ready();
    instance.getInfo.mockRejectedValue(new Error('offline'));
    instance.emit({ type: 'synced' });
    await settle();
    expect(wallet.state).toMatchObject({ status: 'ready', balanceSats: 1000 });
  });

  it('refreshes only while connected and drops a refresh that outlives its connection', async () => {
    const idle = setup();
    await expect(idle.wallet.refresh()).resolves.toBeUndefined();

    const { wallet, instance } = await ready();
    const info = deferred<{ identityPubkey: string; balanceSats: number }>();
    instance.getInfo.mockImplementationOnce(() => info.promise);
    const refreshing = wallet.refresh();
    await wallet.disconnect();
    info.resolve({ identityPubkey: KAT_IDENTITY, balanceSats: 99 });
    await refreshing;
    expect(wallet.state).toEqual({ status: 'idle', attempt: 0 });
  });

  it('keeps working when the reporter throws or is missing', async () => {
    const instance = fakeInstance();
    instance.updateUserSettings.mockRejectedValue(new Error('x'));
    const throwing = setup({
      instances: [instance],
      report: () => {
        throw new Error('reporter down');
      },
    });
    await throwing.wallet.connect(katKeys());
    expect(throwing.wallet.state.status).toBe('ready');

    const silent = setup({ instances: [fakeInstance()], report: undefined });
    silent.instance.updateUserSettings.mockRejectedValue(new Error('x'));
    await silent.wallet.connect(katKeys());
    expect(silent.wallet.state.status).toBe('ready');
  });
});

describe('SparkWallet send', () => {
  it('needs a connected wallet', async () => {
    const { wallet } = setup();
    await expect(wallet.send(sparkSend())).rejects.toMatchObject({ code: 'spark-not-connected' });
  });

  it('pays and does not announce the own payment again', async () => {
    const { wallet, instance } = await ready();
    const announced = jest.fn();
    wallet.on('payment', announced);
    instance.sendPayment.mockResolvedValue({ payment: sentPayment() });

    const outcome = await wallet.send(sparkSend(), { idempotencyKey: 'key-1' });
    expect(outcome).toEqual({
      outcome: 'paid',
      payment: expect.objectContaining({ id: 'sent-1', status: 'completed' }),
    });
    expect(instance.sendPayment).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'key-1' }));

    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    await settle();
    expect(announced).not.toHaveBeenCalled();
  });

  it.each([
    ['Insufficient funds', { outcome: 'insufficient' }, 'insufficient'],
    ['Lightning quote expired', { outcome: 'expired' }, 'expired'],
    [
      'Amount is below the minimum of 330 sats',
      { outcome: 'failed', error: 'below-minimum', minimumSats: 330 },
      'below-minimum',
    ],
    ['route not found', { outcome: 'failed', error: 'unknown' }, 'unknown'],
  ])('classifies the SDK error "%s"', async (message, expected, errorClass) => {
    const { wallet, instance, reports } = await ready();
    instance.sendPayment.mockRejectedValue(new Error(message));
    await expect(wallet.send(sparkSend())).resolves.toEqual(expected);
    expect(reports).toEqual([{ event: 'payment-failed', method: 'spark', errorClass }]);
    expectNoSecrets(reports, message);
  });

  it.each([['Insufficient funds'], ['Lightning quote expired'], ['Amount is below the minimum of 330 sats']])(
    'runs no late check for a send the SDK refused with "%s"',
    async (message) => {
      const { wallet, instance } = await ready();
      instance.sendPayment.mockRejectedValue(new Error(message));
      const events = record(wallet);
      await wallet.send(sparkSend());

      // A same-method, same-amount send of another device in the history is never taken for the refused send.
      const listed = instance.listPayments.mock.calls.length;
      instance.listPayments.mockResolvedValue({ payments: [sentPayment({ id: 'other-device' })] });
      await jest.advanceTimersByTimeAsync(SPARK_SEND_ANSWER_MAX_MS);
      expect(instance.listPayments).toHaveBeenCalledTimes(listed);
      expect(events).toEqual([]);

      // When the SDK announces that send, it is another payment and is announced as such, once.
      instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'other-device' }) });
      await settle();
      expect(events).toEqual(['payment:other-device:completed']);
    },
  );

  it('reports the method of every kind of send', async () => {
    const { wallet, instance, reports } = await ready();
    instance.sendPayment.mockRejectedValue(new Error('x'));
    instance.lnurlPay.mockRejectedValue(new Error('x'));
    await wallet.send(preparedFromResponse('lnbc1', bolt11PrepareResponse()));
    await wallet.send(preparedFromResponse('bc1q', onchainPrepareResponse()));
    await wallet.send({ kind: 'lnurl', amountSats: 5, feeSats: 0, response: {} as never });
    expect(reports.map((report) => (report as { method: string }).method)).toEqual(['bolt11', 'onchain', 'lnurl']);
  });

  it('treats a payment the SDK returns as failed as a failure', async () => {
    const { wallet, instance } = await ready();
    instance.sendPayment.mockResolvedValue({ payment: sentPayment({ status: 'failed' }) });
    await expect(wallet.send(sparkSend())).resolves.toEqual({ outcome: 'failed', error: 'unknown' });
  });

  it('never reports a same-amount send of another device as sent when the SDK returns failed', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    sending.resolve({ payment: sentPayment({ status: 'failed' }) });
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'unknown' });
    // The send is final: the same-amount payment is another device's and is announced as such, once.
    expect(events).toEqual(['payment:foreign:completed']);

    // No late check takes another same-amount send for this one.
    const listed = instance.listPayments.mock.calls.length;
    instance.listPayments.mockResolvedValue({
      payments: [sentPayment({ status: 'failed' }), sentPayment({ id: 'later' })],
    });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    expect(instance.listPayments).toHaveBeenCalledTimes(listed);
    expect(events).toEqual(['payment:foreign:completed']);
  });

  it('reports a pending send as pending, never as paid, and announces its completion once', async () => {
    const { wallet, instance } = await ready();
    const events = record(wallet);
    instance.sendPayment.mockResolvedValue({ payment: sentPayment({ status: 'pending' }) });

    await expect(wallet.send(sparkSend())).resolves.toEqual({
      outcome: 'pending',
      payment: expect.objectContaining({ id: 'sent-1', status: 'pending' }),
    });
    expect(events).toEqual([]);

    instance.getInfo.mockResolvedValue({ identityPubkey: KAT_IDENTITY, balanceSats: 400 });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ status: 'pending' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    instance.emit({ type: 'paymentFailed', payment: sentPayment({ status: 'failed' }) });
    await settle();
    expect(events).toEqual(['pendingCompleted:sent-1:completed']);
    expect(wallet.state.balanceSats).toBe(400);

    // A settled send is not read again.
    await jest.advanceTimersByTimeAsync(SPARK_PENDING_CHECK_MS);
    expect(instance.getPayment).not.toHaveBeenCalled();
  });

  it('announces a pending send that fails once as pendingFailed', async () => {
    const { wallet, instance } = await ready();
    const events = record(wallet);
    instance.sendPayment.mockResolvedValue({ payment: sentPayment({ status: 'pending' }) });

    await expect(wallet.send(sparkSend())).resolves.toMatchObject({ outcome: 'pending' });
    instance.emit({ type: 'paymentFailed', payment: sentPayment({ status: 'failed' }) });
    instance.emit({ type: 'paymentFailed', payment: sentPayment({ status: 'failed' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    expect(events).toEqual(['pendingFailed:sent-1:failed']);
  });

  it('reads a pending send again until it settles', async () => {
    const { wallet, instance } = await ready();
    const events = record(wallet);
    instance.sendPayment.mockResolvedValue({ payment: sentPayment({ status: 'pending' }) });
    instance.getPayment
      .mockResolvedValueOnce({ payment: sentPayment({ status: 'pending' }) })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ payment: sentPayment() });

    await wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_PENDING_CHECK_MS * 2);
    expect(events).toEqual([]);
    await jest.advanceTimersByTimeAsync(SPARK_PENDING_CHECK_MS);
    expect(events).toEqual(['pendingCompleted:sent-1:completed']);
    expect(instance.getPayment).toHaveBeenCalledWith({ paymentId: 'sent-1' });

    await jest.advanceTimersByTimeAsync(SPARK_PENDING_CHECK_MS * 2);
    expect(instance.getPayment).toHaveBeenCalledTimes(3);
  });

  it('stops reading a pending send after the last check, but still settles it by event', async () => {
    const { wallet, instance } = await ready();
    const events = record(wallet);
    instance.sendPayment.mockResolvedValue({ payment: sentPayment({ status: 'pending' }) });
    instance.getPayment.mockResolvedValue({ payment: sentPayment({ status: 'pending' }) });

    await wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_PENDING_CHECK_MS * (SPARK_PENDING_CHECKS + 2));
    expect(instance.getPayment).toHaveBeenCalledTimes(SPARK_PENDING_CHECKS);
    expect(events).toEqual([]);

    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    expect(events).toEqual(['pendingCompleted:sent-1:completed']);
  });

  it('stops following a pending send after a disconnect', async () => {
    const { wallet, instance } = await ready();
    const events = record(wallet);
    instance.sendPayment.mockResolvedValue({ payment: sentPayment({ status: 'pending' }) });

    await wallet.send(sparkSend());
    await wallet.disconnect();
    await jest.advanceTimersByTimeAsync(SPARK_PENDING_CHECK_MS * 2);
    expect(instance.getPayment).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('reads pending sends again on every sync after the regular reads have ended', async () => {
    const { wallet, instance } = await ready();
    const events = record(wallet);
    instance.sendPayment.mockResolvedValue({ payment: sentPayment({ status: 'pending' }) });
    instance.getPayment.mockResolvedValue({ payment: sentPayment({ status: 'pending' }) });

    await wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_PENDING_CHECK_MS * (SPARK_PENDING_CHECKS + 1));
    instance.emit({ type: 'synced' });
    await settle();
    expect(instance.getPayment).toHaveBeenCalledTimes(SPARK_PENDING_CHECKS + 1);
    expect(events).toEqual([]);

    instance.getPayment.mockResolvedValue({ payment: sentPayment() });
    instance.emit({ type: 'synced' });
    await settle();
    expect(events).toEqual(['pendingCompleted:sent-1:completed']);

    instance.emit({ type: 'synced' });
    await settle();
    expect(instance.getPayment).toHaveBeenCalledTimes(SPARK_PENDING_CHECKS + 2);
  });

  it('keeps following pending sends after a reconnect of the same identity', async () => {
    const first = fakeInstance();
    const second = fakeInstance();
    const { wallet } = await ready({ instances: [first, second] });
    const events = record(wallet);
    first.sendPayment
      .mockResolvedValueOnce({ payment: sentPayment({ id: 'sent-1', status: 'pending' }) })
      .mockResolvedValueOnce({ payment: sentPayment({ id: 'sent-2', status: 'pending' }) });
    await wallet.send(sparkSend());
    await wallet.send(sparkSend());

    // The history of the new connection holds both sends; they are still announced once they settle.
    second.listPayments.mockResolvedValue({
      payments: [sentPayment({ id: 'sent-1', status: 'pending' }), sentPayment({ id: 'sent-2', status: 'pending' })],
    });
    second.getPayment
      .mockResolvedValueOnce({ payment: sentPayment({ id: 'sent-1' }) })
      .mockResolvedValueOnce({ payment: sentPayment({ id: 'sent-2', status: 'pending' }) })
      .mockResolvedValueOnce({ payment: sentPayment({ id: 'sent-2', status: 'failed' }) });
    await wallet.disconnect();
    await wallet.connect(katKeys());
    await settle();
    expect(events).toEqual(['pendingCompleted:sent-1:completed']);
    expect(second.getPayment.mock.calls).toEqual([[{ paymentId: 'sent-1' }], [{ paymentId: 'sent-2' }]]);

    await jest.advanceTimersByTimeAsync(SPARK_PENDING_CHECK_MS);
    expect(events).toEqual(['pendingCompleted:sent-1:completed', 'pendingFailed:sent-2:failed']);
    // The reads of the closed connection have ended.
    expect(first.getPayment).not.toHaveBeenCalled();
  });

  it('follows a send that the SDK returns as pending while the wallet reconnects', async () => {
    const first = fakeInstance();
    const second = fakeInstance();
    const { wallet } = await ready({ instances: [first, second] });
    const events = record(wallet);
    const sending = deferred<{ payment: SdkPayment }>();
    first.sendPayment.mockImplementationOnce(() => sending.promise);
    second.getPayment.mockResolvedValue({ payment: sentPayment() });

    const outcome = wallet.send(sparkSend());
    const reconnecting = wallet.connect(katKeys());
    sending.resolve({ payment: sentPayment({ status: 'pending' }) });
    await expect(outcome).resolves.toMatchObject({ outcome: 'pending' });
    await reconnecting;
    await jest.advanceTimersByTimeAsync(SPARK_PENDING_CHECK_MS);
    expect(events).toEqual(['pendingCompleted:sent-1:completed']);
  });

  it('reads a send that completes after a disconnect again on the next connection and announces it', async () => {
    const first = fakeInstance();
    const second = fakeInstance();
    const { wallet } = await ready({ instances: [first, second] });
    const sending = deferred<{ payment: SdkPayment }>();
    first.sendPayment.mockImplementationOnce(() => sending.promise);
    second.getPayment.mockResolvedValue({ payment: sentPayment() });
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'timeout' });
    await wallet.disconnect();
    sending.resolve({ payment: sentPayment() });
    await settle();
    expect(events).toEqual([]);

    await wallet.connect(katKeys());
    await settle();
    expect(events).toEqual(['sentAnyway:sent-1:completed']);
  });

  it('does not carry pending sends over to another identity', async () => {
    const first = fakeInstance();
    const other = fakeInstance(OTHER_IDENTITY);
    const { wallet } = await ready({ instances: [first, other] });
    const events = record(wallet);
    const sending = deferred<{ payment: SdkPayment }>();
    first.sendPayment
      .mockResolvedValueOnce({ payment: sentPayment({ id: 'sent-1', status: 'pending' }) })
      .mockImplementationOnce(() => sending.promise);
    other.getPayment.mockResolvedValue({ payment: sentPayment() });

    await wallet.send(sparkSend());
    const outcome = wallet.send(sparkSend());
    await wallet.connect(otherKeys());
    expect(wallet.client().identityPublicKey).toBe(OTHER_IDENTITY);
    sending.resolve({ payment: sentPayment({ id: 'sent-2', status: 'pending' }) });
    await expect(outcome).resolves.toMatchObject({ outcome: 'pending' });

    await jest.advanceTimersByTimeAsync(SPARK_PENDING_CHECK_MS * 2);
    other.emit({ type: 'synced' });
    await settle();
    expect(other.getPayment).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it.each([
    ['answers', false],
    ['fails', true],
  ])('never announces a payment held for a send on another identity when the call %s', async (_, fails) => {
    const first = fakeInstance();
    const other = fakeInstance(OTHER_IDENTITY);
    const { wallet } = await ready({ instances: [first, other] });
    const events = record(wallet);
    const sending = deferred<{ payment: SdkPayment }>();
    first.sendPayment.mockImplementationOnce(() => sending.promise);

    const outcome = wallet.send(sparkSend());
    // A same-amount payment of the first wallet arrives while its send is in flight and is held for the send.
    first.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'x' }) });
    await wallet.connect(otherKeys());
    expect(wallet.client().identityPublicKey).toBe(OTHER_IDENTITY);

    if (fails) sending.reject(new Error('Failed to fetch'));
    else sending.resolve({ payment: sentPayment() });
    await outcome;
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual([]);
  });

  it('follows a send that turns up pending after the timeout and announces its completion once', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'timeout' });

    sending.resolve({ payment: sentPayment({ status: 'pending' }) });
    instance.listPayments.mockResolvedValue({ payments: [sentPayment({ status: 'pending' })] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual([]);

    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    expect(events).toEqual(['sentAnyway:sent-1:completed']);
  });

  it('announces nothing for a send that turns up pending after the timeout and then fails', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await outcome;
    sending.resolve({ payment: sentPayment({ status: 'pending' }) });
    await settle();
    instance.emit({ type: 'paymentFailed', payment: sentPayment({ status: 'failed' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    expect(events).toEqual([]);
  });

  it('does not follow a send that turns up pending after a disconnect', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await outcome;
    await wallet.disconnect();
    sending.resolve({ payment: sentPayment({ status: 'pending' }) });
    await jest.advanceTimersByTimeAsync(SPARK_PENDING_CHECK_MS * 2);
    expect(instance.getPayment).not.toHaveBeenCalled();
  });

  it('announces a timed-out send matched by amount as sentAnyway once the history shows it', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'timeout' });
    // A match by method and amount only may be another device's send: the late check decides.
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    expect(events).toEqual([]);

    instance.listPayments.mockResolvedValue({ payments: [sentPayment()] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual(['sentAnyway:sent-1:completed']);

    // The send is resolved: neither the SDK answer nor another event announces it again.
    sending.resolve({ payment: sentPayment() });
    await settle();
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    expect(events).toEqual(['sentAnyway:sent-1:completed']);
  });

  it('announces a timed-out BOLT11 send at once when an event matches its invoice', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(preparedFromResponse('lnbc1target', bolt11PrepareResponse()));
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'timeout' });
    instance.emit({ type: 'paymentSucceeded', payment: lightningSent('sent-1', 'lnbc1target') });
    expect(events).toEqual(['sentAnyway:sent-1:completed']);

    sending.resolve({ payment: lightningSent('sent-1', 'lnbc1target') });
    instance.listPayments.mockClear();
    instance.listPayments.mockResolvedValue({ payments: [lightningSent('other', 'lnbc1target')] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(instance.listPayments).not.toHaveBeenCalled();
    expect(events).toEqual(['sentAnyway:sent-1:completed']);
  });

  it('never announces a payment as sentAnyway that was announced before', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await outcome;
    // Dated before the send, so it cannot be this send and is announced as another device's.
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ timestamp: NOW / 1000 - 60 }) });
    expect(events).toEqual(['payment:sent-1:completed']);

    sending.resolve({ payment: sentPayment() });
    instance.listPayments.mockResolvedValue({ payments: [sentPayment({ id: 'later' })] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual(['payment:sent-1:completed']);
  });

  it('does not follow a send already announced as sentAnyway that the SDK then returns as pending', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    instance.getPayment.mockResolvedValue({ payment: sentPayment() });
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await outcome;
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    instance.listPayments.mockResolvedValue({ payments: [sentPayment()] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual(['sentAnyway:sent-1:completed']);

    sending.resolve({ payment: sentPayment({ status: 'pending' }) });
    await jest.advanceTimersByTimeAsync(SPARK_PENDING_CHECK_MS * 2);
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    instance.emit({ type: 'synced' });
    await settle();

    expect(instance.getPayment).not.toHaveBeenCalled();
    expect(events).toEqual(['sentAnyway:sent-1:completed']);
  });

  it('announces nothing for a timed-out send whose failure event arrives later', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await outcome;
    instance.emit({ type: 'paymentFailed', payment: sentPayment({ status: 'failed' }) });
    instance.listPayments.mockResolvedValue({ payments: [sentPayment()] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual([]);
  });

  it('reports a send as paid whose completion event arrives before the SDK answers', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    expect(events).toEqual([]);
    sending.resolve({ payment: sentPayment() });
    await expect(outcome).resolves.toEqual({
      outcome: 'paid',
      payment: expect.objectContaining({ id: 'sent-1', status: 'completed' }),
    });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    expect(events).toEqual([]);
  });

  it('reports a send as paid whose completion event came first, even if the SDK returns it pending', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ status: 'pending' }) });
    sending.resolve({ payment: sentPayment({ status: 'pending' }) });
    await expect(outcome).resolves.toEqual({
      outcome: 'paid',
      payment: expect.objectContaining({ id: 'sent-1', status: 'completed' }),
    });
    await jest.advanceTimersByTimeAsync(SPARK_PENDING_CHECK_MS * 2);
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    expect(instance.getPayment).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('reports a send as failed whose failure event came first, even if the SDK returns it pending', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    instance.emit({ type: 'paymentFailed', payment: sentPayment({ status: 'failed' }) });
    sending.resolve({ payment: sentPayment({ status: 'pending' }) });
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'unknown' });
    expect(events).toEqual([]);

    // The failure is final: a later same-amount send is not taken for this one.
    instance.listPayments.mockResolvedValue({ payments: [sentPayment({ id: 'foreign' })] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual([]);
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    expect(events).toEqual(['payment:foreign:completed']);
  });

  it('reports a BOLT11 send as paid whose completion event arrived before it timed out', async () => {
    const { wallet, instance, reports } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(preparedFromResponse('lnbc1target', bolt11PrepareResponse()));
    // A foreign Lightning send with another invoice is not this one.
    instance.emit({ type: 'paymentSucceeded', payment: lightningSent('foreign', 'lnbc1other') });
    instance.emit({ type: 'paymentSucceeded', payment: lightningSent('sent-1', 'lnbc1target') });
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await expect(outcome).resolves.toEqual({
      outcome: 'paid',
      payment: expect.objectContaining({ id: 'sent-1', status: 'completed' }),
    });

    sending.resolve({ payment: lightningSent('sent-1', 'lnbc1target') });
    instance.listPayments.mockResolvedValue({ payments: [lightningSent('sent-1', 'lnbc1target')] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual(['payment:foreign:completed']);
    expect(reports).toEqual([]);
  });

  it('announces a send of another device, but not a payment several own sends could be', async () => {
    const { wallet, instance } = await ready();
    const first = deferred<{ payment: SdkPayment }>();
    const second = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    const events = record(wallet);

    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'elsewhere' }) });
    const outcomes = Promise.all([wallet.send(sparkSend()), wallet.send(sparkSend())]);
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'other-amount', amount: 999 }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'a' }) });
    first.resolve({ payment: sentPayment({ id: 'a' }) });
    second.resolve({ payment: sentPayment({ id: 'b' }) });

    await expect(outcomes).resolves.toEqual([
      { outcome: 'paid', payment: expect.objectContaining({ id: 'a' }) },
      { outcome: 'paid', payment: expect.objectContaining({ id: 'b' }) },
    ]);
    expect(events).toEqual(['payment:elsewhere:completed', 'payment:other-amount:completed']);

    // A same-amount send of another device while exactly one own send runs is announced once it has answered.
    const third = deferred<{ payment: SdkPayment }>();
    const fourth = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => third.promise).mockImplementationOnce(() => fourth.promise);
    const paid = wallet.send(sparkSend());
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    expect(events).toEqual(['payment:elsewhere:completed', 'payment:other-amount:completed']);
    third.resolve({ payment: sentPayment({ id: 'c' }) });
    await expect(paid).resolves.toEqual({ outcome: 'paid', payment: expect.objectContaining({ id: 'c' }) });

    const pending = wallet.send(sparkSend());
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign-2' }) });
    fourth.resolve({ payment: sentPayment({ id: 'd', status: 'pending' }) });
    await expect(pending).resolves.toMatchObject({ outcome: 'pending' });

    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign-2' }) });
    expect(events).toEqual([
      'payment:elsewhere:completed',
      'payment:other-amount:completed',
      'payment:foreign:completed',
      'payment:foreign-2:completed',
    ]);
  });

  it('never reports a same-amount send of another device as paid when the own send is refused', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    sending.reject(new Error('Insufficient funds'));
    await expect(outcome).resolves.toEqual({ outcome: 'insufficient' });
    // Nothing was sent: the payment is another device's and is announced as such, once.
    expect(events).toEqual(['payment:foreign:completed']);
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    expect(events).toEqual(['payment:foreign:completed']);
  });

  it('never reports a same-amount send of another device as paid after a network error', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    instance.emit({ type: 'paymentFailed', payment: sentPayment({ id: 'foreign-failed', status: 'failed' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    sending.reject(new Error('Failed to fetch'));
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'network' });
    expect(events).toEqual([]);

    // The late check decides whether the payment is this send.
    instance.listPayments.mockResolvedValue({
      payments: [sentPayment({ id: 'foreign-failed', status: 'failed' }), sentPayment({ id: 'foreign' })],
    });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual(['sentAnyway:foreign:completed']);
  });

  it('reports a send as paid whose payment hash completed before its call failed', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const response = bolt11PrepareResponse();
    (response.paymentMethod as { invoiceDetails: unknown }).invoiceDetails = { paymentHash: 'target-hash' };
    const outcome = wallet.send(preparedFromResponse('lnbc1target', response));
    instance.emit({ type: 'paymentSucceeded', payment: lightningSent('sent-1', 'lnbc1renamed', 'target-hash') });
    sending.reject(new Error('Failed to fetch'));
    await expect(outcome).resolves.toEqual({
      outcome: 'paid',
      payment: expect.objectContaining({ id: 'sent-1', status: 'completed' }),
    });
    expect(events).toEqual([]);
  });

  it('reports a send as failed whose exact match failed before its call failed', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(preparedFromResponse('lnbc1target', bolt11PrepareResponse()));
    instance.emit({ type: 'paymentFailed', payment: lightningSent('sent-1', 'lnbc1target') });
    sending.reject(new Error('route not found'));
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'unknown' });

    // The failure is final: no late check runs for it.
    instance.listPayments.mockClear();
    instance.listPayments.mockResolvedValue({ payments: [lightningSent('other-device', 'lnbc1target')] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(instance.listPayments).not.toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }));
    expect(events).toEqual([]);

    // A later payment of the same invoice (e.g. by another device with the same seed) is not this send.
    instance.emit({ type: 'paymentSucceeded', payment: lightningSent('other-device', 'lnbc1target') });
    expect(events).toEqual(['payment:other-device:completed']);
  });

  it('takes no payment for a send reported as failed once its exact match fails', async () => {
    const { wallet, instance } = await ready();
    instance.sendPayment.mockRejectedValueOnce(new Error('Failed to fetch'));
    const events = record(wallet);

    const outcome = wallet.send(preparedFromResponse('lnbc1target', bolt11PrepareResponse()));
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'network' });
    // The SDK announces the send as failed after it was reported as failed: that failure is final.
    instance.emit({ type: 'paymentFailed', payment: lightningSent('sent-1', 'lnbc1target') });
    expect(events).toEqual([]);

    // No late check runs, so a payment of the same invoice in the history is not taken for this send.
    instance.listPayments.mockClear();
    instance.listPayments.mockResolvedValue({ payments: [lightningSent('other-device', 'lnbc1target')] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(instance.listPayments).not.toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }));
    expect(events).toEqual([]);

    // A later payment of the same invoice (e.g. by another device with the same seed) is not this send.
    instance.emit({ type: 'paymentSucceeded', payment: lightningSent('other-device', 'lnbc1target') });
    expect(events).toEqual(['payment:other-device:completed']);
  });

  it('takes a payment a failed send and a send in flight could be once the other returns its own', async () => {
    const { wallet, instance } = await ready();
    const second = deferred<{ payment: SdkPayment }>();
    instance.sendPayment
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockImplementationOnce(() => second.promise);
    const events = record(wallet);

    await expect(wallet.send(sparkSend())).resolves.toEqual({ outcome: 'failed', error: 'network' });
    const inFlight = wallet.send(sparkSend());
    // Both sends could be this payment: neither takes it yet.
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'x' }) });
    expect(events).toEqual([]);

    second.resolve({ payment: sentPayment({ id: 'y' }) });
    await expect(inFlight).resolves.toEqual({ outcome: 'paid', payment: expect.objectContaining({ id: 'y' }) });
    expect(events).toEqual([]);

    // Only the failed send can be the payment now, and the history shows it unambiguously.
    instance.listPayments.mockResolvedValue({ payments: [sentPayment({ id: 'x' }), sentPayment({ id: 'y' })] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual(['sentAnyway:x:completed']);
  });

  it('takes no payment for a failed send that a send in flight could still be', async () => {
    const { wallet, instance } = await ready();
    const second = deferred<{ payment: SdkPayment }>();
    instance.sendPayment
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockImplementationOnce(() => second.promise);
    const events = record(wallet);

    await wallet.send(sparkSend());
    const inFlight = wallet.send(sparkSend());
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'x' }) });

    // The late check runs while the other send is in flight: the payment may be that send's.
    instance.listPayments.mockResolvedValue({ payments: [sentPayment({ id: 'x' })] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual([]);

    // The other send returns its own payment: no send is left that the payment could be.
    second.resolve({ payment: sentPayment({ id: 'y' }) });
    await expect(inFlight).resolves.toEqual({ outcome: 'paid', payment: expect.objectContaining({ id: 'y' }) });
    expect(events).toEqual(['payment:x:completed']);
  });

  it('announces a payment that several sends could be once each of them returned another', async () => {
    const { wallet, instance } = await ready();
    const first = deferred<{ payment: SdkPayment }>();
    const second = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    const events = record(wallet);

    const outcomes = Promise.all([wallet.send(sparkSend()), wallet.send(sparkSend())]);
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    first.resolve({ payment: sentPayment({ id: 'a' }) });
    second.resolve({ payment: sentPayment({ id: 'b' }) });
    await outcomes;
    expect(events).toEqual(['payment:foreign:completed']);

    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    expect(events).toEqual(['payment:foreign:completed']);
  });

  it('does not look for a late send after an invalid request', async () => {
    const { wallet, instance } = await ready();
    instance.sendPayment.mockResolvedValue({ payment: sentPayment({ method: 'token', details: undefined }) });
    await expect(wallet.send(sparkSend())).resolves.toEqual({ outcome: 'failed', error: 'invalid' });
    instance.listPayments.mockClear();
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(instance.listPayments).not.toHaveBeenCalled();
  });

  it('times out, then announces a send that completes late exactly once', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const sentAnyway = jest.fn();
    wallet.on('sentAnyway', sentAnyway);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'timeout' });

    sending.resolve({ payment: sentPayment() });
    await settle();
    expect(sentAnyway).toHaveBeenCalledTimes(1);
    expect(sentAnyway.mock.calls[0][0]).toMatchObject({ id: 'sent-1' });

    // The send is resolved: no late check runs for it.
    instance.listPayments.mockResolvedValue({ payments: [sentPayment()] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(instance.listPayments).not.toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }));
    expect(sentAnyway).toHaveBeenCalledTimes(1);
  });

  it('announces a send that completes late once, and a same-amount foreign send as a payment', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'timeout' });
    // Held while the send is open: it may be this send or another device's.
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    expect(events).toEqual([]);

    // The SDK names the payment of this send: the held one is another device's.
    sending.resolve({ payment: sentPayment() });
    await settle();
    expect(events).toEqual(['sentAnyway:sent-1:completed', 'payment:foreign:completed']);

    // Neither later events nor the history make another same-amount send this one.
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign-2' }) });
    instance.listPayments.mockResolvedValue({
      payments: [sentPayment(), sentPayment({ id: 'foreign' }), sentPayment({ id: 'history-only' })],
    });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(instance.listPayments).not.toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }));
    expect(events).toEqual(['sentAnyway:sent-1:completed', 'payment:foreign:completed', 'payment:foreign-2:completed']);
  });

  it('announces no send that fails late as sent, and a same-amount foreign send as a payment', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await outcome;
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    expect(events).toEqual([]);

    // The SDK returns the send as failed: it is final, and the held payment is another device's.
    sending.resolve({ payment: sentPayment({ status: 'failed' }) });
    await settle();
    expect(events).toEqual(['payment:foreign:completed']);

    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign-2' }) });
    instance.listPayments.mockResolvedValue({
      payments: [
        sentPayment({ status: 'failed' }),
        sentPayment({ id: 'foreign' }),
        sentPayment({ id: 'history-only' }),
      ],
    });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(instance.listPayments).not.toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }));
    expect(events).toEqual(['payment:foreign:completed', 'payment:foreign-2:completed']);
  });

  it('announces no same-amount event of a failed send at once, and each as a payment when ambiguous', async () => {
    const { wallet, instance } = await ready();
    instance.sendPayment.mockRejectedValue(new Error('Failed to fetch'));
    const events = record(wallet);

    await expect(wallet.send(sparkSend())).resolves.toEqual({ outcome: 'failed', error: 'network' });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'a' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'a' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'b' }) });
    expect(events).toEqual([]);

    // Neither is taken for the send; once it is released, each held payment is announced once as a payment.
    instance.listPayments.mockResolvedValue({ payments: [sentPayment({ id: 'a' }), sentPayment({ id: 'b' })] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual(['payment:a:completed', 'payment:b:completed']);

    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'a' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'b' }) });
    expect(events).toEqual(['payment:a:completed', 'payment:b:completed']);
  });

  it('announces a same-amount payment held after the late check once the timed-out call fails', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'timeout' });
    // The late check finds nothing; then the payment arrives while the SDK call is still open and is held.
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'x' }) });
    expect(events).toEqual([]);

    // The SDK call fails: the late check runs once more and takes the held payment.
    instance.listPayments.mockClear();
    instance.listPayments.mockResolvedValue({ payments: [sentPayment({ id: 'x' })] });
    sending.reject(new Error('Failed to fetch'));
    await settle();
    expect(instance.listPayments).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['sentAnyway:x:completed']);

    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'x' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'y' }) });
    expect(events).toEqual(['sentAnyway:x:completed', 'payment:y:completed']);
  });

  it('announces a same-amount payment held after the late check of a send the SDK never answers', async () => {
    const { wallet, instance } = await ready();
    instance.sendPayment.mockImplementationOnce(() => new Promise<never>(() => undefined));
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'timeout' });
    // The late check finds nothing; then the payment arrives and is held while the SDK call is still open.
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'x' }) });
    expect(events).toEqual([]);

    // The SDK never answers: once the wait for it ends, the late check runs once more and takes the held payment.
    instance.listPayments.mockClear();
    instance.listPayments.mockResolvedValue({ payments: [sentPayment({ id: 'x' })] });
    const untilWaitEnds = SPARK_SEND_ANSWER_MAX_MS - SPARK_SEND_TIMEOUT_MS - SPARK_LATE_SENT_CHECK_MS;
    await jest.advanceTimersByTimeAsync(untilWaitEnds - 1);
    expect(instance.listPayments).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(instance.listPayments).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['sentAnyway:x:completed']);

    // The send has left `outgoing`: a later same-amount send is another device's and is announced at once.
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'x' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'y' }) });
    expect(events).toEqual(['sentAnyway:x:completed', 'payment:y:completed']);
  });

  it('releases a send the SDK does not answer in time, and still announces its late answer once', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'timeout' });
    await jest.advanceTimersByTimeAsync(SPARK_SEND_ANSWER_MAX_MS - SPARK_SEND_TIMEOUT_MS);

    // Released: a same-amount send of another device is no longer held for this send.
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'foreign' }) });
    expect(events).toEqual(['payment:foreign:completed']);

    // The SDK answers after all: its payment is this send's.
    instance.listPayments.mockClear();
    sending.resolve({ payment: sentPayment() });
    await settle();
    expect(events).toEqual(['payment:foreign:completed', 'sentAnyway:sent-1:completed']);
    expect(instance.listPayments).not.toHaveBeenCalled();

    instance.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    await jest.advanceTimersByTimeAsync(SPARK_SEND_ANSWER_MAX_MS);
    expect(events).toEqual(['payment:foreign:completed', 'sentAnyway:sent-1:completed']);
  });

  it('announces a same-amount payment held after a network error when the history cannot be read', async () => {
    const { wallet, instance } = await ready();
    instance.sendPayment.mockRejectedValueOnce(new Error('Failed to fetch'));
    const events = record(wallet);

    await expect(wallet.send(sparkSend())).resolves.toEqual({ outcome: 'failed', error: 'network' });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'x' }) });
    expect(events).toEqual([]);

    // Neither the late check nor its one repetition can read the history: the held payment is the one candidate.
    instance.listPayments.mockClear();
    instance.listPayments.mockRejectedValue(new Error('offline'));
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(instance.listPayments).toHaveBeenCalledTimes(2);
    expect(events).toEqual(['sentAnyway:x:completed']);

    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'x' }) });
    expect(events).toEqual(['sentAnyway:x:completed']);
  });

  it('announces a held same-amount payment as a payment when the history shows several candidates', async () => {
    const { wallet, instance } = await ready();
    instance.sendPayment.mockRejectedValueOnce(new Error('Failed to fetch'));
    const events = record(wallet);

    await expect(wallet.send(sparkSend())).resolves.toEqual({ outcome: 'failed', error: 'network' });
    // Another device with the same seed completes a send of the same amount: it is held for this send.
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'x' }) });
    expect(events).toEqual([]);

    // The history shows this send's own payment still pending next to it: two candidates, so neither is taken, and
    // the held payment is not announced as sentAnyway on release either.
    instance.listPayments.mockResolvedValue({
      payments: [sentPayment({ id: 'p', status: 'pending' }), sentPayment({ id: 'x' })],
    });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual(['payment:x:completed']);

    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'x' }) });
    expect(events).toEqual(['payment:x:completed']);
  });

  it('takes a same-amount event of a failed send only through an unambiguous history, once', async () => {
    const { wallet, instance } = await ready();
    instance.sendPayment.mockRejectedValue(new Error('Failed to fetch'));
    const events = record(wallet);

    await wallet.send(sparkSend());
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'a' }) });
    expect(events).toEqual([]);

    instance.listPayments.mockResolvedValue({ payments: [sentPayment({ id: 'a' })] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual(['sentAnyway:a:completed']);

    // The send is resolved: a second same-amount send is another device's.
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'a' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'b' }) });
    expect(events).toEqual(['sentAnyway:a:completed', 'payment:b:completed']);
  });

  it('announces nothing for a timed-out send that fails late', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const sentAnyway = jest.fn();
    wallet.on('sentAnyway', sentAnyway);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await outcome;
    sending.reject(new Error('failed'));
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(sentAnyway).not.toHaveBeenCalled();
  });

  it('announces nothing for a send that completes as failed late', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const sentAnyway = jest.fn();
    wallet.on('sentAnyway', sentAnyway);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await outcome;
    sending.resolve({ payment: sentPayment({ status: 'failed' }) });
    await settle();
    expect(sentAnyway).not.toHaveBeenCalled();
  });

  it('finds a failed send in the history later, never a received, failed, foreign or known payment', async () => {
    const instance = fakeInstance();
    instance.listPayments.mockResolvedValueOnce({ payments: [sentPayment({ id: 'known' })] });
    const { wallet } = await ready({ instances: [instance] });
    instance.sendPayment.mockRejectedValue(new Error('connection reset'));
    const events = record(wallet);

    await expect(wallet.send(sparkSend())).resolves.toEqual({ outcome: 'failed', error: 'network' });
    instance.listPayments.mockResolvedValue({
      payments: [
        sentPayment({ id: 'received', paymentType: 'receive' }),
        sentPayment({ id: 'failed', status: 'failed' }),
        sentPayment({ id: 'other-amount', amount: 501 }),
        sentPayment({ id: 'older', timestamp: NOW / 1000 - 60 }),
        sentPayment({ id: 'lightning', method: 'lightning', details: undefined }),
        sentPayment({ id: 'known' }),
        sentPayment({ id: 'match' }),
      ],
    });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual(['sentAnyway:match:completed']);

    // A later check never announces the same payment again.
    await wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual(['sentAnyway:match:completed']);
  });

  it('takes no history entry when several could be the send', async () => {
    const { wallet, instance } = await ready();
    instance.sendPayment.mockRejectedValue(new Error('x'));
    const events = record(wallet);

    await wallet.send(sparkSend());
    instance.listPayments.mockResolvedValue({ payments: [sentPayment({ id: 'a' }), sentPayment({ id: 'b' })] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual([]);
  });

  it('does not announce a pending history entry, but follows it until it completes', async () => {
    const { wallet, instance } = await ready();
    instance.sendPayment.mockRejectedValue(new Error('x'));
    const events = record(wallet);

    await wallet.send(sparkSend());
    instance.listPayments.mockResolvedValue({ payments: [sentPayment({ id: 'match', status: 'pending' })] });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual([]);

    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'match' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sentPayment({ id: 'match' }) });
    expect(events).toEqual(['sentAnyway:match:completed']);
  });

  it('matches a BOLT11 send by its invoice', async () => {
    const { wallet, instance } = await ready();
    instance.sendPayment.mockRejectedValue(new Error('x'));
    const sentAnyway = jest.fn();
    wallet.on('sentAnyway', sentAnyway);

    await wallet.send(preparedFromResponse('lnbc1target', bolt11PrepareResponse()));
    const lightning = (id: string, invoice: string) =>
      sentPayment({
        id,
        method: 'lightning',
        details: { type: 'lightning', invoice, htlcDetails: { paymentHash: 'h' } },
      });
    instance.listPayments.mockResolvedValue({
      payments: [lightning('other', 'lnbc1other'), lightning('hit', 'lnbc1target')],
    });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(sentAnyway.mock.calls.map(([payment]) => payment.id)).toEqual(['hit']);
  });

  it('matches BOLT11 and LNURL sends by the payment hash of their invoice', async () => {
    const { wallet, instance } = await ready();
    instance.sendPayment.mockRejectedValue(new Error('x'));
    instance.lnurlPay.mockRejectedValue(new Error('x'));
    const events = record(wallet);

    const response = bolt11PrepareResponse();
    (response.paymentMethod as { invoiceDetails: unknown }).invoiceDetails = { paymentHash: 'bolt11-hash' };
    await wallet.send(preparedFromResponse('lnbc1target', response));
    await wallet.send({
      kind: 'lnurl',
      amountSats: 77,
      feeSats: 1,
      response: { invoiceDetails: { paymentHash: 'lnurl-hash' } } as never,
    });
    instance.listPayments.mockResolvedValue({
      payments: [
        lightningSent('foreign', 'lnbc1other', 'other-hash'),
        // Same method and amount as the LNURL send, but another invoice.
        sentPayment({ id: 'same-amount', method: 'lightning', amount: 77, details: undefined }),
        lightningSent('bolt11-hit', 'lnbc1renamed', 'bolt11-hash'),
        lightningSent('lnurl-hit', 'lnbc1lnurl', 'lnurl-hash'),
      ],
    });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events.sort()).toEqual(['sentAnyway:bolt11-hit:completed', 'sentAnyway:lnurl-hit:completed']);
  });

  it('matches on-chain and LNURL sends by method and amount', async () => {
    const { wallet, instance } = await ready();
    instance.sendPayment.mockRejectedValue(new Error('x'));
    instance.lnurlPay.mockRejectedValue(new Error('x'));
    const sentAnyway = jest.fn();
    wallet.on('sentAnyway', sentAnyway);

    await wallet.send(preparedFromResponse('bc1q', onchainPrepareResponse(20_000)));
    await wallet.send({ kind: 'lnurl', amountSats: 77, feeSats: 1, response: {} as never });
    instance.listPayments.mockResolvedValue({
      payments: [
        sentPayment({ id: 'withdraw', method: 'withdraw', amount: 20_000, details: { type: 'withdraw', txId: 't' } }),
        sentPayment({ id: 'lnurl', method: 'lightning', amount: 77, details: undefined }),
      ],
    });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(sentAnyway.mock.calls.map(([payment]) => payment.id).sort()).toEqual(['lnurl', 'withdraw']);
  });

  it('finds nothing when the history has no match or cannot be read', async () => {
    const { wallet, instance } = await ready();
    instance.sendPayment.mockRejectedValue(new Error('x'));
    const sentAnyway = jest.fn();
    wallet.on('sentAnyway', sentAnyway);

    await wallet.send(sparkSend());
    await wallet.send(sparkSend());
    instance.listPayments.mockResolvedValueOnce({ payments: [] }).mockRejectedValueOnce(new Error('offline'));
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(sentAnyway).not.toHaveBeenCalled();
  });

  it('stops looking after a disconnect', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const sentAnyway = jest.fn();
    wallet.on('sentAnyway', sentAnyway);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await outcome;
    await wallet.disconnect();
    instance.listPayments.mockClear();

    sending.resolve({ payment: sentPayment() });
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(sentAnyway).not.toHaveBeenCalled();
    expect(instance.listPayments).not.toHaveBeenCalled();
  });

  it('looks on the next connection of the same identity after a reconnect', async () => {
    const first = fakeInstance();
    const second = fakeInstance();
    const { wallet } = await ready({ instances: [first, second] });
    first.sendPayment.mockRejectedValue(new Error('x'));
    const events = record(wallet);
    await wallet.send(sparkSend());

    // The send is in the history of the new connection: it is not counted as held at connect.
    second.listPayments.mockResolvedValue({ payments: [sentPayment()] });
    await wallet.connect(katKeys());
    expect(events).toEqual([]);
    first.listPayments.mockClear();
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(first.listPayments).not.toHaveBeenCalled();
    expect(events).toEqual(['sentAnyway:sent-1:completed']);
  });
});

describe('SparkWallet across connections', () => {
  it('never lets a superseded attempt mark payments as known', async () => {
    const first = fakeInstance();
    const second = fakeInstance();
    const history = deferred<{ payments: SdkPayment[] }>();
    first.listPayments.mockImplementationOnce(() => history.promise);
    const { wallet } = setup({ instances: [first, second] });
    const events = record(wallet);

    const superseded = wallet.connect(katKeys());
    await settle();
    await wallet.connect(katKeys());
    expect(wallet.state.status).toBe('ready');
    history.resolve({ payments: [sdkPayment({ id: 'in-1' })] });
    await superseded;
    expect(first.disconnect).toHaveBeenCalled();

    second.emit({ type: 'paymentSucceeded', payment: sdkPayment({ id: 'in-1' }) });
    expect(events).toEqual(['payment:in-1:completed']);
  });

  it('announces a payment that was pending at connect once it completes', async () => {
    const instance = fakeInstance();
    instance.listPayments.mockResolvedValue({
      payments: [sdkPayment({ id: 'in-flight', status: 'pending' }), sdkPayment({ id: 'done' })],
    });
    const { wallet } = await ready({ instances: [instance] });
    const events = record(wallet);

    instance.emit({ type: 'paymentSucceeded', payment: sdkPayment({ id: 'done' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sdkPayment({ id: 'in-flight' }) });
    instance.emit({ type: 'paymentSucceeded', payment: sdkPayment({ id: 'in-flight' }) });
    expect(events).toEqual(['payment:in-flight:completed']);
  });

  it('looks for a failed send whose late check came due while locked once the same identity connects', async () => {
    const first = fakeInstance();
    const second = fakeInstance();
    const { wallet } = await ready({ instances: [first, second] });
    const events = record(wallet);
    first.sendPayment
      .mockResolvedValueOnce({ payment: sentPayment({ id: 'paid-1' }) })
      .mockRejectedValueOnce(new Error('Failed to fetch'));
    await expect(wallet.send(sparkSend())).resolves.toMatchObject({ outcome: 'paid' });
    await expect(wallet.send(sparkSend())).resolves.toEqual({ outcome: 'failed', error: 'network' });

    await wallet.disconnect();
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(first.listPayments).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);

    // The own paid send stays known across the reconnect; only the failed send's payment is a candidate.
    second.listPayments.mockResolvedValue({
      payments: [
        sentPayment({ id: 'received', paymentType: 'receive' }),
        sentPayment({ id: 'lost', status: 'failed' }),
        sentPayment({ id: 'other-amount', amount: 501 }),
        sentPayment({ id: 'paid-1' }),
        sentPayment({ id: 'sent-2' }),
      ],
    });
    await wallet.connect(katKeys());
    await settle();
    expect(events).toEqual(['sentAnyway:sent-2:completed']);

    for (const id of ['received', 'lost', 'other-amount', 'paid-1', 'sent-2']) {
      second.emit({ type: 'paymentSucceeded', payment: sentPayment({ id }) });
    }
    expect(events).toEqual(['sentAnyway:sent-2:completed']);
  });

  it('checks a timed-out send again on the next connection when its late check ran before the lock', async () => {
    const first = fakeInstance();
    const second = fakeInstance();
    const { wallet } = await ready({ instances: [first, second] });
    first.sendPayment.mockImplementationOnce(() => new Promise<never>(() => undefined));
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'timeout' });
    // The late check finds nothing; the wallet locks while the SDK call is still open.
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    await wallet.disconnect();

    second.listPayments.mockResolvedValue({ payments: [sentPayment()] });
    await wallet.connect(katKeys());
    await settle();
    expect(events).toEqual(['sentAnyway:sent-1:completed']);
  });

  it('keeps a send open that settles while locked, and checks it on the next connection', async () => {
    const first = fakeInstance();
    const second = fakeInstance();
    const { wallet } = await ready({ instances: [first, second] });
    const sending = deferred<{ payment: SdkPayment }>();
    first.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS + SPARK_LATE_SENT_CHECK_MS);
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'timeout' });
    // Closing the SDK makes the open call fail: the send is not released while the wallet is locked.
    await wallet.disconnect();
    sending.reject(new Error('disconnected'));
    await settle();

    second.listPayments.mockResolvedValue({ payments: [sentPayment()] });
    await wallet.connect(katKeys());
    await settle();
    expect(events).toEqual(['sentAnyway:sent-1:completed']);
    second.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    expect(events).toEqual(['sentAnyway:sent-1:completed']);
  });

  it('takes a same-amount payment held while sending for a send that fails while locked', async () => {
    const first = fakeInstance();
    const second = fakeInstance();
    const { wallet } = await ready({ instances: [first, second] });
    const sending = deferred<{ payment: SdkPayment }>();
    first.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(sparkSend());
    first.emit({ type: 'paymentSucceeded', payment: sentPayment() });
    await wallet.disconnect();
    sending.reject(new Error('Failed to fetch'));
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'network' });
    expect(events).toEqual([]);

    second.listPayments.mockResolvedValue({ payments: [sentPayment()] });
    await wallet.connect(katKeys());
    await jest.advanceTimersByTimeAsync(SPARK_LATE_SENT_CHECK_MS);
    expect(events).toEqual(['sentAnyway:sent-1:completed']);
  });

  it('takes the payment of a released, unanswered BOLT11 send from the history of the next connection', async () => {
    const first = fakeInstance();
    const second = fakeInstance();
    const { wallet } = await ready({ instances: [first, second] });
    first.sendPayment.mockImplementationOnce(() => new Promise<never>(() => undefined));
    const events = record(wallet);

    const outcome = wallet.send(preparedFromResponse('lnbc1target', bolt11PrepareResponse()));
    await jest.advanceTimersByTimeAsync(SPARK_SEND_ANSWER_MAX_MS);
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'timeout' });
    await wallet.disconnect();

    second.listPayments.mockResolvedValue({
      payments: [lightningSent('sent-1', 'lnbc1target'), lightningSent('foreign', 'lnbc1other')],
    });
    await wallet.connect(katKeys());
    expect(events).toEqual(['sentAnyway:sent-1:completed']);

    // Resolved: a later payment of the same invoice in the history of another reconnect is not taken for it.
    second.listPayments.mockResolvedValue({ payments: [lightningSent('again', 'lnbc1target')] });
    await wallet.disconnect();
    await wallet.connect(katKeys());
    for (const id of ['sent-1', 'foreign', 'again']) {
      second.emit({ type: 'paymentSucceeded', payment: lightningSent(id, 'lnbc1target') });
    }
    expect(events).toEqual(['sentAnyway:sent-1:completed']);
  });

  it('announces a released BOLT11 send as sentAnyway when an event matches it before the SDK answers', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(preparedFromResponse('lnbc1target', bolt11PrepareResponse()));
    await jest.advanceTimersByTimeAsync(SPARK_SEND_TIMEOUT_MS);
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'timeout' });
    await jest.advanceTimersByTimeAsync(SPARK_SEND_ANSWER_MAX_MS - SPARK_SEND_TIMEOUT_MS);

    // Released, but the SDK has not answered: its completion event still matches the invoice.
    instance.emit({ type: 'paymentSucceeded', payment: lightningSent('sent-1', 'lnbc1target') });
    expect(events).toEqual(['sentAnyway:sent-1:completed']);

    // The send is resolved: another payment of the same invoice is not taken for it.
    instance.emit({ type: 'paymentSucceeded', payment: lightningSent('again', 'lnbc1target') });
    sending.resolve({ payment: lightningSent('sent-1', 'lnbc1target') });
    await settle();
    expect(events).toEqual(['sentAnyway:sent-1:completed', 'payment:again:completed']);
  });

  it('resolves a released BOLT11 send by a failure event that matches it before the SDK answers', async () => {
    const { wallet, instance } = await ready();
    const sending = deferred<{ payment: SdkPayment }>();
    instance.sendPayment.mockImplementationOnce(() => sending.promise);
    const events = record(wallet);

    const outcome = wallet.send(preparedFromResponse('lnbc1target', bolt11PrepareResponse()));
    await jest.advanceTimersByTimeAsync(SPARK_SEND_ANSWER_MAX_MS);
    await expect(outcome).resolves.toEqual({ outcome: 'failed', error: 'timeout' });

    instance.emit({ type: 'paymentFailed', payment: lightningSent('sent-1', 'lnbc1target') });
    // A same-amount Lightning payment of another invoice is not this send.
    instance.emit({ type: 'paymentSucceeded', payment: lightningSent('foreign', 'lnbc1other') });
    sending.resolve({ payment: { ...lightningSent('sent-1', 'lnbc1target'), status: 'failed' } });
    await settle();
    expect(events).toEqual(['payment:foreign:completed']);
  });
});
