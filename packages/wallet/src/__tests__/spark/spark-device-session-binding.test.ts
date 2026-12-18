/**
 * WHEN A SEND IS BOUND (README of this package, "Sending" and "What the device signs"):
 *
 *   A send is bound at the user's confirmation, not at its creation. Before the user's yes, the sign requests of
 *   its job get public keys and nothing else.
 *
 * The tests run the real `SparkDeviceSession` with its policy and rules; wallet-api and the SDK's signer are fakes.
 */
import { decideSignRequest, SPARK_MAX_STARTED } from '../../index';
import type { SparkSignContext } from '../../index';
import {
  claimLeaf,
  claimRequest,
  frostJob,
  OPERATOR_RECIPIENTS,
  OPERATOR_THRESHOLD,
  transferLeaf,
} from './fake-signers';
import {
  asLightning,
  CLAIM,
  flush,
  NOW,
  preparedSend,
  receiveJob,
  receiveRow,
  REFUSED,
  SEND_1,
  sendJob,
  SSP,
  startSession,
  swapSend,
  TRANSFER,
  useFakeClock,
  refundJob,
} from './session-harness';

useFakeClock();

const JOB = sendJob('s-1');
const CLAIM_MESSAGE = { $bytes: '2c80844601' };
/**
 * The FROST job of the cpfp refund of the package's leaf `leaf-p`, which is worth the 1005 sats of the send and pays
 * the confirmed receiver: the hash the device computes itself for the package.
 */
const PACKAGE_REFUND = refundJob('send', 'leaf-p', { value: 1005 });

/** Every request of a send job that signs, encrypts key shares or prepares a claim. */
async function askAll(session: Awaited<ReturnType<typeof startSession>>): Promise<string[]> {
  return [
    await session.transfer(JOB, [transferLeaf('leaf-w')]),
    await session.claim(JOB, ['leaf-c']),
    await session.frost(JOB, PACKAGE_REFUND),
    await session.frost(JOB, refundJob('swap', 'leaf-w', { change: { adaptorPublicKey: [2] } })),
    await session.refund(JOB, 'leaf-p'),
    await session.ask(JOB, 'signMessage', [CLAIM_MESSAGE]),
  ];
}

