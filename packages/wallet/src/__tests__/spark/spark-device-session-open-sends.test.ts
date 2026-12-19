/**
 * What a reloaded app does with the Spark session and no storage of its own: it reads wallet-api's list of sends,
 * takes an unsigned send up again from its row alone, declines one, follows a signed one; and it follows a BOLT11
 * receive until it is paid.
 */
import type { WalletSparkReceive, WalletSparkSend, WalletSparkSignRequest } from '@dfx.swiss/core';
import { sparkSendRequestOfSend, sparkSendResume } from '@dfx.swiss/core';
import fixture from '../fixtures/derivation-v1.json';
import {
  SPARK_RECEIVE_FOLLOW_GRACE_MS,
  SPARK_RECEIVE_FOLLOW_MS,
  SPARK_REQUEST_POLL_MS,
  SparkDeviceSession,
  SparkPreparedSend,
} from '../../spark/device/spark-device-session';
import { SPARK_SSP_IDENTITY_PUBLIC_KEY } from '../../spark/device/spark-ssp';
import { bytesToHex, hexToBytes } from '../../util/bytes';
import { createDefaultKeyValueStore, type KeyValueStore } from '../../util/kv-store';
import { BOLT11_250K } from './bolt11-vectors';
import {
  apiError,
  FAKE_ACCOUNT_ID,
  fakeLoader,
  fakeModule,
  fakeSigners,
  fakeWalletApi,
  katKeys,
  OPERATOR_RECIPIENTS,
  withSignContext,
} from './fake-signers';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const RECEIVER = fixture.vectors[1].spark;
const RECEIVER_KEY = Array.from(hexToBytes(RECEIVER.identityPublicKey));
const SSP = Array.from(hexToBytes(SPARK_SSP_IDENTITY_PUBLIC_KEY));
const REQUEST_ID = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01';
const FIAT = { amount: '10.50', currency: 'chf' as const };
const RATE = { currency: 'chf', price: 72514.31, time: '2026-12-01T11:59:50.000Z' };
const FIAT_SATS = 14480;

type Row = WalletSparkSend;

/** A send as wallet-api answers and lists it; `prepared` carries a package for the Spark address of {@link RECEIVER}. */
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

function receiveRow(change: Partial<WalletSparkReceive> = {}): WalletSparkReceive {
  return {
    id: 'r-1',
    method: 'bolt11',
    amountSats: 1000,
    description: null,
    status: 'ready',
    paymentRequest: 'lnbc10u1example',
    errorCode: null,
    invoiceExpiresAt: new Date(NOW + 3_600_000).toISOString(),
    paid: false,
    paidAt: null,
    paymentId: null,
    createdAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    ...change,
  };
}

const PAID = { paid: true, paidAt: '2026-12-01T12:00:20.000Z', paymentId: 'p-1' };

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0);
}

/** The device's storage of the sends started here, with the record of the send `REQUEST_ID` as `request` bound it. */
async function recordsWith(request?: Record<string, unknown>): Promise<KeyValueStore> {
  const store = createDefaultKeyValueStore();
  if (request) {
    const identity = bytesToHex(katKeys().sparkIdentity().publicKey);
    await store.set(`spark-send-records:${identity}`, REQUEST_ID, { request, storedAt: NOW });
  }
  return store;
}

async function start(sendRecords?: KeyValueStore) {
  const api = fakeWalletApi();
  const signers = fakeSigners();
  const waiting: ((value: { requests: WalletSparkSignRequest[] }) => void)[] = [];
  api.sparkSignRequests.mockImplementation(() => new Promise((resolve) => waiting.push(resolve)));
  const page = { visible: true, online: true };
  const session = new SparkDeviceSession({
    enabled: true,
    api,
    loader: fakeLoader(fakeModule(signers)),
    // The page state is read by the follow; the session loop is not woken, so it keeps running in these tests.
    environment: { visible: () => page.visible, online: () => page.online, subscribe: () => () => undefined },
    token: 'tok',
    accountId: FAKE_ACCOUNT_ID,
    ...(sendRecords ? { sendRecords } : {}),
  });
  await session.connect(katKeys());
  await flush();
  const signRequests = async (requests: WalletSparkSignRequest[]) => {
    await flush();
    (waiting.shift() as (value: { requests: WalletSparkSignRequest[] }) => void)({ requests });
    await flush();
  };
  return { api, signers, session, page, signRequests };
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
});

afterEach(() => {
  jest.useRealTimers();
});

