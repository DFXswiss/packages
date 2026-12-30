/**
 * Two ends of a send that wallet-api defines (its branch `feat/spark-send-cleanup`), each with a code of its own:
 *
 * - `POST spark/send` answers 429 `DestinationRateLimited` (the budget it shares with the destination check):
 *   `spark-send-rate-limited`. Nothing was stored; the request is not repeated by the session.
 * - a final send is removed 30 days after it became final, and `GET spark/send/:id` then answers 404
 *   `SparkRequestNotFound`: `spark-send-gone` for reading, following, renewing and declining it.
 */
import type { WalletSparkSend } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import fixture from '../fixtures/derivation-v1.json';
import {
  SPARK_REQUEST_POLL_MS,
  SparkDeviceSession,
  SparkSendGoneError,
  SparkSendRateLimitedError,
  WalletError,
} from '../../index';
import {
  apiError,
  FAKE_ACCOUNT_ID,
  fakeLoader,
  fakeModule,
  fakeSigners,
  fakeWalletApi,
  katKeys,
  withSignContext,
} from './fake-signers';
import { typedSends } from './typed-sends';

// These tests send to a destination the user typed (typed-sends.ts).
typedSends();

const NOW = Date.parse('2026-12-14T12:00:00.000Z');
const RECEIVER = fixture.vectors[1].spark;
const REQUEST_ID = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01';
const REQUEST = { destination: RECEIVER.address, amountSats: 1000, clientRequestId: REQUEST_ID };
const SEND_ID = '0193f0a1-7c5e-7d2a-9a41-5d3c6f0e8f2b';

/** wallet-api's 429 of `POST spark/send`, with its sentence for the user. */
function rateLimited(): ApiException {
  return new ApiException(
    429,
    'DestinationRateLimited',
    'DestinationRateLimited',
    undefined,
    true,
    undefined,
    'Too many requests. Try again in a minute.',
  );
}

/** wallet-api's 404 for a send it does not store (any more). */
const notFound = () => apiError('SparkRequestNotFound', 404);

