import { keccak_256 } from '@noble/hashes/sha3';
// Through the package root, as an app uses it: a missing export fails these tests.
import {
  checkEvmTransaction,
  EVM_WITHDRAW_ALL,
  EvmCancelIntent,
  EvmIntent,
  findEvmToken,
  KeyRing,
  PreparedEvmTransaction,
  readEvmDestination,
  signEvmTransaction,
  WalletError,
} from '../index';
import { toChecksumAddress } from '../derivation/evm-keys';
import { EVM_CALLS } from '../evm/evm-calls';
import { bytesToHex, utf8ToBytes } from '../util/bytes';
import derivation from './fixtures/derivation-v1.json';
import fixture from './fixtures/evm-transactions.json';

// The calls of the exchange between ZCHF, FPS and WFPS and of the dEURO savings. The signed bytes of every step come
// from ethers and viem (`evm-transactions.json`); evm-signer.test.ts and evm-wallet-kinds.test.ts sign each of them too,
// the latter with a PRF session, a password session, an e-mail account and imported seeds.

type Fields = Record<string, unknown>;

const ZCHF = '0xB58E61C3098d85632Df34EecfB899A1Ed80921cB';
const FPS = '0x1bA26788dfDe592fec8bcB0Eaff472a42BE341B2';
const WFPS = '0x5052D3Cc819f53116641e89b96Ff4cD1EE80B182';
const DEURO = '0xbA3f535bbCcCcA2A154b573Ca6c5A49BAAE0a3ea';
const SAVINGS_V2 = '0x073493d73258C4BEb6542e8dd3e1b2891C972303';
const SAVINGS_V3 = '0x760233b90e45d186A9A98E911B115F7F4B90d3D9';
const OTHER = '0x00000000219ab540356cBB839Cbe05303d7705Fa';
const PAID = 1000n * 10n ** 18n;
const MINIMUM = 7n * 10n ** 17n;
const UNLIMITED_FROM = 1n << 255n;

const APPROVE_INVEST = 'exchange zchfToFps: approve';
const INVEST = 'exchange zchfToFps: invest';
const REDEEM = 'exchange fpsToZchf: redeem';
const APPROVE_WRAP = 'exchange fpsToWfps: approve';
const WRAP = 'exchange fpsToWfps: wrap';
const UNWRAP = 'exchange wfpsToFps: unwrap';
const APPROVE_SAVE = 'savings v3: approve';
const SAVE = 'savings v3: save';
const WITHDRAW = 'savings v3: withdraw';
const COLLECT = 'savings v3: collect';
const REFRESH = 'savings v3: refresh';
const CLAIM = 'savings v3: claim';
const WITHDRAW_V2 = 'savings v2: withdraw';
const COLLECT_V2 = 'savings v2: collect';
const SPEED_UP_INVEST = 'speedUpExchange: invest';
const SPEED_UP_SAVE = 'speedUpSavings: save';

const keys = KeyRing.fromMnemonic(derivation.vectors[0].mnemonic, { bitcoinNetwork: 'mainnet' });
const SELF = keys.evm(0).address;

/** A vector as the arguments of the signer, with changed fields; `undefined` removes a field. */
function request(name: string, intent: Fields = {}, prepared: Fields = {}) {
  const vector = fixture.vectors.find((entry) => entry.name === name);
  if (!vector) throw new Error(`No vector ${name}`);
  return {
    vector,
    intent: { ...vector.intent, ...intent } as unknown as EvmIntent,
    prepared: { ...vector.prepared, ...prepared } as unknown as PreparedEvmTransaction,
  };
}

/** The code the check refuses with; the signer must refuse with the same one. */
function refusal(name: string, intentChange: Fields, preparedChange: Fields): string | undefined {
  const { intent, prepared } = request(name, intentChange, preparedChange);
  const [checked, signed] = [
    () => checkEvmTransaction(intent, prepared),
    () => signEvmTransaction(keys, { intent, prepared }),
  ].map((run) => {
    try {
      run();
      return undefined;
    } catch (error) {
      expect(error).toBeInstanceOf(WalletError);
      return (error as WalletError).code;
    }
  });
  expect(signed).toBe(checked);
  return checked;
}

