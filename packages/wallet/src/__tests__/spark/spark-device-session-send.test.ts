/**
 * `SparkDeviceSession.send` and what belongs to it: the request id of a payment intent, an amount in sats or in fiat,
 * the user's confirmation of exactly the sats that are signed, renewing a package that ran out, following the payment
 * to its end, and reading or following a send by its id after a reload.
 */
import type { WalletSparkSend, WalletSparkSignRequest } from '@dfx.swiss/core';
import fixture from '../fixtures/derivation-v1.json';
import {
  SPARK_REQUEST_POLL_MS,
  SPARK_SEND_CREATE_ATTEMPTS,
  SPARK_SEND_FOLLOW_TIMEOUT_MS,
  SPARK_SEND_MAX_RENEWALS,
  SparkDeviceSession,
  SparkDeviceSessionOptions,
  SparkPreparedSend,
  SparkSendDecision,
  SparkSendOpenError,
  SparkSendProgress,
  SparkSendResult,
  sparkSendResult,
} from '../../spark/device/spark-device-session';
import { SparkSendMismatchError } from '../../spark/device/spark-send-check';
import { SPARK_SSP_IDENTITY_PUBLIC_KEY } from '../../spark/device/spark-ssp';
import { hexToBytes } from '../../util/bytes';
import { WalletError } from '../../util/errors';
import { BOLT11_250K, BOLT11_DONATION, BOLT11_EXAMPLE_PAYMENT_HASH } from './bolt11-vectors';
import {
  apiError,
  FAKE_ACCOUNT_ID,
  fakeLoader,
  fakeModule,
  fakeSigners,
  fakeWalletApi,
  katKeys,
  OPERATOR_RECIPIENTS,
  transferLeaf,
  withSignContext,
  withRequestContext,
} from './fake-signers';
import { refundJob } from './session-harness';
import { typedSends } from './typed-sends';

// These tests send to a destination the user typed (typed-sends.ts).
typedSends();

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const RECEIVER = fixture.vectors[1].spark;
const RECEIVER_KEY = Array.from(hexToBytes(RECEIVER.identityPublicKey));
const SSP = Array.from(hexToBytes(SPARK_SSP_IDENTITY_PUBLIC_KEY));
const REQUEST_ID = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01';
const MADE_ID = '11111111-2222-4333-8444-555555555555';
const REQUEST = { destination: RECEIVER.address, amountSats: 1005, maxTotalSats: 1005, clientRequestId: REQUEST_ID };
const FIAT = { amount: '10.50', currency: 'chf' as const };
const RATE = { currency: 'chf', price: 72514.31, time: '2026-12-01T11:59:50.000Z' };
/** 10.50 CHF at 72514.31 CHF per bitcoin, rounded up to the next sat (the example of wallet-api's README). */
const FIAT_SATS = 14480;

type Row = WalletSparkSend;

/**
 * A send as wallet-api answers it; `prepared` carries a package for the Spark address of {@link RECEIVER}: 1005 sats
 * without a fee, as SDK 0.28.3 builds a package to a Spark address.
 */
function sendRow(status: string, change: Partial<Row> = {}, packageChange: Record<string, unknown> = {}): Row {
  const ready = status === 'prepared';
  const pkg = {
    type: 'transfer',
    prepareTransfer: {
      transferId: 't',
      receiverPublicKey: RECEIVER_KEY,
      leaves: [transferLeaf('leaf')],
      operatorRecipients: OPERATOR_RECIPIENTS,
      threshold: 2,
    },
    amountSat: 1005,
    feeSat: 0,
    target: { type: 'spark', address: RECEIVER.address },
    ...packageChange,
  };
  return withSignContext({
    id: 's-1',
    destination: RECEIVER.address,
    kind: 'sparkAddress',
    invoiceExpiresAt: null,
    amountSats: 1005,
    amountFiat: null,
    rate: null,
    clientRequestId: REQUEST_ID,
    status,
    package: ready ? pkg : null,
    amountSat: ready ? (pkg.amountSat as number) : null,
    feeSat: ready ? (pkg.feeSat as number) : null,
    target: ready ? pkg.target : null,
    paymentId: null,
    errorCode: null,
    createdAt: new Date(NOW).toISOString(),
    preparedAt: null,
    signedAt: null,
    publishedAt: null,
    expiresAt: ready ? new Date(Date.now() + 60_000).toISOString() : null,
    updatedAt: new Date(NOW).toISOString(),
    ...change,
  });
}

/** A prepared send of 10.50 CHF to the Spark address, as wallet-api quotes it. */
function fiatRow(change: Partial<Row> = {}, packageChange: Record<string, unknown> = {}): Row {
  return sendRow(
    'prepared',
    { amountSats: FIAT_SATS, amountFiat: FIAT, rate: RATE, ...change },
    { amountSat: FIAT_SATS, ...packageChange },
  );
}

/** A prepared send of the 250 000 sat example invoice, paid through the SSP. */
function invoiceRow(status = 'prepared', change: Partial<Row> = {}, packageChange: Record<string, unknown> = {}): Row {
  return sendRow(
    status,
    {
      destination: BOLT11_250K,
      kind: 'bolt11',
      invoiceExpiresAt: new Date(NOW + 3_600_000).toISOString(),
      amountSats: 250_000,
      ...change,
    },
    {
      prepareTransfer: {
        transferId: 't',
        receiverPublicKey: SSP,
        leaves: [transferLeaf('leaf')],
        operatorRecipients: OPERATOR_RECIPIENTS,
        threshold: 2,
      },
      amountSat: 250_000,
      feeSat: 12,
      target: { type: 'lightning', bolt11: BOLT11_250K },
      ...packageChange,
    },
  );
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0);
}

/** Lets the polls of a waiting `send` or `followSend` run: `steps` poll intervals. */
async function tick(steps = 1): Promise<void> {
  for (let i = 0; i < steps; i++) {
    await flush();
    await jest.advanceTimersByTimeAsync(SPARK_REQUEST_POLL_MS);
  }
  await flush();
}

let nextId = 0;

