import type {
  WalletApi,
  WalletBitcoinChildPaysForParentPrepare,
  WalletBitcoinPackageFee,
  WalletBitcoinSpeedUpPrepare,
  WalletTransactionConfirmation,
} from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { sha256 } from '@noble/hashes/sha2';
import { RawTx, SigHash, Transaction } from '@scure/btc-signer';
import { base64 } from '@scure/base';
import { findBitcoinKey, KeyRing, withPrivateKey, type OwnBitcoinKey } from '../derivation/keyring';
import {
  BitcoinSend,
  BitcoinSubmitError,
  estimateBitcoinVsize,
  MAX_SPEED_UP_VERSIONS,
  mnemonicFromPrfV1,
  P2WPKH_OUTPUT_VBYTES,
  PRF_OUTPUT_BYTES,
  verifyBitcoinChildPaysForParentPrepare,
  verifyBitcoinSpeedUpPrepare,
  type PreparedBitcoinSpeedUp,
} from '../index';
import {
  bitcoinOutputScript,
  bitcoinSignatureFault,
  btcSignerNetwork,
  describeBitcoinPsbt,
  signBitcoinPsbt,
} from '../signing/bitcoin-psbt';
import * as psbtSigning from '../signing/bitcoin-psbt';
import { WalletError } from '../util/errors';
import { FOREIGN_SCRIPT, fundingTransaction, type FundingTransaction } from './bitcoin-funding';
import { once } from './helpers/once';

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const DEST = 'bcrt1p8wpt9v4frpf3tkn0srd97pksgsxc5hs52lafxwru9kgeephvs7rqjeprhg';
const NETWORK = btcSignerNetwork('regtest');

/** A password session: the ring of the seed its password opens. */
function passwordRing(): KeyRing {
  return KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'loc' });
}

/** A PRF session: the ring derived from the PRF output of its passkey. */
function prfRing(): KeyRing {
  return KeyRing.fromMnemonic(mnemonicFromPrfV1(new Uint8Array(PRF_OUTPUT_BYTES).fill(7)), {
    bitcoinNetwork: 'regtest',
    env: 'loc',
  });
}

/** A P2WPKH address of someone else: the first receive address of another wallet. */
const OTHER = KeyRing.fromMnemonic(mnemonicFromPrfV1(new Uint8Array(PRF_OUTPUT_BYTES).fill(9)), {
  bitcoinNetwork: 'regtest',
  env: 'loc',
}).bitcoinAddress(0, 0).address;

const receive = (ring: KeyRing, index: number) => ring.bitcoinAddress(0, index).address;
const change = (ring: KeyRing, index: number) => ring.bitcoinAddress(1, index).address;
const script = (address: string) => bitcoinOutputScript(address, 'regtest');
const feeAt = (steps: number, vbytes: number) => Math.ceil((steps * vbytes) / 10);

/** Coins of the ring: FUND:1 100,000 sat on receive 0, FUND:2 50,000 sat on receive 1 (FUND:0 is someone else's). */
function fund(ring: KeyRing): FundingTransaction {
  return fundingTransaction(
    [
      { script: FOREIGN_SCRIPT, amount: 1_000n },
      { script: script(receive(ring, 0)), amount: 100_000n },
      { script: script(receive(ring, 1)), amount: 50_000n },
    ],
    { seed: 0x33 },
  );
}

/** The payment as it was signed: FUND:1 to `amount` for DEST and the rest minus `fee` to change 0 (and `extra`). */
function payment(
  ring: KeyRing,
  options: { amount?: number; fee?: number; extra?: { address: string; amount: number } } = {},
): { txid: string; hex: string } {
  const coins = fund(ring);
  const amount = options.amount ?? 40_000;
  const tx = new Transaction();
  tx.addInput({
    txid: coins.txid,
    index: 1,
    sequence: 0xfffffffd,
    witnessUtxo: { script: script(receive(ring, 0)), amount: 100_000n },
    nonWitnessUtxo: coins.raw,
  });
  tx.addOutputAddress(DEST, BigInt(amount), NETWORK);
  const extra = options.extra?.amount ?? 0;
  tx.addOutputAddress(change(ring, 0), BigInt(100_000 - amount - (options.fee ?? 282) - extra), NETWORK);
  if (options.extra) tx.addOutputAddress(options.extra.address, BigInt(extra), NETWORK);
  return signBitcoinPsbt(ring, base64.encode(tx.toPSBT(0)));
}

/**
 * A transaction that spends `inputs` of FUND (outputs of `ring`) and pays `outputs`, signed by `ring` as a wallet signs
 * (`sighash`, default ALL); `signedAmount` puts another amount of the first input into its signature.
 */
function signedTransaction(
  ring: KeyRing,
  inputs: { vout: number; value: number; address: string }[],
  outputs: { address: string; amount: bigint }[],
  options: { sighash?: number; signedAmount?: bigint } = {},
): { txid: string; hex: string } {
  const coins = fund(ring);
  const sighash = options.sighash ?? SigHash.ALL;
  const tx = new Transaction({ allowUnknownOutputs: true });
  inputs.forEach((input, i) => {
    tx.addInput({
      txid: coins.txid,
      index: input.vout,
      sequence: 0xfffffffd,
      witnessUtxo: {
        script: script(input.address),
        amount: i === 0 && options.signedAmount !== undefined ? options.signedAmount : BigInt(input.value),
      },
      ...(sighash !== SigHash.ALL ? { sighashType: sighash } : {}),
    });
  });
  for (const output of outputs) tx.addOutputAddress(output.address, output.amount, NETWORK);
  inputs.forEach((input, i) => {
    const key = findBitcoinKey(ring, input.address) as OwnBitcoinKey;
    withPrivateKey(ring, { family: 'bitcoin', chain: key.chain, index: key.index }, (privateKey) =>
      tx.signIdx(privateKey, i, [sighash]),
    );
  });
  // The witness [signature, public key] of each input, written without `finalize`, which refuses a transaction that
  // pays out more than it spends.
  const unsigned = RawTx.decode(tx.unsignedTx);
  return withTxid(
    RawTx.encode({
      ...unsigned,
      segwitFlag: true,
      witnesses: inputs.map((_, i) => {
        const [[publicKey, signature]] = tx.getInput(i).partialSig as [Uint8Array, Uint8Array][];
        return [signature, publicKey];
      }),
    }),
  );
}

/** The hex of a raw transaction and its txid, hashed from its serialization without witnesses. */
function withTxid(raw: Uint8Array): { txid: string; hex: string } {
  const stripped = RawTx.encode({ ...RawTx.decode(raw), segwitFlag: false, witnesses: undefined });
  return {
    txid: Buffer.from(sha256(sha256(stripped)))
      .reverse()
      .toString('hex'),
    hex: Buffer.from(raw).toString('hex'),
  };
}

/** `original` with its decoded raw transaction changed by `edit`, and its txid hashed again. */
function editTransaction(
  original: { hex: string },
  edit: (raw: ReturnType<typeof RawTx.decode>) => ReturnType<typeof RawTx.decode>,
): { txid: string; hex: string } {
  return withTxid(RawTx.encode(edit(RawTx.decode(Uint8Array.from(Buffer.from(original.hex, 'hex'))))));
}

/** A raw transaction without witnesses, with its txid: a transaction nobody signed. */
function rawTransaction(
  inputs: { txid: string; index: number }[],
  outputs: { address: string; amount: bigint }[],
): { txid: string; hex: string } {
  const raw = RawTx.encode({
    version: 2,
    segwitFlag: false,
    inputs: inputs.map(({ txid, index }) => ({
      txid: Uint8Array.from(Buffer.from(txid, 'hex')),
      index,
      finalScriptSig: new Uint8Array(),
      sequence: 0xfffffffd,
    })),
    outputs: outputs.map(({ address, amount }) => ({ amount, script: script(address) })),
    witnesses: [],
    lockTime: 0,
  });
  return {
    txid: Buffer.from(sha256(sha256(raw)))
      .reverse()
      .toString('hex'),
    hex: Buffer.from(raw).toString('hex'),
  };
}

interface Built {
  psbt: string;
  inputs: { txid: string; vout: number; value: number; address: string }[];
}

function buildPsbt(
  ring: KeyRing,
  coins: FundingTransaction,
  inputs: { vout: number; value: number; address: string }[],
  outputs: { address: string; amount: number }[],
): Built {
  const tx = new Transaction();
  for (const input of inputs) {
    tx.addInput({
      txid: coins.txid,
      index: input.vout,
      sequence: 0xfffffffd,
      witnessUtxo: { script: script(input.address), amount: BigInt(input.value) },
      nonWitnessUtxo: coins.raw,
    });
  }
  for (const output of outputs) tx.addOutputAddress(output.address, BigInt(output.amount), NETWORK);
  return {
    psbt: base64.encode(tx.toPSBT(0)),
    inputs: inputs.map((input) => ({ txid: coins.txid, ...input })),
  };
}

interface SpeedUpOptions {
  /** Pay the destination this amount instead of the payment's. */
  pay?: number;
  /** The payment's amount (default 40,000). */
  amount?: number;
  /** Also spend FUND:2. */
  addInput?: boolean;
  /** Leave the remainder below 294 sat to the fee (the payment's amount is chosen so). */
  noChange?: boolean;
  /** The fee instead of the planned one. */
  fee?: number;
  changeTo?: string;
  extra?: { address: string; amount: number };
  /** Outputs exactly these, instead of destination and change. */
  outputs?: { address: string; amount: number }[];
  packageFee?: WalletBitcoinPackageFee;
  original?: { txid: string; hex: string };
  /**
   * The versions of the payment before `original` (oldest first); `replacesTxid` is the first one's txid. Default: none,
   * a first speed-up of `original`.
   */
  earlier?: { txid: string; hex: string }[];
  /** The payment's destination instead of DEST (an own address for a payment to itself). */
  destination?: string;
  /** The fee of the replaced version instead of 282 (`currentFee`). */
  currentFee?: number;
}

/**
 * A speed-up the way wallet-api builds it at 10 sat/vB: the payment's input (and FUND:2 with `addInput`), the
 * destination and the change, the fee `max(ceil(10 × vsize), 282 + ceil(0.1 × vsize))` plus `packageFee`, priced with a
 * change output; a remainder below 294 sat goes to the fee.
 */
function serverSpeedUp(ring: KeyRing, options: SpeedUpOptions = {}): WalletBitcoinSpeedUpPrepare {
  const coins = fund(ring);
  const inputs = [{ vout: 1, value: 100_000, address: receive(ring, 0) }];
  if (options.addInput) inputs.push({ vout: 2, value: 50_000, address: receive(ring, 1) });
  const total = inputs.reduce((sum, input) => sum + input.value, 0);
  const destination = options.destination ?? DEST;
  const currentFee = options.currentFee ?? 282;
  // The vsize depends on the inputs and the output scripts only: price it with a change output.
  const sized = buildPsbt(ring, coins, inputs, [
    { address: destination, amount: 1 },
    { address: change(ring, 0), amount: 1 },
  ]);
  const priced = estimateBitcoinVsize(describeBitcoinPsbt(ring, sized.psbt)).max;
  // A packageFee that is no whole positive number adds nothing here: the device refuses it anyway.
  const parentFee = options.packageFee?.fee;
  const forParents = Number.isSafeInteger(parentFee) && (parentFee as number) > 0 ? (parentFee as number) : 0;
  const planned = Math.max(feeAt(100, priced), currentFee + feeAt(1, priced)) + forParents;
  const amount = options.amount ?? (options.noChange ? total - planned - 200 : 40_000);
  const original = options.original ?? payment(ring, { amount });
  let fee = options.fee ?? planned;
  let rest = total - amount - fee;
  let added = 0;
  if (options.fee === undefined && rest < 294) {
    added = rest;
    fee += rest;
    rest = 0;
  }
  const outputs = options.outputs ?? [
    { address: destination, amount: options.pay ?? amount },
    ...(rest > 0 ? [{ address: options.changeTo ?? change(ring, 0), amount: rest }] : []),
    ...(options.extra ? [options.extra] : []),
  ];
  const built = buildPsbt(ring, coins, inputs, outputs);
  const ownChange = rest > 0 ? (options.changeTo ?? change(ring, 0)) : null;
  const versions = [...(options.earlier ?? []), original];
  return {
    prepareId: '77777777-7777-4777-8777-777777777777',
    expiresAt: '2026-12-15T00:10:00.000Z',
    blockchain: 'BitcoinRegtest',
    kind: 'speedUp',
    psbt: built.psbt,
    txid: signBitcoinPsbt(ring, built.psbt).txid,
    replacesTxid: versions[0].txid,
    currentTxid: original.txid,
    destination,
    amount,
    change: rest,
    changeAddress: ownChange,
    changeAddedToFee: added,
    currentFee,
    currentFeeRate: 2,
    fee,
    feeRate: Math.ceil((fee * 10) / priced) / 10,
    additionalFee: fee - currentFee,
    remaining: rest,
    vsize: priced,
    totalInput: total,
    addedInputs: options.addInput ? 1 : 0,
    inputs: built.inputs,
    outputs: outputs.map((output) => ({
      address: output.address,
      value: output.amount,
      kind: output.address === destination ? ('destination' as const) : ('change' as const),
    })),
    feeRateLimits: { min: 1, max: 100 },
    originalTransactionHex: original.hex,
    versionTransactionsHex: versions.map((version) => version.hex),
    ...(options.packageFee ? { packageFee: options.packageFee } : {}),
  };
}

