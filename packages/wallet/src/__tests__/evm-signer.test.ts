import { keccak_256 } from '@noble/hashes/sha3';
// Through the package root, as an app uses it: a missing export fails these tests.
import * as wallet from '../index';
import {
  checkEvmTransaction,
  EVM_NETWORKS,
  EVM_SIMULATED_NETWORKS,
  EVM_SIMULATED_TOKENS,
  EVM_TOKENS,
  EvmCancelIntent,
  evmNetworksOf,
  EvmSpeedUpIntent,
  EvmTransferIntent,
  findEvmNetwork,
  findEvmToken,
  KeyRing,
  PreparedEvmTransaction,
  signEvmTransaction,
  WalletError,
} from '../index';
import { toChecksumAddress } from '../derivation/evm-keys';
import { abiAddress, abiUint256, EVM_CALLS, evmCall } from '../evm/evm-calls';
import { checkEvmTransactionWith } from '../evm/evm-check';
import { recoverEvmSender } from '../evm/evm-transaction';
import { bytesToHex, hexToBytes, utf8ToBytes } from '../util/bytes';
import derivation from './fixtures/derivation-v1.json';
import fixture from './fixtures/evm-transactions.json';

type Fields = Record<string, unknown>;

const rings = derivation.vectors.map(({ mnemonic }) => KeyRing.fromMnemonic(mnemonic, { bitcoinNetwork: 'mainnet' }));

/** A vector as the arguments of the signer, with changed fields; `undefined` removes a field. */
function request(name: string, intent: Fields = {}, prepared: Fields = {}) {
  const vector = fixture.vectors.find((entry) => entry.name === name);
  if (!vector) throw new Error(`No vector ${name}`);
  return {
    keys: rings[vector.mnemonic],
    vector,
    // Typed as the payment most tests change; the vectors of the replacements are the other members of `EvmIntent`.
    intent: { ...vector.intent, ...intent } as unknown as EvmTransferIntent,
    prepared: { ...vector.prepared, ...prepared } as unknown as PreparedEvmTransaction,
  };
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    return (error as WalletError).code;
  }
}

/** ABI words: an address or an integer, left-padded to 32 bytes. */
const word = (value: string | bigint) =>
  (typeof value === 'string' ? value.slice(2).toLowerCase() : value.toString(16)).padStart(64, '0');
const transferData = (recipient: string, amount: bigint) => `0xa9059cbb${word(recipient)}${word(amount)}`;

const NATIVE = 'Ethereum: EIP-1559, native';
const TOKEN = 'Ethereum: EIP-1559, ZCHF';
const LEGACY = 'BNB Smart Chain: legacy, native';
const SPEED_UP = 'Speed-up: EIP-1559, native';
const SPEED_UP_TOKEN = 'Speed-up: EIP-1559, ZCHF';
const SPEED_UP_LEGACY = 'Speed-up: legacy, USDT';
const CANCEL = 'Cancel: EIP-1559';
const CANCEL_LEGACY = 'Cancel: legacy';
const { recipient: RECIPIENT, from: TOKEN_SENDER } = request(TOKEN).intent;
const ZCHF = '0xB58E61C3098d85632Df34EecfB899A1Ed80921cB';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const OTHER = '0x00000000219ab540356cBB839Cbe05303d7705Fa';
const AMOUNT = 1_234_567n;
/** A JSON value that throws a TypeError when it is turned into a text. */
const TEXTLESS = JSON.parse('{"toString":null}');
/** The address with the case of every letter turned round: mixed case without a valid checksum. */
const wrongChecksum = (address: string) =>
  `0x${address.slice(2).replace(/[a-z]/gi, (c) => (c < 'a' ? c.toLowerCase() : c.toUpperCase()))}`;

