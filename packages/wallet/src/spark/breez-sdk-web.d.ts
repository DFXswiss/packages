// Shorthand ambient declaration for the Breez SDK's `web` entry. It always applies, also when the package's own
// declarations are installed, and deliberately types the module as `any`: `loader.ts` casts it to
// `BreezSdkModule`, and `start()` checks its shape at runtime.
declare module '@breeztech/breez-sdk-spark/web';