/** The incoming parent: 60,000 sat to receive 1 (vout 0) and 10,000 sat to someone else (vout 1). */
function parent(ring: KeyRing): FundingTransaction {
  return fundingTransaction(
    [
      { script: script(receive(ring, 1)), amount: 60_000n },
      { script: FOREIGN_SCRIPT, amount: 10_000n },
    ],
    { seed: 0x44 },
  );
}

interface ChildOptions {
  fee?: number;
  packageFee?: WalletBitcoinPackageFee | null;
  payTo?: string;
  extraOutput?: boolean;
  /** Spend this outpoint of FUND as well (or instead, with `onlyOther`). */
  other?: boolean;
  onlyOther?: boolean;
}

/**
 * A child the way wallet-api builds it at 5 sat/vB: PARENT:0 to receive 1, the fee `ceil(5 × vsize)` plus 564 sat for
 * the parent (141 vB that paid 141 sat).
 */
function serverChild(ring: KeyRing, options: ChildOptions = {}): WalletBitcoinChildPaysForParentPrepare {
  const tx = parent(ring);
  const coins = fund(ring);
  const packageFee =
    options.packageFee === undefined ? { fee: 564, ancestorCount: 1, ancestorVsize: 141 } : options.packageFee;
  const psbt = new Transaction();
  const inputs: { txid: string; vout: number; value: number; address: string }[] = [];
  if (!options.onlyOther) {
    psbt.addInput({
      txid: tx.txid,
      index: 0,
      sequence: 0xfffffffd,
      witnessUtxo: { script: script(receive(ring, 1)), amount: 60_000n },
      nonWitnessUtxo: tx.raw,
    });
    inputs.push({ txid: tx.txid, vout: 0, value: 60_000, address: receive(ring, 1) });
  }
  if (options.other || options.onlyOther) {
    psbt.addInput({
      txid: coins.txid,
      index: 2,
      sequence: 0xfffffffd,
      witnessUtxo: { script: script(receive(ring, 1)), amount: 50_000n },
      nonWitnessUtxo: coins.raw,
    });
    inputs.push({ txid: coins.txid, vout: 2, value: 50_000, address: receive(ring, 1) });
  }
  const total = inputs.reduce((sum, input) => sum + input.value, 0);
  // wallet-api pays a child to the address of its first input.
  const payTo = options.payTo ?? receive(ring, 1);
  // The vsize depends on the inputs and the output scripts only.
  const sized = psbt.clone();
  sized.addOutputAddress(payTo, 1n, NETWORK);
  const vsize = estimateBitcoinVsize(describeBitcoinPsbt(ring, base64.encode(sized.toPSBT(0)))).max;
  const fee = options.fee ?? feeAt(50, vsize) + (packageFee?.fee ?? 0);
  const value = total - fee - (options.extraOutput ? 1_000 : 0);
  psbt.addOutputAddress(payTo, BigInt(value), NETWORK);
  if (options.extraOutput) psbt.addOutputAddress(DEST, 1_000n, NETWORK);
  const encoded = base64.encode(psbt.toPSBT(0));
  return {
    prepareId: '88888888-8888-4888-8888-888888888888',
    expiresAt: '2026-12-15T00:10:00.000Z',
    blockchain: 'BitcoinRegtest',
    kind: 'childPaysForParent',
    psbt: encoded,
    txid: signBitcoinPsbt(ring, encoded).txid,
    parentTxid: tx.txid,
    destination: payTo,
    amount: value,
    currentFee: 141,
    currentFeeRate: 1,
    fee,
    feeRate: 5,
    additionalFee: fee,
    remaining: value,
    vsize,
    totalInput: total,
    inputs,
    outputs: [{ address: payTo, value, kind: 'destination' }],
    feeRateLimits: { min: 1, max: 100 },
    originalTransactionHex: tx.hex,
    ...(packageFee === null ? {} : { packageFee }),
  } as WalletBitcoinChildPaysForParentPrepare;
}

/**
 * `psbt` with one more input: FUND:0, an output of someone else (its witness UTXO and previous transaction are real,
 * so only its owner makes it foreign).
 */
function withForeignInput(psbt: string): string {
  const coins = fund(R);
  const tx = Transaction.fromPSBT(base64.decode(psbt));
  tx.addInput({
    txid: coins.txid,
    index: 0,
    sequence: 0xfffffffd,
    witnessUtxo: { script: FOREIGN_SCRIPT, amount: 1_000n },
    nonWitnessUtxo: coins.raw,
  });
  return base64.encode(tx.toPSBT(0));
}

function expectRefusal(run: () => unknown, message: string | RegExp): void {
  let error: unknown;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(WalletError);
  expect((error as WalletError).code).toBe('speed-up-mismatch');
  expect((error as Error).message).toMatch(message);
}

const R = passwordRing();
const PAYMENT = payment(R);
/** The app offers receive 1 (FUND:2) for further coins, as wallet-api adds coins only from offered addresses. */
const OUT = { blockchain: 'BitcoinRegtest' as const, txid: PAYMENT.txid, feeRate: 10, addresses: [receive(R, 1)] };
/** Earlier versions of PAYMENT: the same payment with a fee of 100 and of 200 sat (PAYMENT pays 282). */
const FIRST = payment(R, { fee: 100 });
const SECOND = payment(R, { fee: 200 });

/** Inputs of FUND by name: FUND:1 (100,000 sat on receive 0) and FUND:2 (50,000 sat on receive 1). */
const FUND_1 = { vout: 1, value: 100_000, address: receive(R, 0) };
const FUND_2 = { vout: 2, value: 50_000, address: receive(R, 1) };

/** A version of the payment that spends FUND:1 and FUND:2 (two own keys) and pays DEST 40,000 sat, with a fee of 282. */
const TWO_KEYS = signedTransaction(
  R,
  [FUND_1, FUND_2],
  [
    { address: DEST, amount: 40_000n },
    { address: change(R, 0), amount: 109_718n },
  ],
);

function outgoing(change: (p: WalletBitcoinSpeedUpPrepare) => WalletBitcoinSpeedUpPrepare, expected = OUT) {
  return () => verifyBitcoinSpeedUpPrepare(R, change(serverSpeedUp(R)), expected);
}

