/** Trezor Connect (optional peer dependency); only `TrezorSigner` imports this module. */
export const importTrezorConnect = (): Promise<unknown> => import('@trezor/connect-web');
