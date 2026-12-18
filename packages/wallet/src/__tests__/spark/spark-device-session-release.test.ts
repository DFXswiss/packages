/**
 * WHAT ENDS WITH THE SIGNER (README of this package, "Session"):
 *
 *   The receives the user started and the sends the user confirmed belong to one signer. When the session frees its
 *   signer (`disconnect`, a new `connect`, a pause, a stop), it forgets them: nothing of them is bound to the signer
 *   that follows, which may be the one of another key ring.
 *
 * The tests run the real `SparkDeviceSession`; wallet-api and the SDK's signers are fakes, one per key ring.
 */
import { frostJob, katKeys, transferLeaf } from './fake-signers';
import {
  flush,
  otherKeys,
  preparedSend,
  receiveJob,
  receiveRow,
  REFUSED,
  SEND_1,
  sendJob,
  startSession,
  useFakeClock,
} from './session-harness';

useFakeClock();

type Harness = Awaited<ReturnType<typeof startSession>>;

const JOB = sendJob('s-1');

/** The ways a session frees its signer and gets a new one. */
const ENDS: [string, (harness: Harness) => Promise<void>][] = [
  ['a new connect with another key ring', (harness) => harness.reconnect(otherKeys())],
  ['a disconnect and a connect with the same key ring', (harness) => harness.reconnect(katKeys())],
  [
    'a pause',
    async (harness) => {
      harness.env.show(false);
      await harness.idle();
      expect(harness.session.sessionState.status).toBe('paused');
      harness.env.show(true);
      await flush();
    },
  ],
];

describe('receives and sends end with the signer', () => {
  it.each(ENDS)('forgets the receives the user started after %s', async (_label, end) => {
    const harness = await startSession();
    expect(await harness.openReceive('r-1')).toMatchObject({ id: 'r-1', status: 'ready' });
    // The receive got its preimage shares once, from the signer it was started with.
    expect(harness.signerCalls(harness.signers).map(([method]) => method)).toEqual(['prepareLightningReceive']);
    await end(harness);
    expect(harness.session.sessionState.status).toBe('running');

    expect(await harness.lightningReceive(receiveJob('r-1'))).toBe(REFUSED);
    expect(harness.signerCalls(harness.signers)).toHaveLength(1);
    expect(harness.signerCalls(harness.otherSigners)).toEqual([]);
    await harness.session.disconnect();
  });

  it.each(ENDS)('forgets the sends the user confirmed, and their signed packages, after %s', async (_label, end) => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await end(harness);
    expect(harness.session.sessionState.status).toBe('running');

    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    expect(await harness.claim(JOB, ['leaf-c'])).toBe(REFUSED);
    expect(await harness.frost(JOB, frostJob('leaf-p'))).toBe(REFUSED);
    expect(await harness.refund(JOB, 'leaf-p')).toBe(REFUSED);
    expect(harness.signerCalls(harness.signers).map(([method]) => method)).toEqual(['prepareTransfer']);
    expect(harness.signerCalls(harness.otherSigners)).toEqual([]);
    await harness.session.disconnect();
  });

  it('does not bind a yes to another wallet: a send confirmed after the session was started for another key ring', async () => {
    const harness = await startSession();
    let answer!: (decision: boolean) => void;
    const { ended } = await harness.openSend(
      [preparedSend(SEND_1, [transferLeaf('leaf-p')])],
      () => new Promise((resolve) => (answer = resolve)),
    );
    // The wallet is switched while the confirmation is on the screen; then the user says yes.
    await harness.reconnect(otherKeys());
    answer(true);
    await flush();

    expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
    expect(harness.signerCalls(harness.otherSigners)).toEqual([]);
    expect(harness.signerCalls(harness.signers)).toEqual([]);
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    await harness.session.disconnect();
  });

  it('does not bind a receive to another wallet: a receive created while the session was started for another key ring', async () => {
    const harness = await startSession();
    let created!: (row: unknown) => void;
    harness.api.sparkCreateReceive.mockReturnValueOnce(new Promise((resolve) => (created = resolve)));
    const receive = harness.session.receive({ method: 'bolt11', amountSats: 1000 }).catch((error: unknown) => error);
    await flush();
    await harness.reconnect(otherKeys());
    created(receiveRow('r-1'));
    await flush();

    expect(await receive).toMatchObject({ code: 'spark-session-not-running' });
    expect(await harness.lightningReceive(receiveJob('r-1'))).toBe(REFUSED);
    expect(harness.signerCalls(harness.otherSigners)).toEqual([]);
    await harness.session.disconnect();
  });
});
