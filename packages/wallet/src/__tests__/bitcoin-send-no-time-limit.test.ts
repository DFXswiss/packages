import type { WalletBitcoinPrepare, WalletSubmitConfirmation, WalletTransactionConfirmation } from '@dfx.swiss/core';
import { ApiException, walletApiRefusal } from '@dfx.swiss/core';
import { BitcoinSend, BitcoinSubmitError, KeyRingPsbtSigner, WalletError } from '../index';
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

const NONE = [undefined, undefined, undefined, undefined, undefined] as const;
/** A refusal of wallet-api's catalog. */
const refusal = (statusCode: number, code: string, retryable = false, reason?: string) =>
  new ApiException(statusCode, code, code, undefined, retryable, undefined, `${code} said.`, ...NONE, reason);
const EXPIRED = refusal(410, 'PrepareExpired');
const NOT_FOUND = refusal(404, 'PrepareNotFound');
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
function setup(by: (typeof BY)[number], expiresAt: string | null = FAR_FUTURE, confirmed = true) {
  const { expiresAt: _old, ...answer } = prepareAnswer();
  const prepare = { ...answer, ...(expiresAt === null ? {} : { expiresAt }) } as WalletBitcoinPrepare;
  const wallet = fakeWalletApi(prepare);
  const gate = jest.fn(async (): Promise<WalletSubmitConfirmation | undefined> => PASSKEY);
  const device = new KeyRingPsbtSigner(RING);
  const signPsbt = jest.fn((...args: Parameters<KeyRingPsbtSigner['signPsbt']>) => device.signPsbt(...args));
  const common = { api: wallet.api, submitBackoffMs: () => 0, ...(confirmed ? { confirmTransaction: gate } : {}) };
  const send =
    by === 'keys'
      ? new BitcoinSend<WalletSubmitConfirmation>({ ...common, keys: RING })
      : new BitcoinSend<WalletSubmitConfirmation>({ ...common, account: ACCOUNT, signer: { signPsbt } });
  const sign = by === 'keys' ? jest.spyOn(send, 'sign') : jest.spyOn(send, 'signAsync');
  const run = (review: () => boolean = () => true) =>
    by === 'keys' ? send.send(KEYS_PARAMS, review) : send.send(SEND_PARAMS, review);
  return { ...wallet, prepare, send, gate, sign, run };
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
    for (const asked of ['bitcoinCheckPrepare', 'gate'] as const) {
      const context = setup(by, undefined, asked === 'gate');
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

  it('is asked for once, after the review, and not when the begin of a confirmation checked it', async () => {
    const plain = setup(by, undefined, false);
    await plain.run(() => {
      expect(plain.bitcoinCheckPrepare).not.toHaveBeenCalled();
      return true;
    });
    expect(plain.bitcoinCheckPrepare.mock.calls).toEqual([['BitcoinRegtest', plain.prepare.prepareId, undefined]]);
    const confirmed = setup(by);
    await confirmed.run();
    expect(confirmed.bitcoinCheckPrepare).not.toHaveBeenCalled();
    // A gate without a confirmation: wallet-api has the feature off, and its begin was not asked.
    const off = setup(by);
    off.gate.mockResolvedValueOnce(undefined);
    await off.run();
    expect(off.bitcoinCheckPrepare).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['409 PrepareAlreadySubmitted', refusal(409, 'PrepareAlreadySubmitted')],
    ['409 PaymentUnresolved', refusal(409, 'PaymentUnresolved', true)],
    ['409 PaymentAlreadyConfirmed', refusal(409, 'PaymentAlreadyConfirmed')],
  ])('is not signed after the %s of the check, which the app gets as it is', async (_name, answer) => {
    const context = setup(by, undefined, false);
    context.bitcoinCheckPrepare.mockRejectedValueOnce(answer);
    expect(await caught(context.run())).toBe(answer);
    expect(context.sign).not.toHaveBeenCalled();
    expect(context.bitcoinSubmit).not.toHaveBeenCalled();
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
