import type {
  WalletBitcoinPrepare,
  WalletEmailTransactionConfirmation,
  WalletSubmitConfirmation,
  WalletTransactionConfirmation,
} from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { base64 } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import {
  BitcoinConfirmationError,
  BitcoinSend,
  BitcoinSubmitError,
  KeyRingPsbtSigner,
  WalletError,
  bitcoinPsbtTxid,
  signBitcoinPsbt,
} from '../index';
import type { BitcoinSendSignerOptions, PreparedBitcoinAccountSend } from '../index';
import {
  ACCOUNT,
  DESTINATION,
  DEVICE_WALLET,
  NOW,
  RING,
  SEND_PARAMS,
  fakeWalletApi,
  hostilePsbts,
  ownChangeAnswer,
  prepareAnswer,
  walletRow,
} from './hardware/fixtures';
import { verifyBitcoinPrepare } from '../session/bitcoin-send';
import { signerBitcoinPsbt } from '../signing/bitcoin-psbt';

// The send of a device account: `BitcoinSend` with `account` and `signer` prepares by the id of the wallet, checks what
// wallet-api chose against the account, can be ended while the device holds the request, and asks for the confirmation a
// second time when the first one did not outlast the device.

const PASSKEY_EXPIRES_AT = '2026-11-28T00:01:00.000Z';
const passkey = (challengeId: string): WalletTransactionConfirmation => ({
  challengeId,
  response: { id: 'c', rawId: 'c', type: 'public-key' } as unknown as WalletTransactionConfirmation['response'],
  expiresAt: PASSKEY_EXPIRES_AT,
});
const password = (challengeId: string): WalletEmailTransactionConfirmation => ({ challengeId, signature: 'c2ln' });

/** A PRF and a password session confirm with the passkey, an e-mail session with its password. */
const SESSIONS: [name: string, confirmation: (challengeId: string) => WalletSubmitConfirmation][] = [
  ['PRF', passkey],
  ['password', passkey],
  ['e-mail', password],
];

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onValue, onError) => {
    resolve = onValue;
    reject = onError;
  });
  return { promise, resolve, reject };
}

/** Lets everything that is ready run to its next wait. */
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
const refusal = (code: string) =>
  new ApiException(code.endsWith('Required') ? 403 : 400, 'x', code, undefined, false, undefined, 'No.');
const INVALID = refusal('TransactionConfirmationInvalid');

function setup(
  confirmation: (challengeId: string) => WalletSubmitConfirmation = passkey,
  options: Partial<BitcoinSendSignerOptions<WalletSubmitConfirmation>> & { prepare?: WalletBitcoinPrepare } = {},
) {
  const { prepare = prepareAnswer(), ...sendOptions } = options;
  const wallet = fakeWalletApi(prepare);
  const clock = { now: NOW() };
  let challenges = 0;
  const gate = jest.fn(
    async (_payment: unknown): Promise<WalletSubmitConfirmation | undefined> =>
      confirmation(`challenge-${++challenges}`),
  );
  const device = new KeyRingPsbtSigner(RING);
  const signPsbt = jest.fn((...args: Parameters<KeyRingPsbtSigner['signPsbt']>) => device.signPsbt(...args));
  const confirm = jest.fn(async (_prepared: PreparedBitcoinAccountSend) => true);
  const send = new BitcoinSend<WalletSubmitConfirmation>({
    api: wallet.api,
    account: ACCOUNT,
    signer: { signPsbt },
    token: 'session',
    now: () => clock.now,
    submitBackoffMs: () => 0,
    confirmTransaction: gate,
    ...sendOptions,
  });
  const run = () => send.send(SEND_PARAMS, confirm);
  return { ...wallet, prepare, send, gate, signPsbt, confirm, clock, run };
}

const caught = (run: Promise<unknown>) => run.then(() => undefined).catch((error: unknown) => error);
const ENDED = { code: 'sign-check-refused' };
const released = (context: ReturnType<typeof setup>) =>
  context.bitcoinCancelPrepare.mock.calls.map((call) => (call as unknown[])[1]);

