/**
 * THE FROST RULE (README of this package, section "FROST rule"):
 *
 *   The device gives a FROST share (`signFrost`) only for a hash it computed itself in the same job, and never in the
 *   job `session`. It builds the refunds of the leaves of a job from the sign context of the request that names them
 *   and from data it checked itself, and signs each of their hashes once.
 *
 * The first part runs the real `SparkDeviceSession` with its policy and rule; wallet-api and the SDK's signer are
 * fakes. The second part is the rule and the functions on their own.
 */
import {
  checkSparkSendValue,
  checkSparkSwapValue,
  decideSignRequest,
  SPARK_MAX_JOB_SIGHASHES,
  SPARK_MAX_SIGHASH_JOBS,
  SPARK_SWAP_MAX_SATS,
  sparkExpectedSighashes,
  sparkKeyScript,
  SparkSighashError,
  SparkSighashRule,
} from '../../index';
import type { SparkExpectedSighash, SparkSignContext } from '../../index';
import {
  apiError,
  claimLeaf,
  claimRequest,
  contextOf,
  frostJob,
  katKeys,
  leafData,
  madeUpKey,
  ownLeafKey,
  signContext,
  transferLeaf,
} from './fake-signers';
import { invoiceOf, paymentHashField } from './bolt11-vectors';
import {
  CLAIM,
  flush,
  preparedSend,
  receiveJob,
  refundJob,
  REFUSED,
  SEND_1,
  SEND_2,
  sendJob,
  SESSION,
  signRequest,
  SSP,
  startSession,
  swapSend,
  TRANSFER,
  useFakeClock,
} from './session-harness';
import { typedSends } from './typed-sends';

// These tests send to a destination the user typed (typed-sends.ts).
typedSends();

useFakeClock();

type Harness = Awaited<ReturnType<typeof startSession>>;

const JOB = sendJob('s-1');
const OTHER_TRANSFER = '01a26576-a3f9-7f03-8dc2-a1264c16aaae';
/** The three refunds of a leaf. */
const VARIANTS = ['cpfp', 'direct', 'directFromCpfp'] as const;
/** The refund of a package's leaf, worth the 1005 sats of the send, to the confirmed receiver. */
const packageRefund = (leafId: string, options: Parameters<typeof refundJob>[2] = {}) =>
  refundJob('send', leafId, { value: 1005, ...options });

/** Every hash the fake signer gave a FROST share for, as `leaf:hex`. */
function signedHashes(harness: Harness): string[] {
  return harness.signers.sparkSigner.signFrost.mock.calls.flatMap(([jobs]) =>
    (jobs as { derivation: { leafId: { id: string } }; sighash: number[] }[]).map(
      (job) => `${job.derivation.leafId.id}:${Buffer.from(job.sighash).toString('hex')}`,
    ),
  );
}

/** A session with a send the user confirmed and the device signed: its package gives `leaf-p` away. */
async function confirmedSend(): Promise<Harness> {
  const harness = await startSession();
  harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
  await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
  expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
  return harness;
}

/**
 * A session with a send of 1005 sats that needs a leaf swap of `swapSats`: the user confirmed it with that swap, and
 * the device waits for the swap and the package.
 */
async function confirmedSwap(swapSats = 1000): Promise<Harness> {
  const harness = await startSession();
  await harness.openSwap(swapSend(SEND_1, swapSats));
  expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(1);
  return harness;
}