describe('verifyBitcoinSpeedUpPrepare (replace-by-fee)', () => {
  it('accepts an honest speed-up: the payment again with a higher fee, its fee proven from the payment', () => {
    const prepare = serverSpeedUp(R);
    const checked = verifyBitcoinSpeedUpPrepare(R, prepare, OUT);
    expect(checked.originalFee).toBe(282n);
    expect(checked.originalVsize).toBeGreaterThan(100);
    expect(checked.summary.fee).toBe(BigInt(prepare.fee));
    // What the review shows: recipient and amount of the payment this wallet signed, and that payment's txid.
    expect(checked).toMatchObject({ originalTxid: PAYMENT.txid, destination: DEST, amount: 40_000n });
    // The txid is compared without letter case.
    expect(verifyBitcoinSpeedUpPrepare(R, prepare, { ...OUT, txid: PAYMENT.txid.toUpperCase() }).originalFee).toBe(
      282n,
    );
  });

  it('accepts further inputs, a remainder that went to the fee, and a fee for unconfirmed parents', () => {
    expect(verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { addInput: true }), OUT).summary.inputs).toHaveLength(2);
    // A payment with two inputs of two own keys: each signature is checked with the key of its own input.
    expect(
      verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { original: TWO_KEYS, addInput: true }), {
        ...OUT,
        txid: TWO_KEYS.txid,
      }).originalFee,
    ).toBe(282n);
    const noChange = serverSpeedUp(R, { noChange: true });
    expect(noChange.changeAddedToFee).toBe(200);
    expect(noChange.changeAddress).toBeNull();
    // Priced like wallet-api with a change output the transaction does not have.
    const smaller = estimateBitcoinVsize(describeBitcoinPsbt(R, noChange.psbt)).max;
    expect(noChange.vsize).toBe(smaller + P2WPKH_OUTPUT_VBYTES);
    expect(verifyBitcoinSpeedUpPrepare(R, noChange, { ...OUT, txid: noChange.replacesTxid }).summary.fee).toBe(
      BigInt(noChange.fee),
    );
    const parents = serverSpeedUp(R, { packageFee: { fee: 300, ancestorCount: 1, ancestorVsize: 150 } });
    expect(verifyBitcoinSpeedUpPrepare(R, parents, OUT).summary.fee).toBe(BigInt(parents.fee));
    // A replacement of 0.1 sat/vB more than a cheap payment pays the payment's fee plus 0.1 sat/vB for its own size.
    const incremental = 282 + Math.ceil(serverSpeedUp(R).vsize / 10);
    const cheap = serverSpeedUp(R, { fee: incremental });
    expect(verifyBitcoinSpeedUpPrepare(R, cheap, { ...OUT, feeRate: 0.1 }).summary.fee).toBe(BigInt(incremental));
    // One sat more than that, at 0.1 sat/vB, is above both bounds.
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { fee: incremental + 1 }), { ...OUT, feeRate: 0.1 }),
      /exceeds/,
    );
  });

  it.each<[string, (p: WalletBitcoinSpeedUpPrepare) => WalletBitcoinSpeedUpPrepare, string | RegExp]>([
    ['another blockchain', (p) => ({ ...p, blockchain: 'Bitcoin' }), 'Prepared for Bitcoin'],
    ['another kind', (p) => ({ ...p, kind: 'cancel' as 'speedUp' }), 'no speed-up of a payment'],
    ['another payment', (p) => ({ ...p, replacesTxid: 'e'.repeat(64) }), 'replaces another payment'],
    ['no payment', (p) => ({ ...p, replacesTxid: undefined as unknown as string }), 'replaces another payment'],
    ['a transaction that does not decode', (p) => ({ ...p, originalTransactionHex: 'zz' }), 'is no transaction'],
    ['no transaction', (p) => ({ ...p, originalTransactionHex: 42 as unknown as string }), 'is no transaction'],
    ['another version', (p) => ({ ...p, currentTxid: 'e'.repeat(64) }), 'not the version wallet-api names'],
    ['no version', (p) => ({ ...p, currentTxid: undefined as unknown as string }), 'not the version'],
    ['another destination', (p) => ({ ...p, destination: OTHER }), 'does not pay the destination exactly once'],
    ['another amount', (p) => ({ ...p, amount: 39_999 }), 'amount differs from what the payment pays'],
    ['another input count', (p) => ({ ...p, inputs: [...p.inputs, p.inputs[0]] }), 'inputs differ'],
    ['no input list', (p) => ({ ...p, inputs: undefined as unknown as typeof p.inputs }), 'inputs differ'],
    ['another outpoint', (p) => ({ ...p, inputs: [{ ...p.inputs[0], vout: 2 }] }), 'not the reported outpoint'],
    [
      'another txid of an outpoint',
      (p) => ({ ...p, inputs: [{ ...p.inputs[0], txid: 'e'.repeat(64) }] }),
      'not the reported outpoint',
    ],
    ['another value', (p) => ({ ...p, inputs: [{ ...p.inputs[0], value: 99_999 }] }), 'has another value'],
    ['another key', (p) => ({ ...p, inputs: [{ ...p.inputs[0], address: receive(R, 1) }] }), 'not held by the key'],
    ['a foreign key', (p) => ({ ...p, inputs: [{ ...p.inputs[0], address: OTHER }] }), 'not held by the key'],
    ['another total', (p) => ({ ...p, totalInput: 100_001 }), 'input total differs'],
    ['another output count', (p) => ({ ...p, outputs: [p.outputs[0]] }), 'outputs differ'],
    [
      'another reported output address',
      (p) => ({ ...p, outputs: [p.outputs[0], { ...p.outputs[1], address: change(R, 1) }] }),
      'Output 1 pays another address',
    ],
    [
      'another reported output value',
      (p) => ({ ...p, outputs: [p.outputs[0], { ...p.outputs[1], value: 1 }] }),
      'Output 1 has another value',
    ],
    ['another change', (p) => ({ ...p, change: p.change + 1 }), 'change differs from the reported change'],
    ['another change address', (p) => ({ ...p, changeAddress: change(R, 1) }), 'change address differs'],
    ['no change address', (p) => ({ ...p, changeAddress: null }), 'change address differs'],
    ['another remaining', (p) => ({ ...p, remaining: p.remaining - 1 }), 'What stays differs'],
    ['a remainder beside change', (p) => ({ ...p, changeAddedToFee: 1 }), 'Invalid changeAddedToFee'],
    ['a negative remainder', (p) => ({ ...p, changeAddedToFee: -1 }), 'Invalid changeAddedToFee'],
    ['a remainder of 294 sat', (p) => ({ ...p, changeAddedToFee: 294 }), 'Invalid changeAddedToFee'],
    ['a fractional remainder', (p) => ({ ...p, changeAddedToFee: 0.5 }), 'Invalid changeAddedToFee'],
    ['another fee', (p) => ({ ...p, fee: p.fee - 1 }), 'fee differs from the reported fee'],
    ['another current fee', (p) => ({ ...p, currentFee: 2_820 }), 'proven fee of 282 sat'],
    ['another additional fee', (p) => ({ ...p, additionalFee: p.additionalFee + 1 }), 'additional fee differs'],
    ['a small vsize', (p) => ({ ...p, vsize: 100 }), 'does not fit the PSBT'],
    ['a large vsize', (p) => ({ ...p, vsize: 200 }), 'does not fit the PSBT'],
    ['no vsize', (p) => ({ ...p, vsize: 1.5 }), 'does not fit the PSBT'],
    ['a fractional vsize within the estimate', (p) => ({ ...p, vsize: p.vsize - 0.5 }), 'does not fit the PSBT'],
    [
      'a rate below what the fee pays for the reported vsize',
      (p) => ({ ...p, vsize: estimateBitcoinVsize(describeBitcoinPsbt(R, p.psbt)).min - 1 }),
      'does not fit the fee and the vsize',
    ],
    ['a rate off the steps', (p) => ({ ...p, feeRate: 10.05 }), 'Invalid reported fee rate'],
    ['a rate below the requested', (p) => ({ ...p, feeRate: 9.9 }), 'below the requested rate'],
    ['a rate the fee does not pay', (p) => ({ ...p, feeRate: 10.1 }), 'does not fit the fee and the vsize'],
  ])('refuses %s', (_case, change, message) => {
    expectRefusal(outgoing(change), message);
  });

  it('refuses a remainder in the fee that is no whole sat count or not below 294 sat, also without change', () => {
    const noChange = serverSpeedUp(R, { noChange: true });
    const expected = { ...OUT, txid: noChange.replacesTxid };
    for (const changeAddedToFee of [0.5, 294, Number.NaN]) {
      expectRefusal(
        () => verifyBitcoinSpeedUpPrepare(R, { ...noChange, changeAddedToFee }, expected),
        `Invalid changeAddedToFee: ${changeAddedToFee}`,
      );
    }
  });

  it('accepts a chain of one, two and three versions from the named payment to the replaced one', () => {
    // One version: a first speed-up, the chain is the payment alone.
    const one = serverSpeedUp(R);
    expect(one.versionTransactionsHex).toEqual([PAYMENT.hex]);
    expect(verifyBitcoinSpeedUpPrepare(R, one, OUT).originalTxid).toBe(PAYMENT.txid);
    // Two: FIRST was sped up to PAYMENT, which the new replacement replaces.
    const two = serverSpeedUp(R, { earlier: [FIRST] });
    expect(two).toMatchObject({ replacesTxid: FIRST.txid, currentTxid: PAYMENT.txid });
    const checked = verifyBitcoinSpeedUpPrepare(R, two, { ...OUT, txid: FIRST.txid });
    expect(checked).toMatchObject({
      originalTxid: PAYMENT.txid,
      destination: DEST,
      amount: 40_000n,
      originalFee: 282n,
    });
    // Asked for the live version instead of the payment: refused, the speed-up names the payment.
    expectRefusal(() => verifyBitcoinSpeedUpPrepare(R, two, OUT), 'replaces another payment');
    // Three: FIRST, SECOND, PAYMENT; and a later version that added a confirmed coin of a second own key.
    const three = serverSpeedUp(R, { earlier: [FIRST, SECOND] });
    expect(verifyBitcoinSpeedUpPrepare(R, three, { ...OUT, txid: FIRST.txid }).originalTxid).toBe(PAYMENT.txid);
    const grown = serverSpeedUp(R, { original: TWO_KEYS, earlier: [PAYMENT], addInput: true });
    expect(verifyBitcoinSpeedUpPrepare(R, grown, OUT).originalTxid).toBe(TWO_KEYS.txid);
    // At most MAX_SPEED_UP_VERSIONS versions: 25.
    expect(MAX_SPEED_UP_VERSIONS).toBe(25);
  });

  it('refuses an input this wallet does not own, before any other input check', () => {
    const prepare = serverSpeedUp(R);
    let error: unknown;
    try {
      verifyBitcoinSpeedUpPrepare(R, { ...prepare, psbt: withForeignInput(prepare.psbt) }, OUT);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: 'foreign-input' });
  });

  it('refuses a requested rate wallet-api never takes, before anything else', () => {
    for (const feeRate of [0, 0.05, 1000.1, Number.NaN]) {
      expectRefusal(() => verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R), { ...OUT, feeRate }), 'Invalid requested');
    }
  });

  it('reads recipient and amount from the payment itself', () => {
    // The payment paid someone else as well: no speed-up may keep that output either.
    const extra = payment(R, { extra: { address: OTHER, amount: 1_000 } });
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { original: extra }), { ...OUT, txid: extra.txid }),
      'pays someone else besides its destination',
    );
    // A payment that pays the destination twice names no single amount, also when this wallet signed it.
    const twice = signedTransaction(
      R,
      [{ vout: 1, value: 100_000, address: receive(R, 0) }],
      [
        { address: DEST, amount: 40_000n },
        { address: DEST, amount: 40_000n },
      ],
    );
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { original: twice }), { ...OUT, txid: twice.txid }),
      'does not pay the destination exactly once',
    );
  });

  it('refuses a speed-up that does not spend every input of the payment, or a payment that cannot be proven', () => {
    const coins = fund(R);
    const two = signedTransaction(
      R,
      [
        { vout: 1, value: 100_000, address: receive(R, 0) },
        { vout: 2, value: 50_000, address: receive(R, 1) },
      ],
      [{ address: DEST, amount: 40_000n }],
    );
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { original: two }), { ...OUT, txid: two.txid }),
      'does not spend every input of the payment',
    );
    const repeated = rawTransaction(
      [
        { txid: coins.txid, index: 1 },
        { txid: coins.txid, index: 1 },
      ],
      [{ address: DEST, amount: 40_000n }],
    );
    expectRefusal(
      () =>
        verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { original: repeated, addInput: true }), {
          ...OUT,
          txid: repeated.txid,
        }),
      'does not spend every input of the payment',
    );
    // Signed by this wallet over the proven amount, and still paying out more than it spends: never valid on chain.
    const overpaid = signedTransaction(
      R,
      [{ vout: 1, value: 100_000, address: receive(R, 0) }],
      [{ address: DEST, amount: 100_001n }],
    );
    expectRefusal(
      () =>
        verifyBitcoinSpeedUpPrepare(
          R,
          serverSpeedUp(R, { original: overpaid, amount: 100_001, fee: 300, addInput: true }),
          { ...OUT, txid: overpaid.txid },
        ),
      'pays out more than its inputs',
    );
  });

  it('refuses outputs that are not the payment again', () => {
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { pay: 39_000 }), OUT),
      'pays the destination another amount',
    );
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { changeTo: OTHER }), OUT),
      'neither the destination nor one change address',
    );
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { extra: { address: change(R, 1), amount: 1_000 } }), OUT),
      'neither the destination nor one change address',
    );
    expectRefusal(
      () =>
        verifyBitcoinSpeedUpPrepare(
          R,
          serverSpeedUp(R, {
            addInput: true,
            outputs: [
              { address: DEST, amount: 40_000 },
              { address: DEST, amount: 40_000 },
              { address: change(R, 0), amount: 60_000 },
            ],
          }),
          OUT,
        ),
      'must pay the destination exactly once',
    );
    expectRefusal(
      () =>
        verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { outputs: [{ address: change(R, 0), amount: 98_000 }] }), OUT),
      'must pay the destination exactly once',
    );
  });

  it('bounds the fee by the requested rate, by the payment’s fee and by the limit of this device', () => {
    const prepare = serverSpeedUp(R);
    // One sat above the rate for the vsize: refused, whatever wallet-api reports as its rate.
    const dear = serverSpeedUp(R, { fee: prepare.fee + 1 });
    expectRefusal(() => verifyBitcoinSpeedUpPrepare(R, dear, OUT), /exceeds .* at 10 sat\/vB/);
    // Not more than the payment pays: no speed-up.
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, { ...serverSpeedUp(R, { fee: 282 }), currentFee: 282 }, OUT),
      'does not pay more than the payment',
    );
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, prepare, { ...OUT, maxFee: BigInt(prepare.fee - 1) }),
      `exceeds the limit of ${prepare.fee - 1} sat`,
    );
    expect(verifyBitcoinSpeedUpPrepare(R, prepare, { ...OUT, maxFee: BigInt(prepare.fee) }).summary.fee).toBe(
      BigInt(prepare.fee),
    );
  });

  it.each<[string, WalletBitcoinPackageFee, string]>([
    ['a fractional fee', { fee: 0.5, ancestorCount: 1, ancestorVsize: 141 }, 'Invalid packageFee'],
    ['a negative fee', { fee: -1, ancestorCount: 1, ancestorVsize: 141 }, 'Invalid packageFee'],
    ['a fractional count', { fee: 1, ancestorCount: 1.5, ancestorVsize: 141 }, 'Invalid packageFee'],
    ['a negative count', { fee: 1, ancestorCount: -1, ancestorVsize: 141 }, 'Invalid packageFee'],
    ['25 ancestors', { fee: 1, ancestorCount: 25, ancestorVsize: 141 }, 'Invalid packageFee'],
    ['a fractional vsize', { fee: 1, ancestorCount: 1, ancestorVsize: 1.5 }, 'Invalid packageFee'],
    ['a negative vsize', { fee: 1, ancestorCount: 1, ancestorVsize: -1 }, 'Invalid packageFee'],
    ['101,001 vB', { fee: 1, ancestorCount: 1, ancestorVsize: 101_001 }, 'Invalid packageFee'],
    ['a fee without ancestor', { fee: 1, ancestorCount: 0, ancestorVsize: 0 }, 'Invalid packageFee'],
    ['a vsize without ancestor', { fee: 0, ancestorCount: 0, ancestorVsize: 1 }, 'Invalid packageFee'],
    ['more than the rate', { fee: 1_411, ancestorCount: 1, ancestorVsize: 141 }, 'exceeds the requested rate'],
  ])('refuses a packageFee with %s', (_case, packageFee, message) => {
    expectRefusal(() => verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { packageFee }), OUT), message);
  });

  it('accepts a packageFee at the rate exactly, and one that found no ancestor', () => {
    const exact = { fee: 1_410, ancestorCount: 1, ancestorVsize: 141 };
    expect(verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { packageFee: exact }), OUT).summary.fee).toBeGreaterThan(
      1_410n,
    );
    const none = { fee: 0, ancestorCount: 0, ancestorVsize: 0 };
    expect(verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { packageFee: none }), OUT).originalFee).toBe(282n);
  });
});

