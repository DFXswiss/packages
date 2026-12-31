import type { WalletApi, WalletBitcoinPrepare } from '@dfx.swiss/core';
import { ApiException, walletApiRefusal } from '@dfx.swiss/core';
import { Transaction } from '@scure/btc-signer';
import { base64 } from '@scure/base';
import { KeyRing } from '../derivation/keyring';
import {
  BitcoinSend,
  BitcoinSubmitError,
  RECEIVE_ADDRESS_COUNT,
  estimateBitcoinVsize,
  mnemonicFromPrfV1,
  PRF_OUTPUT_BYTES,
  verifyBitcoinPrepare,
} from '../index';
import { bitcoinOutputScript, btcSignerNetwork, signBitcoinPsbt } from '../signing/bitcoin-psbt';
import { WalletError } from '../util/errors';
import { FOREIGN_SCRIPT, fundingTransaction } from './bitcoin-funding';
import { httpError } from './helpers/http-error';

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const RECEIVE0 = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk';
const RECEIVE1 = 'bcrt1qd7spv5q28348xl4myc8zmh983w5jx32cs707jh';
const CHANGE0 = 'bcrt1q9u62588spffmq4dzjxsr5l297znf3z6jkgnhsw';
const DESTINATION = 'bcrt1p8wpt9v4frpf3tkn0srd97pksgsxc5hs52lafxwru9kgeephvs7rqjeprhg';
/** The previous transaction of input A: output 1 pays `value` sat to receive 0 (output 0 is someone else's). */
const fundA = (value: number) =>
  fundingTransaction(
    [
      { script: FOREIGN_SCRIPT, amount: 1_000n },
      { script: bitcoinOutputScript(RECEIVE0, 'regtest'), amount: BigInt(value) },
    ],
    { seed: 0x11 },
  );
const FUND_A = fundA(40_000);
/** The previous transaction of input B: output 0 pays 25 000 sat to receive 1. */
const SCRIPT_B = bitcoinOutputScript(RECEIVE1, 'regtest');
const FUND_B = fundingTransaction([{ script: SCRIPT_B, amount: 25_000n }], { seed: 0x22 });
const TXID_A = FUND_A.txid;
const TXID_B = FUND_B.txid;
const TOTAL_INPUT = 65_000;

// One ring for the whole file: nothing here wipes it or derives a sibling, and the checks and the sends only read it.
// Deriving a ring from its words runs PBKDF2 with 2048 rounds of SHA-512, which every call would repeat.
const RING = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'loc' });

function ring(): KeyRing {
  return RING;
}

/** A PRF session: the ring derived from the PRF output of its passkey. */
function prfRing(): KeyRing {
  return KeyRing.fromMnemonic(mnemonicFromPrfV1(new Uint8Array(PRF_OUTPUT_BYTES).fill(7)), {
    bitcoinNetwork: 'regtest',
    env: 'loc',
  });
}

interface ServerPrepareOptions {
  /** Where the PSBT really sends the change. */
  changeTo?: string;
  /** Fee in the PSBT and in the report; the change (or, for max, the amount) absorbs the difference. */
  fee?: number;
  feeRate?: number;
  vsize?: number;
  changeAddedToFee?: number;
  /** Everything to the destination, no change output. */
  max?: boolean;
  /**
   * Satoshis by which the witness UTXO of input A or B (and the report) understates the real amount; the change
   * shrinks by the same, so the claimed fee stays honest while the real fee grows. The previous transactions stay
   * the real ones.
   */
  understate?: { a?: number; b?: number };
  /** PSBT inputs with a witness UTXO only, without their previous transactions. */
  omitPrevious?: boolean;
}

/**
 * A prepare answer the way wallet-api builds it: PSBT v0, tx v2, witnessUtxo and nonWitnessUtxo, no BIP-32 paths.
 * The default is honest: 2 P2WPKH inputs, a P2TR destination and a P2WPKH change, 221 vB at 2 sat/vB = 442 sat
 * (max: 190 vB, 380 sat). Every other option keeps the report internally consistent with the PSBT.
 */
function serverPrepare(options: ServerPrepareOptions = {}): WalletBitcoinPrepare {
  const network = btcSignerNetwork('regtest');
  const max = options.max ?? false;
  const fee = options.fee ?? (max ? 380 : 442);
  const valueA = 40_000 - (options.understate?.a ?? 0);
  const valueB = 25_000 - (options.understate?.b ?? 0);
  const totalInput = valueA + valueB;
  const amount = max ? totalInput - fee : 50_000;
  const change = max ? 0 : totalInput - amount - fee;
  const previous = (raw: Uint8Array) => (options.omitPrevious ? {} : { nonWitnessUtxo: raw });
  const tx = new Transaction();
  tx.addInput({
    txid: TXID_A,
    index: 1,
    sequence: 0xfffffffd,
    witnessUtxo: { script: bitcoinOutputScript(RECEIVE0, 'regtest'), amount: BigInt(valueA) },
    ...previous(FUND_A.raw),
  });
  tx.addInput({
    txid: TXID_B,
    index: 0,
    sequence: 0xfffffffd,
    witnessUtxo: { script: bitcoinOutputScript(RECEIVE1, 'regtest'), amount: BigInt(valueB) },
    ...previous(FUND_B.raw),
  });
  tx.addOutputAddress(DESTINATION, BigInt(amount), network);
  if (!max) tx.addOutputAddress(options.changeTo ?? CHANGE0, BigInt(change), network);
  const psbt = base64.encode(tx.toPSBT(0));
  // An unprovable PSBT is refused before signing, so its reported txid is never compared.
  const provable = !options.understate && !options.omitPrevious;
  return {
    prepareId: '44444444-4444-4444-8444-444444444444',
    expiresAt: '2026-11-28T00:10:00.000Z',
    blockchain: 'BitcoinRegtest',
    psbt,
    txid: provable ? signBitcoinPsbt(ring(), psbt).txid : 'ab'.repeat(32),
    destination: DESTINATION,
    amount,
    fee,
    feeRate: options.feeRate ?? 2,
    change,
    changeAddress: max ? null : CHANGE0,
    changeAddedToFee: options.changeAddedToFee ?? 0,
    vsize: options.vsize ?? (max ? 190 : 221),
    rbf: true,
    totalInput,
    uneconomicalUtxos: 0,
    inputs: [
      { txid: TXID_A, vout: 1, value: valueA, address: RECEIVE0 },
      { txid: TXID_B, vout: 0, value: valueB, address: RECEIVE1 },
    ],
    outputs: max
      ? [{ address: DESTINATION, value: amount, kind: 'destination' }]
      : [
          { address: DESTINATION, value: amount, kind: 'destination' },
          { address: CHANGE0, value: change, kind: 'change' },
        ],
  };
}

/**
 * A max payment with 1 P2WPKH input (RECEIVE0) and 1 P2WPKH output (RECEIVE1): weight 437..438 WU, so the vsize is
 * 110 vB for both signature lengths (ceil(437 / 4) = ceil(438 / 4) = 110).
 */
interface SinglePrepareOptions {
  fee: number;
  feeRate: number;
  vsize?: number;
  input?: number;
}

function singlePrepare(options: SinglePrepareOptions): WalletBitcoinPrepare {
  const network = btcSignerNetwork('regtest');
  const input = options.input ?? 40_000;
  const amount = input - options.fee;
  const fund = fundA(input);
  const tx = new Transaction();
  tx.addInput({
    txid: fund.txid,
    index: 1,
    sequence: 0xfffffffd,
    witnessUtxo: { script: bitcoinOutputScript(RECEIVE0, 'regtest'), amount: BigInt(input) },
    nonWitnessUtxo: fund.raw,
  });
  tx.addOutputAddress(RECEIVE1, BigInt(amount), network);
  const psbt = base64.encode(tx.toPSBT(0));
  return {
    prepareId: '55555555-5555-4555-8555-555555555555',
    expiresAt: '2026-11-28T00:10:00.000Z',
    blockchain: 'BitcoinRegtest',
    psbt,
    txid: signBitcoinPsbt(ring(), psbt).txid,
    destination: RECEIVE1,
    amount,
    fee: options.fee,
    feeRate: options.feeRate,
    change: 0,
    changeAddress: null,
    changeAddedToFee: 0,
    vsize: options.vsize ?? 110,
    rbf: true,
    totalInput: input,
    uneconomicalUtxos: 0,
    inputs: [{ txid: fund.txid, vout: 1, value: input, address: RECEIVE0 }],
    outputs: [{ address: RECEIVE1, value: amount, kind: 'destination' }],
  };
}

const SINGLE_PARAMS = {
  addresses: [RECEIVE0],
  changeAddress: CHANGE0,
  destination: RECEIVE1,
  amount: 'max' as const,
  allowOwnDestination: true,
};

function fakeApi(prepare: WalletBitcoinPrepare) {
  return {
    bitcoinPrepare: jest.fn(async () => prepare),
    bitcoinSubmit: jest.fn(async () => ({ txid: prepare.txid, prepareId: prepare.prepareId, alreadySubmitted: false })),
    bitcoinCancelPrepare: jest.fn(async (): Promise<void> => undefined),
    bitcoinAccount: jest.fn(async () => ({})),
    bitcoinFees: jest.fn(async () => ({
      blockchain: 'BitcoinRegtest',
      source: 'sync',
      unit: 'sat/vB',
      rates: { fast: 5, normal: 2, slow: 1 },
    })),
  };
}

function sender(api: ReturnType<typeof fakeApi>, overrides: { submitAttempts?: number } = {}) {
  return new BitcoinSend({
    api: api as unknown as WalletApi,
    keys: ring(),
    submitBackoffMs: () => 0,
    ...overrides,
  });
}

const PARAMS = {
  addresses: [RECEIVE0, RECEIVE1],
  changeAddress: CHANGE0,
  destination: DESTINATION,
  amount: 50_000,
  feeRate: 'normal' as const,
};

const CONFIRM = () => true;

function expected(overrides: Partial<Parameters<typeof verifyBitcoinPrepare>[2]> = {}) {
  return {
    blockchain: 'BitcoinRegtest' as const,
    addresses: [RECEIVE0, RECEIVE1],
    changeAddress: CHANGE0,
    destination: DESTINATION,
    amount: 50_000n as bigint | 'max',
    feeRate: { satPerVb: 2, exact: false },
    ...overrides,
  };
}

