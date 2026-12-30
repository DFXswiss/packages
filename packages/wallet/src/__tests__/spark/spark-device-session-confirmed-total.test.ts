/**
 * `SparkDeviceSession.send` without `maxTotalSats`: the total is bound by what the user confirms. The session shows
 * amount, fee and total of the prepared package and signs only the package it showed. The confirmed fee is binding: a
 * renewed package that costs more is rejected, one that costs less or has another amount is confirmed again. The checks of the device (target, receiver, amount) stay as they are.
 * The fee cases pay an amount-less invoice: a send to a Spark address has no fee, and one with a fee is refused.
 */
import type { WalletSparkSend } from '@dfx.swiss/core';
import fixture from '../fixtures/derivation-v1.json';
import {
  SPARK_REQUEST_POLL_MS,
  SparkDeviceSession,
  SparkPreparedSend,
  SparkSendDecision,
  SparkSendResult,
} from '../../spark/device/spark-device-session';
import { SparkFeeIncreasedError } from '../../spark/device/spark-device-session';
import { SparkSendMismatchError } from '../../spark/device/spark-send-check';
import { SPARK_SSP_IDENTITY_PUBLIC_KEY } from '../../spark/device/spark-ssp';
import { hexToBytes } from '../../util/bytes';
import { BOLT11_250K, BOLT11_DONATION } from './bolt11-vectors';
import {
  FAKE_ACCOUNT_ID,
  fakeLoader,
  fakeModule,
  fakeSigners,
  fakeWalletApi,
  katKeys,
  OPERATOR_RECIPIENTS,
  withSignContext,
} from './fake-signers';
import { typedSends } from './typed-sends';

// These tests send to a destination the user typed (typed-sends.ts).
typedSends();

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const RECEIVER = fixture.vectors[1].spark;
const RECEIVER_KEY = Array.from(hexToBytes(RECEIVER.identityPublicKey));
const SSP = Array.from(hexToBytes(SPARK_SSP_IDENTITY_PUBLIC_KEY));
const REQUEST_ID = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01';
/**
 * An amount in sats without any bound for the total, to an amount-less invoice: a Lightning payment has a fee, which
 * the service provider takes. A send to a Spark address has none.
 */
const REQUEST = { destination: BOLT11_DONATION, amountSats: 1000, clientRequestId: REQUEST_ID };
/** The same amount to the Spark address. */
const SPARK_REQUEST = { destination: RECEIVER.address, amountSats: 1000, clientRequestId: REQUEST_ID };

type Row = WalletSparkSend;

