import { importBreezSdk, sharedSparkSdkLoader, SparkSdkLoader } from '../../spark/loader';
import { WalletError } from '../../util/errors';

// The real package is never loaded in unit tests; the loader's default import resolves to this mock.
jest.mock(
  '@breeztech/breez-sdk-spark/web',
  () => ({
    __esModule: true,
    default: jest.fn(async () => undefined),
    connect: jest.fn(),
    defaultConfig: jest.fn(),
  }),
  { virtual: true },
);

function sdkModule() {
  return { default: jest.fn(async () => undefined), connect: jest.fn(), defaultConfig: jest.fn() };
}

async function expectUnavailable(promise: Promise<unknown>): Promise<WalletError> {
  const error = await promise.then(
    () => {
      throw new Error('expected the load to fail');
    },
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(WalletError);
  expect((error as WalletError).code).toBe('spark-sdk-unavailable');
  return error as WalletError;
}

describe('SparkSdkLoader', () => {
  it('imports the web entry of the Breez SDK dynamically', async () => {
    const module = (await importBreezSdk()) as { connect: unknown; defaultConfig: unknown };
    expect(typeof module.connect).toBe('function');
    expect(typeof module.defaultConfig).toBe('function');
  });

  it('shares one loader of the real SDK and starts the module once', async () => {
    const loader = sharedSparkSdkLoader();
    expect(sharedSparkSdkLoader()).toBe(loader);

    const first = await loader.load();
    const second = await loader.load();
    expect(second).toBe(first);
    expect(first.default).toHaveBeenCalledTimes(1);
  });

  it('imports and initialises only once for concurrent and later loads', async () => {
    const module = sdkModule();
    const importSdk = jest.fn(async () => module);
    const loader = new SparkSdkLoader(importSdk);

    const [a, b] = await Promise.all([loader.load(), loader.load()]);
    const c = await loader.load();
    expect(a).toBe(module);
    expect(b).toBe(module);
    expect(c).toBe(module);
    expect(importSdk).toHaveBeenCalledTimes(1);
    expect(module.default).toHaveBeenCalledTimes(1);
  });

  it('tries again after a failed download', async () => {
    const module = sdkModule();
    const download = new TypeError('Failed to fetch dynamically imported module');
    const importSdk = jest.fn().mockRejectedValueOnce(download).mockResolvedValueOnce(module);
    const loader = new SparkSdkLoader(importSdk);

    const error = await expectUnavailable(loader.load());
    expect((error as Error & { cause?: unknown }).cause).toBe(download);
    expect(error.message).not.toContain('Failed to fetch');

    await expect(loader.load()).resolves.toBe(module);
    expect(importSdk).toHaveBeenCalledTimes(2);
  });

  it('tries again after a failed WebAssembly start', async () => {
    const module = sdkModule();
    module.default.mockRejectedValueOnce(new Error('wasm instantiate failed'));
    const loader = new SparkSdkLoader(async () => module);

    await expectUnavailable(loader.load());
    await expect(loader.load()).resolves.toBe(module);
    expect(module.default).toHaveBeenCalledTimes(2);
  });

  it('accepts a module without an init function', async () => {
    const module = { connect: jest.fn(), defaultConfig: jest.fn() };
    await expect(new SparkSdkLoader(async () => module).load()).resolves.toBe(module);
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['no connect', { defaultConfig: jest.fn() }],
    ['no defaultConfig', { connect: jest.fn() }],
  ])('refuses a module with an unexpected shape (%s)', async (_label, module) => {
    await expectUnavailable(new SparkSdkLoader(async () => module).load());
  });
});
