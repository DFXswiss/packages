import {
  bindEvmDestination,
  EVM_NETWORKS,
  EVM_TOKENS,
  EvmDestinationAnswer,
  EvmDestinationMismatchError,
  readEvmDestination,
  WalletError,
} from '../index';
import fixture from './fixtures/evm-destinations.json';

const ADDRESS = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
const LOWER = ADDRESS.toLowerCase();
const WRONG = ADDRESS.replace('fB', 'Fb');
/** Texts that are no number of ERC-681, no whole number, or negative. */
const BAD_AMOUNTS = '|-1|1.5|1.55e1|1.0|1.|.|e18|1e|1e+18|1e-1|0x10|1,5|1 |%31|1#'.split('|');
const ZCHF = '0xB58E61C3098d85632Df34EecfB899A1Ed80921cB';
const ZERO = `0x${'0'.repeat(40)}`;
const NATIVE = `ethereum:${ADDRESS}`;
const TOKEN = `ethereum:${ZCHF}/transfer`;

function refusalOf(run: () => unknown): WalletError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    return error as WalletError;
  }
  throw new Error('nothing was refused');
}

describe('readEvmDestination', () => {
  it.each([
    ['the EIP-55 spelling', ADDRESS],
    ['all lower case', LOWER],
    ['all upper case', `0x${LOWER.slice(2).toUpperCase()}`],
    ['white space around it', `  ${ADDRESS}\n`],
  ])('reads a plain address: %s', (_title, text) => {
    const destination = readEvmDestination(text);
    expect(destination).toEqual({ kind: 'address', recipient: ADDRESS });
    expect(Object.isFrozen(destination)).toBe(true);
  });

  it.each(fixture.destinations.map(({ text, destination }) => [text, destination] as const))(
    'reads as eth-url-parser does: %s',
    (text, expected) => {
      const { amount, ...rest } = expected as typeof expected & { amount?: string };
      const destination = readEvmDestination(text);
      expect(destination).toEqual(amount === undefined ? rest : { ...rest, amount: BigInt(amount) });
      expect(Object.isFrozen(destination)).toBe(true);
    },
  );

  it('refuses the examples of the standard as they are: a wrong checksum, and a token that is not pinned', () => {
    expect(refusalOf(() => readEvmDestination(fixture.standard.native)).code).toBe('evm-invalid-address');
    expect(refusalOf(() => readEvmDestination(fixture.standard.token)).code).toBe('evm-contract-not-pinned');
  });

  it('reads the scheme in any case, as a URI scheme, and an upper-case address in a payment text', () => {
    const upper = `0x${LOWER.slice(2).toUpperCase()}`;
    expect(readEvmDestination(`Ethereum:${upper}`)).toMatchObject({ kind: 'erc681', recipient: ADDRESS });
    expect(readEvmDestination(`${TOKEN}?address=${upper}`)).toMatchObject({ recipient: ADDRESS });
  });

  it('names the gas parameters it ignores, and does not read them', () => {
    const { ignored } = readEvmDestination(`${NATIVE}?gas=x&value=1&gasLimit=&gasPrice=1e9`) as { ignored?: unknown };
    expect(ignored).toEqual(['gas', 'gasLimit', 'gasPrice']);
    expect(Object.isFrozen(ignored)).toBe(true);
  });

  it.each<[title: string, code: string, text: unknown]>([
    ['nothing', 'evm-invalid-destination', ''],
    ['no text', 'evm-invalid-destination', undefined],
    ['an object', 'evm-invalid-destination', { toString: null }],
    ['a text above 2048 characters', 'evm-invalid-destination', `${NATIVE}?gas=${'1'.repeat(2048)}`],
    ['an ENS name', 'evm-invalid-destination', 'example.eth'],
    ['a Bitcoin URI', 'evm-invalid-destination', 'bitcoin:bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'],
    ['an address without 0x', 'evm-invalid-destination', LOWER.slice(2)],
    ['an upper-case 0X', 'evm-invalid-destination', `0X${LOWER.slice(2)}`],
    ['an address with a wrong checksum', 'evm-invalid-address', WRONG],
    ['a short address', 'evm-invalid-address', LOWER.slice(0, -1)],
    ['a transaction hash', 'evm-invalid-address', `0x${'ab'.repeat(32)}`],
    ['the zero address', 'evm-invalid-recipient', ZERO],
    // The target of a payment text.
    ['no target', 'evm-invalid-destination', 'ethereum:'],
    ['no target after pay-', 'evm-invalid-destination', 'ethereum:pay-@1'],
    ['an ENS name as target', 'evm-destination-name', 'ethereum:example.eth?value=1'],
    ['an ENS name after pay-', 'evm-destination-name', 'ethereum:pay-example.eth'],
    ['another prefix than pay-', 'evm-destination-name', `ethereum:foo-${ADDRESS}`],
    ['two slashes after the scheme', 'evm-invalid-destination', `ethereum://${ADDRESS}`],
    ['a target with a wrong checksum', 'evm-invalid-address', `ethereum:${WRONG}`],
    ['a short target', 'evm-invalid-address', NATIVE.slice(0, -1)],
    ['the zero address as target', 'evm-invalid-recipient', `ethereum:${ZERO}`],
    ['native coins to a pinned token', 'evm-invalid-recipient', `ethereum:${ZCHF}?value=1`],
    // The chain.
    ['an unknown chain', 'evm-unsupported-chain', `${NATIVE}@11155111`],
    ['a simulated chain', 'evm-unsupported-chain', `${NATIVE}@900000001`],
    ['an empty chain id', 'evm-unsupported-chain', `${NATIVE}@`],
    ['a hex chain id', 'evm-unsupported-chain', `${NATIVE}@0x1`],
    ['a chain id with a leading zero', 'evm-unsupported-chain', `${NATIVE}@01`],
    ['two chain ids', 'evm-unsupported-chain', `${NATIVE}@1@56`],
    // The function and its token.
    ['an approval', 'evm-destination-function', `ethereum:${ZCHF}/approve?address=${ADDRESS}&uint256=1`],
    ['another case of transfer', 'evm-destination-function', `ethereum:${ZCHF}/Transfer?address=${ADDRESS}`],
    ['an empty function', 'evm-destination-function', `${NATIVE}/`],
    ['a token that is not pinned', 'evm-contract-not-pinned', `${NATIVE}/transfer?address=${ADDRESS}`],
    ['a token of another chain', 'evm-contract-not-pinned', `ethereum:${ZCHF}@56/transfer?address=${ADDRESS}`],
    // The parameters.
    ['an unknown parameter', 'evm-destination-parameter', `${NATIVE}?value=1&label=x`],
    ['another case of value', 'evm-destination-parameter', `${NATIVE}?Value=1`],
    ['a token argument on a native payment', 'evm-destination-parameter', `${NATIVE}?uint256=1`],
    ['native coins on a token payment', 'evm-destination-parameter', `${TOKEN}?address=${ADDRESS}&value=1`],
    ['a value twice', 'evm-destination-parameter', `${NATIVE}?value=1&value=1`],
    ['an empty value twice', 'evm-destination-parameter', `${TOKEN}?address=&address=${ADDRESS}`],
    ['a gas parameter twice', 'evm-destination-parameter', `${NATIVE}?gas=1&gas=1`],
    ['a parameter without =', 'evm-destination-parameter', `${NATIVE}?value`],
    ['an empty query', 'evm-destination-parameter', `${NATIVE}?`],
    ['a trailing &', 'evm-destination-parameter', `${NATIVE}?value=1&`],
    ['a token payment without recipient', 'evm-destination-parameter', `${TOKEN}?uint256=1`],
    ['a token payment without parameters', 'evm-destination-parameter', TOKEN],
    ['the arguments in another order', 'evm-destination-parameter', `${TOKEN}?uint256=1&address=${ADDRESS}`],
    ['an encoded name', 'evm-destination-parameter', `${NATIVE}?%76alue=1`],
    // The recipient of a token payment.
    ['a token recipient by name', 'evm-invalid-address', `${TOKEN}?address=example.eth`],
    ['an empty token recipient', 'evm-invalid-address', `${TOKEN}?address=`],
    ['a token recipient with a wrong checksum', 'evm-invalid-address', `${TOKEN}?address=${WRONG}`],
    ['the zero address as token recipient', 'evm-invalid-recipient', `${TOKEN}?address=${ZERO}`],
    ['a pinned token as token recipient', 'evm-invalid-recipient', `${TOKEN}?address=${ZCHF}`],
    // The amount.
    ['an amount of 2^256', 'evm-destination-amount', `${NATIVE}?value=${1n << 256n}`],
    ['an amount of 10^999', 'evm-destination-amount', `${NATIVE}?value=1e999`],
    ['an exponent of four digits', 'evm-destination-amount', `${NATIVE}?value=0e1000`],
    ['a token amount with a fraction', 'evm-destination-amount', `${TOKEN}?address=${ADDRESS}&uint256=0.5`],
  ])('refuses %s with %s', (_title, code, text) => {
    expect(refusalOf(() => readEvmDestination(text as string)).code).toBe(code);
  });

  it.each(BAD_AMOUNTS)('refuses the amount "%s"', (number) => {
    const text = `${NATIVE}?value=${number}&gas=1`;
    expect(refusalOf(() => readEvmDestination(text)).code).toBe('evm-destination-amount');
  });
});

