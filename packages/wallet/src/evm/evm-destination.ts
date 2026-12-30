import type { EvmAddress } from '../derivation/evm-keys';
import { WalletError } from '../util/errors';
import { isObject, parseEvmAddress, readFields, UINT256_LIMIT } from './evm-fields';
import { checkEvmRecipient, EvmNetwork, findEvmNetwork, findEvmToken } from './evm-networks';

// The device's own reading of a scanned, pasted or typed EVM destination (README "EVM destination"). Pure functions
// without a connection: what the app shows and pays is what was scanned, whatever a server answers about it.

/** A plain address. It names no network, no asset and no amount: the user chooses them. */
export interface EvmAddressDestination {
  kind: 'address';
  recipient: EvmAddress;
}

/** A payment request of ERC-681. `chainId`, `asset`, `recipient` and `amount` are those of an `EvmTransferIntent`. */
export interface EvmPaymentDestination {
  kind: 'erc681';
  /** One of `EVM_NETWORKS`; Ethereum when the text names none. */
  chainId: number;
  /** Whether the text names the chain. */
  chainNamed: boolean;
  /** `native`, or the contract of a token in `EVM_TOKENS`. */
  asset: 'native' | { token: EvmAddress };
  recipient: EvmAddress;
  /** Base units (wei, or the smallest unit of the token); absent when the text names no amount. */
  amount?: bigint;
  /** The gas parameters of the text: the fee is what the user confirms, never what a text asks for. */
  ignored: readonly string[];
}

export type EvmDestination = Readonly<EvmAddressDestination> | Readonly<EvmPaymentDestination>;

/**
 * What the device compares of wallet-api's answer about an EVM destination (`POST /v1/wallet/destination`). Other
 * fields of the answer are not looked at.
 */
export interface EvmDestinationAnswer {
  /** `evmAddress`. */
  kind: string;
  /** `evm`. */
  family: string;
  /** The recipient, in EIP-55 spelling. */
  normalized: string;
  /** The network an ERC-681 text is for, e.g. `Ethereum`; absent for a plain address, like the two below. */
  network?: string | null;
  /** `<network>:<symbol>`, e.g. `Ethereum:ZCHF`. */
  assetId?: string | null;
  /** Base units as a decimal text; absent when the text names no amount. */
  amount?: string | null;
}

export type EvmDestinationMismatch = 'kind' | 'recipient' | 'chain' | 'asset' | 'amount';

/** The answer is about another destination than the one the device read; nothing may be paid on it. */
export class EvmDestinationMismatchError extends WalletError {
  constructor(readonly mismatch: EvmDestinationMismatch) {
    super('evm-destination-mismatch', `The answer is not about the destination that was read (${mismatch})`);
  }
}

const ANSWER_FIELDS = ['kind', 'family', 'normalized', 'network', 'assetId', 'amount'] as const;

/** The longest text that is read; wallet-api takes no longer one either. */
const MAX_TEXT_LENGTH = 2048;
const SCHEME = /^ethereum:/i;
/**
 * The characters of ERC-681 after the scheme: those a URL takes unencoded in its names and numbers, `%` with two hex
 * digits, and the delimiters. Not among them is `#`: what stands after it is no part of the payment.
 */
const CHARACTERS = /^(?:[A-Za-z0-9._~+@/?&=-]|%[0-9A-Fa-f]{2})*$/;
/** `[pay-]target[@chain][/function][?parameters]`; matches every text. */
const ERC681 = /^(?:pay-)?([^@/?]*)(?:@([^/?]*))?(?:\/([^?]*))?(?:\?([^]*))?$/;
const HEX = /^0x[0-9a-fA-F]*$/;
const CHAIN_ID = /^[1-9][0-9]{0,9}$/;
/** The number of ERC-681, unsigned: digits, a fraction, and an exponent that must cover the fraction. */
const NUMBER = /^\+?([0-9]*)(?:\.([0-9]+))?(?:[eE]([0-9]{1,3}))?$/;
const GAS_PARAMETERS: readonly string[] = ['gas', 'gasLimit', 'gasPrice'];
const DEFAULT_CHAIN_ID = 1;

