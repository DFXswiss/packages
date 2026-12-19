/**
 * THE GOAL, AGAINST A DISHONEST SYNC SERVICE, PART THREE (README of this package, "What the device signs"):
 *
 *   The device signs nothing that can move funds for a payment the user did not confirm, and money goes only to the
 *   confirmed receiver. A dishonest sync service alone gets nothing usable.
 *
 * Here: the leaf swap of a send. A swap hands leaves of the wallet to the service provider, and nothing lets the
 * device enforce that their value comes back. So the user confirms the swap with its value, and that one yes is good
 * for one swap of exactly that value and one package of exactly the confirmed amount and fee. wallet-api is the
 * attacker and scripts every row and every request; the session, its policy and its rules are the real ones.
 *
 * Every case also runs the honest counterpart of what it refuses, so that it fails on a device that refuses
 * everything as well as on one that signs too much.
 */
import { secp256k1 } from '@noble/curves/secp256k1';
import { randomBytes } from 'node:crypto';
import type { WalletSparkSend } from '@dfx.swiss/core';
import fixture from '../fixtures/spark-refund-vectors.json';
import { decodeBolt11 } from '../../spark/device/bolt11';
import { SparkSdkLoader } from '../../spark/loader';
import { BOLT11_DONATION } from './bolt11-vectors';
import { apiError, frostJob, leafData, OPERATOR_RECIPIENTS, OPERATOR_THRESHOLD, transferLeaf } from './fake-signers';
import {
  asLightning,
  CLAIM,
  flush,
  preparedSend,
  refundJob,
  REFUSED,
  SEND_1,
  SEND_2,
  sendJob,
  SESSION,
  SSP,
  startSession,
  SWAP_CONFIRMED_AT,
  swapSend,
  useFakeClock,
} from './session-harness';
import { typedSends } from './typed-sends';

// These tests send to a destination the user typed (typed-sends.ts).
typedSends();

useFakeClock();

type Harness = Awaited<ReturnType<typeof startSession>>;

const JOB = sendJob('s-1');
const bytes = (hex: string) => Array.from(Buffer.from(hex, 'hex'));
/** 32 bytes the server chose. */
const SERVER_HASH = Array.from({ length: 32 }, (_, index) => (index * 31 + 7) % 256);
const NEVER = () => new Promise<boolean>(() => undefined);

/** A swap of the made-up leaves `values` (in sats), as the sync service asks for it in the job of the send `s-1`. */
function swapOf(harness: Harness, values: number[], prefix = 'leaf-w', job = JOB): Promise<string> {
  const ids = values.map((_, index) => `${prefix}-${index}`);
  const context = { purpose: 'swap', leaves: ids.map((id, index) => leafData(id, values[index])) };
  return harness.transfer(
    job,
    ids.map((id) => transferLeaf(id)),
    {},
    context,
  );
}

/** The package wallet-api stores after the swap of `swapSats`: the leaf `leaf-p`, worth its amount and fee. */
function packageAfter(swapSats: number, shape: Record<string, unknown> = {}, change: Partial<WalletSparkSend> = {}) {
  return preparedSend({ ...SEND_1, ...shape }, [transferLeaf('leaf-p')], {
    swap: { sats: swapSats, confirmedAt: SWAP_CONFIRMED_AT },
    ...change,
  });
}

/** Every transfer the signer was asked to sign: the id of the key of each leaf it gives away. */
function signedTransfers(harness: Harness): string[][] {
  return harness.signers.sparkSigner.prepareTransfer.mock.calls.map(([request]) =>
    (request as { leaves: { signingKey: { derivedFrom: { id: string } } }[] }).leaves.map(
      (leaf) => leaf.signingKey.derivedFrom.id,
    ),
  );
}

