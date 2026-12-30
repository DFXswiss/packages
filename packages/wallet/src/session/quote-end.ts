import type { WalletApi } from '@dfx.swiss/core';

/**
 * Where the `api` of `openCryptoPaySendApi` names the end of the merchant's quote it pays, in milliseconds since 1970 (NaN
 * without a quote). `BitcoinSend` reads it: the one end of a payment this device measures by its own clock, because it is
 * the merchant's and not one of the prepared payment. Package-internal.
 */
export const QUOTE_END = Symbol('quoteEnd');

export type QuotedWalletApi = WalletApi & { [QUOTE_END]?: number };