function signRequest(change: Partial<WalletSparkSignRequest>): WalletSparkSignRequest {
  nextId++;
  return withRequestContext({
    id: `0193002d-0000-7000-8000-${String(nextId).padStart(12, '0')}`,
    job: 'send',
    jobRef: 's-1',
    signer: 'spark',
    method: 'prepareTransfer',
    request: {
      args: [
        {
          transferId: 'u',
          receiverPublicKey: SSP,
          leaves: [transferLeaf('leaf-w')],
          operatorRecipients: OPERATOR_RECIPIENTS,
          threshold: 2,
        },
      ],
    },
    createdAt: new Date(Date.now()).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...change,
  });
}

async function start(options: Partial<SparkDeviceSessionOptions> = {}) {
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
    uuid: () => MADE_ID,
    ...options,
  });
  await session.connect(katKeys());
  await flush();
  /** Hands the waiting long poll these sign requests and lets the session answer them. */
  const signRequests = async (requests: WalletSparkSignRequest[]) => {
    await flush();
    (waiting.shift() as (value: { requests: WalletSparkSignRequest[] }) => void)({ requests });
    await flush();
  };
  return { api, signers, session, signRequests };
}

type Context = Awaited<ReturnType<typeof start>>;

/** Starts a send and collects its outcome, its progress and what the user was shown. */
function send(
  context: Context,
  request: Parameters<SparkDeviceSession['send']>[0] = REQUEST,
  decide: (prepared: SparkPreparedSend, call: number) => SparkSendDecision | Promise<SparkSendDecision> = () => true,
  options: Parameters<SparkDeviceSession['send']>[2] = {},
) {
  const shown: SparkPreparedSend[] = [];
  const progress: SparkSendProgress[] = [];
  const confirm = jest.fn((prepared: SparkPreparedSend) => {
    shown.push(prepared);
    return decide(prepared, shown.length);
  });
  const outcome = context.session
    .send(request, confirm, { onProgress: (step) => progress.push(step), ...options })
    .then(
      (result): { result?: SparkSendResult; error?: unknown } => ({ result }),
      (error: unknown) => ({ error }),
    );
  return { shown, progress, confirm, outcome };
}

function codeOf(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('sparkSendResult', () => {
  it.each([
    ['requested', 'open', false, false],
    ['prepared', 'open', false, false],
    ['signed', 'pending', false, false],
    ['publishing', 'pending', false, false],
    ['published', 'published', true, false],
    ['unknown', 'unknown', false, false],
    ['failed', 'failed', true, true],
    ['refused', 'refused', true, true],
    ['expired', 'expired', true, true],
    // A status this client does not know is never taken as an end, and never as a reason to pay again.
    ['settling', 'pending', false, false],
    ['constructor', 'pending', false, false],
  ])('reads %s as %s (final %s, may pay again %s)', (status, outcome, final, mayPayAgain) => {
    const row = sendRow(status);
    expect(sparkSendResult(row)).toEqual({ send: row, outcome, final, mayPayAgain });
  });

  it('keeps an unknown outcome apart from a failed one', () => {
    expect(sparkSendResult(sendRow('unknown')).mayPayAgain).toBe(false);
    expect(sparkSendResult(sendRow('failed')).mayPayAgain).toBe(true);
  });
});

describe('SparkDeviceSession.send: request id and amount', () => {
  it('sends the request id of the intent with the amount in sats, and reports it with the first progress', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow('published'));
    const { progress, outcome } = send(context);

    expect((await outcome).result?.outcome).toBe('published');
    expect(context.api.sparkCreateSend).toHaveBeenCalledWith(
      { destination: RECEIVER.address, amountSats: 1005, clientRequestId: REQUEST_ID },
      'tok',
    );
    expect(progress[0]).toEqual({ stage: 'creating', clientRequestId: REQUEST_ID });
  });

  it('makes a request id when the caller gives none', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow('published'));
    const { progress, outcome } = send(context, { ...REQUEST, clientRequestId: undefined });

    await outcome;
    expect(context.api.sparkCreateSend.mock.calls[0][0]).toMatchObject({ clientRequestId: MADE_ID });
    expect(progress[0].clientRequestId).toBe(MADE_ID);
  });

  it('makes the request id with crypto.randomUUID by default, a new one per call', async () => {
    const context = await start({ uuid: undefined });
    context.api.sparkCreateSend.mockResolvedValue(sendRow('published'));

    await send(context, { ...REQUEST, clientRequestId: undefined }).outcome;
    await send(context, { ...REQUEST, clientRequestId: undefined }).outcome;

    const ids = context.api.sparkCreateSend.mock.calls.map(
      (call) => (call[0] as { clientRequestId: string }).clientRequestId,
    );
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(ids[1]).not.toBe(ids[0]);
  });

  it.each([
    ['text that is no UUID', 'my-payment'],
    ['a UUID with a brace', `{${REQUEST_ID}}`],
    ['a number', 7 as unknown as string],
  ])('refuses %s as request id before anything is sent', async (_label, clientRequestId) => {
    const context = await start();
    const { error } = await send(context, { ...REQUEST, clientRequestId }).outcome;
    expect(codeOf(error)).toBe('spark-request-id-invalid');
    expect(context.api.sparkCreateSend).not.toHaveBeenCalled();
  });

  it('sends an invoice that carries its amount without an amount, and an amount-less one with the amount', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow('failed'));

    await send(context, { destination: BOLT11_250K, maxTotalSats: 300_000, clientRequestId: REQUEST_ID }).outcome;
    expect(context.api.sparkCreateSend).toHaveBeenLastCalledWith(
      { destination: BOLT11_250K, clientRequestId: REQUEST_ID },
      'tok',
    );
    await send(context, { destination: BOLT11_DONATION, amountSats: 7, maxTotalSats: 9, clientRequestId: REQUEST_ID })
      .outcome;
    expect(context.api.sparkCreateSend).toHaveBeenLastCalledWith(
      { destination: BOLT11_DONATION, amountSats: 7, clientRequestId: REQUEST_ID },
      'tok',
    );
  });

  it('sends an amount in fiat as entered, without sats', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow('failed'));

    await send(context, { destination: RECEIVER.address, amountFiat: { ...FIAT, extra: 1 } as typeof FIAT }).outcome;
    expect(context.api.sparkCreateSend).toHaveBeenCalledWith(
      { destination: RECEIVER.address, amountFiat: FIAT, clientRequestId: MADE_ID },
      'tok',
    );
  });

  it.each([
    ['no amount for a Spark address', { amountSats: undefined }],
    ['a fractional amount', { amountSats: 1.5 }],
    ['a zero amount', { amountSats: 0 }],
    ['a maximum that is no number', { maxTotalSats: null }],
    ['a fractional maximum', { maxTotalSats: 1000.5 }],
    ['a maximum below the amount', { maxTotalSats: 999 }],
    ['an amount in sats and in fiat at once', { amountFiat: FIAT }],
    ['a fiat amount with three decimal places', { amountSats: undefined, amountFiat: { ...FIAT, amount: '1.005' } }],
    ['a fiat amount of zero', { amountSats: undefined, amountFiat: { ...FIAT, amount: '0.00' } }],
    ['a fiat amount in another currency', { amountSats: undefined, amountFiat: { amount: '1', currency: 'gbp' } }],
    ['a fractional maximum for a fiat amount', { amountSats: undefined, amountFiat: FIAT, maxTotalSats: 1.5 }],
    ['a maximum of zero for a fiat amount', { amountSats: undefined, amountFiat: FIAT, maxTotalSats: 0 }],
    [
      'a fiat amount for an invoice with its own amount',
      { destination: BOLT11_250K, amountSats: undefined, amountFiat: FIAT },
    ],
    ['another amount than the invoice carries', { destination: BOLT11_250K, amountSats: 1 }],
  ])('refuses %s before anything is created', async (_label, change) => {
    const context = await start();
    const request = { ...REQUEST, ...change } as Parameters<SparkDeviceSession['send']>[0];
    const { error } = await send(context, request).outcome;
    expect(codeOf(error)).toBe('spark-amount-invalid');
    expect(context.api.sparkCreateSend).not.toHaveBeenCalled();
  });

  it('refuses a destination it cannot read, and a send while the session is not running', async () => {
    const context = await start();
    expect(codeOf((await send(context, { ...REQUEST, destination: 'lnurl1abc' }).outcome).error)).toBe(
      'spark-destination-unsupported',
    );
    await context.session.disconnect();
    expect(codeOf((await send(context).outcome).error)).toBe('spark-session-not-running');
    expect(context.api.sparkCreateSend).not.toHaveBeenCalled();
  });
});

