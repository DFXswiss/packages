/**
 * PARALLEL PUBLIC KEYS (README of this package, "Parallel public keys"):
 *
 *   The public keys of leaves (`getPublicKeyForLeaf`) that arrive in one poll are answered beside the other requests,
 *   at most `SPARK_PARALLEL_KEY_ANSWERS` at once. Everything else keeps the order of the poll, one at a time, and waits
 *   for no key answer. Every check of the loop still applies to each key request, and none is answered for a session
 *   that ended, or with a wiped key ring, meanwhile.
 *
 * The tests run the real `SparkDeviceSession`; wallet-api and the SDK's signers are fakes.
 */
import type { WalletSparkSignRequest } from '@dfx.swiss/core';
import { KeyRing } from '../../derivation/keyring';
import { mnemonicFromPrfV1, PRF_OUTPUT_BYTES } from '../../derivation/v1';
import { SPARK_DEFER_MS, SPARK_PARALLEL_KEY_ANSWERS } from '../../index';
import type { SdkExternalSigners } from '../../spark/sdk-types';
import { bytesToHex } from '../../util/bytes';
import {
  apiError,
  bytesOf,
  claimLeaf,
  claimRequest,
  contextOf,
  fakeSigners,
  KAT_MNEMONIC,
  katKeys,
  ownLeafKey,
} from './fake-signers';
import {
  CLAIM,
  flush,
  Job,
  otherKeys,
  RECEIVER,
  SEND_1,
  sendJob,
  SESSION,
  signRequest,
  startSession,
  TRANSFER,
  useFakeClock,
} from './session-harness';

useFakeClock();

const OTHER_TRANSFER = '01a26576-a3f9-7f03-8dc2-a1264c16aaae';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A request for the public key of the leaf `leafId` in `job`. */
const keyRequest = (leafId: string, job: Job = CLAIM, args: unknown[] = [{ id: leafId }]) =>
  signRequest({ ...job, method: 'getPublicKeyForLeaf', request: { args } });

/** A `prepareClaim` of the leaf `leafId` for the transfer `transferId`, with its sign context. */
function claimOf(leafId: string, transferId: string): WalletSparkSignRequest {
  const request = claimRequest(transferId, { leaves: [claimLeaf(leafId)] });
  return signRequest({
    ...CLAIM,
    method: 'prepareClaim',
    request: { args: [request], context: contextOf('claim', request.leaves as unknown[]) },
  });
}

type Harness = Awaited<ReturnType<typeof startSession>>;

/** Holds the answers wallet-api takes for `requests` until the test releases them; every other answer goes through. */
function holdAnswers(harness: Harness, requests: WalletSparkSignRequest[]) {
  const held = new Map<string, ReturnType<typeof deferred<undefined>>>();
  const ids = new Set(requests.map((request) => request.id));
  harness.api.sparkAnswerSignRequest.mockImplementation(async (id: string) => {
    if (!ids.has(id)) return undefined;
    const answer = deferred<undefined>();
    held.set(id, answer);
    return answer.promise;
  });
  return held;
}

/** The ids wallet-api was sent an answer or a refusal for, in the order they were sent. */
function posted(harness: Harness): string[] {
  const sent: [number, string][] = [];
  for (const route of [harness.api.sparkAnswerSignRequest, harness.api.sparkRefuseSignRequest]) {
    route.mock.calls.forEach((call, i) => sent.push([route.mock.invocationCallOrder[i], call[0] as string]));
  }
  return sent.sort(([a], [b]) => a - b).map(([, id]) => id);
}