describe.each(SESSIONS)('a device account of a %s session', (name, confirmation) => {
  it('pays from its wallet: names the wallet, signs on the device, submits with the confirmation', async () => {
    const context = setup(confirmation);
    const result = await context.run();
    expect(context.bitcoinPrepare).toHaveBeenCalledWith(
      'BitcoinRegtest',
      {
        importId: DEVICE_WALLET.id,
        bip32Derivation: true,
        destination: DESTINATION,
        amount: '50000',
        feeRateSatPerVb: 2,
      },
      'session',
    );
    expect(result.prepared.request.importId).toBe(DEVICE_WALLET.id);
    expect(result.signed.hex).toBe(signBitcoinPsbt(RING, context.prepare.psbt).hex);
    const { expiresAt: _device, ...sent } = confirmation('challenge-1') as WalletTransactionConfirmation;
    const [, request] = context.bitcoinSubmit.mock.calls[0];
    expect(request).toStrictEqual({
      prepareId: context.prepare.prepareId,
      transactionHex: result.signed.hex,
      confirmation: sent,
    });
    expect(context.gate).toHaveBeenCalledTimes(1);
    expect(released(context)).toEqual([]);
  });

  it.each(['answers', 'throws'])('ends at once while the device holds the request, which %s later', async (late) => {
    const context = setup(confirmation);
    const held = pending<string>();
    context.signPsbt.mockReturnValueOnce(held.promise);
    const run = caught(context.run());
    await turn();
    expect(context.signPsbt).toHaveBeenCalledTimes(1);
    context.send.end();
    // The device has not answered: neither the end of the send nor the release waits for it.
    expect(await run).toMatchObject(ENDED);
    expect(released(context)).toEqual([context.prepare.prepareId]);
    if (late === 'answers') held.resolve(await new KeyRingPsbtSigner(RING).signPsbt(context.prepare.psbt));
    else held.reject(new Error('The connection was closed'));
    await turn();
    expect(context.bitcoinSubmit).not.toHaveBeenCalled();
    expect(released(context)).toEqual([context.prepare.prepareId]);
    // The next payment runs as usual.
    await expect(context.run()).resolves.toMatchObject({ txid: context.prepare.txid });
  });

  it('asks once more when wallet-api refuses the confirmation, and submits the same signed payment', async () => {
    const context = setup(confirmation);
    context.bitcoinSubmit.mockRejectedValueOnce(INVALID);
    const result = await context.run();
    expect(result.txid).toBe(context.prepare.txid);
    expect(context.signPsbt).toHaveBeenCalledTimes(1);
    expect(context.gate).toHaveBeenCalledTimes(2);
    expect(context.gate.mock.calls[1]).toEqual(context.gate.mock.calls[0]);
    const requests = context.bitcoinSubmit.mock.calls.map(([, request]) => request);
    expect(requests).toMatchObject([
      { transactionHex: result.signed.hex, confirmation: { challengeId: 'challenge-1' } },
      { transactionHex: result.signed.hex, confirmation: { challengeId: 'challenge-2' } },
    ]);
    expect(released(context)).toEqual([]);
  });

  it('keeps the signed payment when the second confirmation is declined; the caller asks again', async () => {
    const context = setup(confirmation);
    const declined = new Error('declined');
    context.bitcoinSubmit.mockRejectedValueOnce(INVALID);
    context.gate.mockResolvedValueOnce(confirmation('first')).mockRejectedValueOnce(declined);
    const error = (await caught(context.run())) as BitcoinConfirmationError;
    expect(error).toBeInstanceOf(BitcoinConfirmationError);
    expect(error).toMatchObject({ code: 'confirmation-failed', cause: declined });
    expect(released(context)).toEqual([]);

    context.gate.mockRejectedValueOnce(declined);
    await expect(context.send.confirmAndSubmit(error.prepared, error.signed)).rejects.toMatchObject({
      code: 'confirmation-failed',
      prepared: error.prepared,
      signed: error.signed,
    });
    expect(released(context)).toEqual([]);

    const result = await context.send.confirmAndSubmit(error.prepared, error.signed);
    expect(result).toMatchObject({ txid: context.prepare.txid, prepared: error.prepared, signed: error.signed });
    expect(context.signPsbt).toHaveBeenCalledTimes(1);
    expect(context.bitcoinSubmit).toHaveBeenCalledTimes(2);
    expect(released(context)).toEqual([]);
  });

  it('ends while the second confirmation is open: the signed payment is dropped and nothing is released', async () => {
    const context = setup(confirmation);
    const open = pending<WalletSubmitConfirmation>();
    context.bitcoinSubmit.mockRejectedValueOnce(INVALID);
    context.gate.mockResolvedValueOnce(confirmation('first')).mockReturnValueOnce(open.promise);
    const run = caught(context.run());
    await turn();
    expect(context.gate).toHaveBeenCalledTimes(2);
    context.send.end();
    const error = await run;
    expect(error).toMatchObject(ENDED);
    expect(error).not.toHaveProperty('signed');
    open.resolve(confirmation('late'));
    await turn();
    expect(context.bitcoinSubmit).toHaveBeenCalledTimes(1);
    expect(released(context)).toEqual([]);
  });

  it('releases the payment when wallet-api asks for a confirmation it did not get', async () => {
    const context = setup(confirmation);
    context.bitcoinSubmit.mockRejectedValueOnce(refusal('TransactionConfirmationRequired'));
    await expect(context.run()).rejects.toMatchObject({ code: 'submit-refused' });
    expect(context.gate).toHaveBeenCalledTimes(1);
    expect(released(context)).toEqual([context.prepare.prepareId]);
  });

  it('asks before the submit when the confirmation expired on the way, if it says when it does', async () => {
    for (const [passed, expired] of [
      [-1, false],
      [0, true],
      [60_000, true],
    ] as const) {
      const context = setup(confirmation);
      context.gate.mockImplementationOnce(async () => {
        context.clock.now = Date.parse(PASSKEY_EXPIRES_AT) + passed;
        return confirmation('first');
      });
      const result = await context.run();
      const again = expired && name !== 'e-mail';
      expect(context.gate).toHaveBeenCalledTimes(again ? 2 : 1);
      expect(context.signPsbt).toHaveBeenCalledTimes(1);
      expect(context.bitcoinSubmit).toHaveBeenCalledTimes(1);
      expect(context.bitcoinSubmit.mock.calls[0][1]).toMatchObject({
        transactionHex: result.signed.hex,
        confirmation: { challengeId: again ? 'challenge-1' : 'first' },
      });
      expect(released(context)).toEqual([]);
    }
  });
});

