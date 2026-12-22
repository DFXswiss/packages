/**
 * The Spark switch: while Spark is off (the default), nothing of the Breez SDK is loaded, the mnemonic is not read and
 * no request is sent, neither to wallet-api nor anywhere else.
 *
 * The SDK module below is a virtual mock whose factory counts how often it is evaluated. Jest evaluates a module
 * factory only when the module is imported, so a count of zero proves that the SDK was never loaded. Every way out
 * of the process (fetch, WebSocket, XMLHttpRequest, EventSource and sockets, which TLS and HTTPS use too) is replaced
 * by a spy that fails.
 */
import * as net from 'net';

const mockSdkLoads = { count: 0 };

jest.mock(
  '@breeztech/breez-sdk-spark/web',
  () => {
    mockSdkLoads.count++;
    const { fakeSigners } = jest.requireActual('./fake-signers');
    return { __esModule: true, default: async () => undefined, defaultExternalSigners: () => fakeSigners() };
  },
  { virtual: true },
);

// Imported after the mock so that the package entry is evaluated with it in place.
import * as wallet from '../../index';
import { SparkDeviceSession, SparkDeviceState } from '../../spark/device/spark-device-session';
import { SparkDeviceSigner } from '../../spark/device/spark-device-signer';
import { WalletError } from '../../util/errors';
import { FAKE_ACCOUNT_ID, fakeWalletApi, katKeys } from './fake-signers';

type Spy = jest.Mock<never, unknown[]>;

const network: Record<string, Spy> = {};
const saved: Record<string, unknown> = {};
const GLOBALS = ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource'] as const;
let socketConnect: jest.SpyInstance;

function failing(name: string): Spy {
  return jest.fn(() => {
    throw new Error(`${name} must not be used while Spark is off`);
  });
}

const visible = { visible: () => true, online: () => true, subscribe: () => () => undefined };

/**
 * Whether `value` offers a `load()` method: on itself or its prototype chain (objects, instances, static methods,
 * functions with a `load` property) or on the prototype of a class.
 */
function hasLoad(value: unknown): boolean {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  const own = (value as { load?: unknown }).load;
  const onPrototype = (value as { prototype?: { load?: unknown } }).prototype?.load;
  return typeof own === 'function' || typeof onPrototype === 'function';
}

function expectNoTraffic(): void {
  for (const name of GLOBALS) expect(network[name]).not.toHaveBeenCalled();
  expect(socketConnect).not.toHaveBeenCalled();
}

beforeEach(() => {
  for (const name of GLOBALS) {
    saved[name] = (globalThis as Record<string, unknown>)[name];
    network[name] = failing(name);
    (globalThis as Record<string, unknown>)[name] = network[name];
  }
  // TLS sockets are `net.Socket`s too, so this also covers `tls.connect` and `https`.
  socketConnect = jest.spyOn(net.Socket.prototype, 'connect').mockImplementation(failing('net.Socket.connect'));
});

afterEach(() => {
  for (const name of GLOBALS) (globalThis as Record<string, unknown>)[name] = saved[name];
  jest.restoreAllMocks();
});

