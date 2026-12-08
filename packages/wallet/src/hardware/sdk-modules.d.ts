// Shorthand ambient declarations of the hardware wallet SDKs, optional peer dependencies of the package. They always
// apply, also when the packages' own declarations are installed, and deliberately type the modules as `any`:
// `loader.ts` hands them on as `unknown`, and each signer checks the shape it uses at runtime (`sdk-types.ts`).
declare module '@ledgerhq/hw-transport-webhid';
declare module '@ledgerhq/hw-transport-web-ble';
declare module 'ledger-bitcoin';
declare module '@trezor/connect-web';
declare module 'bitbox-api';