describe('FROST rule: a claim', () => {
  it('signs the three refunds that pay the wallet own key of each leaf, each once, and no other hash', async () => {
    const harness = await startSession();
    expect(await harness.claim(CLAIM, ['leaf-a', 'leaf-b'])).toBe('signed');
    // The device asked its signer for its own key of each leaf: the refunds pay that key.
    expect(harness.signers.sparkSigner.getPublicKeyForLeaf.mock.calls.map(([leaf]) => leaf)).toEqual([
      { id: 'leaf-a' },
      { id: 'leaf-b' },
    ]);

    // As the SDK asks: all refunds of all leaves in one call.
    const jobs = ['leaf-a', 'leaf-b'].flatMap((leaf) =>
      VARIANTS.map((variant) => refundJob('claim', leaf, { variant })),
    );
    expect(await harness.frost(CLAIM, ...jobs)).toBe('signed');
    expect(signedHashes(harness)).toHaveLength(6);
    expect(new Set(signedHashes(harness)).size).toBe(6);

    // Each hash once: the same job again is refused, alone and next to nothing else.
    for (const job of jobs) expect(await harness.frost(CLAIM, job)).toBe(REFUSED);
    expect(signedHashes(harness)).toHaveLength(6);
    await harness.session.disconnect();
  });

  it('signs no refund that pays another key, and no hash a server chose', async () => {
    const harness = await startSession();
    expect(await harness.claim(CLAIM, ['leaf-a'])).toBe('signed');
    const stranger = madeUpKey('the server');
    // The refund of the same leaf, built as the SDK builds it, to the server's key: to a key the user never saw.
    for (const variant of VARIANTS) {
      expect(await harness.frost(CLAIM, refundJob('claim', 'leaf-a', { variant, receiver: stranger }))).toBe(REFUSED);
    }
    // 32 bytes of the server's choice, and the hash of a refund of another leaf under this leaf's key.
    expect(await harness.frost(CLAIM, frostJob('leaf-a', { sighash: Array(32).fill(7) }))).toBe(REFUSED);
    const borrowed = refundJob('claim', 'leaf-b');
    expect(await harness.frost(CLAIM, { ...refundJob('claim', 'leaf-a'), sighash: borrowed.sighash })).toBe(REFUSED);
    // One job that is not expected refuses the whole call, wherever it stands.
    const good = refundJob('claim', 'leaf-a');
    const bad = refundJob('claim', 'leaf-a', { receiver: stranger });
    expect(await harness.frost(CLAIM, good, bad)).toBe(REFUSED);
    expect(await harness.frost(CLAIM, bad, good)).toBe(REFUSED);
    // The same job twice in one call would be two shares for one hash.
    expect(await harness.frost(CLAIM, good, good)).toBe(REFUSED);
    expect(signedHashes(harness)).toEqual([]);
    // None of that used the hash up.
    expect(await harness.frost(CLAIM, good)).toBe('signed');
    await harness.session.disconnect();
  });

  it('ties a hash to the leaf, to its verifying key and to no adaptor', async () => {
    const harness = await startSession();
    expect(await harness.claim(CLAIM, ['leaf-a', 'leaf-b'])).toBe('signed');
    const job = refundJob('claim', 'leaf-a');
    const other = refundJob('claim', 'leaf-b');
    // The hash of leaf-a signed with the key of leaf-b, and with another verifying key.
    expect(await harness.frost(CLAIM, { ...job, derivation: other.derivation })).toBe(REFUSED);
    expect(await harness.frost(CLAIM, { ...job, verifyingKey: other.verifyingKey })).toBe(REFUSED);
    // A claim is no leaf swap: no adaptor. `null` is no adaptor.
    expect(await harness.frost(CLAIM, { ...job, adaptorPublicKey: [2, 1] })).toBe(REFUSED);
    expect(await harness.frost(CLAIM, { ...job, adaptorPublicKey: [] })).toBe(REFUSED);
    expect(signedHashes(harness)).toEqual([]);
    expect(await harness.frost(CLAIM, { ...job, adaptorPublicKey: null })).toBe('signed');
    await harness.session.disconnect();
  });

  it('counts a hash only in the job its claim was prepared in, and never in the job session', async () => {
    const harness = await confirmedSend();
    expect(await harness.claim(CLAIM, ['leaf-a'])).toBe('signed');
    expect(await harness.claim(JOB, ['leaf-s'], OTHER_TRANSFER)).toBe('signed');
    for (const job of [SESSION, JOB, sendJob('s-9'), receiveJob('r-1')]) {
      expect(await harness.frost(job, refundJob('claim', 'leaf-a'))).toBe(REFUSED);
    }
    for (const job of [SESSION, CLAIM]) {
      expect(await harness.frost(job, refundJob('claim', 'leaf-s'))).toBe(REFUSED);
    }
    expect(await harness.frost(SESSION)).toBe(REFUSED);
    expect(signedHashes(harness)).toEqual([]);
    expect(await harness.frost(CLAIM, refundJob('claim', 'leaf-a'))).toBe('signed');
    expect(await harness.frost(JOB, refundJob('claim', 'leaf-s'))).toBe('signed');
    await harness.session.disconnect();
  });

  it.each([
    ['no sign context', null],
    ['a context for another purpose', signContext('swap', ['leaf-a'])],
    ['a context that names another leaf', signContext('claim', ['leaf-b'])],
    ['a context that names one leaf more', signContext('claim', ['leaf-a', 'leaf-b'])],
    ['a context with an unknown field', { ...signContext('claim', ['leaf-a']), note: 1 }],
    [
      'a context whose node transaction is no transaction',
      { purpose: 'claim', leaves: [leafData('leaf-a', 1000, { nodeTx: 'abcd' })] },
    ],
    [
      'a context whose node transaction pays another script than the one of the verifying key',
      { purpose: 'claim', leaves: [leafData('leaf-a', 1000, { verifyingKey: madeUpKey('another verifying key') })] },
    ],
    [
      'a context whose direct transaction is the one of another leaf',
      { purpose: 'claim', leaves: [leafData('leaf-a', 1000, { directTx: leafData('leaf-b').directTx })] },
    ],
    [
      'a context whose timelock has no room left',
      { purpose: 'claim', leaves: [leafData('leaf-a', 1000, { refundSequence: 65500 })] },
    ],
  ])('prepares no claim with %s: the signer is not asked', async (_label, context) => {
    const harness = await startSession();
    expect(await harness.claim(CLAIM, ['leaf-a'], TRANSFER, {}, context)).toBe(REFUSED);
    expect(harness.signers.sparkSigner.prepareClaim).not.toHaveBeenCalled();
    expect(await harness.frost(CLAIM, refundJob('claim', 'leaf-a'))).toBe(REFUSED);
    expect(signedHashes(harness)).toEqual([]);
    await harness.session.disconnect();
  });

  it('prepares no claim when its signer does not answer the own key of a leaf', async () => {
    const harness = await startSession();
    const { getPublicKeyForLeaf } = harness.signers.sparkSigner;
    for (const answer of [null, {}, { bytes: 'key' }, { bytes: [2, 3] }]) {
      getPublicKeyForLeaf.mockResolvedValueOnce(answer);
      expect(await harness.claim(CLAIM, ['leaf-a'])).toBe(REFUSED);
    }
    getPublicKeyForLeaf.mockRejectedValueOnce(new Error('the signer failed'));
    expect(await harness.claim(CLAIM, ['leaf-a'])).toBe(REFUSED);
    expect(harness.signers.sparkSigner.prepareClaim).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('ends without an answer when the signer is closed while the device asks it for the keys of a claim', async () => {
    const harness = await startSession();
    let answer!: (key: unknown) => void;
    harness.signers.sparkSigner.getPublicKeyForLeaf.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const request = signRequest({
      method: 'prepareClaim',
      request: {
        args: [claimRequest(TRANSFER, { leaves: [claimLeaf('leaf-a'), claimLeaf('leaf-b')] })],
        context: signContext('claim', ['leaf-a', 'leaf-b']),
      },
    });
    void harness.deliver([request]).catch(() => undefined);
    await flush();
    // The session ends while the signer works on the first key: the second one is asked of a closed signer.
    await harness.session.disconnect();
    answer({ bytes: Array.from(Buffer.from(ownLeafKey('leaf-a'), 'hex')) });
    await flush();
    expect(harness.api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    expect(harness.signers.sparkSigner.prepareClaim).not.toHaveBeenCalled();
  });

  it('asks its signer for no key when a claim names more leaves than a context can', async () => {
    const harness = await startSession();
    const leaves = Array.from({ length: 49 }, (_, index) => `leaf-${index}`);
    expect(await harness.claim(CLAIM, leaves, TRANSFER, {}, signContext('claim', leaves.slice(0, 48)))).toBe(REFUSED);
    expect(harness.signers.sparkSigner.getPublicKeyForLeaf).not.toHaveBeenCalled();
    expect(await harness.claim(CLAIM, leaves.slice(0, 48))).toBe('signed');
    await harness.session.disconnect();
  });

  it('expects nothing from a claim its signer failed, and takes back what a 413 did not deliver', async () => {
    const harness = await startSession();
    harness.signers.sparkSigner.prepareClaim.mockRejectedValueOnce(new Error('the signer failed'));
    expect(await harness.claim(CLAIM, ['leaf-a'])).toBe('refused: invalid-request');
    expect(await harness.frost(CLAIM, refundJob('claim', 'leaf-a'))).toBe(REFUSED);
    harness.api.sparkAnswerSignRequest.mockRejectedValueOnce(apiError('SparkAnswerTooLarge', 413));
    expect(await harness.claim(CLAIM, ['leaf-b'], OTHER_TRANSFER)).toBe('refused: answer-too-large');
    expect(await harness.frost(CLAIM, refundJob('claim', 'leaf-b'))).toBe(REFUSED);
    expect(signedHashes(harness)).toEqual([]);
    // Prepared again and delivered: now the hashes are expected.
    expect(await harness.claim(CLAIM, ['leaf-a'])).toBe('signed');
    expect(await harness.frost(CLAIM, refundJob('claim', 'leaf-a'))).toBe('signed');
    await harness.session.disconnect();
  });

  it('forgets the hashes of sign requests with the signer and with the announced session', async () => {
    const harness = await startSession();
    expect(await harness.claim(CLAIM, ['leaf-a'])).toBe('signed');
    await harness.failRound();
    expect(await harness.frost(CLAIM, refundJob('claim', 'leaf-a'))).toBe(REFUSED);
    expect(await harness.claim(CLAIM, ['leaf-a'])).toBe('signed');
    harness.env.show(false);
    await harness.idle();
    harness.env.show(true);
    expect(await harness.frost(CLAIM, refundJob('claim', 'leaf-a'))).toBe(REFUSED);
    expect(signedHashes(harness)).toEqual([]);
    await harness.session.disconnect();
  });
});

describe('FROST rule: the package of a send the user confirmed', () => {
  it('signs the refunds of the package that pay the confirmed receiver, once the device has signed the package', async () => {
    const harness = await startSession();
    harness.signers.sparkSigner.prepareTransfer.mockReturnValueOnce(new Promise(() => undefined));
    // The user said yes; the signer still works on the package: nothing of it is expected yet.
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
    expect(await harness.frost(JOB, packageRefund('leaf-p'))).toBe(REFUSED);
    await harness.session.disconnect();

    const signed = await confirmedSend();
    for (const variant of VARIANTS) {
      expect(await signed.frost(JOB, packageRefund('leaf-p', { variant }))).toBe('signed');
      expect(await signed.frost(JOB, packageRefund('leaf-p', { variant }))).toBe(REFUSED);
    }
    expect(signedHashes(signed)).toHaveLength(3);
    await signed.session.disconnect();
  });

  it('signs no refund of the package that pays another key, also not the service provider', async () => {
    const harness = await confirmedSend();
    const others = [madeUpKey('the server'), ownLeafKey('leaf-p')];
    for (const receiver of others) {
      expect(await harness.frost(JOB, packageRefund('leaf-p', { receiver }))).toBe(REFUSED);
    }
    expect(await harness.frost(JOB, refundJob('swap', 'leaf-p', { value: 1005 }))).toBe(REFUSED);
    // A package is no leaf swap: no adaptor.
    expect(await harness.frost(JOB, packageRefund('leaf-p', { change: { adaptorPublicKey: [2] } }))).toBe(REFUSED);
    // Not in the job claim, not in another send, not in the job session.
    for (const job of [CLAIM, sendJob('s-2'), SESSION]) {
      expect(await harness.frost(job, packageRefund('leaf-p'))).toBe(REFUSED);
    }
    expect(signedHashes(harness)).toEqual([]);
    await harness.session.disconnect();
  });

  it('keeps the hashes of a signed package when the session is announced again, and after a 410 on its signature', async () => {
    const harness = await confirmedSend();
    await harness.failRound();
    // The user's confirmation stands; the hashes of the package came from it, not from a sign request.
    expect(await harness.frost(JOB, packageRefund('leaf-p'))).toBe('signed');
    await harness.session.disconnect();

    const expired = await startSession();
    expired.api.sparkSignSend.mockRejectedValue(apiError('SparkRequestExpired', 410));
    await expired.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
    expect(expired.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    // wallet-api may hold the package: it is followed like a lost answer, and its refunds are those the device built.
    expect(expired.api.sparkRenewSend).not.toHaveBeenCalled();
    expect(await expired.frost(JOB, packageRefund('leaf-p'))).toBe('signed');
    await expired.session.disconnect();
  });
});

describe('FROST rule: the hashes of a package end with its confirmation', () => {
  /** The same send again, as wallet-api answers it when it shows it as prepared: with another package. */
  const again = () => [preparedSend({ ...SEND_1, transferId: 't2' }, [transferLeaf('leaf-q')])];

  it('declines no signed send and signs no hash of another package of it; the same intent is not signed again', async () => {
    const harness = await confirmedSend();
    // A send this device signed a package of is never declined: it keeps its binding, so the refunds of its package
    // are still answered, and it may complete.
    await expect(harness.session.declineSend('s-1')).rejects.toMatchObject({ code: 'spark-send-signed' });
    expect(harness.api.sparkRefuseSend).not.toHaveBeenCalled();
    // The app sends the same intent again; the server would answer the send as prepared, with another package. The
    // device signed a package of this intent before, so it signs nothing for it any more (A1).
    await harness.openSend(again(), () => true);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(await harness.frost(JOB, packageRefund('leaf-p'))).toBe('signed');
    expect(await harness.frost(JOB, packageRefund('leaf-q'))).toBe(REFUSED);
    await harness.session.disconnect();
  });

  it('signs no hash of a package of the session before a disconnect; the same intent is not signed again', async () => {
    const harness = await confirmedSend();
    await harness.reconnect(katKeys());
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    await harness.openSend(again(), () => true);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(await harness.frost(JOB, packageRefund('leaf-p'))).toBe(REFUSED);
    expect(await harness.frost(JOB, packageRefund('leaf-q'))).toBe(REFUSED);
    await harness.session.disconnect();
  });
});

describe('FROST rule: what a package must be before the device signs it', () => {
  const refused = async (row: ReturnType<typeof preparedSend>, mismatch: string) => {
    const harness = await startSession();
    const { confirm, ended } = await harness.openSend([row], () => true);
    expect(ended.error).toMatchObject({ code: 'spark-sighash-mismatch', mismatch });
    // The user is not asked for a package the device will not sign, and the send is closed.
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signerCalls()).toEqual([]);
    expect(harness.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'policy' }, 'tok');
    await harness.session.disconnect();
  };
  const row = (change: Record<string, unknown>, leaves: unknown[] = [transferLeaf('leaf-p')]) =>
    preparedSend(SEND_1, leaves, change);

  it('signs no package without a sign context, or with one it cannot read', async () => {
    await refused(row({ signContext: undefined }), 'context');
    await refused(row({ signContext: null }), 'context');
    await refused(row({ signContext: { ...signContext('send', ['leaf-p'], 1005), extra: true } }), 'context');
    await refused(row({ signContext: signContext('swap', ['leaf-p'], 1005) }), 'purpose');
  });

  it('signs no package whose context does not name exactly its leaves', async () => {
    await refused(row({ signContext: signContext('send', ['leaf-other'], 1005) }), 'leaves');
    await refused(row({ signContext: signContext('send', ['leaf-p', 'leaf-more'], 1005) }), 'leaves');
    const two = [transferLeaf('leaf-p'), transferLeaf('leaf-q')];
    await refused(row({ signContext: signContext('send', ['leaf-p'], 1005) }, two), 'leaves');
    // A leaf of the package that names no key, and the same leaf twice.
    await refused(row({ signContext: signContext('send', ['leaf-p'], 1005) }, [transferLeaf('leaf-p'), {}]), 'leaves');
    const twice = [transferLeaf('leaf-p'), transferLeaf('leaf-p')];
    await refused(row({ signContext: signContext('send', ['leaf-p'], 1005) }, twice), 'leaves');
  });

  it('signs no package whose leaf is held under the key of another leaf: the key tweak goes to the node it names', async () => {
    // The device checks the value and the refunds of the leaf `key-p`, while the signer gives the leaf `node-p` away.
    const context = signContext('send', ['key-p'], 1005);
    await refused(row({ signContext: context }, [transferLeaf('node-p', 'key-p')]), 'leaf-key');
    // Also next to an honest leaf, and for a leaf that names no node at all.
    const pair = { purpose: 'send', leaves: [leafData('leaf-0', 1000), leafData('key-1', 5)] };
    await refused(row({ signContext: pair }, [transferLeaf('leaf-0'), transferLeaf('node-1', 'key-1')]), 'leaf-key');
    const bare = { signingKey: { derivedFrom: { id: 'key-p' } } };
    await refused(row({ signContext: context }, [bare]), 'leaf-key');
  });

  it.each([
    ['one sat more than the confirmed amount and fee', [1006]],
    ['one sat less', [1004]],
    ['twice the value', [2010]],
    ['two leaves that are worth more together', [1000, 6]],
    ['two leaves that are worth less together', [1000, 4]],
  ])('signs no package whose leaves are worth %s', async (_label, values) => {
    const ids = values.map((_, index) => `leaf-${index}`);
    const context = { purpose: 'send', leaves: ids.map((id, index) => leafData(id, values[index])) };
    await refused(
      row(
        { signContext: context },
        ids.map((id) => transferLeaf(id)),
      ),
      'value',
    );
  });

  it('signs a package of several leaves that are worth the confirmed amount and fee together', async () => {
    const harness = await startSession();
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    const context = {
      purpose: 'send',
      leaves: [leafData('leaf-0', 1000), leafData('leaf-1', 4), leafData('leaf-2', 1)],
    };
    const leaves = ['leaf-0', 'leaf-1', 'leaf-2'].map((id) => transferLeaf(id));
    await harness.openSend([preparedSend(SEND_1, leaves, { signContext: context })], () => true);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(await harness.frost(JOB, refundJob('send', 'leaf-1', { value: 4 }))).toBe('signed');
    await harness.session.disconnect();
  });

  it('pays no invoice whose payment hash it cannot read beyond doubt: it could build no refund for it', async () => {
    const harness = await startSession();
    // An invoice with two payment hashes, as the user pasted it; the server prepares a send to it.
    const invoice = invoiceOf('lnbc10u', paymentHashField('ab'.repeat(32)), paymentHashField('cd'.repeat(32)));
    const prepared = preparedSend({ ...SEND_1, amountSat: 1000, feeSat: 5, receiverPublicKey: SSP }, [
      transferLeaf('leaf-p'),
    ]);
    const target = { type: 'lightning', bolt11: invoice };
    harness.api.sparkCreateSend.mockResolvedValueOnce({
      ...prepared,
      destination: invoice,
      kind: 'bolt11',
      target,
      package: { ...(prepared.package as object), target },
    });
    const confirm = jest.fn(() => true);
    const error = await harness.session
      .send({ destination: invoice, clientRequestId: SEND_1.clientRequestId }, confirm)
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'spark-send-mismatch', mismatch: 'payment-hash' });
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });

  it('signs no package whose leaf data is no data of a leaf', async () => {
    const leaf = (change: Record<string, unknown>) => ({ purpose: 'send', leaves: [leafData('leaf-p', 1005, change)] });
    await refused(row({ signContext: leaf({ nodeTx: '00' }) }), 'transaction');
    await refused(row({ signContext: leaf({ verifyingKey: `02${'00'.repeat(32)}` }) }), 'transaction');
    await refused(row({ signContext: leaf({ verifyingKey: madeUpKey('another key') }) }), 'leaf-script');
    await refused(row({ signContext: leaf({ refundSequence: 99 }) }), 'sequence');
  });
});

