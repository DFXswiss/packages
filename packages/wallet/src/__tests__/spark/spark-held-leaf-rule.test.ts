/**
 * THE HELD LEAF RULE (README of this package, section "Held leaf rule"):
 *
 *   The device prepares no claim that names a leaf it knows the wallet to hold: a leaf of a claim its signer
 *   answered before (unless it is that same claim again) that the device has not signed away since. A leaf of a
 *   transfer of a confirmed send that went out is no longer held: when it comes back, its claim is prepared.
 *
 * `prepareClaim` hands the operators shares of "the key in the request minus the wallet's own key for the leaf id".
 * For a leaf the wallet holds, a forged claim would give that key away.
 *
 * The tests run the real `SparkDeviceSession` with its policy and rules; wallet-api and the SDK's signer are fakes.
 */
import { decideSignRequest, SPARK_MAX_HELD_LEAVES, SparkHeldLeafRule } from '../../index';
import type { SparkSignContext } from '../../index';
import { apiError, claimLeaf, claimRequest, katKeys, transferLeaf } from './fake-signers';
import {
  CLAIM,
  preparedSend,
  REFUSED,
  SEND_1,
  sendJob,
  startSession,
  swapSend,
  TRANSFER,
  useFakeClock,
  SEND_2,
} from './session-harness';

useFakeClock();

const FORGED = '01a26576-a3f9-7f03-8dc2-a1264c16bbb1';
const NEXT = '01a26576-a3f9-7f03-8dc2-a1264c16bbb2';
/** A leaf of a claim whose key ciphertext the forger chose. */
const forgedLeaf = (id: string) => ({ ...claimLeaf(id), leafKeyCiphertext: [9, 9, 9] });

describe('held leaf rule: a leaf of a claim the device answered', () => {
  it('prepares no claim that names it for another transfer or with another key, and repeats the same claim', async () => {
    const harness = await startSession();
    const { signers } = harness;
    expect(await harness.claim(CLAIM, ['leaf-a', 'leaf-b'])).toBe('signed');

    // Another transfer names a leaf the wallet holds since that claim.
    expect(await harness.claim(CLAIM, ['leaf-a'], FORGED)).toBe(REFUSED);
    // Next to a leaf that is new, and in the job of a send.
    expect(await harness.claim(CLAIM, ['leaf-n', 'leaf-b'], FORGED)).toBe(REFUSED);
    // The same transfer, with a key ciphertext or a sender signature that is not the one of the claim.
    expect(await harness.claim(CLAIM, [], TRANSFER, { leaves: [forgedLeaf('leaf-a')] })).toBe(REFUSED);
    expect(
      await harness.claim(CLAIM, [], TRANSFER, { leaves: [{ ...claimLeaf('leaf-a'), senderSignature: [1, 2, 4] }] }),
    ).toBe(REFUSED);
    expect(signers.sparkSigner.prepareClaim).toHaveBeenCalledTimes(1);

    // The claim itself, byte for byte: the SDK repeats a claim that did not go through.
    expect(await harness.claim(CLAIM, ['leaf-a', 'leaf-b'])).toBe('signed');
    expect(await harness.claim(CLAIM, ['leaf-b'])).toBe('signed');
    // A refused claim taught nothing: its new leaf is free for the transfer that really brings it.
    expect(await harness.claim(CLAIM, ['leaf-n'], NEXT)).toBe('signed');
    expect(signers.sparkSigner.prepareClaim).toHaveBeenCalledTimes(4);
    await harness.session.disconnect();
  });

  it('learns no leaf from a claim its signer failed', async () => {
    const harness = await startSession();
    harness.signers.sparkSigner.prepareClaim.mockRejectedValueOnce(new Error('the signer failed'));
    expect(await harness.claim(CLAIM, ['leaf-a'])).toBe('refused: invalid-request');
    expect(await harness.claim(CLAIM, ['leaf-a'], NEXT)).toBe('signed');
    // Now it is held, with the claim the signer answered.
    expect(await harness.claim(CLAIM, ['leaf-a'])).toBe(REFUSED);
    await harness.session.disconnect();
  });

  it('keeps what it knows over a pause and a failed round, and starts with nothing at a new connect', async () => {
    const harness = await startSession();
    expect(await harness.claim(CLAIM, ['leaf-a'])).toBe('signed');
    await harness.failRound();
    expect(await harness.claim(CLAIM, ['leaf-a'], FORGED)).toBe(REFUSED);
    harness.env.show(false);
    await harness.idle();
    harness.env.show(true);
    expect(await harness.claim(CLAIM, ['leaf-a'], FORGED)).toBe(REFUSED);

    // The limit of the rule: it knows what its signer answered since `connect`, and nothing from before.
    await harness.reconnect(katKeys());
    expect(await harness.claim(CLAIM, ['leaf-a'], FORGED)).toBe('signed');
    await harness.session.disconnect();
  });
});

