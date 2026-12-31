import type { WalletEnv } from '../config/environment';
import type { EvmAddress } from '../derivation/evm-keys';
import { bytesToHex } from '../util/bytes';
import { WalletError } from '../util/errors';
import { checkEvmCall, checkPayment, EVM_CALLS, EvmCall } from './evm-calls';
import {
  checkFields,
  isObject,
  NONCE_LIMIT,
  parseCallData,
  parseEvmAddress,
  parseQuantity,
  readFields,
  reading,
} from './evm-fields';
import { CheckedEvmIntent, EvmIntent, readEvmIntent } from './evm-intent';
import { EvmNetwork, EvmToken, EvmTransactionType, findEvmToken } from './evm-networks';
import { evmSigningHash, EvmTransactionFields } from './evm-transaction';

interface PreparedEvmFields {
  chainId: string;
  /** The address the transaction was prepared for: `nonce` counts its transactions. */
  from: string;
  nonce: string;
  to: string;
  value: string;
  /** `0x` for a native transfer. */
  data: string;
  gasLimit: string;
  /** Absent or empty; a transaction with an access list is refused. */
  accessList?: readonly unknown[];
}

/**
 * An unsigned transaction as a server prepared it, in JSON. Every number is a JSON-RPC quantity: `0x`, lower-case hex
 * digits, no leading zeros, `0x0` for zero. A field that is not named here is refused. Type `0x2` is EIP-1559, type `0x0`
 * is legacy with EIP-155.
 */
export type PreparedEvmTransaction = PreparedEvmFields &
  ({ type: '0x2'; maxFeePerGas: string; maxPriorityFeePerGas: string } | { type: '0x0'; gasPrice: string });

/** What the transaction does, read from the transaction itself after it passed every check. */
export interface EvmTransactionSummary {
  network: Readonly<EvmNetwork>;
  type: EvmTransactionType;
  /** `native-transfer`, `cancel` or the name of the contract call, e.g. `erc20-transfer`. */
  call: string;
  from: EvmAddress;
  /** The sender itself for a cancel and for every step of an exchange or of savings. */
  recipient: EvmAddress;
  /** Base units of the token, or wei for a native transfer; zero for `refresh` and `claim`, which name no amount. */
  amount: bigint;
  /** The pinned token `amount` is in; absent for the native coin and for `refresh` and `claim`. */
  token?: Readonly<EvmToken>;
  /** Only for an approval: the contract that may take `amount` of `token`. */
  spender?: EvmAddress;
  /** Only for `invest` (in FPS) and `redeem` (in ZCHF): the contract refuses to give less. */
  minimum?: bigint;
  /** To keep with the signed transaction: a later speed-up or cancel names it as `replacedNonce`. */
  nonce: bigint;
  gasLimit: bigint;
  /** The most that is paid per gas: `maxFeePerGas`, or `gasPrice` of a legacy transaction. */
  maxFeePerGas: bigint;
  /** Only for EIP-1559. */
  maxPriorityFeePerGas?: bigint;
  /** Gas limit times `maxFeePerGas`, in wei. Without the L1 data fee that Optimism and Base charge on top. */
  maxFee: bigint;
  /**
   * The keccak-256 hash the signature will commit to, `0x`-prefixed: names exactly this transaction before it is signed
   * (its transaction hash exists only with the signature). Nothing takes a hash to sign.
   */
  signingHash: string;
}

export interface CheckedEvmTransaction {
  intent: Readonly<CheckedEvmIntent>;
  transaction: EvmTransactionFields;
  summary: Readonly<EvmTransactionSummary>;
}

/** Every transaction costs this much gas at least. */
const MIN_GAS_LIMIT = 21_000n;
/** The gas limit of one transaction on Ethereum (EIP-7825, 2^24); used as the bound on every network. */
const MAX_GAS_LIMIT = 1n << 24n;

const COMMON_FIELDS = ['type', 'chainId', 'from', 'nonce', 'to', 'value', 'data', 'gasLimit', 'accessList'] as const;
const ALL_FIELDS = [...COMMON_FIELDS, 'gasPrice', 'maxFeePerGas', 'maxPriorityFeePerGas'] as const;
const TYPES: Readonly<Record<string, { type: EvmTransactionType; fees: readonly string[] }>> = {
  '0x0': { type: 'legacy', fees: ['gasPrice'] },
  '0x2': { type: 'eip1559', fees: ['maxFeePerGas', 'maxPriorityFeePerGas'] },
};

/**
 * Checks a prepared transaction against what the user confirmed, without a key and without the network, and returns
 * what it does. Anything unknown or different throws a `WalletError` whose code names the refusal. `env` is the
 * environment the app was built for, never a value of an answer; without it only the mainnets of Production are known.
 */
export function checkEvmTransaction(
  intent: EvmIntent,
  prepared: PreparedEvmTransaction,
  options?: { env?: WalletEnv },
): EvmTransactionSummary {
  const { env } = isObject(options) ? readFields(options, ['env']) : { env: undefined };
  return checkEvmTransactionWith(EVM_CALLS, intent, prepared, env as WalletEnv | undefined).summary;
}

