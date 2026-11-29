// Fallback declaration for the Breez SDK's `web` entry. TypeScript uses it only when the installed package does
// not resolve under this package's `moduleResolution`; `loader.ts` casts the module to `BreezSdkModule` either way.
declare module '@breeztech/breez-sdk-spark/web';