describe('SparkDeviceSession.send: a lost answer never creates a second send', () => {
  it('asks again with the same request id when the answer of the create is lost', async () => {
    const context = await start();
    context.api.sparkCreateSend
      .mockRejectedValueOnce(apiError('Network error', 0))
      .mockRejectedValueOnce(apiError('Network error', 0))
      .mockResolvedValue(sendRow('published'));
    const { outcome } = send(context);
    await tick(2);

    expect((await outcome).result?.outcome).toBe('published');
    expect(context.api.sparkCreateSend).toHaveBeenCalledTimes(3);
    const bodies = context.api.sparkCreateSend.mock.calls.map((call) => call[0]);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
    expect(bodies[0]).toMatchObject({ clientRequestId: REQUEST_ID });
  });

  it('gives up after the attempts it has, and reports the lost answer', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockRejectedValue(apiError('Network error', 0));
    const { outcome } = send(context);
    await tick(SPARK_SEND_CREATE_ATTEMPTS);

    expect(codeOf((await outcome).error)).toBe('Network error');
    expect(context.api.sparkCreateSend).toHaveBeenCalledTimes(SPARK_SEND_CREATE_ATTEMPTS);
  });

  it.each([
    ['a refusal of wallet-api', apiError('SparkAmountRequired', 400)],
    ['an expired invoice', apiError('SparkInvoiceExpired', 410)],
    ['an open send that names no id', apiError('SparkInvoiceSendOpen', 409)],
    ['an error that is no object', null],
  ])('does not repeat the create after %s', async (_label, failure) => {
    const context = await start();
    context.api.sparkCreateSend.mockRejectedValue(failure);

    expect((await send(context).outcome).error).toBe(failure);
    expect(context.api.sparkCreateSend).toHaveBeenCalledTimes(1);
    expect(context.api.sparkSend).not.toHaveBeenCalled();
  });

  it('takes the same send up again with the same request id and follows it without signing twice', async () => {
    const context = await start();
    // wallet-api answers the send of this request id as it is now: signed by an earlier call.
    context.api.sparkCreateSend.mockResolvedValue(sendRow('signed', { signedAt: new Date(NOW).toISOString() }));
    context.api.sparkSend.mockResolvedValue(sendRow('published'));
    const { confirm, progress, outcome } = send(context);
    await tick();

    expect((await outcome).result).toMatchObject({ outcome: 'published', final: true });
    expect(confirm).not.toHaveBeenCalled();
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(context.api.sparkSignSend).not.toHaveBeenCalled();
    expect(context.api.sparkRenewSend).not.toHaveBeenCalled();
    expect(progress.map((step) => step.stage)).toEqual(['creating', 'preparing', 'following']);
  });

  it('never renews a send that expired after its signature', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow('expired', { signedAt: new Date(NOW).toISOString() }));

    expect((await send(context).outcome).result).toMatchObject({ outcome: 'expired', mayPayAgain: true });
    expect(context.api.sparkRenewSend).not.toHaveBeenCalled();
  });

  it.each(['failed', 'refused'])('answers a send that is %s before any signature, and unbinds it', async (status) => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow(status, { errorCode: 'insufficient-funds' }));
    const { confirm, outcome } = send(context);

    const { result } = await outcome;
    expect(result).toMatchObject({ outcome: status, final: true, mayPayAgain: true });
    expect(result?.send.errorCode).toBe('insufficient-funds');
    expect(confirm).not.toHaveBeenCalled();
    expect(context.api.sparkRefuseSend).not.toHaveBeenCalled();
    const swap = signRequest({});
    await context.signRequests([swap]);
    expect(context.api.sparkRefuseSignRequest).toHaveBeenCalledWith(swap.id, { code: 'policy' }, 'tok');
  });
});

