/**
 * A call of the SDK's signer that does not answer is given up: the sign request is refused before wallet-api stops
 * waiting for it, the session goes on, and whatever the call answers later is never sent.
 */
import type { WalletSparkSend, WalletSparkSignRequest } from '@dfx.swiss/core';
import fixture from '../fixtures/derivation-v1.json';
import {
  SPARK_REQUEST_POLL_MS,
  SPARK_SIGN_ANSWER_MARGIN_MS,
  SparkDeviceSession,
} from '../../spark/device/spark-device-session';
import { SPARK_SIGNER_CALL_TIMEOUT_MS, SparkDeviceSigner } from '../../spark/device/spark-device-signer';
import { hexToBytes } from '../../util/bytes';
import {
  FAKE_ACCOUNT_ID,
  fakeLoader,
  fakeModule,
  fakeSigners,
  fakeWalletApi,
  katKeys,
  OPERATOR_RECIPIENTS,
  seenLeafRequest,
  withRequestContext,
  withSignContext,
} from './fake-signers';
import { refundJob } from './session-harness';
import { typedSends } from './typed-sends';

// These tests send to a destination the user typed (typed-sends.ts).
typedSends();

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const RECEIVER = fixture.vectors[1].spark;
/** The FROST job of the refund the device computed itself for the claim of the leaf `leaf` (see `start`). */
const JOBS = [refundJob('claim', 'leaf')];

/** What wallet-api's sync service waits for an answer: a sign request, and the operator login. */
const SERVER_SIGN_WAIT_MS = 60_000;
const SERVER_LOGIN_WAIT_MS = 30_000;

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0);
}