describe('signEvmTransaction', () => {
  it.each(fixture.vectors.map(({ name }) => name))('signs as ethers and viem do: %s', (name) => {
    const { keys, vector, intent, prepared } = request(name);
    const signed = signEvmTransaction(keys, { intent, prepared });
    expect(signed).toEqual({ rawTransaction: vector.rawTransaction, hash: vector.hash, from: vector.intent.from });
    expect(checkEvmTransaction(intent, prepared).signingHash).toBe(vector.signingHash);
  });

  it('covers every network, both types and both kinds of transfer with the vectors', () => {
    const covered = new Set(
      fixture.vectors.map(({ intent, prepared }) => `${intent.chainId} ${prepared.type} ${typeof intent.asset}`),
    );
    for (const { chainId, transactionTypes } of EVM_NETWORKS) {
      for (const type of transactionTypes) {
        for (const asset of ['string', 'object']) {
          expect(covered).toContain(`${chainId} ${type === 'legacy' ? '0x0' : '0x2'} ${asset}`);
        }
      }
    }
  });

  it('keeps the EVM addresses of the frozen derivation, and every signature recovers to one of them', () => {
    derivation.vectors.forEach((vector, i) => {
      for (const { index, address } of vector.evm) {
        expect(rings[i].evm(index).address).toBe(address);
        const { intent, prepared } = request(NATIVE, { from: address, accountIndex: index }, { from: address });
        const signed = signEvmTransaction(rings[i], { intent, prepared });
        expect(signed.from).toBe(rings[i].evm(index).address);
        expect(recoverEvmSender(hexToBytes(signed.rawTransaction.slice(2)))).toBe(address);
      }
    });
  });

  it('takes the amounts as bigint, lower-case addresses, an empty access list and account 0 by default', () => {
    const { keys, vector, intent, prepared } = request(NATIVE);
    const lower = (address: string) => address.toLowerCase();
    const variant = {
      intent: {
        ...intent,
        accountIndex: undefined,
        from: lower(intent.from),
        recipient: lower(intent.recipient),
        amount: BigInt(intent.amount),
        maxFee: BigInt(intent.maxFee),
      },
      prepared: { ...prepared, from: lower(prepared.from), to: lower(prepared.to), accessList: [] },
    };
    expect(signEvmTransaction(keys, variant).rawTransaction).toBe(vector.rawTransaction);
  });

  it('refuses a key that is not the confirmed sender, and a wiped ring', () => {
    const { keys, intent, prepared } = request(NATIVE);
    expect(codeOf(() => signEvmTransaction(rings[1], { intent, prepared }))).toBe('evm-wrong-sender');
    const other = { ...intent, accountIndex: 1 };
    expect(codeOf(() => signEvmTransaction(keys, { intent: other, prepared }))).toBe('evm-wrong-sender');
    const invalid = { ...intent, accountIndex: -1 };
    expect(codeOf(() => signEvmTransaction(keys, { intent: invalid, prepared }))).toBe('invalid-derivation-path');
    const ring = keys.withBitcoinNetwork('mutinynet');
    expect(signEvmTransaction(ring, { intent, prepared }).from).toBe(intent.from);
    ring.wipe();
    expect(codeOf(() => signEvmTransaction(ring, { intent, prepared }))).toBe('keyring-wiped');
  });

  it('reads every field once, so an object that answers differently later changes nothing', () => {
    const { keys, vector, intent, prepared } = request(NATIVE);
    const reads = new Map<string, number>();
    const once = <T extends object>(kind: string, source: T): T => {
      const copy = {};
      for (const [name, value] of Object.entries(source)) {
        const get = () => {
          reads.set(`${kind}.${name}`, (reads.get(`${kind}.${name}`) ?? 0) + 1);
          return value;
        };
        Object.defineProperty(copy, name, { get, enumerable: true });
      }
      return copy as T;
    };
    const signed = signEvmTransaction(keys, { intent: once('intent', intent), prepared: once('prepared', prepared) });
    expect(signed.rawTransaction).toBe(vector.rawTransaction);
    expect(reads.size).toBe(Object.keys(intent).length + Object.keys(prepared).length);
    expect([...reads.values()].every((count) => count === 1)).toBe(true);
  });

  it('takes an intent, an asset and a transaction whose fields are getters of a class, inherited or hidden', () => {
    const { keys, vector, intent, prepared } = request(TOKEN);
    class Token {
      get token() {
        return ZCHF;
      }
    }
    class Payment {
      get action() {
        return 'transfer' as const;
      }
      get asset() {
        return new Token();
      }
      get amount() {
        return intent.amount;
      }
      chainId = intent.chainId;
      from = intent.from;
      recipient = intent.recipient;
      maxFee = intent.maxFee;
    }
    // A property descriptor without `enumerable` is a hidden field.
    const hidden = Object.create(
      null,
      Object.fromEntries(Object.entries(prepared).map(([name, value]) => [name, { value }])),
    ) as PreparedEvmTransaction;
    for (const given of [
      { intent: { ...intent, asset: new Token() }, prepared },
      { intent: new Payment(), prepared },
      { intent: Object.create(intent) as EvmTransferIntent, prepared: Object.create(prepared) },
      { intent, prepared: hidden },
    ]) {
      expect(signEvmTransaction(keys, given).rawTransaction).toBe(vector.rawTransaction);
    }
  });

  describe('with getters that change their answer', () => {
    const good = request(TOKEN);
    const evil = request('Base: EIP-1559, USDC');
    /** Every field of `names` answers `first` once and `later` from then on. */
    const changing = <T extends object>(first: T, later: object, names: readonly string[] = Object.keys(first)): T => {
      const copy = { ...first };
      for (const name of names) {
        let reads = 0;
        const get = () => (reads++ === 0 ? first : later)[name as never];
        Object.defineProperty(copy, name, { get, enumerable: true });
      }
      return copy;
    };

    it('signs what was checked, not what a field answers later', () => {
      const asset = changing(good.intent.asset as { token: string }, evil.intent.asset as { token: string });
      const given = () => ({
        intent: changing({ ...good.intent, asset }, evil.intent),
        prepared: changing(good.prepared, evil.prepared),
      });
      expect(signEvmTransaction(good.keys, given()).rawTransaction).toBe(good.vector.rawTransaction);
    });

    it.each([
      ...['chainId', 'from', 'asset'].map((name) => ['intent', name] as const),
      ...['chainId', 'from', 'to'].map((name) => ['prepared', name] as const),
    ])('refuses when %s.%s first answers something else', (kind, name) => {
      const given = {
        intent: kind === 'intent' ? changing(evil.intent, good.intent, [name]) : good.intent,
        prepared: kind === 'prepared' ? changing(evil.prepared, good.prepared, [name]) : good.prepared,
      };
      const others = kind === 'intent' ? good.intent : good.prepared;
      const target = kind === 'intent' ? given.intent : given.prepared;
      for (const [field, value] of Object.entries(others)) {
        if (field !== name) Object.assign(target, { [field]: value });
      }
      expect(codeOf(() => signEvmTransaction(good.keys, given))).toMatch(/^evm-/);
    });
  });

  it.each<[title: string, code: string, make: (intent: unknown, prepared: unknown) => unknown]>([
    ['null', 'evm-invalid-intent', () => null],
    ['nothing', 'evm-invalid-intent', () => undefined],
    ['a number', 'evm-invalid-intent', () => 5],
    ['a text', 'evm-invalid-intent', () => 'request'],
    ['a list', 'evm-invalid-intent', (intent, prepared) => [intent, prepared]],
    ['a request without intent', 'evm-invalid-intent', (_, prepared) => ({ prepared })],
    ['an intent of null', 'evm-invalid-intent', (_, prepared) => ({ intent: null, prepared })],
    ['an intent that is a text', 'evm-invalid-intent', (_, prepared) => ({ intent: 'transfer', prepared })],
    ['an intent that is a list', 'evm-invalid-intent', (intent, prepared) => ({ intent: [intent], prepared })],
    ['a request without transaction', 'evm-unsupported-type', (intent) => ({ intent })],
    ['a transaction of null', 'evm-unsupported-type', (intent) => ({ intent, prepared: null })],
    ['a transaction as text', 'evm-unsupported-type', (intent) => ({ intent, prepared: '0x02' })],
    ['a transaction as list', 'evm-unsupported-type', (intent, prepared) => ({ intent, prepared: [prepared] })],
  ])('refuses %s with %s', (_title, code, make) => {
    const { keys, intent, prepared } = request(NATIVE);
    expect(codeOf(() => signEvmTransaction(keys, make(intent, prepared) as never))).toBe(code);
  });

  it('is the only EVM signer the package exports', () => {
    const names = Object.keys(wallet).filter((name) => /evm|eip|typed|personal/i.test(name));
    expect(names.sort()).toEqual([
      'EVM_CONFIRMATION_DOMAIN',
      'EVM_NETWORKS',
      'EVM_SIMULATED_NETWORKS',
      'EVM_SIMULATED_TOKENS',
      'EVM_TOKENS',
      'EVM_WITHDRAW_ALL',
      'EvmDestinationMismatchError',
      'EvmPaymentRefusedError',
      'EvmSend',
      'EvmSubmitError',
      'bindEvmDestination',
      'checkEvmTransaction',
      'eip191MessageHash',
      'emailEvmConfirmer',
      'evmConfirmationDigest',
      'evmNetworksOf',
      'findEvmNetwork',
      'findEvmToken',
      'readEvmDestination',
      'signEvmTransaction',
    ]);
  });

  it('lets no signed bytes out when their signature names another sender than the confirmed one', () => {
    // The ring claims the address of another one, whose request is valid; the key it signs with stays its own.
    const { intent, prepared } = request(NATIVE);
    const other = rings[1].evm(0);
    const address = jest.spyOn(rings[0], 'evm').mockReturnValue(other);
    const forOther = {
      intent: { ...intent, from: other.address },
      prepared: { ...prepared, from: other.address },
    };
    let signed: unknown;
    let refusal: unknown;
    try {
      signed = signEvmTransaction(rings[0], forOther);
    } catch (error) {
      refusal = error;
    } finally {
      address.mockRestore();
    }
    expect(signed).toBeUndefined();
    expect(refusal).toBeInstanceOf(WalletError);
    expect(refusal).toMatchObject({ code: 'evm-signature-invalid', message: 'The signature is wrong' });
    // The same request is signed by the ring it belongs to.
    expect(signEvmTransaction(rings[1], forOther).from).toBe(other.address);
  });
});

