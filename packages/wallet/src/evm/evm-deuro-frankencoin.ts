import type { EvmAddress } from '../derivation/evm-keys';
import { WalletError } from '../util/errors';
import { parseAmount } from './evm-fields';
import type { EvmReplacement, EvmTransferIntent } from './evm-intent';

// The native exchange between ZCHF, FPS and WFPS and the dEURO savings (feature `dEUROFrankencoin` of wallet-api): the
// contracts, what a user confirms, and which one call each confirmed step is. The names of the calls, routes and steps
// are those of `src/deuro-frankencoin/` in DFXswiss/wallet-api, whose list of calls `evm-calls.ts` mirrors.

/** The only chain of these contracts. */
export const ETHEREUM_CHAIN_ID = 1;

const ZCHF: EvmAddress = '0xB58E61C3098d85632Df34EecfB899A1Ed80921cB';
/** Equity, the token FPS, which also sells and redeems it. */
const FPS: EvmAddress = '0x1bA26788dfDe592fec8bcB0Eaff472a42BE341B2';
const WFPS: EvmAddress = '0x5052D3Cc819f53116641e89b96Ff4cD1EE80B182';
const DEURO: EvmAddress = '0xbA3f535bbCcCcA2A154b573Ca6c5A49BAAE0a3ea';
/** The former savings contract: only withdrawals. */
const SAVINGS_V2: EvmAddress = '0x073493d73258C4BEb6542e8dd3e1b2891C972303';
const SAVINGS_V3: EvmAddress = '0x760233b90e45d186A9A98E911B115F7F4B90d3D9';

/**
 * The step `withdraw` with this amount pays out everything that is saved, with the interest settled by then: the largest
 * amount the savings contracts know (`uint192`). A confirmation screen must say so instead of showing the number.
 */
export const EVM_WITHDRAW_ALL = (1n << 192n) - 1n;

/** `wfpsToZchf` unwraps and then redeems the FPS, because the contract's own `unwrapAndSell` enforces no minimum. */
export type EvmExchangeRoute = 'zchfToFps' | 'fpsToZchf' | 'fpsToWfps' | 'wfpsToFps' | 'wfpsToZchf';
export type EvmExchangeStep = 'approve' | 'invest' | 'redeem' | 'wrap' | 'unwrap';
/** `v2` is the former savings contract, `v3` the current one. */
export type EvmSavingsVersion = 'v2' | 'v3';
/** `collect` withdraws interest as a fixed amount, `claim` pays out interest that was set aside. */
export type EvmSavingsStep = 'approve' | 'save' | 'withdraw' | 'collect' | 'refresh' | 'claim';

type EvmContractIntent = Pick<EvmTransferIntent, 'chainId' | 'from' | 'accountIndex' | 'maxFee'>;

/**
 * One transaction of an exchange as the user confirmed it. `route`, `amount` and `minimum` are those of the quote the
 * user saw, the same in every step, and never those of the answer that prepares the transaction.
 */
export interface EvmExchangeIntent extends EvmContractIntent {
  action: 'exchange';
  route: EvmExchangeRoute;
  step: EvmExchangeStep;
  /** What is paid in, in the smallest unit of its token; more than zero. */
  amount: bigint | string;
  /** The least result the contract may give; more than zero, and equal to `amount` between FPS and WFPS. */
  minimum: bigint | string;
}

/** One transaction of a savings action as the user confirmed it. */
export interface EvmSavingsIntent extends EvmContractIntent {
  action: 'savings';
  version: EvmSavingsVersion;
  step: EvmSavingsStep;
  /** The smallest unit of dEURO, more than zero; absent for `refresh` and `claim`, which take no amount. */
  amount?: bigint | string;
}

/** The same step again with a new `maxFee`, in place of its transaction that is still pending. */
export interface EvmExchangeSpeedUpIntent extends Omit<EvmExchangeIntent, 'action'>, EvmReplacement {
  action: 'speedUpExchange';
}

/** The same step again with a new `maxFee`, in place of its transaction that is still pending. */
export interface EvmSavingsSpeedUpIntent extends Omit<EvmSavingsIntent, 'action'>, EvmReplacement {
  action: 'speedUpSavings';
}

export type EvmDeuroFrankencoinIntent =
  | EvmExchangeIntent
  | EvmExchangeSpeedUpIntent
  | EvmSavingsIntent
  | EvmSavingsSpeedUpIntent;

interface CallTarget {
  contract: EvmAddress;
  /** The token the amount of the call is in; absent for a call without an amount. */
  token?: EvmAddress;
  /** The only contract an approval may be for. */
  spender?: EvmAddress;
}

/** Every call by the name of what it does. The rules of its arguments stand in `evm-calls.ts`. */
export const DEURO_FRANKENCOIN_CALLS = Object.freeze({
  approveInvest: target({ contract: ZCHF, token: ZCHF, spender: FPS }),
  invest: target({ contract: FPS, token: ZCHF }),
  redeem: target({ contract: FPS, token: FPS }),
  approveWrap: target({ contract: FPS, token: FPS, spender: WFPS }),
  wrap: target({ contract: WFPS, token: FPS }),
  unwrap: target({ contract: WFPS, token: WFPS }),
  approveSave: target({ contract: DEURO, token: DEURO, spender: SAVINGS_V3 }),
  save: target({ contract: SAVINGS_V3, token: DEURO }),
  withdrawV3: target({ contract: SAVINGS_V3, token: DEURO }),
  refresh: target({ contract: SAVINGS_V3 }),
  claim: target({ contract: SAVINGS_V3 }),
  withdrawV2: target({ contract: SAVINGS_V2, token: DEURO }),
});

