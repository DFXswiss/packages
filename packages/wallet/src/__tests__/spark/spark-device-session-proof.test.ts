/**
 * The session start with the proof of the Spark identity (wallet-api docs/spark-spike.md, section 9): before every
 * `PUT spark/session` the device fetches a challenge for its own account, signs it in its own flow and sends both.
 * A sign request never gets such a signature: the foreground flow is the only path.
 */
import type { WalletSparkSignRequest } from '@dfx.swiss/core';
import {
  SparkDeviceSession,
  SparkDeviceSessionOptions,
  SparkDeviceState,
} from '../../spark/device/spark-device-session';
import * as identityProof from '../../spark/device/spark-identity-proof';
import { SPARK_IDENTITY_PROOF_TITLE } from '../../spark/device/spark-identity-proof';
import { bytesToHex, utf8ToBytes } from '../../util/bytes';
import {
  apiError,
  FAKE_ACCOUNT_ID,
  FAKE_CHALLENGE,
  fakeLoader,
  fakeModule,
  fakeSigners,
  fakeWalletApi,
  identityChallenges,
  KAT_IDENTITY,
  katKeys,
  katLoginChallengeHex,
  katSignMessage,
  serverProofMessage,
  withRequestContext,
} from './fake-signers';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const SESSION_MESSAGE = serverProofMessage('session', FAKE_ACCOUNT_ID, KAT_IDENTITY, FAKE_CHALLENGE);

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0);
}

let nextId = 0;

function signRequest(change: Partial<WalletSparkSignRequest>): WalletSparkSignRequest {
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

async function start(
  options: Partial<SparkDeviceSessionOptions> = {},
  prepare?: (api: ReturnType<typeof fakeWalletApi>) => void,
) {
  const api = fakeWalletApi();
  const signers = fakeSigners();
  const waiting: ((value: { requests: WalletSparkSignRequest[] }) => void)[] = [];
  api.sparkSignRequests.mockImplementation(() => new Promise((resolve) => waiting.push(resolve)));
  prepare?.(api);
  const session = new SparkDeviceSession({
    enabled: true,
    api,
    loader: fakeLoader(fakeModule(signers)),
    environment: { visible: () => true, online: () => true, subscribe: () => () => undefined },
    token: 'tok',
    accountId: FAKE_ACCOUNT_ID,
    random: () => 0.5,
    ...options,
  });
  const states: SparkDeviceState[] = [];
  session.on('state', (state) => states.push(state));
  await session.connect(katKeys());
  await flush();
  const signRequests = async (requests: WalletSparkSignRequest[]) => {
    await flush();
    (waiting.shift() as (value: { requests: WalletSparkSignRequest[] }) => void)({ requests });
    await flush();
  };
  return { api, signers, session, states, signRequests };
}

/** The key ring signs the proof (`signSparkIdentityProof`); the spy shows what it was asked to sign. */
let signProof: jest.SpiedFunction<typeof identityProof.signSparkIdentityProof>;

function signedTexts(): string[] {
  return signProof.mock.calls.map((call) => new TextDecoder().decode(call[1]));
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  signProof = jest.spyOn(identityProof, 'signSparkIdentityProof');
});

afterEach(() => {
  signProof.mockRestore();
  jest.useRealTimers();
});