describe('SparkDeviceSession.sends', () => {
  it('reads the list of wallet-api with the wallet session, all or only the open ones', async () => {
    const { api, session } = await start();
    const list = { sends: [sendRow('prepared'), sendRow('published', { id: 's-0' })] };
    api.sparkSends.mockResolvedValue(list);

    // An unsigned send this device holds no record of is listed decline-only (no request id).
    await expect(session.sends()).resolves.toEqual({
      sends: [{ ...list.sends[0], clientRequestId: null }, list.sends[1]],
    });
    expect(api.sparkSends).toHaveBeenLastCalledWith({}, 'tok');
    await session.sends({ open: true });
    expect(api.sparkSends).toHaveBeenLastCalledWith({ open: true }, 'tok');
  });
});

describe('resuming a send this device started, by the record it stored then', () => {
  it.each([
    ['a send in sats to a Spark address', sendRow('prepared'), { destination: RECEIVER.address, amountSats: 1000 }],
    [
      'a send in fiat, by the fiat amount as entered',
      sendRow('prepared', { amountSats: FIAT_SATS, amountFiat: FIAT, rate: RATE }, { amountSat: FIAT_SATS, feeSat: 0 }),
      { destination: RECEIVER.address, amountFiat: FIAT },
    ],
    [
      'an invoice with its own amount',
      sendRow(
        'prepared',
        {
          destination: BOLT11_250K,
          kind: 'bolt11',
          invoiceExpiresAt: new Date(NOW + 3_600_000).toISOString(),
          amountSats: 250_000,
        },
        {
          prepareTransfer: {
            transferId: 't',
            receiverPublicKey: SSP,
            leaves: [],
            operatorRecipients: OPERATOR_RECIPIENTS,
            threshold: 2,
          },
          amountSat: 250_000,
          feeSat: 12,
          target: { type: 'lightning', bolt11: BOLT11_250K },
        },
      ),
      { destination: BOLT11_250K },
    ],
  ])('takes %s up again: the record, not the row, carries what send() needs', async (_label, listed, created) => {
    const { api, signers, session } = await start(await recordsWith({ ...created, scanned: created.destination }));
    api.sparkSends.mockResolvedValue({ sends: [listed] });
    // wallet-api answers the request id of the intent with the same send, in whatever state it is.
    api.sparkCreateSend.mockResolvedValue(listed);
    api.sparkSignSend.mockResolvedValue({ ...listed, status: 'published' });

    const [row] = (await session.sends({ open: true })).sends;
    expect(sparkSendResume(row)).toBe('takeUp');
    const request = sparkSendRequestOfSend(row);
    const shown: SparkPreparedSend[] = [];
    const result = await session.send(request as NonNullable<typeof request>, (prepared) => {
      shown.push(prepared);
      return true;
    });

    expect(api.sparkCreateSend).toHaveBeenCalledTimes(1);
    expect(api.sparkCreateSend).toHaveBeenCalledWith({ ...created, clientRequestId: REQUEST_ID }, 'tok');
    // It is checked and confirmed again before the device signs, like a new one.
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ id: 's-1', amountSat: listed.amountSat, feeSat: listed.feeSat });
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe('published');
  });

  it('only follows a send that was signed before the reload, and signs nothing for it', async () => {
    const { api, signers, session, signRequests } = await start();
    const listed = sendRow('signed', { signedAt: new Date(NOW - 5_000).toISOString() });
    api.sparkSends.mockResolvedValue({ sends: [listed] });
    api.sparkSend.mockResolvedValueOnce(listed).mockResolvedValue({ ...listed, status: 'published' });

    const [row] = (await session.sends()).sends;
    expect(sparkSendResume(row)).toBe('follow');
    expect(sparkSendRequestOfSend(row)).toBeUndefined();
    const following = session.followSend(row.id);
    await flush();
    await jest.advanceTimersByTimeAsync(SPARK_REQUEST_POLL_MS);

    expect((await following).outcome).toBe('published');
    expect(api.sparkCreateSend).not.toHaveBeenCalled();
    expect(api.sparkRenewSend).not.toHaveBeenCalled();
    expect(api.sparkSignSend).not.toHaveBeenCalled();
    expect(signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();

    // What happens today: the send of the earlier page load is not bound to this session, so a sign request of the
    // sync service for it is refused. The sign policy is unchanged.
    const request: WalletSparkSignRequest = {
      id: '0193002d-0000-7000-8000-000000000001',
      job: 'send',
      jobRef: 's-1',
      signer: 'spark',
      method: 'signFrost',
      request: { args: [[{ derivation: { type: 'signingLeaf', leafId: { id: 'leaf' } }, adaptorV2: false }]] },
      createdAt: new Date(Date.now()).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    await signRequests([request]);
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code: 'policy' }, 'tok');
    expect(signers.sparkSigner.signFrost).not.toHaveBeenCalled();
  });

  it('declines a prepared send of the list as the user, and signs nothing more for it', async () => {
    const { api, session } = await start();
    const refused = sendRow('refused', { errorCode: 'user-declined' });
    api.sparkRefuseSend.mockResolvedValue(refused);

    await expect(session.declineSend('s-1')).resolves.toBe(refused);
    expect(api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'user-declined' }, 'tok');

    const closed = apiError('SparkRequestClosed', 409);
    api.sparkRefuseSend.mockRejectedValue(closed);
    await expect(session.declineSend('s-2')).rejects.toBe(closed);
  });

  it('unbinds a send of this session when the user declines it by its id', async () => {
    const { api, session, signRequests } = await start();
    api.sparkCreateSend.mockResolvedValue(sendRow('requested'));
    api.sparkSend.mockImplementation(() => new Promise(() => undefined));
    void session.send(
      { destination: RECEIVER.address, scanned: RECEIVER.address, amountSats: 1000, clientRequestId: REQUEST_ID },
      () => true,
    );
    await flush();
    api.sparkRefuseSend.mockResolvedValue(sendRow('refused'));

    await session.declineSend('s-1');

    const request: WalletSparkSignRequest = {
      id: '0193002d-0000-7000-8000-000000000002',
      job: 'send',
      jobRef: 's-1',
      signer: 'spark',
      method: 'getIdentityPublicKey',
      request: { args: [] },
      createdAt: new Date(Date.now()).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    await signRequests([request]);
    expect(api.sparkRefuseSignRequest).toHaveBeenCalledWith(request.id, { code: 'policy' }, 'tok');
  });
});

