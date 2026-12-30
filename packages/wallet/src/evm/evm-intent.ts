import type { EvmAddress } from '../derivation/evm-keys';
import { WalletError } from '../util/errors';
import { parseAmount, parseEvmAddress, NONCE_LIMIT } from './evm-fields';
import { checkEvmRecipient, EvmNetwork, findEvmNetwork } from './evm-networks';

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

interface EvmReplacement {
  /**
   * The nonce of the transaction to replace, as a bigint or a decimal text: `nonce` of the summary the device had when
   * it signed that transaction, never a value of the answer that prepares the replacement.
   */
  replacedNonce: bigint | string;
}

/** What a user can confirm. A further kind of transaction is a further member with an `action` of its own. */
export type EvmIntent = EvmTransferIntent | EvmSpeedUpIntent | EvmCancelIntent;

/** An intent after it was read once and checked. */
export interface CheckedEvmIntent {
  /** What the transaction must do. A speed-up does what the payment it replaces does, so it is a `transfer` here. */
  action: 'transfer' | 'cancel';
  /** The only nonce the transaction may have; undefined for a payment that replaces nothing. */
  replacedNonce?: bigint;
  network: Readonly<EvmNetwork>;
  from: EvmAddress;
  accountIndex: number;
  /** The contract the transaction calls; undefined for a native transfer. */
  contract?: EvmAddress;
  /** The sender itself for a cancel. */
  recipient: EvmAddress;
  /** Zero for a cancel, and only there. */
  amount: bigint;
  maxFee: bigint;
}

const CANCEL_FIELDS = ['action', 'chainId', 'from', 'accountIndex', 'replacedNonce', 'maxFee'];
const TRANSFER_FIELDS = ['action', 'chainId', 'from', 'accountIndex', 'asset', 'recipient', 'amount', 'maxFee'];
const FIELDS: Readonly<Record<EvmIntent['action'], readonly string[]>> = {
  transfer: TRANSFER_FIELDS,
  speedUp: [...TRANSFER_FIELDS, 'replacedNonce'],
  cancel: CANCEL_FIELDS,
};

/** Reads every field of the intent exactly once, so what is checked is what is signed. No message shows a given value. */
export function readEvmIntent(given: EvmIntent): Readonly<CheckedEvmIntent> {
  const intent: Partial<Record<keyof EvmSpeedUpIntent, unknown>> = { ...given };
  const { action, accountIndex = 0 } = intent;
  if (action !== 'transfer' && action !== 'speedUp' && action !== 'cancel') {
    throw new WalletError('evm-invalid-intent', 'The action is none of transfer, speedUp and cancel');
  }
  checkFields(intent, FIELDS[action], action);
  const network = findEvmNetwork(intent.chainId);
  if (!network) throw new WalletError('evm-unsupported-chain', 'The chain id is none of EVM_NETWORKS');
  // The range is checked where the key is derived (`invalid-derivation-path`).
  if (typeof accountIndex !== 'number') throw new WalletError('evm-invalid-intent', 'accountIndex is not a number');

  const from = parseEvmAddress(intent.from, 'from');
  const common = {
    network,
    from,
    accountIndex,
    replacedNonce: action === 'transfer' ? undefined : readReplacedNonce(action, intent.replacedNonce),
    maxFee: parseAmount(intent.maxFee, 'maxFee'),
  };
  if (action === 'cancel') return Object.freeze({ ...common, action, recipient: from, amount: 0n });

  const contract = readAsset(intent.asset);
  const recipient = parseEvmAddress(intent.recipient, 'recipient');
  checkEvmRecipient(recipient, network.chainId);
  const amount = parseAmount(intent.amount, 'amount');
  if (amount === 0n) throw new WalletError('evm-invalid-intent', 'amount is zero');

  return Object.freeze({ ...common, action: 'transfer', contract, recipient, amount });
}

/**
 * A field the device does not know is refused: it would confirm something that is not checked, or be a known one
 * misspelt. A `transfer` with a `replacedNonce` is such a case: it would be a second payment.
 */
function checkFields(given: object, known: readonly string[], what: string): void {
  const unexpected = Object.entries(given).find(([name, value]) => value !== undefined && !known.includes(name));
  if (unexpected) throw new WalletError('evm-unexpected-field', `Unexpected field of ${what}: ${unexpected[0]}`);
}

/** A replacement without the nonce it replaces would be a second payment. */
function readReplacedNonce(action: EvmIntent['action'], given: unknown): bigint {
  if (given === undefined || given === null) {
    throw new WalletError('evm-missing-replaced-nonce', `${action} does not name the nonce it replaces`);
  }
  const nonce = parseAmount(given, 'replacedNonce');
  if (nonce >= NONCE_LIMIT) throw new WalletError('evm-invalid-intent', 'replacedNonce is out of range');
  return nonce;
}

function readAsset(asset: unknown): EvmAddress | undefined {
  if (asset === 'native') return undefined;
  if (typeof asset !== 'object' || asset === null) {
    throw new WalletError('evm-invalid-intent', 'asset is neither native nor a token');
  }
  const { token, ...rest }: { token?: unknown } = { ...asset };
  checkFields(rest, [], 'asset');
  return parseEvmAddress(token, 'asset.token');
}