describe('a send is bound at the confirmation, not at its creation', () => {
  it('answers no signing request of the job while the user has not decided, and answers them after the yes', async () => {
    const harness = await startSession();
    const { api, signers, session, signerCalls } = harness;
    let answer!: (decision: boolean) => void;
    const { confirm } = await harness.openSend(
      [preparedSend(SEND_1, [transferLeaf('leaf-p')])],
      () => new Promise((resolve) => (answer = resolve)),
    );
    expect(confirm).toHaveBeenCalledTimes(1);

    // The send exists and its package is on the screen. Nothing of its job is signed.
    expect(await askAll(harness)).toEqual([REFUSED, REFUSED, REFUSED, REFUSED, REFUSED, REFUSED]);
    expect(signerCalls()).toEqual([]);
    // Public keys are no signature: they are answered as in every job.
    expect(await harness.ask(JOB, 'getPublicKeyForLeaf', [{ id: 'leaf-p' }])).toBe('signed');
    expect(await harness.ask(JOB, 'getIdentityPublicKey', [])).toBe('signed');

    // The user says yes: the device signs the package, and from now on the requests of the job are answered.
    api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    answer(true);
    expect(await harness.claim(JOB, ['leaf-c'])).toBe('signed');
    expect(await harness.frost(JOB, PACKAGE_REFUND)).toBe('signed');
    expect(await harness.frost(JOB, refundJob('claim', 'leaf-c'))).toBe('signed');
    // The yes was for a package: it allows no leaf swap.
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await session.disconnect();
  });

  it('answers no request of a send that waits for the confirmation of its leaf swap, and answers the swap after the yes', async () => {
    const harness = await startSession();
    let answer!: (decision: boolean) => void;
    const { confirm } = await harness.openSwap(
      swapSend(SEND_1, 1000),
      () => new Promise((resolve) => (answer = resolve)),
    );
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toMatchObject({ amountSat: 1005, feeSat: 0, totalSat: 1005, swapSats: 1000 });
    // The swap is on the screen; the server asks for it already.
    expect(await askAll(harness)).toEqual([REFUSED, REFUSED, REFUSED, REFUSED, REFUSED, REFUSED]);
    expect(harness.signerCalls()).toEqual([]);
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();

    answer(true);
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe('signed');
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledWith('s-1', {}, 'tok');
    expect(await harness.frost(JOB, refundJob('swap', 'leaf-w', { change: { adaptorPublicKey: [2] } }))).toBe('signed');
    // The leaves that come back are claimed in the job of the send.
    expect(await harness.claim(JOB, ['leaf-c'])).toBe('signed');
    expect(await harness.frost(JOB, refundJob('claim', 'leaf-c'))).toBe('signed');
    await harness.session.disconnect();
  });

  it('answers none while the user asked for a current package instead of confirming', async () => {
    const harness = await startSession();
    const rows = [preparedSend(SEND_1, [transferLeaf('leaf-p')]), preparedSend(SEND_1, [transferLeaf('leaf-p')])];
    // The first package is renewed on the user's wish; the second one waits for the user.
    const { confirm } = await harness.openSend(rows, (asked) =>
      asked === 1 ? 'renew' : new Promise<boolean>(() => undefined),
    );
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(await askAll(harness)).toEqual([REFUSED, REFUSED, REFUSED, REFUSED, REFUSED, REFUSED]);
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });

  it('is bound from the yes on, also while the signer still works on the package', async () => {
    const harness = await startSession();
    harness.signers.sparkSigner.prepareTransfer.mockReturnValueOnce(new Promise(() => undefined));
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
    expect(await harness.claim(JOB, ['leaf-c'])).toBe('signed');
    expect(await harness.frost(JOB, refundJob('claim', 'leaf-c'))).toBe('signed');
    await harness.session.disconnect();
  });

  it('is unbound again when the user, after a yes whose package ran out, asks for a current package', async () => {
    const harness = await startSession();
    const later = { expiresAt: new Date(NOW + 3_600_000).toISOString() };
    // A Lightning payment of 1000 sats with a fee of 5, which the service provider takes.
    const shape = { ...SEND_1, amountSat: 1000, receiverPublicKey: SSP };
    const rows = [
      asLightning(preparedSend({ ...shape, feeSat: 5 }, [transferLeaf('leaf-p')])),
      // Renewed after the yes with a lower fee: shown and confirmed again.
      asLightning(preparedSend({ ...shape, feeSat: 4 }, [transferLeaf('leaf-p')], later)),
      asLightning(preparedSend({ ...shape, feeSat: 4 }, [transferLeaf('leaf-p')], later)),
    ];
    const { confirm } = await harness.openSend(rows, (asked) => {
      if (asked === 1) {
        // The user takes longer than the package lasts, then says yes.
        jest.setSystemTime(NOW + 601_000);
        return true;
      }
      return asked === 2 ? 'renew' : new Promise<boolean>(() => undefined);
    });
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(await askAll(harness)).toEqual([REFUSED, REFUSED, REFUSED, REFUSED, REFUSED, REFUSED]);
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });

  it('keeps what the user decided when the same payment intent is sent again while the send is on its way', async () => {
    const harness = await startSession();
    const { api } = harness;
    api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
    // The app repeats the intent: wallet-api answers the same send, which is signed. It is only followed.
    const signed = preparedSend(SEND_1, [transferLeaf('leaf-p')], { status: 'signed', signedAt: 'x' });
    api.sparkSend.mockResolvedValue(signed);
    const { confirm } = await harness.openSend([signed]);
    expect(confirm).not.toHaveBeenCalled();
    expect(await harness.frost(JOB, PACKAGE_REFUND)).toBe('signed');
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('holds nothing back for an unconfirmed send: the refusal is posted at once', async () => {
    const harness = await startSession();
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])]);
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    expect(harness.api.sparkRefuseSignRequest).toHaveBeenCalledTimes(1);
    // The job claim is no send: it is not touched by the confirmation of a send.
    expect(await harness.claim(CLAIM, ['leaf-a'])).toBe('signed');
    await harness.session.disconnect();
  });
});