const selectorOf = (signature: string) => bytesToHex(keccak_256(utf8ToBytes(signature))).slice(0, 8);
/** The call data of a function: addresses, integers and booleans as one word each. */
const data = (signature: string, ...args: (string | bigint | boolean)[]) =>
  `0x${selectorOf(signature)}${args
    .map((arg) => (typeof arg === 'string' ? arg.slice(2).toLowerCase() : BigInt(arg).toString(16)).padStart(64, '0'))
    .join('')}`;
const approve = (spender: string, amount: bigint) => data('approve(address,uint256)', spender, amount);
const withdraw = (target: string, amount: bigint) => data('withdraw(address,uint192)', target, amount);
const redeem = (target: string, shares: bigint, minimum: bigint) =>
  data('redeemExpected(address,uint256,uint256)', target, shares, minimum);

describe('the calls of the exchange and of savings', () => {
  // Written out from the list of DFXswiss/wallet-api (`ALLOWED_CALLS`), independent of the constants of the package.
  const LIST: [name: string, contract: string, signature: string, selector: string][] = [
    ['approveInvest', ZCHF, 'approve(address,uint256)', '095ea7b3'],
    ['invest', FPS, 'invest(uint256,uint256)', 'd87aa643'],
    ['redeem', FPS, 'redeemExpected(address,uint256,uint256)', '0e89c370'],
    ['approveWrap', FPS, 'approve(address,uint256)', '095ea7b3'],
    ['wrap', WFPS, 'wrap(uint256)', 'ea598cb0'],
    ['unwrap', WFPS, 'unwrap(uint256)', 'de0e9a3e'],
    ['approveSave', DEURO, 'approve(address,uint256)', '095ea7b3'],
    ['save', SAVINGS_V3, 'save(uint192)', 'fd449c14'],
    ['withdrawV3', SAVINGS_V3, 'withdraw(address,uint192)', '1791dc5e'],
    ['refresh', SAVINGS_V3, 'refreshMyBalance()', '85bd12d1'],
    ['claim', SAVINGS_V3, 'claimInterest(address)', '88d742c2'],
    ['withdrawV2', SAVINGS_V2, 'withdraw(address,uint192)', '1791dc5e'],
  ];

  it('are exactly the list of wallet-api, each on one contract of Ethereum and without native coins', () => {
    const calls = EVM_CALLS.filter(({ name }) => name !== 'erc20-transfer');
    expect(calls.map(({ name, contracts, signature, selector }) => [name, contracts, signature, selector])).toEqual(
      LIST.map(([name, address, ...rest]) => [name, [{ chainId: 1, address }], ...rest]),
    );
    for (const call of calls) {
      expect(call.selector).toBe(selectorOf(call.signature));
      expect(call.payable).toBe(false);
      expect(call.action).toBe(call.name);
      expect(call.argumentWords).toBe(call.signature.split(/[(,)]/).filter(Boolean).length - 1);
      expect(Object.isFrozen(call.contracts) && Object.isFrozen(call.contracts[0])).toBe(true);
    }
    for (const [, address] of LIST) expect(address).toBe(toChecksumAddress(address));
  });

  it.each<[vector: string, call: string, contract: string, token: string | undefined, rest: Fields]>([
    [APPROVE_INVEST, 'approveInvest', ZCHF, ZCHF, { spender: FPS }],
    [INVEST, 'invest', FPS, ZCHF, { minimum: MINIMUM }],
    [REDEEM, 'redeem', FPS, FPS, { minimum: MINIMUM }],
    [APPROVE_WRAP, 'approveWrap', FPS, FPS, { spender: WFPS }],
    [WRAP, 'wrap', WFPS, FPS, {}],
    [UNWRAP, 'unwrap', WFPS, WFPS, {}],
    ['exchange wfpsToZchf: unwrap', 'unwrap', WFPS, WFPS, {}],
    ['exchange wfpsToZchf: redeem', 'redeem', FPS, FPS, { minimum: MINIMUM }],
    [APPROVE_SAVE, 'approveSave', DEURO, DEURO, { spender: SAVINGS_V3 }],
    [SAVE, 'save', SAVINGS_V3, DEURO, {}],
    [WITHDRAW, 'withdrawV3', SAVINGS_V3, DEURO, {}],
    [COLLECT, 'withdrawV3', SAVINGS_V3, DEURO, {}],
    [REFRESH, 'refresh', SAVINGS_V3, undefined, {}],
    [CLAIM, 'claim', SAVINGS_V3, undefined, {}],
    [WITHDRAW_V2, 'withdrawV2', SAVINGS_V2, DEURO, {}],
    [COLLECT_V2, 'withdrawV2', SAVINGS_V2, DEURO, {}],
    [SPEED_UP_INVEST, 'invest', FPS, ZCHF, { minimum: MINIMUM }],
    [SPEED_UP_SAVE, 'save', SAVINGS_V3, DEURO, {}],
  ])('signs the step "%s" as ethers and viem do, and says what it does', (name, call, contract, token, rest) => {
    const { vector, intent, prepared } = request(name);
    expect(prepared.to).toBe(contract);
    const summary = checkEvmTransaction(intent, prepared);
    expect(summary).toMatchObject({ call, from: SELF, recipient: SELF, signingHash: vector.signingHash, ...rest });
    expect(summary.amount).toBe(token ? PAID : 0n);
    for (const field of ['spender', 'minimum']) if (!(field in rest)) expect(summary).not.toHaveProperty(field);
    if (token) expect(summary.token).toBe(findEvmToken(1, token as never));
    else expect(summary).not.toHaveProperty('token');
    const { rawTransaction, hash } = signEvmTransaction(keys, { intent, prepared });
    expect({ rawTransaction, hash }).toEqual({ rawTransaction: vector.rawTransaction, hash: vector.hash });
  });

  it('withdraws everything with the largest amount, from both savings contracts', () => {
    expect(EVM_WITHDRAW_ALL).toBe(2n ** 192n - 1n);
    for (const name of [WITHDRAW, WITHDRAW_V2]) {
      const { intent, prepared } = request(
        name,
        { amount: EVM_WITHDRAW_ALL },
        { data: withdraw(SELF, EVM_WITHDRAW_ALL) },
      );
      expect(checkEvmTransaction(intent, prepared).amount).toBe(EVM_WITHDRAW_ALL);
    }
  });

  it('approves up to the bound of the call: below 2^255 for invest and wrap, 2^192-1 for save', () => {
    for (const [name, spender, amount] of [
      [APPROVE_INVEST, FPS, UNLIMITED_FROM - 1n],
      [APPROVE_WRAP, WFPS, UNLIMITED_FROM - 1n],
      [APPROVE_SAVE, SAVINGS_V3, EVM_WITHDRAW_ALL],
    ] as const) {
      const minimum = name === APPROVE_SAVE ? undefined : amount;
      expect(refusal(name, { amount, minimum }, { data: approve(spender, amount) })).toBeUndefined();
    }
  });

  it('are signed on the simulated Ethereum outside Production, and in Production on Ethereum alone', () => {
    const chainId = 900_000_001;
    for (const name of [APPROVE_INVEST, INVEST, SAVE, WITHDRAW_V2]) {
      const { intent, prepared } = request(name, { chainId }, { chainId: `0x${chainId.toString(16)}` });
      const { call, token } = checkEvmTransaction(intent, prepared, { env: 'loc' });
      expect(call).toBe(checkEvmTransaction(request(name).intent, request(name).prepared).call);
      expect(token?.chainId).toBe(chainId);
      expect(refusal(name, { chainId }, { chainId: prepared.chainId })).toBe('evm-unsupported-chain');
    }
  });

  it('cancels a pending call with the cancel every transaction has', () => {
    const { prepared } = request(INVEST);
    const { nonce } = checkEvmTransaction(request(INVEST).intent, prepared);
    const cancel: EvmCancelIntent = {
      action: 'cancel',
      chainId: 1,
      from: SELF,
      replacedNonce: nonce,
      maxFee: 10n ** 18n,
    };
    const stop = { ...prepared, to: SELF, data: '0x' };
    expect(checkEvmTransaction(cancel, stop)).toMatchObject({ call: 'cancel', nonce, amount: 0n });
    expect(() => checkEvmTransaction(cancel, prepared)).toThrow(WalletError);
  });
});

