import { WalletError } from '../util/errors';

/**
 * Loading the hardware wallet SDKs. Each SDK has a module of its own under `sdk/` with its one dynamic import (a static
 * module name, enforced by `no-static-sdk-import.test.ts` and `.eslintrc.json`), and only the signer of its device
 * imports that module. A bundler resolves every `import()` of the modules it bundles, so an app bundles exactly the
 * SDKs of the signers it imports (`@dfx.swiss/wallet/hardware/ledger`, `.../ledger-ble`, `.../trezor`,
 * `.../bitbox02`); `@dfx.swiss/wallet/hardware` itself loads none. The SDKs are optional peer dependencies: an app
 * installs those of the signers it imports.
 *
 * These SDKs talk to the device (WebHID, WebUSB, Web Bluetooth) and, for Trezor, to Trezor's own Connect page or Trezor
 * Suite; that is the one extension of the wallet client rule (README, "Hardware wallets"). Wallet data still comes
 * only from wallet-api. Each import can be replaced through the signer's `imports`, e.g. in tests.
 */
export interface HardwareSdkImports {
  ledgerWebHid: () => Promise<unknown>;
  ledgerWebBle: () => Promise<unknown>;
  ledgerBitcoin: () => Promise<unknown>;
  trezorConnect: () => Promise<unknown>;
  bitbox: () => Promise<unknown>;
}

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

/**
 * Loads `sdk` through `imports[sdk]`, else through `load` (the import of its `sdk/` module), and returns
 * `pick(module)`, which answers `undefined` for a module without the expected shape.
 */
export async function loadHardwareSdk<T>(
  sdk: HardwareSdk,
  imports: Partial<HardwareSdkImports> | undefined,
  load: () => Promise<unknown>,
  pick: (module: unknown) => T | undefined,
): Promise<T> {
  let module: unknown;
  try {
    module = await (imports?.[sdk] ?? load)();
  } catch (error) {
    throw new HardwareSdkUnavailableError(sdk, errorKind(error));
  }
  const picked = pick(module);
  if (picked === undefined) throw new HardwareSdkUnavailableError(sdk, 'shape');
  return picked;
}
