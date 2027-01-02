import type { WalletApi, WalletBitcoinCancelPrepare } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { OutScript, RawTx, SigHash, Transaction } from '@scure/btc-signer';
import { base64 } from '@scure/base';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import { hash160 } from '../derivation/bitcoin-keys';
import { KeyRing } from '../derivation/keyring';
import {
  BitcoinSend,
  BitcoinSubmitError,
  INCREMENTAL_RELAY_FEE_RATE,
  replacedBitcoinPayment,
  verifyBitcoinCancelPrepare,
} from '../index';
import {
  bitcoinOutputScript,
  btcSignerNetwork,
  proveReplacedBitcoinPayment,
  signBitcoinPsbt,
} from '../signing/bitcoin-psbt';
import { WalletError } from '../util/errors';
import { FOREIGN_SCRIPT, fundingTransaction } from './bitcoin-funding';
import { once } from './helpers/once';

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const RECEIVE0 = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk';
const RECEIVE1 = 'bcrt1qd7spv5q28348xl4myc8zmh983w5jx32cs707jh';
const CHANGE0 = 'bcrt1q9u62588spffmq4dzjxsr5l297znf3z6jkgnhsw';
const FOREIGN = 'bcrt1p8wpt9v4frpf3tkn0srd97pksgsxc5hs52lafxwru9kgeephvs7rqjeprhg';
const PAYMENT = 'f'.repeat(64);
const FUND = fundingTransaction(
  [
    { script: FOREIGN_SCRIPT, amount: 1_000n },
    { script: bitcoinOutputScript(RECEIVE0, 'regtest'), amount: 100_000n },
  ],
  { seed: 0x33 },
);
/** Another funding of the wallet: 5,000 sat on receive 1, outputs the cancellation does not spend. */
const FUND2 = fundingTransaction([{ script: bitcoinOutputScript(RECEIVE1, 'regtest'), amount: 5_000n }], {
  seed: 0x44,
});

// One ring for the whole file: nothing here wipes it or derives a sibling, and the checks and the sends only read it.
// Deriving a ring from its words runs PBKDF2 with 2048 rounds of SHA-512, which every call would repeat.
const RING = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'loc' });

function ring(): KeyRing {
  return RING;
}

interface CancelOptions {
  /** Where the PSBT really pays the refund. */
  payTo?: string;
  fee?: number;
  /** The reported fee rate (default 3.6 sat/vB, the fee over 110 vB rounded up to 0.1). */
  feeRate?: number;
  /** A second output to someone else. */
  extraOutput?: boolean;
  /** The witness UTXO understates the input by this many sats (the previous transaction stays the real one). */
  understate?: number;
}

/**
 * A cancellation the way wallet-api builds it: the one input of the payment (100,000 sat on receive 0), one P2WPKH
 * output back to change 0, 392 sat fee (3.6 sat/vB for at most 110 vB, rounded up to 0.1 sat/vB).
 */
function serverCancel(options: CancelOptions = {}): WalletBitcoinCancelPrepare {
  const network = btcSignerNetwork('regtest');
  const fee = options.fee ?? 392;
  const input = 100_000 - (options.understate ?? 0);
  const refund = input - fee - (options.extraOutput ? 1_000 : 0);
  const tx = new Transaction();
  tx.addInput({
    txid: FUND.txid,
    index: 1,
    sequence: 0xfffffffd,
    witnessUtxo: { script: bitcoinOutputScript(RECEIVE0, 'regtest'), amount: BigInt(input) },
    nonWitnessUtxo: FUND.raw,
  });
  tx.addOutputAddress(options.payTo ?? CHANGE0, BigInt(refund), network);
  if (options.extraOutput) tx.addOutputAddress(FOREIGN, 1_000n, network);
  const psbt = base64.encode(tx.toPSBT(0));
  return {
    prepareId: '66666666-6666-4666-8666-666666666666',
    expiresAt: '2026-11-28T00:10:00.000Z',
    blockchain: 'BitcoinRegtest',
    replacesTxid: PAYMENT,
    psbt,
    txid: options.understate ? 'ab'.repeat(32) : signBitcoinPsbt(ring(), psbt).txid,
    refundAddress: CHANGE0,
    refund,
    fee,
    feeRate: options.feeRate ?? 3.6,
    vsize: 110,
    originalFee: 282,
    originalAmount: 40_000,
    totalInput: input,
    inputs: [{ txid: FUND.txid, vout: 1, value: input, address: RECEIVE0 }],
    outputs: [{ address: CHANGE0, value: refund, kind: 'destination' }],
  };
}

const EXPECTED = { blockchain: 'BitcoinRegtest' as const, txid: PAYMENT };

function cancelMessage(change: (prepare: WalletBitcoinCancelPrepare) => WalletBitcoinCancelPrepare): string {
  try {
    verifyBitcoinCancelPrepare(ring(), change(serverCancel()), EXPECTED);
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe('cancel-mismatch');
    return (error as Error).message;
  }
  throw new Error('expected a refusal');
}

