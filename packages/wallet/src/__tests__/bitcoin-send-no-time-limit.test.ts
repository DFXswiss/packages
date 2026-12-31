import './helpers/remember-curve';
import type { WalletBitcoinPrepare, WalletSubmitConfirmation, WalletTransactionConfirmation } from '@dfx.swiss/core';
import { ApiException, walletApiRefusal } from '@dfx.swiss/core';
import { BitcoinSend, BitcoinSubmitError, KeyRingPsbtSigner, WalletError } from '../index';
import type { SubmittableBitcoinPayment } from '../index';
import { ACCOUNT, DESTINATION, RING, SEND_PARAMS, fakeWalletApi, prepareAnswer } from './hardware/fixtures';

// A prepared Bitcoin payment has no time limit: this device signs it whatever wallet-api names as `expiresAt` and
// whatever the clock of the device says, and only wallet-api's answer ends it. Then nothing more is signed or sent for
// that prepare, and the package prepares no other one by itself. Real keys sign real PSBTs here; the order of the steps
// and the cancellation and speed-up are in bitcoin-send-before-sign.test.ts, a multisig wallet in multisig-send.test.ts.

const HOUR = 3_600_000;
const FAR_FUTURE = '9999-12-31T23:59:59.999Z';
const PASSKEY: WalletTransactionConfirmation = {
  challengeId: 'challenge',
  response: { id: 'c', rawId: 'c', type: 'public-key' } as unknown as WalletTransactionConfirmation['response'],
};
const LOST = new ApiException(0, 'network', 'network');

const NONE = [undefined, undefined, undefined, undefined, undefined, undefined] as const;
/** A refusal of wallet-api's catalog. */
const refusal = (statusCode: number, code: string, retryable = false, reason?: string) =>
  new ApiException(statusCode, code, code, undefined, retryable, undefined, `${code} said.`, ...NONE, reason);
const EXPIRED = refusal(410, 'PrepareExpired');
const NOT_FOUND = refusal(404, 'PrepareNotFound');
/** Another payment of the account has to be resolved first. */
const UNRESOLVED = refusal(409, 'PaymentUnresolved', true);
/** Every way a prepared payment ends; without a reason it is an old wallet-api. */
const ENDS: [name: string, answer: ApiException][] = [
  ['410 of an old wallet-api after its 10 minutes', EXPIRED],
  // `superseded`: another device of the account prepared meanwhile. `tomorrow`: a reason this package does not know.
  ...['released', 'superseded', 'inputsSpent', 'feeTooLow', 'tomorrow'].map((reason): [string, ApiException] => [
    `410 ${reason}`,
    refusal(410, 'PrepareExpired', false, reason),
  ]),
  ['404 of a record that is gone', NOT_FOUND],
];

const { wallet: _wallet, ...PAYMENT } = SEND_PARAMS;
const KEYS_PARAMS = {
  ...PAYMENT,
  addresses: [0, 1].map((index) => RING.bitcoinAddress(0, index).address),
  changeAddress: RING.bitcoinAddress(1, 0).address,
};

/** What wallet-api names as the end of a prepare: nothing, the 10 minutes of an old one, the date for released apps. */
const ANSWERS: [name: string, expiresAt: string | null][] = [
  ['without expiresAt', null],
  ['with an expiresAt in the past', '2026-11-28T00:10:00.000Z'],
  ['with the far-future expiresAt', FAR_FUTURE],
];

const BY = ['keys', 'signer'] as const;