describe.each([
  ['a PRF ring', prfRing],
  ['a password ring', passwordRing],
])(
  'verifyBitcoinSpeedUpPrepare with %s: only offered coins, and the change where the replaced version has it',
  (_ring, makeRing) => {
    const ring = makeRing();
    const named = { blockchain: 'BitcoinRegtest' as const, txid: payment(ring).txid, feeRate: 10 };
    const added = serverSpeedUp(ring, { addInput: true });

    it('accepts a coin of an offered address, and a replacement of exactly the replaced inputs without any offer', () => {
      const checked = verifyBitcoinSpeedUpPrepare(ring, added, { ...named, addresses: [receive(ring, 1)] });
      expect(checked.summary.inputs).toHaveLength(2);
      // Offered among others, and written in capitals: the scripts are compared.
      expect(
        verifyBitcoinSpeedUpPrepare(ring, added, {
          ...named,
          addresses: [receive(ring, 5), receive(ring, 1).toUpperCase()],
        }).summary.inputs,
      ).toHaveLength(2);
      expect(verifyBitcoinSpeedUpPrepare(ring, serverSpeedUp(ring), named).summary.inputs).toHaveLength(1);
      expect(verifyBitcoinSpeedUpPrepare(ring, serverSpeedUp(ring), { ...named, addresses: [] }).originalFee).toBe(
        282n,
      );
    });

    it.each<[string, string[] | undefined]>([
      ['no addresses were offered', undefined],
      ['an empty list was offered', []],
      ['only the address of the replaced input was offered', [receive(makeRing(), 0)]],
      ['other own addresses were offered', [receive(makeRing(), 2), change(makeRing(), 0)]],
    ])('refuses a coin wallet-api added when %s', (_case, addresses) => {
      expectRefusal(
        () => verifyBitcoinSpeedUpPrepare(ring, added, { ...named, addresses }),
        'Input 1 spends an address that was not offered',
      );
    });

    it('needs no offer for a coin the replaced version already spends', () => {
      // The replaced version already spends FUND:2 (a coin an earlier speed-up added): no offer is needed for it.
      const two = serverSpeedUp(ring, {
        original: signedTransaction(
          ring,
          [
            { vout: 1, value: 100_000, address: receive(ring, 0) },
            { vout: 2, value: 50_000, address: receive(ring, 1) },
          ],
          [
            { address: DEST, amount: 40_000n },
            { address: change(ring, 0), amount: 109_718n },
          ],
        ),
        addInput: true,
      });
      expect(verifyBitcoinSpeedUpPrepare(ring, two, { ...named, txid: two.replacesTxid }).summary.inputs).toHaveLength(
        2,
      );
    });

    it('accepts the change at the address of the replaced version’s first input, and refuses any other own address', () => {
      const toInput = serverSpeedUp(ring, { changeTo: receive(ring, 0) });
      expect(verifyBitcoinSpeedUpPrepare(ring, toInput, named).summary.outputs).toHaveLength(2);
      for (const address of [change(ring, 1), receive(ring, 1), receive(ring, 2)]) {
        expectRefusal(
          () =>
            verifyBitcoinSpeedUpPrepare(ring, serverSpeedUp(ring, { changeTo: address, addInput: true }), {
              ...named,
              addresses: [receive(ring, 1)],
            }),
          'The change goes to an address the replaced version does not use',
        );
      }
      // A payment that sent everything has no change: its speed-up's change goes to the address of its first input.
      const all = signedTransaction(
        ring,
        [{ vout: 1, value: 100_000, address: receive(ring, 0) }],
        [{ address: DEST, amount: 99_718n }],
      );
      const options = { original: all, amount: 99_718, addInput: true };
      const expected = { ...named, txid: all.txid, addresses: [receive(ring, 1)] };
      expect(
        verifyBitcoinSpeedUpPrepare(ring, serverSpeedUp(ring, { ...options, changeTo: receive(ring, 0) }), expected)
          .originalFee,
      ).toBe(282n);
      expectRefusal(
        () => verifyBitcoinSpeedUpPrepare(ring, serverSpeedUp(ring, options), expected),
        'The change goes to an address the replaced version does not use',
      );
    });
  },
);

/** What a payment of a ring to itself pays: FUND:1 (100,000 sat) less a fee of 282 sat. */
const SELF_AMOUNT = 99_718;

/** A payment of `ring` that sent everything (no change) from FUND:1 at receive 0 to `to`, by default receive 0 itself. */
function selfPayment(ring: KeyRing, to = receive(ring, 0)): { txid: string; hex: string } {
  return signedTransaction(
    ring,
    [{ vout: 1, value: 100_000, address: receive(ring, 0) }],
    [{ address: to, amount: BigInt(SELF_AMOUNT) }],
  );
}

/**
 * wallet-api's honest speed-up of a payment of `ring` to its own address receive 0 (`selfPayment`): it adds FUND:2 of the
 * offered receive 1 and sends the new change to the address of the payment's first input, receive 0, the destination.
 */
function selfSpeedUp(ring: KeyRing, options: SpeedUpOptions = {}): WalletBitcoinSpeedUpPrepare {
  const own = receive(ring, 0);
  return serverSpeedUp(ring, {
    original: selfPayment(ring),
    destination: own,
    amount: SELF_AMOUNT,
    addInput: true,
    changeTo: own,
    ...options,
  });
}

describe.each([
  ['a PRF ring', prfRing],
  ['a password ring', passwordRing],
])('verifyBitcoinSpeedUpPrepare with %s: a payment to itself, its change at the same address', (_ring, makeRing) => {
  const ring = makeRing();
  const own = receive(ring, 0);
  const all = selfPayment(ring);
  const expected = {
    blockchain: 'BitcoinRegtest' as const,
    txid: all.txid,
    feeRate: 10,
    addresses: [receive(ring, 1)],
  };
  const honest = selfSpeedUp(ring);
  const rest = honest.change;

  it('accepts the honest replacement: two outputs to the address, the amount and the change, in either order', () => {
    expect(honest.outputs.map((output) => [output.address, output.value])).toEqual([
      [own, SELF_AMOUNT],
      [own, rest],
    ]);
    expect(rest).toBeGreaterThan(294);
    expect(honest.changeAddress).toBe(own);
    const checked = verifyBitcoinSpeedUpPrepare(ring, honest, expected);
    expect(checked).toMatchObject({ destination: own, amount: BigInt(SELF_AMOUNT), originalFee: 282n });
    expect(checked.summary.fee).toBe(BigInt(honest.fee));
    // The change first, then the amount.
    const swapped = selfSpeedUp(ring, {
      outputs: [
        { address: own, amount: rest },
        { address: own, amount: SELF_AMOUNT },
      ],
    });
    expect(verifyBitcoinSpeedUpPrepare(ring, swapped, expected).amount).toBe(BigInt(SELF_AMOUNT));
    // Also bounded by `maxFee`, unchanged.
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(ring, honest, { ...expected, maxFee: BigInt(honest.fee - 1) }),
      'exceeds the limit',
    );
  });

  it('accepts a second and a third speed-up, whose versions already pay the address twice', () => {
    // The first speed-up as this wallet signed and sent it: the live version, paying receive 0 twice.
    const live = signBitcoinPsbt(ring, honest.psbt);
    const second = selfSpeedUp(ring, { original: live, earlier: [all], currentFee: honest.fee });
    expect(verifyBitcoinSpeedUpPrepare(ring, second, expected)).toMatchObject({
      originalTxid: live.txid,
      destination: own,
      amount: BigInt(SELF_AMOUNT),
      originalFee: BigInt(honest.fee),
    });
    // The third: the chain holds the payment and two versions that pay the address twice.
    const later = signBitcoinPsbt(ring, second.psbt);
    const third = selfSpeedUp(ring, { original: later, earlier: [all, live], currentFee: second.fee });
    expect(verifyBitcoinSpeedUpPrepare(ring, third, expected).originalTxid).toBe(later.txid);
  });

  it('accepts the change at the destination when the replaced version already has its change there', () => {
    // The payment sent everything to receive 2; a speed-up added FUND:2 and sent its change to receive 2 as well. The
    // first input is receive 0, so only the replaced version's own change makes receive 2 the change address.
    const to = receive(ring, 2);
    const named = selfPayment(ring, to);
    const replaced = signedTransaction(
      ring,
      [
        { vout: 1, value: 100_000, address: receive(ring, 0) },
        { vout: 2, value: 50_000, address: receive(ring, 1) },
      ],
      [
        { address: to, amount: BigInt(SELF_AMOUNT) },
        { address: to, amount: 49_000n },
      ],
    );
    const prepare = serverSpeedUp(ring, {
      original: replaced,
      earlier: [named],
      destination: to,
      amount: SELF_AMOUNT,
      addInput: true,
      changeTo: to,
      currentFee: 1_282,
    });
    expect(verifyBitcoinSpeedUpPrepare(ring, prepare, { ...expected, txid: named.txid })).toMatchObject({
      destination: to,
      originalFee: 1_282n,
    });
  });

  it.each<[string, () => { address: string; amount: number }[], string]>([
    [
      'a change output larger than the reported change',
      () => [
        { address: own, amount: SELF_AMOUNT },
        { address: own, amount: rest + 1 },
      ],
      'The change differs from the reported change',
    ],
    [
      'a change output smaller than the reported change',
      () => [
        { address: own, amount: SELF_AMOUNT },
        { address: own, amount: rest - 1 },
      ],
      'The change differs from the reported change',
    ],
    [
      'a third output to the address',
      () => [
        { address: own, amount: SELF_AMOUNT },
        { address: own, amount: rest - 1_000 },
        { address: own, amount: 1_000 },
      ],
      'The speed-up must pay the destination exactly once',
    ],
    [
      'a third output to another own address',
      () => [
        { address: own, amount: SELF_AMOUNT },
        { address: own, amount: rest - 1_000 },
        { address: change(ring, 0), amount: 1_000 },
      ],
      'The speed-up must pay the destination exactly once',
    ],
    [
      'neither output with the amount',
      () => [
        { address: own, amount: SELF_AMOUNT - 1 },
        { address: own, amount: rest + 1 },
      ],
      'The speed-up pays the destination another amount than the payment',
    ],
  ])('refuses %s', (_case, outputs, message) => {
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(ring, selfSpeedUp(ring, { outputs: outputs() }), expected),
      message,
    );
  });

  it('refuses two outputs to an own destination that is not where the change goes, and to a foreign one', () => {
    // The payment sent everything from receive 0 to receive 2: receive 2 is own, but the change goes to receive 0.
    const to = receive(ring, 2);
    const other = selfPayment(ring, to);
    const twice = (destination: string, original: { txid: string; hex: string }) =>
      serverSpeedUp(ring, { original, destination, amount: SELF_AMOUNT, addInput: true, changeTo: destination });
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(ring, twice(to, other), { ...expected, txid: other.txid }),
      'The speed-up must pay the destination exactly once',
    );
    // The same at the address of the first input is the honest case.
    expect(verifyBitcoinSpeedUpPrepare(ring, twice(own, all), expected).amount).toBe(BigInt(SELF_AMOUNT));
    // Someone else's address paid twice: never.
    const foreign = selfPayment(ring, DEST);
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(ring, twice(DEST, foreign), { ...expected, txid: foreign.txid }),
      'The speed-up must pay the destination exactly once',
    );
  });

  it('refuses a version that pays the own address twice without the amount, or three times', () => {
    const versions = (outputs: bigint[]) =>
      signedTransaction(
        ring,
        [{ vout: 1, value: 100_000, address: own }],
        outputs.map((amount) => ({ address: own, amount })),
      );
    // As the payment named and replaced.
    const split = versions([50_000n, 49_718n]);
    expectRefusal(
      () =>
        verifyBitcoinSpeedUpPrepare(ring, selfSpeedUp(ring, { original: split }), { ...expected, txid: split.txid }),
      'The amount differs from what the payment pays',
    );
    const thrice = versions([BigInt(SELF_AMOUNT) - 2_000n, 1_000n, 1_000n]);
    expectRefusal(
      () =>
        verifyBitcoinSpeedUpPrepare(ring, selfSpeedUp(ring, { original: thrice, amount: SELF_AMOUNT - 2_000 }), {
          ...expected,
          txid: thrice.txid,
        }),
      'The replaced transaction does not pay the destination exactly once',
    );
    // As a version in the middle of the chain.
    const live = signBitcoinPsbt(ring, honest.psbt);
    const middleSplit = signedTransaction(
      ring,
      [
        { vout: 1, value: 100_000, address: own },
        { vout: 2, value: 50_000, address: receive(ring, 1) },
      ],
      [
        { address: own, amount: 90_000n },
        { address: own, amount: 59_000n },
      ],
    );
    expectRefusal(
      () =>
        verifyBitcoinSpeedUpPrepare(
          ring,
          selfSpeedUp(ring, { original: live, earlier: [all, middleSplit], currentFee: honest.fee }),
          expected,
        ),
      'Version 2 of the payment pays the destination another amount',
    );
    const middleThrice = signedTransaction(
      ring,
      [
        { vout: 1, value: 100_000, address: own },
        { vout: 2, value: 50_000, address: receive(ring, 1) },
      ],
      [
        { address: own, amount: BigInt(SELF_AMOUNT) },
        { address: own, amount: 49_000n },
        { address: own, amount: 1_000n },
      ],
    );
    expectRefusal(
      () =>
        verifyBitcoinSpeedUpPrepare(
          ring,
          selfSpeedUp(ring, { original: live, earlier: [all, middleThrice], currentFee: honest.fee }),
          expected,
        ),
      'Version 2 of the payment does not pay the destination exactly once',
    );
  });
});

