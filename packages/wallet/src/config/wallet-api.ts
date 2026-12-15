import type { WalletBitcoinBlockchain } from '@dfx.swiss/core';
import type { BitcoinNetwork, WalletEnv } from './environment';
import { isRegtestAllowed, WALLET_NETWORKS } from './environment';

/** wallet-api `:blockchain` of each wallet Bitcoin network. */
export const WALLET_API_BITCOIN_BLOCKCHAINS: Readonly<Record<BitcoinNetwork, WalletBitcoinBlockchain>> = Object.freeze({
  mainnet: 'Bitcoin',
  testnet4: 'BitcoinTestnet4',
  regtest: 'BitcoinRegtest',
});

/** The network a bech32/bech32m Bitcoin address names by its prefix; undefined for any other prefix. */
export function bitcoinNetworkOf(address: unknown): BitcoinNetwork | undefined {
  if (typeof address !== 'string') return undefined;
  const lower = address.toLowerCase();
  if (lower.startsWith('bcrt1')) return 'regtest';
  if (lower.startsWith('bc1')) return 'mainnet';
  if (lower.startsWith('tb1')) return 'testnet4';
  return undefined;
}

/**
 * Bitcoin network of the wallet-api passkey wallet: mainnet on PRD; regtest (HRP `bcrt`, coin type 1') in every
 * environment {@link isRegtestAllowed} admits (default DEV, STG, LOC); otherwise the environment's network.
 */
export function walletApiBitcoinNetwork(env: WalletEnv, regtestEnvs?: readonly WalletEnv[]): BitcoinNetwork {
  if (env === 'prd') return 'mainnet';
  return isRegtestAllowed(env, regtestEnvs) ? 'regtest' : WALLET_NETWORKS[env].bitcoin;
}