/** `expiresAt` null: an answer without the field. `confirmed` false: a send without the gate of a confirmation. */
function setup(
  by: (typeof BY)[number],
  expiresAt: string | null = FAR_FUTURE,
  confirmed = true,
  limit: { checkTimeoutMs?: number } = {},
) {
  const { expiresAt: _old, ...answer } = prepareAnswer();
  const prepare = { ...answer, ...(expiresAt === null ? {} : { expiresAt }) } as WalletBitcoinPrepare;
  const wallet = fakeWalletApi(prepare);
  const gate = jest.fn(async (): Promise<WalletSubmitConfirmation | undefined> => PASSKEY);
  const device = new KeyRingPsbtSigner(RING);
  const signPsbt = jest.fn((...args: Parameters<KeyRingPsbtSigner['signPsbt']>) => device.signPsbt(...args));
  const gated = confirmed ? { confirmTransaction: gate } : {};
  const common = { api: wallet.api, submitBackoffMs: () => 0, ...limit, ...gated };
  const send =
    by === 'keys'
      ? new BitcoinSend<WalletSubmitConfirmation>({ ...common, keys: RING })
      : new BitcoinSend<WalletSubmitConfirmation>({ ...common, account: ACCOUNT, signer: { signPsbt } });
  const sign = by === 'keys' ? jest.spyOn(send, 'sign') : jest.spyOn(send, 'signAsync');
  const run = (review: (prepared: SubmittableBitcoinPayment) => boolean = () => true) =>
    by === 'keys' ? send.send(KEYS_PARAMS, review) : send.send(SEND_PARAMS, review);
  const prepared = (): Promise<SubmittableBitcoinPayment> =>
    by === 'keys' ? send.prepare(KEYS_PARAMS) : send.prepare(SEND_PARAMS);
  return { ...wallet, prepare, send, gate, sign, signPsbt, run, prepared };
}

const caught = (run: Promise<unknown>) => run.then(() => undefined).catch((error: unknown) => error);