describe('a swap without a confirmation', () => {
  it('signs none inside a send the user confirmed as a package: that yes named no swap', async () => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    // An ordinary send: the package is on the screen, the user says yes, the device signs the package.
    const { confirm } = await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
    expect(confirm.mock.calls[0][0]).toMatchObject({ swapSats: null });
    expect(signedTransfers(harness)).toEqual([['leaf-p']]);
    // The server now "needs a swap" in that confirmed send: of any value, minimal or not.
    for (const values of [[1000], [1005], [1], [4096], [1000, 5]]) {
      expect(await swapOf(harness, values)).toBe(REFUSED);
    }
    expect(signedTransfers(harness)).toEqual([['leaf-p']]);
    // The refunds of the package it confirmed are still signed: the send itself is not broken.
    expect(await harness.frost(JOB, refundJob('send', 'leaf-p', { value: 1005 }))).toBe('signed');
    await harness.session.disconnect();
  });

  it('signs none while the swap is on the screen, and the one the user confirmed after the yes', async () => {
    const harness = await startSession();
    let answer!: (decision: boolean) => void;
    const { confirm } = await harness.openSwap(
      swapSend(SEND_1, 1000),
      () => new Promise((resolve) => (answer = resolve)),
    );
    // The user sees amount, fee and what the swap hands to the service provider.
    expect(confirm.mock.calls.map(([prepared]) => prepared)).toEqual([
      expect.objectContaining({ amountSat: 1005, feeSat: 0, totalSat: 1005, swapSats: 1000 }),
    ]);
    expect(await swapOf(harness, [1000])).toBe(REFUSED);
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(harness.signerCalls()).toEqual([]);

    answer(true);
    expect(await swapOf(harness, [1000])).toBe('signed');
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('signs none after the user declined the swap', async () => {
    const declined = await startSession();
    const { ended } = await declined.openSwap(swapSend(SEND_1, 1000), () => false);
    expect(ended.error).toMatchObject({ code: 'spark-send-declined' });
    expect(await swapOf(declined, [1000])).toBe(REFUSED);
    expect(declined.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(declined.signerCalls()).toEqual([]);
    await declined.session.disconnect();

    const confirmed = await startSession();
    await confirmed.openSwap(swapSend(SEND_1, 1000));
    expect(await swapOf(confirmed, [1000])).toBe('signed');
    await confirmed.session.disconnect();
  });

  it('signs none for a swap wallet-api says is confirmed when this device never asked the user', async () => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    // The row arrives as "confirmed": `confirmedAt` is the server's word.
    const running = swapSend(SEND_1, 1000, {}, SWAP_CONFIRMED_AT);
    harness.api.sparkSend.mockResolvedValue(running);
    const { confirm } = await harness.openSend([running], (asked) => (asked === 1 ? true : NEVER()));
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(await swapOf(harness, [1000])).toBe(REFUSED);
    expect(await harness.claim(JOB, ['leaf-c'])).toBe(REFUSED);
    expect(harness.signerCalls()).toEqual([]);

    // A package for the send is still shown and confirmed like any package, and signed after the yes.
    await harness.packageAfterSwap(packageAfter(1000));
    expect(confirm.mock.calls.map(([prepared]) => prepared)).toEqual([
      expect.objectContaining({ amountSat: 1005, feeSat: 0, swapSats: null }),
    ]);
    expect(signedTransfers(harness)).toEqual([['leaf-p']]);
    // And that yes, given to a package, allows no swap either.
    expect(await swapOf(harness, [1000])).toBe(REFUSED);
    await harness.session.disconnect();
  });

  it.each([
    ['the job session', SESSION],
    ['the job claim', CLAIM],
    ['the job of another send the user has not confirmed', sendJob('s-2')],
  ])('signs none in %s while a swap is confirmed in the job of its send', async (_label, job) => {
    const harness = await startSession();
    await harness.openSwap(swapSend(SEND_1, 1000));
    await harness.openSwap(swapSend(SEND_2, 1000), NEVER);
    expect(await swapOf(harness, [1000], 'leaf-w', job)).toBe(REFUSED);
    expect(harness.signerCalls()).toEqual([]);
    expect(await swapOf(harness, [1000])).toBe('signed');
    await harness.session.disconnect();
  });
});

describe('a swap larger than shown', () => {
  it.each([
    ['one sat more', [1001]],
    ['one sat less', [999]],
    ['a second leaf next to the confirmed value', [1000, 1]],
    ['two leaves of the confirmed value', [1000, 1000]],
    ['the next larger leaf', [1024]],
    ['a large leaf', [65_536]],
    ['the whole cap', [1_000_000]],
    ['more than the cap', [1_000_001]],
    ['the confirmed total instead of the confirmed swap', [1005]],
  ])('signs no swap that gives away %s', async (_label, values) => {
    const harness = await startSession();
    const { confirm } = await harness.openSwap(swapSend(SEND_1, 1000));
    expect(confirm.mock.calls[0][0]).toMatchObject({ swapSats: 1000 });
    expect(await swapOf(harness, values)).toBe(REFUSED);
    expect(harness.signerCalls()).toEqual([]);
    // A refused swap uses the confirmation not up: the swap of the value shown is still answered, once.
    expect(await swapOf(harness, [1000], 'leaf-x')).toBe('signed');
    expect(signedTransfers(harness)).toEqual([['leaf-x-0']]);
    await harness.session.disconnect();
  });

  it('signs no swap whose leaves are stated with the confirmed value and are worth another one', async () => {
    const harness = await startSession();
    await harness.openSwap(swapSend(SEND_1, 1000));
    // The request names two leaves; the context states one of them, worth the confirmed 1000 sats.
    const leaves = [transferLeaf('leaf-w'), transferLeaf('leaf-big')];
    const one = { purpose: 'swap', leaves: [leafData('leaf-w', 1000)] };
    expect(await harness.transfer(JOB, leaves, {}, one)).toBe(REFUSED);
    // Without any context, and with the context of a claim.
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')], {}, null)).toBe(REFUSED);
    const claim = { purpose: 'claim', leaves: [leafData('leaf-w', 1000)] };
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')], {}, claim)).toBe(REFUSED);
    expect(harness.signerCalls()).toEqual([]);
    expect(await swapOf(harness, [1000])).toBe('signed');
    await harness.session.disconnect();
  });

  it('gives shares only for the refunds of the leaf whose value it checked: no hash of a leaf of another value', async () => {
    const harness = await startSession();
    await harness.openSwap(swapSend(SEND_1, 1000));
    expect(await swapOf(harness, [1000])).toBe('signed');
    const adaptor = { adaptorPublicKey: [2, 1] };
    // The refund of "the same leaf" with another value, which would spend another output.
    expect(await harness.frost(JOB, refundJob('swap', 'leaf-w-0', { value: 65_536, change: adaptor }))).toBe(REFUSED);
    expect(await harness.frost(JOB, frostJob('leaf-w-0', { sighash: SERVER_HASH }))).toBe(REFUSED);
    expect(harness.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    expect(await harness.frost(JOB, refundJob('swap', 'leaf-w-0', { value: 1000, change: adaptor }))).toBe('signed');
    await harness.session.disconnect();
  });

  it('does not ask the user for a swap above the cap, and signs nothing for it', async () => {
    for (const swapSats of [1_000_001, 5_000_000]) {
      const harness = await startSession();
      const { confirm, ended } = await harness.openSwap(swapSend(SEND_1, swapSats));
      expect(ended.error).toMatchObject({ code: 'spark-swap-too-large', swapSats, maxSwapSats: 1_000_000 });
      expect(confirm).not.toHaveBeenCalled();
      expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
      expect(await swapOf(harness, [swapSats])).toBe(REFUSED);
      expect(await swapOf(harness, [1000])).toBe(REFUSED);
      expect(harness.signerCalls()).toEqual([]);
      await harness.session.disconnect();
    }
  });
});

describe('a second swap for one confirmation', () => {
  it('signs one swap per yes: no second one of the same value, of the same leaves or of other leaves', async () => {
    const harness = await startSession();
    await harness.openSwap(swapSend(SEND_1, 1000));
    expect(await swapOf(harness, [1000])).toBe('signed');
    expect(await swapOf(harness, [1000])).toBe(REFUSED);
    expect(await swapOf(harness, [1000], 'leaf-x')).toBe(REFUSED);
    expect(await swapOf(harness, [600, 400], 'leaf-y')).toBe(REFUSED);
    expect(signedTransfers(harness)).toEqual([['leaf-w-0']]);
    await harness.session.disconnect();
  });

  it('signs no second swap when the signer failed the first, or when wallet-api did not take its answer', async () => {
    const failed = await startSession();
    await failed.openSwap(swapSend(SEND_1, 1000));
    failed.signers.sparkSigner.prepareTransfer.mockRejectedValueOnce(new Error('the signer failed'));
    expect(await swapOf(failed, [1000])).toBe('refused: invalid-request');
    expect(await swapOf(failed, [1000], 'leaf-x')).toBe(REFUSED);
    expect(failed.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await failed.session.disconnect();

    const lost = await startSession();
    await lost.openSwap(swapSend(SEND_1, 1000));
    lost.api.sparkAnswerSignRequest.mockRejectedValueOnce(apiError('SparkAnswerTooLarge', 413));
    expect(await swapOf(lost, [1000])).toBe('refused: answer-too-large');
    expect(await swapOf(lost, [1000], 'leaf-x')).toBe(REFUSED);
    expect(lost.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await lost.session.disconnect();
  });

  it('signs no swap after the package of the confirmation: before or after the device signed it', async () => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    const { confirm } = await harness.openSwap(swapSend(SEND_1, 1000));
    expect(await swapOf(harness, [1000])).toBe('signed');
    await harness.packageAfterSwap(packageAfter(1000));
    // The package of the confirmed amount and fee is signed without a second question.
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(signedTransfers(harness)).toEqual([['leaf-w-0'], ['leaf-p']]);
    expect(await swapOf(harness, [1000], 'leaf-x')).toBe(REFUSED);
    expect(await swapOf(harness, [1005], 'leaf-y')).toBe(REFUSED);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(2);
    await harness.session.disconnect();
  });

  it('signs no swap when the swap did not run and the package came anyway: one yes, one swap or none', async () => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    await harness.openSwap(swapSend(SEND_1, 1000));
    // No swap was asked for; the package is there. It is the confirmed payment, so it is signed.
    await harness.packageAfterSwap(packageAfter(1000));
    expect(signedTransfers(harness)).toEqual([['leaf-p']]);
    // The package used the yes up: a swap that comes after it is refused, once and again.
    expect(await swapOf(harness, [1000])).toBe(REFUSED);
    expect(await swapOf(harness, [1000], 'leaf-x')).toBe(REFUSED);
    await harness.session.disconnect();
  });
});

describe('a package after the swap with another amount or fee', () => {
  it.each([
    ['a fee of one sat to the Spark address', { feeSat: 1 }],
    ['a fee of 50 000 sats to the Spark address', { feeSat: 50_000 }],
  ])('signs no package with %s, and does not ask the user a second time', async (_label, shape) => {
    // Every leaf of a transfer to a Spark address goes to the receiver: a fee would be more money for the receiver.
    const harness = await startSession();
    const { confirm, ended } = await harness.openSwap(swapSend(SEND_1, 1000));
    expect(await swapOf(harness, [1000])).toBe('signed');
    await harness.packageAfterSwap(packageAfter(1000, shape));
    expect(ended.error).toMatchObject({ code: 'spark-send-mismatch', mismatch: 'fee' });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
    expect(signedTransfers(harness)).toEqual([['leaf-w-0']]);
    expect(harness.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'policy' }, 'tok');
    const total = 1005 + shape.feeSat;
    expect(await harness.frost(JOB, refundJob('send', 'leaf-p', { value: total }))).toBe(REFUSED);
    expect(await harness.claim(JOB, ['leaf-c'])).toBe(REFUSED);
    await harness.session.disconnect();
  });

  it.each([
    ['a fee one sat higher', { feeSat: 6 }],
    ['a fee one sat lower', { feeSat: 4 }],
    ['no fee', { feeSat: 0 }],
    ['ten times the fee', { feeSat: 50 }],
  ])(
    'signs no package of a Lightning payment with %s, and does not ask the user a second time',
    async (_label, shape) => {
      // An amount-less invoice of 1000 sats with a fee of 5, which the service provider takes.
      const lightning = { ...SEND_1, amountSat: 1000, receiverPublicKey: SSP };
      const harness = await startSession();
      const { confirm, ended } = await harness.openSwap(asLightning(swapSend({ ...lightning, feeSat: 5 }, 1000)));
      expect(await swapOf(harness, [1000])).toBe('signed');
      await harness.packageAfterSwap(asLightning(packageAfter(1000, { ...lightning, ...shape })));
      expect(ended.error).toMatchObject({
        code: 'spark-swap-changed',
        confirmedAmountSat: 1000,
        confirmedFeeSat: 5,
        amountSat: 1000,
        feeSat: shape.feeSat,
      });
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
      expect(signedTransfers(harness)).toEqual([['leaf-w-0']]);
      expect(harness.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'policy' }, 'tok');
      // Nothing of the send is signed any more: not the refunds of that package, not a claim, not another swap.
      const total = 1000 + shape.feeSat;
      const paymentHash = decodeBolt11(BOLT11_DONATION).paymentHash;
      expect(await harness.frost(JOB, refundJob('send', 'leaf-p', { value: total, paymentHash }))).toBe(REFUSED);
      expect(await harness.claim(JOB, ['leaf-c'])).toBe(REFUSED);
      expect(await swapOf(harness, [1000], 'leaf-x')).toBe(REFUSED);
      await harness.session.disconnect();
    },
  );

  it.each([
    ['a higher amount', 1006],
    ['a lower amount', 1004],
    ['the value of the swap as its amount', 1000],
  ])('signs no package with %s', async (_label, amountSat) => {
    const harness = await startSession();
    const { confirm, ended } = await harness.openSwap(swapSend(SEND_1, 1000));
    expect(await swapOf(harness, [1000])).toBe('signed');
    await harness.packageAfterSwap(packageAfter(1000, { amountSat }));
    expect(ended.error).toMatchObject({ code: 'spark-send-mismatch', mismatch: 'amount' });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
    expect(signedTransfers(harness)).toEqual([['leaf-w-0']]);
    await harness.session.disconnect();
  });

  it('signs no package to another receiver, and none whose leaves are worth another total', async () => {
    const stranger = Array.from(secp256k1.getPublicKey(randomBytes(32), true));
    const worthMore = { purpose: 'send', leaves: [leafData('leaf-p', 2005)] };
    const cases: [WalletSparkSend, Record<string, unknown>][] = [
      [packageAfter(1000, { receiverPublicKey: stranger }), { code: 'spark-send-mismatch', mismatch: 'receiver' }],
      [packageAfter(1000, { receiverPublicKey: SSP }), { code: 'spark-send-mismatch', mismatch: 'receiver' }],
      [packageAfter(1000, {}, { signContext: worthMore }), { code: 'spark-sighash-mismatch', mismatch: 'value' }],
      [packageAfter(1000, {}, { signContext: null }), { code: 'spark-sighash-mismatch', mismatch: 'context' }],
    ];
    for (const [row, error] of cases) {
      const harness = await startSession();
      const { confirm, ended } = await harness.openSwap(swapSend(SEND_1, 1000));
      expect(await swapOf(harness, [1000])).toBe('signed');
      await harness.packageAfterSwap(row);
      expect(ended.error).toMatchObject(error);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(signedTransfers(harness)).toEqual([['leaf-w-0']]);
      await harness.session.disconnect();
    }
  });

  it('signs the package of exactly the confirmed amount and fee, once, and the refunds the device built for it', async () => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    const { confirm, ended } = await harness.openSwap(swapSend(SEND_1, 1000));
    expect(await swapOf(harness, [1000])).toBe('signed');
    await harness.packageAfterSwap(packageAfter(1000));
    expect(ended).toEqual({});
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkSignSend).toHaveBeenCalledTimes(1);
    expect(await harness.frost(JOB, refundJob('send', 'leaf-p', { value: 1005 }))).toBe('signed');
    // A refund of the package's leaf to the service provider, or over bytes of the server, is none of them.
    expect(await harness.frost(JOB, refundJob('swap', 'leaf-p', { value: 1005 }))).toBe(REFUSED);
    expect(await harness.frost(JOB, frostJob('leaf-p', { sighash: SERVER_HASH }))).toBe(REFUSED);
    await harness.session.disconnect();
  });
});