describe('public keys of one poll are answered in parallel', () => {
  it('bounds the parallel answers with a small constant', () => {
    expect(SPARK_PARALLEL_KEY_ANSWERS).toBe(4);
  });

  it('starts every key answer before the first is finished, answers all, and reads on only after them', async () => {
    const harness = await startSession();
    const keys = ['leaf-1', 'leaf-2', 'leaf-3'].map((id) => keyRequest(id));
    const held = holdAnswers(harness, keys);
    await harness.deliver(keys);

    expect(held.size).toBe(3);
    expect(harness.api.sparkAnswerSignRequest.mock.calls.map(([id]) => id)).toEqual(keys.map((key) => key.id));
    // The round ends with its key answers: the next poll waits for them.
    expect(harness.api.sparkSignRequests).toHaveBeenCalledTimes(1);

    held.forEach((answer) => answer.resolve(undefined));
    await flush();
    keys.forEach((key, i) => {
      expect(harness.outcome(key)).toBe('signed');
      expect(harness.answerOf(key)).toEqual(bytesOf(ownLeafKey(`leaf-${i + 1}`)));
    });
    expect(harness.api.sparkSignRequests).toHaveBeenCalledTimes(2);
    expect(harness.session.sessionState).toEqual({ status: 'running', attempt: 0 });
    await harness.session.disconnect();
  });

  it(`answers at most ${SPARK_PARALLEL_KEY_ANSWERS} at once and starts the next one as one ends`, async () => {
    const harness = await startSession();
    const keys = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => keyRequest(`leaf-${id}`));
    const held = holdAnswers(harness, keys);
    await harness.deliver(keys);
    expect(held.size).toBe(SPARK_PARALLEL_KEY_ANSWERS);
    expect(harness.signers.sparkSigner.getPublicKeyForLeaf).toHaveBeenCalledTimes(SPARK_PARALLEL_KEY_ANSWERS);

    held.get(keys[0].id)?.resolve(undefined);
    await flush();
    expect(held.size).toBe(SPARK_PARALLEL_KEY_ANSWERS + 1);

    for (let round = 0; round < 3; round++) {
      held.forEach((answer) => answer.resolve(undefined));
      await flush();
    }
    expect(held.size).toBe(6);
    keys.forEach((key) => expect(harness.outcome(key)).toBe('signed'));
    expect(harness.api.sparkSignRequests).toHaveBeenCalledTimes(2);
    await harness.session.disconnect();
  });

  it('answers the key requests of the wallet-api of today, which sends them one per poll', async () => {
    const harness = await startSession();
    for (const id of ['leaf-1', 'leaf-2', 'leaf-3']) {
      expect(await harness.ask(CLAIM, 'getPublicKeyForLeaf', [{ id }])).toBe('signed');
    }
    expect(harness.api.sparkSignRequests).toHaveBeenCalledTimes(4);
    await harness.session.disconnect();
  });

  it('keeps the order of the signing requests, which wait for no key answer', async () => {
    const harness = await startSession();
    const keys = [keyRequest('leaf-1'), keyRequest('leaf-2'), keyRequest('leaf-3')];
    const first = claimOf('leaf-c1', TRANSFER);
    const second = claimOf('leaf-c2', OTHER_TRANSFER);
    // A signing request the policy refuses keeps its place as well.
    const refused = signRequest({ ...SESSION, method: 'signFrost', request: { args: [[]] } });
    const held = holdAnswers(harness, keys);
    await harness.deliver([keys[0], first, keys[1], refused, keys[2], second]);

    // Every key answer is still on its way; the signing requests were handled meanwhile, in their order.
    expect(held.size).toBe(3);
    const signing = [first.id, refused.id, second.id];
    expect(posted(harness).filter((id) => signing.includes(id))).toEqual(signing);
    expect(harness.signers.sparkSigner.prepareClaim.mock.calls.map(([request]) => request.transferId)).toEqual([
      TRANSFER,
      OTHER_TRANSFER,
    ]);
    expect(harness.outcome(first)).toBe('signed');
    expect(harness.outcome(refused)).toBe('refused: policy');
    expect(harness.outcome(second)).toBe('signed');

    held.forEach((answer) => answer.resolve(undefined));
    await flush();
    keys.forEach((key) => expect(harness.outcome(key)).toBe('signed'));
    await harness.session.disconnect();
  });

  it('makes every check of the loop for a key request: arguments, job binding, expiry, closed requests', async () => {
    const harness = await startSession();
    const good = keyRequest('leaf-1');
    const noLeaf = keyRequest('leaf-x', CLAIM, []);
    const numeric = keyRequest('leaf-x', CLAIM, [{ id: 1 }]);
    const unbound = keyRequest('leaf-2', sendJob('s-unknown'));
    const wrongRef = keyRequest('leaf-3', { job: 'claim', jobRef: 's-1' });
    const undecodable = signRequest({ ...CLAIM, method: 'getPublicKeyForLeaf', request: { args: 'leaf' } });
    const expired = signRequest({
      ...CLAIM,
      method: 'getPublicKeyForLeaf',
      request: { args: [{ id: 'leaf-4' }] },
      expiresAt: new Date(Date.now()).toISOString(),
    });
    const closed = keyRequest('leaf-5');
    harness.api.sparkAnswerSignRequest.mockImplementation(async (id: string) => {
      if (id === closed.id) throw apiError('SparkRequestClosed');
      return undefined;
    });
    const outcomes: unknown[] = [];
    harness.session.on('signRequest', (outcome) => outcomes.push(outcome));
    await harness.deliver([good, noLeaf, numeric, unbound, wrongRef, undecodable, expired, closed]);

    expect(harness.outcome(good)).toBe('signed');
    expect(harness.outcome(noLeaf)).toBe('refused: invalid-request');
    expect(harness.outcome(numeric)).toBe('refused: invalid-request');
    expect(harness.outcome(unbound)).toBe('refused: policy');
    expect(harness.outcome(wrongRef)).toBe('refused: invalid-request');
    expect(harness.outcome(undecodable)).toBe('refused: invalid-request');
    expect(harness.api.sparkAnswerSignRequest.mock.calls.map(([id]) => id)).not.toContain(expired.id);
    expect(harness.api.sparkRefuseSignRequest.mock.calls.map(([id]) => id)).not.toContain(expired.id);
    // A request closed meanwhile ends quietly, as in the loop.
    expect(outcomes).toContainEqual({ id: closed.id, job: 'claim', method: 'getPublicKeyForLeaf', outcome: 'signed' });
    expect(harness.session.sessionState).toEqual({ status: 'running', attempt: 0 });
    expect(harness.api.sparkSignRequests).toHaveBeenCalledTimes(2);
    await harness.session.disconnect();
  });

  it('refuses a key request whose signer failed, and answers the others', async () => {
    const harness = await startSession();
    harness.signers.sparkSigner.getPublicKeyForLeaf.mockRejectedValueOnce(new Error('the signer failed'));
    const keys = [keyRequest('leaf-1'), keyRequest('leaf-2')];
    await harness.deliver(keys);
    expect(harness.outcome(keys[0])).toBe('refused: invalid-request');
    expect(harness.outcome(keys[1])).toBe('signed');
    expect(harness.session.sessionState).toEqual({ status: 'running', attempt: 0 });
    await harness.session.disconnect();
  });

  it('keeps holding back a key request of a send this device is still creating', async () => {
    const harness = await startSession();
    harness.api.sparkCreateSend.mockReturnValueOnce(new Promise(() => undefined));
    void harness.session
      .send(
        {
          destination: RECEIVER.address,
          scanned: RECEIVER.address,
          amountSats: 1005,
          clientRequestId: SEND_1.clientRequestId,
        },
        () => true,
      )
      .catch(() => undefined);
    await flush();
    expect(harness.api.sparkCreateSend).toHaveBeenCalledTimes(1);
    const key = keyRequest('leaf-1', sendJob('s-new'));
    await harness.deliver([key]);
    expect(harness.api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    // Read again after the pause of a held-back request.
    expect(harness.api.sparkSignRequests).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(250);
    await flush();
    expect(harness.api.sparkSignRequests).toHaveBeenCalledTimes(2);
    await harness.session.disconnect();
  });
});

