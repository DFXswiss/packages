import type { WalletBitcoinBlockchain, WalletNetworkMode } from '@dfx.swiss/core';
import type { BitcoinNetwork, WalletEnv } from './environment';
import { isRegtestAllowed, MUTINYNET, WALLET_NETWORKS } from './environment';
import { WalletError } from '../util/errors';

/** wallet-api `:blockchain` of each wallet Bitcoin network. */
export const WALLET_API_BITCOIN_BLOCKCHAINS: Readonly<Record<BitcoinNetwork, WalletBitcoinBlockchain>> = Object.freeze({
  mainnet: 'Bitcoin',
  testnet4: 'BitcoinTestnet4',
  regtest: 'BitcoinRegtest',
  mutinynet: MUTINYNET.walletApiBlockchain,
});

/**
 * The networks a bech32/bech32m Bitcoin address may belong to by its prefix, most likely first: `bc1` mainnet, `bcrt1`
 * regtest, `tb1` testnet4 or Mutinynet (both use the HRP `tb`, so the address alone cannot tell them apart). Empty for
 * any other prefix.
 */
export function bitcoinNetworksOf(address: unknown): readonly BitcoinNetwork[] {
  if (typeof address !== 'string') return [];
  const lower = address.toLowerCase();
  if (lower.startsWith('bcrt1')) return ['regtest'];
  if (lower.startsWith('bc1')) return ['mainnet'];
  if (lower.startsWith('tb1')) return ['testnet4', 'mutinynet'];
  return [];
}

/**
 * The network a bech32/bech32m Bitcoin address names by its prefix; undefined for any other prefix. A `tb1` address is
 * ambiguous (testnet4 or Mutinynet): without `expected` it answers `testnet4`, as before Mutinynet existed; with
 * `expected` (the network the caller works on, e.g. its ring's `bitcoinNetwork`) it answers `expected` whenever the
 * prefix allows it, so a Mutinynet wallet resolves its `tb1` addresses to `mutinynet`. An `expected` the prefix does
 * not allow changes nothing: the answer stays the prefix's network. Both test networks derive the same keys (coin
 * type 1'), so a `tb1` receive address of a seed is the same string on either.
 */
export function bitcoinNetworkOf(address: unknown, expected?: BitcoinNetwork): BitcoinNetwork | undefined {
  const candidates = bitcoinNetworksOf(address);
  if (expected !== undefined && candidates.includes(expected)) return expected;
  return candidates[0];
}

/**
 * Bitcoin network of the wallet-api passkey wallet in its mainnet mode: `mainnet` in the hosted environments DEV, STG
 * and PRD alike (whatever `regtestEnvs` says: a hosted environment never gets regtest or testnet4 here). Only a local
 * LOC build differs: regtest (HRP `bcrt`, coin type 1') when {@link isRegtestAllowed} admits LOC (by default it does),
 * otherwise testnet4. For the testnet mode see {@link walletApiBitcoinNetworkForMode}.
 */
export function walletApiBitcoinNetwork(env: WalletEnv, regtestEnvs?: readonly WalletEnv[]): BitcoinNetwork {
  if (env !== 'loc') return 'mainnet';
  return isRegtestAllowed(env, regtestEnvs) ? 'regtest' : WALLET_NETWORKS.loc.bitcoin;
}

/**
 * Bitcoin network of the wallet-api passkey wallet for the account's `networkMode` (`WalletSettings.networkMode` of
 * `@dfx.swiss/core`): `mainnet` mode is {@link walletApiBitcoinNetwork}; `testnet` mode is Mutinynet in every
 * environment (DEV, STG, PRD and LOC). Throws `invalid-network` for any other mode.
 */
export function walletApiBitcoinNetworkForMode(
  env: WalletEnv,
  mode: WalletNetworkMode,
  regtestEnvs?: readonly WalletEnv[],
): BitcoinNetwork {
  if (mode === 'mainnet') return walletApiBitcoinNetwork(env, regtestEnvs);
  if (mode === 'testnet') return 'mutinynet';
  throw new WalletError('invalid-network', `Unknown wallet network mode: ${String(mode)}`);
}