/**
 * The attack of a hostile wallet-api after a first speed-up: the payment PAYMENT (40,000 sat to DEST) is named, and the
 * "live version" it replaces is a transaction wallet-api made up, spending the payment's coin and paying DEST 99,718 sat.
 */
const FORGED_AMOUNT = 99_718;

function forgedOriginal(ring: KeyRing): { txid: string; hex: string } {
  return rawTransaction([{ txid: fund(ring).txid, index: 1 }], [{ address: DEST, amount: BigInt(FORGED_AMOUNT) }]);
}

/** The same transaction, signed by `ring` (a payment the wallet really signed, with `options`). */
function signedForged(ring: KeyRing, options: { sighash?: number; signedAmount?: bigint } = {}) {
  return signedTransaction(
    ring,
    [{ vout: 1, value: 100_000, address: receive(ring, 0) }],
    [{ address: DEST, amount: BigInt(FORGED_AMOUNT) }],
    options,
  );
}

/** A later speed-up of `ring`'s payment that names `original` as its live version (`currentTxid` is not `replacesTxid`). */
function laterSpeedUp(ring: KeyRing, original: { txid: string; hex: string }): WalletBitcoinSpeedUpPrepare {
  return serverSpeedUp(ring, { original, earlier: [payment(ring)], amount: FORGED_AMOUNT, addInput: true });
}

/** `original` with the witness of input 0 changed by `edit`. */
function withWitness(original: { hex: string }, edit: (witness: Uint8Array[]) => Uint8Array[]) {
  return editTransaction(original, (raw) => ({
    ...raw,
    witnesses: (raw.witnesses as Uint8Array[][]).map((witness, i) => (i === 0 ? edit(witness) : witness)),
  }));
}

describe('verifyBitcoinSpeedUpPrepare: the replaced version must be signed by this wallet', () => {
  it('refuses a replaced version nobody signed: the forged live version of a payment', () => {
    const forged = forgedOriginal(R);
    const prepare = laterSpeedUp(R, forged);
    expect(prepare.currentTxid).not.toBe(prepare.replacesTxid);
    expect(prepare.replacesTxid).toBe(PAYMENT.txid);
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, prepare, OUT),
      'The replaced transaction is not signed by this wallet: input 0 has no witness [signature, public key]',
    );
    // Also as a first speed-up: the payment itself must carry the wallet's signature.
    expectRefusal(
      () =>
        verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { original: forged, amount: FORGED_AMOUNT, addInput: true }), {
          ...OUT,
          txid: forged.txid,
        }),
      'not signed by this wallet',
    );
  });

  it.each<[string, () => { txid: string; hex: string }, string]>([
    [
      'the public key of someone else',
      () =>
        withWitness(signedForged(R), ([signature]) => [
          signature,
          KeyRing.fromMnemonic(mnemonicFromPrfV1(new Uint8Array(PRF_OUTPUT_BYTES).fill(9)), {
            bitcoinNetwork: 'regtest',
            env: 'loc',
          }).bitcoinAddress(0, 0).publicKey,
        ]),
      'input 0 is not signed with the key of the output it spends',
    ],
    [
      'another own key than the one of the output it spends',
      () => withWitness(signedForged(R), ([signature]) => [signature, R.bitcoinAddress(0, 1).publicKey]),
      'input 0 is not signed with the key of the output it spends',
    ],
    [
      'an invalid signature',
      () =>
        withWitness(signedForged(R), ([signature, publicKey]) => {
          const broken = Uint8Array.from(signature);
          broken[10] ^= 0x01;
          return [broken, publicKey];
        }),
      'the signature of input 0 is no valid SIGHASH_ALL signature of its key',
    ],
    [
      'a signature over another amount than the proven one',
      () => signedForged(R, { signedAmount: 100_001n }),
      'the signature of input 0 is no valid SIGHASH_ALL signature of its key',
    ],
    [
      'a valid signature with SIGHASH_NONE',
      () => signedForged(R, { sighash: SigHash.NONE }),
      'the signature of input 0 is no valid SIGHASH_ALL signature of its key',
    ],
    [
      'a valid signature with SIGHASH_ALL|ANYONECANPAY',
      () => signedForged(R, { sighash: SigHash.ALL_ANYONECANPAY }),
      'the signature of input 0 is no valid SIGHASH_ALL signature of its key',
    ],
    [
      'a witness with a third item',
      () => withWitness(signedForged(R), (witness) => [...witness, new Uint8Array([1])]),
      'input 0 has no witness [signature, public key]',
    ],
    [
      'a scriptSig besides the witness',
      () =>
        editTransaction(signedForged(R), (raw) => ({
          ...raw,
          inputs: raw.inputs.map((input) => ({ ...input, finalScriptSig: Uint8Array.of(0x51) })),
        })),
      'input 0 has a scriptSig',
    ],
  ])('refuses a replaced version with %s', (_case, original, message) => {
    const prepare = laterSpeedUp(R, original());
    expect(prepare.currentTxid).not.toBe(prepare.replacesTxid);
    expectRefusal(() => verifyBitcoinSpeedUpPrepare(R, prepare, OUT), `not signed by this wallet: ${message}`);
  });

  it('refuses another transaction this wallet really signed, offered as the live version of the named payment', () => {
    // The signed transaction pays DEST 99,718 sat; the named payment PAYMENT pays 40,000 sat. Its chain from PAYMENT
    // changes the amount, so it is no version of PAYMENT.
    const signed = signedForged(R);
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, laterSpeedUp(R, signed), OUT),
      'Version 1 of the payment pays the destination another amount',
    );
    // Without the named payment at its start: refused as well.
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, { ...laterSpeedUp(R, signed), versionTransactionsHex: [signed.hex] }, OUT),
      'The first version is not the payment named',
    );
    // As a first speed-up, the replaced version must be the named payment itself.
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, { ...laterSpeedUp(R, signed), replacesTxid: signed.txid }, OUT),
      'replaces another payment',
    );
  });

  it('bitcoinSignatureFault refuses bytes that are no transaction, and prevouts that are not one per input', () => {
    const signed = Uint8Array.from(Buffer.from(PAYMENT.hex, 'hex'));
    const prevout = { publicKey: R.bitcoinAddress(0, 0).publicKey, amount: 100_000n };
    expect(bitcoinSignatureFault(signed, [prevout])).toBeUndefined();
    expect(bitcoinSignatureFault(Uint8Array.of(1, 2, 3), [prevout])).toBe('it does not decode as a signed transaction');
    expect(bitcoinSignatureFault(signed, [prevout, prevout])).toBe('its inputs are not the proven ones');
  });

  it('bitcoinSignatureFault refuses a transaction without inputs', () => {
    // Raw bytes without inputs, with and without the segwit marker, paying DEST 40,000 sat: they do not decode.
    // The output: amount (8 bytes, little endian), script length 34, the P2TR script of DEST.
    const output = `409c00000000000022${Buffer.from(script(DEST)).toString('hex')}`;
    // Version 2, [marker 00, flag 01,] no input, one output, lock time 0.
    for (const hex of [`0200000000010001${output}00000000`, `020000000001${output}00000000`]) {
      expect(bitcoinSignatureFault(Uint8Array.from(Buffer.from(hex, 'hex')), [])).toBe(
        'it does not decode as a signed transaction',
      );
      // Neither as a version of a payment nor as the replaced version.
      const empty = { txid: 'ab'.repeat(32), hex };
      expectRefusal(
        () => verifyBitcoinSpeedUpPrepare(R, serverSpeedUp(R, { earlier: [empty] }), { ...OUT, txid: empty.txid }),
        'Version 1 is no transaction',
      );
      expectRefusal(
        () => verifyBitcoinSpeedUpPrepare(R, { ...serverSpeedUp(R), originalTransactionHex: hex }, OUT),
        'The replaced transaction is no transaction',
      );
    }
    // Should a decoder ever read one, no signature is never "signed".
    const decode = jest
      .spyOn(Transaction, 'fromRaw')
      .mockReturnValueOnce({ inputsLength: 0 } as unknown as Transaction);
    expect(bitcoinSignatureFault(Uint8Array.from(Buffer.from(PAYMENT.hex, 'hex')), [])).toBe('it spends nothing');
    decode.mockRestore();
  });
});

/** A version of the payment that spends FUND:1 and pays `outputs` and the rest but 200 sat to change 0, signed by R. */
function middle(outputs: { address: string; amount: bigint }[]): { txid: string; hex: string } {
  const paid = outputs.reduce((sum, output) => sum + output.amount, 0n);
  return signedTransaction(R, [FUND_1], [...outputs, { address: change(R, 0), amount: 100_000n - paid - 200n }]);
}