describe('held leaf rule: a leaf the device signed away', () => {
  /**
   * The leaves the wallet holds before each case: two it gives away and one it keeps. A leaf of a transfer is held
   * under the key of its own node id; the device signs no transfer of a leaf held under another one (FROST rule).
   */
  const HELD = ['leaf-p', 'leaf-q', 'leaf-k'];
  const PACKAGE = [transferLeaf('leaf-p'), transferLeaf('leaf-q')];

  /** A session whose wallet holds {@link HELD}, claimed with the transfer {@link TRANSFER}. */
  async function holding() {
    const harness = await startSession();
    expect(await harness.claim(CLAIM, HELD)).toBe('signed');
    for (const id of HELD) expect(await harness.claim(CLAIM, [id], FORGED)).toBe(REFUSED);
    return harness;
  }

  it('claims a leaf of the package of a confirmed send that comes back in the same session, and no other', async () => {
    const harness = await holding();
    await harness.openSend([preparedSend(SEND_1, PACKAGE)], () => true);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkSignSend).toHaveBeenCalledTimes(1);

    // The leaves went out with the package: a payment back from another wallet brings them with a new transfer.
    expect(await harness.claim(CLAIM, ['leaf-p'], NEXT)).toBe('signed');
    expect(await harness.claim(CLAIM, ['leaf-q'], NEXT)).toBe('signed');
    // A leaf the package did not give away is still the wallet's: a claim of it with another transfer is forged.
    expect(await harness.claim(CLAIM, ['leaf-k'], NEXT)).toBe(REFUSED);
    expect(await harness.claim(CLAIM, ['leaf-k', 'leaf-p'], NEXT)).toBe(REFUSED);
    // A leaf that came back is held again, with the claim that brought it back.
    expect(await harness.claim(CLAIM, ['leaf-p'], FORGED)).toBe(REFUSED);
    expect(await harness.claim(CLAIM, ['leaf-p'], NEXT)).toBe('signed');
    await harness.session.disconnect();
  });

  it('removes the leaves of a package when wallet-api took its signature or the answer was lost, not before', async () => {
    const harness = await holding();
    // wallet-api has not answered yet: the package may still go nowhere.
    let post: (value: unknown) => void = () => undefined;
    harness.api.sparkSignSend.mockReturnValueOnce(new Promise((resolve) => (post = resolve)));
    await harness.openSend([preparedSend(SEND_1, PACKAGE)], () => true);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(await harness.claim(CLAIM, ['leaf-p'], FORGED)).toBe(REFUSED);
    post(undefined);
    expect(await harness.claim(CLAIM, ['leaf-p'], NEXT)).toBe('signed');

    const lost = await holding();
    lost.api.sparkSignSend.mockRejectedValueOnce(Object.assign(new Error('offline'), { statusCode: 0 }));
    await lost.openSend([preparedSend(SEND_1, PACKAGE)], () => true);
    expect(await lost.claim(CLAIM, ['leaf-q'], NEXT)).toBe('signed');
    expect(await lost.claim(CLAIM, ['leaf-k'], NEXT)).toBe(REFUSED);

    // A 410 after the signature is a lost answer as well: wallet-api may hold the package.
    const expired = await holding();
    expired.api.sparkSignSend.mockRejectedValueOnce(apiError('SparkRequestExpired', 410));
    await expired.openSend([preparedSend(SEND_1, PACKAGE)], () => true);
    expect(await expired.claim(CLAIM, ['leaf-q'], NEXT)).toBe('signed');
    expect(await expired.claim(CLAIM, ['leaf-k'], NEXT)).toBe(REFUSED);
    await harness.session.disconnect();
    await lost.session.disconnect();
    await expired.session.disconnect();
  });

  it.each([
    ['was too large', apiError('SparkAnswerTooLarge', 413)],
    ['came without the passkey the account asks for', apiError('TransactionConfirmationRequired', 403)],
  ])(
    'gives away the leaves of a package wallet-api refused after it was posted, because it %s',
    async (_case, error) => {
      const harness = await holding();
      harness.api.sparkSignSend.mockRejectedValueOnce(error);
      await harness.openSend([preparedSend(SEND_1, PACKAGE)], () => true);
      expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
      // wallet-api may hold the package: its leaves are no longer the wallet's, as after a lost answer.
      expect(await harness.claim(CLAIM, ['leaf-q'], NEXT)).toBe('signed');
      expect(await harness.claim(CLAIM, ['leaf-k'], NEXT)).toBe(REFUSED);
      await harness.session.disconnect();
    },
  );

  it('keeps the leaves of a package its signer did not sign', async () => {
    const harness = await holding();
    harness.signers.sparkSigner.prepareTransfer.mockRejectedValueOnce(new Error('the signer failed'));
    await harness.openSend([preparedSend(SEND_1, PACKAGE)], () => true);
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
    for (const id of HELD) expect(await harness.claim(CLAIM, [id], NEXT)).toBe(REFUSED);
    await harness.session.disconnect();
  });

  it('claims a leaf of a leaf swap it signed that the service provider hands back, and keeps every other leaf', async () => {
    const harness = await holding();
    expect(await harness.claim(CLAIM, ['leaf-x'])).toBe('signed');
    // Two sends the user confirmed with their leaf swaps: a leaf swap is signed inside one, once.
    await harness.openSwap(swapSend(SEND_1, 1000));
    await harness.openSwap(swapSend(SEND_2, 2000));
    harness.signers.sparkSigner.prepareTransfer.mockRejectedValueOnce(new Error('the signer failed'));
    expect(await harness.transfer(sendJob('s-1'), [transferLeaf('leaf-x')])).toBe('refused: invalid-request');
    expect(await harness.transfer(sendJob('s-2'), PACKAGE)).toBe('signed');

    // An operator outage interrupted the swap, and the service provider hands its leaves back with a new transfer,
    // which the next send claims.
    for (const job of [CLAIM, sendJob('s-2')]) {
      expect(await harness.claim(job, ['leaf-p'], NEXT)).toBe('signed');
      expect(await harness.claim(job, ['leaf-q'], NEXT)).toBe('signed');
      // A dishonest server names a leaf the wallet still holds in the claim of the return, or on its own.
      expect(await harness.claim(job, ['leaf-p', 'leaf-k'], NEXT)).toBe(REFUSED);
      expect(await harness.claim(job, ['leaf-k'], NEXT)).toBe(REFUSED);
      // The leaf of the swap its signer did not sign is still held as well.
      expect(await harness.claim(job, ['leaf-x'], NEXT)).toBe(REFUSED);
    }
    await harness.session.disconnect();
  });
});