describe('the session knows the newest 50 receives and the newest 50 sends', () => {
  // The numbers are written out: a bound taken from the code under test would follow whatever the code says.
  it('keeps 50 receives: the 51st drops the oldest and no other', async () => {
    expect(SPARK_MAX_STARTED).toBe(50);
    const harness = await startSession();
    const { api, session } = harness;
    // Receives that wait for their invoice: each is known from its creation on.
    api.sparkReceive.mockImplementation(async (id: string) => receiveRow(id, { status: 'requested' }));
    const start = async (index: number) => {
      api.sparkCreateReceive.mockResolvedValueOnce(receiveRow(`r-${index}`, { status: 'requested' }));
      void session.receive({ method: 'bolt11', amountSats: 1000 }).catch(() => undefined);
      await flush();
    };
    for (let index = 0; index < 50; index++) await start(index);
    // With 50, the oldest is still known.
    expect(await harness.lightningReceive(receiveJob('r-0'))).toBe('signed');
    await start(50);
    expect(await harness.lightningReceive(receiveJob('r-0'))).toBe(REFUSED);
    expect(await harness.lightningReceive(receiveJob('r-1'))).toBe('signed');
    expect(await harness.lightningReceive(receiveJob('r-50'))).toBe('signed');
    await session.disconnect();
  });

  it('keeps 50 sends: the 51st drops the oldest and no other', async () => {
    const harness = await startSession();
    const start = (index: number) =>
      harness.openSend([
        preparedSend(
          { id: `s-${index}`, clientRequestId: `0193002d-0000-7000-8000-${String(index).padStart(12, '0')}` },
          [transferLeaf('leaf-p')],
        ),
      ]);
    const known = (index: number) => harness.ask(sendJob(`s-${index}`), 'getPublicKeyForLeaf', [{ id: 'leaf-p' }]);
    for (let index = 0; index < 50; index++) await start(index);
    expect(await known(0)).toBe('signed');
    await start(50);
    expect(await known(0)).toBe(REFUSED);
    expect(await known(1)).toBe('signed');
    expect(await known(50)).toBe('signed');
    await harness.session.disconnect();
  });
});

describe('the policy on its own: a send job before the confirmation', () => {
  const context = (confirmedSend?: SparkSignContext['confirmedSend']): SparkSignContext => ({
    receives: new Map(),
    sends: new Set(['s-1']),
    confirmedSend,
    claims: { allows: () => true },
    sighashes: { allows: () => true },
  });
  const requests: [string, unknown[]][] = [
    [
      'prepareTransfer',
      [
        {
          transferId: 't',
          receiverPublicKey: SSP,
          leaves: [],
          operatorRecipients: OPERATOR_RECIPIENTS,
          threshold: OPERATOR_THRESHOLD,
        },
      ],
    ],
    ['prepareClaim', [claimRequest(TRANSFER, { leaves: [claimLeaf('leaf-c')] })]],
    ['signFrost', [[frostJob('leaf-p')]]],
    ['signMessage', [new Uint8Array([1, 2, 3])]],
  ];

  it.each(requests)(
    'refuses %s with the reason unconfirmed-send until the user confirmed that send',
    (method, args) => {
      const decide = (confirmedSend?: SparkSignContext['confirmedSend']) =>
        decideSignRequest({ ...JOB, signer: 'spark', method, args }, context(confirmedSend));
      const refusal = { allow: false, code: 'policy', reason: 'unconfirmed-send' };
      // No function at all, a function that says no, and one that says yes for another send only.
      expect(decide()).toEqual(refusal);
      expect(decide(() => false)).toEqual(refusal);
      expect(decide((id) => id === 's-2')).toEqual(refusal);
      // Anything but `true` is no confirmation.
      expect(decide(() => 1 as unknown as boolean)).toEqual(refusal);
      expect(decide((id) => id === 's-1')).toEqual({ allow: true });
    },
  );

  it('answers public keys in an unconfirmed send, and names an unknown send before an unconfirmed one', () => {
    const decide = (job: { job: string; jobRef: string | null }, method: string, args: unknown[]) =>
      decideSignRequest(
        { ...job, signer: 'spark', method, args },
        context(() => false),
      );
    expect(decide(JOB, 'signFrost', [[frostJob('leaf-p')]])).toMatchObject({ reason: 'unconfirmed-send' });
    expect(decide(JOB, 'getIdentityPublicKey', [])).toEqual({ allow: true });
    expect(decide(JOB, 'getPublicKeyForLeaf', [{ id: 'leaf' }])).toEqual({ allow: true });
    expect(decide(sendJob('s-9'), 'signFrost', [[frostJob('leaf-p')]])).toEqual({
      allow: false,
      code: 'policy',
      reason: 'unbound-job',
    });
    // The confirmation of a send says nothing about the job claim.
    expect(decide(CLAIM, 'signFrost', [[frostJob('leaf-p')]])).toEqual({ allow: true });
  });
});
