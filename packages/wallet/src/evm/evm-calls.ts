import { EvmAddress, toChecksumAddress } from '../derivation/evm-keys';
import { bytesToHex } from '../util/bytes';
import { WalletError } from '../util/errors';
import { bytesInteger } from './evm-fields';
import type { CheckedEvmIntent } from './evm-intent';
import { mainnetChainId } from './evm-networks';
import { EVM_TOKENS } from './evm-tokens';

const SELECTOR_BYTES = 4;
const WORD_BYTES = 32;
const ADDRESS_PADDING = WORD_BYTES - 20;

/**
 * One contract function the device signs a call of: where it may be called, how its arguments are read, and how they
 * must agree with what the user confirmed.
 */
export interface EvmCallDescriptor<Arguments> {
  /** Name of the call in `EvmTransactionSummary.call`. */
  name: string;
  /** The kind of intent the call carries out. */
  action: CheckedEvmIntent['action'];
  /** The contracts it is allowed on, by mainnet chain id (also for a simulated chain), addresses in EIP-55 spelling. */
  contracts: readonly Readonly<{ chainId: number; address: EvmAddress }>[];
  /** Solidity signature, e.g. `transfer(address,uint256)`; documents `selector`, which the tests derive from it. */
  signature: string;
  /** First 4 bytes of the keccak-256 hash of `signature`, 8 lower-case hex digits. */
  selector: string;
  /** Exact number of 32-byte argument words. */
  argumentWords: number;
  /** Whether the call may move native coins. `check` must then compare `value`; otherwise the value must be zero. */
  payable: boolean;
  decode(args: Uint8Array): Arguments;
  /** Throws a `WalletError` for every argument that is not what the user confirmed. */
  check(args: Arguments, intent: Readonly<CheckedEvmIntent>, value: bigint): void;
}

/** A descriptor whose argument type is closed, so descriptors of different functions share one list. */
export interface EvmCall extends Readonly<Omit<EvmCallDescriptor<unknown>, 'decode' | 'check'>> {
  verify(args: Uint8Array, intent: Readonly<CheckedEvmIntent>, value: bigint): void;
}

export function evmCall<Arguments>(descriptor: EvmCallDescriptor<Arguments>): EvmCall {
  const { decode, check, ...rest } = descriptor;
  return Object.freeze({
    ...rest,
    verify: (args: Uint8Array, intent: Readonly<CheckedEvmIntent>, value: bigint) => check(decode(args), intent, value),
  });
}

/** The address in argument word `index`; its 12 leading bytes must be zero. */
export function abiAddress(args: Uint8Array, index: number): EvmAddress {
  const word = abiWord(args, index);
  if (word.subarray(0, ADDRESS_PADDING).some((byte) => byte !== 0)) {
    throw new WalletError('evm-dirty-address', 'An address argument has bytes in its padding');
  }
  return toChecksumAddress(`0x${bytesToHex(word.subarray(ADDRESS_PADDING))}`);
}

/** The `uint256` in argument word `index`. */
export function abiUint256(args: Uint8Array, index: number): bigint {
  return bytesInteger(abiWord(args, index));
}

function abiWord(args: Uint8Array, index: number): Uint8Array {
  return args.subarray(index * WORD_BYTES, (index + 1) * WORD_BYTES);
}

const erc20Transfer = evmCall({
  name: 'erc20-transfer',
  action: 'transfer',
  contracts: EVM_TOKENS,
  signature: 'transfer(address,uint256)',
  selector: 'a9059cbb',
  argumentWords: 2,
  payable: false,
  decode: (args) => ({ recipient: abiAddress(args, 0), amount: abiUint256(args, 1) }),
  check: ({ recipient, amount }, intent) => checkPayment(recipient, amount, intent),
});

/**
 * Every contract call the device signs: a constant of the package. Nothing adds to it at run time, neither a server
 * answer nor a caller; a further call is a further descriptor here, and the signer stays as it is.
 */
export const EVM_CALLS: readonly EvmCall[] = Object.freeze([erc20Transfer]);

/** Recipient and amount as the transaction has them against the confirmed ones. */
export function checkPayment(recipient: EvmAddress, amount: bigint, intent: Readonly<CheckedEvmIntent>): void {
  if (recipient !== intent.recipient) {
    throw new WalletError('evm-wrong-recipient', `The transaction pays ${recipient}, not ${intent.recipient}`);
  }
  if (amount !== intent.amount) {
    throw new WalletError('evm-wrong-amount', `The transaction pays ${amount}, not ${intent.amount}`);
  }
}

/**
 * Checks a call of the confirmed `contract` against the list and returns the name of the call. The device decodes the
 * call data itself; a contract, a function or an argument that is not on the list or not confirmed is refused.
 */
export function checkEvmCall(
  calls: readonly EvmCall[],
  contract: EvmAddress,
  transaction: Readonly<{ to: EvmAddress; value: bigint; data: Uint8Array }>,
  intent: Readonly<CheckedEvmIntent>,
): string {
  const { to, value, data } = transaction;
  if (to !== contract) throw new WalletError('evm-wrong-contract', `The transaction calls ${to}, not ${contract}`);

  const { chainId } = intent.network;
  // A simulated chain has the contracts of its mainnet.
  const mainnet = mainnetChainId(chainId);
  const allowed = calls.filter(
    (entry) =>
      entry.action === intent.action &&
      entry.contracts.some((pinned) => pinned.chainId === mainnet && pinned.address === contract),
  );
  if (allowed.length === 0) {
    throw new WalletError('evm-contract-not-pinned', `${contract} is not a pinned contract of chain ${chainId}`);
  }
  const selector = bytesToHex(data.subarray(0, SELECTOR_BYTES));
  const call = allowed.find((entry) => entry.selector === selector);
  if (!call) throw new WalletError('evm-unknown-call', `The function 0x${selector} is not allowed on ${contract}`);
  if (data.length !== SELECTOR_BYTES + call.argumentWords * WORD_BYTES) {
    throw new WalletError('evm-call-data-length', `${call.signature} does not have ${data.length} bytes of call data`);
  }
  if (!call.payable && value !== 0n) {
    throw new WalletError('evm-unexpected-value', `${call.signature} must not move native coins`);
  }
  call.verify(data.subarray(SELECTOR_BYTES), intent, value);
  return call.name;
}
