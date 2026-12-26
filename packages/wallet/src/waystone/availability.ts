import { hasWalletNetworks, isWalletFeatureEnabled, isWalletNetworkEnabled, type WalletConfig } from '@dfx.swiss/core';

/**
 * Whether the Waystone wallets (live, shared and triple) may run on `config`, the `GET /v1/wallet/config` the caller
 * loaded: wallet-api's feature `waystoneRegtest` must be `true` and, when the config carries a `networks` table, the
 * network `Waystone` must be exactly `true` in it as well. A missing config or switch counts as off; an older
 * wallet-api without the table is judged by the feature alone, as before.
 */
export function isWaystoneOffered(config: WalletConfig | undefined): boolean {
  if (!isWalletFeatureEnabled(config, 'waystoneRegtest')) return false;
  return !hasWalletNetworks(config) || isWalletNetworkEnabled(config, 'Waystone');
}