export type DeuroFrankencoinCall = keyof typeof DEURO_FRANKENCOIN_CALLS;

/** The one call of a confirmed step and the confirmed values it must have. */
export interface ConfirmedContractCall extends CallTarget {
  action: DeuroFrankencoinCall;
  /** Zero for a call without an amount. */
  amount: bigint;
  /** Only for the calls that enforce one. */
  minimum?: bigint;
}

type Steps = Readonly<Record<string, DeuroFrankencoinCall>>;

const EXCHANGE_STEPS: Readonly<Record<EvmExchangeRoute, Steps>> = {
  zchfToFps: { approve: 'approveInvest', invest: 'invest' },
  fpsToZchf: { redeem: 'redeem' },
  fpsToWfps: { approve: 'approveWrap', wrap: 'wrap' },
  wfpsToFps: { unwrap: 'unwrap' },
  wfpsToZchf: { unwrap: 'unwrap', redeem: 'redeem' },
};
const SAVINGS_STEPS: Readonly<Record<EvmSavingsVersion, Steps>> = {
  v2: { withdraw: 'withdrawV2', collect: 'withdrawV2' },
  v3: {
    approve: 'approveSave',
    save: 'save',
    withdraw: 'withdrawV3',
    collect: 'withdrawV3',
    refresh: 'refresh',
    claim: 'claim',
  },
};

const COMMON_FIELDS = ['action', 'chainId', 'from', 'accountIndex', 'maxFee', 'replacedNonce', 'step'];

export function isDeuroFrankencoinAction(action: unknown): action is EvmDeuroFrankencoinIntent['action'] {
  return action === 'exchange' || action === 'speedUpExchange' || action === 'savings' || action === 'speedUpSavings';
}

/** The call a confirmed step is; `intent` is a copy whose fields were read once. */
export function readDeuroFrankencoinCall(
  action: EvmDeuroFrankencoinIntent['action'],
  intent: Readonly<Record<string, unknown>>,
): ConfirmedContractCall {
  return action === 'exchange' || action === 'speedUpExchange' ? readExchange(intent) : readSavings(intent);
}

function readExchange(intent: Readonly<Record<string, unknown>>): ConfirmedContractCall {
  const { route } = intent;
  const action = findCall(EXCHANGE_STEPS, route, intent.step);
  if (!action) throw new WalletError('evm-invalid-intent', 'The exchange has no such route or step');
  checkFields(intent, ['route', 'amount', 'minimum']);
  const amount = readPositive(intent.amount, 'amount');
  const minimum = readPositive(intent.minimum, 'minimum');
  if ((route === 'fpsToWfps' || route === 'wfpsToFps') && minimum !== amount) {
    throw new WalletError('evm-invalid-intent', 'FPS and WFPS are exchanged one to one: minimum must equal amount');
  }
  const call = { action, ...DEURO_FRANKENCOIN_CALLS[action], amount };
  return action === 'invest' || action === 'redeem' ? { ...call, minimum } : call;
}

function readSavings(intent: Readonly<Record<string, unknown>>): ConfirmedContractCall {
  const action = findCall(SAVINGS_STEPS, intent.version, intent.step);
  if (!action) throw new WalletError('evm-invalid-intent', 'The savings contract has no such version or step');
  const call = { action, ...DEURO_FRANKENCOIN_CALLS[action] };
  if (action === 'refresh' || action === 'claim') {
    checkFields(intent, ['version']);
    return { ...call, amount: 0n };
  }
  checkFields(intent, ['version', 'amount']);
  const amount = readPositive(intent.amount, 'amount');
  if (amount > EVM_WITHDRAW_ALL) {
    throw new WalletError('evm-invalid-intent', 'amount is above the largest one of the savings contracts');
  }
  if (intent.step === 'collect' && amount === EVM_WITHDRAW_ALL) {
    throw new WalletError('evm-invalid-intent', 'Collecting interest must not withdraw everything');
  }
  return { ...call, amount };
}

function findCall(table: Readonly<Record<string, Steps>>, name: unknown, step: unknown) {
  const steps = ownEntry(table, name);
  return steps && ownEntry(steps, step);
}

/** The entry of a table, never a property every object has, such as `constructor`. */
function ownEntry<T>(table: Readonly<Record<string, T>>, key: unknown): T | undefined {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

function checkFields(intent: Readonly<Record<string, unknown>>, own: readonly string[]): void {
  const known = [...COMMON_FIELDS, ...own];
  if (Object.keys(intent).some((name) => intent[name] !== undefined && !known.includes(name))) {
    throw new WalletError('evm-unexpected-field', 'The confirmed step has a field that does not belong to it');
  }
}

function readPositive(value: unknown, field: string): bigint {
  const amount = parseAmount(value, field);
  if (amount === 0n) throw new WalletError('evm-invalid-intent', `${field} is zero`);
  return amount;
}

function target(entry: CallTarget): Readonly<CallTarget> {
  return Object.freeze(entry);
}