describe('verifyBitcoinCancelPrepare', () => {
  it('accepts an honest cancellation: every input own, one output back to the wallet, the reported fee', () => {
    const summary = verifyBitcoinCancelPrepare(ring(), serverCancel(), EXPECTED);
    expect(summary.fee).toBe(392n);
    expect(summary.outputs).toEqual([expect.objectContaining({ amount: 99_608n, change: true })]);
    // The txid is compared without letter case.
    expect(verifyBitcoinCancelPrepare(ring(), serverCancel(), { ...EXPECTED, txid: PAYMENT.toUpperCase() }).fee).toBe(
      392n,
    );
  });

  it.each<[string, (prepare: WalletBitcoinCancelPrepare) => WalletBitcoinCancelPrepare, string]>([
    ['another blockchain', (p) => ({ ...p, blockchain: 'Bitcoin' }), 'Prepared for Bitcoin'],
    ['another payment', (p) => ({ ...p, replacesTxid: 'e'.repeat(64) }), 'replaces another payment'],
    ['no payment', (p) => ({ ...p, replacesTxid: undefined as unknown as string }), 'replaces another payment'],
    ['a foreign refund address', (p) => ({ ...p, refundAddress: FOREIGN }), 'not an address of this wallet'],
    ['another input count', (p) => ({ ...p, inputs: [...p.inputs, p.inputs[0]] }), 'inputs differ'],
    ['another outpoint', (p) => ({ ...p, inputs: [{ ...p.inputs[0], vout: 0 }] }), 'not the reported outpoint'],
    ['another txid', (p) => ({ ...p, inputs: [{ ...p.inputs[0], txid: 'e'.repeat(64) }] }), 'reported outpoint'],
    ['another value', (p) => ({ ...p, inputs: [{ ...p.inputs[0], value: 99_999 }] }), 'has another value'],
    ['another key', (p) => ({ ...p, inputs: [{ ...p.inputs[0], address: RECEIVE1 }] }), 'not held by the key'],
    ['a foreign key', (p) => ({ ...p, inputs: [{ ...p.inputs[0], address: FOREIGN }] }), 'not held by the key'],
    ['another total', (p) => ({ ...p, totalInput: 100_001 }), 'input total differs'],
    ['two reported outputs', (p) => ({ ...p, outputs: [...p.outputs, p.outputs[0]] }), 'exactly one output'],
    ['another reported output', (p) => ({ ...p, outputs: [{ ...p.outputs[0], address: RECEIVE1 }] }), 'refund address'],
    ['another refund', (p) => ({ ...p, refund: 99_000 }), 'refund differs'],
    ['another output value', (p) => ({ ...p, outputs: [{ ...p.outputs[0], value: 1 }] }), 'refund differs'],
    ['another fee', (p) => ({ ...p, fee: 391 }), 'fee differs'],
    ['a rate off the 0.1 sat/vB steps', (p) => ({ ...p, feeRate: 3.55 }), 'Invalid reported fee rate'],
    ['a rate below the relay minimum', (p) => ({ ...p, feeRate: 0.05 }), 'Invalid reported fee rate'],
    ['no rate', (p) => ({ ...p, feeRate: 0 }), 'Invalid reported fee rate'],
    ['a rate as text', (p) => ({ ...p, feeRate: '3.6' as unknown as number }), 'Invalid reported fee rate'],
    ['a rate the fee exceeds', (p) => ({ ...p, feeRate: 3 }), 'does not fit the reported fee rate'],
    ['a rate 0.1 below the fee', (p) => ({ ...p, feeRate: 3.5 }), 'does not fit the reported fee rate'],
    ['a rate 0.1 above the rounded one', (p) => ({ ...p, feeRate: 3.7 }), 'higher than the fee pays'],
    ['a small vsize', (p) => ({ ...p, vsize: 100 }), 'does not fit the PSBT'],
    ['a large vsize', (p) => ({ ...p, vsize: 120 }), 'does not fit the PSBT'],
    ['no vsize', (p) => ({ ...p, vsize: 1.5 }), 'does not fit the PSBT'],
  ])('refuses %s', (_case, change, message) => {
    expect(cancelMessage(change)).toContain(message);
  });

  it('refuses a PSBT that pays someone else or another own address', () => {
    expect(() => verifyBitcoinCancelPrepare(ring(), serverCancel({ payTo: RECEIVE1 }), EXPECTED)).toThrow(
      'does not pay the refund address',
    );
    expect(() => verifyBitcoinCancelPrepare(ring(), serverCancel({ extraOutput: true }), EXPECTED)).toThrow(
      'exactly one output',
    );
  });

  it('refuses a reported fee rate the fee does not pay, and a fee above the rate for the reported vsize', () => {
    // 392 sat for 110 vB is 3.56 sat/vB: reported as 3.6; 5 (or the old whole 4) is more than the fee pays.
    expect(cancelMessage((p) => ({ ...p, feeRate: 5 }))).toContain('higher than the fee pays');
    expect(cancelMessage((p) => ({ ...p, feeRate: 4 }))).toContain('higher than the fee pays');
    // 438 sat fits 4 sat/vB for the estimated 110 vB, but not for the reported 109 vB.
    expect(() =>
      verifyBitcoinCancelPrepare(ring(), { ...serverCancel({ fee: 438, feeRate: 4 }), vsize: 109 }, EXPECTED),
    ).toThrow('does not fit the reported fee rate');
    expect(verifyBitcoinCancelPrepare(ring(), serverCancel({ fee: 438, feeRate: 4 }), EXPECTED).fee).toBe(438n);
  });

  it('accepts the cancellation of a payment of 0.1 sat/vB at its fee plus 0.1 sat/vB for its own size', () => {
    // wallet-api: a payment of 141 vB paid 15 sat; the replacement pays 15 + ceil(0.1 × 110) = 26 sat for at most
    // 110 vB, 0.236 sat/vB, reported as 0.3.
    const cancel = { ...serverCancel({ fee: 26, feeRate: 0.3 }), originalFee: 15 };
    expect(verifyBitcoinCancelPrepare(ring(), cancel, EXPECTED).fee).toBe(26n);
    expect(() => verifyBitcoinCancelPrepare(ring(), { ...cancel, feeRate: 0.2 }, EXPECTED)).toThrow(
      'does not fit the reported fee rate',
    );
    expect(() => verifyBitcoinCancelPrepare(ring(), { ...cancel, feeRate: 0.4 }, EXPECTED)).toThrow(
      'higher than the fee pays',
    );
  });

  it('refuses a fee above the limit this device sets', () => {
    expect(() => verifyBitcoinCancelPrepare(ring(), serverCancel(), { ...EXPECTED, maxFee: 391n })).toThrow(
      'exceeds the limit of 391 sat',
    );
    expect(verifyBitcoinCancelPrepare(ring(), serverCancel(), { ...EXPECTED, maxFee: 392n }).fee).toBe(392n);
  });

  it('never takes an input amount from wallet-api’s word', () => {
    expect(() => verifyBitcoinCancelPrepare(ring(), serverCancel({ understate: 500 }), EXPECTED)).toThrow(WalletError);
  });
});

