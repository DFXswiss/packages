import type { EvmAddress } from '../derivation/evm-keys';
import { WalletError } from '../util/errors';
import {
  DeuroFrankencoinCall,
  EvmDeuroFrankencoinIntent,
  isDeuroFrankencoinAction,
  readDeuroFrankencoinCall,
} from './evm-deuro-frankencoin';
import { parseAmount, parseEvmAddress, UINT64_LIMIT } from './evm-fields';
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

/**
 * The same payment again with a new `maxFee`, in place of one that is still pending. Of two transactions of a sender
 * with the same nonce the network takes one, so the nonce is what makes this a replacement and not a second payment.
 */
export interface EvmSpeedUpIntent extends Omit<EvmTransferIntent, 'action'>, EvmReplacement {
  action: 'speedUp';
}

/** Zero native coins from the sender to itself, in place of a transaction that is still pending. */
export interface EvmCancelIntent
  extends Pick<EvmTransferIntent, 'chainId' | 'from' | 'accountIndex' | 'maxFee'>, EvmReplacement {
  action: 'cancel';
}

export interface EvmReplacement {
  /**
   * The nonce of the transaction to replace, as a bigint or a decimal text: `nonce` of the summary the device had when
   * it signed that transaction, never a value of the answer that prepares the replacement.
   */
  replacedNonce: bigint | string;
}

/** What a user can confirm. A further kind of transaction is a further member with an `action` of its own. */
export type EvmIntent = EvmTransferIntent | EvmSpeedUpIntent | EvmCancelIntent | EvmDeuroFrankencoinIntent;

/** An intent after it was read once and checked. */
export interface CheckedEvmIntent {
  /**
   * What the transaction must do. A speed-up does what the transaction it replaces does, so that of a payment is a
   * `transfer` here. A step of an exchange or of savings is the one contract call it consists of.
   */
  action: 'transfer' | 'cancel' | DeuroFrankencoinCall;
  /** The only nonce the transaction may have; undefined for a payment that replaces nothing. */
  replacedNonce?: bigint;
  network: Readonly<EvmNetwork>;
  from: EvmAddress;
  accountIndex: number;
  /** The contract the transaction calls; undefined for a native transfer. */
  contract?: EvmAddress;
  /** The token `amount` is in, where that is not simply `contract`. */
  token?: EvmAddress;
  /** The sender itself for a cancel and for every step of an exchange or of savings. */
  recipient: EvmAddress;
  /** The contract an approval is for; undefined for everything else. */
  spender?: EvmAddress;
  /** Zero for a cancel and for a contract call without an amount, and only there. */
  amount: bigint;
  /** The least result the call must enforce; undefined for a call that enforces none. */
  minimum?: bigint;
  maxFee: bigint;
}

const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;

/** Reads every field of the intent exactly once, so what is checked is what is signed. */
export function readEvmIntent(given: EvmIntent): Readonly<CheckedEvmIntent> {
  const intent: Partial<Record<keyof EvmSpeedUpIntent, unknown>> = { ...given };
  const { action } = intent;
  if (action !== 'transfer' && action !== 'speedUp' && action !== 'cancel' && !isDeuroFrankencoinAction(action)) {
    throw new WalletError('evm-invalid-intent', `Unknown action: ${String(action)}`);
  }
  const network = findEvmNetwork(intent.chainId);
  if (!network) throw new WalletError('evm-unsupported-chain', `Unsupported chain id: ${String(intent.chainId)}`);

  const from = parseEvmAddress(intent.from, 'from');
  const common = {
    network,
    from,
    accountIndex: (intent.accountIndex ?? 0) as number,
    replacedNonce: readReplacedNonce(action, intent.replacedNonce),
    maxFee: parseAmount(intent.maxFee, 'maxFee'),
  };
  if (action === 'cancel') return Object.freeze({ ...common, action, recipient: from, amount: 0n });
  if (isDeuroFrankencoinAction(action)) {
    const call = readDeuroFrankencoinCall(action, intent as Readonly<Record<string, unknown>>);
    return Object.freeze({ ...common, ...call, recipient: from });
  }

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

  return Object.freeze({ ...common, action: 'transfer', contract, recipient, amount });
}

/** A replacement without the nonce it replaces, or a payment that names one, would be a second payment: both refused. */
function readReplacedNonce(action: EvmIntent['action'], given: unknown): bigint | undefined {
  const isGiven = given !== undefined && given !== null;
  if (action === 'transfer' || action === 'exchange' || action === 'savings') {
    if (isGiven) throw new WalletError('evm-invalid-intent', `${action} replaces nothing: use its speed-up`);
    return undefined;
  }
  if (!isGiven) throw new WalletError('evm-missing-replaced-nonce', `${action} does not name the nonce it replaces`);
  const nonce = parseAmount(given, 'replacedNonce');
  if (nonce >= UINT64_LIMIT) throw new WalletError('evm-invalid-intent', 'replacedNonce is out of range');
  return nonce;
}

function readAsset(asset: unknown): EvmAddress | undefined {
  if (asset === 'native') return undefined;
  if (typeof asset !== 'object' || asset === null) {
    throw new WalletError('evm-invalid-intent', 'asset is neither native nor a token');
  }
  return parseEvmAddress((asset as { token?: unknown }).token, 'asset.token');
}