describe('the pause of a held-back request', () => {
  it('is kept when a key answer of the same poll ends after it was set', async () => {
    const harness = await startSession();
    harness.api.sparkCreateSend.mockReturnValueOnce(new Promise(() => undefined));
    void harness.session
      .send(
        {
          destination: RECEIVER.address,
          scanned: RECEIVER.address,
          amountSats: 1005,
          clientRequestId: SEND_1.clientRequestId,
        },
        () => true,
      )
      .catch(() => undefined);
    await flush();
    const key = keyRequest('leaf-1');
    // A request of the send that is still being created: held back with `SPARK_DEFER_MS`.
    const deferredRequest = signRequest({ ...sendJob('s-new'), method: 'prepareTransfer', request: { args: [{}] } });
    const held = holdAnswers(harness, [key]);
    await harness.deliver([key, deferredRequest]);
    expect(held.size).toBe(1);

    // The key answer ends after the held-back request set its pause.
    held.get(key.id)?.resolve(undefined);
    await flush();
    expect(harness.outcome(key)).toBe('signed');
    expect(harness.api.sparkSignRequests).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(SPARK_DEFER_MS - 1);
    expect(harness.api.sparkSignRequests).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await flush();
    expect(harness.api.sparkSignRequests).toHaveBeenCalledTimes(2);
    await harness.session.disconnect();
  });
});

