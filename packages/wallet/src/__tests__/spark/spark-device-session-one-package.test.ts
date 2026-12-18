/**
 * ONE SIGNED PACKAGE PER CONFIRMATION (README of this package, "One signed package per confirmation"):
 *
 *   A package that has left the device is the only one of its send(): when wallet-api answers the posted signature
 *   with 410, the device treats it like a lost answer. It renews nothing, signs no second package in that send(), and
 *   the signed mark of the payment holds, so a dishonest wallet-api that collected the shares of the refunds of the
 *   first package cannot obtain a second complete package for the same payment.
 *
 * The tests run the real `SparkDeviceSession`; wallet-api and the SDK's signer are fakes.
 */
import { apiError, transferLeaf } from './fake-signers';
import {
  flush,
  preparedSend,
  RECEIVER,
  REFUSED,
  SEND_1,
  sendJob,
  startSession,
  useFakeClock,
  refundJob,
} from './session-harness';
import { typedSends } from './typed-sends';

// These tests send to a destination the user typed (typed-sends.ts).
typedSends();

useFakeClock();

const JOB = sendJob('s-1');
/** The FROST job of the refund of a package's leaf, worth the 1005 sats of the send, to the confirmed receiver. */
const refund = (leafId: string) => refundJob('send', leafId, { value: 1005 });
/** The first package and the one wallet-api prepares after the first ran out: another transfer, the same sats. */
const rows = () => [
  preparedSend({ ...SEND_1, transferId: 't1' }, [transferLeaf('leaf-p')]),
  preparedSend({ ...SEND_1, transferId: 't2' }, [transferLeaf('leaf-q')]),
];

describe('one signed package per confirmation', () => {
  it('renews nothing and signs no second package when wallet-api answers the signed package with 410', async () => {
    const harness = await startSession();
    const { api, signers } = harness;
    api.sparkSignSend.mockRejectedValueOnce(apiError('SparkRequestExpired', 410));
    const { confirm } = await harness.openSend(rows(), () => true);

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledWith(expect.objectContaining({ transferId: 't1' }));
    expect(api.sparkSignSend).toHaveBeenCalledTimes(1);
    expect(api.sparkRenewSend).not.toHaveBeenCalled();
    expect(api.sparkRefuseSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('gives a dishonest wallet-api no second package: it holds the answer, collects the refund shares, then answers 410', async () => {
    const harness = await startSession();
    const { api, signers, session } = harness;
    let answer!: (error: unknown) => void;
    api.sparkSignSend.mockReturnValueOnce(new Promise((_resolve, reject) => (answer = reject)));
    // While the device follows the send, wallet-api shows it as signed: it keeps the package.
    api.sparkSend.mockResolvedValue({ ...rows()[0], status: 'signed' });
    const { confirm, ended } = await harness.openSend(rows(), () => true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);

    // wallet-api holds the answer of the signature and collects the shares of the refunds of the signed package.
    expect(await harness.frost(JOB, refund('leaf-p'))).toBe('signed');

    // Then it claims the package ran out, hoping for a renewal and a second complete package.
    answer(apiError('SparkRequestExpired', 410));
    await flush();
    await jest.advanceTimersByTimeAsync(2_000);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(api.sparkRenewSend).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(ended.error).toBeUndefined();
    // No share for a leaf of another package of the send either.
    expect(await harness.frost(JOB, refund('leaf-q'))).toBe(REFUSED);

    // The signed mark holds: the same payment intent is never signed again in a new send().
    api.sparkCreateSend.mockResolvedValueOnce(rows()[1]);
    const again = await session
      .send({ destination: RECEIVER.address, amountSats: 1005, clientRequestId: SEND_1.clientRequestId }, () => true)
      .catch((error: unknown) => error);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({ code: 'spark-send-signed' });
    await session.disconnect();
  });

  it.each([
    ['403 TransactionConfirmationRequired', () => apiError('TransactionConfirmationRequired', 403)],
    ['413 SparkAnswerTooLarge', () => apiError('SparkAnswerTooLarge', 413)],
  ])(
    'gives a dishonest wallet-api no second package after it collected the refund shares and answered %s',
    async (_name, refusal) => {
      const harness = await startSession();
      const { api, signers, session } = harness;
      let answer!: (error: unknown) => void;
      api.sparkSignSend.mockReturnValueOnce(new Promise((_resolve, reject) => (answer = reject)));
      api.sparkSend.mockResolvedValue({ ...rows()[0], status: 'signed' });
      const { confirm, ended } = await harness.openSend(rows(), () => true);
      expect(await harness.frost(JOB, refund('leaf-p'))).toBe('signed');

      answer(refusal());
      await flush();
      await jest.advanceTimersByTimeAsync(2_000);
      expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
      expect(api.sparkRenewSend).not.toHaveBeenCalled();
      expect(api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(confirm).toHaveBeenCalledTimes(1);
      // No error that would make the app start the payment anew as a new intent.
      expect(ended.error).toBeUndefined();

      api.sparkCreateSend.mockResolvedValueOnce(rows()[1]);
      const again = await session
        .send({ destination: RECEIVER.address, amountSats: 1005, clientRequestId: SEND_1.clientRequestId }, () => true)
        .catch((error: unknown) => error);
      expect(again).toMatchObject({ code: 'spark-send-signed' });
      expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
      await session.disconnect();
    },
  );

  it('signs no package for a send that was declined between the yes and the signature', async () => {
    const harness = await startSession();
    const { api, signers, session } = harness;
    api.sparkCreateSend.mockResolvedValueOnce(rows()[0]);
    const result = session
      .send({ destination: RECEIVER.address, amountSats: 1005, clientRequestId: SEND_1.clientRequestId }, () => true, {
        // The app declines the send while the device is about to sign it.
        onProgress: ({ stage, sendId }) => {
          if (stage === 'signing') void session.declineSend(sendId as string).catch(() => undefined);
        },
      })
      .catch((error: unknown) => error);
    await flush();
    expect(await result).toMatchObject({ code: 'spark-send-unconfirmed' });
    expect(signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(api.sparkSignSend).not.toHaveBeenCalled();
    await session.disconnect();
  });
});
