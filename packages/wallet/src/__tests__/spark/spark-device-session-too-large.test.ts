/**
 * 413 `SparkAnswerTooLarge`: wallet-api did not take an answer or a signature because it is too large. The same bytes
 * never fit, so the device posts them exactly once: a sign request is then refused once with the code `answer-too-large`,
 * which wallet-api reads to end the job waiting for it, and a send ends with its own code (`spark-send-too-large`) and
 * is closed with the same refusal code.
 */
import type { WalletSparkSend, WalletSparkSignRequest } from '@dfx.swiss/core';
import fixture from '../fixtures/derivation-v1.json';
import { isSparkAnswerTooLarge, SparkSendTooLargeError, SparkSignOutcome } from '../../index';
import { sparkClaimSigningPayload } from '../../spark/device/spark-claim-payload';
import { SPARK_REQUEST_POLL_MS, SparkDeviceSession } from '../../spark/device/spark-device-session';
import { bytesToHex, hexToBytes } from '../../util/bytes';
import {
  apiError,
  FAKE_ACCOUNT_ID,
  fakeLoader,
  fakeModule,
  fakeSigners,
  fakeWalletApi,
  katKeys,
  OPERATOR_RECIPIENTS,
  claimRequest,
  withSignContext,
  withRequestContext,
} from './fake-signers';
import { typedSends } from './typed-sends';

// These tests send to a destination the user typed (typed-sends.ts).
typedSends();

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const RECEIVER = fixture.vectors[1].spark;
const REQUEST_ID = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01';
const SEND = { destination: RECEIVER.address, amountSats: 1000, clientRequestId: REQUEST_ID };
const TRANSFER_ID = '01a26576-a3f9-7f03-8dc2-a1264c16aaad';
const CLAIM_REQUEST = claimRequest(TRANSFER_ID);
const PREPARED_CLAIM = {
  operatorPackages: [1, 2, 3].map((last) => ({
    operatorIdentifier: { bytes: [...new Array<number>(31).fill(0), last] },
    encryptedPackage: [last, last, last],
  })),
};
const CLAIM_PAYLOAD = bytesToHex(sparkClaimSigningPayload(CLAIM_REQUEST, PREPARED_CLAIM) as Uint8Array);

/** What wallet-api answers (`SparkAnswerTooLarge`), and what a proxy in front of it answers (no code of wallet-api). */
const TOO_LARGE = () => apiError('SparkAnswerTooLarge', 413);
const PROXY_TOO_LARGE = () => Object.assign(new Error('Payload Too Large'), { statusCode: 413 });

function sendRow(status: string): WalletSparkSend {
  const ready = status === 'prepared';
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
  return withSignContext({
    id: 's-1',
    destination: RECEIVER.address,
    kind: 'sparkAddress',
    invoiceExpiresAt: null,
    amountSats: 1000,
    amountFiat: null,
    rate: null,
    clientRequestId: REQUEST_ID,
    status,
    package: ready ? pkg : null,
    amountSat: ready ? 1000 : null,
    feeSat: ready ? 0 : null,
    target: ready ? pkg.target : null,
    paymentId: null,
    errorCode: null,
    createdAt: new Date(NOW).toISOString(),
    preparedAt: null,
    signedAt: null,
    publishedAt: null,
    expiresAt: ready ? new Date(Date.now() + 60_000).toISOString() : null,
    updatedAt: new Date(NOW).toISOString(),
  });
}

let nextId = 0;

function signRequest(change: Partial<WalletSparkSignRequest> = {}): WalletSparkSignRequest {
  nextId++;
  return withRequestContext({
    id: `0193002d-0000-7000-8000-${String(nextId).padStart(12, '0')}`,
    job: 'claim',
    jobRef: null,
    signer: 'spark',
    method: 'prepareClaim',
    request: { args: [CLAIM_REQUEST] },
    createdAt: new Date(Date.now()).toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    ...change,
  });
}

const claimMessage = (): WalletSparkSignRequest =>
  signRequest({ method: 'signMessage', request: { args: [{ $bytes: CLAIM_PAYLOAD }] } });

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0);
}