function sendRow(status: string, change: Partial<Row> = {}, packageChange: Record<string, unknown> = {}): Row {
  const ready = status === 'prepared';
  const pkg = {
    type: 'transfer',
    prepareTransfer: {
      transferId: 't',
      receiverPublicKey: RECEIVER_KEY,
      leaves: [],
      operatorRecipients: OPERATOR_RECIPIENTS,
      threshold: 2,
    },
    amountSat: 1000,
    feeSat: 0,
    target: { type: 'spark', address: RECEIVER.address },
    ...packageChange,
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

/** A prepared send of `amount` sats with `feeSat` and the transfer `transferId`, to the amount-less invoice. */
function priced(feeSat: number, transferId = 't', amount = 1000): Row {
  return invoiceRow(BOLT11_DONATION, amount, feeSat, transferId);
}

/** A prepared send of `amount` sats to the Spark address, without a fee. */
function sparkRow(amount: number): Row {
  return sendRow('prepared', { amountSats: amount }, { amountSat: amount });
}

/** A prepared send of an invoice, paid through the SSP. */
function invoiceRow(invoice: string, amount: number, feeSat = 12, transferId = 't'): Row {
  return sendRow(
    'prepared',
    {
      destination: invoice,
      kind: 'bolt11',
      invoiceExpiresAt: new Date(NOW + 3_600_000).toISOString(),
      amountSats: amount,
    },
    {
      prepareTransfer: {
        transferId,
        receiverPublicKey: SSP,
        leaves: [],
        operatorRecipients: OPERATOR_RECIPIENTS,
        threshold: 2,
      },
      amountSat: amount,
      feeSat,
      target: { type: 'lightning', bolt11: invoice },
    },
  );
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0);
}

async function tick(steps = 1): Promise<void> {
  for (let i = 0; i < steps; i++) {
    await flush();
    await jest.advanceTimersByTimeAsync(SPARK_REQUEST_POLL_MS);
  }
  await flush();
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
  api.sparkSignSend.mockResolvedValue(sendRow('published'));
  return { api, signers, session };
}

type Context = Awaited<ReturnType<typeof start>>;

function send(
  context: Context,
  request: Parameters<SparkDeviceSession['send']>[0] = REQUEST,
  decide: (prepared: SparkPreparedSend, call: number) => SparkSendDecision | Promise<SparkSendDecision> = () => true,
) {
  const shown: SparkPreparedSend[] = [];
  const confirm = jest.fn((prepared: SparkPreparedSend) => {
    shown.push(prepared);
    return decide(prepared, shown.length);
  });
  const outcome = context.session.send(request, confirm).then(
    (result): { result?: SparkSendResult; error?: unknown } => ({ result }),
    (error: unknown) => ({ error }),
  );
  return { shown, confirm, outcome };
}

/** The transfers the device signed, by their id. */
function signedTransfers(context: Context): unknown[] {
  return context.signers.sparkSigner.prepareTransfer.mock.calls.map(
    (call) => (call[0] as { transferId: unknown }).transferId,
  );
}

/** Lets the package the user is looking at run out, so the session renews it. */
function runOut(): void {
  jest.setSystemTime(Date.now() + 120_000);
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('SparkDeviceSession.send without maxTotalSats', () => {
  it('shows amount, fee and total of the prepared package and signs that package after the confirmation', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(priced(5));
    const { shown, confirm, outcome } = send(context);

    expect((await outcome).result?.outcome).toBe('published');
    expect(context.api.sparkCreateSend).toHaveBeenCalledWith(
      { destination: BOLT11_DONATION, amountSats: 1000, clientRequestId: REQUEST_ID },
      'tok',
    );
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ id: 's-1', amountSat: 1000, feeSat: 5, totalSat: 1005, renewals: 0 });
    expect(confirm.mock.invocationCallOrder[0]).toBeLessThan(
      context.signers.sparkSigner.prepareTransfer.mock.invocationCallOrder[0],
    );
    expect(signedTransfers(context)).toEqual(['t']);
  });

  it('pays a Spark address without a fee', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(sparkRow(1000));
    const { shown, outcome } = send(context, SPARK_REQUEST);

    expect((await outcome).result?.outcome).toBe('published');
    expect(context.api.sparkCreateSend).toHaveBeenCalledWith(SPARK_REQUEST, 'tok');
    expect(shown[0]).toMatchObject({ amountSat: 1000, feeSat: 0, totalSat: 1000 });
    expect(signedTransfers(context)).toEqual(['t']);
  });

  it.each([1, 5, 50_000])(
    'signs nothing and does not ask the user for a package to a Spark address with a fee of %i sats',
    async (fee) => {
      // Every leaf of a transfer to a Spark address goes to the receiver: the "fee" would be the receiver's as well.
      const context = await start();
      context.api.sparkCreateSend.mockResolvedValue(sendRow('prepared', { feeSat: fee }, { feeSat: fee }));
      const { confirm, outcome } = send(context, SPARK_REQUEST);

      const { error } = await outcome;
      expect((error as SparkSendMismatchError).mismatch).toBe('fee');
      expect(confirm).not.toHaveBeenCalled();
      expect(signedTransfers(context)).toEqual([]);
      expect(context.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'policy' }, 'tok');
    },
  );

  it('pays an invoice with its own amount: the amount is the one read from the invoice on the device', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(invoiceRow(BOLT11_250K, 250_000));
    const { shown, outcome } = send(context, { destination: BOLT11_250K, clientRequestId: REQUEST_ID });

    expect((await outcome).result?.outcome).toBe('published');
    expect(context.api.sparkCreateSend).toHaveBeenCalledWith(
      { destination: BOLT11_250K, clientRequestId: REQUEST_ID },
      'tok',
    );
    expect(shown[0]).toMatchObject({ amountSat: 250_000, feeSat: 12, totalSat: 250_012 });
    expect(signedTransfers(context)).toEqual(['t']);
  });

  it('pays an amount-less invoice with the amount the user entered', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(invoiceRow(BOLT11_DONATION, 7, 1));
    const { shown, outcome } = send(context, {
      destination: BOLT11_DONATION,
      amountSats: 7,
      clientRequestId: REQUEST_ID,
    });

    expect((await outcome).result?.outcome).toBe('published');
    expect(shown[0]).toMatchObject({ amountSat: 7, feeSat: 1, totalSat: 8 });
  });

  it.each([
    ['a Spark address', SPARK_REQUEST, sparkRow(1001)],
    ['a Spark address, one sat less', SPARK_REQUEST, sparkRow(999)],
    ['an amount-less invoice with a fee', REQUEST, priced(5, 't', 1001)],
    [
      'an invoice with its own amount',
      { destination: BOLT11_250K, clientRequestId: REQUEST_ID },
      invoiceRow(BOLT11_250K, 250_001),
    ],
    [
      'an amount-less invoice',
      { destination: BOLT11_DONATION, amountSats: 7, clientRequestId: REQUEST_ID },
      invoiceRow(BOLT11_DONATION, 8),
    ],
  ])(
    'signs nothing and does not ask the user when the package of %s has another amount',
    async (_label, request, row) => {
      const context = await start();
      // The create names what was posted; the send is read with the other amount once it is prepared.
      const { amountSats = null } = request as { amountSats?: number };
      const created = sendRow('requested', { destination: request.destination, amountSats });
      context.api.sparkCreateSend.mockResolvedValue(created);
      context.api.sparkSend.mockResolvedValue(row);
      const { confirm, outcome } = send(context, request);
      await tick();

      const { error } = await outcome;
      expect(error).toBeInstanceOf(SparkSendMismatchError);
      expect((error as SparkSendMismatchError).mismatch).toBe('amount');
      expect(confirm).not.toHaveBeenCalled();
      expect(signedTransfers(context)).toEqual([]);
      expect(context.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'policy' }, 'tok');
    },
  );

  it.each([
    ['another receiver', sendRow('prepared', {}, { prepareTransfer: { receiverPublicKey: SSP } }), 'receiver'],
    [
      'another target',
      sendRow('prepared', {}, { target: { type: 'spark', address: fixture.vectors[2].spark.address } }),
      'target',
    ],
    // The fee the user is shown is the fee of the package that is signed.
    ['a fee in the row that is not the fee of the package', sendRow('prepared', { feeSat: 4 }), 'amount-invalid'],
    ['a fee that is no whole number of sats', sendRow('prepared', { feeSat: 1.5 }, { feeSat: 1.5 }), 'amount-invalid'],
    ['a negative fee', sendRow('prepared', { feeSat: -1 }, { feeSat: -1 }), 'amount-invalid'],
  ])('signs nothing and does not ask the user for a package with %s', async (_label, row, mismatch) => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(row);
    const { confirm, outcome } = send(context, SPARK_REQUEST);

    const { error } = await outcome;
    expect((error as SparkSendMismatchError).mismatch).toBe(mismatch);
    expect(confirm).not.toHaveBeenCalled();
    expect(signedTransfers(context)).toEqual([]);
  });

  it('refuses no fee by itself: whatever wallet-api prepared is shown, and only the user decides', async () => {
    const context = await start();
    // A fee far above the amount. Nothing in the package bounds it; the user sees it and declines.
    context.api.sparkCreateSend.mockResolvedValue(priced(50_000));
    const { shown, outcome } = send(context, REQUEST, () => false);

    const { error } = await outcome;
    expect(shown[0]).toMatchObject({ amountSat: 1000, feeSat: 50_000, totalSat: 51_000 });
    expect((error as { code?: string }).code).toBe('spark-send-declined');
    expect(signedTransfers(context)).toEqual([]);
    expect(context.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'user-declined' }, 'tok');
  });

  it('asks again when the renewed package has a lower fee, and signs only what was confirmed last', async () => {
    const context = await start();
    const { api } = context;
    api.sparkCreateSend.mockResolvedValue(priced(5, 'first'));
    api.sparkRenewSend.mockResolvedValue(sendRow('requested'));
    api.sparkSend.mockImplementation(async () => priced(2, 'second'));
    // The package runs out while the user decides.
    const { shown, outcome } = send(context, REQUEST, (_prepared, call) => {
      if (call === 1) runOut();
      return true;
    });
    await tick();

    expect((await outcome).result?.outcome).toBe('published');
    expect(shown.map((prepared) => [prepared.feeSat, prepared.totalSat, prepared.renewals])).toEqual([
      [5, 1005, 0],
      [2, 1002, 1],
    ]);
    expect(signedTransfers(context)).toEqual(['second']);
  });

  it('signs nothing when the user declines the lower fee of the renewed package', async () => {
    const context = await start();
    const { api } = context;
    api.sparkCreateSend.mockResolvedValue(priced(5, 'first'));
    api.sparkRenewSend.mockResolvedValue(sendRow('requested'));
    api.sparkSend.mockImplementation(async () => priced(4, 'second'));
    const { shown, outcome } = send(context, REQUEST, (_prepared, call) => {
      if (call === 1) runOut();
      return call === 1;
    });
    await tick();

    expect(((await outcome).error as { code?: string }).code).toBe('spark-send-declined');
    expect(shown).toHaveLength(2);
    expect(signedTransfers(context)).toEqual([]);
  });

  it('signs a renewed package with exactly the confirmed amount and fee without a second question', async () => {
    const context = await start();
    const { api } = context;
    api.sparkCreateSend.mockResolvedValue(priced(5, 'first'));
    api.sparkRenewSend.mockResolvedValue(sendRow('requested'));
    api.sparkSend.mockImplementation(async () => priced(5, 'second'));
    const { shown, outcome } = send(context, REQUEST, () => {
      runOut();
      return true;
    });
    await tick();

    expect((await outcome).result?.outcome).toBe('published');
    expect(shown).toHaveLength(1);
    expect(signedTransfers(context)).toEqual(['second']);
  });

  it('still holds a maximum the caller gives: a total above it is refused before the user is asked', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(priced(6));
    const { confirm, outcome } = send(context, { ...REQUEST, maxTotalSats: 1005 });

    expect(((await outcome).error as SparkSendMismatchError).mismatch).toBe('total');
    expect(confirm).not.toHaveBeenCalled();
    expect(signedTransfers(context)).toEqual([]);
  });
});

