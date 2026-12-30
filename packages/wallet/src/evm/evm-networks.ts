import type { EvmAddress } from '../derivation/evm-keys';
import { WalletError } from '../util/errors';
import { isDeuroFrankencoinContract } from './evm-deuro-frankencoin';
import { EVM_TOKENS } from './evm-tokens';

/** `eip1559`: type 2. `legacy`: the untyped transaction with the replay protection of EIP-155, never without it. */
export type EvmTransactionType = 'eip1559' | 'legacy';

export interface EvmNetwork {
  chainId: number;
  /** The name DFX uses for the chain (`Blockchain` of `@dfx.swiss/core`). */
  blockchain: string;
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
 * The networks the device signs for: a constant of the package that no server answer and no caller changes. They are
 * mainnets; a chain id outside the table is refused in every environment.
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

export function findEvmNetwork(chainId: unknown): Readonly<EvmNetwork> | undefined {
  return EVM_NETWORKS.find((entry) => entry.chainId === chainId);
}

/** The pinned token of a contract address in EIP-55 spelling. */
export function findEvmToken(chainId: number, address: EvmAddress): Readonly<EvmToken> | undefined {
  return EVM_TOKENS.find((token) => token.chainId === chainId && token.address === address);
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
  if (chainId !== undefined && isDeuroFrankencoinContract(chainId, recipient)) {
    throw new WalletError('evm-invalid-recipient', 'The recipient is a contract of the exchange or of savings');
  }
}

function network(
  chainId: number,
  blockchain: string,
  nativeSymbol: string,
  transactionTypes: readonly EvmTransactionType[] = EIP1559_ONLY,
): Readonly<EvmNetwork> {
  return Object.freeze({ chainId, blockchain, nativeSymbol, transactionTypes });
}