describe('SparkDeviceSession.send: confirmation and signature', () => {
  it('creates, checks, asks the user, signs, posts the signature and follows the payment to its end', async () => {
    const context = await start();
    const { api, signers } = context;
    api.sparkCreateSend.mockResolvedValue(sendRow('requested'));
    api.sparkSend
      .mockResolvedValueOnce(sendRow('prepared'))
      .mockResolvedValueOnce(sendRow('publishing'))
      .mockResolvedValue(sendRow('published', { paymentId: 'p-1' }));
    api.sparkSignSend.mockResolvedValue(sendRow('signed'));
    const { shown, progress, outcome } = send(context);
    await tick(3);

    const { result } = await outcome;
    expect(result).toEqual({
      send: expect.objectContaining({ status: 'published', paymentId: 'p-1' }),
      outcome: 'published',
      final: true,
      mayPayAgain: false,
    });
    expect(shown).toEqual([
      {
        id: 's-1',
        clientRequestId: REQUEST_ID,
        destination: { kind: 'spark', address: RECEIVER.address, identityPublicKey: RECEIVER.identityPublicKey },
        amountSat: 1005,
        feeSat: 0,
        totalSat: 1005,
        swapSats: null,
        amountFiat: null,
        rate: null,
        invoiceExpiresAt: null,
        expiresAt: new Date(NOW + 60_000).toISOString(),
        renewals: 0,
        lnurl: null,
      },
    ]);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledWith(
      expect.objectContaining({ transferId: 't', receiverPublicKey: RECEIVER_KEY }),
    );
    expect(api.sparkSignSend).toHaveBeenCalledWith(
      's-1',
      { signature: { type: 'transfer', signed: { bytes: [1, 2, 3] } } },
      'tok',
    );
    expect(api.sparkRefuseSend).not.toHaveBeenCalled();
    expect(api.sparkRenewSend).not.toHaveBeenCalled();
    expect(progress).toEqual([
      { stage: 'creating', clientRequestId: REQUEST_ID },
      { stage: 'preparing', clientRequestId: REQUEST_ID, sendId: 's-1' },
      { stage: 'confirming', clientRequestId: REQUEST_ID, sendId: 's-1' },
      { stage: 'signing', clientRequestId: REQUEST_ID, sendId: 's-1' },
      { stage: 'following', clientRequestId: REQUEST_ID, sendId: 's-1' },
    ]);

    // The send stays bound: the shares for the refunds of its package are given. A leaf swap is not: the user
    // confirmed a package, and a swap needs a confirmation that names it.
    const share = signRequest({
      method: 'signFrost',
      request: { args: [[refundJob('send', 'leaf', { value: 1005 })]] },
    });
    const swap = signRequest({});
    await context.signRequests([share, swap]);
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledWith(share.id, expect.anything(), 'tok');
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(swap.id, { code: 'policy' }, 'tok');
  });

  it('works without a progress listener', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    context.api.sparkSignSend.mockResolvedValue(sendRow('published'));

    await expect(context.session.send(REQUEST, () => true)).resolves.toMatchObject({ outcome: 'published' });
  });

  it('shows the invoice expiry and pays an invoice through the SSP', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(invoiceRow());
    context.api.sparkSignSend.mockResolvedValue(invoiceRow('published'));
    const { shown, outcome } = send(context, { destination: BOLT11_250K, maxTotalSats: 250_012 });

    expect((await outcome).result?.outcome).toBe('published');
    expect(shown[0]).toMatchObject({
      destination: { kind: 'bolt11', invoice: BOLT11_250K, amountSats: 250_000 },
      amountSat: 250_000,
      feeSat: 12,
      totalSat: 250_012,
      invoiceExpiresAt: new Date(NOW + 3_600_000).toISOString(),
    });
  });

  it('shows no invoice expiry for a wallet-api that does not send one yet', async () => {
    const context = await start();
    const older = { ...sendRow('prepared') } as Partial<Row>;
    delete older.invoiceExpiresAt;
    context.api.sparkCreateSend.mockResolvedValue(older);
    context.api.sparkSignSend.mockResolvedValue(sendRow('published'));
    const { shown, outcome } = send(context);

    await outcome;
    expect(shown[0].invoiceExpiresAt).toBeNull();
  });

  it('signs nothing when the user declines, and nothing more for that send', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    const { error } = await send(context, REQUEST, () => false).outcome;

    expect(codeOf(error)).toBe('spark-send-declined');
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(context.api.sparkSignSend).not.toHaveBeenCalled();
    expect(context.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'user-declined' }, 'tok');
    const swap = signRequest({});
    await context.signRequests([swap]);
    expect(context.api.sparkRefuseSignRequest).toHaveBeenCalledWith(swap.id, { code: 'policy' }, 'tok');
  });

  it('takes only true as a yes', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    const { error } = await send(context, REQUEST, () => 'yes' as unknown as boolean).outcome;

    expect(codeOf(error)).toBe('spark-send-declined');
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
  });

  it('still reports the declined send when its refusal cannot be posted', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    context.api.sparkRefuseSend.mockRejectedValue(apiError('Offline', 0));

    expect(codeOf((await send(context, REQUEST, () => false).outcome).error)).toBe('spark-send-declined');
    expect(context.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another amount', sendRow('prepared', { amountSat: 2000 }, { amountSat: 2000 }), 'amount'],
    // A send to a Spark address has no fee: every leaf goes to the receiver, a fee as well.
    ['a fee to a Spark address', sendRow('prepared', { feeSat: 1 }, { feeSat: 1 }), 'fee'],
    ['a fee of 50 000 sats to a Spark address', sendRow('prepared', { feeSat: 50_000 }, { feeSat: 50_000 }), 'fee'],
    ['another receiver', sendRow('prepared', {}, { prepareTransfer: { receiverPublicKey: SSP } }), 'receiver'],
    [
      'another target',
      sendRow('prepared', {}, { target: { type: 'spark', address: fixture.vectors[2].spark.address } }),
      'target',
    ],
  ])('signs nothing and does not ask the user for a package with %s', async (_label, row, mismatch) => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(row);
    const { confirm, outcome } = send(context);

    const { error } = await outcome;
    expect(error).toBeInstanceOf(SparkSendMismatchError);
    expect((error as SparkSendMismatchError).mismatch).toBe(mismatch);
    expect(confirm).not.toHaveBeenCalled();
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(context.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'policy' }, 'tok');
  });

  it('signs nothing when the session stops while the user decides', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    const { error } = await send(context, REQUEST, async () => {
      await context.session.disconnect();
      return true;
    }).outcome;

    expect(codeOf(error)).toBe('spark-session-not-running');
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(context.api.sparkSignSend).not.toHaveBeenCalled();
    expect(context.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'invalid-request' }, 'tok');
  });

  it('reports a send that is not prepared in time and refuses nothing that was not prepared', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow('requested'));
    context.api.sparkSend.mockResolvedValue(sendRow('requested'));
    const { outcome } = send(context, REQUEST, () => true, { timeoutMs: 1_500 });
    await tick(3);

    expect(codeOf((await outcome).error)).toBe('spark-timeout');
    expect(context.api.sparkRefuseSend).not.toHaveBeenCalled();
  });

  it('keeps a signed send bound and reports the refusal when wallet-api refuses the signature', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    const closed = apiError('SparkRequestClosed', 409);
    context.api.sparkSignSend.mockRejectedValue(closed);

    expect((await send(context).outcome).error).toBe(closed);
    expect(context.api.sparkRefuseSend).not.toHaveBeenCalled();
    expect(context.api.sparkRenewSend).not.toHaveBeenCalled();
    const frost = signRequest({
      method: 'signFrost',
      // The hash of the refund of the package's leaf that pays the confirmed receiver, built by the device.
      request: { args: [[refundJob('send', 'leaf', { value: 1005 })]] },
    });
    await context.signRequests([frost]);
    expect(context.api.sparkAnswerSignRequest).toHaveBeenCalledWith(frost.id, expect.anything(), 'tok');
  });
});

