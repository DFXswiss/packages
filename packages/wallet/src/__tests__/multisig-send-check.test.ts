import type { WalletUltraPrepare } from '@dfx.swiss/core';
import { base64 } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import { bitcoinPsbtTxid, estimateMultisigVsize, verifyMultisigPrepare } from '../index';
import type { MultisigPrepareExpectation } from '../index';
import { bitcoinOutputScript } from '../signing/bitcoin-psbt';
import { DESTINATION } from './hardware/fixtures';
import { derivations, multisigPrepare, WALLET } from './multisig-fixtures';

// What `MultisigSend` checks of a prepared payment before any key signs it.

const EXPECTED: MultisigPrepareExpectation = {
  destination: DESTINATION,
  amount: 50_000n,
  feeRate: { satPerVb: 2, exact: true },
  changeIndexes: [0],
};
const PREPARE = multisigPrepare();
const OTHER = WALLET.address(0, 9).address;
const check = (prepare: WalletUltraPrepare, expected: Partial<MultisigPrepareExpectation> = {}) =>
  verifyMultisigPrepare(WALLET, prepare, { ...EXPECTED, ...expected });
const input = (change: object) => ({ ...PREPARE, inputs: [{ ...PREPARE.inputs[0], ...change }, PREPARE.inputs[1]] });
const output = (i: number, change: object, prepare = PREPARE) => ({
  ...prepare,
  outputs: prepare.outputs.map((entry, at) => (at === i ? { ...entry, ...change } : entry)),
});
const mismatch = (message: string | RegExp) =>
  expect.objectContaining({
    code: 'prepare-mismatch',
    message: typeof message === 'string' ? message : expect.stringMatching(message),
  });