function row(status: string): WalletSparkSend {
  return withSignContext({
    id: SEND_ID,
    destination: RECEIVER.address,
    kind: 'sparkAddress',
    invoiceExpiresAt: null,
    amountSats: 1000,
    amountFiat: null,
    rate: null,
    clientRequestId: REQUEST_ID,
    status,
    package: null,
    amountSat: null,
    feeSat: null,
    target: null,
    paymentId: null,
    errorCode: null,
    createdAt: new Date(NOW).toISOString(),
    preparedAt: null,
    signedAt: status === 'signed' ? new Date(NOW).toISOString() : null,
    publishedAt: null,
    expiresAt: null,
    updatedAt: new Date(NOW).toISOString(),
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0);
}

async function start() {
  const api = fakeWalletApi();
  const signers = fakeSigners();
  api.sparkSignRequests.mockImplementation(() => new Promise(() => undefined));
  const session = new SparkDeviceSession({
    enabled: true,
    api,
    loader: fakeLoader(fakeModule(signers)),
    environment: { visible: () => true, online: () => true, subscribe: () => () => undefined },
    token: 'tok',
    accountId: FAKE_ACCOUNT_ID,
  });
  await session.connect(katKeys());
  await flush();
  return { api, signers, session };
}

async function failure(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw new Error('expected a failure');
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('SparkDeviceSession.send: wallet-api limits the requests of an account (429)', () => {
  it('ends with spark-send-rate-limited: nothing is stored, confirmed or signed, and the request is not repeated', async () => {
    const { api, signers, session } = await start();
    const refusal = rateLimited();
    api.sparkCreateSend.mockRejectedValue(refusal);
    const confirm = jest.fn(() => true);

    const pending = failure(session.send(REQUEST, confirm));
    await jest.advanceTimersByTimeAsync(SPARK_REQUEST_POLL_MS * 10);
    const error = await pending;

    expect(error).toBeInstanceOf(SparkSendRateLimitedError);
    expect(error).toBeInstanceOf(WalletError);
    expect(error).toMatchObject({
      code: 'spark-send-rate-limited',
      clientRequestId: REQUEST_ID,
      retryable: true,
      userMessage: 'Too many requests. Try again in a minute.',
      cause: refusal,
    });
    // One request: the session does not spend the budget of the next minute by repeating it.
    expect(api.sparkCreateSend).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(api.sparkRefuseSend).not.toHaveBeenCalled();
  });

  it('carries the request id the session made, so the same intent can be sent again later', async () => {
    const { api, session } = await start();
    api.sparkCreateSend.mockRejectedValueOnce(apiError('DestinationRateLimited', 429));

    const error = (await failure(
      session.send({ destination: RECEIVER.address, amountSats: 1000 }, () => true),
    )) as SparkSendRateLimitedError;

    expect(error.code).toBe('spark-send-rate-limited');
    expect(error.userMessage).toBeUndefined();
    expect(error.clientRequestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(api.sparkCreateSend.mock.calls[0][0]).toMatchObject({ clientRequestId: error.clientRequestId });

    // A minute later the same intent goes through with the same id.
    const { clientRequestId } = error;
    api.sparkCreateSend.mockResolvedValue({ ...row('published'), clientRequestId });
    const again = await session.send({ destination: RECEIVER.address, amountSats: 1000, clientRequestId }, () => true);
    expect(again.outcome).toBe('published');
    expect(api.sparkCreateSend.mock.calls[1][0]).toMatchObject({ clientRequestId: error.clientRequestId });
  });

  it('still passes on every other refusal of the create as it is', async () => {
    const { api, session } = await start();
    const conflict = apiError('SparkRequestIdConflict', 409);
    api.sparkCreateSend.mockRejectedValue(conflict);

    expect(await failure(session.send(REQUEST, () => true))).toBe(conflict);
  });
});

describe('SparkDeviceSession: a send wallet-api no longer stores (404 after 30 days)', () => {
  it.each([
    ['readSend', (session: SparkDeviceSession) => session.readSend(SEND_ID), 'sparkSend'],
    ['followSend', (session: SparkDeviceSession) => session.followSend(SEND_ID), 'sparkSend'],
    ['renewSend', (session: SparkDeviceSession) => session.renewSend(SEND_ID), 'sparkRenewSend'],
    ['declineSend', (session: SparkDeviceSession) => session.declineSend(SEND_ID), 'sparkRefuseSend'],
  ] as const)('%s ends with spark-send-gone', async (_name, call, route) => {
    const { api, session } = await start();
    const refusal = notFound();
    api[route].mockRejectedValue(refusal);

    const error = await failure(call(session));

    expect(error).toBeInstanceOf(SparkSendGoneError);
    expect(error).toMatchObject({ code: 'spark-send-gone', gone: SEND_ID, cause: refusal });
    expect(api[route]).toHaveBeenCalledTimes(1);
  });

  it('ends a follow the same way when the send disappears while it is followed', async () => {
    const { api, session } = await start();
    api.sparkSend.mockResolvedValueOnce(row('signed')).mockRejectedValue(notFound());

    const pending = failure(session.followSend(SEND_ID));
    await jest.advanceTimersByTimeAsync(SPARK_REQUEST_POLL_MS * 2);

    expect(await pending).toMatchObject({ code: 'spark-send-gone', gone: SEND_ID });
  });

  it.each([
    ['readSend', (session: SparkDeviceSession) => session.readSend(SEND_ID), 'sparkSend'],
    ['followSend', (session: SparkDeviceSession) => session.followSend(SEND_ID), 'sparkSend'],
    ['renewSend', (session: SparkDeviceSession) => session.renewSend(SEND_ID), 'sparkRenewSend'],
    ['declineSend', (session: SparkDeviceSession) => session.declineSend(SEND_ID), 'sparkRefuseSend'],
  ] as const)('%s still passes on every other refusal as it is', async (_name, call, route) => {
    const { api, session } = await start();
    const closed = apiError('SparkRequestClosed', 409);
    api[route].mockRejectedValue(closed);

    expect(await failure(call(session))).toBe(closed);
  });

  it('reads and follows a send that is stored as before', async () => {
    const { api, session } = await start();
    api.sparkSend.mockResolvedValue(row('published'));

    await expect(session.readSend(SEND_ID)).resolves.toMatchObject({ outcome: 'published', final: true });
    await expect(session.followSend(SEND_ID)).resolves.toMatchObject({ outcome: 'published', mayPayAgain: false });
  });
});