describe('Spark switch, off', () => {
  it('loads nothing of the SDK when the package is imported', () => {
    expect(typeof wallet.SparkDeviceSession).toBe('function');
    expect(mockSdkLoads.count).toBe(0);
  });

  it('exports no way to load the SDK past the switch', () => {
    // Only SparkDeviceSession.connect and SparkDeviceSigner.open reach the SDK, and both check the switch first.
    for (const name of ['SparkSdkLoader', 'sharedSparkSdkLoader', 'importBreezSdk']) {
      expect(wallet).not.toHaveProperty(name);
    }
    const loaders = Object.entries(wallet).filter(([, value]) => hasLoad(value));
    expect(loaders.map(([name]) => name)).toEqual([]);
    expect(mockSdkLoads.count).toBe(0);
  });

  it('no longer exports the on-device Spark wallet (the SDK runs in the sync service)', () => {
    for (const name of ['SparkWallet', 'SparkSdk', 'classifySparkError', 'toWalletPayment']) {
      expect(wallet).not.toHaveProperty(name);
    }
  });

  it.each([
    ['a plain object', { load: () => undefined }],
    [
      'an instance',
      new (class Loader {
        load(): undefined {
          return undefined;
        }
      })(),
    ],
    [
      'a class',
      class Loader {
        load(): undefined {
          return undefined;
        }
      },
    ],
    [
      'a static method',
      class Loader {
        static load(): undefined {
          return undefined;
        }
      },
    ],
    ['a function with a load property', Object.assign(() => undefined, { load: () => undefined })],
  ])('the export check detects %s with a load() method', (_label, value) => {
    expect(hasLoad(value)).toBe(true);
  });

  it.each([
    ['null', null],
    ['a string', 'load'],
    ['an object without load', { LOGIN_TEMPLATES: [] }],
    ['an object whose load is not a function', { load: true }],
    ['a function without load', () => undefined],
  ])('the export check passes %s', (_label, value) => {
    expect(hasLoad(value)).toBe(false);
  });

  it.each([
    ['off by default', {}],
    ['switched off', { enabled: false }],
    ['anything but true', { enabled: 'true' as unknown as boolean }],
  ])(
    'SparkDeviceSession.connect (%s) loads nothing, reads no mnemonic and sends no request',
    async (_label, switches) => {
      const keys = katKeys();
      const mnemonic = jest.spyOn(keys, 'mnemonic');
      const api = fakeWalletApi();
      // Default loader: the real path to the SDK.
      const session = new SparkDeviceSession({
        api,
        environment: visible,
        ...switches,
      });
      const states: SparkDeviceState[] = [];
      session.on('state', (state) => states.push(state));

      await session.connect(keys);

      expect(session.sessionState).toEqual({ status: 'stopped', attempt: 0, error: 'disabled' });
      expect(states).toEqual([{ status: 'stopped', attempt: 0, error: 'disabled' }]);
      expect(mnemonic).not.toHaveBeenCalled();
      expect(mockSdkLoads.count).toBe(0);
      for (const route of Object.values(api)) expect(route).not.toHaveBeenCalled();
      await expect(session.receive({ method: 'bolt11', amountSats: 1 })).rejects.toThrow(WalletError);
      await expect(session.send({ destination: 'x', maxTotalSats: 1 }, () => true)).rejects.toThrow(WalletError);
      expectNoTraffic();
    },
  );

  it('SparkDeviceSigner.open refuses before the loader or the mnemonic is touched', async () => {
    const keys = katKeys();
    const mnemonic = jest.spyOn(keys, 'mnemonic');
    const error = await SparkDeviceSigner.open({ keys }).catch((caught: unknown) => caught);
    expect((error as WalletError).code).toBe('spark-disabled');
    expect(mnemonic).not.toHaveBeenCalled();
    expect(mockSdkLoads.count).toBe(0);
    expectNoTraffic();
  });

  it('a disabled session stays off after disconnect and a second connect', async () => {
    const api = fakeWalletApi();
    const session = new SparkDeviceSession({
      api,
      environment: visible,
    });
    await session.connect(katKeys());
    await session.disconnect();
    expect(session.sessionState).toEqual({ status: 'idle', attempt: 0 });
    await session.connect(katKeys());
    expect(session.sessionState.error).toBe('disabled');
    expect(mockSdkLoads.count).toBe(0);
    for (const route of Object.values(api)) expect(route).not.toHaveBeenCalled();
    expectNoTraffic();
  });
});

describe('Spark switch, control', () => {
  // Runs last: it loads the mocked SDK through the shared loader, which keeps it for the rest of the process.
  it('loads the SDK once Spark is switched on, so the checks above would see a load', async () => {
    const api = fakeWalletApi();
    api.sparkSignRequests.mockReturnValue(new Promise(() => undefined));
    const session = new SparkDeviceSession({
      enabled: true,
      api,
      environment: visible,
      accountId: FAKE_ACCOUNT_ID,
    });
    await session.connect(katKeys());
    for (let tick = 0; tick < 100 && api.sparkSignRequests.mock.calls.length === 0; tick++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(mockSdkLoads.count).toBe(1);
    expect(api.sparkStartSession).toHaveBeenCalled();
    await session.disconnect();
    expect(api.sparkEndSession).toHaveBeenCalled();
  });
});