/**
 * Owner decision Q5: the fee shown at the confirmation is binding. What is signed carries exactly the amount and fee
 * the user confirmed. A package that costs more after the confirmation is rejected: nothing is signed for it and the
 * user is not asked a second time. There is no cap and no tolerance. A package that costs less is confirmed again
 * (the rule that existed: any other amount or fee than the confirmed one is shown again).
 */
describe('SparkDeviceSession.send: the fee the user confirmed is binding', () => {
  /** The user confirms `first`; the package then runs out while the yes is on its way, and is renewed. */
  async function renewedAfterYes(firstFee: number, renewedFee: number) {
    const context = await start();
    const { api } = context;
    api.sparkCreateSend.mockResolvedValue(priced(firstFee, 'first'));
    api.sparkRenewSend.mockResolvedValue(sendRow('requested'));
    api.sparkSend.mockImplementation(async () => priced(renewedFee, 'second'));
    const sending = send(context, REQUEST, (_prepared, call) => {
      if (call === 1) runOut();
      return true;
    });
    await tick();
    return { context, ...sending, result: await sending.outcome };
  }

  it('signs the package with exactly the amount and fee it showed', async () => {
    const context = await start();
    context.api.sparkCreateSend.mockResolvedValue(priced(5, 'first'));
    const { shown, outcome } = send(context);

    expect((await outcome).result?.outcome).toBe('published');
    expect(shown.map((prepared) => [prepared.amountSat, prepared.feeSat, prepared.totalSat])).toEqual([
      [1000, 5, 1005],
    ]);
    // The one signature is the transfer of the package that was shown.
    expect(signedTransfers(context)).toEqual(['first']);
    expect(context.api.sparkSignSend).toHaveBeenCalledTimes(1);
  });

  it('rejects a package that costs one sat more after the confirmation: nothing is signed, nobody is asked again', async () => {
    const { context, shown, result } = await renewedAfterYes(5, 6);

    expect(result.error).toBeInstanceOf(SparkFeeIncreasedError);
    expect(result.error).toMatchObject({
      code: 'spark-fee-increased',
      sendId: 's-1',
      confirmedFeeSat: 5,
      feeSat: 6,
    });
    // The user saw one package, the one with the fee of 5.
    expect(shown.map((prepared) => prepared.feeSat)).toEqual([5]);
    expect(signedTransfers(context)).toEqual([]);
    expect(context.api.sparkSignSend).not.toHaveBeenCalled();
    // The send is closed at wallet-api and not renewed a second time.
    expect(context.api.sparkRefuseSend.mock.calls).toEqual([['s-1', { code: 'policy' }, 'tok']]);
    expect(context.api.sparkRenewSend).toHaveBeenCalledTimes(1);
  });

  it.each([7, 10, 50_000])(
    'rejects a fee of %i sats after a confirmed fee of 5: there is no tolerance',
    async (fee) => {
      const { context, result } = await renewedAfterYes(5, fee);

      expect(result.error).toMatchObject({ code: 'spark-fee-increased', confirmedFeeSat: 5, feeSat: fee });
      expect(signedTransfers(context)).toEqual([]);
    },
  );

  it('rejects it as well when the confirmed package ran out before it was signed', async () => {
    const context = await start();
    const { api } = context;
    api.sparkCreateSend.mockResolvedValue(priced(5, 'first'));
    // The confirmed package runs out before the device signs it; the new one costs more.
    api.sparkRenewSend.mockResolvedValue(sendRow('requested'));
    api.sparkSend.mockImplementation(async () => priced(6, 'second'));
    const { shown, outcome } = send(context, REQUEST, () => {
      runOut();
      return true;
    });
    await tick();

    expect((await outcome).error).toBeInstanceOf(SparkFeeIncreasedError);
    expect(shown.map((prepared) => prepared.totalSat)).toEqual([1005]);
    // Nothing was signed: neither the confirmed package nor the dearer one.
    expect(signedTransfers(context)).toEqual([]);
    expect(api.sparkSignSend).not.toHaveBeenCalled();
    expect(api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'policy' }, 'tok');
  });

  it('signs a renewed package with the same fee, and asks again for a lower one', async () => {
    const same = await renewedAfterYes(5, 5);
    expect(same.result.result?.outcome).toBe('published');
    expect(same.shown).toHaveLength(1);
    expect(signedTransfers(same.context)).toEqual(['second']);

    const lower = await renewedAfterYes(5, 4);
    expect(lower.result.result?.outcome).toBe('published');
    expect(lower.shown.map((prepared) => prepared.feeSat)).toEqual([5, 4]);
    expect(signedTransfers(lower.context)).toEqual(['second']);
  });

  it('binds to the fee confirmed last: after a yes to a lower fee, the earlier, higher fee is rejected too', async () => {
    const context = await start();
    const { api } = context;
    api.sparkCreateSend.mockResolvedValue(priced(5, 'first'));
    api.sparkRenewSend.mockResolvedValue(sendRow('requested'));
    api.sparkSend
      .mockImplementationOnce(async () => priced(4, 'second'))
      .mockImplementation(async () => priced(5, 'third'));
    // Both confirmed packages run out while the user decides; the package after the yes to 4 sats costs 5 again.
    const { shown, outcome } = send(context, REQUEST, () => {
      runOut();
      return true;
    });
    await tick(3);

    expect((await outcome).error).toMatchObject({ code: 'spark-fee-increased', confirmedFeeSat: 4, feeSat: 5 });
    expect(shown.map((prepared) => prepared.feeSat)).toEqual([5, 4]);
    expect(signedTransfers(context)).toEqual([]);
  });

  it('shows a package the user asked for with whatever it costs: nothing is confirmed before the yes', async () => {
    const context = await start();
    const { api } = context;
    api.sparkCreateSend.mockResolvedValue(priced(5, 'first'));
    api.sparkRenewSend.mockResolvedValue(sendRow('requested'));
    api.sparkSend.mockImplementation(async () => priced(9, 'second'));
    const { shown, outcome } = send(context, REQUEST, (_prepared, call) => (call === 1 ? 'renew' : true));
    await tick();

    expect((await outcome).result?.outcome).toBe('published');
    expect(shown.map((prepared) => prepared.feeSat)).toEqual([5, 9]);
    expect(signedTransfers(context)).toEqual(['second']);
  });

  it('forgets an earlier yes when the user then asks for a current package', async () => {
    const context = await start();
    const { api } = context;
    api.sparkCreateSend.mockResolvedValue(priced(5, 'first'));
    api.sparkRenewSend.mockResolvedValue(sendRow('requested'));
    api.sparkSend
      .mockImplementationOnce(async () => priced(4, 'second'))
      .mockImplementation(async () => priced(9, 'third'));
    // Yes at 5 (it runs out), then shown at 4: the user asks for a current package instead, which costs 9.
    const { shown, outcome } = send(context, REQUEST, (_prepared, call) => {
      if (call === 1) runOut();
      return call === 2 ? 'renew' : true;
    });
    await tick(3);

    expect((await outcome).result?.outcome).toBe('published');
    expect(shown.map((prepared) => prepared.feeSat)).toEqual([5, 4, 9]);
    expect(signedTransfers(context)).toEqual(['third']);
  });
});
