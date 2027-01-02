// `@dfx.swiss/wallet/hardware`: what the hardware wallet signers share (README, "Hardware wallets"), without any
// device SDK: errors, types and `hardwareSupport()`. The signers are subpath exports of their own, so an app bundles
// only the SDKs of the devices it offers: `@dfx.swiss/wallet/hardware/ledger` (`LedgerSigner`, WebHID),
// `.../ledger-ble` (`LedgerBleSigner`, Web Bluetooth), `.../trezor` (`TrezorSigner`), `.../bitbox02`
// (`BitBox02Signer`, and `BitBox02MultisigSigner` for a multisig wallet). The passkey wallet (`@dfx.swiss/wallet`)
// references none of them. Only the types below are re-exported from the signer modules (type-only exports load nothing).
export { HardwareWalletError } from './common';
export type { HardwareBitcoinSigner, HardwareDevice, HardwareErrorCode, HardwareSignerOptions } from './common';
export { HardwareSdkUnavailableError } from './loader';
export type { HardwareSdk, HardwareSdkImports } from './loader';
export type {
  LedgerAppClientLike,
  LedgerPartialSignature,
  LedgerSignerOptions,
  LedgerTransportLike,
} from './ledger-base';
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
export type {
  BitBox02MultisigSignerOptions,
  BitBox02SignerOptions,
  MultisigPairedBitBoxLike,
  PairedBitBoxLike,
} from './bitbox';
export { browserHardwareEnvironment, hardwareSupport } from './support';
export type {
  HardwareDeviceSupport,
  HardwarePlatform,
  HardwareSupport,
  HardwareSupportEnvironment,
  HardwareTransport,
} from './support';
