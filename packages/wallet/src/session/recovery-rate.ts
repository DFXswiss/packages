import type { WalletApi } from '@dfx.swiss/core';
import type { requestedFeeRate } from './bitcoin-send';

/**
 * Where the `api` of `openCryptoPayRecoveryApi` names the fee rate the recovery was asked with. `BitcoinSend` reads it: such
 * a cancellation must prove the payment it takes back, and its fee is bounded by that rate. Package-internal.
 */
export const RECOVERY_RATE = Symbol('recoveryRate');

export type RecoveringWalletApi = WalletApi & { [RECOVERY_RATE]?: ReturnType<typeof requestedFeeRate> };
