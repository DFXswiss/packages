/**
 * ONE SIGNED PACKAGE PER CONFIRMATION (README of this package, "Renewal"):
 *
 *   After the device has signed a package for a send, it signs no other package for that send without a new yes of
 *   the user. A package that ran out on its way to wallet-api (410) and is renewed after the signature is confirmed
 *   again, also with the same amount and fee, and until then the send is unbound.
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
  it('signs no second package when the user declines the one renewed after the signature', async () => {
    const harness = await startSession();
    const { api, signers } = harness;
    api.sparkSignSend.mockRejectedValueOnce(apiError('SparkRequestExpired', 410));
    const { confirm, ended } = await harness.openSend(rows(), (asked) => asked === 1);

    expect(confirm).toHaveBeenCalledTimes(2);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledWith(expect.objectContaining({ transferId: 't1' }));
    expect(api.sparkSignSend).toHaveBeenCalledTimes(1);
    expect(ended.error).toMatchObject({ code: 'spark-send-declined' });
    expect(api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'user-declined' }, 'tok');
    await harness.session.disconnect();
  });

  it('answers no signing request of the job between the run-out and the new yes, and signs the new package after it', async () => {
    const harness = await startSession();
    const { api, signers } = harness;
    api.sparkSignSend
      .mockRejectedValueOnce(apiError('SparkRequestExpired', 410))
      .mockReturnValue(new Promise(() => undefined));
    let answer!: (decision: boolean) => void;
    const { confirm } = await harness.openSend(rows(), (asked) =>
      asked === 1 ? true : new Promise<boolean>((resolve) => (answer = resolve)),
    );
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);

    // The yes went into the package that ran out. Nothing of the job is signed now: no leaf swap, no claim, no
    // share for a leaf of the old package or of the new one.
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    expect(await harness.claim(JOB, ['leaf-c'])).toBe(REFUSED);
    expect(await harness.frost(JOB, refund('leaf-p'))).toBe(REFUSED);
    expect(await harness.frost(JOB, refund('leaf-q'))).toBe(REFUSED);
    expect(harness.signerCalls().map(([method]) => method)).toEqual(['prepareTransfer']);

    answer(true);
    await flush();
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(2);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenLastCalledWith(expect.objectContaining({ transferId: 't2' }));
    expect(await harness.frost(JOB, refund('leaf-q'))).toBe('signed');
    // The leaves of the package that ran out are no leaves of the send any more.
    expect(await harness.frost(JOB, refund('leaf-p'))).toBe(REFUSED);
    await harness.session.disconnect();
  });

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