describe('SparkDeviceSession.send: amount in fiat', () => {
  const request = { destination: RECEIVER.address, amountFiat: FIAT, clientRequestId: REQUEST_ID };

  it('shows sats, fee, fiat amount and rate, and signs exactly the sats the user confirmed', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(fiatRow());
    context.api.sparkSignSend.mockResolvedValue(fiatRow({ status: 'published' }));
    const { shown, outcome } = send(context, request);

    expect((await outcome).result?.outcome).toBe('published');
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({
      amountSat: FIAT_SATS,
      feeSat: 0,
      totalSat: FIAT_SATS,
      amountFiat: FIAT,
      rate: RATE,
      renewals: 0,
    });
    expect(context.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
  });

  it('accepts the same fiat amount in another spelling', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(fiatRow());
    context.api.sparkSignSend.mockResolvedValue(fiatRow({ status: 'published' }));
    const { outcome } = send(context, { ...request, amountFiat: { amount: '10.5', currency: 'chf' } });

    expect((await outcome).result?.outcome).toBe('published');
    expect(context.api.sparkCreateSend.mock.calls[0][0]).toMatchObject({
      amountFiat: { amount: '10.5', currency: 'chf' },
    });
  });

  it.each([
    ['another fiat amount than entered', fiatRow({ amountFiat: { amount: '10.51', currency: 'chf' } }), 'fiat'],
    ['another currency than entered', fiatRow({ amountFiat: { amount: '10.50', currency: 'eur' } }), 'fiat'],
    ['no fiat amount', fiatRow({ amountFiat: null }), 'fiat'],
    ['no rate', fiatRow({ rate: null }), 'rate'],
    ['a rate of another currency', fiatRow({ rate: { ...RATE, currency: 'eur' } }), 'rate'],
    ['a price of zero', fiatRow({ rate: { ...RATE, price: 0 } }), 'rate'],
    ['a price that is no number', fiatRow({ rate: { ...RATE, price: '72514.31' as unknown as number } }), 'rate'],
    ['an infinite price', fiatRow({ rate: { ...RATE, price: Infinity } }), 'rate'],
    ['a rate without time', fiatRow({ rate: { ...RATE, time: undefined as unknown as string } }), 'rate'],
    [
      'more sats than the fiat amount is worth',
      fiatRow({ amountSats: 15000, amountSat: 15000 }, { amountSat: 15000 }),
      'rate',
    ],
    [
      'fewer sats than the fiat amount is worth',
      fiatRow({ amountSats: 14000, amountSat: 14000 }, { amountSat: 14000 }),
      'rate',
    ],
    [
      'two sats more than the conversion',
      fiatRow({ amountSats: 14482, amountSat: 14482 }, { amountSat: 14482 }),
      'rate',
    ],
    ['a package amount other than the stored conversion', fiatRow({ amountSats: 14479 }), 'rate'],
    ['a package amount of zero', fiatRow({ amountSats: 0, amountSat: 0 }, { amountSat: 0 }), 'rate'],
  ])('signs nothing and does not ask the user for a quote with %s', async (_label, row, mismatch) => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(row);
    const { confirm, outcome } = send(context, request);

    const { error } = await outcome;
    expect(error).toBeInstanceOf(SparkSendMismatchError);
    expect((error as SparkSendMismatchError).mismatch).toBe(mismatch);
    expect(confirm).not.toHaveBeenCalled();
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(context.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'policy' }, 'tok');
  });

  it('holds a maximum the user gave next to the fiat amount', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(fiatRow());
    const { confirm, outcome } = send(context, { ...request, maxTotalSats: FIAT_SATS - 1 });

    expect(((await outcome).error as SparkSendMismatchError).mismatch).toBe('total');
    expect(confirm).not.toHaveBeenCalled();

    context.api.sparkCreateSend.mockResolvedValue(fiatRow());
    context.api.sparkSignSend.mockResolvedValue(fiatRow({ status: 'published' }));
    const within = send(context, { ...request, maxTotalSats: FIAT_SATS });
    expect((await within.outcome).result?.outcome).toBe('published');
  });

  it('rejects a renewed package that costs more than the user confirmed (a fee to the Spark address), and signs nothing', async () => {
    const context = await start();
    const { api, signers } = context;
    api.sparkCreateSend.mockResolvedValue(fiatRow());
    // The package runs out while the user decides; the renewed one has a fee, which a Spark address never has.
    api.sparkRenewSend.mockResolvedValue(sendRow('requested', { amountSats: FIAT_SATS, amountFiat: FIAT, rate: RATE }));
    api.sparkSend.mockImplementation(async () => fiatRow({ feeSat: 4 }, { feeSat: 4 }));
    const { shown, outcome } = send(context, request, (_prepared, call) => {
      if (call === 1) jest.setSystemTime(Date.now() + 120_000);
      return true;
    });
    await tick();

    expect((await outcome).error).toMatchObject({ code: 'spark-send-mismatch', mismatch: 'fee' });
    expect(shown.map((prepared) => [prepared.feeSat, prepared.totalSat, prepared.renewals])).toEqual([
      [0, FIAT_SATS, 0],
    ]);
    expect(api.sparkRenewSend).toHaveBeenCalledTimes(1);
    expect(signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(api.sparkSignSend).not.toHaveBeenCalled();
  });
});

