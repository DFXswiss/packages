import type { WalletEvmNetworkId } from '@dfx.swiss/core';
import { isWalletEnv, WalletEnv } from '../config/environment';
import type { EvmAddress } from '../derivation/evm-keys';
import { WalletError } from '../util/errors';
import { isDeuroFrankencoinContract } from './evm-deuro-frankencoin';
import { EVM_TOKENS } from './evm-tokens';

/** `eip1559`: type 2. `legacy`: the untyped transaction with the replay protection of EIP-155, never without it. */
export type EvmTransactionType = 'eip1559' | 'legacy';

export interface EvmNetwork {
  chainId: number;
  /** The name DFX uses for the chain (`Blockchain` of `@dfx.swiss/core`); a simulated chain has that of its mainnet. */
  blockchain: WalletEvmNetworkId;
  /** Symbol of the native coin, which has 18 decimals on every network here. */
  nativeSymbol: string;
  /** What the device signs on this network; any other type is refused. */
  transactionTypes: readonly EvmTransactionType[];
}

/** An ERC-20 token whose contract is pinned in this package. */
export interface EvmToken {
  chainId: number;
  /** EIP-55 spelling. */
  address: EvmAddress;
  symbol: string;
  decimals: number;
}

const EIP1559_ONLY: readonly EvmTransactionType[] = Object.freeze(['eip1559'] as const);

/**
 * The networks the device signs for in Production: a constant of the package that no server answer and no caller
 * changes. They are mainnets; the other environments sign for {@link EVM_SIMULATED_NETWORKS} instead
 * ({@link evmNetworksOf}). A chain id outside both tables is refused in every environment.
 *
 * Every network accepts EIP-1559 transactions, whose fee fields name a ceiling and a tip. BNB Smart Chain also gets
 * legacy ones: its base fee is zero, so its nodes and fee sources quote one gas price, which is what a legacy
 * transaction carries. The other networks have a base fee that moves, and there a legacy transaction only overpays.
 */
export const EVM_NETWORKS: readonly Readonly<EvmNetwork>[] = Object.freeze([
  network(1, 'Ethereum', 'ETH'),
  network(56, 'BinanceSmartChain', 'BNB', Object.freeze(['eip1559', 'legacy'] as const)),
  network(137, 'Polygon', 'POL'),
  network(42161, 'Arbitrum', 'ETH'),
  network(10, 'Optimism', 'ETH'),
  network(8453, 'Base', 'ETH'),
]);

/** What the simulator of wallet-api adds to the chain id of a mainnet. */
const SIMULATED_OFFSET = 900_000_000;

/**
 * The simulated chains of every environment but Production, one per mainnet. Their chain id is in the signed bytes, so
 * no mainnet takes a transaction signed for one of them. Token contracts have the same addresses as on the mainnet.
 */
export const EVM_SIMULATED_NETWORKS: readonly Readonly<EvmNetwork>[] = Object.freeze(EVM_NETWORKS.map(simulated));

/** {@link EVM_TOKENS} on the simulated chains. */
export const EVM_SIMULATED_TOKENS: readonly Readonly<EvmToken>[] = Object.freeze(EVM_TOKENS.map(simulated));

/** The networks of an environment: mainnets in Production and only there. An unknown environment has none. */
export function evmNetworksOf(env: WalletEnv): readonly Readonly<EvmNetwork>[] {
  if (env === 'prd') return EVM_NETWORKS;
  return isWalletEnv(env) ? EVM_SIMULATED_NETWORKS : [];
}

export function findEvmNetwork(chainId: unknown, env: WalletEnv = 'prd'): Readonly<EvmNetwork> | undefined {
  return evmNetworksOf(env).find((entry) => entry.chainId === chainId);
}

/** The pinned token of a contract address in EIP-55 spelling. */
export function findEvmToken(chainId: number, address: EvmAddress): Readonly<EvmToken> | undefined {
  const tokens = chainId > SIMULATED_OFFSET ? EVM_SIMULATED_TOKENS : EVM_TOKENS;
  return tokens.find((token) => token.chainId === chainId && token.address === address);
}

/**
 * The id wallet-api knows an asset by (`GET /wallet/assets`): network and symbol, e.g. `Ethereum:ZCHF`, or
 * `Ethereum:ETH` without a contract. Undefined for a contract that is not pinned on the network.
 */
export function evmAssetId(network: Readonly<EvmNetwork>, contract?: EvmAddress): string | undefined {
  const symbol = contract ? findEvmToken(network.chainId, contract)?.symbol : network.nativeSymbol;
  return symbol === undefined ? undefined : `${network.blockchain}:${symbol}`;
}

/** The asset of such an id on `network`: its coin, a pinned token, or undefined for any other text. */
export function findEvmAsset(
  network: Readonly<EvmNetwork>,
  assetId: unknown,
): 'native' | { token: EvmAddress } | undefined {
  if (assetId === evmAssetId(network)) return 'native';
  const token = [...EVM_TOKENS, ...EVM_SIMULATED_TOKENS].find(
    ({ chainId, address }) => chainId === network.chainId && evmAssetId(network, address) === assetId,
  );
  return token && { token: token.address };
}

/** The mainnet a chain of the tables is or simulates: contracts are pinned by its chain id. */
export function mainnetChainId(chainId: number): number {
  return chainId > SIMULATED_OFFSET ? chainId - SIMULATED_OFFSET : chainId;
}

const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;

/** Refuses the recipients for which a payment is lost for certain; without a chain only the zero address is known. */
export function checkEvmRecipient(recipient: EvmAddress, chainId?: number): void {
  if (recipient === ZERO_ADDRESS) {
    throw new WalletError('evm-invalid-recipient', 'The zero address cannot receive a payment');
  }
  if (chainId !== undefined && findEvmToken(chainId, recipient)) {
    throw new WalletError('evm-invalid-recipient', 'The recipient is the contract of a token');
  }
  // Tokens sent to a savings contract are not credited as savings.
  if (chainId !== undefined && isDeuroFrankencoinContract(mainnetChainId(chainId), recipient)) {
    throw new WalletError('evm-invalid-recipient', 'The recipient is a contract of the exchange or of savings');
  }
}

function network(
  chainId: number,
  blockchain: WalletEvmNetworkId,
  nativeSymbol: string,
  transactionTypes: readonly EvmTransactionType[] = EIP1559_ONLY,
): Readonly<EvmNetwork> {
  return Object.freeze({ chainId, blockchain, nativeSymbol, transactionTypes });
}

function simulated<T extends { chainId: number }>(entry: Readonly<T>): Readonly<T> {
  return Object.freeze({ ...entry, chainId: entry.chainId + SIMULATED_OFFSET });
}
