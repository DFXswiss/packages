import fixture from '../fixtures/derivation-v1.json';
import addressVectors from '../fixtures/lightning-address-v1.json';
import type { WalletSparkSignRequest } from '@dfx.swiss/core';
import {
  LIGHTNING_ADDRESS_MISMATCH,
  SPARK_ADDRESS_READ_TIMEOUT_MS,
  SPARK_ADDRESS_RETRY_MAX_MS,
  SPARK_DEFER_MS,
  SPARK_MAX_STARTED,
  SPARK_POLL_WAIT_SECONDS,
  SPARK_REQUEST_POLL_MS,
  SparkDeviceSession,
  SparkDeviceSessionOptions,
  SparkDeviceState,
  SparkSignOutcome,
} from '../../spark/device/spark-device-session';
import { SparkSdkUnavailableError } from '../../spark/loader';
import { KeyRing } from '../../derivation/keyring';
import { mnemonicFromPrfV1, PRF_OUTPUT_BYTES } from '../../derivation/v1';
import {
  lightningAddressName,
  lightningAddressOf,
  lightningAddressRegisterMessage,
} from '../../spark/lightning-address';
import { bytesToHex, utf8ToBytes } from '../../util/bytes';
import { WalletError } from '../../util/errors';
import {
  apiError,
  claimRequest,
  FAKE_ACCOUNT_ID,
  FAKE_CHALLENGE,
  fakeLoader,
  fakeModule,
  fakeSigners,
  fakeWalletApi,
  KAT_IDENTITY,
  KAT_MNEMONIC,
  katKeys,
  katSignMessage,
  katLoginChallengeHex,
  OTHER_IDENTITY,
  OPERATOR_RECIPIENTS,
  seenLeafRequest,
  FAKE_PAYMENT_HASH,
  withRequestContext,
} from './fake-signers';
import { refundJob } from './session-harness';
import { invoiceFor } from './bolt11-vectors';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const RECEIVER = fixture.vectors[1].spark;

/**
 * A `prepareClaim` request as JSON gives it, whose `operatorRecipients` and `threshold` are not its own: they stand
 * under the key `__proto__`. Copied key by key into a plain object, they would become its prototype, and the check
 * of the pinned operators would pass on fields the request inherits.
 */
const PROTO_CLAIM: unknown = (() => {
  const { operatorRecipients, threshold, ...own } = claimRequest('01a26576-a3f9-7f03-8dc2-a1264c16aaad');
  return JSON.parse(
    `{"__proto__": ${JSON.stringify({ operatorRecipients, threshold })}, ${JSON.stringify(own).slice(1)}`,
  );
})();

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0);
}

let nextId = 0;

function signRequest(change: Partial<WalletSparkSignRequest> = {}): WalletSparkSignRequest {
  nextId++;
  return withRequestContext({
    id: `0193002d-0000-7000-8000-${String(nextId).padStart(12, '0')}`,
    job: 'session',
    jobRef: null,
    signer: 'spark',
    method: 'signAuthenticationChallenge',
    // A login challenge of an operator for this wallet, of now: the one thing this method signs.
    request: { args: [{ $bytes: katLoginChallengeHex() }] },
    createdAt: new Date(Date.now()).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...change,
  });
}