describe.each(BY)('a prepared payment signed by the %s has no time limit', (by) => {
  it.each(ANSWERS)('is signed %s as it was reviewed, on a slow and a fast clock', async (_name, expiresAt) => {
    const clock = jest.spyOn(Date, 'now');
    try {
      for (const hours of [-12, 0, 12, 24 * 365]) {
        const context = setup(by, expiresAt);
        expect('expiresAt' in context.prepare).toBe(expiresAt !== null);
        const result = await context.run(() => {
          clock.mockReturnValue(Date.parse('2026-11-28T00:00:00.000Z') + hours * HOUR);
          return true;
        });
        expect(result.txid).toBe(context.prepare.txid);
        expect(result.signed.outputs[0]).toMatchObject({ address: DESTINATION, amount: 50_000n });
        expect(result.signed.fee).toBe(BigInt(context.prepare.fee));
        expect(context.gate).toHaveBeenCalledTimes(1);
        expect(context.bitcoinSubmit).toHaveBeenCalledTimes(1);
        // Nothing about a time goes to wallet-api.
        expect(JSON.stringify(context.bitcoinSubmit.mock.calls)).not.toContain('expiresAt');
        expect(context.bitcoinCancelPrepare).not.toHaveBeenCalled();
      }
    } finally {
      clock.mockRestore();
    }
  });

  it.each(ENDS)('ends with the %s of its submit: nothing is signed, sent or prepared again', async (_name, answer) => {
    const context = setup(by);
    context.bitcoinSubmit.mockRejectedValueOnce(answer);
    const error = (await caught(context.run())) as BitcoinSubmitError;
    expect(error).toBeInstanceOf(BitcoinSubmitError);
    expect(error).toMatchObject({
      code: 'submit-refused',
      message: answer.userMessage,
      cause: answer,
      refusal: { statusCode: answer.statusCode, code: answer.code, retryable: false },
    });
    expect(error.refusal?.reason).toBe(answer.reason);
    expect(context.bitcoinPrepare).toHaveBeenCalledTimes(1);
    expect(context.gate).toHaveBeenCalledTimes(1);
    expect(context.sign).toHaveBeenCalledTimes(1);
    expect(context.bitcoinSubmit).toHaveBeenCalledTimes(1);

    // The app prepares again, and the customer reviews and confirms the new payment.
    const review = jest.fn(() => true);
    await expect(context.run(review)).resolves.toMatchObject({ txid: context.prepare.txid });
    expect(review).toHaveBeenCalledTimes(1);
    expect(context.bitcoinPrepare).toHaveBeenCalledTimes(2);
    expect(context.gate).toHaveBeenCalledTimes(2);
  });

  it.each(ENDS)('is not signed after the %s of the check or the begin of its confirmation', async (_name, answer) => {
    for (const [asked, confirmed] of [
      ['bitcoinCheckPrepare', false],
      ['bitcoinCheckPrepare', true],
      ['gate', true],
    ] as const) {
      const context = setup(by, undefined, confirmed);
      (context[asked] as jest.Mock).mockRejectedValueOnce(answer);
      const error = (await caught(context.run())) as WalletError;
      expect(error).toBeInstanceOf(WalletError);
      expect(error).toMatchObject({ code: 'prepare-expired', cause: answer });
      expect(error.message).toBe(
        'wallet-api can no longer send the prepared payment: nothing was sent, prepare a new one',
      );
      // What the app tells the customer.
      const said = walletApiRefusal(error.cause);
      expect(said).toMatchObject({ code: answer.code, userMessage: answer.userMessage });
      expect(said?.reason).toBe(answer.reason);
      expect(context.sign).not.toHaveBeenCalled();
      expect(context.bitcoinSubmit).not.toHaveBeenCalled();
      expect(context.bitcoinPrepare).toHaveBeenCalledTimes(1);
    }
  });

  it('is asked for once, after the review and the confirmation', async () => {
    for (const confirmed of [false, true]) {
      const context = setup(by, undefined, confirmed);
      context.gate.mockImplementationOnce(async () => {
        expect(context.bitcoinCheckPrepare).not.toHaveBeenCalled();
        return PASSKEY;
      });
      await context.run(() => {
        expect(context.bitcoinCheckPrepare).not.toHaveBeenCalled();
        return true;
      });
      expect(context.gate).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      const asked = ['BitcoinRegtest', context.prepare.prepareId, undefined, expect.any(AbortSignal)];
      expect(context.bitcoinCheckPrepare.mock.calls).toEqual([asked]);
    }
  });

  it.each([
    ['409 PrepareAlreadySubmitted', refusal(409, 'PrepareAlreadySubmitted')],
    ['409 PaymentAlreadyConfirmed', refusal(409, 'PaymentAlreadyConfirmed')],
  ])('is not signed after the %s of the check, which the app gets as it is', async (_name, answer) => {
    const context = setup(by, undefined, false);
    context.bitcoinCheckPrepare.mockRejectedValueOnce(answer);
    expect(await caught(context.run())).toBe(answer);
    expect(context.sign).not.toHaveBeenCalled();
    expect(context.bitcoinSubmit).not.toHaveBeenCalled();
    expect(context.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
  });

  it('stays prepared while another payment has to be resolved first, and goes on after that', async () => {
    for (const asked of ['bitcoinCheckPrepare', 'gate'] as const) {
      const context = setup(by);
      const { send } = context;
      (context[asked] as jest.Mock).mockRejectedValueOnce(UNRESOLVED);
      const shown: SubmittableBitcoinPayment[] = [];
      const error = await caught(context.run((payment) => shown.push(payment) === 1));
      expect(error).toBe(UNRESOLVED);
      expect(context.sign).not.toHaveBeenCalled();
      expect(context.bitcoinSubmit).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(context.bitcoinCancelPrepare).not.toHaveBeenCalled();

      // The same prepared payment, confirmed again: no second prepare that could pay twice.
      const [payment] = shown;
      const confirmation = await send.transactionConfirmation(payment);
      const signed = await send.signAsync(payment);
      await expect(send.submit(payment, signed, { confirmation })).resolves.toMatchObject({ txid: signed.txid });
      expect(context.bitcoinPrepare).toHaveBeenCalledTimes(1);
      expect(context.bitcoinSubmit).toHaveBeenCalledTimes(1);
    }
  });

  it('is asked for by signAsync called by itself, without a gate and with one that asks nothing', async () => {
    for (const confirmed of [false, true]) {
      const context = setup(by, undefined, confirmed);
      const { send, bitcoinCheckPrepare } = context;
      context.gate.mockResolvedValue(undefined);
      const payment = await context.prepared();
      await expect(send.transactionConfirmation(payment)).resolves.toBeUndefined();
      expect(bitcoinCheckPrepare).not.toHaveBeenCalled();

      bitcoinCheckPrepare.mockRejectedValueOnce(EXPIRED).mockRejectedValueOnce(UNRESOLVED);
      expect(await caught(send.signAsync(payment))).toMatchObject({ code: 'prepare-expired', cause: EXPIRED });
      expect(await caught(send.signAsync(payment))).toBe(UNRESOLVED);
      if (by === 'keys') expect(context.sign).not.toHaveBeenCalled();
      expect(context.signPsbt).not.toHaveBeenCalled();
      // Called by itself it releases nothing.
      expect(context.bitcoinCancelPrepare).not.toHaveBeenCalled();

      // The success of the gate was not used up.
      const signed = await send.signAsync(payment);
      expect(signed.txid).toBe(context.prepare.txid);
      expect(context.gate).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      expect(bitcoinCheckPrepare).toHaveBeenCalledTimes(3);
    }
  });

  it('is signed by signAsync only after a confirmation that succeeded before the call', async () => {
    const context = setup(by);
    const { send, bitcoinCheckPrepare } = context;
    const payment = await context.prepared();
    let confirm!: (given: WalletSubmitConfirmation) => void;
    context.gate.mockReturnValueOnce(new Promise((resolve) => (confirm = resolve)));
    const confirming = send.transactionConfirmation(payment);
    // Called while the gate is open, which succeeds right after: it is refused at the call, without a request.
    const early = caught(send.signAsync(payment));
    confirm(PASSKEY);
    await expect(confirming).resolves.toBe(PASSKEY);
    expect(await early).toMatchObject({ code: 'confirmation-required' });
    expect(bitcoinCheckPrepare).not.toHaveBeenCalled();

    // Two calls with one success, which is there for both at the call: one signature.
    const [first, second] = await Promise.allSettled([send.signAsync(payment), send.signAsync(payment)]);
    expect(first).toMatchObject({ status: 'fulfilled', value: { txid: context.prepare.txid } });
    expect(second).toMatchObject({ status: 'rejected', reason: { code: 'confirmation-required' } });
    expect(bitcoinCheckPrepare).toHaveBeenCalledTimes(2);

    // A success that a new gate voids while wallet-api is asked: still open, or failed, which releases the payment.
    for (const code of ['confirmation-required', 'send-cancelled']) {
      await send.transactionConfirmation(payment);
      let fail!: (error: unknown) => void;
      let reopened!: Promise<unknown>;
      bitcoinCheckPrepare.mockImplementationOnce(async () => {
        context.gate.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
        reopened = caught(send.transactionConfirmation(payment));
        if (code === 'confirmation-required') return;
        fail(LOST);
        await reopened;
      });
      expect(await caught(send.signAsync(payment))).toMatchObject({ code });
      fail(LOST);
      expect(await reopened).toBe(LOST);
    }
    expect(context.signPsbt).toHaveBeenCalledTimes(by === 'keys' ? 0 : 1);
  });

  it.each(['used', 'voided'])('is signed only by the confirmation the call saw, not a later one: %s', async (how) => {
    const context = setup(by);
    const { send, bitcoinCheckPrepare } = context;
    const payment = await context.prepared();
    await send.transactionConfirmation(payment);
    let answer!: () => void;
    bitcoinCheckPrepare.mockReturnValueOnce(new Promise<void>((resolve) => (answer = resolve)));
    // Both see the first confirmation, and the older call waits for its check.
    const older = caught(send.signAsync(payment));
    if (how === 'used') await expect(send.signAsync(payment)).resolves.toMatchObject({ txid: context.prepare.txid });
    // The gate succeeds again before the check of the older call is answered.
    await send.transactionConfirmation(payment);
    answer();
    expect(await older).toMatchObject({ code: 'confirmation-required' });

    // The second confirmation was left for a call that saw it, and signs once.
    await expect(send.signAsync(payment)).resolves.toMatchObject({ txid: context.prepare.txid });
    expect(await caught(send.signAsync(payment))).toMatchObject({ code: 'confirmation-required' });
    expect(context.gate).toHaveBeenCalledTimes(2);
    expect(context.signPsbt).toHaveBeenCalledTimes(by === 'keys' ? 0 : how === 'used' ? 2 : 1);
  });

  it('is signed once per confirmation, also when a txid that is no string signs again while it is read', async () => {
    const context = setup(by);
    const { send } = context;
    const payment = await context.prepared();
    await send.transactionConfirmation(payment);
    const signAgain = () => (by === 'keys' ? send.sign(payment) : send.signAsync(payment));
    const toLowerCase = jest.fn(() => {
      void signAgain();
      return context.prepare.txid;
    });
    const txid = { toLowerCase } as unknown as string;
    const crafted = { ...payment, prepare: { ...payment.prepare, txid } } as SubmittableBitcoinPayment;
    const required = { code: 'confirmation-required' };
    if (by === 'keys') expect(() => send.sign(crafted)).toThrow(expect.objectContaining(required));
    expect(await caught(send.signAsync(crafted))).toMatchObject(required);
    expect(toLowerCase).not.toHaveBeenCalled();
    expect(context.signPsbt).not.toHaveBeenCalled();

    // The confirmation is still there, for one signature of the payment it was given for.
    expect(await signAgain()).toMatchObject({ txid: context.prepare.txid });
    expect(await caught(send.signAsync(payment))).toMatchObject(required);
  });

  describe('when the check never answers', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    /** A check that waits until the test lets it answer. */
    function hanging(limit: { checkTimeoutMs?: number }) {
      const context = setup(by, undefined, true, limit);
      let answer!: (error?: unknown) => void;
      context.bitcoinCheckPrepare.mockReturnValueOnce(
        new Promise<void>((resolve, reject) => {
          answer = (error) => (error ? reject(error) : resolve());
        }),
      );
      const aborted = () => {
        const calls = context.bitcoinCheckPrepare.mock.calls as unknown as [string, string, string, AbortSignal][];
        return calls.map(([, , , signal]) => signal.aborted);
      };
      return { ...context, answer, aborted };
    }

    it.each([
      ['10 s without the option', {}, 10_000],
      ['the option', { checkTimeoutMs: 2_000 }, 2_000],
      ['10 s with an option that is no wait', { checkTimeoutMs: 0 }, 10_000],
      ['the longest wait of a timer', { checkTimeoutMs: Infinity }, 2 ** 31 - 1],
    ])('is signed after %s, and a late answer changes nothing', async (_name, limit, wait) => {
      for (const late of [undefined, EXPIRED, LOST]) {
        const context = hanging(limit);
        const paid = context.run();
        await jest.advanceTimersByTimeAsync(0);
        expect(context.bitcoinCheckPrepare).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(wait - 1);
        expect(context.sign).not.toHaveBeenCalled();
        expect(context.aborted()).toEqual([false]);
        await jest.advanceTimersByTimeAsync(1);
        await expect(paid).resolves.toMatchObject({ txid: context.prepare.txid });
        expect(context.aborted()).toEqual([true]);
        context.answer(late);
        await jest.advanceTimersByTimeAsync(0);
        expect(context.sign).toHaveBeenCalledTimes(1);
        expect(context.bitcoinSubmit).toHaveBeenCalledTimes(1);
        expect(context.bitcoinCancelPrepare).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
      }
    });

    it('is not signed when it is ended or given up meanwhile', async () => {
      for (const act of ['end', 'cancel'] as const) {
        const context = hanging({});
        const error = caught(context.run());
        await jest.advanceTimersByTimeAsync(0);
        if (act === 'end') context.send.end();
        else await context.send.cancel(context.prepare.prepareId);
        await jest.advanceTimersByTimeAsync(0);
        // An end stops the wait at once; a cancelled payment is only refused at the next step.
        expect(context.aborted()).toEqual([act === 'end']);
        await jest.advanceTimersByTimeAsync(10_000);
        expect(context.aborted()).toEqual([true]);
        expect(await error).toMatchObject({ code: act === 'end' ? 'sign-check-refused' : 'send-cancelled' });
        expect(context.sign).not.toHaveBeenCalled();
        expect(context.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);
      }
    });
  });

  it('is signed when the check says nothing: no route, no answer, too many checks, a failure', async () => {
    const unanswered = [
      new ApiException(404, 'Cannot POST /v1/wallet/bitcoin/BitcoinRegtest/prepare/p/check'),
      LOST,
      refusal(429, 'SubmitRateLimited', true),
      refusal(503, 'SpendLockBusy', true),
      new ApiException(502, 'Bad gateway'),
    ];
    for (const answer of unanswered) {
      const context = setup(by, undefined, false);
      context.bitcoinCheckPrepare.mockRejectedValueOnce(answer);
      await expect(context.run()).resolves.toMatchObject({ txid: context.prepare.txid });
      expect(context.bitcoinCheckPrepare).toHaveBeenCalledTimes(1);
      expect(context.bitcoinSubmit).toHaveBeenCalledTimes(1);
    }
    // An `api` of the caller's own that does not have the call.
    const own = setup(by, undefined, false);
    delete (own.api as { bitcoinCheckPrepare?: unknown }).bitcoinCheckPrepare;
    await expect(own.run()).resolves.toMatchObject({ txid: own.prepare.txid });
    // One that fails when the call is read, and one that ends the payment then.
    const read = (context: ReturnType<typeof setup>, get: () => unknown) => {
      Object.defineProperty(context.api, 'bitcoinCheckPrepare', { get });
      return context.run();
    };
    const failing = setup(by, undefined, false);
    const fails = () => {
      throw new Error('not here');
    };
    await expect(read(failing, fails)).resolves.toMatchObject({ txid: failing.prepare.txid });
    const ending = setup(by, undefined, false);
    const ends = () => {
      ending.send.end();
      return ending.bitcoinCheckPrepare;
    };
    expect(await caught(read(ending, ends))).toMatchObject({ code: 'sign-check-refused' });
    expect(ending.bitcoinCheckPrepare).not.toHaveBeenCalled();
    expect(ending.sign).not.toHaveBeenCalled();
  });

  it('works with a wallet-api without the check route, before and after its 10 minutes', async () => {
    const context = setup(by, '2026-11-28T00:10:00.000Z', false);
    context.bitcoinCheckPrepare.mockRejectedValue(new ApiException(404, 'Cannot POST'));
    await expect(context.run()).resolves.toMatchObject({ txid: context.prepare.txid });

    const late = setup(by, '2026-11-28T00:10:00.000Z', false);
    late.bitcoinCheckPrepare.mockRejectedValue(new ApiException(404, 'Cannot POST'));
    late.bitcoinSubmit.mockRejectedValueOnce(EXPIRED);
    const error = (await caught(late.run())) as BitcoinSubmitError;
    expect(error).toMatchObject({ code: 'submit-refused', refusal: { code: 'PrepareExpired', retryable: false } });
    expect(error.refusal).not.toHaveProperty('reason');
    expect(late.bitcoinSubmit).toHaveBeenCalledTimes(1);
    expect(late.bitcoinPrepare).toHaveBeenCalledTimes(1);
  });

  it('says that it was given up when the app did so during the check or the confirmation', async () => {
    const released = refusal(410, 'PrepareExpired', false, 'released');
    for (const asked of ['bitcoinCheckPrepare', 'gate'] as const) {
      for (const answer of [released, LOST, undefined]) {
        for (const act of ['cancel', 'end'] as const) {
          const context = setup(by, undefined, asked === 'gate');
          (context[asked] as jest.Mock).mockImplementationOnce(async () => {
            if (act === 'end') context.send.end();
            else await context.send.cancel(context.prepare.prepareId);
            if (answer) throw answer;
          });
          const error = (await caught(context.run())) as WalletError;
          // A failure of the gate that says nothing about the payment stays the reason.
          if (asked === 'gate' && act === 'cancel' && answer === LOST) expect(error).toBe(LOST);
          else expect(error.code).toBe(act === 'end' ? 'sign-check-refused' : 'send-cancelled');
          // The caller is told before the release of an ended payment is on its way.
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(context.sign).not.toHaveBeenCalled();
          expect(context.bitcoinCancelPrepare).toHaveBeenCalledTimes(1);
        }
      }
    }
  });

  it('is sent once when the answer of its submit is lost and the submit is repeated', async () => {
    const context = setup(by);
    context.bitcoinSubmit.mockRejectedValueOnce(LOST).mockResolvedValueOnce({
      txid: context.prepare.txid,
      status: 'queued',
      alreadySubmitted: true,
    });
    await expect(context.run()).resolves.toMatchObject({ txid: context.prepare.txid, alreadySubmitted: true });
    const [first, second] = context.bitcoinSubmit.mock.calls;
    expect(second).toEqual(first);
    expect(context.bitcoinPrepare).toHaveBeenCalledTimes(1);
    expect(context.sign).toHaveBeenCalledTimes(1);
  });

  it('stays unknown when a 410 after a lost answer does not say that it is final', async () => {
    const context = setup(by);
    const bare = new ApiException(410, 'PrepareExpired', 'PrepareExpired');
    context.bitcoinSubmit.mockRejectedValueOnce(LOST).mockRejectedValueOnce(bare);
    const error = await caught(context.run());
    expect(error).toMatchObject({ code: 'submit-unknown', cause: bare });
    expect(context.bitcoinCancelPrepare).not.toHaveBeenCalled();

    // Without a lost answer the same 410 is a refusal.
    const other = setup(by);
    other.bitcoinSubmit.mockRejectedValueOnce(bare);
    expect(await caught(other.run())).toMatchObject({ code: 'submit-refused', cause: bare });
  });
});