describe('SparkDeviceSession.send: renewing a package', () => {
  it('renews a package that ran out before the user was asked, and asks once', async () => {
    const context = await start();
    const { api } = context;
    api.sparkCreateSend.mockResolvedValue(sendRow('prepared', { expiresAt: new Date(NOW - 1).toISOString() }));
    api.sparkRenewSend.mockResolvedValue(sendRow('requested'));
    api.sparkSend.mockImplementation(async () => sendRow('prepared'));
    api.sparkSignSend.mockResolvedValue(sendRow('published'));
    const { shown, progress, outcome } = send(context);
    await tick();

    expect((await outcome).result?.outcome).toBe('published');
    expect(api.sparkRenewSend).toHaveBeenCalledWith('s-1', 'tok');
    expect(shown).toHaveLength(1);
    expect(shown[0].renewals).toBe(1);
    expect(progress.map((step) => step.stage)).toEqual([
      'creating',
      'preparing',
      'preparing',
      'confirming',
      'signing',
      'following',
    ]);
    expect(api.sparkRefuseSend).not.toHaveBeenCalled();
  });

  it('signs a renewed package with exactly the confirmed amount and fee without asking again', async () => {
    const context = await start();
    const { api, signers } = context;
    api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    api.sparkRenewSend.mockResolvedValue(sendRow('requested'));
    api.sparkSend.mockImplementation(async () =>
      sendRow(
        'prepared',
        {},
        {
          prepareTransfer: {
            transferId: 't2',
            receiverPublicKey: RECEIVER_KEY,
            operatorRecipients: OPERATOR_RECIPIENTS,
            threshold: 2,
          },
        },
      ),
    );
    api.sparkSignSend.mockResolvedValue(sendRow('published'));
    const { shown, outcome } = send(context, REQUEST, () => {
      jest.setSystemTime(Date.now() + 120_000);
      return true;
    });
    await tick();

    expect((await outcome).result?.outcome).toBe('published');
    expect(shown).toHaveLength(1);
    expect(api.sparkRenewSend).toHaveBeenCalledTimes(1);
    // The signature is of the new package, never of the one that ran out.
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledWith(expect.objectContaining({ transferId: 't2' }));
  });

  it('asks again when the renewed package has another fee', async () => {
    // A Lightning payment: a send to a Spark address has no fee.
    const context = await start();
    const { api } = context;
    api.sparkCreateSend.mockResolvedValue(invoiceRow());
    api.sparkRenewSend.mockResolvedValue(invoiceRow('requested'));
    api.sparkSend.mockImplementation(async () => invoiceRow('prepared', { feeSat: 11 }, { feeSat: 11 }));
    api.sparkSignSend.mockResolvedValue(sendRow('published'));
    const request = { destination: BOLT11_250K, clientRequestId: REQUEST_ID };
    const { shown, outcome } = send(context, request, (_prepared, call) => {
      if (call === 1) jest.setSystemTime(Date.now() + 120_000);
      return true;
    });
    await tick();

    expect((await outcome).result?.outcome).toBe('published');
    expect(shown.map((prepared) => prepared.feeSat)).toEqual([12, 11]);
  });

  it('renews when the user asks for a current package, and confirms that one', async () => {
    const context = await start();
    const { api, signers } = context;
    api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    api.sparkRenewSend.mockResolvedValue(sendRow('requested'));
    api.sparkSend.mockImplementation(async () => sendRow('prepared'));
    api.sparkSignSend.mockResolvedValue(sendRow('published'));
    const { shown, outcome } = send(context, REQUEST, (_prepared, call) => (call === 1 ? 'renew' : true));
    await tick();

    expect((await outcome).result?.outcome).toBe('published');
    expect(shown.map((prepared) => prepared.renewals)).toEqual([0, 1]);
    expect(api.sparkRenewSend).toHaveBeenCalledTimes(1);
    expect(api.sparkRefuseSend).not.toHaveBeenCalled();
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
  });

  it('renews when wallet-api answers that the package ran out on the way, and signs the new one after a second yes', async () => {
    const context = await start();
    const { api, signers } = context;
    api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    api.sparkSignSend
      .mockRejectedValueOnce(apiError('SparkRequestExpired', 410))
      .mockResolvedValue(sendRow('published'));
    api.sparkRenewSend.mockResolvedValue(sendRow('requested'));
    api.sparkSend.mockImplementation(async () =>
      sendRow(
        'prepared',
        {},
        {
          prepareTransfer: {
            transferId: 't2',
            receiverPublicKey: RECEIVER_KEY,
            operatorRecipients: OPERATOR_RECIPIENTS,
            threshold: 2,
          },
        },
      ),
    );
    const { shown, outcome } = send(context);
    await tick();

    expect((await outcome).result?.outcome).toBe('published');
    // The yes went into the first signature: the renewed package, with the same amount and fee, is confirmed again.
    expect(shown).toHaveLength(2);
    expect(api.sparkRenewSend).toHaveBeenCalledTimes(1);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(2);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenLastCalledWith(expect.objectContaining({ transferId: 't2' }));
  });

  it('renews a send that expired before any signature', async () => {
    const context = await start();
    const { api } = context;
    api.sparkCreateSend.mockResolvedValue(sendRow('expired'));
    api.sparkRenewSend.mockResolvedValue(sendRow('prepared'));
    api.sparkSignSend.mockResolvedValue(sendRow('published'));
    const { shown, outcome } = send(context);

    expect((await outcome).result?.outcome).toBe('published');
    expect(api.sparkRenewSend).toHaveBeenCalledTimes(1);
    expect(shown[0].renewals).toBe(1);
  });

  it('gives up after its renewals and closes the send', async () => {
    const context = await start();
    const { api } = context;
    const runOut = () => sendRow('prepared', { expiresAt: new Date(Date.now() - 1).toISOString() });
    api.sparkCreateSend.mockResolvedValue(runOut());
    api.sparkRenewSend.mockImplementation(async () => runOut());
    const { confirm, outcome } = send(context);

    expect(codeOf((await outcome).error)).toBe('spark-send-expired');
    expect(api.sparkRenewSend).toHaveBeenCalledTimes(SPARK_SEND_MAX_RENEWALS);
    expect(confirm).not.toHaveBeenCalled();
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'invalid-request' }, 'tok');
  });

  it('reports a renewal wallet-api refuses, for example for an invoice that has expired', async () => {
    const context = await start();
    const expired = apiError('SparkInvoiceExpired', 410);
    context.api.sparkCreateSend.mockResolvedValue(sendRow('prepared', { expiresAt: new Date(NOW - 1).toISOString() }));
    context.api.sparkRenewSend.mockRejectedValue(expired);

    expect((await send(context).outcome).error).toBe(expired);
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
  });
});