describe('held leaf rule: the policy on its own', () => {
  const context = (heldLeaves?: SparkSignContext['heldLeaves']): SparkSignContext => ({
    receives: new Map(),
    sends: new Set(['s-1']),
    confirmedSend: () => true,
    heldLeaves,
  });
  const decide = (request: unknown, heldLeaves?: SparkSignContext['heldLeaves'], job = CLAIM) =>
    decideSignRequest({ ...job, signer: 'spark', method: 'prepareClaim', args: [request] }, context(heldLeaves));

  it('refuses a claim the rule does not allow with the reason held-leaf, in the jobs claim and send', () => {
    const asked: unknown[] = [];
    const rule = {
      allows: (request: unknown) => {
        asked.push(request);
        return false;
      },
    };
    const request = claimRequest(TRANSFER);
    const refusal = { allow: false, code: 'policy', reason: 'held-leaf' };
    expect(decide(request, rule)).toEqual(refusal);
    expect(decide(request, rule, sendJob('s-1'))).toEqual(refusal);
    expect(asked).toEqual([request, request]);
    expect(decide(request, { allows: () => true })).toEqual({ allow: true });
    // Without the rule no claim is refused for its leaves.
    expect(decide(request)).toEqual({ allow: true });
  });

  it('names what is wrong with the request itself first, and does not ask the rule then', () => {
    const rule = { allows: jest.fn(() => false) };
    expect(decide({ ...claimRequest(TRANSFER), threshold: 1 }, rule)).toMatchObject({ reason: 'operator-threshold' });
    expect(decide({ ...claimRequest(TRANSFER), leaves: [] }, rule)).toMatchObject({ code: 'invalid-request' });
    expect(decide(claimRequest(TRANSFER), rule, { job: 'session', jobRef: null })).toMatchObject({
      reason: 'wrong-job',
    });
    expect(rule.allows).not.toHaveBeenCalled();
  });
});