describe('a call that is not what the user confirmed', () => {
  const twice = PAID * 2n;
  const frontend = `0x${'1'.repeat(64)}`;

  it.each<[title: string, code: string, vector: string, intent: Fields, prepared: Fields]>([
    // The binding to the confirmed quote.
    [
      'a lowered minimum of invest',
      'evm-wrong-minimum',
      INVEST,
      {},
      { data: data('invest(uint256,uint256)', PAID, 1n) },
    ],
    ['a minimum of zero', 'evm-wrong-minimum', INVEST, {}, { data: data('invest(uint256,uint256)', PAID, 0n) }],
    [
      'a raised minimum',
      'evm-wrong-minimum',
      INVEST,
      {},
      { data: data('invest(uint256,uint256)', PAID, MINIMUM + 1n) },
    ],
    [
      'another amount of invest',
      'evm-wrong-amount',
      INVEST,
      {},
      { data: data('invest(uint256,uint256)', twice, MINIMUM) },
    ],
    [
      'amount and minimum swapped',
      'evm-wrong-amount',
      INVEST,
      {},
      { data: data('invest(uint256,uint256)', MINIMUM, PAID) },
    ],
    ['a lowered minimum of redeem', 'evm-wrong-minimum', REDEEM, {}, { data: redeem(SELF, PAID, MINIMUM - 1n) }],
    ['other shares of redeem', 'evm-wrong-amount', REDEEM, {}, { data: redeem(SELF, twice, MINIMUM) }],
    ['another amount of wrap', 'evm-wrong-amount', WRAP, {}, { data: data('wrap(uint256)', twice) }],
    ['another amount of unwrap', 'evm-wrong-amount', UNWRAP, {}, { data: data('unwrap(uint256)', twice) }],
    ['another amount of save', 'evm-wrong-amount', SAVE, {}, { data: data('save(uint192)', twice) }],
    ['bits above a uint192', 'evm-wrong-amount', SAVE, {}, { data: data('save(uint192)', PAID + (1n << 192n)) }],
    ['another amount of withdraw', 'evm-wrong-amount', WITHDRAW, {}, { data: withdraw(SELF, twice) }],
    ['everything instead of the amount', 'evm-wrong-amount', WITHDRAW, {}, { data: withdraw(SELF, EVM_WITHDRAW_ALL) }],
    ['everything instead of the interest', 'evm-wrong-amount', COLLECT, {}, { data: withdraw(SELF, EVM_WITHDRAW_ALL) }],
    // Another recipient than the signer.
    ['redeem to another address', 'evm-wrong-recipient', REDEEM, {}, { data: redeem(OTHER, PAID, MINIMUM) }],
    ['withdraw to another address', 'evm-wrong-recipient', WITHDRAW, {}, { data: withdraw(OTHER, PAID) }],
    ['withdraw from V2 to another address', 'evm-wrong-recipient', WITHDRAW_V2, {}, { data: withdraw(OTHER, PAID) }],
    ['claim to another address', 'evm-wrong-recipient', CLAIM, {}, { data: data('claimInterest(address)', OTHER) }],
    [
      'bytes in the padding of the address',
      'evm-dirty-address',
      CLAIM,
      {},
      { data: `0x88d742c201${data('claimInterest(address)', SELF).slice(12)}` },
    ],
    // Approvals: the one spender, the exact amount, never unlimited.
    ['an approval of ZCHF for WFPS', 'evm-wrong-spender', APPROVE_INVEST, {}, { data: approve(WFPS, PAID) }],
    ['an approval of FPS for another address', 'evm-wrong-spender', APPROVE_WRAP, {}, { data: approve(OTHER, PAID) }],
    ['an approval of dEURO for V2', 'evm-wrong-spender', APPROVE_SAVE, {}, { data: approve(SAVINGS_V2, PAID) }],
    ['an approval above the amount', 'evm-wrong-amount', APPROVE_INVEST, {}, { data: approve(FPS, PAID + 1n) }],
    ['an approval below the amount', 'evm-wrong-amount', APPROVE_WRAP, {}, { data: approve(WFPS, PAID - 1n) }],
    ['an approval of zero', 'evm-wrong-amount', APPROVE_SAVE, {}, { data: approve(SAVINGS_V3, 0n) }],
    ['an approval of 2^192', 'evm-wrong-amount', APPROVE_SAVE, {}, { data: approve(SAVINGS_V3, 1n << 192n) }],
    [
      'an unlimited approval',
      'evm-unlimited-approval',
      APPROVE_SAVE,
      {},
      { data: approve(SAVINGS_V3, 2n ** 256n - 1n) },
    ],
    ['an approval of 2^255', 'evm-unlimited-approval', APPROVE_WRAP, {}, { data: approve(WFPS, UNLIMITED_FROM) }],
    [
      'an approval of 2^255, also a confirmed one',
      'evm-unlimited-approval',
      APPROVE_INVEST,
      { amount: UNLIMITED_FROM },
      { data: approve(FPS, UNLIMITED_FROM) },
    ],
    // Another step, contract or function.
    ['the approval instead of the call', 'evm-wrong-contract', INVEST, {}, { to: ZCHF, data: approve(FPS, PAID) }],
    ['the wrap instead of the unwrap', 'evm-unknown-call', UNWRAP, {}, { data: data('wrap(uint256)', PAID) }],
    ['the approval of FPS instead of its sale', 'evm-unknown-call', REDEEM, {}, { data: approve(WFPS, PAID) }],
    ['the sale instead of the purchase', 'evm-unknown-call', INVEST, {}, { data: redeem(SELF, PAID, MINIMUM) }],
    [
      'an ERC-20 transfer',
      'evm-unknown-call',
      APPROVE_WRAP,
      {},
      { data: data('transfer(address,uint256)', OTHER, PAID) },
    ],
    [
      'the claim instead of the reinvestment',
      'evm-unknown-call',
      REFRESH,
      {},
      { data: data('claimInterest(address)', SELF) },
    ],
    ['V2 instead of V3', 'evm-wrong-contract', SAVE, {}, { to: SAVINGS_V2 }],
    ['V3 instead of V2', 'evm-wrong-contract', WITHDRAW_V2, {}, { to: SAVINGS_V3 }],
    ['a sale without a minimum', 'evm-unknown-call', REDEEM, {}, { data: data('redeem(address,uint256)', SELF, PAID) }],
    ['unwrapAndSell', 'evm-unknown-call', UNWRAP, {}, { data: data('unwrapAndSell(uint256)', PAID) }],
    ['depositFor', 'evm-unknown-call', WRAP, {}, { data: data('depositFor(address,uint256)', SELF, PAID) }],
    ['withdrawTo', 'evm-unknown-call', UNWRAP, {}, { data: data('withdrawTo(address,uint256)', SELF, PAID) }],
    [
      'permit',
      'evm-unknown-call',
      APPROVE_SAVE,
      {},
      {
        data: data(
          'permit(address,address,uint256,uint256,uint8,bytes32,bytes32)',
          ...[SELF, SAVINGS_V3, PAID, 1n, 27n, 1n, 1n],
        ),
      },
    ],
    ['save for another address', 'evm-unknown-call', SAVE, {}, { data: data('save(address,uint192)', OTHER, PAID) }],
    [
      'save with a frontend code',
      'evm-unknown-call',
      SAVE,
      {},
      { data: data('save(uint192,bytes32)', PAID, frontend) },
    ],
    [
      'withdraw with a frontend code',
      'evm-unknown-call',
      WITHDRAW,
      {},
      { data: data('withdraw(address,uint192,bytes32)', SELF, PAID, frontend) },
    ],
    ['adjust', 'evm-unknown-call', SAVE, {}, { data: data('adjust(uint192)', PAID) }],
    ['save at V2', 'evm-unknown-call', WITHDRAW_V2, {}, { data: data('save(uint192)', PAID) }],
    ['adjust at V2', 'evm-unknown-call', WITHDRAW_V2, {}, { data: data('adjust(uint192)', PAID) }],
    ['refresh at V2', 'evm-unknown-call', COLLECT_V2, {}, { data: data('refreshMyBalance()') }],
    ['claim at V2', 'evm-unknown-call', WITHDRAW_V2, {}, { data: data('claimInterest(address)', SELF) }],
    // The shape of the transaction.
    ['native coins on invest', 'evm-unexpected-value', INVEST, {}, { value: '0x1' }],
    ['native coins on an approval', 'evm-unexpected-value', APPROVE_SAVE, {}, { value: '0x1' }],
    ['native coins on refresh', 'evm-unexpected-value', REFRESH, {}, { value: '0x1' }],
    ['a trailing byte', 'evm-call-data-length', SAVE, {}, { data: `${data('save(uint192)', PAID)}00` }],
    ['a trailing word on refresh', 'evm-call-data-length', REFRESH, {}, { data: data('refreshMyBalance()', 0n) }],
    ['a missing argument', 'evm-call-data-length', INVEST, {}, { data: data('invest(uint256,uint256)', PAID) }],
    ['no call data', 'evm-unknown-call', REFRESH, {}, { data: '0x' }],
    ['another chain', 'evm-wrong-chain', INVEST, {}, { chainId: '0x89' }],
    ['another chain, also a confirmed one', 'evm-contract-not-pinned', WRAP, { chainId: 137 }, { chainId: '0x89' }],
    ['another sender', 'evm-wrong-sender', CLAIM, {}, { from: OTHER }],
    ['a fee above the confirmed one', 'evm-fee-too-high', INVEST, { maxFee: 1n }, {}],
    // A speed-up: the same call with the nonce it replaces.
    ['a speed-up with the next nonce', 'evm-wrong-nonce', SPEED_UP_INVEST, {}, { nonce: '0xd' }],
    ['a speed-up of savings with another nonce', 'evm-wrong-nonce', SPEED_UP_SAVE, {}, { nonce: '0xb' }],
    [
      'a speed-up with a lowered minimum',
      'evm-wrong-minimum',
      SPEED_UP_INVEST,
      {},
      { data: data('invest(uint256,uint256)', PAID, 1n) },
    ],
  ])('is refused: %s (%s)', (_title, code, name, intentChange, preparedChange) => {
    expect(refusal(name, intentChange, preparedChange)).toBe(code);
  });

  it.each<[title: string, code: string, vector: string, intent: Fields]>([
    ['an unknown route', 'evm-invalid-intent', INVEST, { route: 'zchfToWfps' }],
    ['a route that names an object property', 'evm-invalid-intent', INVEST, { route: 'constructor' }],
    ['a missing route', 'evm-invalid-intent', INVEST, { route: undefined }],
    ['a step of another route', 'evm-invalid-intent', INVEST, { step: 'redeem' }],
    ['a step that names an object property', 'evm-invalid-intent', INVEST, { step: 'toString' }],
    ['a step that is no text', 'evm-invalid-intent', INVEST, { step: { toString: null } }],
    ['an amount of zero', 'evm-invalid-intent', INVEST, { amount: 0n }],
    ['a missing amount', 'evm-invalid-intent', SAVE, { amount: undefined }],
    ['an amount as number', 'evm-invalid-intent', SAVE, { amount: 1 }],
    ['a minimum of zero', 'evm-invalid-intent', INVEST, { minimum: '0' }],
    ['a missing minimum', 'evm-invalid-intent', REDEEM, { minimum: undefined }],
    ['a missing minimum, also of an approval', 'evm-invalid-intent', APPROVE_INVEST, { minimum: undefined }],
    ['a minimum below the amount from FPS to WFPS', 'evm-invalid-intent', WRAP, { minimum: MINIMUM }],
    ['a minimum below the amount from WFPS to FPS', 'evm-invalid-intent', UNWRAP, { minimum: MINIMUM }],
    ['an unknown savings contract', 'evm-invalid-intent', SAVE, { version: 'v1' }],
    ['a deposit into V2', 'evm-invalid-intent', SAVE, { version: 'v2' }],
    ['an approval for V2', 'evm-invalid-intent', APPROVE_SAVE, { version: 'v2' }],
    ['a reinvestment at V2', 'evm-invalid-intent', REFRESH, { version: 'v2' }],
    ['a claim at V2', 'evm-invalid-intent', CLAIM, { version: 'v2' }],
    ['an amount above 2^192-1', 'evm-invalid-intent', SAVE, { amount: EVM_WITHDRAW_ALL + 1n }],
    ['an approval above 2^192-1', 'evm-invalid-intent', APPROVE_SAVE, { amount: EVM_WITHDRAW_ALL + 1n }],
    ['collecting everything', 'evm-invalid-intent', COLLECT, { amount: EVM_WITHDRAW_ALL }],
    ['collecting everything at V2', 'evm-invalid-intent', COLLECT_V2, { amount: EVM_WITHDRAW_ALL }],
    ['an amount of refresh', 'evm-unexpected-field', REFRESH, { amount: PAID }],
    ['an amount of claim', 'evm-unexpected-field', CLAIM, { amount: PAID }],
    ['a minimum of savings', 'evm-unexpected-field', SAVE, { minimum: PAID }],
    ['a recipient', 'evm-unexpected-field', REDEEM, { recipient: OTHER }],
    ['a field the device does not know', 'evm-unexpected-field', INVEST, { slippage: 50 }],
    ['a token of a payment', 'evm-unexpected-field', INVEST, { asset: { token: ZCHF } }],
    ['a savings contract on an exchange', 'evm-unexpected-field', INVEST, { version: 'v3' }],
    ['a route on savings', 'evm-unexpected-field', SAVE, { route: 'zchfToFps' }],
    ['a nonce to replace on an exchange', 'evm-unexpected-field', INVEST, { replacedNonce: 12n }],
    ['a nonce to replace on savings', 'evm-unexpected-field', SAVE, { replacedNonce: 12n }],
    ['a speed-up without it', 'evm-missing-replaced-nonce', SPEED_UP_INVEST, { replacedNonce: undefined }],
    ['a savings speed-up without it', 'evm-missing-replaced-nonce', SPEED_UP_SAVE, { replacedNonce: undefined }],
  ])('cannot be confirmed: %s (%s)', (_title, code, name, intentChange) => {
    expect(refusal(name, intentChange, {})).toBe(code);
  });

  it('is found with inherited and hidden fields too, and every field is read once', () => {
    const { intent, prepared, vector } = request(INVEST);
    expect(signEvmTransaction(keys, { intent: Object.create(intent), prepared }).hash).toBe(vector.hash);
    const low = Object.defineProperty({ ...intent }, 'minimum', { value: 1n, enumerable: false }) as EvmIntent;
    expect(() => checkEvmTransaction(low, prepared)).toThrow(expect.objectContaining({ code: 'evm-wrong-minimum' }));

    const reads: string[] = [];
    const recorded = new Proxy(intent, {
      get: (target, name) => {
        reads.push(String(name));
        return Reflect.get(target, name);
      },
    });
    checkEvmTransaction(recorded, prepared);
    expect(new Set(reads).size).toBe(reads.length);
    expect(reads).toEqual(expect.arrayContaining(['route', 'step', 'amount', 'minimum']));
  });

  it('is not signed as a payment either: a transfer opens none of these calls', () => {
    for (const [name, token] of [
      [APPROVE_INVEST, ZCHF],
      [APPROVE_WRAP, FPS],
      [WRAP, WFPS],
      [APPROVE_SAVE, DEURO],
    ]) {
      const { vector } = request(name);
      const { chainId, from, accountIndex, maxFee } = vector.intent;
      const intent = {
        ...{ action: 'transfer', chainId, from, accountIndex, maxFee },
        ...{ asset: { token }, recipient: OTHER, amount: PAID },
      } as EvmIntent;
      const { prepared } = request(name);
      expect(() => checkEvmTransaction(intent, prepared)).toThrow(
        expect.objectContaining({ code: 'evm-unknown-call' }),
      );
    }
  });
});