describe('verifyMultisigPrepare', () => {
  it('takes a payment that is what was asked for, and answers what it spends and pays', () => {
    const summary = check(PREPARE);
    expect(summary.fee).toBe(612n);
    expect(check({ ...PREPARE, txid: PREPARE.txid.toUpperCase() })).toEqual(summary);
    // The change at another unused index the view lists, and outputs in the other order.
    expect(check(multisigPrepare({ changeIndex: 4 }), { changeIndexes: [1, 4] }).outputs[1].changeIndex).toBe(4);
    const tx = Transaction.fromPSBT(base64.decode(PREPARE.psbt));
    const swapped = new Transaction();
    for (const i of [0, 1]) swapped.addInput(tx.getInput(i));
    for (const i of [1, 0]) swapped.addOutput(tx.getOutput(i));
    const psbt = base64.encode(swapped.toPSBT(0));
    const outputs = [...PREPARE.outputs].reverse();
    expect(check({ ...PREPARE, psbt, txid: bitcoinPsbtTxid(psbt), outputs }).outputs[0].change).toBe(true);
  });

  it('takes everything there is less the fee for `max`', () => {
    const prepare = multisigPrepare({ changeIndex: null });
    expect(check(prepare, { amount: 'max' })).toMatchObject({ fee: 526n, outputs: [{ amount: 64_474n }] });
    const named = { ...prepare, changeAddress: WALLET.address(1, 0).address };
    expect(() => check(named, { amount: 'max' })).toThrow(mismatch('The change address differs from the reported one'));
    expect(() => check(PREPARE, { amount: 'max' })).toThrow(mismatch('A max payment must not have change'));
  });

  const CASES: [name: string, prepare: WalletUltraPrepare, message: string | RegExp][] = [
    ['another destination', { ...PREPARE, destination: OTHER }, 'The prepared destination is not the requested one'],
    [
      'fewer inputs',
      { ...PREPARE, inputs: PREPARE.inputs.slice(1) },
      'The PSBT inputs differ from the reported inputs',
    ],
    ['an input of another transaction', input({ txid: '0'.repeat(64) }), 'Input 0 is not the reported outpoint'],
    ['another output of that transaction', input({ vout: 0 }), 'Input 0 is not the reported outpoint'],
    ['an input of another amount', input({ value: 39_999 }), 'Input 0 has another value'],
    ['an input of another address', input({ address: OTHER }), 'Input 0 spends another address than reported'],
    [
      'fewer outputs',
      { ...PREPARE, outputs: PREPARE.outputs.slice(1) },
      'The PSBT outputs differ from the reported outputs',
    ],
    ['an output to another address', output(0, { address: OTHER }), 'Output 0 pays another address than reported'],
    ['an output of another amount', output(1, { value: 1 }), 'Output 1 has another value'],
    ['an output of no known kind', output(1, { kind: 'fee' }), /^Output 1 is neither the destination nor an unused/],
    ['the recipient named as change', output(0, { kind: 'change' }), /^Output 0 is neither the destination nor/],
    ['the change named as recipient', output(1, { kind: 'destination' }), /^Output 1 is neither the destination nor/],
    ['another amount', { ...PREPARE, amount: 49_999 }, 'The amount differs from the reported one'],
    ['another change', { ...PREPARE, change: 1 }, 'The change differs from the reported one'],
    [
      'the recipient named as change address',
      { ...PREPARE, changeAddress: DESTINATION },
      'The change address differs from the reported one',
    ],
    [
      'another own change address than the paid one',
      { ...PREPARE, changeAddress: WALLET.address(1, 1).address },
      'The change address differs from the reported one',
    ],
    [
      'a change without its address',
      { ...PREPARE, changeAddress: null },
      'The change address differs from the reported one',
    ],
    ['another fee', { ...PREPARE, fee: 611 }, 'The fee differs from the reported one'],
    [
      'an amount that was not asked for',
      multisigPrepare({ amount: 49_000 }),
      'The amount differs from the requested one',
    ],
    ['a fee rate that is none', { ...PREPARE, feeRate: 2.05 }, 'Invalid reported fee rate: 2.05'],
    [
      'a fee rate that was not asked for',
      { ...PREPARE, feeRate: 1 },
      /^The fee rate of 1 sat\/vB is not the requested 2/,
    ],
    ['a size that is none', { ...PREPARE, vsize: 306.5 }, /^The reported vsize of 306.5 vB does not fit/],
    [
      'a size too small',
      { ...PREPARE, vsize: 303 },
      /^The reported vsize of 303 vB does not fit the PSBT \(305..306 vB\)/,
    ],
    ['a size too large', { ...PREPARE, vsize: 308 }, /^The reported vsize of 308 vB does not fit/],
    ['a fee too high for the rate', multisigPrepare({ fee: 613 }), /^The fee of 613 sat exceeds 612 sat/],
    ['a fee too low for the rate', multisigPrepare({ fee: 609 }), /^The fee of 609 sat is below 610 sat/],
  ];

  it.each(CASES)('refuses %s', (_name, prepare, message) => {
    expect(() => check(prepare)).toThrow(mismatch(message));
  });

  it('refuses change outside the unused change addresses the view lists', () => {
    const refused = mismatch('Output 1 is neither the destination nor an unused change address of this wallet');
    for (const changeIndexes of [[], [1], [1, 2, 3]]) expect(() => check(PREPARE, { changeIndexes })).toThrow(refused);
    // The right address without its derivation, and an own receive address.
    const unnamed = multisigPrepare({}, { output: ({ script, amount }) => ({ script, amount }) });
    expect(() => check(unnamed)).toThrow(refused);
    const receive = WALLET.address(0, 9);
    const own = { script: receive.script, bip32Derivation: derivations(receive), witnessScript: undefined };
    const toReceive = multisigPrepare({}, { output: (fields, i) => (i === 1 ? { ...fields, ...own } : fields) });
    expect(() => check(output(1, { address: receive.address }, toReceive))).toThrow(refused);
  });

  it('refuses a destination that is a change address of the wallet, which no device would show', () => {
    const change = WALLET.address(1, 3);
    const refused = mismatch('The destination is a change address of this wallet');
    const own = { bip32Derivation: derivations(change) };
    const named = multisigPrepare(
      { destination: change.address },
      { output: (fields, i) => (i === 0 ? { ...fields, ...own } : fields) },
    );
    const expected = { destination: change.address, changeIndexes: [0, 3] };
    expect(() => check(named, expected)).toThrow(refused);
    expect(() => check(multisigPrepare({ destination: change.address }), expected)).toThrow(refused);
    // An own receive address is for the user to decide: every device shows it like any other recipient.
    expect(() => check(multisigPrepare({ destination: OTHER }), { destination: OTHER })).not.toThrow();
  });

  it('refuses two recipients and two change outputs', () => {
    const script = bitcoinOutputScript(DESTINATION, 'regtest');
    const twice = multisigPrepare({}, { output: ({ amount }) => ({ script, amount }) });
    expect(() => check(output(1, { address: DESTINATION, kind: 'destination' }, twice))).toThrow(
      mismatch('The PSBT must pay the destination exactly once'),
    );
    const tx = Transaction.fromPSBT(base64.decode(PREPARE.psbt));
    const change = WALLET.address(1, 1);
    tx.addOutput({ script: change.script, amount: 400n, bip32Derivation: derivations(change) });
    const psbt = base64.encode(tx.toPSBT(0));
    const outputs = [...PREPARE.outputs, { address: change.address, value: 400, kind: 'change' as const }];
    expect(() => check({ ...PREPARE, psbt, txid: bitcoinPsbtTxid(psbt), outputs }, { changeIndexes: [0, 1] })).toThrow(
      mismatch('The PSBT has more than one change output'),
    );
  });

  it('refuses another transaction than the reported one', () => {
    for (const txid of ['0'.repeat(64), undefined as unknown as string]) {
      expect(() => check({ ...PREPARE, txid })).toThrow(expect.objectContaining({ code: 'txid-mismatch' }));
    }
  });

  it('bounds the fee by the class of the rate, and by the limit of the caller', () => {
    expect(() => check(PREPARE, { feeRate: { satPerVb: 3, exact: false } })).not.toThrow();
    expect(() => check(PREPARE, { feeRate: { satPerVb: 1.9, exact: false } })).toThrow(mismatch(/^The fee rate of 2/));
    expect(() => check(PREPARE, { feeRate: { satPerVb: 0, exact: false } })).toThrow(mismatch(/^Invalid reported/));
    expect(() => check(PREPARE, { maxFee: 612n })).not.toThrow();
    expect(() => check(PREPARE, { maxFee: 611n })).toThrow(mismatch('The fee of 612 sat exceeds the limit of 611 sat'));
  });

  it('lets a dropped change go into the fee, and no more', () => {
    // 263 vB without change. With it the payment costs 612 sat, and up to 329 sat of change are not worth an output.
    const dropped = (fee: number) => multisigPrepare({ changeIndex: null, fee, amount: 65_000 - fee });
    const amount = (fee: number) => ({ amount: BigInt(65_000 - fee) });
    expect(check(dropped(941), amount(941)).fee).toBe(941n);
    expect(() => check(dropped(942), amount(942))).toThrow(mismatch(/^The fee of 942 sat exceeds 941 sat/));
    // Everything was asked for: nothing was dropped.
    expect(() => check(dropped(527), { amount: 'max' })).toThrow(mismatch(/^The fee of 527 sat exceeds 526 sat/));
  });
});

describe('estimateMultisigVsize', () => {
  it('is the size wallet-api estimates, with a byte less per signature at the least', () => {
    const { inputs, outputs } = check(PREPARE);
    expect(estimateMultisigVsize({ inputs, outputs })).toEqual({ min: 305, max: 306 });
    const many = { inputs: Array(200).fill(inputs[0]), outputs };
    expect(estimateMultisigVsize(many)).toEqual({ min: 20_897, max: 20_997 });
  });
});