describe('verifyBitcoinSpeedUpPrepare: the chain of versions from the named payment (versionTransactionsHex)', () => {
  const chained = (versions: { hex: string }[] | unknown) => ({
    ...serverSpeedUp(R, { earlier: [FIRST] }),
    versionTransactionsHex: Array.isArray(versions) ? versions.map((version) => version.hex) : versions,
  });
  const AS_NAMED = { ...OUT, txid: FIRST.txid };

  it.each<[string, () => WalletBitcoinSpeedUpPrepare, string]>([
    ['no list', () => chained(undefined) as WalletBitcoinSpeedUpPrepare, 'no list of 1 to 25 transactions'],
    ['a string instead of a list', () => chained(PAYMENT.hex) as WalletBitcoinSpeedUpPrepare, 'no list of 1 to 25'],
    ['an empty list', () => chained([]), 'no list of 1 to 25 transactions'],
    ['26 versions', () => chained(Array.from({ length: 26 }, () => PAYMENT)), 'no list of 1 to 25 transactions'],
    // 25 versions pass the length check and are refused for what they are.
    [
      '25 versions with repeats',
      () => chained([...Array.from({ length: 24 }, () => FIRST), PAYMENT]),
      'Version 2 of the payment repeats',
    ],
    [
      'a version that is no transaction',
      () => ({ ...chained([FIRST, PAYMENT]), versionTransactionsHex: [FIRST.hex, 42 as unknown as string] }),
      'Version 2 is no transaction',
    ],
    ['a first version that is not the named payment', () => chained([SECOND, PAYMENT]), 'first version is not the'],
    ['a last version that is not currentTxid', () => chained([FIRST, SECOND]), 'last version is not the replaced'],
    [
      'a last version that differs from originalTransactionHex',
      () => chained([FIRST, withWitness(PAYMENT, (witness) => [...witness, new Uint8Array([1])])]),
      'The last version differs from the replaced transaction',
    ],
    ['a version twice', () => chained([FIRST, FIRST, PAYMENT]), 'Version 2 of the payment repeats an earlier version'],
    [
      'an unsigned middle version',
      () =>
        chained([
          FIRST,
          rawTransaction(
            [{ txid: fund(R).txid, index: 1 }],
            [
              { address: DEST, amount: 40_000n },
              { address: change(R, 0), amount: 59_800n },
            ],
          ),
          PAYMENT,
        ]),
      'Version 2 of the payment is not signed by this wallet: input 0 has no witness',
    ],
    [
      'a middle version paying another recipient',
      () => chained([FIRST, middle([{ address: OTHER, amount: 40_000n }]), PAYMENT]),
      'Version 2 of the payment does not pay the destination exactly once',
    ],
    [
      'a middle version paying the destination twice',
      () =>
        chained([
          FIRST,
          middle([
            { address: DEST, amount: 20_000n },
            { address: DEST, amount: 20_000n },
          ]),
          PAYMENT,
        ]),
      'Version 2 of the payment does not pay the destination exactly once',
    ],
    [
      'a middle version paying another amount',
      () => chained([FIRST, middle([{ address: DEST, amount: 39_000n }]), PAYMENT]),
      'Version 2 of the payment pays the destination another amount',
    ],
    [
      'a middle version paying someone else besides',
      () =>
        chained([
          FIRST,
          middle([
            { address: DEST, amount: 40_000n },
            { address: OTHER, amount: 1_000n },
          ]),
          PAYMENT,
        ]),
      'Version 2 of the payment pays someone else besides the destination',
    ],
  ])('refuses %s', (_case, prepare, message) => {
    expectRefusal(() => verifyBitcoinSpeedUpPrepare(R, prepare(), AS_NAMED), message);
  });

  it('refuses a middle version that does not spend every input of the version before', () => {
    // FUND:2 alone does not conflict with PAYMENT (FUND:1), although TWO_KEYS spends both.
    const apart = signedTransaction(
      R,
      [FUND_2],
      [
        { address: DEST, amount: 40_000n },
        { address: change(R, 0), amount: 9_800n },
      ],
    );
    const prepare = serverSpeedUp(R, { original: TWO_KEYS, earlier: [PAYMENT, apart], addInput: true });
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, prepare, OUT),
      'Version 2 of the payment does not spend every input of the version before',
    );
  });

  it('compares each version with the one right before it, not only with the first', () => {
    // FIRST (FUND:1), a version with FUND:1 and FUND:2, then PAYMENT (FUND:1 only: it does not replace the one before),
    // then TWO_KEYS (both).
    const both = signedTransaction(
      R,
      [FUND_1, FUND_2],
      [
        { address: DEST, amount: 40_000n },
        { address: change(R, 0), amount: 109_800n },
      ],
    );
    const prepare = serverSpeedUp(R, { original: TWO_KEYS, earlier: [FIRST, both, PAYMENT], addInput: true });
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, prepare, { ...OUT, txid: FIRST.txid }),
      'Version 3 of the payment does not spend every input of the version before',
    );
  });

  it('refuses a version with an input that the replaced version does not spend', () => {
    // TWO_KEYS spends FUND:1 and FUND:2; the replaced PAYMENT only FUND:1.
    const prepare = serverSpeedUp(R, { earlier: [TWO_KEYS] });
    expectRefusal(
      () => verifyBitcoinSpeedUpPrepare(R, prepare, { ...OUT, txid: TWO_KEYS.txid }),
      'Version 1 of the payment spends an input the replaced version does not spend',
    );
  });
});

const PARENT = parent(R);
/** The app offers receive 1, the address of the parent's output to the wallet, as wallet-api requires. */
const IN = { blockchain: 'BitcoinRegtest' as const, txid: PARENT.txid, feeRate: 5, addresses: [receive(R, 1)] };

function incoming(change: (p: WalletBitcoinChildPaysForParentPrepare) => WalletBitcoinChildPaysForParentPrepare) {
  return () => verifyBitcoinChildPaysForParentPrepare(R, change(serverChild(R)), IN);
}

describe('verifyBitcoinChildPaysForParentPrepare (child pays for parent)', () => {
  it('accepts an honest child: the parent’s output to an own address, with the fee the parent lacks', () => {
    const prepare = serverChild(R);
    const summary = verifyBitcoinChildPaysForParentPrepare(R, prepare, IN);
    expect(summary.fee).toBe(BigInt(prepare.fee));
    expect(prepare.fee).toBe(550 + 564);
    expect(verifyBitcoinChildPaysForParentPrepare(R, prepare, { ...IN, txid: PARENT.txid.toUpperCase() }).fee).toBe(
      BigInt(prepare.fee),
    );
    // A higher package rate is shown as it is.
    expect(verifyBitcoinChildPaysForParentPrepare(R, { ...prepare, feeRate: 5.4 }, IN).fee).toBe(BigInt(prepare.fee));
  });

  it.each<
    [string, (p: WalletBitcoinChildPaysForParentPrepare) => WalletBitcoinChildPaysForParentPrepare, string | RegExp]
  >([
    ['another blockchain', (p) => ({ ...p, blockchain: 'Bitcoin' }), 'Prepared for Bitcoin'],
    ['another kind', (p) => ({ ...p, kind: 'speedUp' as 'childPaysForParent' }), 'no child of an incoming'],
    ['another parent', (p) => ({ ...p, parentTxid: 'e'.repeat(64) }), 'pays for another transaction'],
    ['no parent', (p) => ({ ...p, parentTxid: undefined as unknown as string }), 'pays for another transaction'],
    ['a parent that does not decode', (p) => ({ ...p, originalTransactionHex: '00' }), /no transaction|not the/],
    ['another parent transaction', (p) => ({ ...p, originalTransactionHex: fund(R).hex }), 'not the transaction'],
    ['another input count', (p) => ({ ...p, inputs: [...p.inputs, p.inputs[0]] }), 'inputs differ'],
    ['another value', (p) => ({ ...p, inputs: [{ ...p.inputs[0], value: 1 }] }), 'has another value'],
    ['a foreign key', (p) => ({ ...p, inputs: [{ ...p.inputs[0], address: OTHER }] }), 'not held by the key'],
    ['another total', (p) => ({ ...p, totalInput: 1 }), 'input total differs'],
    ['two reported outputs', (p) => ({ ...p, outputs: [...p.outputs, p.outputs[0]] }), 'exactly one output'],
    ['another destination', (p) => ({ ...p, destination: receive(R, 2) }), 'does not pay the offered address'],
    [
      'another reported output',
      (p) => ({ ...p, outputs: [{ ...p.outputs[0], address: receive(R, 2) }] }),
      'does not pay the offered address',
    ],
    [
      'another destination reported for the output',
      (p) => ({ ...p, destination: receive(R, 2), outputs: [{ ...p.outputs[0], address: receive(R, 2) }] }),
      'does not pay the offered address',
    ],
    ['another output value', (p) => ({ ...p, outputs: [{ ...p.outputs[0], value: 1 }] }), 'differs from the reported'],
    ['another amount', (p) => ({ ...p, amount: 1 }), 'differs from the reported amount'],
    ['another remaining', (p) => ({ ...p, remaining: 1 }), 'differs from the reported amount'],
    ['another fee', (p) => ({ ...p, fee: p.fee + 1 }), 'fee differs from the reported fee'],
    ['another additional fee', (p) => ({ ...p, additionalFee: 1 }), 'additional fee differs'],
    ['a small vsize', (p) => ({ ...p, vsize: 50 }), 'does not fit the PSBT'],
    ['a rate off the steps', (p) => ({ ...p, feeRate: 5.05 }), 'is not the requested'],
    ['a rate below the requested', (p) => ({ ...p, feeRate: 4.9 }), 'is not the requested'],
  ])('refuses %s', (_case, change, message) => {
    expectRefusal(incoming(change), message);
  });

  it('refuses a child that spends no output of the parent, or another amount of it', () => {
    expectRefusal(
      () => verifyBitcoinChildPaysForParentPrepare(R, serverChild(R, { onlyOther: true }), IN),
      'Input 0 spends no output of the parent',
    );
    // No input at all: a PSBT with the child's output only.
    const empty = new Transaction();
    empty.addOutputAddress(receive(R, 1), 1_000n, NETWORK);
    let error: unknown;
    try {
      verifyBitcoinChildPaysForParentPrepare(
        R,
        { ...serverChild(R), psbt: base64.encode(empty.toPSBT(0)), inputs: [], totalInput: 0 },
        IN,
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: 'invalid-psbt', message: 'The PSBT has no inputs' });
  });

  it.each([
    ['a PRF ring', prfRing],
    ['a password ring', passwordRing],
  ])('with %s: spends only outputs of the parent at offered addresses, to the first one of them', (_ring, makeRing) => {
    const ring = makeRing();
    const expected = { ...IN, txid: parent(ring).txid, addresses: [receive(ring, 1)] };
    expect(verifyBitcoinChildPaysForParentPrepare(ring, serverChild(ring), expected).inputs).toHaveLength(1);
    // Offered among others, and written in capitals: the scripts are compared.
    expect(
      verifyBitcoinChildPaysForParentPrepare(ring, serverChild(ring), {
        ...expected,
        addresses: [receive(ring, 3), receive(ring, 1).toUpperCase()],
      }).outputs,
    ).toHaveLength(1);
    // An own coin that is no output of the parent, also at an offered address.
    expectRefusal(
      () => verifyBitcoinChildPaysForParentPrepare(ring, serverChild(ring, { other: true }), expected),
      'Input 1 spends no output of the parent',
    );
    // The parent's output at an address that was not offered.
    for (const addresses of [[receive(ring, 0)], [change(ring, 1), receive(ring, 2)]]) {
      expectRefusal(
        () => verifyBitcoinChildPaysForParentPrepare(ring, serverChild(ring), { ...expected, addresses }),
        'Input 0 spends an address that was not offered',
      );
    }
    // Without offered addresses nothing is accepted.
    for (const addresses of [undefined, []]) {
      expectRefusal(
        () => verifyBitcoinChildPaysForParentPrepare(ring, serverChild(ring), { ...expected, addresses }),
        'A child needs the offered addresses of the outputs it spends',
      );
    }
    // A destination that was not offered, or another own address than the one of its first input.
    for (const payTo of [receive(ring, 0), change(ring, 0), OTHER]) {
      expectRefusal(
        () => verifyBitcoinChildPaysForParentPrepare(ring, serverChild(ring, { payTo }), expected),
        'The child does not pay the offered address of its first input',
      );
    }
    // Offered, but not the address of its first input.
    expectRefusal(
      () =>
        verifyBitcoinChildPaysForParentPrepare(ring, serverChild(ring, { payTo: receive(ring, 0) }), {
          ...expected,
          addresses: [receive(ring, 1), receive(ring, 0)],
        }),
      'The child does not pay the offered address of its first input',
    );
  });

  it('refuses an input this wallet does not own', () => {
    const prepare = serverChild(R);
    let error: unknown;
    try {
      verifyBitcoinChildPaysForParentPrepare(R, { ...prepare, psbt: withForeignInput(prepare.psbt) }, IN);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: 'foreign-input' });
  });

  it('refuses outputs to anyone but one own address', () => {
    expectRefusal(
      () => verifyBitcoinChildPaysForParentPrepare(R, serverChild(R, { payTo: OTHER }), IN),
      'does not pay the offered address of its first input',
    );
    expectRefusal(
      () => verifyBitcoinChildPaysForParentPrepare(R, serverChild(R, { extraOutput: true }), IN),
      'exactly one output',
    );
  });

  it('requires a fee for the parent within the bounds, and bounds the fee by the requested rate and the limit', () => {
    expectRefusal(
      () => verifyBitcoinChildPaysForParentPrepare(R, serverChild(R, { packageFee: null }), IN),
      'carries no fee for its parent',
    );
    expectRefusal(
      () =>
        verifyBitcoinChildPaysForParentPrepare(
          R,
          serverChild(R, { packageFee: { fee: 0, ancestorCount: 1, ancestorVsize: 0 } }),
          IN,
        ),
      'pays nothing for its parent',
    );
    expectRefusal(
      () =>
        verifyBitcoinChildPaysForParentPrepare(
          R,
          serverChild(R, { packageFee: { fee: 706, ancestorCount: 1, ancestorVsize: 141 } }),
          IN,
        ),
      'exceeds the requested rate',
    );
    expectRefusal(
      () =>
        verifyBitcoinChildPaysForParentPrepare(
          R,
          serverChild(R, { packageFee: { fee: 1, ancestorCount: 25, ancestorVsize: 141 } }),
          IN,
        ),
      'Invalid packageFee',
    );
    const prepare = serverChild(R);
    expectRefusal(
      () => verifyBitcoinChildPaysForParentPrepare(R, serverChild(R, { fee: prepare.fee + 1 }), IN),
      /exceeds .* at 5 sat\/vB/,
    );
    expectRefusal(
      () => verifyBitcoinChildPaysForParentPrepare(R, prepare, { ...IN, maxFee: BigInt(prepare.fee - 1) }),
      `exceeds the limit of ${prepare.fee - 1} sat`,
    );
    expect(verifyBitcoinChildPaysForParentPrepare(R, prepare, { ...IN, maxFee: BigInt(prepare.fee) }).fee).toBe(
      BigInt(prepare.fee),
    );
    expectRefusal(
      () => verifyBitcoinChildPaysForParentPrepare(R, prepare, { ...IN, feeRate: 0.05 }),
      'Invalid requested',
    );
  });
});