describe('what a device account signs', () => {
  const refuse = async (prepare: WalletBitcoinPrepare, code: string, message?: string) => {
    const context = setup(passkey, { prepare });
    const error = await caught(context.run());
    expect(error).toMatchObject({ code, ...(message ? { message } : {}) });
    expect(context.confirm).not.toHaveBeenCalled();
    expect(context.signPsbt).not.toHaveBeenCalled();
    expect(released(context)).toEqual([prepare.prepareId]);
  };
  const edited = (prepare: WalletBitcoinPrepare, edit: (tx: Transaction) => void): WalletBitcoinPrepare => {
    const tx = Transaction.fromPSBT(base64.decode(prepare.psbt));
    edit(tx);
    return { ...prepare, psbt: base64.encode(tx.toPSBT(0)) };
  };

  it('spends its own coins of both chains at any index', async () => {
    const context = setup(passkey, {
      prepare: prepareAnswer({
        from: [
          [1, 3],
          [0, 250],
        ],
      }),
    });
    const { signed } = await context.run();
    expect(signed.inputs.map((input) => input.path)).toEqual(["m/84'/1'/0'/1/3", "m/84'/1'/0'/0/250"]);
  });

  it('takes the change only at an unused change address the wallet lists', async () => {
    const NOT_LISTED = 'Output 1 is neither the destination nor the change address';
    await refuse(prepareAnswer({ changeIndex: 1 }), 'prepare-mismatch', NOT_LISTED);
    const listed = (rows: ReturnType<typeof walletRow>[]) => ({ ...DEVICE_WALLET, addresses: rows });
    const one = setup(passkey, { prepare: prepareAnswer({ changeIndex: 1 }) });
    const rows = [walletRow(1, 0, true), walletRow(1, 1, false)];
    await expect(one.send.send({ ...SEND_PARAMS, wallet: listed(rows) }, () => true)).resolves.toMatchObject({
      txid: one.prepare.txid,
    });
    // The same index once it is used, and a wallet that lists none.
    for (const addresses of [[walletRow(1, 0, true)], [walletRow(0, 0, false)], []]) {
      const context = setup();
      const run = context.send.send({ ...SEND_PARAMS, wallet: listed(addresses) }, () => true);
      await expect(run).rejects.toMatchObject({ code: 'prepare-mismatch', message: NOT_LISTED });
      expect(released(context)).toEqual([context.prepare.prepareId]);
    }
  });

  it('sends everything without change, also from a wallet that lists no change address', async () => {
    const prepare = prepareAnswer();
    const from = Transaction.fromPSBT(base64.decode(prepare.psbt));
    const tx = new Transaction();
    for (let i = 0; i < from.inputsLength; i++) tx.addInput(from.getInput(i));
    const [fee, amount] = [380, 64_620];
    tx.addOutput({ script: from.getOutput(0).script, amount: BigInt(amount) });
    const outputs = [{ address: DESTINATION, value: amount, kind: 'destination' as const }];
    const psbt = base64.encode(tx.toPSBT(0));
    const all = { ...prepare, psbt, txid: bitcoinPsbtTxid(psbt), fee, amount, outputs, change: 0, vsize: 190 };
    const context = setup(passkey, { prepare: all });
    const params = { ...SEND_PARAMS, amount: 'max' as const, wallet: { ...DEVICE_WALLET, addresses: [] } };
    const { signed, prepared } = await context.send.send(params, () => true);
    expect(prepared.request.amount).toBe('max');
    expect(signed.outputs).toHaveLength(1);
    expect(signed.fee).toBe(380n);
    // A payment of everything that leaves change is refused.
    const left = setup();
    await expect(left.send.send({ ...SEND_PARAMS, amount: 'max' }, () => true)).rejects.toMatchObject({
      code: 'prepare-mismatch',
      message: 'A max payment must not have change',
    });
  });

  it('refuses an input or a change without its derivation, or reported with another address', async () => {
    const prepare = prepareAnswer();
    await refuse(
      edited(prepare, (tx) => tx.updateInput(1, { bip32Derivation: undefined }, true)),
      'missing-derivation',
    );
    await refuse(
      edited(prepare, (tx) => tx.updateOutput(1, { bip32Derivation: undefined }, true)),
      'missing-derivation',
    );
    const [first, second] = prepare.inputs;
    const address = RING.bitcoinAddress(0, 2).address;
    await refuse(
      { ...prepare, inputs: [first, { ...second, address }] },
      'prepare-mismatch',
      `Input 1 is not held by the key of ${address}`,
    );
  });

  it('keeps every other check of a payment', async () => {
    const prepare = prepareAnswer();
    await refuse({ ...prepare, destination: RING.bitcoinAddress(0, 9).address }, 'prepare-mismatch');
    await refuse({ ...prepare, fee: prepare.fee + 1 }, 'prepare-mismatch');
    await refuse({ ...prepare, feeRate: 3 }, 'prepare-mismatch');
    await refuse({ ...prepare, amount: 49_999 }, 'prepare-mismatch');
    const capped = setup();
    await expect(capped.send.send({ ...SEND_PARAMS, maxFee: 1 }, () => true)).rejects.toMatchObject({
      code: 'prepare-mismatch',
    });
  });

  it('asks wallet-api for nothing with the wallet of another account or the wrong form of the payment', async () => {
    const context = setup();
    const { wallet: _wallet, ...payment } = SEND_PARAMS;
    const own = { ...payment, addresses: [RING.bitcoinAddress(0, 0).address], changeAddress: DESTINATION };
    await expect(
      context.send.prepare({ ...SEND_PARAMS, wallet: { ...DEVICE_WALLET, blockchains: ['Bitcoin'] } }),
    ).rejects.toMatchObject({ code: 'account-mismatch' });
    await expect(context.send.prepare(own)).rejects.toMatchObject({ code: 'invalid-options' });
    const withKeys = new BitcoinSend({ api: context.api, keys: RING });
    await expect(withKeys.prepare(SEND_PARAMS)).rejects.toMatchObject({ code: 'invalid-options' });
    expect(context.bitcoinPrepare).not.toHaveBeenCalled();
  });

  it('asks no device for a payment that expired or changed during the review or the confirmation', async () => {
    const expired = setup();
    expired.gate.mockImplementationOnce(async () => {
      expired.clock.now = Date.parse(expired.prepare.expiresAt);
      return passkey('first');
    });
    await expect(expired.run()).rejects.toMatchObject({ code: 'prepare-expired' });
    const changed = setup();
    changed.confirm.mockImplementationOnce(async (prepared) => {
      prepared.prepare = { ...prepared.prepare, txid: 'ab'.repeat(32) };
      return true;
    });
    await expect(changed.run()).rejects.toMatchObject({ code: 'prepare-changed' });
    for (const context of [expired, changed]) {
      expect(context.signPsbt).not.toHaveBeenCalled();
      expect(released(context)).toEqual([context.prepare.prepareId]);
    }
  });
});