function environment(visible = true, online = true) {
  const state = { visible, online };
  const listeners = new Set<() => void>();
  return {
    listeners,
    visible: () => state.visible,
    online: () => state.online,
    subscribe: jest.fn((listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    set(change: Partial<typeof state>) {
      Object.assign(state, change);
      listeners.forEach((listener) => listener());
    },
  };
}

/** Controls the long poll: every `sparkSignRequests` call waits until the test answers it. */
function polls(api: ReturnType<typeof fakeWalletApi>) {
  const waiting: Deferred<{ requests: WalletSparkSignRequest[] }>[] = [];
  api.sparkSignRequests.mockImplementation(() => {
    const next = deferred<{ requests: WalletSparkSignRequest[] }>();
    waiting.push(next);
    return next.promise;
  });
  const take = async () => {
    await flush();
    const next = waiting.shift();
    if (!next) throw new Error('no poll is waiting');
    return next;
  };
  return {
    get waiting() {
      return waiting.length;
    },
    async respond(requests: WalletSparkSignRequest[]) {
      (await take()).resolve({ requests });
      await flush();
    },
    async fail(error: unknown) {
      (await take()).reject(error);
      await flush();
    },
  };
}

async function start(options: Partial<SparkDeviceSessionOptions> = {}, connect = true) {
  const api = fakeWalletApi();
  const signers = fakeSigners();
  const loader = fakeLoader(fakeModule(signers));
  const env = environment();
  const poll = polls(api);
  const session = new SparkDeviceSession({
    enabled: true,
    api,
    loader,
    environment: env,
    token: 'tok',
    accountId: FAKE_ACCOUNT_ID,
    random: () => 0.5,
    ...options,
  });
  const keys = katKeys();
  const states: SparkDeviceState[] = [];
  const outcomes: SparkSignOutcome[] = [];
  session.on('state', (state) => states.push(state));
  session.on('signRequest', (outcome) => outcomes.push(outcome));
  if (connect) {
    await session.connect(keys);
    await flush();
    // The session start signed its identity proof (spark-device-session-proof.test.ts); the tests here look at
    // what is signed afterwards.
    signers.sparkSigner.signMessage.mockClear();
  }
  return { api, signers, loader, env, poll, session, keys, states, outcomes };
}

/** Spark signer methods other than the identity read of `open`. */
function signingCalls(signers: ReturnType<typeof fakeSigners>): string[] {
  return Object.entries(signers.sparkSigner)
    .filter(([name, mock]) => name !== 'getIdentityPublicKey' && name !== 'free' && mock.mock.calls.length > 0)
    .map(([name]) => name);
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('SparkDeviceSession: loop', () => {
  it('opens the signer, announces the session and long-polls with the wallet token', async () => {
    const { api, loader, session, states, env } = await start();
    expect(loader.load).toHaveBeenCalledTimes(1);
    expect(api.sparkStartSession).toHaveBeenCalledWith(
      {
        identityPublicKey: KAT_IDENTITY,
        challenge: FAKE_CHALLENGE,
        signature: expect.stringMatching(/^[0-9a-f]{128}$/),
      },
      'tok',
    );
    expect(api.sparkSignRequests).toHaveBeenCalledWith(SPARK_POLL_WAIT_SECONDS, 'tok');
    expect(session.sessionState).toEqual({ status: 'running', attempt: 0 });
    expect(states).toEqual([
      { status: 'starting', attempt: 0 },
      { status: 'running', attempt: 0 },
    ]);
    expect(env.listeners.size).toBe(1);
  });

  it('signs an allowed request with the decoded arguments and answers with the encoded result', async () => {
    const { api, signers, poll, outcomes } = await start();
    signers.sparkSigner.signAuthenticationChallenge.mockResolvedValue({ value: BigInt(5), raw: new Uint8Array([1]) });
    const request = signRequest();
    await poll.respond([request]);
    expect(signers.sparkSigner.signAuthenticationChallenge).toHaveBeenCalledWith(
      Uint8Array.from(Buffer.from(katLoginChallengeHex(NOW), 'hex')),
    );
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledWith(
      request.id,
      { answer: { value: { $bigint: '5' }, raw: { $bytes: '01' } } },
      'tok',
    );
    expect(outcomes).toEqual([
      { id: request.id, job: 'session', method: 'signAuthenticationChallenge', outcome: 'signed' },
    ]);
    expect(poll.waiting).toBe(1);
  });

  it.each([
    ['a message', { method: 'signMessage', request: { args: [{ $bytes: '00' }] } }, 'policy'],
    ['an unknown method', { method: 'exportSeed', request: { args: [] } }, 'unknown-method'],
    [
      'the Breez signer on m',
      { signer: 'breez', method: 'signEcdsa', request: { args: [{ bytes: [1] }, 'm'] } },
      'policy',
    ],
    ['a request without envelope', { request: null }, 'invalid-request'],
    ['arguments that are not a list', { request: { args: {} } }, 'invalid-request'],
    ['broken tagged bytes', { request: { args: [{ $bytes: 'XYZ' }] } }, 'invalid-request'],
    [
      'an argument with a __proto__ key',
      { request: { args: [JSON.parse('{"__proto__": {"a": 1}}')] } },
      'invalid-request',
    ],
    [
      'a claim whose operators and threshold come through __proto__',
      { job: 'claim', method: 'prepareClaim', request: { args: [PROTO_CLAIM] } },
      'invalid-request',
    ],
    [
      'a receive this device did not start',
      {
        job: 'receive',
        jobRef: 'r-x',
        method: 'prepareLightningReceive',
        request: { args: [{ operatorRecipients: OPERATOR_RECIPIENTS, threshold: 2 }] },
      },
      'policy',
    ],
  ])('refuses %s without signing', async (_label, change, code) => {
    const { api, signers, poll, outcomes } = await start();
    const request = signRequest(change as Partial<WalletSparkSignRequest>);
    await poll.respond([request]);
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code }, 'tok');
    expect(api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    expect(signingCalls(signers)).toEqual([]);
    expect(Object.values(signers.breezSigner).every((mock) => mock.mock.calls.length === 0)).toBe(true);
    expect(outcomes[0]).toMatchObject({ outcome: 'refused', code });
  });

  it.each([
    [
      'the signer fails',
      (signers: ReturnType<typeof fakeSigners>) => signers.sparkSigner.signFrost.mockRejectedValue(new Error('x')),
    ],
    [
      'the result cannot be encoded',
      (signers: ReturnType<typeof fakeSigners>) => signers.sparkSigner.signFrost.mockResolvedValue(new Date(0)),
    ],
  ])('refuses as invalid-request when %s', async (_label, prepare) => {
    const { api, signers, poll } = await start();
    prepare(signers);
    // The claim that brought the leaf: the device signs FROST jobs only for leaves of a request it answered.
    await poll.respond([signRequest({ job: 'claim', method: 'prepareClaim', request: seenLeafRequest('leaf') })]);
    api.sparkAnswerSignRequest.mockClear();
    // The hash of the refund that pays the wallet's own key of that leaf: the one the device computed for the claim.
    const jobs = [refundJob('claim', 'leaf')];
    const request = signRequest({ job: 'claim', method: 'signFrost', request: { args: [jobs] } });
    await poll.respond([request]);
    expect(signers.sparkSigner.signFrost).toHaveBeenCalledWith(jobs);
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code: 'invalid-request' }, 'tok');
    expect(api.sparkAnswerSignRequest).not.toHaveBeenCalled();
  });

  it('skips an expired request', async () => {
    const { api, signers, poll } = await start();
    await poll.respond([signRequest({ expiresAt: new Date(NOW).toISOString() })]);
    expect(api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    expect(api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    expect(signingCalls(signers)).toEqual([]);
    expect(poll.waiting).toBe(1);
  });

  it('ignores an answer the server no longer takes and goes on', async () => {
    const { api, poll, session } = await start();
    api.sparkAnswerSignRequest.mockRejectedValueOnce(apiError('SparkRequestExpired', 410));
    api.sparkRefuseSignRequest.mockRejectedValueOnce(apiError('SparkRequestClosed'));
    await poll.respond([signRequest(), signRequest({ method: 'signMessage' })]);
    expect(session.sessionState.status).toBe('running');
    expect(api.sparkSignRequests).toHaveBeenCalledTimes(2);
  });

  it('backs off after an error and announces the session again, without reopening the signer', async () => {
    const { api, loader, poll, session } = await start();
    api.sparkAnswerSignRequest.mockRejectedValueOnce(apiError('Internal', 500));
    await poll.respond([signRequest()]);
    expect(session.sessionState).toEqual({ status: 'retrying', attempt: 1 });
    await jest.advanceTimersByTimeAsync(1_999);
    expect(api.sparkStartSession).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await flush();
    expect(api.sparkStartSession).toHaveBeenCalledTimes(2);
    expect(loader.load).toHaveBeenCalledTimes(1);
    expect(session.sessionState).toEqual({ status: 'running', attempt: 0 });
  });

  it('announces an ended session again at once, and backs off if that does not help', async () => {
    const { api, poll, session } = await start();
    await poll.fail(apiError('SparkSessionRequired'));
    expect(api.sparkStartSession).toHaveBeenCalledTimes(2);
    expect(session.sessionState.status).toBe('running');
    await poll.fail(apiError('SparkSessionRequired'));
    expect(session.sessionState).toEqual({ status: 'retrying', attempt: 2 });
  });

  it('retries a failed SDK load with backoff', async () => {
    const { loader, session, states } = await start({}, false);
    loader.load.mockRejectedValueOnce(new SparkSdkUnavailableError('TypeError'));
    await session.connect(katKeys());
    await flush();
    expect(session.sessionState).toEqual({ status: 'retrying', attempt: 1 });
    await jest.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(session.sessionState).toEqual({ status: 'running', attempt: 0 });
    expect(states.map((state) => state.status)).toEqual(['starting', 'retrying', 'running']);
  });

  it.each([
    ['WalletFamilyDisabled', 403, 'family-disabled'],
    ['SparkIdentityMismatch', 409, 'identity-mismatch'],
    ['SparkAddressMissing', 409, 'address-missing'],
    ['SessionInvalid', 401, 'unauthorized'],
    ['SessionRequired', 401, 'unauthorized'],
  ])('stops for good when wallet-api answers %s', async (code, status, error) => {
    const { api, signers, session, env } = await start({}, false);
    api.sparkStartSession.mockRejectedValue(apiError(code, status));
    await session.connect(katKeys());
    await flush();
    expect(session.sessionState).toEqual({ status: 'stopped', attempt: 0, error });
    expect(signers.free).toHaveBeenCalled();
    expect(api.sparkSignRequests).not.toHaveBeenCalled();
    expect(api.sparkEndSession).not.toHaveBeenCalled();
    expect(env.listeners.size).toBe(0);
  });

  it('ends the open session when it stops during the poll', async () => {
    const { api, poll, session } = await start();
    await poll.fail(apiError('WalletFamilyDisabled', 403));
    expect(session.sessionState.error).toBe('family-disabled');
    expect(api.sparkEndSession).toHaveBeenCalledWith('tok');
  });

  it('stops when the SDK identity is not the wallet identity', async () => {
    const { api, loader, session } = await start({}, false);
    loader.load.mockResolvedValue(fakeModule(fakeSigners(OTHER_IDENTITY)));
    await session.connect(katKeys());
    await flush();
    expect(session.sessionState).toEqual({ status: 'stopped', attempt: 0, error: 'identity-mismatch' });
    expect(api.sparkStartSession).not.toHaveBeenCalled();
  });

  it('refuses with locked and stops when the key ring is wiped', async () => {
    const { api, signers, poll, session, keys, env } = await start();
    keys.wipe();
    const [first, second] = [signRequest(), signRequest()];
    await poll.respond([first, second]);
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(first.id, { code: 'locked' }, 'tok');
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(second.id, { code: 'locked' }, 'tok');
    expect(signingCalls(signers)).toEqual([]);
    expect(session.sessionState).toEqual({ status: 'stopped', attempt: 0, error: 'locked' });
    expect(api.sparkEndSession).toHaveBeenCalled();
    expect(signers.free).toHaveBeenCalled();
    expect(env.listeners.size).toBe(0);
  });

  it('does not start with a wiped key ring', async () => {
    const { loader, session } = await start({}, false);
    const keys = katKeys();
    keys.wipe();
    await session.connect(keys);
    await flush();
    expect(session.sessionState.error).toBe('locked');
    expect(loader.load).not.toHaveBeenCalled();
  });

  it('does not start while the page is hidden and starts once it is visible', async () => {
    const { api, loader, session, env } = await start({}, false);
    env.set({ visible: false });
    await session.connect(katKeys());
    await flush();
    expect(session.sessionState.status).toBe('paused');
    expect(loader.load).not.toHaveBeenCalled();
    expect(api.sparkStartSession).not.toHaveBeenCalled();

    env.set({ visible: true });
    await flush();
    expect(session.sessionState.status).toBe('running');
  });

  it('pauses after the running poll, frees the signer and resumes with a new session', async () => {
    const { api, loader, signers, poll, session, env } = await start();
    env.set({ online: false });
    expect(session.sessionState.status).toBe('running');
    await poll.respond([]);
    expect(session.sessionState.status).toBe('paused');
    expect(api.sparkEndSession).toHaveBeenCalledTimes(1);
    expect(signers.free).toHaveBeenCalled();

    env.set({ online: true });
    await flush();
    expect(session.sessionState.status).toBe('running');
    expect(loader.load).toHaveBeenCalledTimes(2);
    expect(api.sparkStartSession).toHaveBeenCalledTimes(2);
  });

  it('does not answer a request whose signature arrives after a disconnect', async () => {
    const { api, signers, poll, session } = await start();
    const pending = deferred<unknown>();
    signers.sparkSigner.signFrost.mockReturnValue(pending.promise);
    await poll.respond([signRequest({ job: 'claim', method: 'prepareClaim', request: seenLeafRequest('leaf') })]);
    api.sparkAnswerSignRequest.mockClear();
    await poll.respond([
      signRequest({
        job: 'claim',
        method: 'signFrost',
        request: { args: [[refundJob('claim', 'leaf')]] },
      }),
    ]);
    await session.disconnect();
    pending.resolve({ bytes: [1] });
    await flush();
    expect(api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    expect(api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    expect(session.sessionState).toEqual({ status: 'idle', attempt: 0 });
  });
});

describe('SparkDeviceSession: connect and disconnect', () => {
  it('ends the session, frees the signer and ignores the poll that answers later', async () => {
    const { api, signers, poll, session, env } = await start();
    api.sparkEndSession.mockRejectedValue(apiError('Offline', 0)); // best effort: a failure changes nothing
    await session.disconnect();
    expect(api.sparkEndSession).toHaveBeenCalledWith('tok');
    expect(signers.free).toHaveBeenCalled();
    expect(session.sessionState).toEqual({ status: 'idle', attempt: 0 });
    expect(env.listeners.size).toBe(0);
    await poll.respond([signRequest()]);
    expect(api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    expect(session.sessionState.status).toBe('idle');
  });

  it('ignores a poll error after a disconnect', async () => {
    const { poll, session, states } = await start();
    await session.disconnect();
    await poll.fail(apiError('Internal', 500));
    expect(states.at(-1)).toEqual({ status: 'idle', attempt: 0 });
  });

  it('closes a signer that opens after a disconnect', async () => {
    const { api, loader, signers, session } = await start({}, false);
    const load = deferred<ReturnType<typeof fakeModule>>();
    loader.load.mockReturnValue(load.promise);
    await session.connect(katKeys());
    await session.disconnect();
    load.resolve(fakeModule(signers));
    await flush();
    expect(signers.free).toHaveBeenCalled();
    expect(api.sparkStartSession).not.toHaveBeenCalled();
  });

  it('ends a session announced during a disconnect', async () => {
    const { api, session } = await start({}, false);
    const announced = deferred<unknown>();
    api.sparkStartSession.mockReturnValue(announced.promise);
    api.sparkEndSession.mockRejectedValue(apiError('Offline', 0)); // best effort: a failure changes nothing
    await session.connect(katKeys());
    await flush();
    await session.disconnect();
    expect(api.sparkEndSession).not.toHaveBeenCalled();
    announced.resolve({});
    await flush();
    expect(api.sparkEndSession).toHaveBeenCalledTimes(1);
    expect(api.sparkSignRequests).not.toHaveBeenCalled();
  });

  it('stays idle when a disconnect comes while pausing', async () => {
    const { api, poll, session, env } = await start();
    const ended = deferred<undefined>();
    api.sparkEndSession.mockReturnValue(ended.promise);
    env.set({ visible: false });
    await poll.respond([]);
    await session.disconnect();
    ended.resolve(undefined);
    await flush();
    expect(session.sessionState).toEqual({ status: 'idle', attempt: 0 });
  });

  it('stays idle when a disconnect comes while stopping', async () => {
    const { api, poll, session } = await start();
    const ended = deferred<undefined>();
    api.sparkEndSession.mockReturnValue(ended.promise);
    await poll.fail(apiError('WalletFamilyDisabled', 403));
    await session.disconnect();
    ended.resolve(undefined);
    await flush();
    expect(session.sessionState).toEqual({ status: 'idle', attempt: 0 });
  });

  it('handles no further request of a batch after a disconnect', async () => {
    const { api, poll, session } = await start();
    const answered = deferred<undefined>();
    api.sparkAnswerSignRequest.mockReturnValueOnce(answered.promise);
    await poll.respond([signRequest(), signRequest()]);
    await session.disconnect();
    answered.resolve(undefined);
    await flush();
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledTimes(1);
  });

  it('lets the newest connect win', async () => {
    const { api, loader, poll, session } = await start();
    await session.connect(katKeys());
    await flush();
    expect(loader.load).toHaveBeenCalledTimes(2);
    await poll.respond([signRequest()]); // the first loop's poll: ignored
    expect(api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    await poll.respond([signRequest()]); // the second loop's poll
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledTimes(1);
  });

  it('runs with the browser environment and the clock by default', async () => {
    const api = fakeWalletApi();
    polls(api);
    const session = new SparkDeviceSession({
      enabled: true,
      api,
      loader: fakeLoader(),
      accountId: FAKE_ACCOUNT_ID,
    });
    await session.connect(katKeys());
    await flush();
    expect(session.sessionState.status).toBe('running');
    await session.disconnect();
  });

  it('removes a listener with the returned function', async () => {
    const { session } = await start({}, false);
    const listener = jest.fn();
    const off = session.on('state', listener);
    off();
    await session.connect(katKeys());
    await flush();
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('SparkDeviceSession: helpers', () => {
  function receiveRow(id: string, status = 'ready') {
    return {
      id,
      method: 'bolt11',
      amountSats: 1000,
      description: null,
      status,
      // The invoice of the payment hash the device's own signer made for the receive.
      paymentRequest: status === 'ready' ? invoiceFor(FAKE_PAYMENT_HASH) : null,
      errorCode: null,
      createdAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
    };
  }

  it('reads the wallet state and payments with the token', async () => {
    const { api, session } = await start({}, false);
    await session.state();
    expect(api.sparkState).toHaveBeenCalledWith('tok');
    await session.payments();
    expect(api.sparkPayments).toHaveBeenLastCalledWith({}, 'tok');
    await session.payments({ limit: 5 });
    expect(api.sparkPayments).toHaveBeenLastCalledWith({ limit: 5 }, 'tok');
  });

  it('refuses receive and send while the session is not running', async () => {
    const { session } = await start({}, false);
    for (const run of [
      () => session.receive({ method: 'bolt11', amountSats: 1 }),
      () => session.send({ destination: RECEIVER.address, amountSats: 1, maxTotalSats: 2 }, () => true),
    ]) {
      const error = await run().catch((caught: unknown) => caught);
      expect((error as WalletError).code).toBe('spark-session-not-running');
    }
  });

  it('creates a receive, waits until it is ready and signs only for it', async () => {
    const { api, signers, poll, session } = await start();
    api.sparkCreateReceive.mockResolvedValue(receiveRow('r-1', 'requested'));
    api.sparkReceive.mockResolvedValue(receiveRow('r-1'));
    const receiving = session.receive({ method: 'bolt11', amountSats: 1000 });
    await flush();
    expect(api.sparkCreateReceive).toHaveBeenCalledWith({ method: 'bolt11', amountSats: 1000 }, 'tok');
    await poll.respond([
      signRequest({
        job: 'receive',
        jobRef: 'r-1',
        method: 'prepareLightningReceive',
        request: { args: [{ operatorRecipients: OPERATOR_RECIPIENTS, threshold: 2 }] },
      }),
    ]);
    expect(signers.sparkSigner.prepareLightningReceive).toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(SPARK_REQUEST_POLL_MS);
    await expect(receiving).resolves.toMatchObject({ id: 'r-1', status: 'ready' });
    expect(api.sparkReceive).toHaveBeenCalledWith('r-1', 'tok');
  });

  it('holds back a request for a receive that is still being created, then signs it', async () => {
    const { api, signers, poll, session } = await start();
    const created = deferred<ReturnType<typeof receiveRow>>();
    api.sparkCreateReceive.mockReturnValue(created.promise);
    const receiving = session.receive({ method: 'bolt11', amountSats: 1000 });
    const request = signRequest({
      job: 'receive',
      jobRef: 'r-2',
      method: 'prepareLightningReceive',
      request: { args: [{ operatorRecipients: OPERATOR_RECIPIENTS, threshold: 2 }] },
    });
    await poll.respond([request]);
    expect(api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    expect(poll.waiting).toBe(0); // waiting before the next poll
    await jest.advanceTimersByTimeAsync(SPARK_DEFER_MS);
    created.resolve(receiveRow('r-2', 'requested'));
    api.sparkReceive.mockResolvedValue(receiveRow('r-2'));
    await flush();
    await poll.respond([request]);
    expect(signers.sparkSigner.prepareLightningReceive).toHaveBeenCalledTimes(1);
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledWith(request.id, expect.anything(), 'tok');
    await jest.advanceTimersByTimeAsync(SPARK_REQUEST_POLL_MS);
    await expect(receiving).resolves.toMatchObject({ id: 'r-2' });
  });

  it('reports a failed receive and a receive that is not ready in time', async () => {
    const { api, session } = await start();
    api.sparkCreateReceive.mockResolvedValueOnce(receiveRow('r-3', 'failed'));
    const failed = await session.receive({ method: 'bolt11' }).catch((caught: unknown) => caught);
    expect((failed as WalletError).code).toBe('spark-receive-failed');

    api.sparkCreateReceive.mockResolvedValueOnce(receiveRow('r-4', 'requested'));
    api.sparkReceive.mockResolvedValue(receiveRow('r-4', 'requested'));
    const late = session.receive({ method: 'bolt11' }, { timeoutMs: 1_500 }).catch((caught: unknown) => caught);
    await jest.advanceTimersByTimeAsync(3_000);
    expect(((await late) as WalletError).code).toBe('spark-timeout');
  });

  it(`remembers the newest ${SPARK_MAX_STARTED} receives only`, async () => {
    const { api, poll, session } = await start();
    // Receives that wait for their invoice: each is known from its creation on.
    api.sparkReceive.mockImplementation(async (id: string) => receiveRow(id, 'requested'));
    for (let i = 0; i <= SPARK_MAX_STARTED; i++) {
      api.sparkCreateReceive.mockResolvedValueOnce(receiveRow(`r-${i}`, 'requested'));
      void session.receive({ method: 'bolt11' }).catch(() => undefined);
      await flush();
    }
    const oldest = signRequest({
      job: 'receive',
      jobRef: 'r-0',
      method: 'prepareLightningReceive',
      request: { args: [{ operatorRecipients: OPERATOR_RECIPIENTS, threshold: 2 }] },
    });
    const newest = signRequest({
      job: 'receive',
      jobRef: `r-${SPARK_MAX_STARTED}`,
      method: 'prepareLightningReceive',
      request: { args: [{ operatorRecipients: OPERATOR_RECIPIENTS, threshold: 2 }] },
    });
    await poll.respond([oldest, newest]);
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(oldest.id, { code: 'policy' }, 'tok');
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledWith(newest.id, expect.anything(), 'tok');
  });
});

describe('SparkDeviceSession: Lightning address', () => {
  // The KAT wallet's identity is the first vector's; its name on the production domain is that vector's name.
  const OWN = addressVectors.vectors[0];
  const OTHER = addressVectors.vectors[1];
  const ROW = '0193002d-0000-7000-8000-0000000000a1';
  const NOW_S = NOW / 1000;
  const lines = (...fields: string[]) => fields.join('\n');
  const register = (name = OWN.name, descriptionHash = OWN.descriptionHash) =>
    lines('breez-lnurl:v2', 'register', 'dfx.swiss', name, descriptionHash, String(NOW_S));
  const TRANSFER_FROM = lines(
    'breez-lnurl:v2',
    'transfer-from',
    'dfx.swiss',
    OWN.name,
    KAT_IDENTITY,
    OTHER.identityPublicKey,
    String(NOW_S),
  );
  const addressRequest = (text = register(), jobRef: string | null = ROW) =>
    signRequest({
      job: 'address',
      jobRef,
      method: 'signMessage',
      request: { args: [{ $bytes: bytesToHex(utf8ToBytes(text)) }] },
    });

  it('uses the identity of the first vector for the KAT wallet', () => {
    expect(OWN.identityPublicKey).toBe(KAT_IDENTITY);
    expect(OWN.domain).toBe('dfx.swiss');
  });

  it('signs the register message of its own name for the row wallet-api answers pending with its id', async () => {
    const { api, signers, poll, outcomes } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockResolvedValue({ status: 'pending', id: ROW });
    const request = addressRequest();
    await poll.respond([request]);
    expect(api.sparkLightningAddress).toHaveBeenCalledWith('tok');
    expect(signers.sparkSigner.signMessage).toHaveBeenCalledWith(utf8ToBytes(register()));
    // The signature of the fake signer, which signs like the known-answer wallet.
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledWith(
      request.id,
      { answer: katSignMessage(utf8ToBytes(register())) },
      'tok',
    );
    expect(outcomes).toEqual([{ id: request.id, job: 'address', method: 'signMessage', outcome: 'signed' }]);
  });

  it.each([
    ['the row of another id', { status: 'pending', id: 'row-other' }, register()],
    ['a row without id', { status: 'pending' }, register()],
    ['a registered row', { status: 'registered', address: `${OWN.name}@dfx.swiss` }, register()],
    ['a failed row', { status: 'failed', errorCode: 'sign-timeout' }, register()],
    ['the name of another identity', { status: 'pending', id: ROW }, register(OTHER.name, OTHER.descriptionHash)],
    ['a transfer-from', { status: 'pending', id: ROW }, TRANSFER_FROM],
  ])('refuses %s without signing', async (_label, row, text) => {
    const { api, signers, poll } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockResolvedValue(row);
    const request = addressRequest(text);
    await poll.respond([request]);
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code: 'policy' }, 'tok');
    expect(signingCalls(signers)).toEqual([]);
  });

  it('refuses without signing when wallet-api cannot answer the row', async () => {
    const { api, signers, poll } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockRejectedValue(apiError('WalletFeatureDisabled', 403));
    const request = addressRequest();
    await poll.respond([request]);
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code: 'policy' }, 'tok');
    expect(signingCalls(signers)).toEqual([]);
  });

  it.each([
    ['without an environment', {}],
    ['on stg, which has no address domain', { env: 'stg' as const }],
    ['on loc, which has no address domain', { env: 'loc' as const }],
  ])('signs no register %s and does not read the row', async (_label, options) => {
    const { api, signers, poll } = await start(options);
    api.sparkLightningAddress.mockResolvedValue({ status: 'pending', id: ROW });
    const request = addressRequest();
    await poll.respond([request]);
    expect(api.sparkLightningAddress).not.toHaveBeenCalled();
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code: 'policy' }, 'tok');
    expect(signingCalls(signers)).toEqual([]);
  });

  it.each([
    ['disconnect', (session: SparkDeviceSession) => session.disconnect()],
    ['a new connect', (session: SparkDeviceSession) => session.connect(katKeys())],
  ])('answers nothing for a request of the job address whose row read outlasts %s', async (_label, change) => {
    const { api, signers, poll, session } = await start({ env: 'prd' });
    const row = deferred<unknown>();
    api.sparkLightningAddress.mockReturnValue(row.promise);
    const request = addressRequest();
    await poll.respond([request]);
    await change(session);
    row.resolve({ status: 'registered', address: `${OWN.name}@dfx.swiss` });
    await flush();
    expect(api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    expect(api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    expect(signingCalls(signers)).toEqual([]);
    await session.disconnect();
  });

  it('refuses with locked and signs nothing when the wallet locks while the row is read', async () => {
    const { api, signers, poll, keys } = await start({ env: 'prd' });
    const row = deferred<unknown>();
    api.sparkLightningAddress.mockReturnValue(row.promise);
    const request = addressRequest();
    await poll.respond([request]);
    keys.wipe();
    row.resolve({ status: 'pending', id: ROW });
    await flush();
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code: 'locked' }, 'tok');
    expect(api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    expect(signingCalls(signers)).toEqual([]);
  });

  it('reads the row only for the job address', async () => {
    const { api, poll } = await start({ env: 'prd' });
    await poll.respond([signRequest()]);
    expect(api.sparkLightningAddress).not.toHaveBeenCalled();
  });

  it('shows a registered address only when it equals its own derivation', async () => {
    const { api, session } = await start({ env: 'prd' }, false);
    await session.connect(katKeys());
    const seen: unknown[] = [];
    session.on('lightningAddress', (state) => seen.push(state));
    api.sparkLightningAddress.mockResolvedValue({ status: 'registered', address: `${OWN.name}@dfx.swiss` });
    await expect(session.lightningAddress()).resolves.toEqual({
      status: 'registered',
      address: `${OWN.name}@dfx.swiss`,
    });
    expect(session.lightningAddressState).toEqual({ status: 'registered', address: `${OWN.name}@dfx.swiss` });
    expect(api.sparkLightningAddress).toHaveBeenCalledWith('tok');
    // The same answer again changes nothing and emits nothing.
    await session.lightningAddress();
    expect(seen).toEqual([{ status: 'registered', address: `${OWN.name}@dfx.swiss` }]);

    api.sparkLightningAddress.mockResolvedValue({ status: 'registered', address: `${OTHER.name}@dfx.swiss` });
    await expect(session.lightningAddress()).resolves.toEqual({
      status: 'failed',
      errorCode: LIGHTNING_ADDRESS_MISMATCH,
    });
    api.sparkLightningAddress.mockResolvedValue({ status: 'registered', address: `${OWN.name}@example.com` });
    await expect(session.lightningAddress()).resolves.toEqual({ status: 'failed', errorCode: 'address-mismatch' });
    expect(seen).toHaveLength(2);
    await session.disconnect();
  });

  it.each([
    ['pending without a row', { status: 'pending' }, { status: 'pending' }],
    ['pending with its row, never the computed name', { status: 'pending', id: ROW }, { status: 'pending' }],
    [
      'failed with its code',
      { status: 'failed', errorCode: 'name-taken' },
      { status: 'failed', errorCode: 'name-taken' },
    ],
  ])('answers %s', async (_label, row, expected) => {
    const { api, session } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockResolvedValue(row);
    await expect(session.lightningAddress()).resolves.toEqual(expected);
    await session.disconnect();
  });

  it.each(['WalletFeatureDisabled', 'WalletFamilyDisabled'])('answers off for %s', async (code) => {
    const { api, session } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockRejectedValue(apiError(code, 403));
    await expect(session.lightningAddress()).resolves.toEqual({ status: 'off' });
    await session.disconnect();
  });

  it('answers off without reading wallet-api when the environment has no address domain', async () => {
    for (const options of [{}, { env: 'stg' as const }]) {
      const { api, session } = await start(options);
      await expect(session.lightningAddress()).resolves.toEqual({ status: 'off' });
      expect(api.sparkLightningAddress).not.toHaveBeenCalled();
      await session.disconnect();
    }
  });

  it('passes on any other error of wallet-api', async () => {
    const { api, session } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockRejectedValue(apiError('SessionInvalid', 401));
    await expect(session.lightningAddress()).rejects.toMatchObject({ code: 'SessionInvalid' });
    expect(session.lightningAddressState).toBeUndefined();
    await session.disconnect();
  });

  it('needs the key ring of connect and forgets the address on disconnect', async () => {
    const { api, session } = await start({ env: 'prd' }, false);
    const error = await session.lightningAddress().catch((caught: unknown) => caught);
    expect((error as WalletError).code).toBe('spark-session-not-running');
    expect(api.sparkLightningAddress).not.toHaveBeenCalled();

    await session.connect(katKeys());
    await session.lightningAddress();
    expect(session.lightningAddressState).toEqual({ status: 'pending' });
    await session.disconnect();
    expect(session.lightningAddressState).toBeUndefined();
  });

  it('keeps only the answer of the newest read when two reads overlap', async () => {
    const { api, session } = await start({ env: 'prd' });
    const seen: unknown[] = [];
    session.on('lightningAddress', (state) => seen.push(state));
    const older = deferred<unknown>();
    const registered = { status: 'registered', address: `${OWN.name}@dfx.swiss` };
    api.sparkLightningAddress.mockReturnValueOnce(older.promise).mockResolvedValueOnce(registered);
    const first = session.lightningAddress();
    await expect(session.lightningAddress()).resolves.toEqual(registered);
    older.resolve({ status: 'pending', id: ROW });
    await expect(first).resolves.toEqual({ status: 'pending' });
    expect(session.lightningAddressState).toEqual(registered);
    expect(seen).toEqual([registered]);
    await session.disconnect();
  });

  it('keeps no answer that arrives after disconnect', async () => {
    const { api, session } = await start({ env: 'prd' });
    const seen: unknown[] = [];
    session.on('lightningAddress', (state) => seen.push(state));
    const answer = deferred<unknown>();
    api.sparkLightningAddress.mockReturnValue(answer.promise);
    const reading = session.lightningAddress().catch((caught: unknown) => caught);
    await session.disconnect();
    answer.resolve({ status: 'registered', address: `${OWN.name}@dfx.swiss` });
    expect(((await reading) as WalletError).code).toBe('spark-session-not-running');
    expect(session.lightningAddressState).toBeUndefined();
    expect(seen).toEqual([]);
  });

  it.each([
    ['disconnect', (session: SparkDeviceSession) => session.disconnect()],
    ['a new connect', (session: SparkDeviceSession) => session.connect(katKeys())],
  ])('answers spark-session-not-running for a refusal that arrives after %s', async (_label, change) => {
    const { api, session } = await start({ env: 'prd' });
    const answer = deferred<unknown>();
    api.sparkLightningAddress.mockReturnValue(answer.promise);
    const reading = session.lightningAddress().catch((caught: unknown) => caught);
    await change(session);
    answer.reject(apiError('SessionInvalid', 401));
    expect(((await reading) as WalletError).code).toBe('spark-session-not-running');
    expect(session.lightningAddressState).toBeUndefined();
    await session.disconnect();
  });

  // CONTRIBUTING.md, "Password wallets are equal to PRF wallets", point 5: run with a PRF ring and a password ring.
  const PRF_MNEMONIC = mnemonicFromPrfV1(new Uint8Array(PRF_OUTPUT_BYTES).fill(7));
  describe.each([
    ['a PRF session', () => KeyRing.fromMnemonic(PRF_MNEMONIC, { bitcoinNetwork: 'mainnet' })],
    ['a password session', () => KeyRing.fromMnemonic(KAT_MNEMONIC, { bitcoinNetwork: 'mainnet' })],
  ])('with %s', (_session, ring) => {
    it('shows the address of its own identity and no other', async () => {
      const keys = ring();
      const identity = bytesToHex(keys.sparkIdentity().publicKey);
      const own = lightningAddressOf('dfx.swiss', identity);
      const signers = fakeSigners(identity);
      const { api, session } = await start({ env: 'prd', loader: fakeLoader(fakeModule(signers)) }, false);
      await session.connect(keys);
      api.sparkLightningAddress.mockResolvedValue({ status: 'registered', address: own });
      await expect(session.lightningAddress()).resolves.toEqual({ status: 'registered', address: own });
      // The generator point: an identity no wallet of these tests has.
      const other = lightningAddressOf('dfx.swiss', addressVectors.vectors[3].identityPublicKey);
      api.sparkLightningAddress.mockResolvedValue({ status: 'registered', address: other });
      await expect(session.lightningAddress()).resolves.toEqual({ status: 'failed', errorCode: 'address-mismatch' });
      await session.disconnect();
    });
  });
});

describe('SparkDeviceSession: Lightning address', () => {
  // The KAT wallet's identity is the first vector's; its name on the production domain is that vector's name.
  const OWN = addressVectors.vectors[0];
  const OTHER = addressVectors.vectors[1];
  const ROW = '0193002d-0000-7000-8000-0000000000a1';
  const NOW_S = NOW / 1000;
  const lines = (...fields: string[]) => fields.join('\n');
  const register = (name = OWN.name, descriptionHash = OWN.descriptionHash) =>
    lines('breez-lnurl:v2', 'register', 'dfx.swiss', name, descriptionHash, String(NOW_S));
  const TRANSFER_FROM = lines(
    'breez-lnurl:v2',
    'transfer-from',
    'dfx.swiss',
    OWN.name,
    KAT_IDENTITY,
    OTHER.identityPublicKey,
    String(NOW_S),
  );
  const addressRequest = (text = register(), jobRef: string | null = ROW) =>
    signRequest({
      job: 'address',
      jobRef,
      method: 'signMessage',
      request: { args: [{ $bytes: bytesToHex(utf8ToBytes(text)) }] },
    });

  it('uses the identity of the first vector for the KAT wallet', () => {
    expect(OWN.identityPublicKey).toBe(KAT_IDENTITY);
    expect(OWN.domain).toBe('dfx.swiss');
  });

  it('signs the register message of its own name for the row wallet-api answers pending with its id', async () => {
    const { api, signers, poll, outcomes } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockResolvedValue({ status: 'pending', id: ROW });
    const request = addressRequest();
    await poll.respond([request]);
    expect(api.sparkLightningAddress).toHaveBeenCalledWith('tok');
    expect(signers.sparkSigner.signMessage).toHaveBeenCalledWith(utf8ToBytes(register()));
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledWith(
      request.id,
      { answer: katSignMessage(utf8ToBytes(register())) },
      'tok',
    );
    expect(outcomes).toEqual([{ id: request.id, job: 'address', method: 'signMessage', outcome: 'signed' }]);
  });

  it.each([
    ['the row of another id', { status: 'pending', id: 'row-other' }, register()],
    ['a row without id', { status: 'pending' }, register()],
    ['a registered row', { status: 'registered', address: `${OWN.name}@dfx.swiss` }, register()],
    ['a failed row', { status: 'failed', errorCode: 'sign-timeout' }, register()],
    ['the name of another identity', { status: 'pending', id: ROW }, register(OTHER.name, OTHER.descriptionHash)],
    ['a transfer-from', { status: 'pending', id: ROW }, TRANSFER_FROM],
  ])('refuses %s without signing', async (_label, row, text) => {
    const { api, signers, poll } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockResolvedValue(row);
    const request = addressRequest(text);
    await poll.respond([request]);
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code: 'policy' }, 'tok');
    expect(signingCalls(signers)).toEqual([]);
  });

  it.each(['WalletFeatureDisabled', 'WalletFamilyDisabled'])('refuses without signing for %s', async (code) => {
    const { api, signers, poll } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockRejectedValue(apiError(code, 403));
    const request = addressRequest();
    await poll.respond([request]);
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code: 'policy' }, 'tok');
    expect(signingCalls(signers)).toEqual([]);
  });

  it('holds a request back while its row cannot be read, with a growing pause, then signs it', async () => {
    const { api, signers, poll, outcomes, session } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockRejectedValue(apiError('InternalServerError', 500));
    const request = addressRequest();
    const other = signRequest();
    // The pauses of the first, second and third failure (random 0.5), the last one capped.
    for (const pause of [2_000, 4_000, SPARK_ADDRESS_RETRY_MAX_MS, SPARK_ADDRESS_RETRY_MAX_MS]) {
      await poll.respond([request, other]);
      expect(poll.waiting).toBe(0);
      await jest.advanceTimersByTimeAsync(pause - 1);
      expect(poll.waiting).toBe(0);
      await jest.advanceTimersByTimeAsync(1);
      expect(poll.waiting).toBe(1);
    }
    expect(api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    expect(signers.sparkSigner.signMessage).not.toHaveBeenCalled();
    // The other request of each batch is answered all the same, and the session keeps running.
    expect(outcomes.map(({ id }) => id)).toEqual([other.id, other.id, other.id, other.id]);
    expect(session.sessionState).toEqual({ status: 'running', attempt: 0 });

    api.sparkLightningAddress.mockResolvedValue({ status: 'pending', id: ROW });
    await poll.respond([request]);
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledWith(
      request.id,
      { answer: katSignMessage(utf8ToBytes(register())) },
      'tok',
    );
    // A row that was read starts the pauses anew.
    api.sparkLightningAddress.mockRejectedValue(apiError('InternalServerError', 500));
    await poll.respond([addressRequest()]);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(poll.waiting).toBe(1);
  });

  it.each([
    ['undefined, as for a body that is no JSON', undefined],
    ['null', null],
    ['an object without a status', {}],
    ['an unknown status', { status: 'unknown', id: ROW }],
    ['a pending row with the id null', { status: 'pending', id: null }],
    ['a pending row with an empty id', { status: 'pending', id: '' }],
    ['a registered row without its address', { status: 'registered' }],
    ['a failed row without its code', { status: 'failed' }],
    ['a failed row whose code is no text', { status: 'failed', errorCode: 7 }],
  ])('takes %s for an unreadable answer, never for a missing row', async (_label, answer) => {
    const { api, signers, poll, session } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockResolvedValue(answer);
    await poll.respond([addressRequest()]);
    expect(api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    expect(signers.sparkSigner.signMessage).not.toHaveBeenCalled();
    await expect(session.lightningAddress()).rejects.toMatchObject({ code: 'spark-answer-invalid' });
    expect(session.lightningAddressState).toBeUndefined();
    await session.disconnect();
  });

  it('gives up a row read that is never answered and goes on with the next request', async () => {
    const { api, signers, poll, outcomes } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockReturnValue(deferred<unknown>().promise);
    const next = signRequest();
    await poll.respond([addressRequest(), next]);
    await jest.advanceTimersByTimeAsync(SPARK_ADDRESS_READ_TIMEOUT_MS - 1);
    expect(outcomes).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);
    await flush();
    expect(outcomes.map(({ id, outcome }) => [id, outcome])).toEqual([[next.id, 'signed']]);
    expect(api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    expect(signers.sparkSigner.signMessage).not.toHaveBeenCalled();
  });

  it('signs nothing when the request expires while the row is read', async () => {
    const { api, signers, poll, outcomes } = await start({ env: 'prd' });
    const row = deferred<unknown>();
    api.sparkLightningAddress.mockReturnValue(row.promise);
    await poll.respond([{ ...addressRequest(), expiresAt: new Date(Date.now() + 5_000).toISOString() }]);
    await jest.advanceTimersByTimeAsync(5_000);
    row.resolve({ status: 'pending', id: ROW });
    await flush();
    expect(signingCalls(signers)).toEqual([]);
    expect(api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    expect(api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    expect(outcomes).toEqual([]);
    expect(poll.waiting).toBe(1);
  });

  // The KAT identity on the DEV domain (the vector after the PRD and example.com ones).
  const DEV_OWN = addressVectors.vectors[8];
  const registerOn = (domain: string, name: string, descriptionHash: string) =>
    lines('breez-lnurl:v2', 'register', domain, name, descriptionHash, String(NOW_S));
  const PRD_REGISTER = registerOn('dfx.swiss', OWN.name, OWN.descriptionHash);
  const DEV_REGISTER = registerOn('dev.dfx.swiss', DEV_OWN.name, DEV_OWN.descriptionHash);

  it('uses the identity of the KAT wallet for the DEV vector', () => {
    expect(DEV_OWN).toMatchObject({ domain: 'dev.dfx.swiss', identityPublicKey: KAT_IDENTITY });
  });

  it.each([
    ['prd' as const, PRD_REGISTER, DEV_REGISTER],
    ['dev' as const, DEV_REGISTER, PRD_REGISTER],
  ])('on %s signs the register for its own domain and refuses the other one', async (env, own, other) => {
    const { api, signers, poll, outcomes } = await start({ env });
    api.sparkLightningAddress.mockResolvedValue({ status: 'pending', id: ROW });
    const refused = addressRequest(other);
    const signed = addressRequest(own);
    await poll.respond([refused, signed]);
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(refused.id, { code: 'policy' }, 'tok');
    expect(signers.sparkSigner.signMessage).toHaveBeenCalledTimes(1);
    expect(signers.sparkSigner.signMessage).toHaveBeenCalledWith(utf8ToBytes(own));
    // The signature of the fake signer, which signs like the known-answer wallet.
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledWith(
      signed.id,
      { answer: katSignMessage(utf8ToBytes(own)) },
      'tok',
    );
    expect(outcomes.map(({ id, outcome }) => [id, outcome])).toEqual([
      [refused.id, 'refused'],
      [signed.id, 'signed'],
    ]);
  });

  it.each([
    ['without an environment', {}],
    ['on stg, which has no address domain', { env: 'stg' as const }],
    ['on loc, which has no address domain', { env: 'loc' as const }],
  ])('signs no register %s and does not read the row', async (_label, options) => {
    const { api, signers, poll } = await start(options);
    api.sparkLightningAddress.mockResolvedValue({ status: 'pending', id: ROW });
    const request = addressRequest();
    await poll.respond([request]);
    expect(api.sparkLightningAddress).not.toHaveBeenCalled();
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code: 'policy' }, 'tok');
    expect(signingCalls(signers)).toEqual([]);
  });

  it.each([
    ['disconnect', (session: SparkDeviceSession) => session.disconnect()],
    ['a new connect', (session: SparkDeviceSession) => session.connect(katKeys())],
  ])('answers nothing for a request of the job address whose row read outlasts %s', async (_label, change) => {
    const { api, signers, poll, session } = await start({ env: 'prd' });
    const row = deferred<unknown>();
    api.sparkLightningAddress.mockReturnValue(row.promise);
    const request = addressRequest();
    await poll.respond([request]);
    await change(session);
    row.resolve({ status: 'registered', address: `${OWN.name}@dfx.swiss` });
    await flush();
    expect(api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    expect(api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    expect(signingCalls(signers)).toEqual([]);
    await session.disconnect();
  });

  it('never lets the pause of an ended loop take the wake-up of the next one', async () => {
    const { api, env, poll, session } = await start({ env: 'prd' });
    const row = deferred<unknown>();
    api.sparkLightningAddress
      .mockRejectedValueOnce(apiError('InternalServerError', 500))
      .mockReturnValueOnce(row.promise);
    // The first request is held back, so the batch ends with a pause; the second one is still reading its row.
    await poll.respond([addressRequest(), addressRequest()]);
    env.set({ visible: false });
    await session.connect(katKeys());
    await flush();
    expect(session.sessionState.status).toBe('paused');
    row.resolve({ status: 'pending', id: ROW });
    await flush();
    await jest.advanceTimersByTimeAsync(SPARK_ADDRESS_RETRY_MAX_MS);
    env.set({ visible: true });
    await flush();
    expect(session.sessionState.status).toBe('running');
    await session.disconnect();
  });

  it('refuses with locked and signs nothing when the wallet locks while the row is read', async () => {
    const { api, signers, poll, keys } = await start({ env: 'prd' });
    const row = deferred<unknown>();
    api.sparkLightningAddress.mockReturnValue(row.promise);
    const request = addressRequest();
    await poll.respond([request]);
    keys.wipe();
    row.resolve({ status: 'pending', id: ROW });
    await flush();
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code: 'locked' }, 'tok');
    expect(api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    expect(signingCalls(signers)).toEqual([]);
  });

  it('reads the row only for the job address', async () => {
    const { api, poll } = await start({ env: 'prd' });
    await poll.respond([signRequest()]);
    expect(api.sparkLightningAddress).not.toHaveBeenCalled();
  });

  it('shows a registered address only when it equals its own derivation', async () => {
    const { api, session } = await start({ env: 'prd' }, false);
    await session.connect(katKeys());
    const seen: unknown[] = [];
    session.on('lightningAddress', (state) => seen.push(state));
    api.sparkLightningAddress.mockResolvedValue({ status: 'registered', address: `${OWN.name}@dfx.swiss` });
    await expect(session.lightningAddress()).resolves.toEqual({
      status: 'registered',
      address: `${OWN.name}@dfx.swiss`,
    });
    expect(session.lightningAddressState).toEqual({ status: 'registered', address: `${OWN.name}@dfx.swiss` });
    expect(api.sparkLightningAddress).toHaveBeenCalledWith('tok');
    // The same answer again changes nothing and emits nothing.
    await session.lightningAddress();
    expect(seen).toEqual([{ status: 'registered', address: `${OWN.name}@dfx.swiss` }]);

    api.sparkLightningAddress.mockResolvedValue({ status: 'registered', address: `${OTHER.name}@dfx.swiss` });
    await expect(session.lightningAddress()).resolves.toEqual({
      status: 'failed',
      errorCode: LIGHTNING_ADDRESS_MISMATCH,
    });
    api.sparkLightningAddress.mockResolvedValue({ status: 'registered', address: `${OWN.name}@example.com` });
    await expect(session.lightningAddress()).resolves.toEqual({ status: 'failed', errorCode: 'address-mismatch' });
    expect(seen).toHaveLength(2);
    await session.disconnect();
  });

  it('shows on dev the address of its own name on dev.dfx.swiss and no address on dfx.swiss', async () => {
    const { api, session } = await start({ env: 'dev' });
    const own = `${DEV_OWN.name}@dev.dfx.swiss`;
    api.sparkLightningAddress.mockResolvedValue({ status: 'registered', address: own });
    await expect(session.lightningAddress()).resolves.toEqual({ status: 'registered', address: own });
    api.sparkLightningAddress.mockResolvedValue({ status: 'registered', address: `${OWN.name}@dfx.swiss` });
    await expect(session.lightningAddress()).resolves.toEqual({ status: 'failed', errorCode: 'address-mismatch' });
    await session.disconnect();
  });

  it('shows on prd no address of its name on dev.dfx.swiss', async () => {
    const { api, session } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockResolvedValue({ status: 'registered', address: `${DEV_OWN.name}@dev.dfx.swiss` });
    await expect(session.lightningAddress()).resolves.toEqual({ status: 'failed', errorCode: 'address-mismatch' });
    await session.disconnect();
  });

  it.each([
    ['pending without a row', { status: 'pending' }, { status: 'pending' }],
    ['pending with its row, never the computed name', { status: 'pending', id: ROW }, { status: 'pending' }],
    [
      'failed with its code',
      { status: 'failed', errorCode: 'name-taken' },
      { status: 'failed', errorCode: 'name-taken' },
    ],
  ])('answers %s', async (_label, row, expected) => {
    const { api, session } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockResolvedValue(row);
    await expect(session.lightningAddress()).resolves.toEqual(expected);
    await session.disconnect();
  });

  it.each(['WalletFeatureDisabled', 'WalletFamilyDisabled'])('answers off for %s', async (code) => {
    const { api, session } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockRejectedValue(apiError(code, 403));
    await expect(session.lightningAddress()).resolves.toEqual({ status: 'off' });
    await session.disconnect();
  });

  it('answers off without reading wallet-api when the environment has no address domain', async () => {
    for (const options of [{}, { env: 'stg' as const }, { env: 'loc' as const }]) {
      const { api, session } = await start(options);
      await expect(session.lightningAddress()).resolves.toEqual({ status: 'off' });
      expect(api.sparkLightningAddress).not.toHaveBeenCalled();
      await session.disconnect();
    }
  });

  it('passes on any other error of wallet-api', async () => {
    const { api, session } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockRejectedValue(apiError('SessionInvalid', 401));
    await expect(session.lightningAddress()).rejects.toMatchObject({ code: 'SessionInvalid' });
    expect(session.lightningAddressState).toBeUndefined();
    await session.disconnect();
  });

  it('ends a read that wallet-api never answers with spark-timeout', async () => {
    const { api, session } = await start({ env: 'prd' });
    api.sparkLightningAddress.mockReturnValue(deferred<unknown>().promise);
    const reading = session.lightningAddress().catch((caught: unknown) => caught);
    await jest.advanceTimersByTimeAsync(SPARK_ADDRESS_READ_TIMEOUT_MS);
    expect(((await reading) as WalletError).code).toBe('spark-timeout');
    expect(session.lightningAddressState).toBeUndefined();
    await session.disconnect();
  });

  it('needs the key ring of connect and forgets the address on disconnect, with an event', async () => {
    const { api, session } = await start({ env: 'prd' }, false);
    const seen: unknown[] = [];
    session.on('lightningAddress', (state) => seen.push(state));
    const error = await session.lightningAddress().catch((caught: unknown) => caught);
    expect((error as WalletError).code).toBe('spark-session-not-running');
    expect(api.sparkLightningAddress).not.toHaveBeenCalled();

    await session.connect(katKeys());
    await session.lightningAddress();
    expect(session.lightningAddressState).toEqual({ status: 'pending' });
    await session.disconnect();
    expect(session.lightningAddressState).toBeUndefined();
    // Once: an address that is already forgotten is not reported again.
    await session.disconnect();
    expect(seen).toEqual([{ status: 'pending' }, undefined]);
  });

  it('keeps only the answer of the newest read when two reads overlap', async () => {
    const { api, session } = await start({ env: 'prd' });
    const seen: unknown[] = [];
    session.on('lightningAddress', (state) => seen.push(state));
    const older = deferred<unknown>();
    const registered = { status: 'registered', address: `${OWN.name}@dfx.swiss` };
    api.sparkLightningAddress.mockReturnValueOnce(older.promise).mockResolvedValueOnce(registered);
    const first = session.lightningAddress();
    await expect(session.lightningAddress()).resolves.toEqual(registered);
    older.resolve({ status: 'pending', id: ROW });
    await expect(first).resolves.toEqual({ status: 'pending' });
    expect(session.lightningAddressState).toEqual(registered);
    expect(seen).toEqual([registered]);
    await session.disconnect();
  });

  it('keeps no answer that arrives after disconnect', async () => {
    const { api, session } = await start({ env: 'prd' });
    const seen: unknown[] = [];
    session.on('lightningAddress', (state) => seen.push(state));
    const answer = deferred<unknown>();
    api.sparkLightningAddress.mockReturnValue(answer.promise);
    const reading = session.lightningAddress().catch((caught: unknown) => caught);
    await session.disconnect();
    answer.resolve({ status: 'registered', address: `${OWN.name}@dfx.swiss` });
    expect(((await reading) as WalletError).code).toBe('spark-session-not-running');
    expect(session.lightningAddressState).toBeUndefined();
    expect(seen).toEqual([]);
  });

  it.each([
    ['disconnect', (session: SparkDeviceSession) => session.disconnect()],
    ['a new connect', (session: SparkDeviceSession) => session.connect(katKeys())],
  ])('answers spark-session-not-running for a refusal that arrives after %s', async (_label, change) => {
    const { api, session } = await start({ env: 'prd' });
    const answer = deferred<unknown>();
    api.sparkLightningAddress.mockReturnValue(answer.promise);
    const reading = session.lightningAddress().catch((caught: unknown) => caught);
    await change(session);
    answer.reject(apiError('SessionInvalid', 401));
    expect(((await reading) as WalletError).code).toBe('spark-session-not-running');
    expect(session.lightningAddressState).toBeUndefined();
    await session.disconnect();
  });

  // CONTRIBUTING.md, "Password wallets are equal to PRF wallets", point 5: run with a PRF ring and a password ring.
  const PRF_MNEMONIC = mnemonicFromPrfV1(new Uint8Array(PRF_OUTPUT_BYTES).fill(7));
  describe.each([
    ['a PRF session', () => KeyRing.fromMnemonic(PRF_MNEMONIC, { bitcoinNetwork: 'mainnet' })],
    ['a password session', () => KeyRing.fromMnemonic(KAT_MNEMONIC, { bitcoinNetwork: 'mainnet' })],
  ])('with %s', (_session, ring) => {
    describe.each([
      ['prd' as const, 'dfx.swiss', 'dev.dfx.swiss'],
      ['dev' as const, 'dev.dfx.swiss', 'dfx.swiss'],
    ])('on %s', (env, domain, otherDomain) => {
      async function connected() {
        const keys = ring();
        const identity = bytesToHex(keys.sparkIdentity().publicKey);
        const signers = fakeSigners(identity);
        const started = await start({ env, loader: fakeLoader(fakeModule(signers)) }, false);
        await started.session.connect(keys);
        return { ...started, signers, identity };
      }

      it('shows the address of its own identity on its domain and no other', async () => {
        const { api, session, identity } = await connected();
        const own = lightningAddressOf(domain, identity);
        api.sparkLightningAddress.mockResolvedValue({ status: 'registered', address: own });
        await expect(session.lightningAddress()).resolves.toEqual({ status: 'registered', address: own });
        // The generator point: an identity no wallet of these tests has.
        const other = lightningAddressOf(domain, addressVectors.vectors[3].identityPublicKey);
        // The own name on the other environment's domain.
        for (const address of [other, lightningAddressOf(otherDomain, identity)]) {
          api.sparkLightningAddress.mockResolvedValue({ status: 'registered', address });
          await expect(session.lightningAddress()).resolves.toEqual({
            status: 'failed',
            errorCode: 'address-mismatch',
          });
        }
        await session.disconnect();
      });

      it('signs the register of its own name on its domain and refuses it on the other domain', async () => {
        const { api, session, poll, signers, identity } = await connected();
        api.sparkLightningAddress.mockResolvedValue({ status: 'pending', id: ROW });
        const registerOn = (on: string) =>
          lightningAddressRegisterMessage({ domain: on, name: lightningAddressName(on, identity), timestamp: NOW_S });
        const refused = addressRequest(registerOn(otherDomain));
        const signed = addressRequest(registerOn(domain));
        await poll.respond([refused, signed]);
        expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(refused.id, { code: 'policy' }, 'tok');
        expect(signers.sparkSigner.signMessage).toHaveBeenCalledTimes(1);
        expect(signers.sparkSigner.signMessage).toHaveBeenCalledWith(utf8ToBytes(registerOn(domain)));
        expect(api.sparkAnswerSignRequest).toHaveBeenCalledWith(
          signed.id,
          { answer: katSignMessage(utf8ToBytes(registerOn(domain))) },
          'tok',
        );
        await session.disconnect();
      });
    });
  });
});