describe('held leaf rule: SparkHeldLeafRule', () => {
  const claim = (transferId: string, ...leaves: unknown[]) => claimRequest(transferId, { leaves });

  it('knows a claimed leaf by its transfer, its key ciphertext and its sender signature', () => {
    const rule = new SparkHeldLeafRule();
    expect(rule.allows(claim(TRANSFER, claimLeaf('a')))).toBe(true);
    // Asking is not learning.
    expect(rule.size).toBe(0);
    rule.claimed(claim(TRANSFER, claimLeaf('a'), claimLeaf('b')));
    expect(rule.size).toBe(2);

    expect(rule.allows(claim(TRANSFER, claimLeaf('a')))).toBe(true);
    expect(rule.allows(claim(TRANSFER, claimLeaf('b'), claimLeaf('a')))).toBe(true);
    expect(rule.allows(claim(FORGED, claimLeaf('a')))).toBe(false);
    expect(rule.allows(claim(TRANSFER, forgedLeaf('a')))).toBe(false);
    expect(rule.allows(claim(TRANSFER, { ...claimLeaf('a'), senderSignature: [1, 2, 4] }))).toBe(false);
    expect(rule.allows(claim(TRANSFER, claimLeaf('c'), forgedLeaf('b')))).toBe(false);
    expect(rule.allows(claim(FORGED, claimLeaf('c')))).toBe(true);
    // The bytes count, not the form they arrive in.
    const typed = {
      nodeId: { id: 'a' },
      senderSignature: Uint8Array.from([1, 2, 3]),
      leafKeyCiphertext: Uint8Array.from([4, 5, 6]),
    };
    expect(rule.allows(claim(TRANSFER, typed))).toBe(true);
    expect(rule.allows(claim(TRANSFER, { ...typed, leafKeyCiphertext: Uint8Array.from([4, 5, 7]) }))).toBe(false);
  });

  it('refuses a claim that names one leaf twice in different ways, also a leaf it does not know', () => {
    const rule = new SparkHeldLeafRule();
    expect(rule.allows(claim(TRANSFER, claimLeaf('a'), claimLeaf('a')))).toBe(true);
    expect(rule.allows(claim(TRANSFER, claimLeaf('a'), forgedLeaf('a')))).toBe(false);
    expect(rule.allows(claim(TRANSFER, forgedLeaf('a'), claimLeaf('b'), claimLeaf('a')))).toBe(false);
  });

  it('forgets the leaves of a signed transfer by node id and by the key they are held under, and only those', () => {
    const rule = new SparkHeldLeafRule();
    const held = ['a', 'node', 'key', 'bare', 'kept', 'a-new'];
    rule.claimed(claim(TRANSFER, ...held.map(claimLeaf)));
    expect(rule.size).toBe(6);
    rule.givenAway({ leaves: [transferLeaf('a'), transferLeaf('node', 'key'), { nodeId: { id: 'bare' } }] });
    expect(rule.size).toBe(2);
    for (const id of ['a', 'node', 'key', 'bare']) {
      // A return comes with a new transfer, alone or next to a leaf that comes in.
      expect(rule.allows(claim(NEXT, claimLeaf(id)))).toBe(true);
      expect(rule.allows(claim(NEXT, claimLeaf('x'), claimLeaf(id)))).toBe(true);
      expect(rule.allows(claim(NEXT, claimLeaf(id), claimLeaf('kept')))).toBe(false);
    }
    // The leaf `a-new` (the id of the leaf the receiver gets) is no leaf the transfer gave away.
    expect(rule.allows(claim(NEXT, claimLeaf('a-new')))).toBe(false);
    expect(rule.allows(claim(NEXT, claimLeaf('kept')))).toBe(false);
    // Giving away a leaf the rule does not know changes nothing.
    rule.givenAway({ leaves: [transferLeaf('unknown')] });
    expect(rule.size).toBe(2);
    // A leaf that comes back with a claim the signer answered is held with that claim.
    rule.claimed(claim(NEXT, claimLeaf('a')));
    expect(rule.allows(claim(NEXT, claimLeaf('a')))).toBe(true);
    expect(rule.allows(claim(TRANSFER, claimLeaf('a')))).toBe(false);
    expect(rule.size).toBe(3);
  });

  it('reads nothing from a request that is none', () => {
    const rule = new SparkHeldLeafRule();
    const malformed = [null, undefined, 'x', 7, [], {}, { leaves: null }, { leaves: 'ab' }, new Uint8Array([1])];
    for (const request of malformed) {
      expect(rule.allows(request)).toBe(true);
      rule.claimed(request);
      rule.givenAway(request);
    }
    const leaves = [null, 'a', {}, { nodeId: null }, { nodeId: {} }, { nodeId: { id: 7 } }, { nodeId: 'a' }];
    rule.claimed({ transferId: TRANSFER, leaves });
    rule.givenAway({ leaves });
    expect(rule.allows({ transferId: TRANSFER, leaves })).toBe(true);
    expect(rule.size).toBe(0);
  });

  it(`keeps at most ${SPARK_MAX_HELD_LEAVES} leaves and drops the one known longest`, () => {
    expect(SPARK_MAX_HELD_LEAVES).toBe(8192);
    const rule = new SparkHeldLeafRule();
    const ids = Array.from({ length: SPARK_MAX_HELD_LEAVES }, (_, index) => `leaf-${index}`);
    rule.claimed(claim(TRANSFER, ...ids.map(claimLeaf)));
    expect(rule.size).toBe(SPARK_MAX_HELD_LEAVES);
    expect(rule.allows(claim(FORGED, claimLeaf('leaf-0')))).toBe(false);
    // Known again: the first leaf is the newest now, so the second one goes when one more comes.
    rule.claimed(claim(TRANSFER, claimLeaf('leaf-0')));
    rule.claimed(claim(TRANSFER, claimLeaf('one-more')));
    expect(rule.size).toBe(SPARK_MAX_HELD_LEAVES);
    expect(rule.allows(claim(FORGED, claimLeaf('leaf-0')))).toBe(false);
    expect(rule.allows(claim(FORGED, claimLeaf('leaf-1')))).toBe(true);
    expect(rule.allows(claim(FORGED, claimLeaf('leaf-2')))).toBe(false);
    expect(rule.allows(claim(FORGED, claimLeaf('one-more')))).toBe(false);
  });
});
