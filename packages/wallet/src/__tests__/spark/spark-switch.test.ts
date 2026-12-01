/**
 * The Spark switch: while Spark is off (the default), nothing of the Breez SDK is loaded and no connection is opened.
 *
 * The SDK module below is a virtual mock whose factory counts how often it is evaluated. Jest evaluates a module
 * factory only when the module is imported, so a count of zero proves that the SDK was never loaded. Every way out
 * of the process (fetch, WebSocket, XMLHttpRequest, EventSource and sockets, which TLS and HTTPS use too) is replaced by a spy that fails.
 */
import * as net from 'net';

const mockSdkLoads = { count: 0 };

jest.mock(
  '@breeztech/breez-sdk-spark/web',
  () => {
    mockSdkLoads.count++;
    return {
      __esModule: true,
      default: async () => undefined,
      defaultConfig: (network: string) => ({ network }),
      connect: async () => {
        throw new Error('the switch test never connects');
      },
    };
  },
  { virtual: true },
);

// Imported after the mock so that the package entry is evaluated with it in place.
import * as wallet from '../../index';
import { KeyRing } from '../../derivation/keyring';
import { SparkSdk } from '../../spark/spark-sdk';
import { SparkReport, SparkWallet, SparkWalletState } from '../../spark/spark-wallet';
import { WalletError } from '../../util/errors';
import { KAT_MNEMONIC } from './fake-breez';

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

function keys(): { ring: KeyRing; mnemonic: jest.SpyInstance } {
  const ring = KeyRing.fromMnemonic(KAT_MNEMONIC, { bitcoinNetwork: 'mainnet' });
  return { ring, mnemonic: jest.spyOn(ring, 'mnemonic') };
}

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
    expect(typeof wallet.SparkWallet).toBe('function');
    expect(mockSdkLoads.count).toBe(0);
  });

  it('exports no way to load the SDK past the switch', () => {
    // Only SparkWallet and SparkSdk.connect reach the SDK, and both check the switch first.
    for (const name of ['SparkSdkLoader', 'sharedSparkSdkLoader', 'importBreezSdk']) {
      expect(wallet).not.toHaveProperty(name);
    }
    const loaders = Object.entries(wallet).filter(([, value]) => hasLoad(value));
    expect(loaders.map(([name]) => name)).toEqual([]);
    expect(mockSdkLoads.count).toBe(0);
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
  ])('SparkWallet.connect (%s) loads nothing, reads no mnemonic and opens no connection', async (_label, switches) => {
    const { ring, mnemonic } = keys();
    const reports: SparkReport[] = [];
    // Default loader and default connect: the real paths to the SDK.
    const spark = new SparkWallet({ apiKey: 'breez-key', report: (report) => reports.push(report), ...switches });
    const states: SparkWalletState[] = [];
    spark.on('state', (state) => states.push(state));

    await spark.connect(ring);

    expect(spark.state).toEqual({ status: 'failed', attempt: 0, error: 'disabled' });
    expect(states).toEqual([{ status: 'failed', attempt: 0, error: 'disabled' }]);
    expect(() => spark.client()).toThrow(WalletError);
    expect(reports).toEqual([]);
    expect(mnemonic).not.toHaveBeenCalled();
    expect(mockSdkLoads.count).toBe(0);
    expectNoTraffic();
  });

  it('SparkSdk.connect refuses before the API key, the loader or the mnemonic is touched', async () => {
    const { ring, mnemonic } = keys();
    const loader = { load: jest.fn() };
    const error = await SparkSdk.connect({ loader, apiKey: '', keys: ring }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe('spark-disabled');
    expect(wallet.classifySparkError(error)).toEqual({ kind: 'disabled' });
    expect(loader.load).not.toHaveBeenCalled();
    expect(mnemonic).not.toHaveBeenCalled();
    expect(mockSdkLoads.count).toBe(0);
    expectNoTraffic();
  });

  it('a disabled wallet stays off after disconnect and a second connect', async () => {
    const { ring } = keys();
    const spark = new SparkWallet({ apiKey: 'breez-key' });
    await spark.connect(ring);
    await spark.disconnect();
    expect(spark.state).toEqual({ status: 'idle', attempt: 0 });
    await spark.connect(ring);
    expect(spark.state.error).toBe('disabled');
    expect(mockSdkLoads.count).toBe(0);
    expectNoTraffic();
  });
});

describe('Spark switch, control', () => {
  // Runs last: it loads the mocked SDK through the shared loader, which keeps it for the rest of the process.
  it('loads the SDK once Spark is switched on, so the checks above would see a load', async () => {
    const { ring } = keys();
    const spark = new SparkWallet({ enabled: true, apiKey: 'breez-key', random: () => 0.5 });
    const connecting = spark.connect(ring);
    for (let tick = 0; tick < 100 && mockSdkLoads.count === 0; tick++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await spark.disconnect();
    await connecting;
    expect(mockSdkLoads.count).toBe(1);
  });
});
