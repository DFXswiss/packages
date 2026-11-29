import { WalletError } from '../util/errors';
import type { BreezSdkModule } from './sdk-types';

/** Imports the Breez SDK module; injectable so tests and the app can supply their own. */
export type SparkSdkImport = () => Promise<unknown>;

/**
 * The only place the Breez SDK is loaded: a dynamic import keeps its WebAssembly out of the eager bundle
 * (enforced by `no-static-sdk-import.test.ts` and `.eslintrc.json`).
 */
export const importBreezSdk: SparkSdkImport = () => import('@breeztech/breez-sdk-spark/web');

/**
 * Loads and starts the SDK once and shares the started module. A failed download or WebAssembly start is not
 * cached: the next `load()` tries again.
 */
export class SparkSdkLoader {
  private started?: Promise<BreezSdkModule>;

  constructor(private readonly importSdk: SparkSdkImport = importBreezSdk) {}

  load(): Promise<BreezSdkModule> {
    if (!this.started) {
      // `started` is only replaced while unset, so the failed start is still the cached one here.
      this.started = this.start();
      this.started.catch(() => {
        this.started = undefined;
      });
    }
    return this.started;
  }

  private async start(): Promise<BreezSdkModule> {
    try {
      const module = (await this.importSdk()) as BreezSdkModule;
      if (!module || typeof module.connect !== 'function' || typeof module.defaultConfig !== 'function') {
        throw new Error('Unexpected Breez SDK module shape');
      }
      if (typeof module.default === 'function') await module.default();
      return module;
    } catch (error) {
      throw new WalletError('spark-sdk-unavailable', 'The Breez SDK could not be loaded', { cause: error });
    }
  }
}

let shared: SparkSdkLoader | undefined;

/** The process-wide loader of the real SDK. */
export function sharedSparkSdkLoader(): SparkSdkLoader {
  if (!shared) shared = new SparkSdkLoader();
  return shared;
}
