import { WalletError } from '../util/errors';

/**
 * The only place the hardware wallet SDKs are loaded: one dynamic import with a static module name each, so they stay
 * out of every bundle that does not use `@dfx.swiss/wallet/hardware` and a bundler can still resolve them (enforced
 * by `no-static-sdk-import.test.ts` and `.eslintrc.json`). They are optional peer dependencies: an app that imports
 * this module installs the SDKs of the devices it offers.
 *
 * These SDKs talk to the device (WebHID, WebUSB, Web Bluetooth) and, for Trezor, to Trezor's own Connect page or Trezor
 * Suite; that is the one extension of the wallet client rule (README, "Hardware wallets"). Wallet data still comes
 * only from wallet-api. Each import is injectable, so tests and the app can supply their own.
 */
export interface HardwareSdkImports {
  ledgerWebHid: () => Promise<unknown>;
  ledgerWebBle: () => Promise<unknown>;
  ledgerBitcoin: () => Promise<unknown>;
  trezorConnect: () => Promise<unknown>;
  bitbox: () => Promise<unknown>;
}

export const HARDWARE_SDK_IMPORTS: Readonly<HardwareSdkImports> = Object.freeze({
  ledgerWebHid: () => import('@ledgerhq/hw-transport-webhid'),
  ledgerWebBle: () => import('@ledgerhq/hw-transport-web-ble'),
  ledgerBitcoin: () => import('ledger-bitcoin'),
  trezorConnect: () => import('@trezor/connect-web'),
  bitbox: () => import('bitbox-api'),
});

export type HardwareSdk = keyof HardwareSdkImports;

/**
 * An SDK could not be loaded (not installed, download failed) or does not have the expected shape. Like the Spark
 * loader's error it keeps only the kind of the cause, never its text.
 */
export class HardwareSdkUnavailableError extends WalletError {
  constructor(
    readonly sdk: HardwareSdk,
    readonly causeKind: string,
  ) {
    super('hardware-sdk-unavailable', `The ${sdk} SDK could not be loaded`);
  }
}

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** Constructor name of an error (e.g. `TypeError`) or the type of another value; never its message. */
export function errorKind(value: unknown): string {
  if (value instanceof Error) return SAFE_NAME.test(value.name) ? value.name : 'Error';
  return value === null ? 'null' : typeof value;
}

/** The `default` export of a module loaded through `import()`, also through one CommonJS interop layer. */
export function defaultExport(module: unknown): unknown {
  let value = module;
  for (let i = 0; i < 2; i++) {
    const inner = (value as { default?: unknown } | null | undefined)?.default;
    if (inner === undefined) break;
    value = inner;
  }
  return value;
}

/** Loads `sdk` and returns `pick(module)`, which answers `undefined` for a module without the expected shape. */
export async function loadHardwareSdk<T>(
  sdk: HardwareSdk,
  imports: Partial<HardwareSdkImports> | undefined,
  pick: (module: unknown) => T | undefined,
): Promise<T> {
  let module: unknown;
  try {
    module = await (imports?.[sdk] ?? HARDWARE_SDK_IMPORTS[sdk])();
  } catch (error) {
    throw new HardwareSdkUnavailableError(sdk, errorKind(error));
  }
  const picked = pick(module);
  if (picked === undefined) throw new HardwareSdkUnavailableError(sdk, 'shape');
  return picked;
}
