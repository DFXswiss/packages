import { WalletError } from '../util/errors';
import type { BreezSdkModule } from './sdk-types';

/** Imports the Breez SDK module; injectable so tests and the app can supply their own. */
export type SparkSdkImport = () => Promise<unknown>;

/**
 * The only place the Breez SDK is loaded: a dynamic import keeps its WebAssembly out of the eager bundle
 * (enforced by `no-static-sdk-import.test.ts` and `.eslintrc.json`).
 */
export const importBreezSdk: SparkSdkImport = () => import('@breeztech/breez-sdk-spark/web');
// The device uses only the SDK's local signers (`defaultExternalSigners`), which compute and open no connection
// (`spark-real-sdk.test.ts`); the SDK itself runs in the sync service of wallet-api. Loading happens only behind the
// Spark switch (`SparkDeviceSigner.open`).

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** Constructor name of an error (e.g. `TypeError`) or the type of another value; never its message. */
export function errorKind(value: unknown): string {
  if (value instanceof Error) return SAFE_NAME.test(value.name) ? value.name : 'Error';
  return value === null ? 'null' : typeof value;
}

/**
 * The SDK could not be downloaded or started. The original error is deliberately not attached as `cause`, so that
 * logging this error never passes an SDK, import or WebAssembly text on; only its kind is kept.
 */
export class SparkSdkUnavailableError extends WalletError {
  constructor(readonly causeKind: string) {
    super('spark-sdk-unavailable', 'The Breez SDK could not be loaded');
  }
}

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
      if (!module || typeof module.defaultExternalSigners !== 'function') {
        throw new Error('Unexpected Breez SDK module shape');
      }
      if (typeof module.default === 'function') await module.default();
      return module;
    } catch (error) {
      throw new SparkSdkUnavailableError(errorKind(error));
    }
  }
}

let shared: SparkSdkLoader | undefined;

/** The process-wide loader of the real SDK. */
export function sharedSparkSdkLoader(): SparkSdkLoader {
  if (!shared) shared = new SparkSdkLoader();
  return shared;
}
