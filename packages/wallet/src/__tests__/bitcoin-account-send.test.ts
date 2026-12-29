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
  prepareAnswer,
  walletRow,
} from './hardware/fixtures';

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
    const refused = pending<never>();
    context.bitcoinSubmit.mockReturnValueOnce(refused.promise);
    const second = caught(context.run());
    await turn();
    context.gate.mockClear();
    context.send.end();
    refused.reject(INVALID);
    expect(await second).toMatchObject({ code: 'submit-refused', refusal: { code: 'TransactionConfirmationInvalid' } });
    expect(context.gate).not.toHaveBeenCalled();
    expect(released(context)).toEqual([]);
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