describe('what the signer is asked', () => {
  it.each(hostilePsbts())('is what was checked, whatever else the PSBT names: $name', async ({ psbt }) => {
    const checked = prepareAnswer();
    const context = setup(passkey, { prepare: { ...checked, psbt } });
    await expect(context.run()).resolves.toMatchObject({ txid: checked.txid });
    expect(context.signPsbt.mock.calls.map(([asked]) => asked)).toEqual([checked.psbt]);
  });

  it('is never a payment to an own change address, which the device would not show', async () => {
    const prepare = prepareAnswer();
    const [, change] = prepare.outputs;
    // All of the change goes to the "destination" instead, named as own by the PSBT.
    const context = setup(passkey, {
      prepare: {
        ...prepare,
        destination: change.address,
        amount: change.value,
        change: 0,
        outputs: [prepare.outputs[0], { ...change, kind: 'destination' }],
      },
    });
    const params = { ...SEND_PARAMS, destination: change.address, amount: change.value };
    await expect(context.send.send({ ...params, wallet: DEVICE_WALLET }, () => true)).rejects.toMatchObject({
      code: 'prepare-mismatch',
      message: 'Output 0 is neither the destination nor the change address',
    });
    expect(context.signPsbt).not.toHaveBeenCalled();
  });

  // The key ring has the shape of an account, too; its own payments may be checked by searching its addresses.
  describe.each([
    ['the public account', ACCOUNT],
    ['the key ring', RING],
  ])('with %s as the account', (_name, account) => {
    it.each([
      [true, 'prepare-mismatch', 'The destination is a change address of this account'],
      [false, 'missing-derivation', "Output 0 pays this account's change chain without a derivation"],
    ])('is never everything to an own change address (named by the PSBT: %s)', async (named, code, message) => {
      const prepare = ownChangeAnswer(named);
      const context = setup(passkey, { prepare, account });
      const params = { ...SEND_PARAMS, destination: prepare.destination, amount: 'max' as const };
      const error = await caught(context.send.send(params, context.confirm));
      expect(context.signPsbt).not.toHaveBeenCalled();
      expect(error).toMatchObject({ code, message });
      expect(context.confirm).not.toHaveBeenCalled();
      expect(released(context)).toEqual([prepare.prepareId]);
      // Neither the check nor the PSBT of the signer relies on the class of what it is given.
      const expected = {
        blockchain: 'BitcoinRegtest' as const,
        destination: prepare.destination,
        amount: 'max' as const,
        feeRate: { satPerVb: 2, exact: true },
        changeIndexes: [0],
      };
      expect(await caught((async () => verifyBitcoinPrepare(account, prepare, expected))())).toMatchObject({ code });
      if (!named) {
        expect(await caught((async () => signerBitcoinPsbt(account, prepare.psbt))())).toMatchObject({ code });
      }
    });

    it('needs the derivation of every input and of the change', async () => {
      const prepare = prepareAnswer();
      for (const strip of [
        (tx: Transaction) => tx.updateInput(0, { bip32Derivation: undefined }, true),
        (tx: Transaction) => tx.updateOutput(1, { bip32Derivation: undefined }, true),
      ]) {
        const tx = Transaction.fromPSBT(base64.decode(prepare.psbt));
        strip(tx);
        const context = setup(passkey, { prepare: { ...prepare, psbt: base64.encode(tx.toPSBT(0)) }, account });
        await expect(context.run()).rejects.toMatchObject({ code: 'missing-derivation' });
        expect(context.signPsbt).not.toHaveBeenCalled();
      }
      const context = setup(passkey, { prepare, account });
      await expect(context.run()).resolves.toMatchObject({ txid: prepare.txid });
      expect(context.signPsbt.mock.calls.map(([asked]) => asked)).toEqual([prepare.psbt]);
    });
  });

  it.each([true, false])('is stricter than for the keys of this device, which show it (named: %s)', async (named) => {
    const prepare = ownChangeAnswer(named);
    const context = setup(passkey, { prepare });
    const send = new BitcoinSend({ api: context.api, keys: RING, now: NOW });
    const { wallet: _wallet, ...payment } = SEND_PARAMS;
    const addresses = [0, 1].map((index) => RING.bitcoinAddress(0, index).address);
    const own = { addresses, changeAddress: prepare.destination, destination: prepare.destination };
    // Nothing else is wrong with this payment.
    const run = send.send({ ...payment, ...own, amount: 'max' }, () => true);
    await expect(run).resolves.toMatchObject({ txid: prepare.txid });
  });

  it('is a payment of its wallet, also when the options name `keys` without any', async () => {
    const context = setup(passkey, { keys: null as never });
    const { wallet: _wallet, ...payment } = SEND_PARAMS;
    const addresses = [0, 1].map((index) => RING.bitcoinAddress(0, index).address);
    const params = { ...payment, addresses, changeAddress: RING.bitcoinAddress(1, 0).address };
    await expect(context.send.prepare(params)).rejects.toMatchObject({ code: 'invalid-options' });
    await expect(context.run()).resolves.toMatchObject({ txid: context.prepare.txid });
  });
});

describe('a payment is the one that was asked for, whatever the caller changes while it waits', () => {
  const OTHER = RING.bitcoinAddress(0, 9).address;

  it('is checked against the wallet, the destination, the amount and the limit of the call', async () => {
    /** Prepares with `params`, changes them while wallet-api holds its answer, and says how it ends. */
    const changedMeanwhile = async (
      change: (params: typeof SEND_PARAMS & { maxFee?: number }) => void,
      answer = prepareAnswer(),
      maxFee?: number,
    ) => {
      const context = setup();
      const preparing = pending<WalletBitcoinPrepare>();
      context.bitcoinPrepare.mockReturnValueOnce(preparing.promise);
      const wallet = { ...DEVICE_WALLET, addresses: DEVICE_WALLET.addresses.map((row) => ({ ...row })) };
      const params = { ...SEND_PARAMS, wallet, ...(maxFee === undefined ? {} : { maxFee }) };
      const run = context.send.prepare(params).then(
        () => 'prepared',
        ({ code }: { code: string }) => code,
      );
      change(params);
      preparing.resolve(answer);
      return run;
    };
    // The answer of wallet-api fits the call: nothing the caller does afterwards refuses it.
    await expect(
      changedMeanwhile((params) => Object.assign(params, { destination: OTHER, amount: 1, maxFee: 1 })),
    ).resolves.toBe('prepared');
    await expect(changedMeanwhile(({ wallet }) => void (wallet.addresses.length = 0))).resolves.toBe('prepared');
    // The answer fits only what the caller made of it afterwards.
    const elsewhere = prepareAnswer({ changeIndex: 1 });
    await expect(
      changedMeanwhile(({ wallet }) => void wallet.addresses.push(walletRow(1, 1, false)), elsewhere),
    ).resolves.toBe('prepare-mismatch');
    await expect(changedMeanwhile((params) => void delete params.maxFee, prepareAnswer(), 1)).resolves.toBe(
      'prepare-mismatch',
    );
  });

  it('is checked against the addresses of the call with the keys of this device', async () => {
    const own = [0, 1].map((index) => RING.bitcoinAddress(0, index).address);
    const context = setup();
    const send = new BitcoinSend({ api: context.api, keys: RING });
    const { wallet: _wallet, ...payment } = SEND_PARAMS;
    const change = RING.bitcoinAddress(1, 0).address;
    const prepareWith = async (before: string[], after: string[]) => {
      const preparing = pending<WalletBitcoinPrepare>();
      context.bitcoinPrepare.mockReturnValueOnce(preparing.promise);
      const params = { ...payment, addresses: before, changeAddress: change };
      const run = caught(send.prepare(params));
      params.addresses.splice(0, before.length, ...after);
      params.changeAddress = OTHER;
      preparing.resolve(context.prepare);
      return run;
    };
    expect(await prepareWith([...own], [])).toBeUndefined();
    expect(await prepareWith([own[0]], own)).toMatchObject({ code: 'prepare-mismatch' });
  });

  it('is sold as the call said, and checked against the addresses a speed-up was offered', async () => {
    const context = setup();
    const sale = { currency: 'CHF', amount: '30.50', payoutAccount: null };
    const { request } = await context.send.prepare({ ...SEND_PARAMS, sale });
    expect(request.sale).toEqual(sale);
    expect(request.sale).not.toBe(sale);

    const swap = { orderUid: 'Q1', targetAssetId: 'Spark:BTC', targetAmount: '0.01' };
    const swapped = await setup().send.prepare({ ...SEND_PARAMS, swap });
    expect(swapped.request.swap).toEqual(swap);
    expect(swapped.request.swap).not.toBe(swap);

    const addresses = [RING.bitcoinAddress(0, 0).address];
    const answer = pending<never>();
    const bitcoinPrepareSpeedUp = jest.fn((..._args: unknown[]) => answer.promise);
    const send = new BitcoinSend({ api: { ...context.api, bitcoinPrepareSpeedUp } as never, keys: RING });
    const target = { direction: 'outgoing' as const, txid: 'f'.repeat(64) };
    const run = caught(send.prepareSpeedUp(target, { feeRateSatPerVb: 10, addresses }));
    addresses.push(OTHER);
    expect(bitcoinPrepareSpeedUp.mock.calls[0][2]).toEqual({
      feeRateSatPerVb: 10,
      addresses: [RING.bitcoinAddress(0, 0).address],
    });
    answer.reject(new Error('no answer'));
    await run;
  });

  it('goes to the signer and the gate the send was made with', async () => {
    const context = setup();
    const options: BitcoinSendSignerOptions<WalletSubmitConfirmation> = {
      api: context.api,
      account: ACCOUNT,
      signer: { signPsbt: context.signPsbt },
      now: NOW,
      confirmTransaction: context.gate,
    };
    const send = new BitcoinSend<WalletSubmitConfirmation>(options);
    const signPsbt = jest.fn();
    await send.send(SEND_PARAMS, () => {
      Object.assign(options, { signer: { signPsbt }, confirmTransaction: undefined });
      return true;
    });
    expect(context.gate).toHaveBeenCalledTimes(1);
    expect(context.signPsbt).toHaveBeenCalledTimes(1);
    expect(signPsbt).not.toHaveBeenCalled();
  });

  it('is submitted again as it was signed', async () => {
    const context = setup(passkey, { confirmTransaction: undefined });
    const prepared = await context.send.prepare(SEND_PARAMS);
    const signed = { ...(await context.send.signAsync(prepared)) };
    const { hex } = signed;
    context.bitcoinSubmit.mockImplementationOnce(async () => {
      Object.assign(signed, { hex: '00', txid: 'ab'.repeat(32) });
      Object.assign(prepared, { blockchain: 'Bitcoin' });
      throw new ApiException(0, 'network', 'network');
    });
    await expect(context.send.submit(prepared, signed)).resolves.toMatchObject({ txid: context.prepare.txid });
    const sent = ['BitcoinRegtest', { prepareId: context.prepare.prepareId, transactionHex: hex }, 'session'];
    expect(context.bitcoinSubmit.mock.calls).toEqual([sent, sent]);
  });
});