describe('bindEvmDestination', () => {
  const plain: EvmDestinationAnswer = { kind: 'evmAddress', family: 'evm', normalized: ADDRESS };
  const native = { ...plain, network: 'Polygon', assetId: 'Polygon:POL', amount: '5' };
  const token = { ...plain, network: 'Ethereum', assetId: 'Ethereum:ZCHF', amount: '1500000000000000000' };
  const NATIVE_TEXT = `${NATIVE}@137?value=5`;
  const TOKEN_TEXT = `${TOKEN}?address=${LOWER}&uint256=1.5e18`;

  it('returns the reading of the device when the answer is about the same', () => {
    for (const [text, answer] of [
      [LOWER, plain],
      [LOWER, { ...plain, networks: ['Ethereum'], network: null, assetId: null, amount: null }],
      [NATIVE_TEXT, native],
      [TOKEN_TEXT, token],
      [NATIVE, { ...plain, network: 'Ethereum', assetId: 'Ethereum:ETH' }],
    ] as const) {
      expect(bindEvmDestination(text, answer)).toEqual(readEvmDestination(text));
    }
  });

  it.each<[title: string, mismatch: string, text: string, answer: unknown]>([
    ['no answer', 'kind', LOWER, undefined],
    ['another kind', 'kind', LOWER, { ...plain, kind: 'bitcoinAddress' }],
    ['another family', 'kind', LOWER, { ...plain, family: 'bitcoin' }],
    ['another recipient', 'recipient', LOWER, { ...plain, normalized: ZCHF }],
    ['the contract instead of the recipient', 'recipient', TOKEN_TEXT, { ...token, normalized: ZCHF }],
    ['a recipient that is no text', 'recipient', LOWER, { ...plain, normalized: { toString: null } }],
    ['another chain', 'chain', NATIVE_TEXT, { ...native, network: 'Ethereum' }],
    ['no chain', 'chain', NATIVE_TEXT, { ...native, network: undefined }],
    ['a chain the text does not name', 'chain', LOWER, { ...plain, network: 'Ethereum' }],
    ['another asset', 'asset', TOKEN_TEXT, { ...token, assetId: 'Ethereum:USDT' }],
    ['the native coin for a token', 'asset', TOKEN_TEXT, { ...token, assetId: 'Ethereum:ETH' }],
    ['an asset the text does not name', 'asset', LOWER, { ...plain, assetId: 'Ethereum:ETH' }],
    ['another amount', 'amount', TOKEN_TEXT, { ...token, amount: '1500000000000000001' }],
    ['an amount as number', 'amount', NATIVE_TEXT, { ...native, amount: 5 }],
    ['no amount', 'amount', NATIVE_TEXT, { ...native, amount: null }],
    ['an amount the text does not name', 'amount', LOWER, { ...plain, amount: '1' }],
  ])('refuses %s', (_title, mismatch, text, answer) => {
    const error = refusalOf(() => bindEvmDestination(text, answer as EvmDestinationAnswer));
    expect(error).toBeInstanceOf(EvmDestinationMismatchError);
    expect(error).toMatchObject({ code: 'evm-destination-mismatch', mismatch });
  });

  it('refuses a text the device cannot read, whatever the answer says', () => {
    expect(refusalOf(() => bindEvmDestination('example.eth', plain)).code).toBe('evm-invalid-destination');
  });

  it('names every asset of the package by its network and symbol, each once', () => {
    const names = [
      ...EVM_NETWORKS.map(({ chainId, nativeSymbol }) => `${chainId}:${nativeSymbol}`),
      ...EVM_TOKENS.map(({ chainId, symbol }) => `${chainId}:${symbol}`),
    ];
    expect(new Set(names).size).toBe(names.length);
  });
});
