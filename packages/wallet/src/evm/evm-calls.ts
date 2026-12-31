import { EvmAddress, toChecksumAddress } from '../derivation/evm-keys';
import { bytesToHex } from '../util/bytes';
import { WalletError } from '../util/errors';
import { DEURO_FRANKENCOIN_CALLS, DeuroFrankencoinCall, ETHEREUM_CHAIN_ID } from './evm-deuro-frankencoin';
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
 * From this amount on ZCHF and FPS never use an allowance up. dEURO does so only for 2^256 - 1; the lower bound holds
 * for every token.
 */
const UNLIMITED_FROM = 1n << 255n;

/**
 * What an argument must be: `self` the signing address, `spender` the one contract the approval is for, `amount` and
 * `minimum` the confirmed ones, `approval` the confirmed amount of the call the approval is for, never unlimited.
 */
type ArgumentRule = 'self' | 'spender' | 'amount' | 'approval' | 'minimum';

const confirmedAmount = (intent: Readonly<CheckedEvmIntent>) => intent.amount;
const ARGUMENT_RULES: Readonly<
  Record<
    ArgumentRule,
    {
      read(args: Uint8Array, index: number): EvmAddress | bigint;
      confirmed(intent: Readonly<CheckedEvmIntent>): EvmAddress | bigint | undefined;
      refusal: string;
    }
  >
> = {
  self: { read: abiAddress, confirmed: (intent) => intent.from, refusal: 'evm-wrong-recipient' },
  spender: { read: abiAddress, confirmed: (intent) => intent.spender, refusal: 'evm-wrong-spender' },
  // A whole word is compared, so an amount with bits above a `uint192` is another amount.
  amount: { read: abiUint256, confirmed: confirmedAmount, refusal: 'evm-wrong-amount' },
  approval: { read: abiUint256, confirmed: confirmedAmount, refusal: 'evm-wrong-amount' },
  minimum: { read: abiUint256, confirmed: (intent) => intent.minimum, refusal: 'evm-wrong-minimum' },
};

/** A call of the exchange or of savings: on its one contract, without native coins, one rule per argument. */
function deuroFrankencoinCall(
  name: DeuroFrankencoinCall,
  signature: string,
  selector: string,
  ...rules: readonly ArgumentRule[]
): EvmCall {
  const { contract: address } = DEURO_FRANKENCOIN_CALLS[name];
  return evmCall({
    name,
    action: name,
    contracts: Object.freeze([Object.freeze({ chainId: ETHEREUM_CHAIN_ID, address })]),
    signature,
    selector,
    argumentWords: rules.length,
    payable: false,
    decode: (args) => rules.map((rule, index) => ARGUMENT_RULES[rule].read(args, index)),
    check: (values, intent) =>
      rules.forEach((rule, index) => {
        const { confirmed, refusal } = ARGUMENT_RULES[rule];
        if (rule === 'approval' && (values[index] as bigint) >= UNLIMITED_FROM) {
          throw new WalletError('evm-unlimited-approval', 'An approval must not be unlimited');
        }
        if (values[index] !== confirmed(intent)) {
          throw new WalletError(refusal, `Argument ${index} of ${signature} is not the confirmed one`);
        }
      }),
  });
}

/**
 * Every contract call the device signs: a constant of the package. Nothing adds to it at run time, neither a server
 * answer nor a caller; a further call is a further descriptor here, and the signer stays as it is.
 *
 * The calls after `erc20Transfer` are `ALLOWED_CALLS` of `src/deuro-frankencoin/allow-list.ts` in DFXswiss/wallet-api, by
 * the same names. The former savings contract has one entry, so nothing is paid in, approved or reinvested there. The
 * functions `redeem` and `unwrapAndSell` are missing because they enforce no minimum result.
 */
export const EVM_CALLS: readonly EvmCall[] = Object.freeze([
  erc20Transfer,
  deuroFrankencoinCall('approveInvest', 'approve(address,uint256)', '095ea7b3', 'spender', 'approval'),
  deuroFrankencoinCall('invest', 'invest(uint256,uint256)', 'd87aa643', 'amount', 'minimum'),
  deuroFrankencoinCall('redeem', 'redeemExpected(address,uint256,uint256)', '0e89c370', 'self', 'amount', 'minimum'),
  deuroFrankencoinCall('approveWrap', 'approve(address,uint256)', '095ea7b3', 'spender', 'approval'),
  deuroFrankencoinCall('wrap', 'wrap(uint256)', 'ea598cb0', 'amount'),
  deuroFrankencoinCall('unwrap', 'unwrap(uint256)', 'de0e9a3e', 'amount'),
  deuroFrankencoinCall('approveSave', 'approve(address,uint256)', '095ea7b3', 'spender', 'approval'),
  deuroFrankencoinCall('save', 'save(uint192)', 'fd449c14', 'amount'),
  deuroFrankencoinCall('withdrawV3', 'withdraw(address,uint192)', '1791dc5e', 'self', 'amount'),
  deuroFrankencoinCall('refresh', 'refreshMyBalance()', '85bd12d1'),
  deuroFrankencoinCall('claim', 'claimInterest(address)', '88d742c2', 'self'),
  deuroFrankencoinCall('withdrawV2', 'withdraw(address,uint192)', '1791dc5e', 'self', 'amount'),
]);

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
