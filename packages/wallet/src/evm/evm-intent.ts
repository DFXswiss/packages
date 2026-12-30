import type { EvmAddress } from '../derivation/evm-keys';
import { WalletError } from '../util/errors';
import { parseAmount, parseEvmAddress } from './evm-fields';
import { EvmNetwork, findEvmNetwork, findEvmToken } from './evm-networks';

/** A payment as the user confirmed it: the native coin or a pinned ERC-20 token to one recipient. */
export interface EvmTransferIntent {
  action: 'transfer';
  /** One of `EVM_NETWORKS`. */
  chainId: number;
  /** The address the payment leaves from; the key of `accountIndex` must have it. */
  from: string;
  /** Index of the EVM account `m/44'/60'/0'/0/index`; default 0. */
  accountIndex?: number;
  /** `native` for the coin of the network, else the contract of a token in `EVM_TOKENS`. */
  asset: 'native' | { token: string };
  recipient: string;
  /** Base units (wei, or the smallest unit of the token) as a bigint or a decimal text; more than zero. */
  amount: bigint | string;
  /** The most the user agreed to pay for gas, in wei: a ceiling for gas limit times fee per gas. */
  maxFee: bigint | string;
}

/** What a user can confirm. A further kind of transaction is a further member with an `action` of its own. */
export type EvmIntent = EvmTransferIntent;

/** An intent after it was read once and checked. */
export interface CheckedEvmIntent {
  action: EvmIntent['action'];
  network: Readonly<EvmNetwork>;
  from: EvmAddress;
  accountIndex: number;
  /** The contract the transaction calls; undefined for a native transfer. */
  contract?: EvmAddress;
  recipient: EvmAddress;
  amount: bigint;
  maxFee: bigint;
}

const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;

/** Reads every field of the intent exactly once, so what is checked is what is signed. */
export function readEvmIntent(given: EvmIntent): Readonly<CheckedEvmIntent> {
  const intent: Partial<Record<keyof EvmTransferIntent, unknown>> = { ...given };
  if (intent.action !== 'transfer') {
    throw new WalletError('evm-invalid-intent', `Unknown action: ${String(intent.action)}`);
  }
  const network = findEvmNetwork(intent.chainId);
  if (!network) throw new WalletError('evm-unsupported-chain', `Unsupported chain id: ${String(intent.chainId)}`);

  const from = parseEvmAddress(intent.from, 'from');
  const contract = readAsset(intent.asset);
  const recipient = parseEvmAddress(intent.recipient, 'recipient');
  if (recipient === ZERO_ADDRESS) {
    throw new WalletError('evm-invalid-recipient', 'The zero address cannot receive a payment');
  }
  if (findEvmToken(network.chainId, recipient)) {
    throw new WalletError('evm-invalid-recipient', 'The recipient is the contract of a token');
  }
  const amount = parseAmount(intent.amount, 'amount');
  if (amount === 0n) throw new WalletError('evm-invalid-intent', 'amount is zero');

  return Object.freeze({
    action: intent.action,
    network,
    from,
    accountIndex: (intent.accountIndex ?? 0) as number,
    contract,
    recipient,
    amount,
    maxFee: parseAmount(intent.maxFee, 'maxFee'),
  });
}

function readAsset(asset: unknown): EvmAddress | undefined {
  if (asset === 'native') return undefined;
  if (typeof asset !== 'object' || asset === null) {
    throw new WalletError('evm-invalid-intent', 'asset is neither native nor a token');
  }
  return parseEvmAddress((asset as { token?: unknown }).token, 'asset.token');
}