describe('an ordinary payment to a contract of the exchange or of savings', () => {
  const { chainId, from, accountIndex, maxFee } = request(SAVE).vector.intent;
  const payment = { action: 'transfer', chainId, from, accountIndex, maxFee, amount: PAID };
  /** The intent and the matching transaction, so that nothing but the recipient can be refused. */
  const pay = (asset: 'native' | { token: string }, recipient: string) => {
    const transaction =
      asset === 'native'
        ? { to: recipient, value: `0x${PAID.toString(16)}`, data: '0x' }
        : { to: asset.token, value: '0x0', data: data('transfer(address,uint256)', recipient, PAID) };
    const { prepared } = request(SAVE, {}, transaction);
    return { intent: { ...payment, asset, recipient } as EvmIntent, prepared };
  };

  it.each([
    ['ZCHF', ZCHF],
    ['FPS', FPS],
    ['WFPS', WFPS],
    ['dEURO', DEURO],
    ['savings V2', SAVINGS_V2],
    ['savings V3', SAVINGS_V3],
  ])('is refused: %s', (_name, recipient) => {
    const refused = expect.objectContaining({ code: 'evm-invalid-recipient' });
    for (const asset of ['native', { token: DEURO }] as const) {
      const { intent, prepared } = pay(asset, recipient);
      expect(() => checkEvmTransaction(intent, prepared)).toThrow(refused);
      expect(() => signEvmTransaction(keys, { intent, prepared })).toThrow(refused);
      const speedUp = { ...intent, action: 'speedUp', replacedNonce: 12n } as EvmIntent;
      expect(() => checkEvmTransaction(speedUp, prepared)).toThrow(refused);
      const lowerCase = pay(asset, recipient.toLowerCase());
      expect(() => checkEvmTransaction(lowerCase.intent, lowerCase.prepared)).toThrow(refused);
      // The simulated Ethereum has the same contracts.
      const onSimulated = { ...intent, chainId: 900_000_001 } as EvmIntent;
      const transaction = { ...prepared, chainId: `0x${(900_000_001).toString(16)}` };
      expect(() => checkEvmTransaction(onSimulated, transaction, { env: 'dev' })).toThrow(refused);
    }
    expect(() => readEvmDestination(`ethereum:${recipient}?value=1`, { env: 'dev' })).toThrow(refused);
    expect(() => readEvmDestination(`ethereum:${recipient}?value=1`)).toThrow(refused);
    expect(() => readEvmDestination(`ethereum:${DEURO}/transfer?address=${recipient}`)).toThrow(refused);
  });

  it('is signed to any other address, and to the same address on another chain', () => {
    for (const asset of ['native', { token: DEURO }] as const) {
      const { intent, prepared } = pay(asset, OTHER);
      expect(checkEvmTransaction(intent, prepared).recipient).toBe(OTHER);
    }
    const { intent, prepared } = pay('native', SAVINGS_V3);
    const onPolygon = { ...intent, chainId: 137 } as EvmIntent;
    expect(checkEvmTransaction(onPolygon, { ...prepared, chainId: '0x89' }).recipient).toBe(SAVINGS_V3);
  });
});