describe('checkEvmTransaction', () => {
  it('says what a native transfer does', () => {
    const { intent, prepared, vector } = request(NATIVE);
    const summary = checkEvmTransaction(intent, prepared);
    expect(summary).toEqual({
      network: EVM_NETWORKS[0],
      type: 'eip1559',
      call: 'native-transfer',
      from: intent.from,
      recipient: RECIPIENT,
      amount: 10n ** 18n,
      nonce: 0n,
      gasLimit: 21_000n,
      maxFeePerGas: 30_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFee: 630_000_000_000_000n,
      signingHash: vector.signingHash,
    });
    expect(Object.isFrozen(summary)).toBe(true);
  });

  it('says what a token transfer and a legacy transaction do', () => {
    const token = request(TOKEN);
    expect(checkEvmTransaction(token.intent, token.prepared)).toMatchObject({
      call: 'erc20-transfer',
      recipient: RECIPIENT,
      amount: AMOUNT,
      token: { chainId: 1, address: ZCHF, symbol: 'ZCHF', decimals: 18 },
    });
    const legacy = request(LEGACY);
    const summary = checkEvmTransaction(legacy.intent, legacy.prepared);
    expect(summary).toMatchObject({ type: 'legacy', maxFeePerGas: 3_000_000_000n, maxFee: 63_000_000_000_000n });
    expect(summary).not.toHaveProperty('maxPriorityFeePerGas');
    expect(summary).not.toHaveProperty('token');
  });

  it('builds a speed-up and a cancel from what the device kept of the payment', () => {
    const { keys, intent, prepared } = request(TOKEN);
    const { nonce } = checkEvmTransaction(intent, prepared);
    const faster = request(SPEED_UP_TOKEN);
    const speedUp: EvmSpeedUpIntent = {
      ...intent,
      action: 'speedUp',
      replacedNonce: nonce,
      maxFee: faster.intent.maxFee,
    };
    expect(checkEvmTransaction(speedUp, faster.prepared)).toMatchObject({
      call: 'erc20-transfer',
      recipient: RECIPIENT,
      amount: AMOUNT,
      token: { symbol: 'ZCHF' },
      nonce,
    });
    expect(signEvmTransaction(keys, { intent: speedUp, prepared: faster.prepared }).hash).toBe(faster.vector.hash);

    const stop = request(CANCEL);
    const { chainId, from } = intent;
    const cancel: EvmCancelIntent = {
      action: 'cancel',
      chainId,
      from,
      replacedNonce: nonce,
      maxFee: stop.intent.maxFee,
    };
    const summary = checkEvmTransaction(cancel, stop.prepared);
    expect(summary).toMatchObject({ call: 'cancel', from, recipient: from, amount: 0n, nonce });
    expect(summary).not.toHaveProperty('token');
    expect(signEvmTransaction(keys, { intent: cancel, prepared: stop.prepared }).hash).toBe(stop.vector.hash);
  });

  it('takes the highest nonce of EIP-2681, 2^64-2, in a payment and in a replacement', () => {
    const nonce = (1n << 64n) - 2n;
    const transfer = request(NATIVE, {}, { nonce: '0xfffffffffffffffe' });
    expect(checkEvmTransaction(transfer.intent, transfer.prepared).nonce).toBe(nonce);
    const cancel = request(CANCEL, { replacedNonce: nonce }, { nonce: '0xfffffffffffffffe' });
    expect(checkEvmTransaction(cancel.intent, cancel.prepared).nonce).toBe(nonce);
  });

  const maxFee = BigInt(request(NATIVE).vector.intent.maxFee);
  const dirtyAddress = `0xa9059cbb01${word(RECIPIENT).slice(2)}${word(AMOUNT)}`;

  it.each<[title: string, code: string, vector: string, intent: Fields, prepared: Fields]>([
    // What the user confirmed cannot be signed at all.
    ['an unknown action', 'evm-invalid-intent', NATIVE, { action: 'approve' }, {}],
    ['an unsupported chain', 'evm-unsupported-chain', NATIVE, { chainId: 11155111 }, { chainId: '0xaa36a7' }],
    ['a chain id as text', 'evm-unsupported-chain', NATIVE, { chainId: '1' }, {}],
    ['an asset that is neither', 'evm-invalid-intent', NATIVE, { asset: 'ETH' }, {}],
    ['a missing asset', 'evm-invalid-intent', NATIVE, { asset: null }, {}],
    ['a token without address', 'evm-invalid-address', NATIVE, { asset: {} }, {}],
    ['a sender that is no address', 'evm-invalid-address', NATIVE, { from: '0x12' }, {}],
    ['a recipient with a wrong checksum', 'evm-invalid-address', NATIVE, { recipient: OTHER.replace('c', 'C') }, {}],
    ['the zero address', 'evm-invalid-recipient', NATIVE, { recipient: `0x${'0'.repeat(40)}` }, {}],
    ['a pinned token as recipient', 'evm-invalid-recipient', NATIVE, { recipient: USDC }, { to: USDC }],
    ['an amount of zero', 'evm-invalid-intent', NATIVE, { amount: '0' }, { value: '0x0' }],
    ['a negative amount', 'evm-invalid-intent', NATIVE, { amount: -1n }, {}],
    ['an amount of 257 bits', 'evm-invalid-intent', NATIVE, { amount: 1n << 256n }, {}],
    ['an amount as number', 'evm-invalid-intent', NATIVE, { amount: 1 }, {}],
    ['an amount with leading zeros', 'evm-invalid-intent', NATIVE, { amount: '01' }, {}],
    ['an amount of 79 digits', 'evm-invalid-intent', NATIVE, { amount: '1'.repeat(79) }, {}],
    ['a missing maximum fee', 'evm-invalid-intent', NATIVE, { maxFee: undefined }, {}],
    // Values that cannot be turned into a text: the refusal is the documented one all the same.
    ['an action without a text', 'evm-invalid-intent', NATIVE, { action: TEXTLESS }, {}],
    ['a chain id without a text', 'evm-unsupported-chain', NATIVE, { chainId: TEXTLESS }, {}],
    ['a type without a text', 'evm-unsupported-type', NATIVE, {}, { type: TEXTLESS }],
    ['an account index without a text', 'evm-invalid-intent', NATIVE, { accountIndex: TEXTLESS }, {}],
    ['an account index of null', 'evm-invalid-intent', NATIVE, { accountIndex: null }, {}],
    ['an asset that is a list', 'evm-invalid-intent', NATIVE, { asset: [ZCHF] }, {}],
    ['an account index as text', 'evm-invalid-intent', NATIVE, { accountIndex: '0' }, {}],
    ['a sender without a text', 'evm-invalid-address', NATIVE, { from: TEXTLESS }, {}],
    ['a token without a text', 'evm-invalid-address', NATIVE, { asset: { token: TEXTLESS } }, {}],
    ['an asset without a text', 'evm-unexpected-field', NATIVE, { asset: TEXTLESS }, {}],
    ['an amount without a text', 'evm-invalid-intent', NATIVE, { amount: TEXTLESS }, {}],
    ['a replaced nonce without a text', 'evm-invalid-intent', CANCEL, { replacedNonce: TEXTLESS }, {}],
    ['a prepared chain id without a text', 'evm-invalid-quantity', NATIVE, {}, { chainId: TEXTLESS }],
    ['a nonce without a text', 'evm-invalid-quantity', NATIVE, {}, { nonce: TEXTLESS }],
    ['a prepared recipient without a text', 'evm-invalid-address', NATIVE, {}, { to: TEXTLESS }],
    ['data without a text', 'evm-invalid-call-data', NATIVE, {}, { data: TEXTLESS }],
    ['an access list without a text', 'evm-access-list', NATIVE, {}, { accessList: TEXTLESS }],
    ['an unknown field without a text', 'evm-unexpected-field', NATIVE, {}, { memo: TEXTLESS }],
    // Fields the device does not know for the action.
    ['a misspelt account index', 'evm-unexpected-field', NATIVE, { acountIndex: 1 }, {}],
    ['a misspelt account index on a speed-up', 'evm-unexpected-field', SPEED_UP, { acountIndex: 1 }, {}],
    ['a misspelt account index on a cancel', 'evm-unexpected-field', CANCEL, { acountIndex: 1 }, {}],
    ['a cancel with a recipient', 'evm-unexpected-field', CANCEL, { recipient: OTHER }, {}],
    ['a cancel with an amount', 'evm-unexpected-field', CANCEL, { amount: 0n }, {}],
    ['a cancel with an asset', 'evm-unexpected-field', CANCEL, { asset: 'native' }, {}],
    ['a token with more than its contract', 'evm-unexpected-field', TOKEN, { asset: { token: ZCHF, chainId: 56 } }, {}],
    // The type.
    ['a missing type', 'evm-unsupported-type', NATIVE, {}, { type: undefined }],
    ['type 1', 'evm-unsupported-type', NATIVE, {}, { type: '0x1' }],
    ['a blob transaction', 'evm-unsupported-type', NATIVE, {}, { type: '0x3' }],
    ['a type 4 transaction', 'evm-unsupported-type', NATIVE, {}, { type: '0x4' }],
    ['a type that names an object property', 'evm-unsupported-type', NATIVE, {}, { type: 'constructor' }],
    ['a legacy transaction on Ethereum', 'evm-type-not-allowed', NATIVE, {}, { type: '0x0', gasPrice: '0x1' }],
    // Fields the device does not know, or that belong to another type.
    ['an authorization list', 'evm-unexpected-field', NATIVE, {}, { authorizationList: [] }],
    ['a gas price on type 2', 'evm-unexpected-field', NATIVE, {}, { gasPrice: '0x1' }],
    ['a fee ceiling on a legacy one', 'evm-unexpected-field', LEGACY, {}, { maxFeePerGas: '0x1' }],
    ['an access list', 'evm-access-list', NATIVE, {}, { accessList: [{ address: USDC, storageKeys: [] }] }],
    ['an access list that is no list', 'evm-access-list', NATIVE, {}, { accessList: { length: 0 } }],
    // Chain, sender, nonce, contract creation.
    ['another chain id', 'evm-wrong-chain', NATIVE, {}, { chainId: '0x38' }],
    ['another sender', 'evm-wrong-sender', NATIVE, {}, { from: OTHER }],
    ['a sender with a wrong checksum', 'evm-invalid-address', NATIVE, {}, { from: wrongChecksum(TOKEN_SENDER) }],
    ['a prepared recipient with a wrong checksum', 'evm-invalid-address', NATIVE, {}, { to: wrongChecksum(OTHER) }],
    ['a contract with a wrong checksum', 'evm-invalid-address', TOKEN, {}, { to: wrongChecksum(ZCHF) }],
    ['a missing nonce', 'evm-missing-nonce', NATIVE, {}, { nonce: undefined }],
    ['a null nonce', 'evm-missing-nonce', NATIVE, {}, { nonce: null }],
    ['no recipient', 'evm-contract-creation', NATIVE, {}, { to: undefined }],
    ['a null recipient', 'evm-contract-creation', NATIVE, {}, { to: null }],
    ['an empty recipient', 'evm-contract-creation', NATIVE, {}, { to: '' }],
    ['an empty hex recipient', 'evm-contract-creation', NATIVE, {}, { to: '0x' }],
    // Numbers.
    ['a decimal nonce', 'evm-invalid-quantity', NATIVE, {}, { nonce: '1' }],
    ['a nonce as number', 'evm-invalid-quantity', NATIVE, {}, { nonce: 1 }],
    ['a nonce with a leading zero', 'evm-invalid-quantity', NATIVE, {}, { nonce: '0x01' }],
    ['a nonce without digits', 'evm-invalid-quantity', NATIVE, {}, { nonce: '0x' }],
    ['a nonce of 65 bits', 'evm-invalid-quantity', NATIVE, {}, { nonce: `0x1${'0'.repeat(16)}` }],
    ['the nonce 2^64-1', 'evm-invalid-quantity', NATIVE, {}, { nonce: `0x${'f'.repeat(16)}` }],
    ['an upper-case value', 'evm-invalid-quantity', NATIVE, {}, { value: '0xDE0B6B3A7640000' }],
    ['a value of 257 bits', 'evm-invalid-quantity', NATIVE, {}, { value: `0x1${'0'.repeat(64)}` }],
    ['a missing gas limit', 'evm-invalid-quantity', NATIVE, {}, { gasLimit: undefined }],
    ['a gas limit below 21000', 'evm-invalid-gas-limit', NATIVE, {}, { gasLimit: '0x5207' }],
    ['a gas limit above 2^24', 'evm-invalid-gas-limit', NATIVE, {}, { gasLimit: '0x1000001' }],
    ['a missing gas price', 'evm-invalid-quantity', LEGACY, {}, { gasPrice: undefined }],
    // Fees.
    ['a tip above the ceiling', 'evm-priority-fee-too-high', NATIVE, {}, { maxPriorityFeePerGas: '0x6fc23ac01' }],
    ['a fee one wei above the confirmed one', 'evm-fee-too-high', NATIVE, { maxFee: maxFee - 1n }, {}],
    ['a legacy fee above the confirmed one', 'evm-fee-too-high', LEGACY, {}, { gasPrice: '0xb2d05e01' }],
    // A native transfer.
    ['another recipient', 'evm-wrong-recipient', NATIVE, {}, { to: OTHER }],
    ['another amount', 'evm-wrong-amount', NATIVE, {}, { value: '0xde0b6b3a7640001' }],
    ['call data on a native transfer', 'evm-unexpected-call-data', NATIVE, {}, { data: '0x00' }],
    ['data without 0x', 'evm-invalid-call-data', NATIVE, {}, { data: '' }],
    ['data of half a byte', 'evm-invalid-call-data', NATIVE, {}, { data: '0x0' }],
    ['missing data', 'evm-invalid-call-data', NATIVE, {}, { data: undefined }],
    ['data of 1029 bytes', 'evm-invalid-call-data', TOKEN, {}, { data: `0xa9059cbb${'00'.repeat(1025)}` }],
    ['data of 1028 bytes', 'evm-call-data-length', TOKEN, {}, { data: `0xa9059cbb${'00'.repeat(1024)}` }],
    // A token transfer.
    ['a token that is not pinned', 'evm-contract-not-pinned', TOKEN, { asset: { token: OTHER } }, { to: OTHER }],
    ['a token of another network', 'evm-contract-not-pinned', LEGACY, { asset: { token: ZCHF } }, { to: ZCHF }],
    ['another token contract', 'evm-wrong-contract', TOKEN, {}, { to: USDC }],
    ['the recipient instead of the contract', 'evm-wrong-contract', TOKEN, {}, { to: RECIPIENT }],
    ['an approval', 'evm-unknown-call', TOKEN, {}, { data: `0x095ea7b3${word(RECIPIENT)}${word(AMOUNT)}` }],
    ['no call data', 'evm-unknown-call', TOKEN, {}, { data: '0x' }],
    ['a cut selector', 'evm-unknown-call', TOKEN, {}, { data: '0xa9059c' }],
    ['short call data', 'evm-call-data-length', TOKEN, {}, { data: transferData(RECIPIENT, AMOUNT).slice(0, -2) }],
    ['trailing call data', 'evm-call-data-length', TOKEN, {}, { data: `${transferData(RECIPIENT, AMOUNT)}00` }],
    ['bytes in the address padding', 'evm-dirty-address', TOKEN, {}, { data: dirtyAddress }],
    ['another token recipient', 'evm-wrong-recipient', TOKEN, {}, { data: transferData(OTHER, AMOUNT) }],
    ['another token amount', 'evm-wrong-amount', TOKEN, {}, { data: transferData(RECIPIENT, AMOUNT + 1n) }],
    ['native coins on a token transfer', 'evm-unexpected-value', TOKEN, {}, { value: '0x1' }],
    // A replacement: the nonce it replaces, and no other.
    ['a transfer that names a nonce to replace', 'evm-unexpected-field', NATIVE, { replacedNonce: 0n }, {}],
    ['a speed-up without it', 'evm-missing-replaced-nonce', SPEED_UP, { replacedNonce: undefined }, {}],
    ['a cancel without it', 'evm-missing-replaced-nonce', CANCEL, { replacedNonce: undefined }, {}],
    ['a cancel with null for it', 'evm-missing-replaced-nonce', CANCEL, { replacedNonce: null }, {}],
    ['a replaced nonce as number', 'evm-invalid-intent', CANCEL, { replacedNonce: 9 }, {}],
    ['a replaced nonce in hex', 'evm-invalid-intent', CANCEL, { replacedNonce: '0x9' }, {}],
    ['the replaced nonce 2^64-1', 'evm-invalid-intent', CANCEL, { replacedNonce: (1n << 64n) - 1n }, {}],
    ['a speed-up with the next nonce', 'evm-wrong-nonce', SPEED_UP, {}, { nonce: '0x1' }],
    ['a token speed-up with the next nonce', 'evm-wrong-nonce', SPEED_UP_TOKEN, {}, { nonce: '0xa' }],
    ['a legacy speed-up with an earlier nonce', 'evm-wrong-nonce', SPEED_UP_LEGACY, {}, { nonce: '0x12b' }],
    ['a cancel with the next nonce', 'evm-wrong-nonce', CANCEL, {}, { nonce: '0xa' }],
    ['a legacy cancel with the next nonce', 'evm-wrong-nonce', CANCEL_LEGACY, {}, { nonce: '0x12d' }],
    ['a speed-up without a nonce', 'evm-missing-nonce', SPEED_UP, {}, { nonce: undefined }],
    // A speed-up is checked like the payment it replaces.
    ['a speed-up of zero', 'evm-invalid-intent', SPEED_UP, { amount: 0n }, { value: '0x0' }],
    ['a speed-up to another recipient', 'evm-wrong-recipient', SPEED_UP, {}, { to: OTHER }],
    ['a speed-up of another amount', 'evm-wrong-amount', SPEED_UP, {}, { value: '0x1' }],
    ['a speed-up of another token', 'evm-wrong-contract', SPEED_UP_TOKEN, {}, { to: USDC }],
    ['a speed-up above the confirmed fee', 'evm-fee-too-high', SPEED_UP, { maxFee }, {}],
    // A cancel moves nothing, to nobody but the sender.
    ['a cancel with a value', 'evm-wrong-amount', CANCEL, {}, { value: '0x1' }],
    ['a legacy cancel with a value', 'evm-wrong-amount', CANCEL_LEGACY, {}, { value: '0x1' }],
    ['a cancel to another address', 'evm-wrong-recipient', CANCEL, {}, { to: OTHER }],
    ['a legacy cancel to another address', 'evm-wrong-recipient', CANCEL_LEGACY, {}, { to: OTHER }],
    ['a cancel with call data', 'evm-unexpected-call-data', CANCEL, {}, { data: transferData(OTHER, AMOUNT) }],
    ['a cancel that calls a token', 'evm-unexpected-call-data', CANCEL, {}, { to: ZCHF, data: dirtyAddress }],
    ['a cancel for another sender', 'evm-wrong-sender', CANCEL, {}, { from: OTHER }],
    ['a cancel above the confirmed fee', 'evm-fee-too-high', CANCEL, { maxFee }, {}],
    ['a cancel without a maximum fee', 'evm-invalid-intent', CANCEL, { maxFee: undefined }, {}],
    ['a legacy cancel on Ethereum', 'evm-type-not-allowed', CANCEL_LEGACY, { chainId: 1 }, { chainId: '0x1' }],
  ])('refuses %s with %s', (_title, code, name, intentChange, preparedChange) => {
    const { keys, intent, prepared } = request(name, intentChange, preparedChange);
    expect(codeOf(() => checkEvmTransaction(intent, prepared))).toBe(code);
    // The signer refuses the same, so nothing the check refuses is ever signed.
    expect(codeOf(() => signEvmTransaction(keys, { intent, prepared }))).toBe(code);
  });

  it('refuses a known field that does not belong there also when it is hidden or inherited', () => {
    const { intent, prepared } = request(NATIVE);
    const hidden = Object.defineProperty({ ...intent }, 'replacedNonce', { value: 0n });
    const inherited = Object.assign(Object.create({ gasPrice: '0x1' }), prepared);
    expect(codeOf(() => checkEvmTransaction(hidden, prepared))).toBe('evm-unexpected-field');
    expect(codeOf(() => checkEvmTransaction(intent, inherited))).toBe('evm-unexpected-field');
  });

  it('does not show the name of an unknown field, however long it is', () => {
    const { intent, prepared } = request(TOKEN);
    const long = { [`secret${'k'.repeat(1_000_000)}`]: 1 };
    for (const run of [
      () => checkEvmTransaction({ ...intent, ...long }, prepared),
      () => checkEvmTransaction({ ...intent, asset: { token: ZCHF, ...long } }, prepared),
      () => checkEvmTransaction(intent, { ...prepared, ...long }),
    ]) {
      let message = '';
      try {
        run();
      } catch (error) {
        expect(error).toMatchObject({ code: 'evm-unexpected-field' });
        ({ message } = error as WalletError);
      }
      expect(message).toMatch(/^There is an unknown field in .{1,40}$/);
    }
  });

  it('turns an object that cannot be read into its own refusal, without the foreign message', () => {
    const { keys, intent, prepared } = request(TOKEN);
    const throwing = () => {
      throw new TypeError('secret');
    };
    const getter = <T extends object>(source: T, name: string): T =>
      Object.defineProperty({ ...source }, name, { get: throwing, enumerable: true });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const gone = revoked.proxy as never;
    for (const given of [
      { intent: getter(intent, 'amount'), prepared },
      { intent: getter(intent, 'memo'), prepared },
      { intent: new Proxy(intent, { ownKeys: throwing }), prepared },
      { intent: { ...intent, asset: getter({ token: ZCHF }, 'token') }, prepared },
      { intent: { ...intent, asset: gone }, prepared },
      { intent: gone, prepared },
      { intent, prepared: getter(prepared, 'to') },
      { intent, prepared: new Proxy(prepared, { get: throwing }) },
      { intent, prepared: { ...prepared, accessList: gone } },
      { intent, prepared: { ...prepared, accessList: new Proxy([], { get: throwing }) } },
      getter({ prepared }, 'intent') as never,
      gone,
    ]) {
      let refusal: unknown;
      try {
        signEvmTransaction(keys, given);
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(WalletError);
      expect(refusal).toMatchObject({ code: 'evm-unreadable-input', message: 'The given object cannot be read' });
      expect((refusal as WalletError).cause).toBeUndefined();
    }
    expect(codeOf(() => checkEvmTransaction(intent, prepared, gone))).toBe('evm-unreadable-input');
  });

  it('refuses an unknown field by the rule of the README: own, enumerable, named by a text, with a value', () => {
    const { intent, prepared } = request(NATIVE);
    const passes = [
      { ...intent, memo: undefined },
      { ...intent, [Symbol('memo')]: 1 },
      Object.defineProperty({ ...intent }, 'memo', { value: 1 }),
      Object.assign(Object.create({ memo: 1 }), intent),
    ];
    for (const given of passes) expect(checkEvmTransaction(given, prepared).recipient).toBe(RECIPIENT);
    for (const memo of [null, 0, '']) {
      expect(codeOf(() => checkEvmTransaction({ ...intent, memo } as never, prepared))).toBe('evm-unexpected-field');
    }
  });

  it('refuses missing objects with a code', () => {
    const { intent, prepared } = request(NATIVE);
    expect(codeOf(() => checkEvmTransaction(undefined as never, prepared))).toBe('evm-invalid-intent');
    expect(codeOf(() => checkEvmTransaction(intent, null as never))).toBe('evm-unsupported-type');
  });
});

describe('networks and pinned tokens', () => {
  it('signs for six mainnets, with legacy transactions on BNB Smart Chain only', () => {
    expect(EVM_NETWORKS.map(({ chainId, blockchain, nativeSymbol }) => [chainId, blockchain, nativeSymbol])).toEqual([
      [1, 'Ethereum', 'ETH'],
      [56, 'BinanceSmartChain', 'BNB'],
      [137, 'Polygon', 'POL'],
      [42161, 'Arbitrum', 'ETH'],
      [10, 'Optimism', 'ETH'],
      [8453, 'Base', 'ETH'],
    ]);
    for (const { chainId, transactionTypes } of EVM_NETWORKS) {
      expect(transactionTypes).toEqual(chainId === 56 ? ['eip1559', 'legacy'] : ['eip1559']);
    }
    expect(findEvmNetwork(56)?.blockchain).toBe('BinanceSmartChain');
    expect(findEvmNetwork(5)).toBeUndefined();
  });

  it('pins every token once, in EIP-55 spelling, on a known network, and freezes the lists', () => {
    const keys = EVM_TOKENS.map(({ chainId, address }) => `${chainId} ${address}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const token of EVM_TOKENS) {
      expect(findEvmNetwork(token.chainId)).toBeDefined();
      expect(token.address).toBe(toChecksumAddress(token.address));
      expect(token.decimals).toBeGreaterThanOrEqual(0);
      expect(Object.isFrozen(token)).toBe(true);
    }
    expect(findEvmToken(1, ZCHF)).toMatchObject({ symbol: 'ZCHF', decimals: 18 });
    expect(findEvmToken(56, ZCHF)).toBeUndefined();
    for (const list of [EVM_TOKENS, EVM_NETWORKS, ...EVM_NETWORKS, ...EVM_NETWORKS.map((n) => n.transactionTypes)]) {
      expect(Object.isFrozen(list)).toBe(true);
    }
  });

  it('has FPS and WFPS on Ethereum, WFPS on Polygon and ZCHF on all six networks', () => {
    const chainsOf = (symbol: string) => EVM_TOKENS.filter((t) => t.symbol === symbol).map((t) => t.chainId);
    expect(chainsOf('FPS')).toEqual([1]);
    expect(chainsOf('WFPS')).toEqual([1, 137]);
    expect(chainsOf('ZCHF')).toEqual([1, 10, 56, 137, 8453, 42161]);
  });
});

describe('the chains of an environment', () => {
  const OTHERS = ['dev', 'stg', 'loc'] as const;
  const simulated = fixture.simulated.map((vector) => ({
    ...vector,
    intent: vector.intent as unknown as EvmTransferIntent,
    prepared: vector.prepared as unknown as PreparedEvmTransaction,
  }));

  it('are the simulated ones outside Production, with the coins, the types and the contracts of the mainnets', () => {
    for (const env of OTHERS) {
      const networks = evmNetworksOf(env);
      expect(networks).toBe(EVM_SIMULATED_NETWORKS);
      expect(networks.map((n) => ({ ...n, chainId: n.chainId - 900_000_000 }))).toEqual(EVM_NETWORKS);
    }
    expect(evmNetworksOf('prd')).toBe(EVM_NETWORKS);
    expect(evmNetworksOf('test' as never)).toEqual([]);
    expect(EVM_SIMULATED_TOKENS.map((t) => ({ ...t, chainId: t.chainId - 900_000_000 }))).toEqual(EVM_TOKENS);
    expect(findEvmToken(900_000_001, ZCHF)).toMatchObject({ chainId: 900_000_001, symbol: 'ZCHF', decimals: 18 });
    expect(findEvmToken(900_000_056, ZCHF)).toBeUndefined();
    expect(findEvmNetwork(900_000_056, 'dev')?.blockchain).toBe('BinanceSmartChain');
    for (const list of [EVM_SIMULATED_NETWORKS, EVM_SIMULATED_TOKENS]) {
      expect([list, ...list].every((entry) => Object.isFrozen(entry))).toBe(true);
    }
  });

  it.each(simulated.map((vector) => [vector.name, vector] as const))(
    'signs as ethers and viem do, and never in Production: %s',
    (_name, { mnemonic, intent, prepared, rawTransaction, hash, signingHash }) => {
      const keys = rings[mnemonic];
      for (const env of OTHERS) {
        const { from } = intent;
        expect(signEvmTransaction(keys, { intent, prepared, env })).toEqual({ rawTransaction, hash, from });
        expect(checkEvmTransaction(intent, prepared, { env }).signingHash).toBe(signingHash);
      }
      for (const env of ['prd', undefined, 'test'] as never[]) {
        expect(codeOf(() => signEvmTransaction(keys, { intent, prepared, env }))).toBe('evm-unsupported-chain');
        expect(codeOf(() => checkEvmTransaction(intent, prepared, { env }))).toBe('evm-unsupported-chain');
      }
    },
  );

  it.each(OTHERS)('are never a mainnet in %s', (env) => {
    for (const { name } of fixture.vectors) {
      const { keys, intent, prepared } = request(name);
      expect(codeOf(() => signEvmTransaction(keys, { intent, prepared, env }))).toBe('evm-unsupported-chain');
    }
  });

  it('do not mix: the transaction must be for the chain of the intent, whatever the environment', () => {
    const { intent, prepared } = simulated.find(({ name }) => name.endsWith('ZCHF')) as (typeof simulated)[number];
    const mainnet = { ...prepared, chainId: '0x1' };
    expect(codeOf(() => checkEvmTransaction(intent, mainnet, { env: 'dev' }))).toBe('evm-wrong-chain');
    const onMainnet = request(TOKEN);
    expect(codeOf(() => checkEvmTransaction(onMainnet.intent, prepared, { env: 'prd' }))).toBe('evm-wrong-chain');
    // A token of another mainnet is no contract of the simulated one either.
    const usdt = { ...intent, asset: { token: '0x55d398326f99059fF775485246999027B3197955' } };
    const call = { ...prepared, to: usdt.asset.token };
    expect(codeOf(() => checkEvmTransaction(usdt, call, { env: 'dev' }))).toBe('evm-contract-not-pinned');
    const toToken = { ...intent, asset: 'native' as const, recipient: ZCHF };
    expect(codeOf(() => checkEvmTransaction(toToken, prepared, { env: 'dev' }))).toBe('evm-invalid-recipient');
  });
});

describe('the list of allowed calls', () => {
  it('is a frozen constant with the selectors of the named functions', () => {
    // The calls after the first one: evm-deuro-frankencoin.test.ts.
    expect(EVM_CALLS.map(({ name }) => name)).toEqual([
      'erc20-transfer',
      ...['approveInvest', 'invest', 'redeem', 'approveWrap', 'wrap', 'unwrap', 'approveSave', 'save'],
      ...['withdrawV3', 'refresh', 'claim', 'withdrawV2'],
    ]);
    expect(Object.isFrozen(EVM_CALLS)).toBe(true);
    for (const call of EVM_CALLS) {
      expect(Object.isFrozen(call)).toBe(true);
      expect(call.selector).toBe(bytesToHex(keccak_256(utf8ToBytes(call.signature))).slice(0, 8));
    }
  });

  // How a later call is added: one more descriptor in the constant list. Here the list is a constant of the test,
  // handed to the package-internal check; nothing registers a call with the package.
  const VAULT = toChecksumAddress(`0x${'ab'.repeat(20)}`);
  const deposit = evmCall<{ receiver: string; minimum: bigint }>({
    name: 'test-deposit',
    action: 'transfer',
    contracts: [{ chainId: 1, address: VAULT }],
    signature: 'deposit(uint256,address)',
    selector: bytesToHex(keccak_256(utf8ToBytes('deposit(uint256,address)'))).slice(0, 8),
    argumentWords: 2,
    payable: true,
    decode: (args) => ({ minimum: abiUint256(args, 0), receiver: abiAddress(args, 1) }),
    check: ({ receiver, minimum }, intent, value) => {
      if (receiver !== intent.recipient) throw new WalletError('test-receiver');
      if (minimum !== intent.amount || value !== intent.amount) throw new WalletError('test-amount');
    },
  });
  const EXTENDED = Object.freeze([...EVM_CALLS, deposit]);
  const data = (minimum: bigint, receiver: string) => `0x${deposit.selector}${word(minimum)}${word(receiver)}`;
  const toVault = (prepared: Fields = {}, intent: Fields = {}) =>
    request(
      TOKEN,
      { asset: { token: VAULT }, ...intent },
      { to: VAULT, value: `0x${AMOUNT.toString(16)}`, data: data(AMOUNT, RECIPIENT), ...prepared },
    );

  it('takes a further contract, function and argument check as one more descriptor', () => {
    const { intent, prepared } = toVault();
    const { summary } = checkEvmTransactionWith(EXTENDED, intent, prepared);
    expect(summary).toMatchObject({ call: 'test-deposit', from: TOKEN_SENDER, recipient: RECIPIENT, amount: AMOUNT });
    expect(summary.token).toBeUndefined();

    const refused = (...changes: Parameters<typeof toVault>) => {
      const changed = toVault(...changes);
      return codeOf(() => checkEvmTransactionWith(EXTENDED, changed.intent, changed.prepared));
    };
    expect(refused({ data: data(AMOUNT, OTHER) })).toBe('test-receiver');
    expect(refused({ value: '0x1' })).toBe('test-amount');
    expect(refused({ data: transferData(RECIPIENT, AMOUNT) })).toBe('evm-unknown-call');
    expect(refused({ data: `${data(AMOUNT, RECIPIENT)}00` })).toBe('evm-call-data-length');
    // The entry of one contract does not open its function on another one.
    expect(refused({ to: ZCHF }, { asset: { token: ZCHF } })).toBe('evm-unknown-call');
    // A call of another kind of intent does not serve this one.
    const { intent: transfer, prepared: call } = toVault();
    const otherAction = [{ ...deposit, action: 'deposit' as never }];
    expect(codeOf(() => checkEvmTransactionWith(otherAction, transfer, call))).toBe('evm-contract-not-pinned');
  });

  it('stays closed for the public functions, whatever a caller passes along', () => {
    const { keys, intent, prepared } = toVault();
    const check = checkEvmTransaction as (...args: unknown[]) => unknown;
    const sign = signEvmTransaction as (...args: unknown[]) => unknown;
    expect(codeOf(() => check(intent, prepared, EXTENDED))).toBe('evm-contract-not-pinned');
    expect(codeOf(() => sign(keys, { intent, prepared, calls: EXTENDED }, EXTENDED))).toBe('evm-contract-not-pinned');
    expect(() => (EVM_CALLS as unknown[]).push(deposit)).toThrow(TypeError);
    expect(() => (EVM_TOKENS as unknown[]).push({ chainId: 1, address: VAULT })).toThrow(TypeError);
  });
});