describe('a failed key answer', () => {
  it('loses none of the others, ends the round as a failed answer and retries as before', async () => {
    const harness = await startSession();
    const keys = [keyRequest('leaf-1'), keyRequest('leaf-2'), keyRequest('leaf-3')];
    const signing = claimOf('leaf-c1', TRANSFER);
    const after = claimOf('leaf-c2', OTHER_TRANSFER);
    const signingAnswer = deferred<undefined>();
    harness.api.sparkAnswerSignRequest.mockImplementation(async (id: string) => {
      if (id === keys[0].id) throw apiError('Internal', 500);
      if (id === signing.id) return signingAnswer.promise;
      return undefined;
    });
    await harness.deliver([...keys, signing, after]);
    // The key answers ran beside the signing request; the first failed, and the others were answered all the same.
    expect(new Set(harness.api.sparkAnswerSignRequest.mock.calls.map(([id]) => id))).toEqual(
      new Set([keys[0].id, keys[1].id, keys[2].id, signing.id]),
    );
    expect(harness.session.sessionState).toEqual({ status: 'running', attempt: 0 });
    signingAnswer.resolve(undefined);
    await flush();

    // Nothing more is handled in that round; the session is announced again after the back-off.
    expect(harness.signers.sparkSigner.prepareClaim).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkAnswerSignRequest.mock.calls.map(([id]) => id)).not.toContain(after.id);
    expect(harness.session.sessionState).toEqual({ status: 'retrying', attempt: 1 });
    expect(harness.api.sparkStartSession).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(harness.api.sparkStartSession).toHaveBeenCalledTimes(2);
    expect(harness.session.sessionState).toEqual({ status: 'running', attempt: 0 });

    // The key request whose answer failed comes again with the next poll and is answered.
    harness.api.sparkAnswerSignRequest.mockImplementation(async () => undefined);
    await harness.deliver([keys[0]]);
    expect(harness.session.sessionState).toEqual({ status: 'running', attempt: 0 });
    expect(harness.api.sparkAnswerSignRequest.mock.calls.filter(([id]) => id === keys[0].id)).toHaveLength(2);
    await harness.session.disconnect();
  });

  it('waits for the running key answers when a signing request fails the round', async () => {
    const harness = await startSession();
    const keys = [keyRequest('leaf-1'), keyRequest('leaf-2')];
    const failing = claimOf('leaf-c1', TRANSFER);
    const held = new Map<string, ReturnType<typeof deferred<undefined>>>();
    // The key answers are held; the answer of the signing request fails.
    harness.api.sparkAnswerSignRequest.mockImplementation(async (id: string) => {
      if (id === failing.id) throw apiError('Internal', 500);
      const answer = deferred<undefined>();
      held.set(id, answer);
      return answer.promise;
    });
    await harness.deliver([...keys, failing]);
    expect(held.size).toBe(2);
    // The round waits for its key answers before it fails.
    expect(harness.session.sessionState).toEqual({ status: 'running', attempt: 0 });
    held.forEach((answer) => answer.resolve(undefined));
    await flush();
    keys.forEach((key) => expect(harness.outcome(key)).toBe('signed'));
    expect(harness.session.sessionState).toEqual({ status: 'retrying', attempt: 1 });
    await harness.session.disconnect();
  });
});