describe('SparkDeviceSession: the session start proves the identity', () => {
  it('fetches a challenge for the purpose session, signs the message of its own account and sends both', async () => {
    const { api, signers, session } = await start();

    expect(api.sparkIdentityChallenge).toHaveBeenCalledTimes(1);
    expect(api.sparkIdentityChallenge).toHaveBeenCalledWith(
      { identityPublicKey: KAT_IDENTITY, purpose: 'session' },
      'tok',
    );
    expect(signedTexts()).toEqual([SESSION_MESSAGE]);
    // The key ring signs it: the SDK's signer is not asked.
    expect(signers.sparkSigner.signMessage).not.toHaveBeenCalled();
    expect(api.sparkStartSession).toHaveBeenCalledTimes(1);
    expect(api.sparkStartSession).toHaveBeenCalledWith(
      {
        identityPublicKey: KAT_IDENTITY,
        challenge: FAKE_CHALLENGE,
        signature: bytesToHex(Uint8Array.from(katSignMessage(utf8ToBytes(SESSION_MESSAGE)).bytes)),
      },
      'tok',
    );
    // The challenge comes before the start, and the signature in between.
    const order = [
      api.sparkIdentityChallenge.mock.invocationCallOrder[0],
      signProof.mock.invocationCallOrder[0],
      api.sparkStartSession.mock.invocationCallOrder[0],
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(session.sessionState).toEqual({ status: 'running', attempt: 0 });
    await session.disconnect();
  });

  it('proves again before every session start, with a fresh challenge', async () => {
    const second = 'ab'.repeat(32);
    const { api, session, signRequests } = await start({}, (fake) => {
      fake.sparkIdentityChallenge
        .mockImplementationOnce(identityChallenges())
        .mockImplementationOnce(identityChallenges(FAKE_ACCOUNT_ID, second));
    });
    // The session ended at wallet-api (not seen for a minute): the poll says so, and the device announces it again.
    api.sparkSignRequests.mockRejectedValueOnce(apiError('SparkSessionRequired'));
    await signRequests([]);
    await flush();

    expect(api.sparkStartSession).toHaveBeenCalledTimes(2);
    expect(api.sparkIdentityChallenge).toHaveBeenCalledTimes(2);
    expect(api.sparkStartSession.mock.calls.map((call) => (call[0] as { challenge: string }).challenge)).toEqual([
      FAKE_CHALLENGE,
      second,
    ]);
    expect(signedTexts()[1]).toBe(serverProofMessage('session', FAKE_ACCOUNT_ID, KAT_IDENTITY, second));
    await session.disconnect();
  });

  it('repeats the proof once with a fresh challenge when wallet-api refuses it as invalid, then runs', async () => {
    const { api, session } = await start({}, (fake) => {
      fake.sparkStartSession.mockRejectedValueOnce(apiError('SparkIdentityProofInvalid', 403));
    });

    expect(api.sparkIdentityChallenge).toHaveBeenCalledTimes(2);
    expect(api.sparkStartSession).toHaveBeenCalledTimes(2);
    expect(session.sessionState).toEqual({ status: 'running', attempt: 0 });
    await session.disconnect();
  });

  it.each([
    ['a proof refused twice', apiError('SparkIdentityProofInvalid', 403), 'identity-proof-invalid', 2],
    ['a proof wallet-api says is missing', apiError('SparkIdentityProofRequired', 400), 'identity-proof-required', 1],
    ['an identity another account holds a live session on', apiError('SparkIdentityInUse', 409), 'identity-in-use', 1],
  ])('stops with a reason the app can show for %s, without a loop', async (_label, refusal, reason, starts) => {
    const { api, session, states } = await start({}, (fake) => {
      fake.sparkStartSession.mockRejectedValue(refusal);
    });
    await jest.advanceTimersByTimeAsync(120_000);

    expect(session.sessionState).toEqual({ status: 'stopped', attempt: 0, error: reason });
    expect(states[states.length - 1]).toEqual({ status: 'stopped', attempt: 0, error: reason });
    expect(api.sparkStartSession).toHaveBeenCalledTimes(starts);
    expect(api.sparkIdentityChallenge).toHaveBeenCalledTimes(starts);
    expect(api.sparkSignRequests).not.toHaveBeenCalled();
  });

  it.each([
    ['another account', (message: string) => message.replace(FAKE_ACCOUNT_ID, '0193002d-0000-7000-8000-00000000bbbb')],
    ['another purpose', (message: string) => message.replace('purpose: session', 'purpose: address')],
    ['a further line', (message: string) => `${message}\npurpose: address`],
  ])('signs nothing and stops when the challenge names %s', async (_label, change) => {
    const { api, session } = await start({}, (fake) => {
      const honest = identityChallenges();
      fake.sparkIdentityChallenge.mockImplementation(
        async (request: { identityPublicKey: string; purpose: string }) => {
          const answer = await honest(request);
          return { ...answer, message: change(answer.message) };
        },
      );
    });

    expect(session.sessionState).toEqual({ status: 'stopped', attempt: 0, error: 'identity-challenge-invalid' });
    expect(signProof).not.toHaveBeenCalled();
    expect(api.sparkStartSession).not.toHaveBeenCalled();
  });

  it('stops without asking anything when it was given no account id', async () => {
    const { api, session } = await start({ accountId: undefined });

    expect(session.sessionState).toEqual({ status: 'stopped', attempt: 0, error: 'account-missing' });
    expect(api.sparkIdentityChallenge).not.toHaveBeenCalled();
    expect(signProof).not.toHaveBeenCalled();
    expect(api.sparkStartSession).not.toHaveBeenCalled();
  });

  it('stops when the signature does not verify against the identity key, and sends nothing', async () => {
    const api = fakeWalletApi();
    const signers = fakeSigners();
    signProof.mockReturnValue(Uint8Array.from([1, 2, 3]));
    const session = new SparkDeviceSession({
      enabled: true,
      api,
      loader: fakeLoader(fakeModule(signers)),
      environment: { visible: () => true, online: () => true, subscribe: () => () => undefined },
      accountId: FAKE_ACCOUNT_ID,
    });
    await session.connect(katKeys());
    await flush();

    expect(session.sessionState).toEqual({ status: 'stopped', attempt: 0, error: 'identity-proof-invalid' });
    expect(api.sparkStartSession).not.toHaveBeenCalled();
  });

  it('stops as locked when the key ring was wiped before the proof could be signed', async () => {
    const api = fakeWalletApi();
    const keys = katKeys();
    let release!: () => void;
    const honest = identityChallenges();
    api.sparkIdentityChallenge.mockImplementation(async (request: { identityPublicKey: string; purpose: string }) => {
      await new Promise<void>((resolve) => (release = resolve));
      return honest(request);
    });
    const session = new SparkDeviceSession({
      enabled: true,
      api,
      loader: fakeLoader(fakeModule(fakeSigners())),
      environment: { visible: () => true, online: () => true, subscribe: () => () => undefined },
      accountId: FAKE_ACCOUNT_ID,
    });
    await session.connect(keys);
    await flush();
    keys.wipe();
    release();
    await flush();

    expect(session.sessionState).toEqual({ status: 'stopped', attempt: 0, error: 'locked' });
    expect(api.sparkStartSession).not.toHaveBeenCalled();
  });

  it('tries again later when the challenge cannot be fetched', async () => {
    const { api, session } = await start({}, (fake) => {
      fake.sparkIdentityChallenge.mockRejectedValueOnce(apiError('Network error', 0));
    });
    expect(session.sessionState).toMatchObject({ status: 'retrying', attempt: 1 });
    expect(api.sparkStartSession).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(session.sessionState).toEqual({ status: 'running', attempt: 0 });
    expect(api.sparkStartSession).toHaveBeenCalledTimes(1);
    await session.disconnect();
  });
});

describe('SparkDeviceSession: the foreground flow is the only path to a proof signature', () => {
  const proofBytes = (purpose: string) =>
    bytesToHex(
      utf8ToBytes(serverProofMessage(purpose, '0193002d-0000-7000-8000-00000000bbbb', KAT_IDENTITY, FAKE_CHALLENGE)),
    );
  const titleHex = bytesToHex(utf8ToBytes(SPARK_IDENTITY_PROOF_TITLE));

  it.each([
    [
      'signMessage with a proof message',
      { method: 'signMessage', request: { args: [{ $bytes: proofBytes('session') }] } },
    ],
    [
      'signAuthenticationChallenge with a proof message',
      { method: 'signAuthenticationChallenge', request: { args: [{ $bytes: proofBytes('address') }] } },
    ],
    [
      'signAuthenticationChallenge with the title inside other bytes',
      { method: 'signAuthenticationChallenge', request: { args: [{ $bytes: `00ff${titleHex}00` }] } },
    ],
    [
      'prepareStaticDepositClaim with the title as user statement',
      {
        job: 'claim',
        method: 'prepareStaticDepositClaim',
        request: { args: [{ userStatement: { $bytes: titleHex } }] },
      },
    ],
    [
      'startStaticDepositRefund with the title as user statement',
      {
        job: 'claim',
        method: 'startStaticDepositRefund',
        request: { args: [{ userStatement: { $bytes: titleHex } }] },
      },
    ],
    [
      'startWatchtowerExitRecovery with the title as user statement',
      {
        job: 'claim',
        method: 'startWatchtowerExitRecovery',
        request: { args: [{ userStatement: { $bytes: titleHex } }] },
      },
    ],
  ])('refuses the sign request %s and signs nothing', async (_label, change) => {
    const { api, signers, session, signRequests } = await start();
    signProof.mockClear();
    const request = signRequest(change);

    await signRequests([request]);

    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code: 'policy' }, 'tok');
    expect(api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    for (const method of ['signMessage', 'signAuthenticationChallenge', 'prepareStaticDepositClaim']) {
      expect(signers.sparkSigner[method]).not.toHaveBeenCalled();
    }
    expect(signProof).not.toHaveBeenCalled();
    await session.disconnect();
  });

  it('still signs a login challenge of an operator for this wallet in the session job', async () => {
    const { api, signers, session, signRequests } = await start();
    const request = signRequest({});

    await signRequests([request]);

    expect(signers.sparkSigner.signAuthenticationChallenge).toHaveBeenCalledTimes(1);
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledWith(request.id, expect.anything(), 'tok');
    // The only proof signature of this session is the one of its own start.
    expect(signedTexts()).toEqual([SESSION_MESSAGE]);
    await session.disconnect();
  });
});