function codeOf(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

let nextId = 0;

function signRequest(change: Partial<WalletSparkSignRequest> = {}): WalletSparkSignRequest {
  nextId++;
  return withRequestContext({
    id: `0193002d-0000-7000-8000-${String(nextId).padStart(12, '0')}`,
    job: 'claim',
    jobRef: null,
    signer: 'spark',
    method: 'signFrost',
    request: { args: [JOBS] },
    createdAt: new Date(Date.now()).toISOString(),
    expiresAt: new Date(Date.now() + SERVER_SIGN_WAIT_MS).toISOString(),
    ...change,
  });
}

function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

async function start() {
  const api = fakeWalletApi();
  const signers = fakeSigners();
  const waiting: ((value: { requests: WalletSparkSignRequest[] }) => void)[] = [];
  api.sparkSignRequests.mockImplementation(() => new Promise((resolve) => waiting.push(resolve)));
  const session = new SparkDeviceSession({
    enabled: true,
    api,
    loader: fakeLoader(fakeModule(signers)),
    environment: { visible: () => true, online: () => true, subscribe: () => () => undefined },
    token: 'tok',
    accountId: FAKE_ACCOUNT_ID,
    random: () => 0,
  });
  await session.connect(katKeys());
  await flush();
  const respond = async (requests: WalletSparkSignRequest[]) => {
    (waiting.shift() as (value: { requests: WalletSparkSignRequest[] }) => void)({ requests });
    await flush();
  };
  // The device has answered a claim that brought the leaf of the FROST jobs below: only then it signs for it.
  await respond([signRequest({ method: 'prepareClaim', request: seenLeafRequest('leaf') })]);
  api.sparkAnswerSignRequest.mockClear();
  return { api, signers, session, respond };
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('the time a signer call may take', () => {
  it('lets the device answer before wallet-api gives a request up', () => {
    expect(SPARK_SIGNER_CALL_TIMEOUT_MS + SPARK_SIGN_ANSWER_MARGIN_MS).toBeLessThan(SERVER_LOGIN_WAIT_MS);
    expect(SPARK_SIGNER_CALL_TIMEOUT_MS + SPARK_SIGN_ANSWER_MARGIN_MS).toBeLessThan(SERVER_SIGN_WAIT_MS);
  });
});

describe('SparkDeviceSigner.call: timeout', () => {
  async function open(signers = fakeSigners()) {
    const signer = await SparkDeviceSigner.open({
      enabled: true,
      keys: katKeys(),
      loader: fakeLoader(fakeModule(signers)),
    });
    return { signer, signers };
  }

  it('gives a call up that does not answer, and drops what it answers later', async () => {
    const { signer, signers } = await open();
    let answer!: (value: unknown) => void;
    signers.sparkSigner.signFrost.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const settled = jest.fn();
    const call = signer.call('spark', 'signFrost', [JOBS]).then(
      (value) => settled('answered', value),
      (error: unknown) => settled('failed', codeOf(error)),
    );

    await jest.advanceTimersByTimeAsync(SPARK_SIGNER_CALL_TIMEOUT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await call;
    expect(settled).toHaveBeenCalledWith('failed', 'spark-signer-timeout');

    answer([{ signatureShare: [1] }]);
    await flush();
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it('drops an error of a call that fails after it was given up', async () => {
    const { signer, signers } = await open();
    let fail!: (error: unknown) => void;
    signers.sparkSigner.signFrost.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)));
    const call = signer.call('spark', 'signFrost', [JOBS], 50).catch((error: unknown) => codeOf(error));

    await jest.advanceTimersByTimeAsync(50);
    expect(await call).toBe('spark-signer-timeout');
    fail(new Error('late'));
    await flush();
  });

  it('takes the time it is given, and leaves no timer behind once the call answered or failed', async () => {
    const { signer, signers } = await open();
    signers.sparkSigner.signFrost.mockReturnValueOnce(never());
    const call = signer.call('spark', 'signFrost', [JOBS], 3_000).catch((error: unknown) => codeOf(error));
    await jest.advanceTimersByTimeAsync(2_999);
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(await call).toBe('spark-signer-timeout');
    expect(jest.getTimerCount()).toBe(0);

    signers.sparkSigner.signFrost.mockResolvedValueOnce(['share']);
    await expect(signer.call('spark', 'signFrost', [JOBS])).resolves.toEqual(['share']);
    expect(jest.getTimerCount()).toBe(0);

    signers.sparkSigner.signFrost.mockImplementationOnce(() => {
      throw new Error('unreachable code');
    });
    await expect(signer.call('spark', 'signFrost', [JOBS])).rejects.toThrow('unreachable code');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('gives up opening when the SDK does not name its identity, and frees the signers', async () => {
    const signers = fakeSigners();
    signers.sparkSigner.getIdentityPublicKey.mockReturnValue(never());
    const opening = open(signers).catch((error: unknown) => codeOf(error));

    await jest.advanceTimersByTimeAsync(SPARK_SIGNER_CALL_TIMEOUT_MS);
    expect(await opening).toBe('spark-signer-timeout');
    expect(signers.sparkSigner.free).toHaveBeenCalledTimes(1);
  });
});

describe('SparkDeviceSession: a signer call that hangs', () => {
  it('refuses the sign request in time, goes on, and never sends the late result', async () => {
    const { api, signers, session, respond } = await start();
    let answer!: (value: unknown) => void;
    signers.sparkSigner.signFrost.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const hanging = signRequest();
    const next = signRequest({ method: 'getIdentityPublicKey', request: { args: [] } });
    await respond([hanging, next]);

    expect(api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(SPARK_SIGNER_CALL_TIMEOUT_MS);
    await flush();
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(hanging.id, { code: 'invalid-request' }, 'tok');
    // Refused while wallet-api still waits, also for the shorter wait of the operator login.
    expect(Date.now() - NOW).toBeLessThan(SERVER_LOGIN_WAIT_MS);
    // The session is not stuck: the next request of the same round is answered.
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledTimes(1);
    expect(api.sparkAnswerSignRequest.mock.calls[0][0]).toBe(next.id);
    expect(session.sessionState.status).toBe('running');

    answer([{ signatureShare: [1] }]);
    await flush();
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledTimes(1);
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledTimes(1);
  });

  it('gives a request that expires sooner only the time that is left, less the margin', async () => {
    const { api, signers, respond } = await start();
    signers.sparkSigner.signFrost.mockReturnValue(never());
    const request = signRequest({ expiresAt: new Date(Date.now() + 5_000).toISOString() });
    await respond([request]);

    await jest.advanceTimersByTimeAsync(5_000 - SPARK_SIGN_ANSWER_MARGIN_MS - 1);
    await flush();
    expect(api.sparkRefuseSignRequest).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await flush();
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code: 'invalid-request' }, 'tok');
    expect(Date.parse(request.expiresAt) - Date.now()).toBe(SPARK_SIGN_ANSWER_MARGIN_MS);
  });

  it.each([
    ['too little time left to sign and answer', () => new Date(Date.now() + SPARK_SIGN_ANSWER_MARGIN_MS).toISOString()],
    ['an expiry that cannot be read', () => 'soon'],
  ])('refuses a request with %s without calling the signer', async (_label, expiresAt) => {
    const { api, signers, respond } = await start();
    const request = signRequest({ expiresAt: expiresAt() });
    await respond([request]);

    expect(signers.sparkSigner.signFrost).not.toHaveBeenCalled();
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code: 'invalid-request' }, 'tok');
    expect(api.sparkAnswerSignRequest).not.toHaveBeenCalled();
  });

  it('ends a send unsigned when the signature of its package hangs, and never posts the late signature', async () => {
    const { api, signers, session } = await start();
    let answer!: (value: unknown) => void;
    signers.sparkSigner.prepareTransfer.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const pkg = {
      type: 'transfer',
      prepareTransfer: {
        transferId: 't',
        receiverPublicKey: Array.from(hexToBytes(RECEIVER.identityPublicKey)),
        leaves: [],
        operatorRecipients: OPERATOR_RECIPIENTS,
        threshold: 2,
      },
      amountSat: 1000,
      feeSat: 0,
      target: { type: 'spark', address: RECEIVER.address },
    };
    const clientRequestId = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01';
    api.sparkCreateSend.mockResolvedValue(
      withSignContext({
        id: 's-1',
        clientRequestId,
        destination: RECEIVER.address,
        status: 'prepared',
        package: pkg,
        amountSats: 1000,
        amountSat: 1000,
        feeSat: 0,
        signedAt: null,
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      } as unknown as WalletSparkSend),
    );
    const outcome = session
      .send({ destination: RECEIVER.address, amountSats: 1000, clientRequestId }, () => true)
      .catch((error: unknown) => codeOf(error));

    await flush();
    await jest.advanceTimersByTimeAsync(SPARK_SIGNER_CALL_TIMEOUT_MS);
    expect(await outcome).toBe('spark-signer-timeout');
    expect(api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'invalid-request' }, 'tok');

    answer({ bytes: [1, 2, 3] });
    await flush();
    await jest.advanceTimersByTimeAsync(SPARK_REQUEST_POLL_MS);
    expect(api.sparkSignSend).not.toHaveBeenCalled();
  });
});
