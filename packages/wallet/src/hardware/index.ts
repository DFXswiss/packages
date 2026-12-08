// `@dfx.swiss/wallet/hardware`: hardware wallet signers for Bitcoin payments (README, "Hardware wallets"). A module of
// its own, so the passkey wallet (`@dfx.swiss/wallet`) never references the device SDKs; they are optional peer
// dependencies, loaded only through `loader.ts` when a signer connects.
export { HardwareWalletError } from './common';
export type { HardwareBitcoinSigner, HardwareDevice, HardwareErrorCode, HardwareSignerOptions } from './common';
export { HARDWARE_SDK_IMPORTS, HardwareSdkUnavailableError } from './loader';
export type { HardwareSdk, HardwareSdkImports } from './loader';
export { LedgerSigner } from './ledger';
export type { LedgerAppClientLike, LedgerPartialSignature, LedgerSignerOptions, LedgerTransportLike } from './ledger';
export { TREZOR_COINS, TrezorSigner } from './trezor';
export type {
  TrezorCoin,
  TrezorConnectLike,
  TrezorHdNode,
  TrezorInput,
  TrezorOutput,
  TrezorRefTransaction,
  TrezorResponse,
  TrezorSignerOptions,
} from './trezor';
export { BITBOX_COINS, BitBox02Signer } from './bitbox';
export type { BitBox02SignerOptions, PairedBitBoxLike } from './bitbox';
export { browserHardwareEnvironment, hardwareSupport } from './support';
export type {
  HardwareDeviceSupport,
  HardwarePlatform,
  HardwareSupport,
  HardwareSupportEnvironment,
  HardwareTransport,
} from './support';