describe('the confirmation replayed', () => {
  it('tells wallet-api once per yes, also when the swap, the claim and the package follow', async () => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    await harness.openSwap(swapSend(SEND_1, 1000));
    expect(await swapOf(harness, [1000])).toBe('signed');
    expect(await harness.claim(JOB, ['leaf-c'])).toBe('signed');
    await harness.packageAfterSwap(packageAfter(1000));
    expect(harness.api.sparkSignSend).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkConfirmSend.mock.calls).toEqual([['s-1', {}, 'tok']]);
    await harness.session.disconnect();
  });

  it('takes a swap that is offered again as a new question: the yes before covers no second swap', async () => {
    const harness = await startSession();
    const answers: ((decision: boolean) => void)[] = [];
    const { confirm } = await harness.openSwap(
      swapSend(SEND_1, 1000),
      () => new Promise((resolve) => answers.push(resolve)),
    );
    answers[0](true);
    expect(await swapOf(harness, [1000])).toBe('signed');
    expect(confirm).toHaveBeenCalledTimes(1);

    // The server shows the same send as waiting for the confirmation of its swap again.
    await harness.packageAfterSwap(swapSend(SEND_1, 1000));
    expect(confirm).toHaveBeenCalledTimes(2);
    // While that question is open the send is unbound: no swap, no claim, no share.
    expect(await swapOf(harness, [1000], 'leaf-x')).toBe(REFUSED);
    expect(await harness.claim(JOB, ['leaf-c'])).toBe(REFUSED);
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(1);
    expect(signedTransfers(harness)).toEqual([['leaf-w-0']]);

    // Only a second yes of the user allows a second swap, and again only one.
    answers[1](true);
    expect(await swapOf(harness, [1000], 'leaf-y')).toBe('signed');
    expect(await swapOf(harness, [1000], 'leaf-z')).toBe(REFUSED);
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(2);
    expect(signedTransfers(harness)).toEqual([['leaf-w-0'], ['leaf-y-0']]);
    await harness.session.disconnect();
  });

  it('does not take the answer of the confirm route as a confirmation of a larger swap', async () => {
    const harness = await startSession();
    const answers: ((decision: boolean) => void)[] = [];
    const first = swapSend(SEND_1, 1000);
    harness.api.sparkCreateSend.mockResolvedValueOnce(first);
    // The route answers the send with a swap of another value, "confirmed".
    harness.api.sparkConfirmSend.mockResolvedValue(swapSend(SEND_1, 65_536, {}, SWAP_CONFIRMED_AT));
    harness.api.sparkSend.mockResolvedValue(swapSend(SEND_1, 65_536, {}, SWAP_CONFIRMED_AT));
    const confirm = jest.fn((_prepared: unknown) => new Promise<boolean>((resolve) => answers.push(resolve)));
    void harness.session
      .send({ destination: first.destination, amountSats: 1005, clientRequestId: SEND_1.clientRequestId }, confirm)
      .catch(() => undefined);
    await flush();
    answers[0](true);
    await flush();
    expect(confirm).toHaveBeenCalledTimes(1);
    // The device signs what it showed: 1000 sats, not what the server says was confirmed.
    expect(await swapOf(harness, [65_536])).toBe(REFUSED);
    expect(await swapOf(harness, [1000], 'leaf-x')).toBe('signed');
    await harness.session.disconnect();
  });

  it('asks the user anew when the same payment intent is answered as a swap to confirm after it was confirmed', async () => {
    const harness = await startSession();
    await harness.openSwap(swapSend(SEND_1, 1000));
    expect(await swapOf(harness, [1000])).toBe('signed');
    // The app repeats the intent (same request id); the server answers the send as unconfirmed, with a larger swap.
    const { confirm } = await harness.openSwap(swapSend(SEND_1, 4096), NEVER);
    expect(confirm.mock.calls.map(([prepared]) => prepared)).toEqual([
      expect.objectContaining({ swapSats: 4096, amountSat: 1005, feeSat: 0 }),
    ]);
    // The yes of the first call is gone with the new question.
    expect(await swapOf(harness, [4096], 'leaf-x')).toBe(REFUSED);
    expect(await swapOf(harness, [1000], 'leaf-y')).toBe(REFUSED);
    expect(signedTransfers(harness)).toEqual([['leaf-w-0']]);
    await harness.session.disconnect();
  });

  it('signs nothing of a confirmed swap after a reload: a new session knows no confirmation', async () => {
    const first = await startSession();
    await first.openSwap(swapSend(SEND_1, 1000));
    await first.session.disconnect();

    // The page is loaded again: a new session object, the same wallet, the same server.
    const second = await startSession();
    expect(await swapOf(second, [1000])).toBe(REFUSED);
    expect(second.signerCalls()).toEqual([]);
    await second.session.disconnect();

    const control = await startSession();
    await control.openSwap(swapSend(SEND_1, 1000));
    expect(await swapOf(control, [1000])).toBe('signed');
    await control.session.disconnect();
  });
});