describe('giving a payment up with cancel()', () => {
  it.each([
    ['answers', false],
    ['answers', true],
    ['throws', false],
  ])(
    'while the signer has it drops the signature: no confirmation, nothing sent (it %s later; confirmation expired: %s)',
    async (late, expired) => {
      const context = setup();
      const held = pending<string>();
      context.signPsbt.mockReturnValueOnce(held.promise);
      const run = caught(context.run());
      await turn();
      expect(context.signPsbt).toHaveBeenCalledTimes(1);
      await context.send.cancel(context.prepare.prepareId);
      if (expired) context.clock.now = Date.parse(PASSKEY_EXPIRES_AT);
      const failure = new Error('The connection was closed');
      if (late === 'answers') held.resolve(await new KeyRingPsbtSigner(RING).signPsbt(context.prepare.psbt));
      else held.reject(failure);
      const error = await run;
      expect(error).toBeInstanceOf(WalletError);
      expect(error).toMatchObject({ code: 'send-cancelled' });
      expect((error as WalletError).cause).toBe(late === 'throws' ? failure : undefined);
      expect(context.gate).toHaveBeenCalledTimes(1);
      expect(context.bitcoinSubmit).not.toHaveBeenCalled();
      expect(released(context)).toEqual([context.prepare.prepareId]);
      await expect(context.run()).resolves.toMatchObject({ txid: context.prepare.txid });
    },
  );

  it('while it is submitted leaves the answer to the submit; a refused confirmation is not asked for again', async () => {
    const context = setup();
    const refused = pending<never>();
    context.bitcoinSubmit.mockReturnValueOnce(refused.promise);
    const run = caught(context.run());
    await turn();
    await context.send.cancel(context.prepare.prepareId);
    refused.reject(INVALID);
    expect(await run).toMatchObject({ code: 'submit-refused', refusal: { code: 'TransactionConfirmationInvalid' } });
    expect(context.gate).toHaveBeenCalledTimes(1);
    expect(context.bitcoinSubmit).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'sends or gives up, never both, whenever it is called (confirmation expired on the device: %s)',
    async (expired) => {
      let sent = 0;
      for (let ticks = 0; sent < 3; ticks++) {
        expect(ticks).toBeLessThan(500);
        const context = setup(passkey, { beforeSign: async () => true });
        if (expired) {
          context.gate.mockImplementationOnce(async () => {
            context.clock.now = Date.parse(PASSKEY_EXPIRES_AT);
            return passkey('first');
          });
        }
        const run = caught(context.run());
        for (let i = 0; i < ticks; i++) await Promise.resolve();
        // Before the payment is shown, the caller knows no `prepareId` to cancel.
        const shown = context.confirm.mock.calls.length > 0;
        const submitted = context.bitcoinSubmit.mock.calls.length > 0;
        if (shown) await context.send.cancel(context.prepare.prepareId);
        const error = await run;
        if (submitted) sent++;
        if (submitted || !shown) expect(error).toBeUndefined();
        else expect(error).toMatchObject({ code: 'send-cancelled' });
        expect(context.bitcoinSubmit).toHaveBeenCalledTimes(submitted || !shown ? 1 : 0);
      }
    },
    60_000,
  );
});

describe('ending a send', () => {
  it('releases a payment that wallet-api still prepares as soon as it is prepared', async () => {
    const context = setup();
    const preparing = pending<WalletBitcoinPrepare>();
    context.bitcoinPrepare.mockReturnValueOnce(preparing.promise);
    const run = caught(context.run());
    context.send.end();
    expect(await run).toMatchObject(ENDED);
    expect(released(context)).toEqual([]);
    preparing.resolve(context.prepare);
    await turn();
    expect(released(context)).toEqual([context.prepare.prepareId]);
    expect(context.confirm).not.toHaveBeenCalled();
  });

  it.each(['review', 'confirmation', 'check'] as const)('stops at the %s and drops its answer', async (step) => {
    const open = pending<never>();
    const beforeSign = jest.fn(async () => true);
    const context = setup(passkey, { beforeSign });
    const waiting = { review: context.confirm, confirmation: context.gate, check: beforeSign }[step];
    (waiting as jest.Mock).mockReturnValueOnce(open.promise);
    const run = caught(context.run());
    await turn();
    context.send.end();
    expect(await run).toMatchObject(ENDED);
    await turn();
    open.resolve((step === 'confirmation' ? passkey('late') : true) as never);
    await turn();
    expect(released(context)).toEqual([context.prepare.prepareId]);
    expect(context.signPsbt).not.toHaveBeenCalled();
    expect(context.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('ends a cancellation and a speed-up of the wallet with keys as well', async () => {
    const context = setup();
    const send = new BitcoinSend({ api: context.api, keys: RING, now: NOW });
    const prepared = { blockchain: 'BitcoinRegtest', prepare: context.prepare };
    jest.spyOn(send, 'prepareCancel').mockResolvedValue(prepared as never);
    jest.spyOn(send, 'prepareSpeedUp').mockResolvedValue(prepared as never);
    const review = () => pending<boolean>().promise;
    const runs = [
      send.cancelPayment('f'.repeat(64), review),
      send.speedUp({ direction: 'outgoing', txid: 'f'.repeat(64) }, review, { feeRateSatPerVb: 10 }),
    ].map(caught);
    await turn();
    send.end();
    for (const run of runs) expect(await run).toMatchObject(ENDED);
    expect(context.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('sends nothing when the clock or the confirmation ends it after the signature', async () => {
    const byClock = setup(passkey, {
      now: () => {
        // After the signature: whether the confirmation outlasted the device.
        if (byClock.signPsbt.mock.calls.length) byClock.send.end();
        return NOW();
      },
    });
    const byGetter = setup((challengeId) => ({
      ...passkey(challengeId),
      get expiresAt() {
        byGetter.send.end();
        return PASSKEY_EXPIRES_AT;
      },
    }));
    for (const context of [byClock, byGetter]) {
      const error = await caught(context.run());
      await turn();
      expect(context.signPsbt).toHaveBeenCalledTimes(1);
      expect(context.bitcoinSubmit).not.toHaveBeenCalled();
      expect(error).toMatchObject(ENDED);
      expect(released(context)).toEqual([context.prepare.prepareId]);
    }
  });

  it('leaves a payment whose submit has started to the answer of the submit', async () => {
    const context = setup();
    const answer = pending<Awaited<ReturnType<typeof context.bitcoinSubmit>>>();
    context.bitcoinSubmit.mockReturnValueOnce(answer.promise);
    const run = context.run();
    await turn();
    context.send.end();
    answer.resolve({ txid: context.prepare.txid, status: 'queued', alreadySubmitted: false });
    await expect(run).resolves.toMatchObject({ txid: context.prepare.txid });

    // Refused for its confirmation: no prompt opens after the end, and the refusal is the result.
    const other = setup();
    const refused = pending<never>();
    other.bitcoinSubmit.mockReturnValueOnce(refused.promise);
    const second = caught(other.run());
    await turn();
    other.send.end();
    refused.reject(INVALID);
    expect(await second).toMatchObject({ code: 'submit-refused', refusal: { code: 'TransactionConfirmationInvalid' } });
    expect(other.gate).toHaveBeenCalledTimes(1);
    expect(released(other)).toEqual([]);
  });

  it.each([false, true])(
    'sends or ends, never both, whenever it is called (confirmation expired on the device: %s)',
    async (expired) => {
      const outcomes = new Set<string>();
      for (let ticks = 0, sent = 0; sent < 3; ticks++) {
        expect(ticks).toBeLessThan(500);
        const context = setup(passkey, { beforeSign: async () => true });
        if (expired) {
          context.gate.mockImplementationOnce(async () => {
            context.clock.now = Date.parse(PASSKEY_EXPIRES_AT);
            return passkey('first');
          });
        }
        const run = caught(context.run());
        for (let i = 0; i < ticks; i++) await Promise.resolve();
        const submitted = context.bitcoinSubmit.mock.calls.length > 0;
        context.send.end();
        const error = await run;
        await turn();
        if (error === undefined) {
          sent++;
          outcomes.add('sent');
          expect(submitted).toBe(true);
          expect(released(context)).toEqual([]);
        } else {
          expect(error).toMatchObject(ENDED);
          expect(context.bitcoinSubmit).not.toHaveBeenCalled();
          const signed = context.gate.mock.calls.length > 1;
          outcomes.add(signed ? 'ended signed' : 'ended');
          expect([...new Set(released(context))]).toEqual(signed ? [] : [context.prepare.prepareId]);
        }
      }
      expect([...outcomes].sort()).toEqual(expired ? ['ended', 'ended signed', 'sent'] : ['ended', 'sent']);
    },
    60_000,
  );
});

describe('the second confirmation', () => {
  it('is asked by the clock of the device when the caller names none', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW());
    try {
      const context = setup(passkey, { now: undefined });
      context.gate.mockImplementationOnce(async () => {
        clock.mockReturnValue(Date.parse(PASSKEY_EXPIRES_AT));
        return passkey('first');
      });
      await context.run();
      expect(context.gate).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['expired', 'refused'])('is for the payment that was signed, whatever the check kept (%s)', async (why) => {
    let kept!: PreparedBitcoinAccountSend;
    const beforeSign = jest.fn(async (payment: PreparedBitcoinAccountSend) => {
      kept = payment;
      return true;
    });
    const context = setup(passkey, { beforeSign });
    context.signPsbt.mockImplementationOnce(async (psbt) => {
      // While the device signs, the caller changes the object its check was given.
      Object.assign(kept, { blockchain: 'Bitcoin', prepare: { ...kept.prepare, prepareId: 'another' } });
      if (why === 'expired') context.clock.now = Date.parse(PASSKEY_EXPIRES_AT);
      return new KeyRingPsbtSigner(RING).signPsbt(psbt);
    });
    if (why === 'refused') context.bitcoinSubmit.mockRejectedValueOnce(INVALID);
    const { prepareId, txid } = context.prepare;
    const error = await caught(context.run());
    const asked = { blockchain: 'BitcoinRegtest', prepareId, txid };
    expect(context.gate.mock.calls).toEqual([[asked], [asked]]);
    expect(error).toBeUndefined();
    expect(context.bitcoinSubmit.mock.lastCall).toMatchObject(['BitcoinRegtest', { prepareId }, 'session']);
    expect(beforeSign).toHaveBeenCalledTimes(1);
  });

  it('is asked once per refusal: the next refusal is the result, and the payment is kept', async () => {
    const context = setup();
    context.bitcoinSubmit.mockRejectedValueOnce(INVALID).mockRejectedValueOnce(INVALID);
    const error = (await caught(context.run())) as BitcoinSubmitError<PreparedBitcoinAccountSend>;
    expect(error).toBeInstanceOf(BitcoinSubmitError);
    expect(error).toMatchObject({ code: 'submit-refused' });
    expect(context.gate).toHaveBeenCalledTimes(2);
    expect(released(context)).toEqual([]);
    await expect(context.send.confirmAndSubmit(error.prepared, error.signed)).resolves.toMatchObject({
      txid: context.prepare.txid,
    });
  });

  it('is not asked after a lost answer: the earlier attempt may have been queued', async () => {
    const context = setup();
    context.bitcoinSubmit
      .mockRejectedValueOnce(new ApiException(0, 'network', 'network'))
      .mockRejectedValueOnce(INVALID);
    await expect(context.run()).rejects.toMatchObject({ code: 'submit-unknown' });
    expect(context.gate).toHaveBeenCalledTimes(1);
    expect(released(context)).toEqual([]);
  });

  it('is not asked for another refusal or for a failure of the check on this device', async () => {
    const context = setup();
    context.bitcoinSubmit.mockRejectedValueOnce(refusal('PrepareExpired'));
    await expect(context.run()).rejects.toMatchObject({ code: 'submit-refused' });
    expect(context.gate).toHaveBeenCalledTimes(1);
  });

  it('is nothing to ask without a gate: a refused submit is the result', async () => {
    const context = setup(passkey, { confirmTransaction: undefined });
    context.bitcoinSubmit.mockRejectedValueOnce(INVALID);
    const error = (await caught(context.run())) as BitcoinSubmitError<PreparedBitcoinAccountSend>;
    expect(error).toMatchObject({ code: 'submit-refused' });
    const again = await context.send.confirmAndSubmit(error.prepared, error.signed);
    expect(again.txid).toBe(context.prepare.txid);
    expect(context.bitcoinSubmit.mock.calls[1][1]).toStrictEqual({
      prepareId: context.prepare.prepareId,
      transactionHex: error.signed.hex,
    });
  });

  it('counts for nothing once the caller gave the payment up', async () => {
    const context = setup();
    const open = pending<WalletSubmitConfirmation>();
    context.bitcoinSubmit.mockRejectedValueOnce(INVALID);
    context.gate.mockResolvedValueOnce(passkey('first')).mockReturnValueOnce(open.promise);
    const run = caught(context.run());
    await turn();
    await context.send.cancel(context.prepare.prepareId);
    open.resolve(passkey('late'));
    const error = await run;
    expect(error).toBeInstanceOf(WalletError);
    expect(error).toMatchObject({ code: 'send-cancelled' });
    expect(context.bitcoinSubmit).toHaveBeenCalledTimes(1);
  });

  const LOST = new ApiException(0, 'network', 'network');
  const declined = new Error('declined');

  it('says that the payment may have been submitted when it is declined after a lost answer', async () => {
    const context = setup(passkey, { submitAttempts: 1 });
    context.bitcoinSubmit.mockRejectedValueOnce(LOST);
    const lost = (await caught(context.run())) as BitcoinSubmitError<PreparedBitcoinAccountSend>;
    expect(lost).toMatchObject({ code: 'submit-unknown' });
    context.gate.mockRejectedValueOnce(declined);
    const error = await caught(context.send.confirmAndSubmit(lost.prepared, lost.signed));
    expect(error).toBeInstanceOf(BitcoinSubmitError);
    expect(error).toMatchObject({
      code: 'submit-unknown',
      message:
        'The signed payment was not confirmed again, but it may have been submitted; ask for its outcome or submit it again, do not prepare a new one',
      cause: declined,
      signed: { hex: lost.signed.hex },
    });
    // Ended while the confirmation is open: the same holds.
    context.gate.mockReturnValueOnce(pending<never>().promise);
    const open = caught(context.send.confirmAndSubmit(lost.prepared, lost.signed));
    context.send.end();
    expect(await open).toMatchObject({
      code: 'submit-unknown',
      message: expect.stringMatching(/^The payment was ended, but it may have been submitted;/),
    });
    expect(context.bitcoinSubmit).toHaveBeenCalledTimes(1);
    expect(released(context)).toEqual([]);
  });

  it('is not asked while another call submits the payment, which keeps it', async () => {
    const context = setup();
    const answer = pending<Awaited<ReturnType<typeof context.bitcoinSubmit>>>();
    let prepared!: PreparedBitcoinAccountSend;
    context.confirm.mockImplementationOnce(async (payment) => !!(prepared = { ...payment }));
    context.bitcoinSubmit.mockReturnValueOnce(answer.promise);
    const run = context.run();
    await turn();
    context.gate.mockClear();
    context.gate.mockRejectedValueOnce(declined);
    const signed = signBitcoinPsbt(RING, context.prepare.psbt);
    const submitting = { code: 'submit-unknown', message: expect.stringMatching(/^Another call submits this/) };
    expect(await caught(context.send.confirmAndSubmit(prepared, signed))).toMatchObject(submitting);
    expect(await caught(context.send.transactionConfirmation(prepared))).toMatchObject(submitting);
    expect(context.gate).not.toHaveBeenCalled();
    answer.resolve({ txid: signed.txid, status: 'queued', alreadySubmitted: false });
    await expect(run).resolves.toMatchObject({ txid: signed.txid, status: 'queued' });
    expect(context.bitcoinSubmit).toHaveBeenCalledTimes(1);
    expect(released(context)).toEqual([]);
    // Submitted, says a confirmation that is declined afterwards.
    expect(await caught(context.send.confirmAndSubmit(prepared, signed))).toMatchObject({
      code: 'submit-unknown',
      message: expect.stringMatching(/, but it was submitted;/),
    });
  });

  it('names the refusal of an earlier submit instead of saying that nothing was sent', async () => {
    const context = setup();
    context.bitcoinSubmit.mockRejectedValueOnce(INVALID);
    context.gate.mockResolvedValueOnce(passkey('first')).mockRejectedValueOnce(declined);
    expect(await caught(context.run())).toMatchObject({
      code: 'confirmation-failed',
      message: 'The signed payment was not confirmed again: wallet-api refused its submit',
    });
    const expired = setup();
    expired.gate
      .mockImplementationOnce(async () => {
        expired.clock.now = Date.parse(PASSKEY_EXPIRES_AT);
        return passkey('first');
      })
      .mockRejectedValueOnce(declined);
    expect(await caught(expired.run())).toMatchObject({
      code: 'confirmation-failed',
      message: 'The signed payment was not confirmed again: nothing was sent',
    });
    expect(expired.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it('counts a payment the review itself submitted: a decline releases nothing and does not deny it', async () => {
    const context = setup(passkey, { confirmTransaction: undefined });
    context.confirm.mockImplementationOnce(async (payment) => {
      await context.send.submit(payment, signBitcoinPsbt(RING, payment.prepare.psbt));
      return false;
    });
    expect(await caught(context.run())).toMatchObject({
      code: 'submit-unknown',
      message: expect.stringMatching(/^The payment was not confirmed, but it was submitted;/),
    });
    expect(released(context)).toEqual([]);
  });

  it('is no proof that nothing was sent when its refusal answers one of two submits', async () => {
    const context = setup();
    const prepared = await context.send.prepare(SEND_PARAMS);
    const signed = signBitcoinPsbt(RING, prepared.prepare.psbt);
    const first = pending<Awaited<ReturnType<typeof context.bitcoinSubmit>>>();
    context.bitcoinSubmit.mockReturnValueOnce(first.promise).mockRejectedValueOnce(INVALID);
    const run = context.send.submit(prepared, signed);
    expect(await caught(context.send.submit(prepared, signed))).toMatchObject({ code: 'submit-unknown' });
    first.resolve({ txid: signed.txid, status: 'queued', alreadySubmitted: false });
    await expect(run).resolves.toMatchObject({ status: 'queued' });
    // Nor after the payment was accepted.
    context.bitcoinSubmit.mockRejectedValueOnce(new ApiException(401, 'SessionInvalid', 'SessionInvalid'));
    expect(await caught(context.send.submit(prepared, signed))).toMatchObject({ code: 'submit-unknown' });
    expect(released(context)).toEqual([]);
  });

  /** Another payment of the same account, signed as well. */
  const other = () => signBitcoinPsbt(RING, prepareAnswer({ changeIndex: 1 }).psbt);

  it('is only for the signed form of the prepared payment', async () => {
    const context = setup();
    const { prepared, signed } = await context.run();
    context.gate.mockClear();
    context.bitcoinSubmit.mockClear();
    const { prepare } = prepared;
    const wrong: [PreparedBitcoinAccountSend, typeof signed][] = [
      [prepared, { ...signed, txid: 'ab'.repeat(32) }],
      // The raw transaction counts, not the txid the caller names.
      [prepared, { ...signed, hex: other().hex }],
      [prepared, { ...signed, hex: signed.hex.slice(0, -2) }],
      [prepared, { ...signed, hex: 'no hex' }],
      // Another PSBT, or another txid with its own transaction.
      [{ ...prepared, prepare: { ...prepare, psbt: prepareAnswer({ changeIndex: 1 }).psbt } }, signed],
      [{ ...prepared, prepare: { ...prepare, txid: other().txid } }, other()],
    ];
    for (const [payment, transaction] of wrong) {
      await expect(context.send.confirmAndSubmit(payment, transaction)).rejects.toMatchObject({
        code: 'txid-mismatch',
      });
    }
    expect(context.gate).not.toHaveBeenCalled();
    expect(context.bitcoinSubmit).not.toHaveBeenCalled();
  });

  it.each(['signer', 'keys'])('is not asked when a signature was changed, which no txid tells (%s)', async (by) => {
    const context = setup();
    const { prepared, signed } = await context.run();
    context.gate.mockClear();
    context.bitcoinSubmit.mockClear();
    const send =
      by === 'signer'
        ? context.send
        : new BitcoinSend<WalletSubmitConfirmation>({
            api: context.api,
            keys: RING,
            confirmTransaction: context.gate,
          });
    const tx = Transaction.fromRaw(Uint8Array.from(Buffer.from(signed.hex, 'hex')));
    for (const input of [0, 1]) {
      const [signature] = tx.getInput(input).finalScriptWitness as Uint8Array[];
      const changed = signature.slice();
      changed[20] ^= 1;
      const [from, to] = [signature, changed].map((bytes) => Buffer.from(bytes).toString('hex'));
      const hex = signed.hex.replace(from, to);
      expect(hex).not.toBe(signed.hex);
      expect(Transaction.fromRaw(Uint8Array.from(Buffer.from(hex, 'hex'))).id).toBe(signed.txid);
      const error = await caught(send.confirmAndSubmit(prepared, { ...signed, hex }));
      expect(context.gate).not.toHaveBeenCalled();
      expect(context.bitcoinSubmit).not.toHaveBeenCalled();
      expect(error).toMatchObject({ code: 'invalid-signature' });
    }
    await expect(send.confirmAndSubmit(prepared, signed)).resolves.toMatchObject({ txid: signed.txid });
    expect(context.gate).toHaveBeenCalledTimes(1);
  });

  it('submits what was confirmed, whatever the caller changes while the confirmation is open', async () => {
    const context = setup();
    const { prepared, signed } = await context.run();
    context.gate.mockClear();
    context.bitcoinSubmit.mockClear();
    const payment = { ...prepared, prepare: { ...prepared.prepare } };
    const transaction = { ...signed };
    context.gate.mockImplementationOnce(async () => {
      Object.assign(transaction, other());
      Object.assign(payment.prepare, { prepareId: 'another', txid: other().txid });
      payment.blockchain = 'Bitcoin';
      return passkey('again');
    });
    const result = await context.send.confirmAndSubmit(payment, transaction);
    expect(context.gate).toHaveBeenCalledWith({
      blockchain: 'BitcoinRegtest',
      prepareId: context.prepare.prepareId,
      txid: context.prepare.txid,
    });
    expect(context.bitcoinSubmit.mock.calls).toMatchObject([
      ['BitcoinRegtest', { prepareId: context.prepare.prepareId, transactionHex: signed.hex }, 'session'],
    ]);
    expect(result.signed.hex).toBe(signed.hex);
  });

  it('is never asked for a payment the keys of this device sign, also with an expired confirmation', async () => {
    const context = setup();
    context.gate.mockImplementation(async () => {
      context.clock.now = Date.parse(PASSKEY_EXPIRES_AT);
      return passkey('only');
    });
    const send = new BitcoinSend<WalletSubmitConfirmation>({
      api: context.api,
      keys: RING,
      now: () => context.clock.now,
      confirmTransaction: context.gate,
    });
    const { wallet: _wallet, ...payment } = SEND_PARAMS;
    const addresses = [0, 1].map((index) => RING.bitcoinAddress(0, index).address);
    const params = { ...payment, addresses, changeAddress: RING.bitcoinAddress(1, 0).address };
    await expect(send.send(params, () => true)).resolves.toMatchObject({ txid: context.prepare.txid });
    expect(context.gate).toHaveBeenCalledTimes(1);
    expect(context.bitcoinSubmit).toHaveBeenCalledTimes(1);
    expect(context.bitcoinSubmit.mock.calls[0][1]).toMatchObject({ confirmation: { challengeId: 'only' } });
  });
});