describe('the session ends while key answers run', () => {
  it('refuses with locked what is answered after a lock, also a key request that was still waiting', async () => {
    const keys = katKeys();
    const harness = await startSession({ keys });
    const derived: ReturnType<typeof deferred<unknown>>[] = [];
    harness.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(() => {
      const key = deferred<unknown>();
      derived.push(key);
      return key.promise;
    });
    const requests = ['a', 'b', 'c', 'd', 'e'].map((id) => keyRequest(`leaf-${id}`));
    await harness.deliver(requests);
    expect(derived).toHaveLength(SPARK_PARALLEL_KEY_ANSWERS);

    keys.wipe();
    derived.forEach((key) => key.resolve(bytesOf(ownLeafKey('leaf'))));
    await flush();
    expect(harness.api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    requests.forEach((request) => expect(harness.outcome(request)).toBe('refused: locked'));
    // The waiting one was refused before its key was derived.
    expect(derived).toHaveLength(SPARK_PARALLEL_KEY_ANSWERS);
    expect(harness.session.sessionState).toEqual({ status: 'stopped', attempt: 0, error: 'locked' });
  });

  it.each([
    ['a disconnect', (harness: Harness) => harness.session.disconnect()],
    ['a new connect with another key ring', (harness: Harness) => harness.reconnect(otherKeys())],
    ['a new connect with the same key ring', (harness: Harness) => harness.reconnect(katKeys())],
  ])('sends nothing for the session of before after %s', async (_label, end) => {
    const harness = await startSession();
    const derived: ReturnType<typeof deferred<unknown>>[] = [];
    harness.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(() => {
      const key = deferred<unknown>();
      derived.push(key);
      return key.promise;
    });
    const requests = ['a', 'b', 'c', 'd', 'e'].map((id) => keyRequest(`leaf-${id}`));
    await harness.deliver(requests);
    await end(harness);

    // One key arrives, one signer call fails, the others never answer: nothing is sent for any of them.
    derived[0].resolve(bytesOf(ownLeafKey('leaf-a')));
    derived[1].reject(new Error('the signer failed'));
    await flush();
    const ids = requests.map((request) => request.id);
    expect(harness.api.sparkAnswerSignRequest.mock.calls.filter(([id]) => ids.includes(id))).toEqual([]);
    expect(harness.api.sparkRefuseSignRequest.mock.calls.filter(([id]) => ids.includes(id))).toEqual([]);
    expect(harness.signers.sparkSigner.getPublicKeyForLeaf).toHaveBeenCalledTimes(SPARK_PARALLEL_KEY_ANSWERS);
    expect(harness.otherSigners.sparkSigner.getPublicKeyForLeaf).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });
});

// CONTRIBUTING.md, "Password wallets are equal to PRF wallets", point 5: run with a PRF ring and a password ring.
const PRF_MNEMONIC = mnemonicFromPrfV1(new Uint8Array(PRF_OUTPUT_BYTES).fill(7));
describe.each([
  ['a PRF session', () => KeyRing.fromMnemonic(PRF_MNEMONIC, { bitcoinNetwork: 'mainnet' })],
  ['a password session', () => KeyRing.fromMnemonic(KAT_MNEMONIC, { bitcoinNetwork: 'mainnet' })],
])('with %s', (_session, ring) => {
  /** A session for the ring `keys`, whose fake signers have the identity of that ring; with the signers to watch. */
  async function startFor(keys: KeyRing) {
    const signers = fakeSigners(bytesToHex(keys.sparkIdentity().publicKey));
    const loader = { load: jest.fn(async () => ({ defaultExternalSigners: (): SdkExternalSigners => signers })) };
    const harness = await startSession({ keys, session: { loader } });
    expect(harness.session.sessionState).toEqual({ status: 'running', attempt: 0 });
    return { harness, signers };
  }

  it('answers the key requests of one poll in parallel, all of them', async () => {
    const { harness, signers } = await startFor(ring());
    const keys = ['leaf-1', 'leaf-2', 'leaf-3'].map((id) => keyRequest(id));
    const held = holdAnswers(harness, keys);
    await harness.deliver(keys);
    expect(held.size).toBe(3);
    held.forEach((answer) => answer.resolve(undefined));
    await flush();
    keys.forEach((key, i) => expect(harness.answerOf(key)).toEqual(bytesOf(ownLeafKey(`leaf-${i + 1}`))));
    expect(signers.sparkSigner.getPublicKeyForLeaf).toHaveBeenCalledTimes(3);
    await harness.session.disconnect();
  });

  it('refuses with locked what is answered after a lock', async () => {
    const keys = ring();
    const { harness, signers } = await startFor(keys);
    const derived: ReturnType<typeof deferred<unknown>>[] = [];
    signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(() => {
      const key = deferred<unknown>();
      derived.push(key);
      return key.promise;
    });
    const requests = ['a', 'b'].map((id) => keyRequest(`leaf-${id}`));
    await harness.deliver(requests);
    keys.wipe();
    derived.forEach((key) => key.resolve(bytesOf(ownLeafKey('leaf'))));
    await flush();
    expect(harness.api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    requests.forEach((request) => expect(harness.outcome(request)).toBe('refused: locked'));
  });

  it('sends nothing for the session of before after a disconnect', async () => {
    const { harness, signers } = await startFor(ring());
    const derived: ReturnType<typeof deferred<unknown>>[] = [];
    signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(() => {
      const key = deferred<unknown>();
      derived.push(key);
      return key.promise;
    });
    await harness.deliver([keyRequest('leaf-a'), keyRequest('leaf-b')]);
    await harness.session.disconnect();
    derived.forEach((key) => key.resolve(bytesOf(ownLeafKey('leaf'))));
    await flush();
    expect(harness.api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSignRequest).not.toHaveBeenCalled();
  });
});