describe('SparkDeviceSession.followReceive', () => {
  it('reads the receive until it is paid, and reports every answer', async () => {
    const { api, session } = await start();
    api.sparkReceive
      .mockResolvedValueOnce(receiveRow())
      .mockResolvedValueOnce(receiveRow())
      .mockResolvedValue(receiveRow(PAID));
    const seen: (boolean | null | undefined)[] = [];
    const following = session.followReceive('r-1', { onUpdate: (receive) => seen.push(receive.paid) });
    await flush();

    expect(api.sparkReceive).toHaveBeenCalledTimes(1);
    expect(api.sparkReceive).toHaveBeenCalledWith('r-1', 'tok');
    await jest.advanceTimersByTimeAsync(SPARK_RECEIVE_FOLLOW_MS - 1);
    expect(api.sparkReceive).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(api.sparkReceive).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(SPARK_RECEIVE_FOLLOW_MS);

    const result = await following;
    expect(result.outcome).toBe('paid');
    expect(result.receive).toMatchObject(PAID);
    expect(seen).toEqual([false, false, true]);
    expect(api.sparkReceive).toHaveBeenCalledTimes(3);
    // Nothing goes on reading once it is paid.
    await jest.advanceTimersByTimeAsync(10 * SPARK_RECEIVE_FOLLOW_MS);
    expect(api.sparkReceive).toHaveBeenCalledTimes(3);
  });

  it('answers at once for a receive that is already paid', async () => {
    const { api, session } = await start();
    api.sparkReceive.mockResolvedValue(receiveRow(PAID));

    await expect(session.followReceive('r-1')).resolves.toMatchObject({ outcome: 'paid' });
    expect(api.sparkReceive).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a Spark address', receiveRow({ method: 'sparkAddress', invoiceExpiresAt: null, paid: null })],
    ['a receive that failed', receiveRow({ status: 'failed', paymentRequest: null, invoiceExpiresAt: null })],
    [
      'a receive that is not ready yet',
      receiveRow({ status: 'requested', paymentRequest: null, invoiceExpiresAt: null }),
    ],
    ['an invoice without an expiry', receiveRow({ invoiceExpiresAt: null })],
    ['an expiry that cannot be read', receiveRow({ invoiceExpiresAt: 'soon' })],
    [
      'a wallet-api that does not answer paid yet',
      (({ paid: _paid, invoiceExpiresAt: _expiry, ...before }) => before)(receiveRow()) as WalletSparkReceive,
    ],
  ])('follows nothing for %s', async (_label, row) => {
    const { api, session } = await start();
    api.sparkReceive.mockResolvedValue(row);

    await expect(session.followReceive('r-1')).resolves.toEqual({ receive: row, outcome: 'none' });
    await jest.advanceTimersByTimeAsync(10 * SPARK_RECEIVE_FOLLOW_MS);
    expect(api.sparkReceive).toHaveBeenCalledTimes(1);
  });

  it('ends as expired once the invoice ran out and a read after the grace time shows it unpaid', async () => {
    const { api, session } = await start();
    const expiry = NOW + 20_000;
    api.sparkReceive.mockResolvedValue(receiveRow({ invoiceExpiresAt: new Date(expiry).toISOString() }));
    let outcome: string | undefined;
    void session.followReceive('r-1').then((result) => (outcome = result.outcome));

    await jest.advanceTimersByTimeAsync(20_000 + SPARK_RECEIVE_FOLLOW_GRACE_MS - 1);
    expect(outcome).toBeUndefined();
    await jest.advanceTimersByTimeAsync(SPARK_RECEIVE_FOLLOW_MS);
    expect(outcome).toBe('expired');
    const reads = api.sparkReceive.mock.calls.length;
    await jest.advanceTimersByTimeAsync(10 * SPARK_RECEIVE_FOLLOW_MS);
    expect(api.sparkReceive).toHaveBeenCalledTimes(reads);
  });

  it('still finds a payment that wallet-api stored shortly after the invoice expired', async () => {
    const { api, session } = await start();
    const expiry = NOW + 7_000;
    api.sparkReceive.mockImplementation(async () =>
      receiveRow({ invoiceExpiresAt: new Date(expiry).toISOString(), ...(Date.now() >= expiry + 30_000 ? PAID : {}) }),
    );
    const following = session.followReceive('r-1');
    await jest.advanceTimersByTimeAsync(40_000);

    await expect(following).resolves.toMatchObject({ outcome: 'paid' });
  });

  it('stops when the caller says so, without another read', async () => {
    const { api, session } = await start();
    api.sparkReceive.mockResolvedValue(receiveRow());
    let stop = false;
    const following = session.followReceive('r-1', { stopped: () => stop, intervalMs: 1_000 });
    await jest.advanceTimersByTimeAsync(1_000);
    expect(api.sparkReceive).toHaveBeenCalledTimes(2);

    stop = true;
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(following).resolves.toMatchObject({ outcome: 'stopped' });
    expect(api.sparkReceive).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['hidden', { visible: false, online: true }],
    ['offline', { visible: true, online: false }],
  ])('reads nothing while the page is %s, and goes on when it is back', async (_label, state) => {
    const { api, session, page } = await start();
    api.sparkReceive.mockResolvedValue(receiveRow());
    const following = session.followReceive('r-1');
    await flush();
    Object.assign(page, state);

    await jest.advanceTimersByTimeAsync(6 * SPARK_RECEIVE_FOLLOW_MS);
    expect(api.sparkReceive).toHaveBeenCalledTimes(1);

    Object.assign(page, { visible: true, online: true });
    api.sparkReceive.mockResolvedValue(receiveRow(PAID));
    await jest.advanceTimersByTimeAsync(SPARK_RECEIVE_FOLLOW_MS);
    await expect(following).resolves.toMatchObject({ outcome: 'paid' });
    expect(api.sparkReceive).toHaveBeenCalledTimes(2);
  });

  it('asks again after a read that did not arrive, and reports any other failure', async () => {
    const { api, session } = await start();
    api.sparkReceive
      .mockResolvedValueOnce(receiveRow())
      .mockRejectedValueOnce(apiError('Network error', 0))
      .mockResolvedValueOnce(receiveRow(PAID));
    const following = session.followReceive('r-1');
    await jest.advanceTimersByTimeAsync(2 * SPARK_RECEIVE_FOLLOW_MS);
    await expect(following).resolves.toMatchObject({ outcome: 'paid' });

    const gone = apiError('SparkRequestNotFound', 404);
    api.sparkReceive.mockReset().mockResolvedValueOnce(receiveRow()).mockRejectedValue(gone);
    const failing = session.followReceive('r-1').catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(SPARK_RECEIVE_FOLLOW_MS);
    expect(await failing).toBe(gone);

    api.sparkReceive.mockReset().mockRejectedValue(gone);
    await expect(session.followReceive('r-1')).rejects.toBe(gone);
  });
});