/**
 * Reads an EVM address (all lower or all upper case, or mixed with a valid EIP-55 checksum) or an ERC-681 text: a
 * payment of the native coin, or `transfer` of a pinned token. Throws a `WalletError` for every other text; nothing the
 * device does not understand is dropped silently.
 */
export function readEvmDestination(text: string): EvmDestination {
  const trimmed = typeof text === 'string' && text.length <= MAX_TEXT_LENGTH ? text.trim() : '';
  if (SCHEME.test(trimmed)) return readErc681(trimmed.replace(SCHEME, ''));
  if (!HEX.test(trimmed)) throw invalidDestination();
  const recipient = readAddress(trimmed, 'The destination');
  checkEvmRecipient(recipient);
  return Object.freeze({ kind: 'address', recipient });
}

/**
 * Reads the scanned text on the device and requires wallet-api's answer to be about exactly that: the same recipient,
 * chain, asset and amount, and none of the last three where the text names none. Returns the device's own reading, from
 * which the app builds the payment. Throws `EvmDestinationMismatchError`, or the refusal of `readEvmDestination`.
 */
export function bindEvmDestination(text: string, answer: EvmDestinationAnswer): EvmDestination {
  const destination = readEvmDestination(text);
  if (!isObject(answer)) throw new EvmDestinationMismatchError('kind');
  const answered = readFields(answer, ANSWER_FIELDS);
  const expect = (field: keyof EvmDestinationAnswer, expected: unknown, mismatch: EvmDestinationMismatch) => {
    if ((answered[field] ?? undefined) !== expected) throw new EvmDestinationMismatchError(mismatch);
  };
  expect('kind', 'evmAddress', 'kind');
  expect('family', 'evm', 'kind');
  expect('normalized', destination.recipient, 'recipient');
  const named: Partial<ReturnType<typeof namesOf>> = destination.kind === 'erc681' ? namesOf(destination) : {};
  expect('network', named.network, 'chain');
  expect('assetId', named.assetId, 'asset');
  expect('amount', named.amount, 'amount');
  return destination;
}

/** Chain, asset and amount as wallet-api names them. The reading only has networks and tokens of the package. */
function namesOf({ chainId, asset, amount }: EvmPaymentDestination) {
  const { blockchain, nativeSymbol } = findEvmNetwork(chainId) as EvmNetwork;
  const symbol = asset === 'native' ? nativeSymbol : findEvmToken(chainId, asset.token)?.symbol;
  return { network: blockchain, assetId: `${blockchain}:${symbol}`, amount: amount?.toString() };
}

function readErc681(text: string): Readonly<EvmPaymentDestination> {
  if (!CHARACTERS.test(text)) throw invalidDestination();
  const [, target, chain, functionName, query] = groupsOf(ERC681, text);
  if (!target) throw invalidDestination();
  if (!HEX.test(target)) {
    throw new WalletError('evm-destination-name', 'The target is a name, not an address: the device resolves none');
  }
  const contractOrRecipient = readAddress(target, 'The target');
  const chainNamed = chain !== undefined;
  const chainId = chainNamed ? readChainId(chain) : DEFAULT_CHAIN_ID;

  if (functionName === undefined) {
    const { values, ignored } = readParameters(query, ['value']);
    checkEvmRecipient(contractOrRecipient, chainId);
    const amount = readAmount(values.get('value'));
    return payment({ chainId, chainNamed, asset: 'native', recipient: contractOrRecipient, ignored }, amount);
  }
  if (functionName !== 'transfer') {
    throw new WalletError('evm-destination-function', 'The text calls another function than transfer');
  }
  if (!findEvmToken(chainId, contractOrRecipient)) {
    throw new WalletError('evm-contract-not-pinned', `The token is not a pinned contract of chain ${chainId}`);
  }
  const { values, ignored } = readParameters(query, ['address', 'uint256']);
  // The names are the argument types in the order of the function: with `uint256` first it is another function.
  if ([...values.keys()][0] !== 'address') throw invalidParameter('transfer needs address as its first argument');
  const recipient = readAddress(values.get('address'), 'The recipient');
  checkEvmRecipient(recipient, chainId);
  const asset = Object.freeze({ token: contractOrRecipient });
  return payment({ chainId, chainNamed, asset, recipient, ignored }, readAmount(values.get('uint256')));
}