function fakeApi(ring: KeyRing) {
  const out = serverSpeedUp(ring);
  const child = serverChild(ring);
  return {
    out,
    child,
    bitcoinPrepareSpeedUp: jest.fn(async () => out),
    bitcoinPrepareChildPaysForParent: jest.fn(async () => child),
    bitcoinSubmit: jest.fn(async (_b: string, request: { prepareId: string }) => ({
      txid: request.prepareId === out.prepareId ? out.txid : child.txid,
      prepareId: request.prepareId,
      alreadySubmitted: false,
    })),
    bitcoinCancelPrepare: jest.fn(async (): Promise<void> => undefined),
  };
}

function sender(api: ReturnType<typeof fakeApi>, ring: KeyRing) {
  return new BitcoinSend({
    api: api as unknown as WalletApi,
    keys: ring,
    token: 'session',
    now: () => Date.parse('2026-12-15T00:00:00.000Z'),
    submitBackoffMs: () => 0,
  });
}

describe.each([
  ['a PRF session', prfRing],
  ['a password session', passwordRing],
])('BitcoinSend speed-up with %s', (_session, makeRing) => {
  const ring = makeRing();
  const paymentTxid = () => payment(ring).txid;
  const parentTxid = () => parent(ring).txid;

  it('prepares, shows, signs and submits a replace-by-fee speed-up under its prepareId', async () => {
    const api = { ...fakeApi(ring), bitcoinFees: jest.fn() };
    const confirm = jest.fn(async (prepared: PreparedBitcoinSpeedUp) => {
      // The requested rate alone bounds the fee: no class rate is asked for.
      expect(api.bitcoinFees).not.toHaveBeenCalled();
      expect(prepared).toMatchObject({
        direction: 'outgoing',
        feeRate: 10,
        originalFee: 282n,
        originalTxid: paymentTxid(),
        destination: DEST,
        amount: 40_000n,
      });
      return true;
    });
    const result = await sender(api, ring).speedUp({ direction: 'outgoing', txid: paymentTxid() }, confirm, {
      feeRateSatPerVb: 10,
      addresses: [receive(ring, 1)],
      maxFee: api.out.fee,
    });
    expect(api.bitcoinPrepareSpeedUp).toHaveBeenCalledWith(
      'BitcoinRegtest',
      paymentTxid(),
      { feeRateSatPerVb: 10, addresses: [receive(ring, 1)] },
      'session',
    );
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(result.signed.txid).toBe(api.out.txid);
    expect(api.bitcoinSubmit).toHaveBeenCalledWith(
      'BitcoinRegtest',
      { prepareId: api.out.prepareId, transactionHex: result.signed.hex },
      'session',
    );
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('prepares, shows, signs and submits a child that pays for an incoming transaction', async () => {
    const api = fakeApi(ring);
    const result = await sender(api, ring).speedUp(
      { direction: 'incoming', txid: parentTxid() },
      (prepared) => prepared.direction === 'incoming' && prepared.summary.outputs.length === 1,
      { feeRateSatPerVb: 5, addresses: [receive(ring, 1)] },
    );
    expect(api.bitcoinPrepareChildPaysForParent).toHaveBeenCalledWith(
      'BitcoinRegtest',
      parentTxid(),
      { addresses: [receive(ring, 1)], feeRateSatPerVb: 5 },
      'session',
    );
    expect(result.signed.txid).toBe(api.child.txid);
    expect(result.prepared).toMatchObject({ direction: 'incoming', feeRate: 5 });
  });

  it('reads the answer of wallet-api once in both directions: what was checked is what is signed', async () => {
    const api = fakeApi(ring);
    const { out, child } = api;
    api.bitcoinPrepareSpeedUp.mockResolvedValueOnce(once(out));
    api.bitcoinPrepareChildPaysForParent.mockResolvedValueOnce(once(child));
    const options = { feeRateSatPerVb: 10, addresses: [receive(ring, 1)] };
    const outgoing = { direction: 'outgoing' as const, txid: paymentTxid() };
    const replaced = await sender(api, ring).speedUp(outgoing, () => true, options);
    expect(replaced.prepared.prepare).toEqual(out);
    expect(replaced.signed.txid).toBe(out.txid);
    const incoming = { direction: 'incoming' as const, txid: parentTxid() };
    const paid = await sender(api, ring).speedUp(incoming, () => true, { ...options, feeRateSatPerVb: 5 });
    expect(paid.prepared.prepare).toEqual(child);
    expect(paid.signed.txid).toBe(child.txid);
  });

  it('releases a speed-up the user declines, whose confirmation throws, or that this device refuses', async () => {
    const api = fakeApi(ring);
    const target = { direction: 'outgoing' as const, txid: paymentTxid() };
    await expect(sender(api, ring).speedUp(target, () => false, { feeRateSatPerVb: 10 })).rejects.toMatchObject({
      code: 'send-cancelled',
      message: 'The speed-up was not confirmed',
    });
    const boom = new Error('closed');
    await expect(
      sender(api, ring).speedUp(
        target,
        () => {
          throw boom;
        },
        { feeRateSatPerVb: 10 },
      ),
    ).rejects.toBe(boom);
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(2);
    // Refused on the device: a fee above the limit the app passes, a child above it; released, nothing signed.
    await expect(
      sender(api, ring).prepareSpeedUp(target, { feeRateSatPerVb: 10, maxFee: api.out.fee - 1 }),
    ).rejects.toMatchObject({ code: 'speed-up-mismatch' });
    await expect(
      sender(api, ring).prepareSpeedUp(
        { direction: 'incoming', txid: parentTxid() },
        { feeRateSatPerVb: 5, addresses: [receive(ring, 1)], maxFee: 1 },
      ),
    ).rejects.toMatchObject({ code: 'speed-up-mismatch' });
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(4);
    expect(api.bitcoinCancelPrepare).toHaveBeenLastCalledWith('BitcoinRegtest', api.child.prepareId, 'session');
    // An input of someone else, in either direction: released, never shown, nothing signed.
    const confirm = jest.fn(() => true);
    api.bitcoinPrepareSpeedUp.mockResolvedValueOnce({ ...api.out, psbt: withForeignInput(api.out.psbt) });
    await expect(sender(api, ring).speedUp(target, confirm, { feeRateSatPerVb: 10 })).rejects.toMatchObject({
      code: 'foreign-input',
    });
    api.bitcoinPrepareChildPaysForParent.mockResolvedValueOnce({
      ...api.child,
      psbt: withForeignInput(api.child.psbt),
    });
    await expect(
      sender(api, ring).speedUp({ direction: 'incoming', txid: parentTxid() }, confirm, {
        feeRateSatPerVb: 5,
        addresses: [receive(ring, 1)],
      }),
    ).rejects.toMatchObject({ code: 'foreign-input' });
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(6);
    expect(confirm).not.toHaveBeenCalled();
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('never shows or signs a speed-up whose replaced version this wallet did not sign, and releases it', async () => {
    const api = fakeApi(ring);
    const forged = laterSpeedUp(ring, forgedOriginal(ring));
    expect(forged.currentTxid).not.toBe(forged.replacesTxid);
    api.bitcoinPrepareSpeedUp.mockResolvedValueOnce(forged);
    const confirm = jest.fn(() => true);
    await expect(
      sender(api, ring).speedUp({ direction: 'outgoing', txid: paymentTxid() }, confirm, {
        feeRateSatPerVb: 10,
        addresses: [receive(ring, 1)],
      }),
    ).rejects.toMatchObject({ code: 'speed-up-mismatch', message: /not signed by this wallet/ });
    expect(confirm).not.toHaveBeenCalled();
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', forged.prepareId, 'session');
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('binds the answer to the addresses the app offered: never shows or signs another coin, and releases it', async () => {
    const api = fakeApi(ring);
    const out = { direction: 'outgoing' as const, txid: paymentTxid() };
    const added = serverSpeedUp(ring, { addInput: true });
    const confirm = jest.fn(() => true);
    // The app offered nothing, or another address: wallet-api added FUND:2 of receive 1 anyway.
    for (const addresses of [undefined, [receive(ring, 2)]]) {
      api.bitcoinPrepareSpeedUp.mockResolvedValueOnce(added);
      await expect(
        sender(api, ring).speedUp(out, confirm, { feeRateSatPerVb: 10, ...(addresses ? { addresses } : {}) }),
      ).rejects.toMatchObject({ code: 'speed-up-mismatch', message: 'Input 1 spends an address that was not offered' });
    }
    // The child spends an own coin that is no output of the parent, or the parent's output at another address.
    const inc = { direction: 'incoming' as const, txid: parentTxid() };
    api.bitcoinPrepareChildPaysForParent.mockResolvedValueOnce(serverChild(ring, { other: true }));
    await expect(
      sender(api, ring).speedUp(inc, confirm, { feeRateSatPerVb: 5, addresses: [receive(ring, 1)] }),
    ).rejects.toMatchObject({ code: 'speed-up-mismatch', message: 'Input 1 spends no output of the parent' });
    await expect(
      sender(api, ring).speedUp(inc, confirm, { feeRateSatPerVb: 5, addresses: [receive(ring, 0)] }),
    ).rejects.toMatchObject({ code: 'speed-up-mismatch', message: 'Input 0 spends an address that was not offered' });
    expect(confirm).not.toHaveBeenCalled();
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(4);
    expect(api.bitcoinCancelPrepare).toHaveBeenNthCalledWith(1, 'BitcoinRegtest', added.prepareId, 'session');
    expect(api.bitcoinCancelPrepare).toHaveBeenLastCalledWith('BitcoinRegtest', api.child.prepareId, 'session');
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
    // Offered: shown, signed and submitted.
    api.bitcoinPrepareSpeedUp.mockResolvedValueOnce(added);
    api.bitcoinSubmit.mockResolvedValueOnce({ txid: added.txid, prepareId: added.prepareId, alreadySubmitted: false });
    const result = await sender(api, ring).speedUp(out, confirm, {
      feeRateSatPerVb: 10,
      addresses: [receive(ring, 1)],
    });
    expect(result.signed.txid).toBe(added.txid);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('runs the passkey gate before it signs a speed-up and submits its confirmation; a rejection signs nothing', async () => {
    const confirmation = {
      challengeId: 'challenge-id',
      response: { id: 'c', rawId: 'c', type: 'public-key' },
    } as unknown as WalletTransactionConfirmation;
    const gated = (api: ReturnType<typeof fakeApi>, gate: jest.Mock) =>
      new BitcoinSend({
        api: api as unknown as WalletApi,
        keys: ring,
        token: 'session',
        now: () => Date.parse('2026-12-15T00:00:00.000Z'),
        submitBackoffMs: () => 0,
        confirmTransaction: gate,
      });
    const api = fakeApi(ring);
    const gate = jest.fn(async () => confirmation);
    const out = { direction: 'outgoing' as const, txid: paymentTxid() };
    const result = await gated(api, gate).speedUp(out, () => true, { feeRateSatPerVb: 10 });
    expect(gate).toHaveBeenCalledWith({
      blockchain: 'BitcoinRegtest',
      prepareId: api.out.prepareId,
      txid: api.out.txid,
    });
    expect(api.bitcoinSubmit).toHaveBeenCalledWith(
      'BitcoinRegtest',
      { prepareId: api.out.prepareId, transactionHex: result.signed.hex, confirmation },
      'session',
    );
    // The child as well; a declined review never reaches the gate.
    await gated(api, gate).speedUp({ direction: 'incoming', txid: parentTxid() }, () => true, {
      feeRateSatPerVb: 5,
      addresses: [receive(ring, 1)],
    });
    expect(gate).toHaveBeenLastCalledWith({
      blockchain: 'BitcoinRegtest',
      prepareId: api.child.prepareId,
      txid: api.child.txid,
    });
    await expect(gated(api, gate).speedUp(out, () => false, { feeRateSatPerVb: 10 })).rejects.toMatchObject({
      code: 'send-cancelled',
    });
    expect(gate).toHaveBeenCalledTimes(2);
    // A rejected gate: released, nothing signed or submitted.
    const rejected = fakeApi(ring);
    const cancelled = Object.assign(new Error('cancelled'), { name: 'NotAllowedError' });
    await expect(
      gated(rejected, jest.fn().mockRejectedValue(cancelled)).speedUp(out, () => true, { feeRateSatPerVb: 10 }),
    ).rejects.toBe(cancelled);
    expect(rejected.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', rejected.out.prepareId, 'session');
    expect(rejected.bitcoinSubmit).not.toHaveBeenCalled();
    // The PSBT of the caller's object changed from inside the gate, after the device computed the txid it confirms: the
    // device's re-check before the signature finds it changed (`prepare-changed`; it signs only the copy it showed for
    // review, see bitcoin-send-before-sign.test.ts), so no key signs, the speed-up is released and nothing is submitted
    // (the replacement of an outgoing payment and the child that pays for a parent).
    for (const direction of ['outgoing', 'incoming'] as const) {
      const swapped = fakeApi(ring);
      const target = direction === 'outgoing' ? out : { direction, txid: parentTxid() };
      const options =
        direction === 'outgoing' ? { feeRateSatPerVb: 10 } : { feeRateSatPerVb: 5, addresses: [receive(ring, 1)] };
      const own = direction === 'outgoing' ? swapped.out : swapped.child;
      const other = direction === 'outgoing' ? swapped.child.psbt : swapped.out.psbt;
      let shown: PreparedBitcoinSpeedUp | undefined;
      const review = (prepared: PreparedBitcoinSpeedUp) => {
        shown = prepared;
        return true;
      };
      const swap = jest.fn(async () => {
        const held = shown as unknown as { prepare: { psbt: string } };
        held.prepare = { ...held.prepare, psbt: other };
        return confirmation;
      });
      const signPsbt = jest.spyOn(psbtSigning, 'signBitcoinPsbt');
      try {
        await expect(gated(swapped, swap).speedUp(target, review, options)).rejects.toMatchObject({
          code: 'prepare-changed',
        });
        expect(swap).toHaveBeenCalledTimes(1);
        expect(signPsbt).not.toHaveBeenCalled();
        expect(swapped.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', own.prepareId, 'session');
        expect(swapped.bitcoinSubmit).not.toHaveBeenCalled();
      } finally {
        signPsbt.mockRestore();
      }
    }
  });

  it('speeds up a payment that was sped up before, through its proven chain of versions', async () => {
    const api = fakeApi(ring);
    const first = payment(ring, { fee: 100 });
    const later = serverSpeedUp(ring, { earlier: [first, payment(ring, { fee: 200 })] });
    api.bitcoinPrepareSpeedUp.mockResolvedValueOnce(later);
    const confirm = jest.fn(() => true);
    const result = await sender(api, ring).speedUp({ direction: 'outgoing', txid: first.txid }, confirm, {
      feeRateSatPerVb: 10,
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(result.prepared).toMatchObject({ originalTxid: paymentTxid(), destination: DEST, amount: 40_000n });
    expect(result.signed.txid).toBe(later.txid);
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('speeds up a payment to its own address twice, the change at that address, and signs both', async () => {
    const api = fakeApi(ring);
    const own = receive(ring, 0);
    const all = selfPayment(ring);
    const first = selfSpeedUp(ring);
    const live = signBitcoinPsbt(ring, first.psbt);
    const second = selfSpeedUp(ring, { original: live, earlier: [all], currentFee: first.fee });
    const confirm = jest.fn(() => true);
    for (const prepare of [first, second]) {
      api.bitcoinPrepareSpeedUp.mockResolvedValueOnce(prepare);
      api.bitcoinSubmit.mockResolvedValueOnce({
        txid: prepare.txid,
        prepareId: prepare.prepareId,
        alreadySubmitted: false,
      });
      const result = await sender(api, ring).speedUp({ direction: 'outgoing', txid: all.txid }, confirm, {
        feeRateSatPerVb: 10,
        addresses: [receive(ring, 1)],
      });
      expect(result.prepared).toMatchObject({ destination: own, amount: BigInt(SELF_AMOUNT) });
      expect(result.signed.txid).toBe(prepare.txid);
    }
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('never shows or signs a speed-up whose chain of versions changes the amount, and releases it', async () => {
    const api = fakeApi(ring);
    const first = payment(ring, { fee: 100 });
    const changed = payment(ring, { amount: 39_000, fee: 200 });
    const broken = serverSpeedUp(ring, { earlier: [first, changed] });
    api.bitcoinPrepareSpeedUp.mockResolvedValueOnce(broken);
    const confirm = jest.fn(() => true);
    await expect(
      sender(api, ring).speedUp({ direction: 'outgoing', txid: first.txid }, confirm, { feeRateSatPerVb: 10 }),
    ).rejects.toMatchObject({
      code: 'speed-up-mismatch',
      message: 'Version 2 of the payment pays the destination another amount',
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', broken.prepareId, 'session');
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('reports 410 PrepareExpired of the submit as final: nothing was sent, start a new speed-up', async () => {
    const api = fakeApi(ring);
    const expired = new ApiException(
      410,
      'PrepareExpired',
      'PrepareExpired',
      undefined,
      false,
      undefined,
      'This payment expired before it was sent. Nothing left your wallet. Please start a new payment.',
    );
    api.bitcoinSubmit.mockRejectedValueOnce(expired);
    const error = await sender(api, ring)
      .speedUp({ direction: 'outgoing', txid: paymentTxid() }, () => true, { feeRateSatPerVb: 10 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BitcoinSubmitError);
    expect(error).toMatchObject({
      code: 'submit-refused',
      refusal: { statusCode: 410, code: 'PrepareExpired', retryable: false },
    });
    expect(api.bitcoinSubmit).toHaveBeenCalledTimes(1);
  });

  it('releases a speed-up it cannot sign, and keeps a signed one for a second submit', async () => {
    const api = fakeApi(ring);
    api.bitcoinPrepareSpeedUp.mockResolvedValueOnce({ ...api.out, txid: 'cd'.repeat(32) });
    const target = { direction: 'outgoing' as const, txid: paymentTxid() };
    await expect(sender(api, ring).speedUp(target, () => true, { feeRateSatPerVb: 10 })).rejects.toMatchObject({
      code: 'txid-mismatch',
    });
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);

    api.bitcoinSubmit.mockRejectedValue(new ApiException(0, 'network', 'network'));
    const error = await sender(api, ring)
      .speedUp(target, () => true, { feeRateSatPerVb: 10 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BitcoinSubmitError);
    expect(error).toMatchObject({ code: 'submit-unknown', prepared: { direction: 'outgoing', prepare: api.out } });
  });

  it('passes wallet-api’s refusal on', async () => {
    const api = fakeApi(ring);
    const refusal = new ApiException(
      422,
      'FeeRateTooLow',
      'FeeRateTooLow',
      undefined,
      false,
      undefined,
      'Higher.',
      2.1,
    );
    api.bitcoinPrepareSpeedUp.mockRejectedValueOnce(refusal);
    await expect(
      sender(api, ring).speedUp({ direction: 'outgoing', txid: paymentTxid() }, () => true, { feeRateSatPerVb: 2 }),
    ).rejects.toBe(refusal);
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('checks the request before wallet-api is asked', async () => {
    const api = fakeApi(ring);
    const send = sender(api, ring);
    const out = { direction: 'outgoing' as const, txid: paymentTxid() };
    await expect(send.speedUp(out, undefined as never, { feeRateSatPerVb: 10 })).rejects.toMatchObject({
      code: 'confirm-required',
    });
    for (const feeRateSatPerVb of [0, 0.05, 1000.1]) {
      await expect(send.prepareSpeedUp(out, { feeRateSatPerVb })).rejects.toMatchObject({ code: 'invalid-fee-rate' });
    }
    await expect(send.prepareSpeedUp(out, undefined as never)).rejects.toMatchObject({ code: 'invalid-fee-rate' });
    await expect(send.prepareSpeedUp(out, { feeRateSatPerVb: 10, maxFee: -1 })).rejects.toMatchObject({
      code: 'invalid-amount',
    });
    await expect(send.prepareSpeedUp(out, { feeRateSatPerVb: 10, addresses: [] })).rejects.toMatchObject({
      code: 'invalid-addresses',
    });
    await expect(
      send.prepareSpeedUp(out, { feeRateSatPerVb: 10, addresses: 'bcrt1q' as unknown as string[] }),
    ).rejects.toMatchObject({ code: 'invalid-addresses' });
    await expect(
      send.prepareSpeedUp({ direction: 'incoming', txid: parentTxid() }, { feeRateSatPerVb: 5 }),
    ).rejects.toMatchObject({ code: 'invalid-addresses' });
    await expect(
      send.prepareSpeedUp({ direction: 'sideways' as 'incoming', txid: parentTxid() }, { feeRateSatPerVb: 5 }),
    ).rejects.toMatchObject({ code: 'invalid-options' });
    expect(api.bitcoinPrepareSpeedUp).not.toHaveBeenCalled();
    expect(api.bitcoinPrepareChildPaysForParent).not.toHaveBeenCalled();
  });
});

describe('BitcoinSend speed-up of a public-only account', () => {
  it('needs the keys of this device', async () => {
    const api = fakeApi(R);
    const signerSend = new BitcoinSend({
      api: api as unknown as WalletApi,
      account: R,
      signer: { signPsbt: jest.fn() },
    });
    await expect(
      signerSend.prepareSpeedUp({ direction: 'outgoing', txid: PAYMENT.txid }, { feeRateSatPerVb: 10 }),
    ).rejects.toMatchObject({ code: 'async-signer' });
    expect(api.bitcoinPrepareSpeedUp).not.toHaveBeenCalled();
  });
});
