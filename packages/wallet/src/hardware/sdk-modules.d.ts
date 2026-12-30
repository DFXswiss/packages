// Shorthand ambient declarations of the hardware wallet SDKs, optional peer dependencies of the package. They always
// apply, also when the packages' own declarations are installed, and deliberately type the modules as `any`: the
// modules of `sdk/` hand them on as `unknown`, and each signer checks at runtime the shape it uses against its own
// interfaces: `ledger-base.ts` (`LedgerAppClientLike`, `LedgerTransportLike`), `trezor.ts` (`TrezorConnectLike`),
// `bitbox.ts` (`PairedBitBoxLike`).
declare module '@ledgerhq/hw-transport-webhid';
declare module '@ledgerhq/hw-transport-web-ble';
declare module 'ledger-bitcoin';
declare module '@trezor/connect-web';
declare module '@bitboxswiss/bitbox-api';
