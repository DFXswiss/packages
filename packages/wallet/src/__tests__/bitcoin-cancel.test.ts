import type { WalletApi, WalletBitcoinCancelPrepare } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { Transaction } from '@scure/btc-signer';
import { base64 } from '@scure/base';
import { KeyRing } from '../derivation/keyring';
import { BitcoinSend, BitcoinSubmitError, verifyBitcoinCancelPrepare } from '../index';
import { bitcoinOutputScript, btcSignerNetwork, signBitcoinPsbt } from '../signing/bitcoin-psbt';
import { WalletError } from '../util/errors';
import { FOREIGN_SCRIPT, fundingTransaction } from './bitcoin-funding';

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

function ring(): KeyRing {
  return KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'stg' });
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