/** Package-internal: the check with the list of allowed calls as a parameter. The wallet only ever passes `EVM_CALLS`. */
export function checkEvmTransactionWith(
  calls: readonly EvmCall[],
  givenIntent: EvmIntent,
  givenPrepared: PreparedEvmTransaction,
  env?: WalletEnv,
): CheckedEvmTransaction {
  const intent = readEvmIntent(givenIntent, env);
  const transaction = readPrepared(givenPrepared, intent);
  const call = checkPurpose(calls, transaction, intent);
  const maxFeePerGas = transaction.type === 'eip1559' ? transaction.maxFeePerGas : transaction.gasPrice;
  const maxFee = transaction.gasLimit * maxFeePerGas;
  if (maxFee > intent.maxFee) {
    throw new WalletError('evm-fee-too-high', `The fee can reach ${maxFee} wei, confirmed are ${intent.maxFee}`);
  }

  const summary: EvmTransactionSummary = {
    network: intent.network,
    type: transaction.type,
    call,
    from: intent.from,
    recipient: intent.recipient,
    amount: intent.amount,
    nonce: transaction.nonce,
    gasLimit: transaction.gasLimit,
    maxFeePerGas,
    maxFee,
    signingHash: `0x${bytesToHex(evmSigningHash(transaction))}`,
  };
  if (transaction.type === 'eip1559') summary.maxPriorityFeePerGas = transaction.maxPriorityFeePerGas;
  const counted = intent.token ?? intent.contract;
  const token = counted && findEvmToken(intent.network.chainId, counted);
  if (token) summary.token = token;
  if (intent.spender) summary.spender = intent.spender;
  if (intent.minimum !== undefined) summary.minimum = intent.minimum;
  return { intent, transaction, summary: Object.freeze(summary) };
}

/** Reads every field exactly once and in its only spelling. */
function readPrepared(given: PreparedEvmTransaction, intent: Readonly<CheckedEvmIntent>): EvmTransactionFields {
  if (!isObject(given)) throw new WalletError('evm-unsupported-type', 'There is no prepared transaction');
  const prepared = readFields(given, ALL_FIELDS);
  const { type, fees } = readType(prepared.type, intent.network);
  checkFields(given, prepared, [...COMMON_FIELDS, ...fees], `a ${type} transaction`);
  const { accessList } = prepared;
  if (accessList !== undefined && !reading(() => Array.isArray(accessList) && accessList.length === 0)) {
    throw new WalletError('evm-access-list', 'A transaction with an access list is not signed');
  }

  const { chainId } = intent.network;
  if (parseQuantity(prepared.chainId, 'chainId') !== BigInt(chainId)) {
    throw new WalletError('evm-wrong-chain', `The transaction is not for the confirmed chain ${chainId}`);
  }
  if (parseEvmAddress(prepared.from, 'from') !== intent.from) {
    throw new WalletError('evm-wrong-sender', `The transaction was not prepared for ${intent.from}`);
  }
  if (prepared.nonce === undefined || prepared.nonce === null) {
    throw new WalletError('evm-missing-nonce', 'The transaction has no nonce');
  }
  if (prepared.to === undefined || prepared.to === null || prepared.to === '' || prepared.to === '0x') {
    throw new WalletError('evm-contract-creation', 'A transaction without a recipient creates a contract');
  }
  const common = {
    chainId,
    nonce: parseQuantity(prepared.nonce, 'nonce', NONCE_LIMIT),
    gasLimit: parseQuantity(prepared.gasLimit, 'gasLimit'),
    to: parseEvmAddress(prepared.to, 'to'),
    value: parseQuantity(prepared.value, 'value'),
    data: parseCallData(prepared.data),
  };
  if (intent.replacedNonce !== undefined && common.nonce !== intent.replacedNonce) {
    throw new WalletError(
      'evm-wrong-nonce',
      `The transaction has nonce ${common.nonce}, the one to replace ${intent.replacedNonce}`,
    );
  }
  if (common.gasLimit < MIN_GAS_LIMIT || common.gasLimit > MAX_GAS_LIMIT) {
    throw new WalletError('evm-invalid-gas-limit', `The gas limit ${common.gasLimit} is out of range`);
  }
  if (type === 'legacy') return { ...common, type, gasPrice: parseQuantity(prepared.gasPrice, 'gasPrice') };

  const maxFeePerGas = parseQuantity(prepared.maxFeePerGas, 'maxFeePerGas');
  const maxPriorityFeePerGas = parseQuantity(prepared.maxPriorityFeePerGas, 'maxPriorityFeePerGas');
  if (maxPriorityFeePerGas > maxFeePerGas) {
    throw new WalletError('evm-priority-fee-too-high', 'maxPriorityFeePerGas is more than maxFeePerGas');
  }
  return { ...common, type, maxFeePerGas, maxPriorityFeePerGas };
}

function readType(type: unknown, network: Readonly<EvmNetwork>) {
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(TYPES, type)) {
    throw new WalletError('evm-unsupported-type', 'The transaction type is neither 0x0 nor 0x2');
  }
  const known = TYPES[type];
  if (!network.transactionTypes.includes(known.type)) {
    throw new WalletError('evm-type-not-allowed', `${network.blockchain} takes no ${known.type} transactions here`);
  }
  return known;
}

/**
 * Recipient, asset and amount: a native transfer without call data, or an allowed call of the confirmed contract. A
 * cancel is the native transfer of zero to the sender.
 */
function checkPurpose(
  calls: readonly EvmCall[],
  transaction: EvmTransactionFields,
  intent: Readonly<CheckedEvmIntent>,
): string {
  if (intent.contract) return checkEvmCall(calls, intent.contract, transaction, intent);
  if (transaction.data.length !== 0) {
    throw new WalletError('evm-unexpected-call-data', 'A native transfer has no call data');
  }
  checkPayment(transaction.to, transaction.value, intent);
  return intent.action === 'cancel' ? 'cancel' : 'native-transfer';
}