/** A running session whose long poll answers the batches of `rounds`, one per poll, then waits. */
async function start(
  rounds: WalletSparkSignRequest[][] = [],
  prepare?: (api: ReturnType<typeof fakeWalletApi>) => void,
  preparedClaim: unknown = PREPARED_CLAIM,
) {
  const api = fakeWalletApi();
  const signers = fakeSigners();
  signers.sparkSigner.prepareClaim.mockResolvedValue(preparedClaim);
  const queue = [...rounds];
  api.sparkSignRequests.mockImplementation(() => {
    const next = queue.shift();
    return next ? Promise.resolve({ requests: next }) : new Promise(() => undefined);
  });
  prepare?.(api);
  const session = new SparkDeviceSession({
    enabled: true,
    api,
    loader: fakeLoader(fakeModule(signers)),
    environment: { visible: () => true, online: () => true, subscribe: () => () => undefined },
    token: 'tok',
    accountId: FAKE_ACCOUNT_ID,
    random: () => 0.5,
  });
  const outcomes: SparkSignOutcome[] = [];
  session.on('signRequest', (outcome) => outcomes.push(outcome));
  await session.connect(katKeys());
  await flush();
  const answered = () => api.sparkAnswerSignRequest.mock.calls.map(([id]) => id);
  const refusals = () =>
    api.sparkRefuseSignRequest.mock.calls.map(([id, body]) => [id, (body as { code: string }).code]);
  return { api, signers, session, outcomes, answered, refusals };
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('isSparkAnswerTooLarge', () => {
  it('reads the status 413 and the code of wallet-api, and nothing else', () => {
    expect(isSparkAnswerTooLarge(TOO_LARGE())).toBe(true);
    expect(isSparkAnswerTooLarge(PROXY_TOO_LARGE())).toBe(true);
    expect(isSparkAnswerTooLarge(apiError('SparkAnswerTooLarge', 400))).toBe(true);
    expect(isSparkAnswerTooLarge(apiError('SparkRequestClosed', 409))).toBe(false);
    expect(isSparkAnswerTooLarge(Object.assign(new Error('lost'), { statusCode: 0 }))).toBe(false);
    expect(isSparkAnswerTooLarge(new Error('other'))).toBe(false);
    expect(isSparkAnswerTooLarge(null)).toBe(false);
  });
});

describe('SparkDeviceSession: the answer of a sign request is too large', () => {
  it.each([
    ['wallet-api', TOO_LARGE],
    ['a proxy', PROXY_TOO_LARGE],
  ])('posts the answer once, refuses the request once and keeps running (413 of %s)', async (_, error) => {
    const claim = signRequest();
    const { api, signers, session, outcomes, answered, refusals } = await start([[claim]], (fake) =>
      fake.sparkAnswerSignRequest.mockRejectedValue(error()),
    );

    expect(signers.sparkSigner.prepareClaim).toHaveBeenCalledTimes(1);
    expect(answered()).toEqual([claim.id]);
    expect(refusals()).toEqual([[claim.id, 'answer-too-large']]);
    // No new session start, no back-off: the loop went on to its next poll.
    expect(session.sessionState).toEqual({ status: 'running', attempt: 0 });
    expect(api.sparkStartSession).toHaveBeenCalledTimes(1);
    expect(api.sparkSignRequests).toHaveBeenCalledTimes(2);
    expect(outcomes).toEqual([
      {
        id: claim.id,
        job: 'claim',
        method: 'prepareClaim',
        outcome: 'refused',
        code: 'answer-too-large',
      },
    ]);

    // Much later: still exactly one answer and one refusal.
    await jest.advanceTimersByTimeAsync(300_000);
    expect(answered()).toEqual([claim.id]);
    expect(refusals()).toEqual([[claim.id, 'answer-too-large']]);
    await session.disconnect();
  });

  it('never signs or answers the request again when its refusal did not arrive: only the refusal is repeated', async () => {
    const claim = signRequest();
    // wallet-api still lists the request (its refusal failed), so the next poll hands it out again.
    const { signers, session, outcomes, answered, refusals } = await start([[claim], [claim]], (fake) => {
      fake.sparkAnswerSignRequest.mockRejectedValue(TOO_LARGE());
      fake.sparkRefuseSignRequest.mockRejectedValueOnce(apiError('InternalServerError', 500));
    });
    expect(session.sessionState.status).toBe('retrying');
    expect(outcomes).toEqual([]);

    await jest.advanceTimersByTimeAsync(120_000);
    await flush();
    expect(session.sessionState.status).toBe('running');
    expect(signers.sparkSigner.prepareClaim).toHaveBeenCalledTimes(1);
    expect(answered()).toEqual([claim.id]);
    // The refusal that failed and the one that arrived.
    expect(refusals()).toEqual([
      [claim.id, 'answer-too-large'],
      [claim.id, 'answer-too-large'],
    ]);
    expect(outcomes).toEqual([expect.objectContaining({ id: claim.id, outcome: 'refused', code: 'answer-too-large' })]);
    await session.disconnect();
  });

  it('takes back the claim signature that a prepareClaim answer wallet-api never got would have allowed', async () => {
    const claim = signRequest();
    const message = claimMessage();
    const { signers, session, refusals } = await start([[claim], [message]], (fake) =>
      fake.sparkAnswerSignRequest.mockRejectedValueOnce(TOO_LARGE()),
    );
    expect(signers.sparkSigner.signMessage).not.toHaveBeenCalled();
    expect(refusals()).toEqual([
      [claim.id, 'answer-too-large'],
      [message.id, 'policy'],
    ]);
    await session.disconnect();
  });

  it('refuses a too-large signMessage answer once as well, and a too-large answer that prepared no claim', async () => {
    const claim = signRequest();
    const message = claimMessage();
    const first = await start([[claim], [message]], (fake) =>
      fake.sparkAnswerSignRequest.mockResolvedValueOnce(undefined).mockRejectedValueOnce(TOO_LARGE()),
    );
    expect(first.signers.sparkSigner.signMessage).toHaveBeenCalledTimes(1);
    expect(first.answered()).toEqual([claim.id, message.id]);
    expect(first.refusals()).toEqual([[message.id, 'answer-too-large']]);
    await first.session.disconnect();

    const empty = signRequest();
    const second = await start([[empty]], (fake) => fake.sparkAnswerSignRequest.mockRejectedValue(TOO_LARGE()), {
      operatorPackages: [],
    });
    expect(second.refusals()).toEqual([[empty.id, 'answer-too-large']]);
    await second.session.disconnect();
  });

  it('still treats any other failure of an answer as before: the round is repeated', async () => {
    const claim = signRequest();
    const { session, refusals } = await start([[claim]], (fake) =>
      fake.sparkAnswerSignRequest.mockRejectedValue(apiError('InternalServerError', 500)),
    );
    expect(refusals()).toEqual([]);
    expect(session.sessionState).toEqual({ status: 'retrying', attempt: 1 });
    await session.disconnect();
  });
});

describe('SparkDeviceSession.send: the signature of a send is too large', () => {
  async function sending(error: () => Error) {
    const context = await start([], (fake) => {
      fake.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
      fake.sparkSignSend.mockRejectedValue(error());
    });
    const confirm = jest.fn(() => true);
    const outcome = context.session.send(SEND, confirm).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    await flush();
    return { ...context, confirm, failure: await outcome };
  }

  it.each([
    ['wallet-api', TOO_LARGE],
    ['a proxy', PROXY_TOO_LARGE],
  ])('ends with spark-send-too-large, posts the signature once and closes the send (413 of %s)', async (_, error) => {
    const { api, signers, session, confirm, failure } = await sending(error);

    expect(failure).toBeInstanceOf(SparkSendTooLargeError);
    expect(failure).toMatchObject({ code: 'spark-send-too-large', sendId: 's-1' });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(api.sparkSignSend).toHaveBeenCalledTimes(1);
    // Closed at wallet-api at once, not left open until it expires; never renewed.
    expect(api.sparkRefuseSend.mock.calls).toEqual([['s-1', { code: 'answer-too-large' }, 'tok']]);
    expect(api.sparkRenewSend).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(300_000);
    expect(api.sparkSignSend).toHaveBeenCalledTimes(1);
    await session.disconnect();
  });

  it('signs nothing more for that send: a repetition of the same payment intent is refused on the device', async () => {
    const { api, signers, session, confirm } = await sending(TOO_LARGE);
    api.sparkCreateSend.mockClear();
    // The same request id again: the device signed a package of it, so it is never taken up again (A1).
    await expect(session.send(SEND, confirm)).rejects.toMatchObject({ code: 'spark-send-signed' });

    expect(api.sparkCreateSend).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(api.sparkSignSend).toHaveBeenCalledTimes(1);
    await session.disconnect();
  });

  it('is not bound to the send any more: a sign request of it is refused', async () => {
    const { api, session } = await sending(TOO_LARGE);
    const frost = signRequest({
      job: 'send',
      jobRef: 's-1',
      method: 'signFrost',
      request: { args: [[{ derivation: { type: 'signingLeaf', leafId: { id: 'leaf' } }, adaptorV2: false }]] },
    });
    api.sparkSignRequests.mockResolvedValueOnce({ requests: [frost] });
    await session.disconnect();
    await session.connect(katKeys());
    await flush();
    await jest.advanceTimersByTimeAsync(SPARK_REQUEST_POLL_MS);
    expect(api.sparkAnswerSignRequest).not.toHaveBeenCalled();
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(frost.id, { code: 'policy' }, 'tok');
    await session.disconnect();
  });
});
