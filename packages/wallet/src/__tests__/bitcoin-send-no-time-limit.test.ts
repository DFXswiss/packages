import type { WalletBitcoinPrepare, WalletSubmitConfirmation, WalletTransactionConfirmation } from '@dfx.swiss/core';
import { ApiException, walletApiRefusal } from '@dfx.swiss/core';
import { BitcoinSend, BitcoinSubmitError, KeyRingPsbtSigner } from '../index';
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

/** wallet-api's final refusal of a prepared payment. */
const ended = (statusCode: number, code: string, userMessage: string) =>
  new ApiException(statusCode, code, code, undefined, false, undefined, userMessage);
const EXPIRED = ended(410, 'PrepareExpired', 'This payment can no longer be sent. Nothing was sent.');
const NOT_FOUND = ended(404, 'PrepareNotFound', 'This payment is not known any more. Nothing was sent.');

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

/** `expiresAt` null: an answer without the field. */
function setup(by: (typeof BY)[number], expiresAt: string | null = FAR_FUTURE) {
  const { expiresAt: _old, ...answer } = prepareAnswer();
  const prepare = { ...answer, ...(expiresAt === null ? {} : { expiresAt }) } as WalletBitcoinPrepare;
  const wallet = fakeWalletApi(prepare);
  const gate = jest.fn(async (): Promise<WalletSubmitConfirmation> => PASSKEY);
  const device = new KeyRingPsbtSigner(RING);
  const signPsbt = jest.fn((...args: Parameters<KeyRingPsbtSigner['signPsbt']>) => device.signPsbt(...args));
  const common = { api: wallet.api, submitBackoffMs: () => 0, confirmTransaction: gate };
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

  // An old wallet-api after its 10 minutes, another device that prepared or released meanwhile, a record that is gone.
  it.each([
    ['410 PrepareExpired', EXPIRED],
    ['404 PrepareNotFound', NOT_FOUND],
  ])('ends with the %s of its submit: nothing is signed, sent or prepared again', async (_name, answer) => {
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

  it.each([
    ['410 PrepareExpired', EXPIRED],
    ['404 PrepareNotFound', NOT_FOUND],
  ])('is not signed when the begin of its confirmation answers %s, which the app can read', async (_name, answer) => {
    const context = setup(by);
    context.gate.mockRejectedValueOnce(answer);
    const error = await caught(context.run());
    expect(error).toBe(answer);
    expect(walletApiRefusal(error)).toMatchObject({ code: answer.code, userMessage: answer.userMessage });
    expect(context.sign).not.toHaveBeenCalled();
    expect(context.bitcoinSubmit).not.toHaveBeenCalled();
    expect(context.bitcoinPrepare).toHaveBeenCalledTimes(1);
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