function payment(
  fields: Omit<EvmPaymentDestination, 'kind' | 'amount'>,
  amount: bigint | undefined,
): Readonly<EvmPaymentDestination> {
  return Object.freeze({ kind: 'erc681', ...fields, ...(amount === undefined ? {} : { amount }) });
}

function readAddress(text: string | undefined, field: string): EvmAddress {
  const isUpper = text?.startsWith('0x') && text.slice(2) === text.slice(2).toUpperCase();
  return parseEvmAddress(isUpper ? text?.toLowerCase() : text, field);
}

function readChainId(text: string): number {
  const network = CHAIN_ID.test(text) ? findEvmNetwork(Number(text)) : undefined;
  if (!network) throw new WalletError('evm-unsupported-chain', 'The chain id of the text is none of EVM_NETWORKS');
  return network.chainId;
}

/**
 * The parameters by name. An unknown one, a repeated one and one without `=` are refused. Gas is set aside, but has to
 * be a number as the standard demands: an ignored parameter hides nothing.
 */
function readParameters(query: string | undefined, known: readonly string[]) {
  const values = new Map<string, string>();
  const ignored: string[] = [];
  for (const parameter of query === undefined ? [] : query.split('&')) {
    const equals = parameter.indexOf('=');
    const name = equals < 0 ? '' : parameter.slice(0, equals);
    const isGas = GAS_PARAMETERS.includes(name);
    if (!isGas && !known.includes(name)) throw invalidParameter('a parameter is unknown or has no value');
    if (values.has(name) || ignored.includes(name)) throw invalidParameter('a parameter is there twice');
    const value = parameter.slice(equals + 1);
    if (isGas && readNumber(value) === undefined) throw invalidParameter('a gas parameter is not a number');
    if (isGas) ignored.push(name);
    else values.set(name, value);
  }
  return { values, ignored: Object.freeze(ignored) };
}

/** An amount in base units; undefined when the text names none. */
function readAmount(text: string | undefined): bigint | undefined {
  if (text === undefined) return undefined;
  const amount = readNumber(text);
  if (amount === undefined) {
    throw new WalletError('evm-destination-amount', 'The amount is not a whole number of base units below 2^256');
  }
  return amount;
}

/** A whole number below 2^256; undefined for anything else. */
function readNumber(text: string): bigint | undefined {
  const [, whole = '', fraction = '', exponent = '0'] = groupsOf(NUMBER, text);
  const zeros = Number(exponent) - fraction.length;
  if (whole + fraction === '' || zeros < 0) return undefined;
  const number = BigInt(whole + fraction) * 10n ** BigInt(zeros);
  return number < UINT256_LIMIT ? number : undefined;
}

/** The match and its groups; nothing when the text does not match. */
function groupsOf(pattern: RegExp, text: string): (string | undefined)[] {
  return pattern.exec(text) ?? [];
}

function invalidDestination(): WalletError {
  return new WalletError('evm-invalid-destination', 'The text is neither an EVM address nor an ERC-681 payment');
}

function invalidParameter(detail: string): WalletError {
  return new WalletError('evm-destination-parameter', `The payment text cannot be read: ${detail}`);
}