/**
 * The payment the cancellation replaces, signed by this ring: FUND output 1 (100,000 sat on receive 0) to 40,000 sat
 * for receive 1 and the rest minus `fee` back to change 0 (282 sat by default, 2 sat/vB for its 141 vB).
 */
function signedPayment(fee = 282): { txid: string; hex: string } {
  const network = btcSignerNetwork('regtest');
  const tx = new Transaction();
  tx.addInput({
    txid: FUND.txid,
    index: 1,
    sequence: 0xfffffffd,
    witnessUtxo: { script: bitcoinOutputScript(RECEIVE0, 'regtest'), amount: 100_000n },
    nonWitnessUtxo: FUND.raw,
  });
  tx.addOutputAddress(RECEIVE1, 40_000n, network);
  tx.addOutputAddress(CHANGE0, BigInt(60_000 - fee), network);
  return signBitcoinPsbt(ring(), base64.encode(tx.toPSBT(0)));
}

/**
 * An unsigned transaction with the given inputs: what a lying wallet-api can make up for outputs of the wallet. Its
 * outputs pay change 0, or `script`.
 */
function unsignedPayment(
  inputs: { txid: string; index: number }[],
  outputs: bigint[],
  script: Uint8Array = bitcoinOutputScript(CHANGE0, 'regtest'),
  version = 2,
): { txid: string; hex: string } {
  const raw = RawTx.encode({
    version,
    segwitFlag: false,
    inputs: inputs.map(({ txid, index }) => ({
      txid: Buffer.from(txid, 'hex'),
      index,
      finalScriptSig: new Uint8Array(),
      sequence: 0xfffffffd,
    })),
    outputs: outputs.map((amount) => ({ amount, script })),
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

/** The private key of receive `index` of the ring, derived here independently of the code under test. */
function privateKey(index: number): Uint8Array {
  return HDKey.fromMasterSeed(mnemonicToSeedSync(ABANDON)).derive(`m/84'/1'/0'/0/${index}`).privateKey as Uint8Array;
}

/** An input of {@link signedRaw}: an output of receive `owner` (default 0), signed honestly unless an option says. */
interface PaymentInput {
  txid: string;
  index: number;
  /** The proven amount of the spent output. */
  amount: bigint;
  owner?: number;
  /** The receive index of the key that signs (default the owner's), named in the witness. */
  signer?: number;
  /** The amount the signature commits to (default `amount`). */
  signedAmount?: bigint;
  /** The sighash byte after the signature; the signed digest stays SIGHASH_ALL's. */
  sighashByte?: number;
  /** Sign with the high S (n - s) of the same signature. */
  highS?: boolean;
  /** Use the uncompressed public key, in the witness and in the digest's script code. */
  uncompressed?: boolean;
  scriptSig?: Uint8Array;
  /** A third witness item after the signature and the key. */
  extraWitnessItem?: Uint8Array;
}

/**
 * A payment signed here by hand (BIP-143 digest, DER signature, P2WPKH witness), with inputs and signatures
 * `signBitcoinPsbt` would never produce. Its outputs pay change 0, or `script`.
 */
function signedRaw(
  inputs: PaymentInput[],
  outputs: bigint[],
  script: Uint8Array = bitcoinOutputScript(CHANGE0, 'regtest'),
): { txid: string; hex: string } {
  const digests = new Transaction({ allowUnknownOutputs: true, disableScriptCheck: true });
  inputs.forEach(({ txid, index }) => digests.addInput({ txid, index, sequence: 0xfffffffd }));
  outputs.forEach((amount) => digests.addOutput({ script, amount }));
  const witnesses = inputs.map((input, i) => {
    const compressed = !input.uncompressed;
    const owner = secp256k1.getPublicKey(privateKey(input.owner ?? 0), compressed);
    const key = privateKey(input.signer ?? input.owner ?? 0);
    const scriptCode = OutScript.encode({ type: 'pkh', hash: hash160(owner) });
    const digest = digests.preimageWitnessV0(i, scriptCode, SigHash.ALL, input.signedAmount ?? input.amount);
    let signature = secp256k1.sign(digest, key, { lowS: true });
    if (input.highS) signature = new secp256k1.Signature(signature.r, secp256k1.CURVE.n - signature.s);
    const der = Uint8Array.of(...signature.toDERRawBytes(), input.sighashByte ?? SigHash.ALL);
    const witness = [der, secp256k1.getPublicKey(key, compressed)];
    return input.extraWitnessItem ? [...witness, input.extraWitnessItem] : witness;
  });
  const fields = {
    version: 2,
    inputs: inputs.map(({ txid, index, scriptSig }) => ({
      txid: Buffer.from(txid, 'hex'),
      index,
      finalScriptSig: scriptSig ?? new Uint8Array(),
      sequence: 0xfffffffd,
    })),
    outputs: outputs.map((amount) => ({ amount, script })),
    lockTime: 0,
  };
  const stripped = RawTx.encode({ ...fields, segwitFlag: false, witnesses: [] });
  return {
    txid: Buffer.from(sha256(sha256(stripped)))
      .reverse()
      .toString('hex'),
    hex: Buffer.from(RawTx.encode({ ...fields, segwitFlag: true, witnesses })).toString('hex'),
  };
}

/** FUND output 1 (100,000 sat on receive 0), the input of every cancellation here. */
const FUND_INPUT = { txid: FUND.txid, index: 1, amount: 100_000n };
/** The script of receive 0 as `spent` of proveReplacedBitcoinPayment names it. */
const RECEIVE0_SCRIPT = Buffer.from(bitcoinOutputScript(RECEIVE0, 'regtest')).toString('hex');

/** serverCancel() of the given payment, with its signed transaction as wallet-api sends it (SEC-276). */
function cancelOf(
  payment: { txid: string; hex: string },
  originalFee = 282,
  options: CancelOptions = {},
): WalletBitcoinCancelPrepare {
  return { ...serverCancel(options), replacesTxid: payment.txid, originalTransaction: payment.hex, originalFee };
}

/** The transaction without its witnesses: the same txid, smaller bytes. */
function stripped(hex: string): string {
  const tx = RawTx.decode(Buffer.from(hex, 'hex'));
  return Buffer.from(RawTx.encode({ ...tx, segwitFlag: false, witnesses: undefined })).toString('hex');
}

// SEC-276: the fee of the payment a cancellation replaces, proven on this device instead of taken from wallet-api.
describe('the payment a cancellation replaces', () => {
  it('proves its fee and vsize from its signed transaction and the input amounts of the replacement', () => {
    const payment = signedPayment();
    const cancel = cancelOf(payment);
    const summary = verifyBitcoinCancelPrepare(ring(), cancel, { ...EXPECTED, txid: payment.txid });
    // 113 bytes without witnesses and one P2WPKH witness: 140 vB with a 68-byte signature, 141 vB with a 72-byte one
    // (the real size of a payment this package signed).
    expect(replacedBitcoinPayment(cancel, summary)).toEqual({ fee: 282n, vsize: 140, maxVsize: 141 });
    // A payment at 20 sat/vB, far above any Fast of the regtest node, is proven the same way.
    const dear = signedPayment(2_820);
    expect(replacedBitcoinPayment(cancelOf(dear, 2_820), summary)).toEqual({ fee: 2_820n, vsize: 140, maxVsize: 141 });
  });

  it('counts the size from the witness-free transaction, the same for every signature length', () => {
    // A signature signed here may be one byte shorter than the package's (low R or not): the same 113 bytes without
    // witnesses, the same size.
    const payment = signedRaw([FUND_INPUT], [40_000n, 59_718n]);
    const summary = verifyBitcoinCancelPrepare(ring(), cancelOf(payment), { ...EXPECTED, txid: payment.txid });
    expect(replacedBitcoinPayment(cancelOf(payment), summary)).toEqual({ fee: 282n, vsize: 140, maxVsize: 141 });
  });

  it('keeps the replacement rules: the payment’s fee plus 0.1 sat/vB of the cancellation’s largest size', () => {
    expect(INCREMENTAL_RELAY_FEE_RATE).toBe(0.1);
    const payment = signedPayment();
    const expected = { ...EXPECTED, txid: payment.txid };
    // 282 sat + ⌈0.1 × 110 vB⌉ = 293 sat; 292 sat (2.7 sat/vB for 110 vB) is one too few.
    expect(() =>
      verifyBitcoinCancelPrepare(ring(), cancelOf(payment, 282, { fee: 292, feeRate: 2.7 }), expected),
    ).toThrow('The fee of 292 sat is below 293 sat');
    expect(verifyBitcoinCancelPrepare(ring(), cancelOf(payment, 282, { fee: 293, feeRate: 2.7 }), expected).fee).toBe(
      293n,
    );
    // The payment at 20 sat/vB: its replacement pays 2,820 + 11 sat, the 392 sat of the default is refused.
    const dear = signedPayment(2_820);
    const dearExpected = { ...EXPECTED, txid: dear.txid };
    expect(() => verifyBitcoinCancelPrepare(ring(), cancelOf(dear, 2_820), dearExpected)).toThrow('below 2831 sat');
    expect(
      verifyBitcoinCancelPrepare(ring(), cancelOf(dear, 2_820, { fee: 2_831, feeRate: 25.8 }), dearExpected).fee,
    ).toBe(2_831n);
  });

  it('keeps the replacement rules: a fee rate above the payment’s, also for a payment smaller than its cancellation', () => {
    // 1 input and one output with a 1-byte script: 61 bytes without witnesses, at most 89 vB; it pays 1,000 sat, so
    // up to 11.24 sat/vB. 1,100 sat for the 110 vB of the cancellation pay its fee plus 11 sat, but only 10 sat/vB.
    const payment = signedRaw([FUND_INPUT], [99_000n], new Uint8Array([0x51]));
    const expected = { ...EXPECTED, txid: payment.txid };
    expect(() =>
      verifyBitcoinCancelPrepare(ring(), cancelOf(payment, 1_000, { fee: 1_100, feeRate: 10 }), expected),
    ).toThrow('not above the fee rate of the payment');
    // 1,236 sat × 89 vB > 1,000 sat × 110 vB.
    expect(
      verifyBitcoinCancelPrepare(ring(), cancelOf(payment, 1_000, { fee: 1_236, feeRate: 11.3 }), expected).fee,
    ).toBe(1_236n);
  });

  it('bounds the fee by the rate the caller asked for, and by what the replacement costs where that is higher', () => {
    const payment = signedPayment();
    const check = (feeRate: number, fee: number, reported: number) =>
      verifyBitcoinCancelPrepare(ring(), cancelOf(payment, 282, { fee, feeRate: reported }), {
        ...EXPECTED,
        txid: payment.txid,
        feeRate,
      }).fee;
    // ⌈3.6 × 110 vB⌉ = 396 sat, ⌈3.5 × 110 vB⌉ = 385 sat.
    expect(check(3.6, 396, 3.6)).toBe(396n);
    expect(() => check(3.5, 392, 3.6)).toThrow('The fee of 392 sat exceeds 385 sat at 3.5 sat/vB for 110 vB');
    // At 1 sat/vB the payment's fee plus 0.1 sat/vB decides: 293 sat.
    expect(check(1, 293, 2.7)).toBe(293n);
    expect(() => check(1, 294, 2.7)).toThrow('exceeds 293 sat');
    for (const rate of [0, NaN, 1000.1]) expect(() => check(rate, 293, 2.7)).toThrow('Invalid requested fee rate');

    // A payment smaller than its cancellation: 1,000 sat for at least 88 vB, so at most ⌊1,000 × 110 / 88⌋ + 1 sat.
    const small = signedRaw([FUND_INPUT], [99_000n], new Uint8Array([0x51]));
    const expected = { ...EXPECTED, txid: small.txid, feeRate: 1 };
    expect(
      verifyBitcoinCancelPrepare(ring(), cancelOf(small, 1_000, { fee: 1_251, feeRate: 11.4 }), expected).fee,
    ).toBe(1_251n);
    expect(() =>
      verifyBitcoinCancelPrepare(ring(), cancelOf(small, 1_000, { fee: 1_252, feeRate: 11.4 }), expected),
    ).toThrow('exceeds 1251 sat');
  });

  it('asks for the payment itself once the caller names a rate', () => {
    expect(() => verifyBitcoinCancelPrepare(ring(), serverCancel(), { ...EXPECTED, feeRate: 5 })).toThrow(
      'did not send the payment',
    );
  });

  it('asks for the rate of an answer that names an OpenCryptoPay payment', () => {
    const payment = signedPayment();
    const recovery = { ...cancelOf(payment), paymentId: 'pay-1' };
    const expected = { ...EXPECTED, txid: payment.txid };
    expect(() => verifyBitcoinCancelPrepare(ring(), recovery, expected)).toThrow('names no requested fee rate');
    expect(verifyBitcoinCancelPrepare(ring(), recovery, { ...expected, feeRate: 3.6 }).fee).toBe(392n);
  });

  it('refuses a reported fee of the payment that differs from the proven one', () => {
    const payment = signedPayment();
    expect(() =>
      verifyBitcoinCancelPrepare(ring(), cancelOf(payment, 2_820), { ...EXPECTED, txid: payment.txid }),
    ).toThrow('differs from its proven fee of 282 sat');
  });

  it('refuses a transaction that does not hash to the payment being cancelled', () => {
    const payment = signedPayment();
    const other = signedPayment(500);
    const cancel = { ...cancelOf(payment), originalTransaction: other.hex };
    expect(() => verifyBitcoinCancelPrepare(ring(), cancel, { ...EXPECTED, txid: payment.txid })).toThrow(
      `is not transaction ${payment.txid}`,
    );
    // No hex, nothing, a truncated payment; ten zero bytes decode as an empty transaction of another txid.
    for (const raw of ['zz', '', payment.hex.slice(0, 40), '00'.repeat(10)]) {
      expect(() =>
        verifyBitcoinCancelPrepare(
          ring(),
          { ...cancel, originalTransaction: raw },
          { ...EXPECTED, txid: payment.txid },
        ),
      ).toThrow(/The replaced payment is (no transaction|not transaction)/);
    }
    const notText = { ...cancel, originalTransaction: 42 as unknown as string };
    expect(() => verifyBitcoinCancelPrepare(ring(), notText, { ...EXPECTED, txid: payment.txid })).toThrow(
      'no transaction',
    );
  });

  it('refuses a payment with an input the replacement does not spend: its amount is not proven', () => {
    // The wallet signed a payment of FUND:1 and FUND2:0; the replacement spends FUND:1 only.
    const fund2 = { txid: FUND2.txid, index: 0, amount: 5_000n, owner: 1 };
    const payment = signedRaw([FUND_INPUT, fund2], [50_000n]);
    expect(() => verifyBitcoinCancelPrepare(ring(), cancelOf(payment), { ...EXPECTED, txid: payment.txid })).toThrow(
      'does not spend exactly the inputs of the payment',
    );
    // The same number of inputs, but another one.
    const another = signedRaw([fund2], [500n]);
    expect(() => verifyBitcoinCancelPrepare(ring(), cancelOf(another), { ...EXPECTED, txid: another.txid })).toThrow(
      'Input 0 of the payment is not an input of the cancellation',
    );
  });

  it('refuses a payment that spends one input twice, though as many inputs as the cancellation', () => {
    // Two inputs on each side, the outpoints compared without letter case: FUND:1 counted twice would prove 200,000 sat.
    const twice = signedRaw([FUND_INPUT, FUND_INPUT], [150_000n]);
    const spent = [
      { txid: FUND.txid, vout: 1, amount: 100_000n, script: RECEIVE0_SCRIPT },
      { txid: FUND.txid.toUpperCase(), vout: 0, amount: 1_000n, script: RECEIVE0_SCRIPT },
    ];
    expect(() => proveReplacedBitcoinPayment(twice.hex, twice.txid, spent)).toThrow(
      'Input 1 of the payment is not an input of the cancellation',
    );
  });

  it('refuses a payment that pays out more than its inputs', () => {
    const payment = signedRaw([FUND_INPUT], [100_001n]);
    expect(() => verifyBitcoinCancelPrepare(ring(), cancelOf(payment), { ...EXPECTED, txid: payment.txid })).toThrow(
      'pays out more than its inputs',
    );
  });

  it('refuses a payment the wallet did not sign: a lying wallet-api cannot make up its fee', () => {
    // A made-up transaction of FUND:1 with one 1,000 sat output: 99,000 sat of fee, if it counted as proven, and a
    // cancellation of 99,100 sat fee and 900 sat refund would outbid it.
    const forged = unsignedPayment([{ txid: FUND.txid, index: 1 }], [1_000n]);
    const cancel = cancelOf(forged, 99_000, { fee: 99_100, feeRate: 901 });
    expect(() => verifyBitcoinCancelPrepare(ring(), cancel, { ...EXPECTED, txid: forged.txid })).toThrow(
      'Input 0 of the payment is not signed with a P2WPKH witness',
    );
    // The payment the wallet signed, without its witnesses: the same txid, but nothing shows the wallet signed it.
    const payment = signedPayment();
    const bare = { txid: payment.txid, hex: stripped(payment.hex) };
    expect(() => verifyBitcoinCancelPrepare(ring(), cancelOf(bare), { ...EXPECTED, txid: payment.txid })).toThrow(
      'Input 0 of the payment is not signed with a P2WPKH witness',
    );
  });

  it.each<[string, PaymentInput, string]>([
    [
      'signed for another amount',
      { ...FUND_INPUT, signedAmount: 99_999n },
      'signature of input 0 of the payment is not',
    ],
    [
      'signed by a key of the wallet other than the one of its output',
      { ...FUND_INPUT, signer: 1 },
      'not signed by the key',
    ],
    [
      'signed with SIGHASH_ALL|ANYONECANPAY',
      { ...FUND_INPUT, sighashByte: 0x81 },
      'signature of input 0 of the payment',
    ],
    [
      'signed with SIGHASH_SINGLE',
      { ...FUND_INPUT, sighashByte: SigHash.SINGLE },
      'signature of input 0 of the payment',
    ],
    ['signed with a high S', { ...FUND_INPUT, highS: true }, 'signature of input 0 of the payment is not valid'],
    ['spent with a scriptSig', { ...FUND_INPUT, scriptSig: Uint8Array.of(0x51) }, 'Input 0 of the payment carries a'],
    [
      'with a third witness item',
      { ...FUND_INPUT, extraWitnessItem: Uint8Array.of(0x01) },
      'Input 0 of the payment is not signed with a P2WPKH witness',
    ],
  ])('refuses a payment %s', (_case, input, message) => {
    const payment = signedRaw([input], [40_000n, 59_718n]);
    expect(() => verifyBitcoinCancelPrepare(ring(), cancelOf(payment), { ...EXPECTED, txid: payment.txid })).toThrow(
      message,
    );
    // The same payment, signed honestly, is proven.
    const honest = signedRaw([FUND_INPUT], [40_000n, 59_718n]);
    expect(verifyBitcoinCancelPrepare(ring(), cancelOf(honest), { ...EXPECTED, txid: honest.txid }).fee).toBe(392n);
  });

  it('refuses a witness the key of the spent output does not match, also outside a cancellation', () => {
    // An uncompressed key whose hash a P2WPKH output names is valid for its signature, but no key of this wallet.
    const uncompressed = signedRaw([{ ...FUND_INPUT, uncompressed: true }], [99_000n]);
    const keyHash = hash160(secp256k1.getPublicKey(privateKey(0), false));
    const spentBy = (script: Uint8Array) => [
      { txid: FUND.txid, vout: 1, amount: 100_000n, script: Buffer.from(script).toString('hex') },
    ];
    expect(() =>
      proveReplacedBitcoinPayment(uncompressed.hex, uncompressed.txid, spentBy(Uint8Array.of(0x00, 0x14, ...keyHash))),
    ).toThrow('not signed by the key of the output it spends');
    // A script that ends in the key's hash but is no P2WPKH script.
    const honest = signedRaw([FUND_INPUT], [99_000n]);
    const ownHash = hash160(secp256k1.getPublicKey(privateKey(0), true));
    expect(() =>
      proveReplacedBitcoinPayment(honest.hex, honest.txid, spentBy(Uint8Array.of(0x51, 0x14, ...ownHash))),
    ).toThrow('not signed by the key of the output it spends');
    expect(
      proveReplacedBitcoinPayment(honest.hex, honest.txid, spentBy(Uint8Array.of(0x00, 0x14, ...ownHash))).fee,
    ).toBe(1_000n);
  });

  it('proves a payment of several inputs, each signature with its own input and amount', () => {
    // FUND:1 (100,000 sat on receive 0) and FUND2:0 (5,000 sat on receive 1) to one 100,000 sat output.
    const fund2 = { txid: FUND2.txid, index: 0, amount: 5_000n, owner: 1 };
    const payment = signedRaw([FUND_INPUT, fund2], [100_000n]);
    const receive1 = Buffer.from(bitcoinOutputScript(RECEIVE1, 'regtest')).toString('hex');
    const spent = [
      { txid: FUND.txid, vout: 1, amount: 100_000n, script: RECEIVE0_SCRIPT },
      { txid: FUND2.txid, vout: 0, amount: 5_000n, script: receive1 },
    ];
    expect(proveReplacedBitcoinPayment(payment.hex, payment.txid, spent)).toEqual(
      expect.objectContaining({ fee: 5_000n }),
    );
    // The second input signed for the first one's amount is refused: each signature commits to its own amount.
    const swapped = signedRaw([FUND_INPUT, { ...fund2, signedAmount: 100_000n }], [100_000n]);
    expect(() => proveReplacedBitcoinPayment(swapped.hex, swapped.txid, spent)).toThrow(
      'The signature of input 1 of the payment is not valid',
    );

    // Through a cancellation of both inputs back to change 0.
    const network = btcSignerNetwork('regtest');
    const fee = 5_100;
    const tx = new Transaction();
    tx.addInput({
      txid: FUND.txid,
      index: 1,
      sequence: 0xfffffffd,
      witnessUtxo: { script: bitcoinOutputScript(RECEIVE0, 'regtest'), amount: 100_000n },
      nonWitnessUtxo: FUND.raw,
    });
    tx.addInput({
      txid: FUND2.txid,
      index: 0,
      sequence: 0xfffffffd,
      witnessUtxo: { script: bitcoinOutputScript(RECEIVE1, 'regtest'), amount: 5_000n },
      nonWitnessUtxo: FUND2.raw,
    });
    tx.addOutputAddress(CHANGE0, BigInt(105_000 - fee), network);
    const psbt = base64.encode(tx.toPSBT(0));
    const cancel: WalletBitcoinCancelPrepare = {
      ...serverCancel(),
      replacesTxid: payment.txid,
      originalTransaction: payment.hex,
      originalFee: 5_000,
      psbt,
      txid: signBitcoinPsbt(ring(), psbt).txid,
      refund: 105_000 - fee,
      fee,
      feeRate: 28.7,
      vsize: 178,
      totalInput: 105_000,
      inputs: [
        { txid: FUND.txid, vout: 1, value: 100_000, address: RECEIVE0 },
        { txid: FUND2.txid, vout: 0, value: 5_000, address: RECEIVE1 },
      ],
      outputs: [{ address: CHANGE0, value: 105_000 - fee, kind: 'destination' }],
    };
    const summary = verifyBitcoinCancelPrepare(ring(), cancel, { ...EXPECTED, txid: payment.txid });
    expect(summary.fee).toBe(5_100n);
    expect(replacedBitcoinPayment(cancel, summary)).toEqual(expect.objectContaining({ fee: 5_000n }));
  });

  it('refuses a payment of a transaction version the signature check cannot read', () => {
    const payment = unsignedPayment([{ txid: FUND.txid, index: 1 }], [99_000n], undefined, 4);
    expect(() => verifyBitcoinCancelPrepare(ring(), cancelOf(payment), { ...EXPECTED, txid: payment.txid })).toThrow(
      'The replaced payment has version 4',
    );
  });

  it('proves nothing while wallet-api sends no signed payment', () => {
    const summary = verifyBitcoinCancelPrepare(ring(), serverCancel(), EXPECTED);
    expect(replacedBitcoinPayment(serverCancel(), summary)).toBeUndefined();
    expect(replacedBitcoinPayment({ ...serverCancel(), originalTransaction: null as unknown as string }, summary)).toBe(
      undefined,
    );
  });

  it('hands the proven payment to confirm, and releases a cancellation whose payment does not prove', async () => {
    const payment = signedPayment(2_820);
    const api = fakeApi(cancelOf(payment, 2_820, { fee: 2_831, feeRate: 25.8 }));
    const confirm = jest.fn(async () => true);
    await sender(api).cancelPayment(payment.txid, confirm);
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ replaced: { fee: 2_820n, vsize: 140, maxVsize: 141 } }),
    );

    const plain = fakeApi();
    const plainConfirm = jest.fn(async () => false);
    await expect(sender(plain).cancelPayment(PAYMENT, plainConfirm)).rejects.toMatchObject({ code: 'send-cancelled' });
    expect(plainConfirm.mock.calls[0]).not.toHaveProperty('0.replaced');

    const lying = fakeApi(cancelOf(payment, 282));
    await expect(sender(lying).cancelPayment(payment.txid, () => true)).rejects.toMatchObject({
      code: 'cancel-mismatch',
    });
    expect(lying.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
    expect(lying.bitcoinSubmit).not.toHaveBeenCalled();
  });
});

function fakeApi(prepare = serverCancel()) {
  return {
    bitcoinPrepareCancel: jest.fn(async () => prepare),
    bitcoinSubmit: jest.fn(async () => ({ txid: prepare.txid, prepareId: prepare.prepareId, alreadySubmitted: false })),
    bitcoinCancelPrepare: jest.fn(async (): Promise<void> => undefined),
  };
}

function sender(api: ReturnType<typeof fakeApi>) {
  return new BitcoinSend({
    api: api as unknown as WalletApi,
    keys: ring(),
    token: 'session',
    now: () => Date.parse('2026-11-28T00:00:00.000Z'),
    submitBackoffMs: () => 0,
  });
}

describe('BitcoinSend cancellation of a sent payment', () => {
  it('prepares, shows the fee, signs and submits the replacement under its prepareId', async () => {
    const api = fakeApi();
    const confirm = jest.fn(async () => true);
    const result = await sender(api).cancelPayment(PAYMENT, confirm);
    expect(api.bitcoinPrepareCancel).toHaveBeenCalledWith('BitcoinRegtest', PAYMENT, 'session');
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ blockchain: 'BitcoinRegtest', prepare: serverCancel(), summary: expect.anything() }),
    );
    expect(result.signed.txid).toBe(serverCancel().txid);
    expect(api.bitcoinSubmit).toHaveBeenCalledWith(
      'BitcoinRegtest',
      { prepareId: serverCancel().prepareId, transactionHex: result.signed.hex },
      'session',
    );
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('asks for no class rates, and leaves the cap of the fee to the caller', async () => {
    const payment = signedPayment();
    // 1,000 sat for 110 vB, far above what replaces the payment (293 sat).
    const api = { ...fakeApi(cancelOf(payment, 282, { fee: 1_000, feeRate: 9.1 })), bitcoinFees: jest.fn() };
    const { prepared } = await sender(api).cancelPayment(payment.txid, () => true);
    expect(prepared).toMatchObject({ summary: { fee: 1_000n }, replaced: { fee: 282n } });
    expect(api.bitcoinFees).not.toHaveBeenCalled();
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('reads the answer of wallet-api once: what was checked is what is signed', async () => {
    const answer = { ...serverCancel(), future: 'unknown here' };
    const api = fakeApi();
    api.bitcoinPrepareCancel.mockResolvedValueOnce(once(answer));
    const { prepared, signed } = await sender(api).cancelPayment(PAYMENT, () => true);
    expect(prepared.prepare).toEqual(answer);
    expect(signed.txid).toBe(answer.txid);
  });

  it('releases the prepared replacement when the user declines or the confirmation throws', async () => {
    const api = fakeApi();
    await expect(sender(api).cancelPayment(PAYMENT, () => false)).rejects.toMatchObject({ code: 'send-cancelled' });
    const boom = new Error('closed');
    await expect(
      sender(api).cancelPayment(PAYMENT, () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(2);
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('releases a replacement this device refuses, and one it cannot sign', async () => {
    const refused = fakeApi(serverCancel({ payTo: RECEIVE1 }));
    refused.bitcoinCancelPrepare.mockRejectedValueOnce(new Error('gone'));
    await expect(sender(refused).cancelPayment(PAYMENT, () => true)).rejects.toMatchObject({ code: 'cancel-mismatch' });
    expect(refused.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', serverCancel().prepareId, 'session');

    const unsignable = fakeApi({ ...serverCancel(), txid: 'cd'.repeat(32) });
    await expect(sender(unsignable).cancelPayment(PAYMENT, () => true)).rejects.toMatchObject({
      code: 'txid-mismatch',
    });
    expect(unsignable.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
    expect(unsignable.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('passes wallet-api’s refusal on and keeps a signed replacement for a second submit', async () => {
    const api = fakeApi();
    const refusal = new ApiException(
      409,
      'PaymentConfirmed',
      'PaymentConfirmed',
      undefined,
      false,
      undefined,
      'Too late.',
    );
    api.bitcoinPrepareCancel.mockRejectedValueOnce(refusal);
    await expect(sender(api).cancelPayment(PAYMENT, () => true)).rejects.toBe(refusal);

    api.bitcoinSubmit.mockRejectedValue(new ApiException(0, 'network', 'network'));
    const error = await sender(api)
      .cancelPayment(PAYMENT, () => true)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BitcoinSubmitError);
    expect(error).toMatchObject({ code: 'submit-unknown', prepared: { prepare: serverCancel() } });
  });

  it('keeps to the fee limit the app passes, and checks it before wallet-api is asked', async () => {
    const api = fakeApi();
    await expect(sender(api).cancelPayment(PAYMENT, () => true, { maxFee: 391 })).rejects.toMatchObject({
      code: 'cancel-mismatch',
    });
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
    await expect(sender(api).cancelPayment(PAYMENT, () => true, { maxFee: 392n })).resolves.toMatchObject({
      txid: serverCancel().txid,
    });
    await expect(sender(api).prepareCancel(PAYMENT, { maxFee: -1 })).rejects.toMatchObject({ code: 'invalid-amount' });
    expect(api.bitcoinPrepareCancel).toHaveBeenCalledTimes(2);
  });

  it('needs a confirm callback and the keys of this device', async () => {
    const api = fakeApi();
    await expect(sender(api).cancelPayment(PAYMENT, undefined as never)).rejects.toMatchObject({
      code: 'confirm-required',
    });
    const signerSend = new BitcoinSend({
      api: api as unknown as WalletApi,
      account: ring(),
      signer: { signPsbt: jest.fn() },
    });
    await expect(signerSend.prepareCancel(PAYMENT)).rejects.toMatchObject({ code: 'async-signer' });
    expect(api.bitcoinPrepareCancel).not.toHaveBeenCalled();
  });
});
