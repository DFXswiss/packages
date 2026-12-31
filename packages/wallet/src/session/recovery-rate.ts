import type { WalletApi } from '@dfx.swiss/core';
import type { requestedFeeRate } from './bitcoin-send';

/**
 * Where the `api` of `openCryptoPayRecoveryApi` names the fee rate the recovery was asked with. `BitcoinSend` reads it: such
 * a cancellation must prove the payment it takes back, and its fee is bounded by that rate. Package-internal, but the key
 * is of the global registry: an app can load the package twice, also in two versions, and the `api` of one copy must be
 * read by the `BitcoinSend` of the other. So neither the key nor the shape of its value may change.
 */
export const RECOVERY_RATE: unique symbol = Symbol.for('@dfx.swiss/wallet/recoveryRate');

export type RecoveringWalletApi = WalletApi & { [RECOVERY_RATE]?: ReturnType<typeof requestedFeeRate> };