describe('SparkDeviceSession.send: an invoice that already has a send', () => {
  const request = { destination: BOLT11_250K, maxTotalSats: 250_012, clientRequestId: REQUEST_ID };

  function open(sendId: unknown = 's-1') {
    return Object.assign(apiError('SparkInvoiceSendOpen', 409), { sendId });
  }

  it('takes up the open send, renews it and lets the user confirm its new package', async () => {
    const context = await start();
    const { api, signers } = context;
    api.sparkCreateSend.mockRejectedValue(open());
    // Its package ran out, and the sync service has not set it expired yet.
    api.sparkSend.mockResolvedValueOnce(invoiceRow('prepared', { expiresAt: new Date(NOW - 1).toISOString() }));
    api.sparkRenewSend.mockResolvedValue(invoiceRow('requested'));
    api.sparkSend.mockImplementation(async () => invoiceRow());
    api.sparkSignSend.mockResolvedValue(invoiceRow('published'));
    const { shown, outcome } = send(context, request);
    await tick();

    expect((await outcome).result?.outcome).toBe('published');
    expect(api.sparkCreateSend).toHaveBeenCalledTimes(1);
    expect(api.sparkSend).toHaveBeenNthCalledWith(1, 's-1', 'tok');
    expect(api.sparkRenewSend).toHaveBeenCalledWith('s-1', 'tok');
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ id: 's-1', totalSat: 250_012 });
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);

    // The send it took up is bound: its sign requests are answered.
    const frost = signRequest({
      method: 'signFrost',
      // The hash of the HTLC refund for the payment hash of the confirmed invoice, built by the device.
      request: { args: [[refundJob('send', 'leaf', { value: 250_012, paymentHash: BOLT11_EXAMPLE_PAYMENT_HASH })]] },
    });
    await context.signRequests([frost]);
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledWith(frost.id, expect.anything(), 'tok');
  });

  it('takes up an open send that is still requested without renewing it', async () => {
    const context = await start();
    const { api } = context;
    api.sparkCreateSend.mockRejectedValue(open());
    api.sparkSend.mockResolvedValueOnce(invoiceRow('requested'));
    api.sparkSend.mockImplementation(async () => invoiceRow());
    api.sparkSignSend.mockResolvedValue(invoiceRow('published'));
    const { outcome } = send(context, request);
    await tick();

    expect((await outcome).result?.outcome).toBe('published');
    expect(api.sparkRenewSend).not.toHaveBeenCalled();
  });

  it.each([
    ['signed', invoiceRow('signed')],
    ['publishing', invoiceRow('publishing')],
    ['of unknown outcome', invoiceRow('unknown')],
    ['prepared again but carries a signature time', invoiceRow('prepared', { signedAt: new Date(NOW).toISOString() })],
  ])('never renews or signs an open send that is %s; it names the send to follow', async (_label, row) => {
    const context = await start();
    context.api.sparkCreateSend.mockRejectedValue(open());
    context.api.sparkSend.mockResolvedValue(row);
    const { confirm, outcome } = send(context, request);

    const { error } = await outcome;
    expect(error).toBeInstanceOf(SparkSendOpenError);
    expect(error).toBeInstanceOf(WalletError);
    expect(codeOf(error)).toBe('spark-send-open');
    expect((error as SparkSendOpenError).sendId).toBe('s-1');
    expect(context.api.sparkRenewSend).not.toHaveBeenCalled();
    expect(context.api.sparkRefuseSend).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(context.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
  });

  it('does not take up a send to another destination', async () => {
    const context = await start();
    const refusal = open();
    context.api.sparkCreateSend.mockRejectedValue(refusal);
    context.api.sparkSend.mockResolvedValue(invoiceRow('prepared', { destination: BOLT11_DONATION }));

    expect((await send(context, request).outcome).error).toBe(refusal);
    expect(context.api.sparkRenewSend).not.toHaveBeenCalled();
  });

  it('refuses the open send when its package does not match what the user asked for now', async () => {
    const context = await start();
    const { api } = context;
    api.sparkCreateSend.mockRejectedValue(open());
    api.sparkSend.mockResolvedValueOnce(invoiceRow('requested'));
    api.sparkSend.mockImplementation(async () => invoiceRow());
    const { confirm, outcome } = send(context, { ...request, maxTotalSats: 250_000 });
    await tick();

    expect(((await outcome).error as SparkSendMismatchError).mismatch).toBe('total');
    expect(confirm).not.toHaveBeenCalled();
    expect(api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'policy' }, 'tok');
  });
});