function expectCode(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe(code);
    return;
  }
  throw new Error(`expected a WalletError with code ${code}, but nothing was thrown`);
}

/** A `prepare-mismatch` whose message names the check that refused. */
function expectMismatch(run: () => unknown, message: RegExp): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe('prepare-mismatch');
    expect((error as WalletError).message).toMatch(message);
    return;
  }
  throw new Error(`expected a prepare-mismatch matching ${message}, but nothing was thrown`);
}

async function submitError(run: Promise<unknown>): Promise<BitcoinSubmitError> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(BitcoinSubmitError);
    return error as BitcoinSubmitError;
  }
  throw new Error('expected a BitcoinSubmitError, but nothing was thrown');
}

describe('BitcoinSend', () => {
  it('prepares on the server, verifies, signs on the device and submits the raw transaction', async () => {
    const prepare = serverPrepare();
    const api = fakeApi(prepare);
    const send = new BitcoinSend({ api: api as unknown as WalletApi, keys: ring(), token: 'wallet-token' });
    const confirm = jest.fn(() => true);

    const result = await send.send(PARAMS, confirm);

    expect(send.blockchain).toBe('BitcoinRegtest');
    expect(api.bitcoinPrepare).toHaveBeenCalledWith(
      'BitcoinRegtest',
      {
        addresses: [RECEIVE0, RECEIVE1],
        changeAddress: CHANGE0,
        destination: DESTINATION,
        amount: '50000',
        feeRate: 'normal',
      },
      'wallet-token',
    );
    expect(api.bitcoinFees).toHaveBeenCalledWith('BitcoinRegtest', 'wallet-token');
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ prepare }));
    expect(result.prepared.summary.fee).toBe(442n);
    expect(result.prepared.feeRate).toEqual({ satPerVb: 2, exact: false });
    expect(result.prepared.vsize).toEqual({ min: 220, max: 221 });
    expect(result.prepared.summary.inputs.map((input) => input.path)).toEqual(["m/84'/1'/0'/0/0", "m/84'/1'/0'/0/1"]);
    expect(result.signed.txid).toBe(prepare.txid);
    expect(api.bitcoinSubmit).toHaveBeenCalledWith(
      'BitcoinRegtest',
      { prepareId: prepare.prepareId, transactionHex: result.signed.hex },
      'wallet-token',
    );
    expect(result.alreadySubmitted).toBe(false);

    const tx = Transaction.fromRaw(Buffer.from(result.signed.hex, 'hex'));
    expect(tx.version).toBe(2);
    expect(tx.getInput(0).finalScriptWitness).toHaveLength(2);
    expect(tx.getInput(1).finalScriptWitness).toHaveLength(2);
    // The device estimate brackets the real size of the signed transaction.
    expect(tx.vsize).toBeGreaterThanOrEqual(result.prepared.vsize.min);
    expect(tx.vsize).toBeLessThanOrEqual(result.prepared.vsize.max);
  });

  it('sends max and explicit fee rates as wallet-api expects', async () => {
    const api = fakeApi(serverPrepare());
    const send = sender(api);
    // The honest answer has change, which a max payment must not have.
    const prepared = send.prepare({ ...PARAMS, amount: 'max', feeRate: undefined, feeRateSatPerVb: 3 });
    await expect(prepared).rejects.toMatchObject({ code: 'prepare-mismatch' });
    expect(api.bitcoinPrepare).toHaveBeenCalledWith(
      'BitcoinRegtest',
      expect.objectContaining({ amount: 'max', feeRateSatPerVb: 3 }),
      undefined,
    );
    const request = (api.bitcoinPrepare.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(request).not.toHaveProperty('feeRate');
    expect(api.bitcoinFees).not.toHaveBeenCalled();
  });

  it('passes the custom fee rate bounds of fees() and of a prepare through (feature customFeeRate)', async () => {
    const api = fakeApi({ ...serverPrepare(), feeRateLimits: { min: 1, max: 10 } });
    const fees = {
      blockchain: 'BitcoinRegtest',
      source: 'fallback',
      unit: 'sat/vB',
      rates: { fast: 2, normal: 2, slow: 1 },
      custom: { min: 1, max: 10 },
    };
    api.bitcoinFees.mockResolvedValueOnce(fees as never);
    const send = sender(api);
    await expect(send.fees()).resolves.toEqual(fees);
    const prepared = await send.prepare({ ...PARAMS, feeRate: undefined, feeRateSatPerVb: 2 });
    expect(prepared.prepare.feeRateLimits).toEqual({ min: 1, max: 10 });
    expect(prepared.feeRate).toEqual({ satPerVb: 2, exact: true });
  });

  it('passes the refusal of a custom fee rate outside the bounds on with its user message and bounds', async () => {
    const api = fakeApi(serverPrepare());
    const sentence = 'This fee rate is not possible right now. Please enter a fee rate within the limits shown.';
    api.bitcoinPrepare.mockRejectedValueOnce(
      new ApiException(422, 'FeeRateOutOfRange', 'FeeRateOutOfRange', undefined, false, undefined, sentence, 1, 10),
    );
    const error = await sender(api)
      .prepare({ ...PARAMS, feeRate: undefined, feeRateSatPerVb: 11 })
      .catch((e: unknown) => e);
    expect(walletApiRefusal(error)).toEqual({
      statusCode: 422,
      code: 'FeeRateOutOfRange',
      userMessage: sentence,
      retryable: false,
      min: 1,
      max: 10,
    });
    // Nothing was prepared, so nothing is released.
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('asks for the normal fee rate explicitly when none is chosen', async () => {
    const api = fakeApi(serverPrepare());
    await sender(api).prepare({ ...PARAMS, feeRate: undefined });
    expect(api.bitcoinPrepare).toHaveBeenCalledWith(
      'BitcoinRegtest',
      expect.objectContaining({ feeRate: 'normal' }),
      undefined,
    );
  });

  it('refuses an invalid explicit fee rate before calling the server', async () => {
    const api = fakeApi(serverPrepare());
    const send = sender(api);
    for (const feeRateSatPerVb of [0, 0.05, 0.15, 1000.1, Number.NaN]) {
      await expect(send.prepare({ ...PARAMS, feeRateSatPerVb })).rejects.toMatchObject({ code: 'invalid-fee-rate' });
    }
    expect(api.bitcoinPrepare).not.toHaveBeenCalled();
  });

  it('prepares with an explicit fee rate below 1 sat/vB and checks the fee in 0.1 sat/vB steps', async () => {
    // One input, one output: 110 vB. 0.1 sat/vB pays ceil(11) = 11 sat, 0.2 pays 22, 0.3 pays 33.
    for (const [rate, fee] of [
      [0.1, 11],
      [0.2, 22],
      [0.3, 33],
    ]) {
      const api = fakeApi(singlePrepare({ fee, feeRate: rate }));
      const prepared = await sender(api).prepare({ ...SINGLE_PARAMS, feeRateSatPerVb: rate });
      expect(api.bitcoinPrepare).toHaveBeenCalledWith(
        'BitcoinRegtest',
        expect.objectContaining({ feeRateSatPerVb: rate }),
        undefined,
      );
      expect(prepared.feeRate).toEqual({ satPerVb: rate, exact: true });
      expect(prepared.summary.fee).toBe(BigInt(fee));
    }
    // A fee below the rate for the vsize, or above it, is still refused.
    for (const fee of [9, 13]) {
      const api = fakeApi(singlePrepare({ fee, feeRate: 0.1 }));
      await expect(sender(api).prepare({ ...SINGLE_PARAMS, feeRateSatPerVb: 0.1 })).rejects.toMatchObject({
        code: 'prepare-mismatch',
      });
    }
    // Another rate than the requested one is refused as well.
    const other = fakeApi(singlePrepare({ fee: 22, feeRate: 0.2 }));
    await expect(sender(other).prepare({ ...SINGLE_PARAMS, feeRateSatPerVb: 0.1 })).rejects.toMatchObject({
      code: 'prepare-mismatch',
    });
  });

  it('requires a confirm callback', async () => {
    const api = fakeApi(serverPrepare());
    const send = sender(api);
    await expect(send.send(PARAMS, undefined as unknown as Parameters<BitcoinSend['send']>[1])).rejects.toMatchObject({
      code: 'confirm-required',
    });
    expect(api.bitcoinPrepare).not.toHaveBeenCalled();
  });

  // wallet-api feature `fiatValues`: `fiat` of the prepare answer reaches the review unchanged, for display only.
  it('hands the fiat values of the prepare answer to the review unchanged', async () => {
    const fiat = {
      chf: { amount: '36.26', fee: '0.32' },
      usd: { amount: '45.12', fee: '0.40' },
      sourceTime: '2026-11-27T23:59:55.000Z',
      stale: false,
      testValue: true,
    };
    const api = fakeApi({ ...serverPrepare(), fiat });
    const confirm = jest.fn(() => true);
    const result = await sender(api).send(PARAMS, confirm);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ prepare: expect.objectContaining({ fiat }) }));
    expect(result.prepared.prepare.fiat).toEqual(fiat);
    expect(result.prepared.summary.fee).toBe(442n);
  });

  it('checks the PSBT the same way with fiat values: a mismatch is still refused before the review', async () => {
    const fiat = {
      chf: { amount: '0.01', fee: '0.00' },
      sourceTime: '2026-11-27T23:59:55.000Z',
      stale: true,
      testValue: true,
    };
    const api = fakeApi({ ...serverPrepare(), fee: 441, fiat });
    const confirm = jest.fn(() => true);
    await expect(sender(api).send(PARAMS, confirm)).rejects.toMatchObject({ code: 'prepare-mismatch' });
    expect(confirm).not.toHaveBeenCalled();
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('does not sign or submit when the user declines', async () => {
    const api = fakeApi(serverPrepare());
    const send = sender(api);
    await expect(send.send(PARAMS, () => false)).rejects.toMatchObject({ code: 'send-cancelled' });
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
    // Its coins are released on wallet-api at once, not kept reserved for the prepare's lifetime.
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', serverPrepare().prepareId, undefined);
  });

  it('releases the prepared payment when the review fails, and keeps the failure', async () => {
    const api = fakeApi(serverPrepare());
    const send = sender(api);
    const closed = new Error('screen closed');
    await expect(
      send.send(PARAMS, () => {
        throw closed;
      }),
    ).rejects.toBe(closed);
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('still reports a declined payment when wallet-api cannot release it', async () => {
    const api = fakeApi(serverPrepare());
    api.bitcoinCancelPrepare.mockRejectedValueOnce(new Error('offline'));
    const send = sender(api);
    await expect(send.send(PARAMS, () => false)).rejects.toMatchObject({ code: 'send-cancelled' });
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
  });

  it('cancels a prepared payment with the session token and passes a refusal on', async () => {
    const api = fakeApi(serverPrepare());
    const send = new BitcoinSend({ api: api as unknown as WalletApi, keys: ring(), token: 'wallet-token' });
    await expect(send.cancel('p-1')).resolves.toBeUndefined();
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', 'p-1', 'wallet-token');
    const refusal = new Error('409 PrepareAlreadySubmitted');
    api.bitcoinCancelPrepare.mockRejectedValueOnce(refusal);
    await expect(send.cancel('p-2')).rejects.toBe(refusal);
  });

  it('does not release a payment the user confirmed', async () => {
    const api = fakeApi(serverPrepare());
    await sender(api).send(PARAMS, CONFIRM);
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('refuses to submit a transaction whose txid differs from the prepared one', async () => {
    const api = fakeApi({ ...serverPrepare(), txid: 'ff'.repeat(32) });
    const send = sender(api);
    await expect(send.send(PARAMS, CONFIRM)).rejects.toMatchObject({ code: 'txid-mismatch' });
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
    // Never signed, so never submitted: its coins are released on wallet-api.
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
  });

  it('refuses an inflated fee with a matching lower change before asking the user', async () => {
    // 1000 sat instead of 442: change lowered by the same amount, everything reported consistently.
    const api = fakeApi(serverPrepare({ fee: 1_000 }));
    const send = sender(api);
    const confirm = jest.fn(() => true);
    await expect(send.send(PARAMS, confirm)).rejects.toMatchObject({ code: 'prepare-mismatch' });
    await expect(send.send({ ...PARAMS, feeRate: undefined, feeRateSatPerVb: 2 }, confirm)).rejects.toMatchObject({
      code: 'prepare-mismatch',
    });
    expect(confirm).not.toHaveBeenCalled();
    // A payment this device refuses to sign is released on wallet-api as well.
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(2);
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('refuses understated input amounts, so two prepares cannot yield combinable signatures', async () => {
    // Each prepare understates another input by 10 000 sat and lowers the change by the same: claimed fee 442 sat,
    // real fee 10 442 sat. Before the fix both passed every check with the same txid; witness 0 of one and witness 1
    // of the other made a valid transaction paying 10 000 sat more than confirmed. Now neither is signed.
    for (const understate of [{ b: 10_000 }, { a: 10_000 }]) {
      const api = fakeApi(serverPrepare({ understate }));
      const confirm = jest.fn(() => true);
      await expect(sender(api).send(PARAMS, confirm)).rejects.toMatchObject({ code: 'previous-output-mismatch' });
      expect(confirm).not.toHaveBeenCalled();
      expect(api.bitcoinSubmit).not.toHaveBeenCalled();
    }
  });

  it('refuses a prepared PSBT whose inputs do not carry their previous transactions', async () => {
    const api = fakeApi(serverPrepare({ omitPrevious: true }));
    const confirm = jest.fn(() => true);
    await expect(sender(api).send(PARAMS, confirm)).rejects.toMatchObject({ code: 'missing-previous-transaction' });
    expect(confirm).not.toHaveBeenCalled();
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('bounds the fee by the fees() rate of the chosen class', async () => {
    // 4 sat/vB × 221 vB = 884 sat: within `fast` (5 sat/vB), above `normal` (2 sat/vB).
    const api = fakeApi(serverPrepare({ fee: 884, feeRate: 4 }));
    const send = sender(api);
    const prepared = await send.prepare({ ...PARAMS, feeRate: 'fast' });
    expect(prepared.summary.fee).toBe(884n);
    expect(prepared.feeRate).toEqual({ satPerVb: 5, exact: false });
    await expect(send.prepare(PARAMS)).rejects.toMatchObject({ code: 'prepare-mismatch' });
  });

  it('refuses when fees() reports no rate for the chosen class', async () => {
    const api = fakeApi(serverPrepare());
    api.bitcoinFees.mockResolvedValueOnce({
      blockchain: 'BitcoinRegtest',
      source: 'sync',
      unit: 'sat/vB',
      rates: {} as never,
    });
    await expect(sender(api).prepare(PARAMS)).rejects.toMatchObject({ code: 'invalid-fee-rate' });
    // The prepare wallet-api made is never signed: it is released.
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledWith('BitcoinRegtest', serverPrepare().prepareId, undefined);
  });

  it('releases the prepare when fees() fails, and passes the failure on', async () => {
    const api = fakeApi(serverPrepare());
    const down = new Error('fees unavailable');
    api.bitcoinFees.mockRejectedValueOnce(down);
    await expect(sender(api).send(PARAMS, CONFIRM)).rejects.toBe(down);
    expect(api.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('passes a refused prepare on without a release, also when fees() fails as well', async () => {
    const api = fakeApi(serverPrepare());
    const refused = new Error('422 InsufficientFunds');
    api.bitcoinPrepare.mockRejectedValueOnce(refused);
    api.bitcoinFees.mockRejectedValueOnce(new Error('fees unavailable'));
    await expect(sender(api).prepare(PARAMS)).rejects.toBe(refused);
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
  });

  it('accepts a fees() class rate above 1000 sat/vB and bounds the fee by it, not by 1000', async () => {
    // fast = 1200 sat/vB: 1200 × 110 vB = 132000 sat. Only the explicit feeRateSatPerVb is limited to 0.1..1000.
    const highFees = (api: ReturnType<typeof fakeApi>) =>
      api.bitcoinFees.mockResolvedValue({
        blockchain: 'BitcoinRegtest',
        source: 'sync',
        unit: 'sat/vB',
        rates: { fast: 1200, normal: 2, slow: 1 },
      });

    const honest = fakeApi(singlePrepare({ fee: 132_000, feeRate: 1200, input: 1_000_000 }));
    highFees(honest);
    const prepared = await sender(honest).prepare({ ...SINGLE_PARAMS, feeRate: 'fast' });
    expect(prepared.feeRate).toEqual({ satPerVb: 1200, exact: false });
    expect(prepared.summary.fee).toBe(132_000n);

    // A rate above the fees() class is still refused.
    const above = fakeApi(singlePrepare({ fee: 132_110, feeRate: 1201, input: 1_000_000 }));
    highFees(above);
    await expect(sender(above).prepare({ ...SINGLE_PARAMS, feeRate: 'fast' })).rejects.toMatchObject({
      code: 'prepare-mismatch',
    });

    // The explicit request rate stays limited to 0.1..1000, before the server is called.
    const explicit = fakeApi(singlePrepare({ fee: 132_000, feeRate: 1200, input: 1_000_000 }));
    const tooHigh = sender(explicit).prepare({ ...SINGLE_PARAMS, feeRateSatPerVb: 1001 });
    await expect(tooHigh).rejects.toMatchObject({ code: 'invalid-fee-rate' });
    expect(explicit.bitcoinPrepare).not.toHaveBeenCalled();
  });

  it('refuses a fees() class rate that is no multiple of 0.1 sat/vB', async () => {
    for (const normal of [2.55, 0.05, 0]) {
      const api = fakeApi(serverPrepare());
      api.bitcoinFees.mockResolvedValueOnce({
        blockchain: 'BitcoinRegtest',
        source: 'sync',
        unit: 'sat/vB',
        rates: { fast: 5, normal, slow: 0.1 },
      });
      await expect(sender(api).prepare(PARAMS)).rejects.toMatchObject({ code: 'invalid-fee-rate' });
    }
  });

  it('bounds the fee by a fees() class rate below 1 sat/vB', async () => {
    const quiet = (api: ReturnType<typeof fakeApi>) =>
      api.bitcoinFees.mockResolvedValue({
        blockchain: 'BitcoinRegtest',
        source: 'sync',
        unit: 'sat/vB',
        rates: { fast: 2.5, normal: 0.7, slow: 0.2 },
      });
    const honest = fakeApi(singlePrepare({ fee: 22, feeRate: 0.2 }));
    quiet(honest);
    const prepared = await sender(honest).prepare({ ...SINGLE_PARAMS, feeRate: 'slow' });
    expect(prepared.feeRate).toEqual({ satPerVb: 0.2, exact: false });
    expect(prepared.summary.fee).toBe(22n);
    // 0.3 sat/vB is above the slow class of 0.2.
    const above = fakeApi(singlePrepare({ fee: 33, feeRate: 0.3 }));
    quiet(above);
    await expect(sender(above).prepare({ ...SINGLE_PARAMS, feeRate: 'slow' })).rejects.toMatchObject({
      code: 'prepare-mismatch',
    });
  });

  it('retries a lost submit answer with the same prepareId and never prepares again', async () => {
    const prepare = serverPrepare();
    const api = fakeApi(prepare);
    api.bitcoinSubmit
      .mockRejectedValueOnce(new ApiException(0, 'Network error'))
      .mockResolvedValueOnce({ txid: prepare.txid, prepareId: prepare.prepareId, alreadySubmitted: true });
    const send = sender(api);

    const result = await send.send(PARAMS, CONFIRM);

    expect(result.alreadySubmitted).toBe(true);
    expect(result.txid).toBe(prepare.txid);
    expect(api.bitcoinPrepare).toHaveBeenCalledTimes(1);
    expect(api.bitcoinSubmit).toHaveBeenCalledTimes(2);
    const [first, second] = api.bitcoinSubmit.mock.calls as unknown as unknown[][];
    expect(second[1]).toEqual(first[1]);
    expect(second[1]).toEqual({ prepareId: prepare.prepareId, transactionHex: result.signed.hex });
  });

  it('throws submit-unknown with prepared and signed when the outcome stays unknown, and submit() resumes', async () => {
    const prepare = serverPrepare();
    const api = fakeApi(prepare);
    api.bitcoinSubmit.mockRejectedValue(new ApiException(502, 'Bad gateway'));
    const send = sender(api, { submitAttempts: 3 });

    const error = await submitError(send.send(PARAMS, CONFIRM));

    expect(error.code).toBe('submit-unknown');
    expect(error.prepared.prepare.prepareId).toBe(prepare.prepareId);
    expect(error.signed.txid).toBe(prepare.txid);
    expect(api.bitcoinSubmit).toHaveBeenCalledTimes(3);
    expect(api.bitcoinPrepare).toHaveBeenCalledTimes(1);

    api.bitcoinSubmit.mockReset();
    api.bitcoinSubmit.mockResolvedValue({ txid: prepare.txid, prepareId: prepare.prepareId, alreadySubmitted: true });
    const resumed = await send.submit(error.prepared, error.signed);
    expect(resumed.alreadySubmitted).toBe(true);
    expect(api.bitcoinSubmit).toHaveBeenCalledWith(
      'BitcoinRegtest',
      { prepareId: prepare.prepareId, transactionHex: error.signed.hex },
      undefined,
    );
    expect(api.bitcoinPrepare).toHaveBeenCalledTimes(1);
  });

  it('makes every attempt, however long ago the payment was prepared, and no more', async () => {
    const api = fakeApi({ ...serverPrepare(), expiresAt: '2000-01-01T00:00:00.000Z' });
    api.bitcoinSubmit.mockRejectedValue(new ApiException(0, 'Network error'));
    const error = await submitError(sender(api).send(PARAMS, CONFIRM));
    expect(error.code).toBe('submit-unknown');
    expect(api.bitcoinSubmit).toHaveBeenCalledTimes(6);
  });

  it('reports a first-attempt 4xx as refused and a 4xx after a lost answer as unknown', async () => {
    const refusedApi = fakeApi(serverPrepare());
    refusedApi.bitcoinSubmit.mockRejectedValueOnce(new ApiException(400, 'Rejected'));
    const refused = await submitError(sender(refusedApi).send(PARAMS, CONFIRM));
    expect(refused.code).toBe('submit-refused');
    expect(refused.signed.hex).toMatch(/^[0-9a-f]+$/);
    expect(refusedApi.bitcoinSubmit).toHaveBeenCalledTimes(1);

    const unknownApi = fakeApi(serverPrepare());
    unknownApi.bitcoinSubmit
      .mockRejectedValueOnce(new ApiException(0, 'Network error'))
      .mockRejectedValueOnce(new ApiException(400, 'Rejected'));
    const unknown = await submitError(sender(unknownApi).send(PARAMS, CONFIRM));
    expect(unknown.code).toBe('submit-unknown');
    expect(unknownApi.bitcoinSubmit).toHaveBeenCalledTimes(2);
  });

  it.each<[string, number, Record<string, unknown>]>([
    ['a 502 with the body of a 400', 502, { statusCode: 400, code: 'Bad' }],
    ['a 400 with the body of a 502', 400, { statusCode: 502 }],
    ['a 400 with a malformed status', 400, { statusCode: '400' }],
    ['a final refusal', 502, { statusCode: 410, code: 'PrepareExpired', userMessage: 'Expired.', retryable: false }],
    [
      'a refused confirmation',
      502,
      { statusCode: 400, code: 'TransactionConfirmationInvalid', userMessage: 'Nothing was sent.', retryable: false },
    ],
    ['a retryable refusal', 409, { statusCode: 503, code: 'SpendLockBusy', userMessage: 'Busy.', retryable: true }],
  ])('leaves the outcome open and repeats nothing when status and body differ: %s', async (_name, status, body) => {
    const api = fakeApi(serverPrepare());
    const cause = await httpError(status, { message: 'x', ...body });
    api.bitcoinSubmit.mockRejectedValueOnce(cause);
    const send = sender(api);
    const error = await submitError(send.send(PARAMS, CONFIRM));
    expect(error).toMatchObject({ code: 'submit-unknown', cause, refusal: undefined });
    expect(error.message).not.toMatch(/nothing was sent/i);
    expect(api.bitcoinSubmit).toHaveBeenCalledTimes(1);
    expect(api.bitcoinCancelPrepare).not.toHaveBeenCalled();
    // The open outcome is remembered: a later 4xx does not prove that nothing was sent.
    api.bitcoinSubmit.mockRejectedValueOnce(new ApiException(404, 'Prepare not found', 'PrepareNotFound'));
    expect((await submitError(send.submit(error.prepared, error.signed))).code).toBe('submit-unknown');
  });

  it('reports a 4xx on a resume after submit-unknown as unknown, not refused', async () => {
    const prepare = serverPrepare();
    const api = fakeApi(prepare);
    api.bitcoinSubmit.mockRejectedValue(new ApiException(502, 'Bad gateway'));
    const send = sender(api, { submitAttempts: 2 });
    const first = await submitError(send.send(PARAMS, CONFIRM));
    expect(first.code).toBe('submit-unknown');

    api.bitcoinSubmit.mockReset();
    api.bitcoinSubmit.mockRejectedValueOnce(new ApiException(410, 'Prepare expired', 'PrepareExpired'));
    const expired = await submitError(send.submit(first.prepared, first.signed));
    expect(expired.code).toBe('submit-unknown');
    expect(api.bitcoinSubmit).toHaveBeenCalledTimes(1);

    api.bitcoinSubmit.mockRejectedValueOnce(new ApiException(404, 'Prepare not found', 'PrepareNotFound'));
    const notFound = await submitError(send.submit(first.prepared, first.signed));
    expect(notFound.code).toBe('submit-unknown');
    expect(api.bitcoinPrepare).toHaveBeenCalledTimes(1);
  });

  it('reports a 4xx on a resume after another txid as unknown', async () => {
    const prepare = serverPrepare();
    const api = fakeApi(prepare);
    api.bitcoinSubmit
      .mockResolvedValueOnce({ txid: 'ee'.repeat(32), prepareId: prepare.prepareId, alreadySubmitted: false })
      .mockRejectedValueOnce(new ApiException(410, 'Prepare expired', 'PrepareExpired'));
    const send = sender(api);
    const first = await submitError(send.send(PARAMS, CONFIRM));
    expect(first.code).toBe('submit-unknown');
    const resumed = await submitError(send.submit(first.prepared, first.signed));
    expect(resumed.code).toBe('submit-unknown');
  });

  it('reports a 4xx on a resume as unknown in a new instance when the caller marks the outcome unknown', async () => {
    const prepare = serverPrepare();
    const api = fakeApi(prepare);
    api.bitcoinSubmit.mockRejectedValue(new ApiException(0, 'Network error'));
    const first = await submitError(sender(api, { submitAttempts: 1 }).send(PARAMS, CONFIRM));
    expect(first.code).toBe('submit-unknown');

    api.bitcoinSubmit.mockReset();
    api.bitcoinSubmit.mockRejectedValue(new ApiException(410, 'Prepare expired', 'PrepareExpired'));
    const fresh = sender(api);
    const marked = await submitError(fresh.submit(first.prepared, first.signed, { outcomeUnknown: true }));
    expect(marked.code).toBe('submit-unknown');

    // Without the mark a new instance knows of no lost answer: a plain 4xx stays a refusal.
    const unmarked = await submitError(sender(api).submit(first.prepared, first.signed));
    expect(unmarked.code).toBe('submit-refused');
  });

  /** A refusal of a wallet-api that owns the payment life cycle: with its user message and retry hint. */
  const refusal = (status: number, code: string, retryable: boolean, prepareId?: string) =>
    new ApiException(status, code, code, undefined, retryable, prepareId, `${code} for the user.`);

  it('takes a refusal with a retry hint as the stored outcome, also after a lost answer', async () => {
    const prepare = serverPrepare();
    const api = fakeApi(prepare);
    api.bitcoinSubmit
      .mockRejectedValueOnce(new ApiException(0, 'Network error'))
      .mockRejectedValueOnce(refusal(422, 'BroadcastRejected', false));
    const error = await submitError(sender(api).send(PARAMS, CONFIRM));
    expect(error.code).toBe('submit-refused');
    expect(error.message).toBe('BroadcastRejected for the user.');
    expect(error.refusal).toEqual({
      statusCode: 422,
      code: 'BroadcastRejected',
      userMessage: 'BroadcastRejected for the user.',
      retryable: false,
    });
    expect(error.signed.txid).toBe(prepare.txid);
    expect(api.bitcoinSubmit).toHaveBeenCalledTimes(2);

    // A new instance that was told of the lost answer gets the same: the service's answer is the outcome.
    api.bitcoinSubmit.mockReset();
    api.bitcoinSubmit.mockRejectedValueOnce(refusal(410, 'PrepareExpired', false));
    const resumed = await submitError(sender(api).submit(error.prepared, error.signed, { outcomeUnknown: true }));
    expect(resumed.code).toBe('submit-refused');
    expect(resumed.refusal?.code).toBe('PrepareExpired');
  });

  it('does not retry a final 5xx that wallet-api marks as not retryable', async () => {
    const api = fakeApi(serverPrepare());
    api.bitcoinSubmit.mockRejectedValue(refusal(502, 'BroadcastFailed', false));
    const error = await submitError(sender(api).send(PARAMS, CONFIRM));
    expect(error.code).toBe('submit-refused');
    expect(error.refusal).toMatchObject({ code: 'BroadcastFailed', retryable: false });
    expect(api.bitcoinSubmit).toHaveBeenCalledTimes(1);
  });

  it('retries a retryable 5xx refusal, and refuses a retryable 4xx at once with its retry hint', async () => {
    const prepare = serverPrepare();
    const api = fakeApi(prepare);
    api.bitcoinSubmit
      .mockRejectedValueOnce(refusal(503, 'SpendLockBusy', true))
      .mockResolvedValueOnce({ txid: prepare.txid, prepareId: prepare.prepareId, alreadySubmitted: false });
    await expect(sender(api).send(PARAMS, CONFIRM)).resolves.toMatchObject({ txid: prepare.txid });
    expect(api.bitcoinSubmit).toHaveBeenCalledTimes(2);

    const blocked = fakeApi(prepare);
    blocked.bitcoinSubmit.mockRejectedValue(refusal(409, 'PaymentUnresolved', true, 'other-prepare'));
    const error = await submitError(sender(blocked).send(PARAMS, CONFIRM));
    expect(error.code).toBe('submit-refused');
    expect(error.refusal).toEqual({
      statusCode: 409,
      code: 'PaymentUnresolved',
      userMessage: 'PaymentUnresolved for the user.',
      retryable: true,
      prepareId: 'other-prepare',
    });
    expect(blocked.bitcoinSubmit).toHaveBeenCalledTimes(1);
  });

  it('leaves the amount rule to wallet-api: 0 is sent, and its refusal carries the user message', async () => {
    const api = fakeApi(serverPrepare());
    api.bitcoinPrepare.mockRejectedValueOnce(
      new ApiException(400, 'AmountInvalid', 'AmountInvalid', undefined, false, undefined, 'Enter a valid amount.'),
    );
    const error = await sender(api)
      .prepare({ ...PARAMS, amount: 0 })
      .catch((e) => e);
    expect(api.bitcoinPrepare).toHaveBeenCalledWith(
      'BitcoinRegtest',
      expect.objectContaining({ amount: '0' }),
      undefined,
    );
    expect(walletApiRefusal(error)).toMatchObject({ code: 'AmountInvalid', userMessage: 'Enter a valid amount.' });
    // A negative or fractional amount is no amount in sats at all: refused on this device before any request.
    for (const amount of [-1, 1.5]) {
      await expect(sender(api).prepare({ ...PARAMS, amount })).rejects.toMatchObject({ code: 'invalid-amount' });
    }
    expect(api.bitcoinPrepare).toHaveBeenCalledTimes(1);
  });

  it('keeps a lost answer unknown when a retryable refusal follows that says nothing about this payment', async () => {
    const prepare = serverPrepare();
    const api = fakeApi(prepare);
    api.bitcoinSubmit
      .mockRejectedValueOnce(new ApiException(0, 'Network error'))
      .mockRejectedValueOnce(refusal(409, 'PaymentUnresolved', true, 'other-prepare'));
    const send = sender(api);
    const error = await submitError(send.send(PARAMS, CONFIRM));
    // The first attempt may still be queued once the other payment left `queued`: not "nothing was sent".
    expect(error.code).toBe('submit-unknown');
    expect(error.refusal).toMatchObject({ code: 'PaymentUnresolved', retryable: true, prepareId: 'other-prepare' });
    // The lost answer is still remembered: a later 4xx without retryable stays unknown too.
    api.bitcoinSubmit.mockReset();
    api.bitcoinSubmit.mockRejectedValueOnce(new ApiException(401, 'SessionInvalid', 'SessionInvalid'));
    expect((await submitError(send.submit(error.prepared, error.signed))).code).toBe('submit-unknown');
    // A final refusal is the stored outcome and ends the memory.
    api.bitcoinSubmit.mockRejectedValueOnce(refusal(410, 'PrepareExpired', false));
    expect((await submitError(send.submit(error.prepared, error.signed))).code).toBe('submit-refused');
    api.bitcoinSubmit.mockRejectedValueOnce(new ApiException(401, 'SessionInvalid', 'SessionInvalid'));
    expect((await submitError(send.submit(error.prepared, error.signed))).code).toBe('submit-refused');
  });

  it('reads the outcome of a payment by its prepare id alone', async () => {
    const prepare = serverPrepare();
    const api = fakeApi(prepare);
    api.bitcoinSubmit.mockResolvedValueOnce({
      txid: prepare.txid,
      prepareId: prepare.prepareId,
      alreadySubmitted: true,
      status: 'queued',
    });
    const send = new BitcoinSend({ api: api as unknown as WalletApi, keys: ring(), token: 'session' });
    await expect(send.outcome(prepare.prepareId)).resolves.toMatchObject({ status: 'queued', alreadySubmitted: true });
    expect(api.bitcoinSubmit).toHaveBeenCalledWith('BitcoinRegtest', { prepareId: prepare.prepareId }, 'session');
  });

  it('asks wallet-api for the receive scan with the first 50 receive addresses of this device', async () => {
    const api = fakeApi(serverPrepare());
    const send = new BitcoinSend({ api: api as unknown as WalletApi, keys: ring(), token: 'session' });
    await send.receiveAccount();
    await send.receiveAccount(10);
    const [[, first, token], [, second]] = api.bitcoinAccount.mock.calls as unknown as [
      string,
      { receiveAddresses: string[]; historyLimit?: number },
      string,
    ][];
    expect(RECEIVE_ADDRESS_COUNT).toBe(50);
    expect(first.receiveAddresses).toHaveLength(RECEIVE_ADDRESS_COUNT);
    expect(first.receiveAddresses.slice(0, 2)).toEqual([RECEIVE0, RECEIVE1]);
    expect(first.historyLimit).toBeUndefined();
    expect(token).toBe('session');
    expect(second).toEqual({ receiveAddresses: first.receiveAddresses, historyLimit: 10 });
  });

  it('hands the opaque historyId of wallet-api to the app unchanged (wallet-api#146)', async () => {
    const historyId = `h-${'Ab0_-'.repeat(4)}Ab`;
    const prepare = serverPrepare();
    const api = fakeApi(prepare);
    const payment = { txid: prepare.txid, status: 'queued', historyId };
    const account = {
      history: [{ txid: prepare.txid, historyId }],
      outgoing: [payment],
      unresolvedPayment: payment,
    };
    api.bitcoinAccount.mockResolvedValueOnce(account).mockResolvedValueOnce(account);
    const send = sender(api);
    for (const answer of [await send.receiveAccount(), await send.account([RECEIVE0])]) {
      expect(answer.history[0].historyId).toBe(historyId);
      expect(answer.outgoing?.[0].historyId).toBe(historyId);
      expect(answer.unresolvedPayment?.historyId).toBe(historyId);
    }

    const submitted = { txid: prepare.txid, prepareId: prepare.prepareId, alreadySubmitted: false, historyId };
    api.bitcoinSubmit.mockResolvedValueOnce(submitted).mockResolvedValueOnce({ ...submitted, status: 'queued' });
    await expect(send.send(PARAMS, CONFIRM)).resolves.toMatchObject({ historyId, txid: prepare.txid });
    await expect(send.outcome(prepare.prepareId)).resolves.toMatchObject({ historyId, status: 'queued' });
  });

  it('keeps prepared and signed when the server answers the submit with another txid', async () => {
    const prepare = serverPrepare();
    const api = fakeApi(prepare);
    const other = { txid: 'ee'.repeat(32), prepareId: prepare.prepareId, alreadySubmitted: false };
    api.bitcoinSubmit.mockResolvedValueOnce(other);
    const error = await submitError(sender(api).send(PARAMS, CONFIRM));
    expect(error.code).toBe('submit-unknown');
    expect(error.response).toEqual(other);
    expect(error.signed.txid).toBe(prepare.txid);
    expect(api.bitcoinSubmit).toHaveBeenCalledTimes(1);
  });

  it('reads the account with and without a history limit', async () => {
    const api = fakeApi(serverPrepare());
    const send = sender(api);
    await send.account([RECEIVE0]);
    await send.account([RECEIVE0, RECEIVE1], 10);
    expect(api.bitcoinAccount.mock.calls).toEqual([
      ['BitcoinRegtest', { addresses: [RECEIVE0] }, undefined],
      ['BitcoinRegtest', { addresses: [RECEIVE0, RECEIVE1], historyLimit: 10 }, undefined],
    ]);
  });

  it('passes the optional request flags and refuses an unknown fee rate choice before calling the server', async () => {
    const api = fakeApi(serverPrepare());
    await sender(api).prepare({ ...PARAMS, rbf: true, includeUnconfirmed: true, allowOwnDestination: false });
    expect(api.bitcoinPrepare).toHaveBeenCalledWith(
      'BitcoinRegtest',
      expect.objectContaining({ rbf: true, includeUnconfirmed: true, allowOwnDestination: false }),
      undefined,
    );

    const refused = fakeApi(serverPrepare());
    await expect(sender(refused).prepare({ ...PARAMS, feeRate: 'turbo' as never })).rejects.toMatchObject({
      code: 'invalid-fee-rate',
    });
    expect(refused.bitcoinPrepare).not.toHaveBeenCalled();
  });

  // CONTRIBUTING "Password wallets are equal to PRF wallets", item 5: the sale needs no key, so a PRF session and a
  // password session (the ring of the seed its password opens, as `ring()` of these fixtures) name it alike.
  const SALE = { currency: 'EUR', amount: '10.53', payoutAccount: 'CH…2957' };
  const WITH_SALE = expect.objectContaining({ sale: SALE });
  const sendWith = (api: ReturnType<typeof fakeApi>, keys: KeyRing) =>
    new BitcoinSend({ api: api as unknown as WalletApi, keys, submitBackoffMs: () => 0 });

  it('prepares a payment of a sale with a password session, and names the sale only then', async () => {
    const api = fakeApi(serverPrepare());
    const prepared = await sendWith(api, ring()).prepare({ ...PARAMS, sale: SALE });
    expect(prepared.request).toMatchObject({ sale: SALE });
    expect(api.bitcoinPrepare).toHaveBeenCalledWith('BitcoinRegtest', WITH_SALE, undefined);

    const ordinary = fakeApi(serverPrepare());
    await sendWith(ordinary, ring()).prepare(PARAMS);
    expect(ordinary.bitcoinPrepare.mock.calls[0][1]).not.toHaveProperty('sale');
  });

  it('names the sale with a PRF session alike, and checks the answer against its ring', async () => {
    // The fixtures' server prepare spends the password ring's coins, so the PRF ring refuses that answer with the same
    // check as every payment (prepare-mismatch); the request it sent named the sale exactly as the password session's.
    const api = fakeApi(serverPrepare());
    await expect(sendWith(api, prfRing()).prepare({ ...PARAMS, sale: SALE })).rejects.toMatchObject({
      code: 'prepare-mismatch',
    });
    expect(api.bitcoinPrepare).toHaveBeenCalledWith('BitcoinRegtest', WITH_SALE, undefined);
    const passwordRequest = fakeApi(serverPrepare());
    await sendWith(passwordRequest, ring()).prepare({ ...PARAMS, sale: SALE });
    expect(api.bitcoinPrepare.mock.calls[0][1]).toEqual(passwordRequest.bitcoinPrepare.mock.calls[0][1]);
  });

  // The swap needs no key either: both sessions name it alike.
  const SWAP = { orderUid: 'Q1A2B3', targetAssetId: 'Spark:BTC', targetAmount: '0.00098' };

  it('prepares the payment of a swap with a password session, and names the swap only then', async () => {
    const api = fakeApi(serverPrepare());
    const prepared = await sendWith(api, ring()).prepare({ ...PARAMS, swap: SWAP });
    expect(prepared.request).toMatchObject({ swap: SWAP });
    expect(prepared.request).not.toHaveProperty('sale');
    expect(api.bitcoinPrepare.mock.calls[0][1]).toMatchObject({ swap: SWAP });

    const ordinary = fakeApi(serverPrepare());
    await sendWith(ordinary, ring()).prepare(PARAMS);
    expect(ordinary.bitcoinPrepare.mock.calls[0][1]).not.toHaveProperty('swap');
  });

  it('names the swap with a PRF session alike', async () => {
    // As with the sale above: the PRF ring refuses the password ring's coins, after the same request.
    const api = fakeApi(serverPrepare());
    await expect(sendWith(api, prfRing()).prepare({ ...PARAMS, swap: SWAP })).rejects.toMatchObject({
      code: 'prepare-mismatch',
    });
    const passwordRequest = fakeApi(serverPrepare());
    await sendWith(passwordRequest, ring()).prepare({ ...PARAMS, swap: SWAP });
    expect(api.bitcoinPrepare.mock.calls[0][1]).toEqual(passwordRequest.bitcoinPrepare.mock.calls[0][1]);
  });

  it.each([
    [400, 'SwapInvalid'],
    [403, 'WalletFeatureDisabled'],
  ])('answers the refusal of a swap as wallet-api gives it (%i %s)', async (status, code) => {
    const refused = new ApiException(status, 'refused', code);
    const api = fakeApi(serverPrepare());
    api.bitcoinPrepare.mockRejectedValueOnce(refused);
    // Also with a sale at once: both go to wallet-api, which decides.
    await expect(sender(api).prepare({ ...PARAMS, sale: SALE, swap: SWAP })).rejects.toBe(refused);
    expect(api.bitcoinPrepare.mock.calls[0][1]).toMatchObject({ sale: SALE, swap: SWAP });
    expect(api.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('refuses a prepared fee above maxFee', async () => {
    // The honest fee is 442 sat.
    await expect(sender(fakeApi(serverPrepare())).prepare({ ...PARAMS, maxFee: 441 })).rejects.toMatchObject({
      code: 'prepare-mismatch',
    });
    const prepared = await sender(fakeApi(serverPrepare())).prepare({ ...PARAMS, maxFee: 442n });
    expect(prepared.summary.fee).toBe(442n);
  });

  it('waits between submit attempts, by default 500 ms doubling up to 8 s', async () => {
    const prepare = serverPrepare();
    const api = fakeApi(prepare);
    api.bitcoinSubmit
      .mockRejectedValueOnce(new ApiException(503, 'Unavailable'))
      .mockResolvedValueOnce({ txid: prepare.txid, prepareId: prepare.prepareId, alreadySubmitted: true });
    const waits: number[] = [];
    const send = new BitcoinSend({
      api: api as unknown as WalletApi,
      keys: ring(),
      submitBackoffMs: (attempt) => {
        waits.push(attempt);
        return 1;
      },
    });
    await expect(send.send(PARAMS, CONFIRM)).resolves.toMatchObject({ alreadySubmitted: true });
    expect(waits).toEqual([0]);

    // Default backoff: 500 ms doubling, at most 8 s (setTimeout runs its callback at once, recording the delay).
    const delays: (number | undefined)[] = [];
    const timer = jest.spyOn(global, 'setTimeout').mockImplementation(((callback: () => void, ms?: number) => {
      delays.push(ms);
      callback();
      return 0;
    }) as never);
    try {
      const failing = fakeApi(prepare);
      failing.bitcoinSubmit.mockRejectedValue(new ApiException(503, 'Unavailable'));
      const retrying = new BitcoinSend({ api: failing as unknown as WalletApi, keys: ring(), submitAttempts: 7 });
      expect((await submitError(retrying.send(PARAMS, CONFIRM))).code).toBe('submit-unknown');
      expect(failing.bitcoinSubmit).toHaveBeenCalledTimes(7);
      // First the limit of the check before the signature.
      expect(delays).toEqual([10_000, 500, 1000, 2000, 4000, 8000, 8000]);
    } finally {
      timer.mockRestore();
    }
  });

  it('reports a submit failure that is not an API answer as unknown, without retrying', async () => {
    const api = fakeApi(serverPrepare());
    api.bitcoinSubmit.mockRejectedValue(new Error('unexpected'));
    const error = await submitError(sender(api).send(PARAMS, CONFIRM));
    expect(error.code).toBe('submit-unknown');
    expect(api.bitcoinSubmit).toHaveBeenCalledTimes(1);
  });

  it('picks the wallet-api blockchain from the ring network', () => {
    const testnet = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'testnet4' });
    const send = new BitcoinSend({ api: {} as WalletApi, keys: testnet });
    expect(send.blockchain).toBe('BitcoinTestnet4');
  });
});

describe('verifyBitcoinPrepare', () => {
  it('accepts the honest answer', () => {
    const summary = verifyBitcoinPrepare(ring(), serverPrepare(), expected());
    expect(summary.outputs.map((output) => output.amount)).toEqual([50_000n, 14_558n]);
  });

  it('accepts an honest max answer', () => {
    const summary = verifyBitcoinPrepare(ring(), serverPrepare({ max: true }), expected({ amount: 'max' }));
    expect(summary.fee).toBe(380n);
    expect(summary.outputs.map((output) => output.amount)).toEqual([64_620n]);
  });

  it('checks the values and the fee against the amounts proven by the previous transactions', () => {
    const summary = verifyBitcoinPrepare(ring(), serverPrepare(), expected());
    expect(summary.inputs.map((input) => input.amount)).toEqual([40_000n, 25_000n]);
    expectCode(
      () => verifyBitcoinPrepare(ring(), serverPrepare({ understate: { b: 10_000 } }), expected()),
      'previous-output-mismatch',
    );
    expectCode(
      () => verifyBitcoinPrepare(ring(), serverPrepare({ omitPrevious: true }), expected()),
      'missing-previous-transaction',
    );
  });

  it('refuses a PSBT that pays the change somewhere else than reported', () => {
    expectCode(
      () => verifyBitcoinPrepare(ring(), serverPrepare({ changeTo: RECEIVE1 }), expected()),
      'prepare-mismatch',
    );
  });

  it('refuses an honestly reported output to a foreign address', () => {
    const prepare = serverPrepare({ changeTo: DESTINATION });
    prepare.outputs[1] = { address: DESTINATION, value: prepare.change, kind: 'change' };
    expectCode(() => verifyBitcoinPrepare(ring(), prepare, expected()), 'prepare-mismatch');
  });

  it('refuses another amount than requested', () => {
    expectCode(() => verifyBitcoinPrepare(ring(), serverPrepare(), expected({ amount: 40_000n })), 'prepare-mismatch');
  });

  it('refuses a fee above the limit and a misreported fee', () => {
    expectCode(() => verifyBitcoinPrepare(ring(), serverPrepare(), expected({ maxFee: 441n })), 'prepare-mismatch');
    expectCode(() => verifyBitcoinPrepare(ring(), { ...serverPrepare(), fee: 500 }, expected()), 'prepare-mismatch');
  });

  it('refuses an inflated fee with a matching lower change, also when rate or vsize are reported to match', () => {
    // Rate and vsize as requested: 1000 sat > 2 sat/vB × 221 vB.
    expectCode(() => verifyBitcoinPrepare(ring(), serverPrepare({ fee: 1_000 }), expected()), 'prepare-mismatch');
    // Rate raised to fit the fee: above the requested or fees() rate.
    expectCode(
      () => verifyBitcoinPrepare(ring(), serverPrepare({ fee: 1_000, feeRate: 5 }), expected()),
      'prepare-mismatch',
    );
    // vsize raised to fit the fee: does not fit the PSBT.
    expectCode(
      () => verifyBitcoinPrepare(ring(), serverPrepare({ fee: 1_000, vsize: 500 }), expected()),
      'prepare-mismatch',
    );
    // Dust remainder claimed although there is a change output.
    expectCode(
      () => verifyBitcoinPrepare(ring(), serverPrepare({ fee: 600, changeAddedToFee: 158 }), expected()),
      'prepare-mismatch',
    );
  });

  it('refuses an inflated max fee with a matching lower amount', () => {
    expectCode(
      () => verifyBitcoinPrepare(ring(), serverPrepare({ max: true, fee: 1_380 }), expected({ amount: 'max' })),
      'prepare-mismatch',
    );
    expectCode(
      () =>
        verifyBitcoinPrepare(
          ring(),
          serverPrepare({ max: true, fee: 670, changeAddedToFee: 290 }),
          expected({ amount: 'max' }),
        ),
      'prepare-mismatch',
    );
  });

  it('refuses a fee below the rate × vsize, e.g. 0 sat at 1000 sat/vB', () => {
    const exact = (satPerVb: number) => expected({ feeRate: { satPerVb, exact: true } });
    expectCode(
      () => verifyBitcoinPrepare(ring(), serverPrepare({ fee: 0, feeRate: 1_000 }), exact(1_000)),
      'prepare-mismatch',
    );
    // 2 sat/vB × 221 vB = 442 sat; 400 sat underpays even with the 1 vB tolerance.
    expectCode(() => verifyBitcoinPrepare(ring(), serverPrepare({ fee: 400 }), expected()), 'prepare-mismatch');
    expectCode(() => verifyBitcoinPrepare(ring(), serverPrepare({ fee: 400 }), exact(2)), 'prepare-mismatch');
    // Within the tolerance of 1 vB: floor(2 × (221 − 1)) = 440 sat.
    expect(verifyBitcoinPrepare(ring(), serverPrepare({ fee: 440 }), exact(2)).fee).toBe(440n);
  });

  it('refuses a reported changeAddedToFee that is not contained in the fee', () => {
    // A send without change (the dust was dropped): one P2TR output, 190 vB at 2 sat/vB = 380 sat.
    const dropped = (fee: number, changeAddedToFee: number, feeRate?: number) =>
      verifyBitcoinPrepare(
        ring(),
        serverPrepare({ max: true, fee, changeAddedToFee, feeRate }),
        expected({ amount: BigInt(TOTAL_INPUT - fee) }),
      );
    // 293 sat claimed, but the fee only pays the rate.
    expectCode(() => dropped(380, 293), 'prepare-mismatch');
    expectCode(() => dropped(500, 293), 'prepare-mismatch');
    // Honest: 380 + 293 = 673 sat.
    expect(dropped(673, 293).fee).toBe(673n);
  });

  it('refuses a low or fractional reported rate that would hide a remainder not contained in the fee', () => {
    // 380 sat = 2 sat/vB × 190 vB, with a false 293 sat remainder. A reported 0.46 sat/vB would make every bound
    // fit (floor(0.46 × 188) + 293 = 379); wallet-api rates are whole numbers, so it is refused outright.
    const dropped = (feeRate: number) =>
      verifyBitcoinPrepare(
        ring(),
        serverPrepare({ max: true, fee: 380, changeAddedToFee: 293, feeRate }),
        expected({ amount: BigInt(TOTAL_INPUT - 380) }),
      );
    expectCode(() => dropped(0.46), 'prepare-mismatch');
    expectCode(() => dropped(1.5), 'prepare-mismatch');
    expectCode(() => dropped(0), 'prepare-mismatch');
    // The lowest whole rate: floor(1 × 188) + 293 = 481 sat > 380 sat.
    expectCode(() => dropped(1), 'prepare-mismatch');
  });

  it('bounds the fee symmetrically around the reported vsize (estimate 220..221 vB, tolerance 1 vB)', () => {
    const exact = expected({ feeRate: { satPerVb: 2, exact: true } });
    const at = (vsize: number, fee: number) => verifyBitcoinPrepare(ring(), serverPrepare({ vsize, fee }), exact);
    // Lower edge, reported 219 vB: 2 × 218 = 436 .. 2 × 220 = 440, and at least 2 × 219 = 438 from the estimate.
    expect(at(219, 440).fee).toBe(440n);
    expect(at(219, 438).fee).toBe(438n);
    expectCode(() => at(219, 442), 'prepare-mismatch');
    expectCode(() => at(219, 436), 'prepare-mismatch');
    // Upper edge, reported 222 vB: at least 2 × 221 = 442, at most 2 × 221 = 442 from the estimate.
    expect(at(222, 442).fee).toBe(442n);
    expectCode(() => at(222, 444), 'prepare-mismatch');
    expectCode(() => at(222, 440), 'prepare-mismatch');
  });

  it('bounds the fee by ceil(weight / 4) when the weight is not divisible by 4 (1 input, 1 output, 110 vB)', () => {
    const single = (fee: number, vsize = 110) =>
      verifyBitcoinPrepare(
        ring(),
        singlePrepare({ fee, feeRate: 2, vsize }),
        expected({
          addresses: [RECEIVE0],
          destination: RECEIVE1,
          amount: 'max',
          feeRate: { satPerVb: 2, exact: true },
        }),
      );
    // Lower bound 2 × (110 − 1) = 218 sat; with floor(437 / 4) = 109 it would have been 2 × 108 = 216.
    expect(single(218).fee).toBe(218n);
    expect(single(220).fee).toBe(220n);
    expectCode(() => single(217), 'prepare-mismatch');
    expectCode(() => single(216), 'prepare-mismatch');
    // The reported vsize may deviate by 1 vB from 110, not by 2.
    expect(single(218, 109).fee).toBe(218n);
    expectCode(() => single(218, 108), 'prepare-mismatch');
  });

  it('accepts a reported rate above 1000 sat/vB when the fees() class allows it', () => {
    const high = (feeRate: number, bound: number) =>
      verifyBitcoinPrepare(
        ring(),
        singlePrepare({ fee: feeRate * 110, feeRate, input: 1_000_000 }),
        expected({
          addresses: [RECEIVE0],
          destination: RECEIVE1,
          amount: 'max',
          feeRate: { satPerVb: bound, exact: false },
        }),
      );
    expect(high(1200, 1200).fee).toBe(132_000n);
    expect(high(1100, 1200).fee).toBe(121_000n);
    expectCode(() => high(1200, 1100), 'prepare-mismatch');
  });

  it('refuses another rate than the explicitly requested one', () => {
    expectCode(
      () => verifyBitcoinPrepare(ring(), serverPrepare(), expected({ feeRate: { satPerVb: 3, exact: true } })),
      'prepare-mismatch',
    );
    expect(() =>
      verifyBitcoinPrepare(ring(), serverPrepare(), expected({ feeRate: { satPerVb: 2, exact: true } })),
    ).not.toThrow();
  });

  it('refuses a changeAddedToFee of 294 sat or more', () => {
    expect(() => verifyBitcoinPrepare(ring(), { ...serverPrepare(), changeAddedToFee: 294 }, expected())).toThrow(
      WalletError,
    );
    expectCode(
      () => verifyBitcoinPrepare(ring(), { ...serverPrepare(), changeAddedToFee: 294 }, expected()),
      'prepare-mismatch',
    );
  });

  it('refuses a reported vsize that does not fit the PSBT', () => {
    expectCode(() => verifyBitcoinPrepare(ring(), serverPrepare({ vsize: 200 }), expected()), 'prepare-mismatch');
    expectCode(() => verifyBitcoinPrepare(ring(), serverPrepare({ vsize: 223 }), expected()), 'prepare-mismatch');
  });

  it('refuses an input reported under another own address than its key', () => {
    const prepare = serverPrepare();
    prepare.inputs = [
      { ...prepare.inputs[0], address: RECEIVE1 },
      { ...prepare.inputs[1], address: RECEIVE0 },
    ];
    expectCode(() => verifyBitcoinPrepare(ring(), prepare, expected()), 'prepare-mismatch');
  });

  it('refuses inputs of addresses that were not offered', () => {
    expectCode(
      () => verifyBitcoinPrepare(ring(), serverPrepare(), expected({ addresses: [RECEIVE0] })),
      'prepare-mismatch',
    );
  });

  it('refuses another blockchain and another destination', () => {
    expectCode(
      () => verifyBitcoinPrepare(ring(), serverPrepare(), expected({ blockchain: 'BitcoinTestnet4' })),
      'prepare-mismatch',
    );
    expectCode(
      () => verifyBitcoinPrepare(ring(), { ...serverPrepare(), destination: RECEIVE1 }, expected()),
      'prepare-mismatch',
    );
  });

  it('refuses a PSBT of another wallet', () => {
    const other = KeyRing.fromMnemonic('zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong', {
      bitcoinNetwork: 'regtest',
      env: 'loc',
    });
    expectCode(() => verifyBitcoinPrepare(other, serverPrepare(), expected()), 'prepare-mismatch');
  });

  it('refuses reported inputs that differ from the PSBT in count, outpoint, value or total', () => {
    const honest = serverPrepare();
    const refuses = (prepare: WalletBitcoinPrepare, message: RegExp) =>
      expectMismatch(() => verifyBitcoinPrepare(ring(), prepare, expected()), message);
    refuses({ ...honest, inputs: [honest.inputs[0]] }, /inputs differ from the reported inputs/);
    refuses({ ...honest, inputs: [honest.inputs[0], { ...honest.inputs[1], vout: 1 }] }, /Input 1 is not the reported/);
    refuses({ ...honest, inputs: [{ ...honest.inputs[0], txid: TXID_B }, honest.inputs[1]] }, /Input 0 is not the/);
    refuses({ ...honest, inputs: [{ ...honest.inputs[0], value: 39_999 }, honest.inputs[1]] }, /another value/);
    refuses({ ...honest, totalInput: TOTAL_INPUT - 1 }, /input total differs/);
  });

  it('refuses reported outputs that differ from the PSBT in count, value, amount or change', () => {
    const honest = serverPrepare();
    const refuses = (prepare: WalletBitcoinPrepare, message: RegExp) =>
      expectMismatch(() => verifyBitcoinPrepare(ring(), prepare, expected()), message);
    refuses({ ...honest, outputs: [honest.outputs[0]] }, /outputs differ from the reported outputs/);
    refuses(
      { ...honest, outputs: [honest.outputs[0], { ...honest.outputs[1], value: honest.change - 1 }] },
      /Output 1 has another value/,
    );
    refuses({ ...honest, amount: 49_999 }, /destination amount differs from the reported one/);
    refuses({ ...honest, change: honest.change - 1 }, /change amount differs/);
  });

  it('refuses a PSBT that pays the destination not exactly once or the change more than once', () => {
    // Input A only (40 000 sat); every output honestly reported, the checks stop at the counts.
    const pays = (outputs: { address: string; value: number; kind: 'destination' | 'change' }[]) => {
      const tx = new Transaction();
      tx.addInput({
        txid: TXID_A,
        index: 1,
        sequence: 0xfffffffd,
        witnessUtxo: { script: bitcoinOutputScript(RECEIVE0, 'regtest'), amount: 40_000n },
        nonWitnessUtxo: FUND_A.raw,
      });
      for (const output of outputs)
        tx.addOutputAddress(output.address, BigInt(output.value), btcSignerNetwork('regtest'));
      return {
        ...serverPrepare(),
        psbt: base64.encode(tx.toPSBT(0)),
        inputs: [{ txid: TXID_A, vout: 1, value: 40_000, address: RECEIVE0 }],
        totalInput: 40_000,
        outputs,
      };
    };
    expectMismatch(
      () => verifyBitcoinPrepare(ring(), pays([{ address: CHANGE0, value: 39_000, kind: 'change' }]), expected()),
      /pay the destination exactly once/,
    );
    expectMismatch(
      () =>
        verifyBitcoinPrepare(
          ring(),
          pays([
            { address: DESTINATION, value: 20_000, kind: 'destination' },
            { address: DESTINATION, value: 19_000, kind: 'destination' },
          ]),
          expected(),
        ),
      /pay the destination exactly once/,
    );
    expectMismatch(
      () =>
        verifyBitcoinPrepare(
          ring(),
          pays([
            { address: DESTINATION, value: 20_000, kind: 'destination' },
            { address: CHANGE0, value: 10_000, kind: 'change' },
            { address: CHANGE0, value: 9_000, kind: 'change' },
          ]),
          expected(),
        ),
      /more than one change output/,
    );
  });

  it('refuses without a usable fee rate bound', () => {
    for (const satPerVb of [Number.NaN, 0, -1]) {
      expectMismatch(
        () => verifyBitcoinPrepare(ring(), serverPrepare(), expected({ feeRate: { satPerVb, exact: false } })),
        /No fee rate/,
      );
    }
    expectMismatch(
      () => verifyBitcoinPrepare(ring(), serverPrepare(), expected({ feeRate: undefined as never })),
      /No fee rate/,
    );
  });

  it('takes reported satoshi values as integers, decimal strings or bigints, and nothing else', () => {
    const honest = serverPrepare();
    const asStrings = {
      ...honest,
      fee: String(honest.fee),
      totalInput: BigInt(honest.totalInput),
      inputs: honest.inputs.map((input) => ({ ...input, value: String(input.value) })),
    } as unknown as WalletBitcoinPrepare;
    expect(verifyBitcoinPrepare(ring(), asStrings, expected()).fee).toBe(442n);
    for (const fee of ['0442', '442.0', '-442', 442.5, null, 2_100_000_000_000_001n]) {
      expectCode(
        () => verifyBitcoinPrepare(ring(), { ...honest, fee } as unknown as WalletBitcoinPrepare, expected()),
        'invalid-amount',
      );
    }
  });
});

describe('verifyBitcoinPrepare with unconfirmed parents (child pays for parent)', () => {
  // A parent of 150 vB that pays 0 sat/vB: at 2 sat/vB the payment adds 300 sat for it (442 + 300 = 742 sat).
  const PACKAGE = { fee: 300, ancestorCount: 1, ancestorVsize: 150 };
  const withParent = (fee = 742, packageFee: unknown = PACKAGE) =>
    ({ ...serverPrepare({ fee }), packageFee }) as WalletBitcoinPrepare;

  it('accepts the fee for unconfirmed parents of a request that allowed unconfirmed outputs', () => {
    expect(verifyBitcoinPrepare(ring(), withParent(), expected({ includeUnconfirmed: true })).fee).toBe(742n);
    // A parent that pays the rate itself: nothing added.
    const none = { fee: 0, ancestorCount: 1, ancestorVsize: 0 };
    expect(verifyBitcoinPrepare(ring(), withParent(442, none), expected({ includeUnconfirmed: true })).fee).toBe(442n);
    // No unconfirmed ancestor found at all (its parent confirmed meanwhile): nothing added, and accepted.
    const noAncestor = { fee: 0, ancestorCount: 0, ancestorVsize: 0 };
    expect(verifyBitcoinPrepare(ring(), withParent(442, noAncestor), expected({ includeUnconfirmed: true })).fee).toBe(
      442n,
    );
  });

  it('refuses the same fee without the fee for parents, or for a request without unconfirmed outputs', () => {
    expectCode(() => verifyBitcoinPrepare(ring(), serverPrepare({ fee: 742 }), expected()), 'prepare-mismatch');
    expectCode(
      () => verifyBitcoinPrepare(ring(), serverPrepare({ fee: 742 }), expected({ includeUnconfirmed: true })),
      'prepare-mismatch',
    );
    expectCode(() => verifyBitcoinPrepare(ring(), withParent(), expected()), 'prepare-mismatch');
  });

  it('refuses a fee for parents above the rate times their vsize, or one the PSBT does not pay', () => {
    const allowed = expected({ includeUnconfirmed: true });
    // 2 sat/vB × 100 vB = 200 < 300.
    expectCode(
      () => verifyBitcoinPrepare(ring(), withParent(742, { ...PACKAGE, ancestorVsize: 100 }), allowed),
      'prepare-mismatch',
    );
    // Reported, but not in the PSBT's fee.
    expectCode(() => verifyBitcoinPrepare(ring(), withParent(442), allowed), 'prepare-mismatch');
    // More in the PSBT's fee than reported.
    expectCode(() => verifyBitcoinPrepare(ring(), withParent(1_042), allowed), 'prepare-mismatch');
  });

  it('refuses a fee for parents beyond the mempool limits or of another shape', () => {
    const allowed = expected({ includeUnconfirmed: true });
    for (const packageFee of [
      { ...PACKAGE, ancestorCount: 25 },
      // No ancestor, but a fee or a vsize for one.
      { fee: 300, ancestorCount: 0, ancestorVsize: 150 },
      { fee: 0, ancestorCount: 0, ancestorVsize: 150 },
      { ...PACKAGE, ancestorVsize: 101_001 },
      { ...PACKAGE, fee: -1 },
      { ...PACKAGE, fee: 300.5 },
      { ...PACKAGE, fee: '300' },
    ]) {
      expectCode(() => verifyBitcoinPrepare(ring(), withParent(742, packageFee), allowed), 'prepare-mismatch');
    }
  });

  it('bounds the fee for parents at a fractional rate in whole 0.1 sat/vB steps, as wallet-api computes it', () => {
    // The payment: 221 vB (220 with 71-byte signatures). At 0.5 sat/vB its own fee lies in floor(0.5 × 220) = 110 ..
    // ceil(0.5 × 221) = 111. A 141 vB parent paying nothing lacks ceil(0.5 × 141) = ceil(70.5) = 71 sat.
    const half = expected({ feeRate: { satPerVb: 0.5, exact: true }, includeUnconfirmed: true });
    const at = (rate: number, fee: number, packageFee: unknown) =>
      ({ ...serverPrepare({ fee, feeRate: rate }), packageFee }) as WalletBitcoinPrepare;
    const parent = (fee: number, ancestorVsize: number) => ({ fee, ancestorCount: 1, ancestorVsize });
    expect(verifyBitcoinPrepare(ring(), at(0.5, 111 + 71, parent(71, 141)), half).fee).toBe(182n);
    expect(verifyBitcoinPrepare(ring(), at(0.5, 110 + 71, parent(71, 141)), half).fee).toBe(181n);
    expectCode(() => verifyBitcoinPrepare(ring(), at(0.5, 112 + 72, parent(72, 141)), half), 'prepare-mismatch');
    // 2.3 sat/vB: own fee floor(2.3 × 220) = 506 .. ceil(2.3 × 221) = ceil(508.3) = 509; a 100 vB parent paying 100 sat
    // lacks 230 − 100 = 130 sat (2.3 × 100 is 229.99999999999997 in floating point; the steps give exactly 230).
    const rate23 = expected({ feeRate: { satPerVb: 2.3, exact: true }, includeUnconfirmed: true });
    expect(verifyBitcoinPrepare(ring(), at(2.3, 509 + 130, parent(130, 100)), rate23).fee).toBe(639n);
    // The device allows up to ceil(2.3 × 100) = 230 for 100 vB of parents, never 231.
    expect(verifyBitcoinPrepare(ring(), at(2.3, 509 + 230, parent(230, 100)), rate23).fee).toBe(739n);
    expectCode(() => verifyBitcoinPrepare(ring(), at(2.3, 509 + 231, parent(231, 100)), rate23), 'prepare-mismatch');
    // 1.1 × 100 is 110.00000000000001 in floating point: the bound for 100 vB of parents is 110 sat, not 111. Own fee
    // at 1.1 sat/vB: floor(1.1 × 220) = 242 .. ceil(1.1 × 221) = ceil(243.1) = 244.
    expect(1.1 * 100).toBeGreaterThan(110);
    const rate11 = expected({ feeRate: { satPerVb: 1.1, exact: true }, includeUnconfirmed: true });
    expect(verifyBitcoinPrepare(ring(), at(1.1, 244 + 110, parent(110, 100)), rate11).fee).toBe(354n);
    expectCode(() => verifyBitcoinPrepare(ring(), at(1.1, 244 + 111, parent(111, 100)), rate11), 'prepare-mismatch');
  });

  it('passes includeUnconfirmed to the check of a send', async () => {
    const api = fakeApi(withParent());
    const prepared = await sender(api).prepare({ ...PARAMS, includeUnconfirmed: true });
    expect(prepared.summary.fee).toBe(742n);
    expect(prepared.prepare.packageFee).toEqual(PACKAGE);
    await expect(sender(fakeApi(withParent())).prepare(PARAMS)).rejects.toMatchObject({ code: 'prepare-mismatch' });
  });
});

describe('estimateBitcoinVsize', () => {
  it('counts P2WPKH inputs and outputs from their scripts', () => {
    const p2wpkh = { script: `0014${'00'.repeat(20)}` };
    const p2tr = { script: `5120${'00'.repeat(32)}` };
    const input = { txid: TXID_A, vout: 0, amount: 1n, path: '' };
    // 437 WU (71-byte signature) and 438 WU (72-byte): vsize = ceil(weight / 4) = 110 for both, never 109.
    expect(estimateBitcoinVsize({ inputs: [input], outputs: [p2wpkh] as never })).toEqual({ min: 110, max: 110 });
    // P2TR output: 485 / 486 WU, ceil → 122 for both.
    expect(estimateBitcoinVsize({ inputs: [input], outputs: [p2tr] as never })).toEqual({ min: 122, max: 122 });
    // 10.5 + 2 × 68 + 43 + 31 = 220.5 vB.
    expect(estimateBitcoinVsize({ inputs: [input, input], outputs: [p2tr, p2wpkh] as never })).toEqual({
      min: 220,
      max: 221,
    });
  });

  it('counts 3- and 5-byte CompactSize lengths of long output scripts and many outputs', () => {
    const input = { txid: TXID_A, vout: 0, amount: 1n, path: '' };
    // 300-byte script: 8 + 3 + 300 = 311 bytes; base 4 + 1 + 41 + 1 + 311 + 4 = 362 bytes, witness 109 / 110 WU.
    expect(estimateBitcoinVsize({ inputs: [input], outputs: [{ script: 'ab'.repeat(300) }] as never })).toEqual({
      min: 390,
      max: 390,
    });
    // 70 000-byte script: 8 + 5 + 70 000 bytes; base 70 064 bytes: ceil(280 365 / 4) = ceil(280 366 / 4) = 70 092.
    expect(estimateBitcoinVsize({ inputs: [input], outputs: [{ script: 'ab'.repeat(70_000) }] as never })).toEqual({
      min: 70_092,
      max: 70_092,
    });
    // 253 P2WPKH outputs: 3-byte count; 4 + 1 + 41 + 3 + 253 × 31 + 4 = 7 896 bytes.
    const outputs = new Array(253).fill({ script: `0014${'00'.repeat(20)}` });
    expect(estimateBitcoinVsize({ inputs: [input], outputs: outputs as never })).toEqual({ min: 7_924, max: 7_924 });
  });
});