describe('FROST rule: a leaf swap inside a confirmed send', () => {
  const adaptor = { adaptorPublicKey: [2, 1] };

  it('signs the refunds of the swapped leaves that pay the pinned service provider, the cpfp one also with an adaptor', async () => {
    // The user confirmed a swap of 2000 sats: the two leaves of 1000 the 1005 sats of the send need.
    const harness = await confirmedSwap(2000);
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w'), transferLeaf('leaf-v')])).toBe('signed');
    // As the SDK asks (`submit_swap`): the cpfp refunds with the adaptor, the direct ones without.
    expect(
      await harness.frost(
        JOB,
        refundJob('swap', 'leaf-w', { change: adaptor }),
        refundJob('swap', 'leaf-v', { change: adaptor }),
      ),
    ).toBe('signed');
    expect(await harness.frost(JOB, refundJob('swap', 'leaf-w', { variant: 'direct' }))).toBe('signed');
    // A direct refund never with an adaptor.
    expect(await harness.frost(JOB, refundJob('swap', 'leaf-v', { variant: 'direct', change: adaptor }))).toBe(REFUSED);
    expect(await harness.frost(JOB, refundJob('swap', 'leaf-v', { variant: 'directFromCpfp', change: adaptor }))).toBe(
      REFUSED,
    );
    expect(await harness.frost(JOB, refundJob('swap', 'leaf-v', { variant: 'directFromCpfp' }))).toBe('signed');
    // No refund of a leaf the swap did not name.
    expect(await harness.frost(JOB, refundJob('swap', 'leaf-u'))).toBe(REFUSED);
    // A refund of a swapped leaf to anyone else, also to the receiver of the send.
    expect(await harness.frost(JOB, refundJob('send', 'leaf-w', { variant: 'directFromCpfp' }))).toBe(REFUSED);
    expect(signedHashes(harness)).toHaveLength(4);
    await harness.session.disconnect();
  });

  it('answers no swap whose leaf is held under the key of another leaf, and keeps the swap of the confirmation', async () => {
    // The device would check the value and the refunds of `key-v`, while the signer gives the leaf `node-v` away.
    const harness = await confirmedSwap(2000);
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w'), transferLeaf('node-v', 'key-v')])).toBe(REFUSED);
    expect(await harness.transfer(JOB, [transferLeaf('node-w', 'leaf-w'), transferLeaf('leaf-v')])).toBe(REFUSED);
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(await harness.frost(JOB, refundJob('swap', 'key-v'))).toBe(REFUSED);
    // A refused swap uses the confirmation not up: the honest one is answered.
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w'), transferLeaf('leaf-v')])).toBe('signed');
    await harness.session.disconnect();
  });

  it('answers one swap per confirmation', async () => {
    const harness = await confirmedSwap();
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe('signed');
    expect(await harness.transfer(JOB, [transferLeaf('leaf-x')])).toBe(REFUSED);
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    // The swap of another send is its own.
    await harness.openSwap(swapSend(SEND_2, 1000));
    expect(await harness.transfer(sendJob('s-2'), [transferLeaf('leaf-y')])).toBe('signed');
    await harness.session.disconnect();
  });

  it('answers no swap in a send the user confirmed as a package: its confirmation named no swap', async () => {
    const harness = await confirmedSend();
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    // Only the package of the send was signed.
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('answers no swap of another value than the one the user confirmed', async () => {
    for (const value of [999, 1001, 1004]) {
      const harness = await confirmedSwap(1000);
      const context = { purpose: 'swap', leaves: [leafData('leaf-w', value)] };
      expect(await harness.transfer(JOB, [transferLeaf('leaf-w')], {}, context)).toBe(REFUSED);
      expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
      // The confirmation still has its swap: the one of the confirmed value is answered.
      expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe('signed');
      await harness.session.disconnect();
    }
  });

  it('uses the swap of a confirmation up when the signer fails it, and not when the device refused it', async () => {
    const harness = await confirmedSwap();
    // Refused before the signer: more leaves than the user confirmed. The confirmation still has its swap.
    const tooMany = ['leaf-1', 'leaf-2', 'leaf-3'].map((id) => transferLeaf(id));
    expect(await harness.transfer(JOB, tooMany)).toBe(REFUSED);
    harness.signers.sparkSigner.prepareTransfer.mockRejectedValueOnce(new Error('the signer failed'));
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe('refused: invalid-request');
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    expect(await harness.frost(JOB, refundJob('swap', 'leaf-w'))).toBe(REFUSED);
    await harness.session.disconnect();
  });

  it.each([
    ['in the job session', SESSION],
    ['in the job claim', CLAIM],
    ['in the job of a receive of this device', receiveJob('r-1')],
  ])('answers no swap %s: no job but a confirmed send moves leaves away', async (_label, job) => {
    const harness = await confirmedSwap();
    await harness.openReceive('r-1');
    const before = harness.signers.sparkSigner.prepareTransfer.mock.calls.length;
    expect(await harness.transfer(job, [transferLeaf('leaf-w')])).toBe(REFUSED);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(before);
    await harness.session.disconnect();
  });

  it.each([
    ['no sign context', [transferLeaf('leaf-w')], null],
    ['a context for another purpose', [transferLeaf('leaf-w')], signContext('send', ['leaf-w'])],
    ['a context that names another leaf', [transferLeaf('leaf-w')], signContext('swap', ['leaf-x'])],
    ['a leaf that names no key', [transferLeaf('leaf-w'), { nodeId: { id: 'bare' } }], signContext('swap', ['leaf-w'])],
    ['leaves that are no list', 'leaf-w', signContext('swap', ['leaf-w'])],
  ])('answers no swap with %s', async (_label, leaves, context) => {
    const harness = await confirmedSwap();
    expect(await harness.transfer(JOB, leaves as unknown[], {}, context)).toBe(REFUSED);
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('answers no swap that gives away a leaf the confirmed total does not need', async () => {
    // The send is one of 1005 sats (1000 and a fee of 5); the user confirmed the swap of the value of these leaves.
    const swap = async (values: number[]) => {
      const harness = await confirmedSwap(values.reduce((total, value) => total + value, 0));
      const ids = values.map((_, index) => `leaf-${index}`);
      const context = { purpose: 'swap', leaves: ids.map((id, index) => leafData(id, values[index])) };
      const outcome = await harness.transfer(
        JOB,
        ids.map((id) => transferLeaf(id)),
        {},
        context,
      );
      await harness.session.disconnect();
      return outcome;
    };
    // One leaf is always needed, whatever it is worth (up to the cap).
    expect(await swap([1005])).toBe('signed');
    expect(await swap([4096])).toBe('signed');
    expect(await swap([1])).toBe('signed');
    // Without the smallest leaf the rest does not reach 1005: every leaf is needed.
    expect(await swap([1000, 1000])).toBe('signed');
    expect(await swap([1004, 1])).toBe('signed');
    expect(await swap([500, 300, 204, 1])).toBe('signed');
    // Without the smallest leaf the rest still covers 1005: that leaf is not needed.
    expect(await swap([1005, 1])).toBe(REFUSED);
    expect(await swap([1000, 1000, 1000])).toBe(REFUSED);
    expect(await swap([4096, 512])).toBe(REFUSED);
    expect(await swap([500, 505, 1])).toBe(REFUSED);
  });

  it('answers no swap that gives away more than the cap of a swap', async () => {
    expect(SPARK_SWAP_MAX_SATS).toBe(BigInt(1_000_000));
    const swap = async (value: number) => {
      // A swap above the cap is not even offered to the user: the send ends before, and nothing of it is bound.
      const harness = await startSession();
      const { confirm } = await harness.openSwap(swapSend(SEND_1, value));
      expect(confirm).toHaveBeenCalledTimes(value > 1_000_000 ? 0 : 1);
      const context = { purpose: 'swap', leaves: [leafData('leaf-w', value)] };
      const outcome = await harness.transfer(JOB, [transferLeaf('leaf-w')], {}, context);
      await harness.session.disconnect();
      return outcome;
    };
    expect(await swap(1_000_000)).toBe('signed');
    expect(await swap(1_000_001)).toBe(REFUSED);
    expect(await swap(100_000_000)).toBe(REFUSED);
  });
});

describe('FROST rule: the policy on its own', () => {
  const context = (sighashes?: SparkSignContext['sighashes']): SparkSignContext => ({
    receives: new Map([['r-1', { method: 'bolt11' }]]),
    sends: new Set(['s-1']),
    confirmedSend: () => true,
    sighashes,
  });
  const jobs = [frostJob('leaf-a')];
  const decide = (
    job: { job: string; jobRef: string | null },
    sighashes?: SparkSignContext['sighashes'],
    list = jobs,
  ) => decideSignRequest({ ...job, signer: 'spark', method: 'signFrost', args: [list] }, context(sighashes));
  const refuse = (reason: string) => ({ allow: false, code: 'policy', reason });

  it('asks the rule with the job and the FROST jobs of the call, and signs only on its yes', () => {
    const asked: unknown[] = [];
    const rule = (answer: unknown) => ({
      allows: (...args: unknown[]) => {
        asked.push(args);
        return answer as boolean;
      },
    });
    expect(decide(CLAIM, rule(true))).toEqual({ allow: true });
    expect(decide(JOB, rule(true))).toEqual({ allow: true });
    expect(asked).toEqual([
      ['claim', null, jobs],
      ['send', 's-1', jobs],
    ]);
    expect(decide(CLAIM, rule(false))).toEqual(refuse('unexpected-sighash'));
    // Anything but `true` is no yes, and without the rule nothing is signed.
    expect(decide(CLAIM, rule(1))).toEqual(refuse('unexpected-sighash'));
    expect(decide(CLAIM)).toEqual(refuse('unexpected-sighash'));
    expect(decide(receiveJob('r-1'))).toEqual(refuse('unexpected-sighash'));
  });

  it('names the job session and what a flow never needs before it asks the rule', () => {
    const rule = { allows: jest.fn(() => true) };
    expect(decide(SESSION, rule)).toEqual(refuse('wrong-job'));
    expect(decide(SESSION, rule, [])).toEqual(refuse('wrong-job'));
    expect(decide(CLAIM, rule, [frostJob('leaf-a', { adaptorV2: true })])).toEqual(refuse('adaptor-v2'));
    expect(decide(CLAIM, rule, [{ derivation: { type: 'identity' }, adaptorV2: false }])).toEqual(
      refuse('frost-derivation'),
    );
    expect(rule.allows).not.toHaveBeenCalled();
  });

  it('never signs with a leaf key over given bytes: signLeafRefundSpend is refused in every job', () => {
    const rule = { allows: () => true };
    for (const job of [SESSION, CLAIM, JOB, receiveJob('r-1')]) {
      const request = {
        ...job,
        signer: 'spark',
        method: 'signLeafRefundSpend',
        args: [{ id: 'leaf-a' }, new Uint8Array(32)],
      };
      expect(decideSignRequest(request, context(rule))).toEqual(refuse('method-not-allowed'));
    }
  });
});

describe('FROST rule: SparkSighashRule', () => {
  const entry = (
    leafId: string,
    sighash: string,
    change: Partial<SparkExpectedSighash> = {},
  ): SparkExpectedSighash => ({
    leafId,
    sighash,
    verifyingKey: '02aa',
    adaptor: false,
    ...change,
  });
  const job = (leafId: string, sighash: string, change: Record<string, unknown> = {}) =>
    frostJob(leafId, { sighash: Array.from(Buffer.from(sighash, 'hex')), verifyingKey: [2, 0xaa], ...change });

  it('allows the hashes it expects in their job, and uses each up once', () => {
    const rule = new SparkSighashRule();
    expect(rule.allows('claim', null, [job('a', '01')])).toBe(false);
    rule.expect('claim', null, [entry('a', '01'), entry('a', '02'), entry('b', '01')]);
    expect(rule.count('claim', null)).toBe(3);
    expect(rule.count('send', 's-1')).toBe(0);
    expect(rule.allows('claim', null, [job('a', '01'), job('b', '01'), job('a', '02')])).toBe(true);
    expect(rule.allows('claim', null, [])).toBe(true);
    expect(rule.allows('send', 's-1', [])).toBe(true);
    // Asking is not using.
    expect(rule.count('claim', null)).toBe(3);
    // Another job, another leaf, another hash, the same entry twice.
    expect(rule.allows('send', 's-1', [job('a', '01')])).toBe(false);
    expect(rule.allows('claim', 's-1', [job('a', '01')])).toBe(false);
    expect(rule.allows('claim', null, [job('c', '01')])).toBe(false);
    expect(rule.allows('claim', null, [job('b', '02')])).toBe(false);
    expect(rule.allows('claim', null, [job('a', '01'), job('a', '01')])).toBe(false);

    rule.use('claim', null, [job('a', '01'), job('b', '01')]);
    expect(rule.count('claim', null)).toBe(1);
    expect(rule.allows('claim', null, [job('a', '01')])).toBe(false);
    expect(rule.allows('claim', null, [job('a', '02')])).toBe(true);
    // Jobs that are not all expected use nothing up; neither does a job without hashes.
    rule.use('claim', null, [job('a', '02'), job('a', '01')]);
    rule.use('send', 's-9', [job('a', '02')]);
    rule.use('send', 's-9', []);
    expect(rule.count('claim', null)).toBe(1);
    // Expected again, it may be signed again: the device built it anew.
    rule.expect('claim', null, [entry('a', '01')]);
    expect(rule.allows('claim', null, [job('a', '01')])).toBe(true);
  });

  it('ties a hash to the verifying key of its leaf and gives an adaptor only where one belongs', () => {
    const rule = new SparkSighashRule();
    rule.expect('send', 's-1', [entry('a', '01'), entry('a', '02', { adaptor: true })]);
    const allows = (...jobs: unknown[]) => rule.allows('send', 's-1', jobs);
    expect(allows(job('a', '01', { verifyingKey: [2, 0xab] }))).toBe(false);
    expect(allows(job('a', '01', { verifyingKey: undefined }))).toBe(false);
    expect(allows(job('a', '01', { verifyingKey: 'aa' }))).toBe(false);
    expect(allows(job('a', '01', { verifyingKey: Uint8Array.of(2, 0xaa) }))).toBe(true);
    expect(allows(job('a', '01', { adaptorPublicKey: [2] }))).toBe(false);
    expect(allows(job('a', '01', { adaptorPublicKey: [] }))).toBe(false);
    expect(allows(job('a', '01', { adaptorPublicKey: null }))).toBe(true);
    expect(allows(job('a', '02', { adaptorPublicKey: [2] }))).toBe(true);
    expect(allows(job('a', '02'))).toBe(true);
    // The hash as typed bytes is the same hash.
    expect(allows(job('a', '01', { sighash: Uint8Array.of(1) }))).toBe(true);
  });

  it('reads nothing from a FROST job that is none', () => {
    const rule = new SparkSighashRule();
    rule.expect('claim', null, [entry('a', '01')]);
    const malformed = [
      null,
      'a',
      7,
      [],
      {},
      new Uint8Array(1),
      { derivation: 'signingLeaf', sighash: [1] },
      { derivation: { type: 'signingLeaf' }, sighash: [1] },
      { derivation: { type: 'signingLeaf', leafId: 'a' }, sighash: [1] },
      { derivation: { type: 'signingLeaf', leafId: { id: 7 } }, sighash: [1] },
      job('a', '01', { sighash: undefined }),
      job('a', '01', { sighash: '01' }),
      job('a', '01', { sighash: [256] }),
      job('a', '01', { sighash: [1.5] }),
      job('a', '01', { sighash: [-1] }),
    ];
    for (const item of malformed) {
      expect(rule.allows('claim', null, [item])).toBe(false);
      expect(rule.allows('claim', null, [job('a', '01'), item])).toBe(false);
    }
    // The job is its kind and its reference, a leaf and a hash are two things: no text put together from them.
    rule.expect('send', 'x","y', [entry('q', '01')]);
    expect(rule.allows('send","x', 'y', [job('q', '01')])).toBe(false);
    rule.expect('claim', null, [entry('l","0a', 'bb')]);
    expect(rule.allows('claim', null, [job('l', '0a')])).toBe(false);
  });

  it('takes hashes back and forgets a job', () => {
    const rule = new SparkSighashRule();
    rule.expect('claim', null, []);
    expect(rule.count('claim', null)).toBe(0);
    rule.expect('claim', null, [entry('a', '01'), entry('b', '01')]);
    rule.expect('send', 's-1', [entry('a', '01')]);
    rule.withdraw('send', 's-2', [entry('a', '01')]);
    rule.withdraw('claim', null, [entry('a', '01'), entry('c', '09')]);
    expect(rule.allows('claim', null, [job('a', '01')])).toBe(false);
    expect(rule.allows('claim', null, [job('b', '01')])).toBe(true);
    expect(rule.allows('send', 's-1', [job('a', '01')])).toBe(true);
    rule.forget('send', 's-1');
    rule.forget('send', 's-1');
    expect(rule.allows('send', 's-1', [job('a', '01')])).toBe(false);
    expect(rule.count('claim', null)).toBe(1);
  });

  it(`keeps at most ${SPARK_MAX_JOB_SIGHASHES} hashes of a job and drops the one expected longest ago`, () => {
    expect(SPARK_MAX_JOB_SIGHASHES).toBe(4096);
    const rule = new SparkSighashRule();
    const hash = (index: number) => index.toString(16).padStart(4, '0');
    rule.expect(
      'claim',
      null,
      Array.from({ length: SPARK_MAX_JOB_SIGHASHES }, (_, index) => entry('a', hash(index))),
    );
    expect(rule.count('claim', null)).toBe(SPARK_MAX_JOB_SIGHASHES);
    expect(rule.allows('claim', null, [job('a', hash(0))])).toBe(true);
    // Expected again: the first hash is the newest now, so the second one goes when one more comes.
    rule.expect('claim', null, [entry('a', hash(0))]);
    rule.expect('claim', null, [entry('b', hash(0))]);
    expect(rule.count('claim', null)).toBe(SPARK_MAX_JOB_SIGHASHES);
    expect(rule.allows('claim', null, [job('a', hash(0))])).toBe(true);
    expect(rule.allows('claim', null, [job('a', hash(1))])).toBe(false);
    expect(rule.allows('claim', null, [job('a', hash(2))])).toBe(true);
    expect(rule.allows('claim', null, [job('b', hash(0))])).toBe(true);
  });

  it(`keeps the hashes of at most ${SPARK_MAX_SIGHASH_JOBS} jobs and drops the job that got hashes longest ago`, () => {
    expect(SPARK_MAX_SIGHASH_JOBS).toBe(64);
    const rule = new SparkSighashRule();
    for (let index = 0; index < SPARK_MAX_SIGHASH_JOBS; index++) rule.expect('send', `s-${index}`, [entry('a', '01')]);
    expect(rule.allows('send', 's-0', [job('a', '01')])).toBe(true);
    // The first job gets a hash again and is the newest; the second one goes when one more job comes.
    rule.expect('send', 's-0', [entry('a', '02')]);
    rule.expect('claim', null, [entry('a', '01')]);
    expect(rule.allows('send', 's-0', [job('a', '01'), job('a', '02')])).toBe(true);
    expect(rule.allows('send', 's-1', [job('a', '01')])).toBe(false);
    expect(rule.allows('send', 's-2', [job('a', '01')])).toBe(true);
    expect(rule.allows('claim', null, [job('a', '01')])).toBe(true);
  });
});

describe('FROST rule: the functions on their own', () => {
  const script = sparkKeyScript(Buffer.from(madeUpKey('receiver'), 'hex'));
  const mismatch = (run: () => unknown): string | undefined => {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(SparkSighashError);
      expect(error).toMatchObject({ code: 'spark-sighash-mismatch' });
      return (error as SparkSighashError).mismatch;
    }
    return undefined;
  };
  const expected = (change: Partial<Parameters<typeof sparkExpectedSighashes>[0]> = {}) =>
    sparkExpectedSighashes({
      context: signContext('send', ['a', 'b'], 700),
      purpose: 'send',
      leafIds: ['a', 'b'],
      script: () => script,
      ...change,
    });

  it('answers three hashes per leaf with its verifying key, and the value of each leaf', () => {
    const { expected: entries, values } = expected();
    expect(values).toEqual([BigInt(700), BigInt(700)]);
    expect(entries.map((entry) => entry.leafId)).toEqual(['a', 'a', 'a', 'b', 'b', 'b']);
    expect(new Set(entries.map((entry) => entry.sighash)).size).toBe(6);
    for (const entry of entries) {
      expect(entry.sighash).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.verifyingKey).toBe(leafData(entry.leafId).verifyingKey);
      expect(entry.adaptor).toBe(false);
    }
    // A leaf without a direct transaction has two refunds.
    const bare = { purpose: 'send', leaves: [{ ...leafData('a', 700), directTx: undefined }] };
    delete (bare.leaves[0] as Record<string, unknown>).directTx;
    expect(expected({ context: bare, leafIds: ['a'] }).expected).toHaveLength(2);
    // The order of the leaves in the request does not matter; the script may differ per leaf.
    expect(expected({ leafIds: ['b', 'a'] }).expected).toEqual(entries);
    const perLeaf = expected({ script: (leaf) => sparkKeyScript(Buffer.from(ownLeafKey(leaf.leafId), 'hex')) });
    expect(perLeaf.expected.map((entry) => entry.sighash)).not.toEqual(entries.map((entry) => entry.sighash));
  });

  it('marks only the cpfp refund of a leaf swap for an adaptor', () => {
    const swap = expected({ context: signContext('swap', ['a'], 700), purpose: 'swap', leafIds: ['a'] });
    expect(swap.expected.map((entry) => entry.adaptor)).toEqual([true, false, false]);
    const claim = expected({ context: signContext('claim', ['a'], 700), purpose: 'claim', leafIds: ['a'] });
    expect(claim.expected.map((entry) => entry.adaptor)).toEqual([false, false, false]);
  });

  it('builds other hashes for a claim, for a transfer and for a Lightning payment: other sequences', () => {
    const of = (purpose: 'send' | 'claim', htlc?: boolean) =>
      expected({ context: signContext(purpose, ['a'], 700), purpose, leafIds: ['a'], htlc }).expected.map(
        (entry) => entry.sighash,
      );
    const all = [of('send'), of('send', true), of('claim'), of('send', false)];
    expect(all[3]).toEqual(all[0]);
    expect(new Set(all.slice(0, 3).flat()).size).toBe(9);
  });

  it('names what is wrong with a context', () => {
    expect(mismatch(() => expected({ context: undefined }))).toBe('context');
    expect(mismatch(() => expected({ context: { leaves: [] } }))).toBe('context');
    expect(mismatch(() => expected({ purpose: 'claim' }))).toBe('purpose');
    expect(mismatch(() => expected({ leafIds: ['a'] }))).toBe('leaves');
    expect(mismatch(() => expected({ leafIds: ['a', 'c'] }))).toBe('leaves');
    expect(mismatch(() => expected({ leafIds: ['a', 'b', 'c'] }))).toBe('leaves');
    expect(mismatch(() => expected({ leafIds: ['a', 'a'] }))).toBe('leaves');
    expect(mismatch(() => expected({ leafIds: ['a', 'b', 'b'] }))).toBe('leaves');
    const one = (change: Record<string, unknown>, purpose: 'send' | 'claim' = 'send') =>
      mismatch(() => expected({ context: { purpose, leaves: [leafData('a', 700, change)] }, purpose, leafIds: ['a'] }));
    expect(one({ nodeTx: 'ff' })).toBe('transaction');
    expect(one({ directTx: 'ff' })).toBe('transaction');
    expect(one({ verifyingKey: `03${'00'.repeat(32)}` })).toBe('transaction');
    expect(one({ verifyingKey: madeUpKey('x') })).toBe('leaf-script');
    expect(one({ directTx: leafData('z').directTx })).toBe('leaf-script');
    expect(one({ nodeTx: leafData('z').nodeTx })).toBe('leaf-script');
    expect(one({ refundSequence: 0 })).toBe('sequence');
    expect(one({ refundSequence: 0 }, 'claim')).toBeUndefined();
    expect(one({ refundSequence: 65500 }, 'claim')).toBe('sequence');
    expect(one({})).toBeUndefined();
  });

  it('checks the value of a send: exactly the confirmed total', () => {
    const sats = (...values: number[]) => values.map((value) => BigInt(value));
    expect(mismatch(() => checkSparkSendValue(sats(1005), 1005))).toBeUndefined();
    expect(mismatch(() => checkSparkSendValue(sats(1000, 4, 1), 1005))).toBeUndefined();
    expect(mismatch(() => checkSparkSendValue(sats(1006), 1005))).toBe('value');
    expect(mismatch(() => checkSparkSendValue(sats(1004), 1005))).toBe('value');
    expect(mismatch(() => checkSparkSendValue([], 1005))).toBe('value');
  });

  it('checks the value of a swap: the value the user confirmed, no leaf the total does not need, and the cap', () => {
    const sats = (...values: number[]) => values.map((value) => BigInt(value));
    expect(mismatch(() => checkSparkSwapValue(sats(1005), 1005, 1005))).toBeUndefined();
    expect(mismatch(() => checkSparkSwapValue(sats(1, 1004), 1005, 1005))).toBeUndefined();
    expect(mismatch(() => checkSparkSwapValue(sats(1004, 1, 1), 1005, 1006))).toBe('swap-not-minimal');
    expect(mismatch(() => checkSparkSwapValue(sats(1, 1005), 1005, 1006))).toBe('swap-not-minimal');
    expect(mismatch(() => checkSparkSwapValue(sats(1005, 1), 1005, 1006))).toBe('swap-not-minimal');
    expect(mismatch(() => checkSparkSwapValue(sats(1_000_000), 1005, 1_000_000))).toBeUndefined();
    expect(mismatch(() => checkSparkSwapValue(sats(1_000_001), 1005, 1_000_001))).toBe('swap-cap');
    // The cap is named before the minimal set: a set above it is refused as such, minimal or not.
    expect(mismatch(() => checkSparkSwapValue(sats(600_000, 600_000), 1_100_000, 1_200_000))).toBe('swap-cap');
    expect(mismatch(() => checkSparkSwapValue(sats(600_000, 400_000), 900_000, 1_000_000))).toBeUndefined();
    // The value the user was shown is named first: one sat more or less is another swap, whatever else holds.
    expect(mismatch(() => checkSparkSwapValue(sats(1005), 1005, 1004))).toBe('swap-value');
    expect(mismatch(() => checkSparkSwapValue(sats(1005), 1005, 1006))).toBe('swap-value');
    expect(mismatch(() => checkSparkSwapValue(sats(1000, 5), 1005, 1000))).toBe('swap-value');
    expect(mismatch(() => checkSparkSwapValue(sats(1_000_001), 1005, 1_000_000))).toBe('swap-value');
    expect(mismatch(() => checkSparkSwapValue(sats(1005, 1), 1005, 1005))).toBe('swap-value');
  });

  it('is what a request carries: the context of the leaves a transfer or a claim names', () => {
    const transfer = { leaves: [transferLeaf('a'), transferLeaf('node', 'key')] };
    expect((contextOf('swap', transfer.leaves).leaves as { leafId: string }[]).map((leaf) => leaf.leafId)).toEqual([
      'a',
      'key',
    ]);
    const claim = claimRequest(TRANSFER, { leaves: [claimLeaf('c')] });
    expect(contextOf('claim', claim.leaves as unknown[])).toEqual(signContext('claim', ['c']));
  });
});