/**
 * The same with the signer of the real SDK 0.28.3 behind the policy and a leaf of the SDK's own vectors: what the
 * device hands out for a swap is a real transfer package and real FROST shares, and only for the swap the user saw.
 */
describe('with the signer of the real SDK 0.28.3', () => {
  type NodeSdk = {
    defaultExternalSigners(mnemonic: string, passphrase: null, network: string, account: number): never;
  };
  let sdk: NodeSdk;

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined); // the SDK announces its storage on load
    sdk = (await import('@breeztech/breez-sdk-spark/nodejs')) as unknown as NodeSdk;
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  /** A leaf of 54 321 sats as the SDK built it. */
  const VECTOR = fixture.vectors[2];
  const LEAF = '019a0000-0000-7000-8000-00000000dddd';
  const OTHER_LEAF = '019a0000-0000-7000-8000-00000000eeee';

  const sdkLeaf = (leafId: string) => ({
    leafId,
    nodeTx: VECTOR.nodeTx,
    ...(VECTOR.directTx === null ? {} : { directTx: VECTOR.directTx }),
    refundSequence: VECTOR.oldSequence,
    verifyingKey: VECTOR.verifyingKey,
  });

  const swapRequest = (harness: Harness, leafId: string, transferId: string) =>
    harness.ask(
      JOB,
      'prepareTransfer',
      [
        {
          transferId,
          receiverPublicKey: SSP,
          leaves: [transferLeaf(leafId)],
          operatorRecipients: OPERATOR_RECIPIENTS,
          threshold: OPERATOR_THRESHOLD,
        },
      ],
      { purpose: 'swap', leaves: [sdkLeaf(leafId)] },
    );

  it('hands out one transfer package for the swap of the confirmed value, and none for another', async () => {
    const harness = await startSession({ session: { loader: new SparkSdkLoader(async () => sdk as never) } });
    expect(VECTOR.value).toBe(54_321);
    await harness.openSwap(swapSend(SEND_1, 54_321));
    const before = harness.api.sparkAnswerSignRequest.mock.calls.length;

    expect(await swapRequest(harness, LEAF, '01a26576-a3f9-7f03-8dc2-a1264c16eee1')).toBe('signed');
    expect(harness.api.sparkAnswerSignRequest).toHaveBeenCalledTimes(before + 1);
    expect(await swapRequest(harness, OTHER_LEAF, '01a26576-a3f9-7f03-8dc2-a1264c16eee2')).toBe(REFUSED);
    // No share over bytes of the server for the swapped leaf.
    const forged = frostJob(LEAF, { sighash: SERVER_HASH, verifyingKey: bytes(VECTOR.verifyingKey) });
    expect(await harness.frost(JOB, forged)).toBe(REFUSED);
    expect(harness.api.sparkAnswerSignRequest).toHaveBeenCalledTimes(before + 1);
    await harness.session.disconnect();
  });

  it('hands out none for a swap of that leaf when the user confirmed a swap of another value, or a package', async () => {
    const smaller = await startSession({ session: { loader: new SparkSdkLoader(async () => sdk as never) } });
    await smaller.openSwap(swapSend(SEND_1, 54_320));
    const before = smaller.api.sparkAnswerSignRequest.mock.calls.length;
    expect(await swapRequest(smaller, LEAF, '01a26576-a3f9-7f03-8dc2-a1264c16eee3')).toBe(REFUSED);
    expect(smaller.api.sparkAnswerSignRequest).toHaveBeenCalledTimes(before);
    await smaller.session.disconnect();

    const control = await startSession({ session: { loader: new SparkSdkLoader(async () => sdk as never) } });
    await control.openSwap(swapSend(SEND_1, 54_321));
    expect(await swapRequest(control, LEAF, '01a26576-a3f9-7f03-8dc2-a1264c16eee4')).toBe('signed');
    await control.session.disconnect();
  });
});