describe('SparkDeviceSession.send: following the payment', () => {
  it.each([
    ['failed', true],
    ['refused', true],
    ['expired', true],
    ['unknown', false],
  ])('ends with %s (may pay again: %s) and keeps unknown apart from failed', async (status, mayPayAgain) => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    context.api.sparkSignSend.mockResolvedValue(sendRow('signed'));
    context.api.sparkSend.mockResolvedValue(sendRow(status, { errorCode: 'x' }));
    const { outcome } = send(context);
    await tick();

    expect((await outcome).result).toMatchObject({ outcome: status, final: status !== 'unknown', mayPayAgain });
  });

  it('answers pending when the wait is over, and follows on later by id', async () => {
    const context = await start();
    const { api, session } = context;
    api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    api.sparkSignSend.mockResolvedValue(sendRow('signed'));
    api.sparkSend.mockResolvedValue(sendRow('publishing'));
    const { outcome } = send(context, REQUEST, () => true, { followTimeoutMs: 2_500 });
    await tick(4);

    expect((await outcome).result).toMatchObject({ outcome: 'pending', final: false, mayPayAgain: false });
    expect(api.sparkSend).toHaveBeenCalledTimes(3);

    api.sparkSend.mockResolvedValue(sendRow('published'));
    const later = session.followSend('s-1');
    await tick();
    await expect(later).resolves.toMatchObject({ outcome: 'published' });
  });

  it('follows for two minutes by default', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    context.api.sparkSignSend.mockResolvedValue(sendRow('signed'));
    context.api.sparkSend.mockResolvedValue(sendRow('signed'));
    const { outcome } = send(context);
    await flush();
    await jest.advanceTimersByTimeAsync(SPARK_SEND_FOLLOW_TIMEOUT_MS - SPARK_REQUEST_POLL_MS);
    let done = false;
    void outcome.then(() => (done = true));
    await flush();
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(2 * SPARK_REQUEST_POLL_MS);

    expect((await outcome).result?.outcome).toBe('pending');
  });

  it('follows a send whose signature answer was lost, and never renews or signs it again', async () => {
    const context = await start();
    const { api, signers } = context;
    api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    api.sparkSignSend.mockRejectedValue(apiError('Network error', 0));
    // wallet-api did store the signature; the next reads show it.
    api.sparkSend
      .mockRejectedValueOnce(apiError('Network error', 0))
      .mockResolvedValueOnce(sendRow('signed'))
      .mockResolvedValue(sendRow('published'));
    const { outcome } = send(context);
    await tick(3);

    expect((await outcome).result?.outcome).toBe('published');
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(api.sparkSignSend).toHaveBeenCalledTimes(1);
    expect(api.sparkRenewSend).not.toHaveBeenCalled();
    expect(api.sparkRefuseSend).not.toHaveBeenCalled();
  });

  it('answers pending, not open, when a signature whose answer was lost never shows', async () => {
    const context = await start();
    const { api } = context;
    api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    api.sparkSignSend.mockRejectedValue(apiError('Network error', 0));
    api.sparkSend.mockImplementation(async () => sendRow('prepared'));
    const { outcome } = send(context, REQUEST, () => true, { followTimeoutMs: 1_500 });
    await tick(3);

    expect((await outcome).result).toMatchObject({ outcome: 'pending', final: false, mayPayAgain: false });
    expect(api.sparkRenewSend).not.toHaveBeenCalled();
    // Still bound: wallet-api may hold the signature, and the shares for the refunds of its package are given.
    const share = signRequest({
      method: 'signFrost',
      request: { args: [[refundJob('send', 'leaf', { value: 1005 })]] },
    });
    await context.signRequests([share]);
    expect(api.sparkAnswerSignRequest).toHaveBeenCalledWith(share.id, expect.anything(), 'tok');
  });

  it('reports a read that wallet-api refuses while following', async () => {
    const context = await start();
    const gone = apiError('SessionInvalid', 401);
    context.api.sparkCreateSend.mockResolvedValue(sendRow('prepared'));
    context.api.sparkSignSend.mockResolvedValue(sendRow('signed'));
    context.api.sparkSend.mockRejectedValue(gone);
    const { outcome } = send(context);
    await tick();

    expect((await outcome).error).toBe(gone);
    expect(context.api.sparkRefuseSend).not.toHaveBeenCalled();
  });
});

describe('SparkDeviceSession: a send by its id', () => {
  it('reads a send without changing or signing anything, also while the session is not running', async () => {
    const context = await start();
    await context.session.disconnect();
    context.api.sparkSend.mockResolvedValue(sendRow('unknown'));

    await expect(context.session.readSend('s-9')).resolves.toMatchObject({ outcome: 'unknown', mayPayAgain: false });
    expect(context.api.sparkSend).toHaveBeenCalledWith('s-9', 'tok');
    expect(context.api.sparkRenewSend).not.toHaveBeenCalled();
  });

  it('follows a signed send to its end after a reload', async () => {
    const context = await start();
    context.api.sparkSend
      .mockResolvedValueOnce(sendRow('signed'))
      .mockResolvedValueOnce(sendRow('publishing'))
      .mockResolvedValue(sendRow('published'));
    const result = context.session.followSend('s-1', { timeoutMs: 10_000 });
    await tick(2);

    await expect(result).resolves.toMatchObject({ outcome: 'published', final: true });
    expect(context.api.sparkSend).toHaveBeenCalledTimes(3);
  });

  it('answers a send that is not signed yet as open at once, and does not bind it', async () => {
    const context = await start();
    context.api.sparkSend.mockResolvedValue(sendRow('prepared'));

    await expect(context.session.followSend('s-1')).resolves.toMatchObject({ outcome: 'open', final: false });
    expect(context.api.sparkSend).toHaveBeenCalledTimes(1);
    const swap = signRequest({});
    await context.signRequests([swap]);
    expect(context.api.sparkRefuseSignRequest).toHaveBeenCalledWith(swap.id, { code: 'policy' }, 'tok');
  });

  it('ends the wait of a follow as pending', async () => {
    const context = await start();
    context.api.sparkSend.mockResolvedValue(sendRow('signed'));
    const result = context.session.followSend('s-1', { timeoutMs: 1_500 });
    await tick(3);

    await expect(result).resolves.toMatchObject({ outcome: 'pending' });
  });

  it('renews a send by its id through the renew route and answers the send', async () => {
    const context = await start();
    const renewed = sendRow('requested');
    context.api.sparkRenewSend.mockResolvedValue(renewed);

    await expect(context.session.renewSend('s-1')).resolves.toBe(renewed);
    expect(context.api.sparkRenewSend).toHaveBeenCalledWith('s-1', 'tok');
  });
});
