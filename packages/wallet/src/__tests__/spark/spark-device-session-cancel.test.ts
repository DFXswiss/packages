/**
 * Cancel before the yes (README "Cancel before the yes"): the user leaves a send while it is checked, prepared or
 * shown. `confirm` is not asked after the cancel, nothing is confirmed or signed, and the send is closed as
 * `user-declined` as soon as wallet-api has prepared it (it refuses only a prepared send), with its record removed as
 * for a declined send. Each race of the cancel has its test: the create answer still on its way, a lost answer, the
 * preparation failing or running out, the session ending, and a new send of the same payment while the cancelled one
 * is still closing. From the user's yes on a cancel has no effect.
 */
import fixture from '../fixtures/spark-renewal-vectors.json';
import type { WalletSparkSend } from '@dfx.swiss/core';
import { sparkSendRequestOfSend } from '@dfx.swiss/core';
import {
  SPARK_REQUEST_POLL_MS,
  SPARK_SEND_CANCEL_CLOSE_MS,
  SPARK_SEND_CREATE_ATTEMPTS,
  SparkSendCancelledError,
  WalletError,
} from '../../index';
import type { SparkDeviceSessionOptions, SparkSendDecision, SparkSendOptions, SparkSendRequest } from '../../index';
import { KeyRing } from '../../derivation/keyring';
import { mnemonicFromPrfV1, PRF_OUTPUT_BYTES } from '../../derivation/v1';
import type { SdkExternalSigners } from '../../spark/sdk-types';
import { bytesToHex } from '../../util/bytes';
import { createDefaultKeyValueStore } from '../../util/kv-store';
import { apiError, bytesOf, fakeSigners, frostJob, KAT_MNEMONIC, transferLeaf } from './fake-signers';
import { lnurlInvoice, lnurlLookup, LINK, LOOKUP_ID, METADATA, SATS } from './lnurl-vectors';
import {
  flush,
  preparedSend,
  RECEIVER,
  REFUSED,
  SEND_1,
  SEND_2,
  sendJob,
  startSession,
  useFakeClock,
} from './session-harness';

useFakeClock();

// CONTRIBUTING.md, "Password wallets are equal to PRF wallets", point 5: every test runs with a PRF ring and a
// password ring.
const PRF_MNEMONIC = mnemonicFromPrfV1(new Uint8Array(PRF_OUTPUT_BYTES).fill(7));
const RINGS: [string, () => KeyRing][] = [
  ['a PRF session', () => KeyRing.fromMnemonic(PRF_MNEMONIC, { bitcoinNetwork: 'mainnet' })],
  ['a password session', () => KeyRing.fromMnemonic(KAT_MNEMONIC, { bitcoinNetwork: 'mainnet' })],
];
/** The ring of the `describe.each` that runs. */
let ring: () => KeyRing = RINGS[0][1];
/** The mnemonic of the ring that runs, and the other ring (another wallet unlocked on the same session). */
const mnemonicOf = (keys: () => KeyRing) => (keys === RINGS[0][1] ? PRF_MNEMONIC : KAT_MNEMONIC);
const otherRing = () => (ring === RINGS[0][1] ? RINGS[1][1] : RINGS[0][1]);

/** The send of `shape`, prepared with a package the device can sign. */
const prepared = (shape = SEND_1, change: Partial<WalletSparkSend> = {}) =>
  preparedSend(shape, [transferLeaf('leaf-p')], change);

/** The send of `shape` as wallet-api answers it while the sync service still prepares it. */
function requested(shape = SEND_1): WalletSparkSend {
  return {
    ...prepared(shape),
    status: 'requested',
    package: null,
    signContext: null,
    amountSat: null,
    feeSat: null,
    target: null,
    expiresAt: null,
  };
}

const lost = () => apiError('Network error', 0);
/** A third payment of this device, for a third take-up of the same invoice. */
const SEND_3 = { id: 's-3', clientRequestId: '0193002d-0000-7000-8000-0000000000a3' };
/** An invoice the device fetched itself from a Lightning address (owner decision D2): it fixes its amount. */
const FETCHED = {
  kind: 'lightningAddress' as const,
  address: 'alice@pay.example.com',
  link: 'https://pay.example.com/.well-known/lnurlp/alice',
  host: 'pay.example.com',
  metadata: METADATA,
  bolt11: lnurlInvoice(),
  amountSats: SATS,
};
const invoiceOpen = (sendId: string) => Object.assign(apiError('SparkInvoiceSendOpen', 409), { sendId });

/** An honest renewal of a leaf (Breez SDK Spark 0.28.3, `fixtures/spark-renewal-vectors.json`): its leaf and jobs. */
const RENEWAL = fixture.vectors.filter((vector) => vector.kind === 'refund')[0];
const hexBytes = (hex: string) => Array.from(Buffer.from(hex, 'hex'));
const renewalLeaf = () => ({
  leafId: 'leaf-r',
  nodeTx: RENEWAL.nodeTx,
  ...(RENEWAL.directTx === null ? {} : { directTx: RENEWAL.directTx }),
  refundSequence: RENEWAL.refundSequence,
  verifyingKey: RENEWAL.verifyingKey,
  kind: RENEWAL.kind,
  ...(RENEWAL.buildsOnParent ? { parentNodeTx: RENEWAL.parentNodeTx } : {}),
});
const renewalJobs = () =>
  RENEWAL.jobs.map((item) =>
    frostJob('leaf-r', { sighash: hexBytes(item.sighash), verifyingKey: hexBytes(RENEWAL.verifyingKey) }),
  );

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function tick(ms = SPARK_REQUEST_POLL_MS): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms);
  await flush();
}

/** A session for the ring of the running `describe.each`, with fake signers of its identity and a record store. */
async function start(session: Partial<SparkDeviceSessionOptions> = {}) {
  const keys = ring();
  const identity = bytesToHex(keys.sparkIdentity().publicKey);
  const signers = fakeSigners(identity);
  const otherSigners = fakeSigners(bytesToHex(otherRing()().sparkIdentity().publicKey));
  const own = mnemonicOf(ring);
  const loader = {
    load: jest.fn(async () => ({
      defaultExternalSigners: (mnemonic: string): SdkExternalSigners => (mnemonic === own ? signers : otherSigners),
    })),
  };
  const records = createDefaultKeyValueStore();
  const harness = await startSession({ keys, session: { loader, sendRecords: records, ...session } });
  expect(harness.session.sessionState).toEqual({ status: 'running', attempt: 0 });
  return { ...harness, keys, signers, records, namespace: `spark-send-records:${identity}` };
}

type Harness = Awaited<ReturnType<typeof start>>;
type Confirm = jest.Mock<SparkSendDecision | Promise<SparkSendDecision>, unknown[]>;

/** A confirm step that never answers, as a screen the user left. */
const unanswered = (): Confirm => jest.fn(() => new Promise<SparkSendDecision>(() => undefined));

/**
 * Starts a send to `row`'s destination with its request id and a cancel the test switches on (`cancel.now`); the end
 * of the call is in `ended`.
 */
function startSend(
  h: Harness,
  row: WalletSparkSend,
  confirm: Confirm = unanswered(),
  options: SparkSendOptions = {},
  cancel = { now: false },
) {
  const ended: { error?: unknown; result?: unknown; done: boolean } = { done: false };
  void h.session
    .send(
      {
        destination: row.destination,
        scanned: row.destination,
        amountSats: row.amountSats as number,
        clientRequestId: row.clientRequestId as string,
      },
      confirm,
      { cancelled: () => cancel.now, ...options },
    )
    .then(
      (result) => Object.assign(ended, { result, done: true }),
      (error: unknown) => Object.assign(ended, { error, done: true }),
    );
  return { cancel, confirm, ended };
}

const record = (h: Harness, id = SEND_1.clientRequestId) => h.records.get(h.namespace, id);

function expectNothingSigned(h: Harness): void {
  expect(h.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
  expect(h.api.sparkConfirmSend).not.toHaveBeenCalled();
  expect(h.api.sparkSignSend).not.toHaveBeenCalled();
}

/** A send that is cancelled while wallet-api prepares it, and then prepared: its refusal is on its way. */
async function cancelledThenPrepared(h: Harness, confirm?: Confirm) {
  h.api.sparkCreateSend.mockResolvedValueOnce(requested());
  h.api.sparkSend.mockResolvedValue(requested());
  const sent = startSend(h, requested(), confirm);
  await flush();
  sent.cancel.now = true;
  await tick();
  h.api.sparkSend.mockResolvedValue(prepared());
  await tick();
  return sent;
}

describe.each(RINGS)('with %s', (_session, keysOf) => {
  beforeEach(() => {
    ring = keysOf;
  });

  describe('SparkDeviceSession.send: a cancel while the send is prepared', () => {
    it('closes the send as user-declined once it is prepared, never asks the user and removes its record', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const { cancel, confirm, ended } = startSend(h, requested());
      await flush();
      expect(await record(h)).toBeDefined();

      cancel.now = true;
      await tick();
      // wallet-api refuses only a prepared send: nothing is sent while it is requested.
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();

      expect(ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expect(confirm).not.toHaveBeenCalled();
      expectNothingSigned(h);
      expect(await record(h)).toBeUndefined();
    });

    it('asks a read that did not arrive again while it waits to close the send', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockRejectedValueOnce(lost()).mockResolvedValue(prepared());
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      await tick();
      await tick();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
    });

    it('ends on any other failed read without a refusal, and removes the record', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      const refusal = apiError('Unauthorized', 401);
      h.api.sparkSend.mockRejectedValue(refusal);
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      await tick();

      expect(ended.error).toBe(refusal);
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeUndefined();
    });

    it('creates and stores nothing when the cancel comes before the send is created', async () => {
      const h = await start();
      const { cancel, ended } = startSend(h, requested());
      cancel.now = true;
      await flush();

      expect(ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect((ended.error as SparkSendCancelledError).sendId).toBeUndefined();
      expect(h.api.sparkCreateSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeUndefined();
    });

    it('creates nothing and removes the record it wrote when the cancel comes while the record is written', async () => {
      const h = await start();
      const cancel = { now: false };
      const set = h.records.set.bind(h.records);
      jest.spyOn(h.records, 'set').mockImplementation(async (namespace, key, value) => {
        if (namespace === h.namespace) cancel.now = true;
        return set(namespace, key, value);
      });
      const { ended } = startSend(h, requested(), unanswered(), {}, cancel);
      await flush();

      expect(ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect(h.api.sparkCreateSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeUndefined();
    });

    it('creates nothing when the cancel comes on the progress `creating`, and removes the record it wrote', async () => {
      const h = await start();
      const cancel = { now: false };
      const onProgress = (progress: { stage: string }) => {
        if (progress.stage === 'creating') cancel.now = true;
      };
      const { ended } = startSend(h, requested(), unanswered(), { onProgress }, cancel);
      await flush();

      expect(ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect(h.api.sparkCreateSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeUndefined();
    });

    it('keeps the record when another call of the same request id goes on with it', async () => {
      const h = await start();
      const first = { now: false };
      let armed = true;
      const set = h.records.set.bind(h.records);
      jest.spyOn(h.records, 'set').mockImplementation(async (namespace, key, value) => {
        // The first call is cancelled while it writes the record; the second one of the same request id goes on.
        if (namespace === h.namespace && armed) {
          armed = false;
          first.now = true;
        }
        return set(namespace, key, value);
      });
      h.api.sparkCreateSend.mockResolvedValue(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const a = startSend(h, requested(), unanswered(), {}, first);
      startSend(h, requested());
      await flush();

      expect(a.ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);
      expect(await record(h)).toBeDefined();
    });

    it('does not renew a send for a cancel that comes while the signed records are read before the renewal', async () => {
      const h = await start();
      const cancel = { now: false };
      let armed = false;
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockImplementation(async () => {
        armed = true;
        return { ...prepared(), status: 'expired' };
      });
      const keys = h.records.keys.bind(h.records);
      jest.spyOn(h.records, 'keys').mockImplementation(async (namespace) => {
        if (armed) cancel.now = true;
        return keys(namespace);
      });
      const { ended } = startSend(h, requested(), unanswered(), {}, cancel);
      await flush();
      await tick();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRenewSend).not.toHaveBeenCalled();
      expectNothingSigned(h);
    });

    it('gets no renewal of a leaf signed in the job of the send once it is cancelled', async () => {
      const h = await start();
      h.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(RENEWAL.ownKey));
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const { cancel, ended } = startSend(h, requested());
      await flush();
      // The control: before the cancel the job of the send gets the honest renewal, which moves nothing.
      expect(await h.renew(sendJob(SEND_1.id), [renewalLeaf()], ...renewalJobs())).toBe('signed');
      const shares = h.signers.sparkSigner.signFrost.mock.calls.length;

      cancel.now = true;
      await tick();
      expect(ended.done).toBe(false);
      expect(await h.renew(sendJob(SEND_1.id), [renewalLeaf()], ...renewalJobs())).toBe(REFUSED);
      expect(h.signers.sparkSigner.signFrost).toHaveBeenCalledTimes(shares);
    });
  });

  describe('SparkDeviceSession.send: a cancel while the create answer is still on its way', () => {
    it.each([
      ['still requested', () => requested()],
      ['already prepared', () => prepared()],
    ])('closes the send the answer names (%s) as soon as it is prepared', async (_label, answer) => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      h.api.sparkSend.mockResolvedValue(prepared());
      const { cancel, confirm, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      created.resolve(answer());
      await tick();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expect(confirm).not.toHaveBeenCalled();
      expectNothingSigned(h);
    });

    it('only follows a send that wallet-api answers as signed: it is never refused', async () => {
      const h = await start();
      const signed = { ...prepared(), status: 'signed', signedAt: new Date().toISOString() };
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      h.api.sparkSend.mockResolvedValue({ ...signed, status: 'published' });
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      created.resolve(signed);
      await tick();

      expect(ended.result).toMatchObject({ outcome: 'published' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });
  });

  describe('SparkDeviceSession.send: a cancel and a lost create answer', () => {
    it('does not post again, finds the send the lost answer stored by its request id, and closes it', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      // The first read of the list is lost too, the second does not name the send yet, the third does.
      h.api.sparkSends
        .mockRejectedValueOnce(lost())
        .mockResolvedValueOnce({ sends: [prepared(SEND_2)] })
        .mockResolvedValue({ sends: [prepared()] });
      const { cancel, confirm, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      created.reject(lost());
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();

      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkSends).toHaveBeenCalledWith({}, 'tok');
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expect(confirm).not.toHaveBeenCalled();
      expectNothingSigned(h);
    });

    it('ends cancelled without a refusal when no send was stored, and removes the record', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      const cause = lost();
      created.reject(cause);
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();

      expect(h.api.sparkSends).toHaveBeenCalledTimes(SPARK_SEND_CREATE_ATTEMPTS);
      expect(ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect(ended.error).toMatchObject({ cause });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeUndefined();
    });

    it('does not post again when the cancel comes while it waits to repeat a lost answer', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockRejectedValueOnce(lost());
      h.api.sparkSends.mockResolvedValue({ sends: [prepared()] });
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      for (let i = 0; i < 3; i++) await tick();

      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
    });

    it('ends cancelled on a refusal of the create, which stored nothing', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      const cause = apiError('SparkRequestIdConflict', 409);
      created.reject(cause);
      await flush();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', cause });
      expect(h.api.sparkSends).not.toHaveBeenCalled();
      expect(await record(h)).toBeUndefined();
    });

    it('finds the send of a lost answer for a request id given in upper case (wallet-api answers it in lower case)', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      h.api.sparkSends.mockResolvedValue({ sends: [prepared()] });
      const upper = { ...requested(), clientRequestId: SEND_1.clientRequestId.toUpperCase() };
      const { cancel, ended } = startSend(h, upper);
      await flush();
      cancel.now = true;
      created.reject(lost());
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
    });

    it('of a direct post refuses no listed send of a lookup with its request id and invoice', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      const ofLookup = prepared(SEND_1, { lnurl: { lookupId: LOOKUP_ID } } as Partial<WalletSparkSend>);
      h.api.sparkSends.mockResolvedValue({ sends: [ofLookup] });
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      created.reject(lost());
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();

      expect(ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect((ended.error as SparkSendCancelledError).sendId).toBeUndefined();
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });

    it('takes up no other send of the destination for a cancelled payment (409 SparkInvoiceSendOpen)', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      created.reject(Object.assign(apiError('SparkInvoiceSendOpen', 409), { sendId: 's-other' }));
      await flush();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkSend).not.toHaveBeenCalled();
      expect(h.api.sparkRenewSend).not.toHaveBeenCalled();
    });

    it('takes up no other send of the destination when the cancel comes while that send is read', async () => {
      const h = await start();
      const cancel = { now: false };
      h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_2.id));
      h.api.sparkSend.mockImplementation(async () => {
        cancel.now = true;
        return prepared(SEND_2);
      });
      const { ended } = startSend(h, requested(), unanswered(), {}, cancel);
      await flush();
      await tick();

      expect(ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect((ended.error as SparkSendCancelledError).sendId).toBeUndefined();
      expect(h.api.sparkSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRenewSend).not.toHaveBeenCalled();
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });

    it.each([
      ['another amount', { amountSats: 2_000 }],
      ['another destination', { destination: 'sp1another' }],
    ])('refuses no send of its request id that wallet-api stored with %s', async (_label, change) => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      // The request id was used before for another payment: the lost answer may have been its conflict.
      h.api.sparkSends.mockResolvedValue({ sends: [prepared(SEND_1, change)] });
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      created.reject(lost());
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();

      expect(ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect((ended.error as SparkSendCancelledError).sendId).toBeUndefined();
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });

    it.each<[string, Partial<SparkSendRequest>, object, object]>([
      [
        'an amount in fiat',
        { destination: RECEIVER.address, scanned: RECEIVER.address, amountFiat: { amount: '10.5', currency: 'chf' } },
        { amountFiat: { amount: '10.50', currency: 'chf' } },
        { amountFiat: { amount: '11.00', currency: 'chf' } },
      ],
      [
        'a lookup',
        { lookupId: LOOKUP_ID, scanned: LINK },
        { destination: lnurlInvoice(), lnurl: { lookupId: LOOKUP_ID } },
        { destination: lnurlInvoice(), lnurl: { lookupId: 'another-lookup' } },
      ],
      [
        'an invoice the device fetched itself (it fixes its amount)',
        { lnurlInvoice: FETCHED },
        { destination: lnurlInvoice(), amountSats: SATS + 1 },
        { destination: 'lnbc1another' },
      ],
    ])('of %s refuses only the listed send that names what was posted', async (_label, request, matching, other) => {
      const h = await start({ lnurlDirectCheck: { get: jest.fn() } });
      h.api.lnurlLookup.mockResolvedValue(lnurlLookup());
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      const row = (id: string, change: object) =>
        prepared(SEND_1, { id, destination: RECEIVER.address, ...change } as Partial<WalletSparkSend>);
      h.api.sparkSends.mockResolvedValue({ sends: [row('s-other', other), row(SEND_1.id, matching)] });
      const cancel = { now: false };
      const ended: { error?: unknown } = {};
      void h.session
        .send({ ...request, clientRequestId: SEND_1.clientRequestId }, unanswered(), { cancelled: () => cancel.now })
        .catch((error: unknown) => Object.assign(ended, { error }));
      await flush();
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);
      cancel.now = true;
      created.reject(lost());
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
    });

    it('removes no record of another wallet started while it looks up the send of a lost answer', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      h.api.sparkSends.mockResolvedValue({ sends: [] });
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      created.reject(lost());
      await flush();

      // Another wallet, which holds an unsigned record of the same request id, is unlocked during the lookup.
      const other = otherRing()();
      const otherNamespace = `spark-send-records:${bytesToHex(other.sparkIdentity().publicKey)}`;
      await h.records.set(otherNamespace, SEND_1.clientRequestId, { request: { destination: 'sp1x' }, storedAt: 1 });
      await h.reconnect(other);
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();

      expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
      expect(await h.records.get(otherNamespace, SEND_1.clientRequestId)).toBeDefined();
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });

    it('binds and removes nothing when the session is started again with the same key ring during the lookup of a lost answer', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      h.api.sparkSends.mockResolvedValue({ sends: [] });
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      created.reject(lost());
      await flush();

      // disconnect and connect with the very same key ring while the call waits to look the send up.
      await h.reconnect(h.keys);
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();

      expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
      expect(h.api.sparkSends).not.toHaveBeenCalled();
      expect(await record(h)).toBeDefined();
    });

    it('removes no record when the session was started again with the same key ring before the create failed', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      await h.reconnect(h.keys);
      created.reject(apiError('Unauthorized', 401));
      await flush();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(await record(h)).toBeDefined();
    });
  });

  describe('SparkDeviceSession.send: the preparation of a cancelled send fails or runs out', () => {
    it.each(['failed', 'refused', 'expired'])(
      'closes nothing more for a send that ended %s, never prepares it again, and removes the record',
      async (status) => {
        const h = await start();
        h.api.sparkCreateSend.mockResolvedValueOnce(requested());
        h.api.sparkSend.mockResolvedValue({ ...requested(), status });
        const { cancel, ended } = startSend(h, requested());
        await flush();
        cancel.now = true;
        await tick();

        expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
        expect(h.api.sparkRenewSend).not.toHaveBeenCalled();
        expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
        expect(await record(h)).toBeUndefined();
      },
    );

    it('waits beyond the time of the preparation, and gives up after SPARK_SEND_CANCEL_CLOSE_MS', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const { cancel, ended } = startSend(h, requested(), unanswered(), { timeoutMs: 5_000 });
      await flush();
      cancel.now = true;
      await tick(10_000);
      // The preparation took longer than the send waits for a package: a cancelled send is still waited for.
      expect(ended.done).toBe(false);

      await tick(SPARK_SEND_CANCEL_CLOSE_MS);
      expect(ended.error).toBeInstanceOf(WalletError);
      expect(ended.error).toMatchObject({ code: 'spark-timeout' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeUndefined();
    });
  });

  describe('SparkDeviceSession.send: the refusal of a cancelled send', () => {
    it('asks a refusal whose answer was lost again', async () => {
      const h = await start();
      h.api.sparkRefuseSend.mockRejectedValueOnce(lost()).mockResolvedValue({ status: 'refused' });
      const { ended } = await cancelledThenPrepared(h);
      await tick();

      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(2);
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(await record(h)).toBeUndefined();
    });

    it.each([
      ['every answer is lost', lost, SPARK_SEND_CREATE_ATTEMPTS],
      ['wallet-api refuses it (the send is no longer prepared)', () => apiError('SparkRequestClosed', 409), 1],
    ])('gives up when %s, and still removes the record', async (_label, error, calls) => {
      const h = await start();
      h.api.sparkRefuseSend.mockImplementation(async () => {
        throw error();
      });
      const { ended } = await cancelledThenPrepared(h);
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();

      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(calls);
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(await record(h)).toBeUndefined();
    });

    it('does not ask a lost refusal again once a package of the send was signed during the wait', async () => {
      const h = await start();
      h.api.sparkRefuseSend.mockRejectedValueOnce(lost()).mockResolvedValue({ ...requested(), status: 'refused' });
      const { ended } = await cancelledThenPrepared(h);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);

      // A package of the send was signed meanwhile under another request id: its record says so.
      await h.records.set(h.namespace, SEND_2.clientRequestId, {
        request: { destination: SEND_1.id },
        storedAt: 1,
        signedAt: 2,
        sendId: SEND_1.id,
      });
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();

      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
    });

    it('does not ask a lost refusal again when the records cannot be read during the wait', async () => {
      const h = await start();
      h.api.sparkRefuseSend.mockRejectedValueOnce(lost()).mockResolvedValue({ ...requested(), status: 'refused' });
      const { ended } = await cancelledThenPrepared(h);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);

      jest.spyOn(h.records, 'keys').mockRejectedValue(new Error('storage unavailable'));
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();

      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
    });
  });

  describe('SparkDeviceSession.send: a cancel while the user is asked', () => {
    it.each([
      ['false', false],
      ['renew', 'renew' as const],
      ['true, after the cancel', true],
    ])('closes the send whatever the answer (%s), signs and renews nothing', async (_label, answer) => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(prepared());
      const cancel = { now: false };
      // The screen answers its confirm step when the user cancels (`false`); a cancel that stands wins over any answer.
      const confirm: Confirm = jest.fn(() => {
        cancel.now = true;
        return answer;
      });
      const sent = startSend(h, requested(), confirm, {}, cancel);
      await flush();

      expect(confirm).toHaveBeenCalledTimes(1);
      expect(sent.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expect(h.api.sparkRenewSend).not.toHaveBeenCalled();
      expectNothingSigned(h);
      expect(await record(h)).toBeUndefined();
    });

    it('does not ask the user when the cancel comes while the confirm step is made ready', async () => {
      const cancel = { now: false };
      const h = await start({
        // The passkey gate is asked for this send before the confirm step is offered; the cancel comes meanwhile.
        confirmTransaction: async () => {
          cancel.now = true;
          return undefined;
        },
      });
      h.api.sparkCreateSend.mockResolvedValueOnce(prepared());
      const sent = startSend(h, requested(), unanswered(), {}, cancel);
      await flush();

      expect(sent.confirm).not.toHaveBeenCalled();
      expect(sent.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('closes the send as declined when the confirm step fails to get ready after the cancel', async () => {
      const cancel = { now: false };
      const failure = new WalletError('passkey-unavailable', 'The passkey step could not be prepared');
      const h = await start({
        confirmTransaction: async () => {
          cancel.now = true;
          throw failure;
        },
      });
      h.api.sparkCreateSend.mockResolvedValueOnce(prepared());
      const sent = startSend(h, requested(), unanswered(), {}, cancel);
      await flush();

      expect(sent.confirm).not.toHaveBeenCalled();
      expect(sent.ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect(sent.ended.error).toMatchObject({ sendId: SEND_1.id, cause: failure });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
      expect(await record(h)).toBeUndefined();
    });

    it('has no effect from the yes on: the send is confirmed, signed and followed', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(prepared());
      h.api.sparkSignSend.mockResolvedValue({ ...prepared(), status: 'published' });
      const cancel = { now: false };
      const confirm: Confirm = jest.fn(() => true);
      // The cancel comes right after the yes, while wallet-api takes the confirmation.
      h.api.sparkConfirmSend.mockImplementation(async () => {
        cancel.now = true;
        return prepared();
      });
      const sent = startSend(h, requested(), confirm, {}, cancel);
      await flush();
      await tick();

      expect(sent.ended.result).toMatchObject({ outcome: 'published' });
      expect(h.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });
  });

  describe('SparkDeviceSession.send: the session ends while a cancelled send waits to be closed', () => {
    it('stops waiting and closes nothing: the records of the wallet are not readable any more', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      await tick();
      await h.session.disconnect();
      await tick();
      const reads = h.api.sparkSend.mock.calls.length;
      await tick(10_000);

      expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
      expect(h.api.sparkSend.mock.calls.length).toBe(reads);
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      // The record stays: the next session lists the send as open, to take up or to decline.
      expect(await record(h)).toBeDefined();
    });

    it('does not refuse a send prepared while the session ended', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      await tick();
      h.api.sparkSend.mockImplementation(async () => {
        void h.session.disconnect();
        return prepared();
      });
      await tick();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeDefined();
    });

    it('does not post a refusal again after a lost answer once the session ended during the wait', async () => {
      const h = await start();
      h.api.sparkRefuseSend.mockImplementation(async () => {
        throw lost();
      });
      const { ended } = await cancelledThenPrepared(h);
      // The first refusal went out and its answer was lost; the session ends while the call waits to ask again.
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      await h.session.disconnect();
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();

      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(await record(h)).toBeDefined();
    });

    it('does not post a refusal again after a lost answer once the session was started again with the same key ring', async () => {
      const h = await start();
      h.api.sparkRefuseSend.mockImplementation(async () => {
        throw lost();
      });
      const { ended } = await cancelledThenPrepared(h);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      // disconnect and connect with the very same key ring while the call waits to ask again.
      await h.reconnect(h.keys);
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();

      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(await record(h)).toBeDefined();
    });

    it('keeps the record when the session ended while the refusal was on its way', async () => {
      const h = await start();
      const refusal = deferred<WalletSparkSend>();
      h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
      const { ended } = await cancelledThenPrepared(h);
      await h.session.disconnect();
      refusal.resolve({ ...requested(), status: 'refused' });
      await flush();

      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(await record(h)).toBeDefined();
    });
  });

  describe('SparkDeviceSession.send: a new send while the cancelled one is closing', () => {
    it('of the same request id takes the send over while it is still prepared: the cancelled call closes nothing', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValue(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      await tick();

      const second = startSend(h, requested());
      await flush();
      await tick();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });

      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      // The new call asks the user for the same send; the cancelled one refused nothing and kept the record.
      expect(second.confirm).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeDefined();
      expect(second.ended.done).toBe(false);
    });

    it('of the same request id that is cancelled before its create takes nothing over: the first call closes the send', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValue(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      await tick();

      const second = startSend(h, requested(), unanswered(), {}, { now: true });
      await flush();
      expect(second.ended.error).toBeInstanceOf(SparkSendCancelledError);
      await tick();
      expect(first.ended.done).toBe(false);

      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);
    });

    it('of the same request id whose create fails takes nothing over: the first call closes the send', async () => {
      const h = await start();
      h.api.sparkCreateSend
        .mockResolvedValueOnce(requested())
        .mockRejectedValueOnce(apiError('DestinationRateLimited', 429));
      h.api.sparkSend.mockResolvedValue(requested());
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      await tick();

      // The new call is not cancelled; its create fails before it holds the send.
      const second = startSend(h, requested());
      await flush();
      expect(second.ended.done).toBe(true);
      await tick();
      expect(first.ended.done).toBe(false);

      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
    });

    it('of the same destination that renews the send it takes up has it handed over: the cancelled call refuses nothing meanwhile', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      const renewed = deferred<WalletSparkSend>();
      h.api.sparkRenewSend.mockReturnValueOnce(renewed.promise);
      h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      // The send is prepared; the new call reads it so before the cancelled call does, and renews it.
      rows.set(SEND_1.id, prepared());
      const second = startSend(h, requested(SEND_2));
      await flush();
      expect(h.api.sparkRenewSend).toHaveBeenCalledWith(SEND_1.id, 'tok');
      await tick();

      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      renewed.resolve(requested());
      await tick();
      expect(second.confirm).toHaveBeenCalledTimes(1);
      expect(second.confirm.mock.calls[0][0]).toMatchObject({ id: SEND_1.id });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });

    it('of the same destination cancelled while its renewal answer is lost waits for the send to be prepared before refusing it', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_2.id, prepared(SEND_2)]]);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      const renewed = deferred<WalletSparkSend>();
      h.api.sparkRenewSend.mockReturnValueOnce(renewed.promise);
      h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_2.id));
      const { cancel, ended } = startSend(h, requested());
      await flush();

      // The renewal took effect at wallet-api (the send is requested again), but its answer is lost after the cancel.
      cancel.now = true;
      rows.set(SEND_2.id, requested(SEND_2));
      renewed.reject(lost());
      await tick();
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(ended.done).toBe(false);

      rows.set(SEND_2.id, prepared(SEND_2));
      await tick();
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_2.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_2.id, { code: 'user-declined' }, 'tok');
    });

    it('of the same request id cancelled while both create it hand nothing to each other: the send is closed', async () => {
      const h = await start();
      const createdFirst = deferred<WalletSparkSend>();
      const createdSecond = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(createdFirst.promise).mockReturnValueOnce(createdSecond.promise);
      h.api.sparkSend.mockResolvedValue(requested());
      const first = startSend(h, requested());
      await flush();
      const second = startSend(h, requested());
      await flush();
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);

      first.cancel.now = true;
      second.cancel.now = true;
      createdFirst.resolve(requested());
      await flush();
      createdSecond.resolve(requested());
      await flush();
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      await tick();

      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(second.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
    });

    it.each([
      ['answers', (renewed: ReturnType<typeof deferred<WalletSparkSend>>) => renewed.resolve(requested(SEND_2))],
      ['fails', (renewed: ReturnType<typeof deferred<WalletSparkSend>>) => renewed.reject(apiError('Forbidden', 403))],
    ])(
      'of the same destination cancelled while it renews the send it takes up (the renewal %s) signs no leaf renewal, and closes the send',
      async (_label, settle) => {
        const h = await start();
        h.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(RENEWAL.ownKey));
        const renewed = deferred<WalletSparkSend>();
        h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_2.id));
        h.api.sparkSend.mockResolvedValue(prepared(SEND_2));
        h.api.sparkRenewSend.mockReturnValueOnce(renewed.promise);
        const { cancel, ended } = startSend(h, requested());
        await flush();
        expect(h.api.sparkRenewSend).toHaveBeenCalledWith(SEND_2.id, 'tok');

        // The user cancels while the renewal of the send it takes up is on its way.
        cancel.now = true;
        expect(await h.renew(sendJob(SEND_2.id), [renewalLeaf()], ...renewalJobs())).toBe(REFUSED);
        expect(h.signers.sparkSigner.signFrost).not.toHaveBeenCalled();

        settle(renewed);
        await tick();
        await tick();
        expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_2.id });
        expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_2.id, { code: 'user-declined' }, 'tok');
        expectNothingSigned(h);
      },
    );

    it('of the same destination ends with the error of a renewal of the send it takes up when it is not cancelled', async () => {
      const h = await start();
      const refusal = apiError('SparkInvoiceExpired', 410);
      h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_2.id));
      h.api.sparkSend.mockResolvedValue(prepared(SEND_2));
      h.api.sparkRenewSend.mockRejectedValueOnce(refusal);
      const { ended } = startSend(h, requested());
      await flush();

      expect(ended.error).toBe(refusal);
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });

    it.each<[string, number, (h: Harness) => Promise<void>]>([
      ['the send stays prepared', 1, async () => undefined],
      [
        'a record marks the send signed meanwhile',
        0,
        async (h) => {
          const signed = { request: {}, storedAt: 1, signedAt: 2, sendId: SEND_1.id };
          await h.records.set(h.namespace, SEND_3.clientRequestId, signed);
        },
      ],
    ])(
      'of the same destination whose renewal of the send it took over fails closes that send for the cancelled call (%s)',
      async (_label, refusals, meanwhile) => {
        const h = await start();
        const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
        h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
        const refusal = apiError('SparkInvoiceExpired', 410);
        h.api.sparkRenewSend.mockImplementationOnce(async () => {
          await meanwhile(h);
          throw refusal;
        });
        h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockRejectedValueOnce(invoiceOpen(SEND_1.id));
        const first = startSend(h, requested());
        await flush();
        first.cancel.now = true;
        // The send is prepared; the new call reads it so before the cancelled call does, takes it over and renews it.
        rows.set(SEND_1.id, prepared());
        const second = startSend(h, requested(SEND_2));
        await flush();
        await tick();

        expect(second.ended.error).toBe(refusal);
        expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(refusals);
        if (refusals) {
          expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
          // Both records go, the cancelled call's and the new call's, so nothing takes the send up again.
          expect(await record(h, SEND_1.clientRequestId)).toBeUndefined();
          expect(await record(h, SEND_2.clientRequestId)).toBeUndefined();
        }
        expectNothingSigned(h);
      },
    );

    it('of the same destination whose renewal answer is lost waits for the send it took over and closes it, signing no leaf renewal meanwhile', async () => {
      const h = await start();
      h.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(RENEWAL.ownKey));
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      const failure = lost();
      h.api.sparkRenewSend.mockImplementationOnce(async () => {
        // The renewal took effect at wallet-api; its answer is lost.
        rows.set(SEND_1.id, requested());
        throw failure;
      });
      h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      rows.set(SEND_1.id, prepared());
      const second = startSend(h, requested(SEND_2));
      await flush();

      // While the send is requested again it is not refused, and its job gets no leaf renewal signed.
      expect(await h.renew(sendJob(SEND_1.id), [renewalLeaf()], ...renewalJobs())).toBe(REFUSED);
      expect(h.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
      await tick();
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(second.ended.done).toBe(false);

      rows.set(SEND_1.id, prepared());
      await tick();
      expect(second.ended.error).toBe(failure);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('of the same destination whose renewal fails leaves the send to another take-up that holds it', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      const renewedA = deferred<WalletSparkSend>();
      h.api.sparkRenewSend.mockReturnValueOnce(renewedA.promise).mockResolvedValueOnce(requested());
      h.api.sparkCreateSend
        .mockResolvedValueOnce(requested())
        .mockRejectedValueOnce(invoiceOpen(SEND_1.id))
        .mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      rows.set(SEND_1.id, prepared());
      // Two new payments of the same invoice take the send up; the second one's renewal answers first.
      const a = startSend(h, requested(SEND_2));
      await flush();
      const b = startSend(h, requested(SEND_3));
      await flush();
      expect(h.api.sparkRenewSend).toHaveBeenCalledTimes(2);

      const refusal = apiError('SparkInvoiceExpired', 410);
      renewedA.reject(refusal);
      await tick();
      await tick();
      expect(a.ended.error).toBe(refusal);
      expect(b.confirm).toHaveBeenCalledTimes(1);
      expect(b.confirm.mock.calls[0][0]).toMatchObject({ id: SEND_1.id });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });

    it('of the same destination whose renewal fails together with another take-up closes the send once', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      const renewedA = deferred<WalletSparkSend>();
      const renewedB = deferred<WalletSparkSend>();
      h.api.sparkRenewSend.mockReturnValueOnce(renewedA.promise).mockReturnValueOnce(renewedB.promise);
      h.api.sparkCreateSend
        .mockResolvedValueOnce(requested())
        .mockRejectedValueOnce(invoiceOpen(SEND_1.id))
        .mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      rows.set(SEND_1.id, prepared());
      const a = startSend(h, requested(SEND_2));
      await flush();
      const b = startSend(h, requested(SEND_3));
      await flush();
      expect(h.api.sparkRenewSend).toHaveBeenCalledTimes(2);

      // Both renewals are refused in the same turn (e.g. a shared token refresh that fails for both).
      const refusalA = apiError('SparkInvoiceExpired', 410);
      const refusalB = apiError('SparkInvoiceExpired', 410);
      renewedA.reject(refusalA);
      renewedB.reject(refusalB);
      await tick();
      await tick();
      expect(a.ended.error).toBe(refusalA);
      expect(b.ended.error).toBe(refusalB);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    /** The first call is cancelled; take-up `a` takes its send over; `b` takes it up later, once the first call left. */
    async function twoTakeUps(h: Harness, rows: Map<string, WalletSparkSend>) {
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      const renewedA = deferred<WalletSparkSend>();
      const renewedB = deferred<WalletSparkSend>();
      h.api.sparkRenewSend.mockReturnValueOnce(renewedA.promise).mockReturnValueOnce(renewedB.promise);
      h.api.sparkCreateSend
        .mockResolvedValueOnce(requested())
        .mockRejectedValueOnce(invoiceOpen(SEND_1.id))
        .mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      rows.set(SEND_1.id, prepared());
      const a = startSend(h, requested(SEND_2));
      await flush();
      await tick();
      expect(first.ended.done).toBe(true);
      const b = startSend(h, requested(SEND_3));
      await flush();
      expect(h.api.sparkRenewSend).toHaveBeenCalledTimes(2);
      return { a, b, renewedA, renewedB };
    }

    it('of the same destination whose renewal fails after another take-up took the send over closes it once both failed', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      const { a, b, renewedA, renewedB } = await twoTakeUps(h, rows);

      const refusalA = apiError('SparkInvoiceExpired', 410);
      renewedA.reject(refusalA);
      await flush();
      expect(a.ended.error).toBe(refusalA);
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();

      // The take-up that came after the cancelled call left fails too: the close owed to it is carried out.
      const refusalB = apiError('SparkInvoiceExpired', 410);
      renewedB.reject(refusalB);
      await flush();
      expect(b.ended.error).toBe(refusalB);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      // The records of every payment of the send go: the cancelled one's and both take-ups'.
      for (const id of [SEND_1, SEND_2, SEND_3].map((send) => send.clientRequestId)) {
        expect(await record(h, id)).toBeUndefined();
      }
      expectNothingSigned(h);
    });

    it('of the same destination whose renewal fails after another take-up lost its renewal answer reads the send again before it refuses it', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      const { a, b, renewedA, renewedB } = await twoTakeUps(h, rows);

      // a's renewal took effect at wallet-api (the send is requested again), its answer is lost.
      rows.set(SEND_1.id, requested());
      const failure = lost();
      renewedA.reject(failure);
      await flush();
      expect(a.ended.error).toBe(failure);

      const refusalB = apiError('SparkInvoiceExpired', 410);
      renewedB.reject(refusalB);
      await flush();
      await tick();
      // Not refused from the row read before the renewals: the send is requested, so it is waited for.
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(b.ended.done).toBe(false);

      rows.set(SEND_1.id, prepared());
      await tick();
      expect(b.ended.error).toBe(refusalB);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('of the same destination that takes the send over from a take-up closing it after a lost renewal answer reads it again before it refuses it', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      const renewedA = deferred<WalletSparkSend>();
      const renewedB = deferred<WalletSparkSend>();
      h.api.sparkRenewSend.mockReturnValueOnce(renewedA.promise).mockReturnValueOnce(renewedB.promise);
      h.api.sparkCreateSend
        .mockResolvedValueOnce(requested())
        .mockRejectedValueOnce(invoiceOpen(SEND_1.id))
        .mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      rows.set(SEND_1.id, prepared());
      const a = startSend(h, requested(SEND_2));
      await flush();
      await tick();
      expect(first.ended.done).toBe(true);

      // b reads the send while a's renewal is on its way, and gets the row as it was before that renewal.
      const readB = deferred<WalletSparkSend>();
      h.api.sparkSend.mockImplementationOnce(() => readB.promise);
      const b = startSend(h, requested(SEND_3));
      await flush();

      // a's renewal took effect (the send is requested again), its answer is lost: a closes the send, and waits.
      rows.set(SEND_1.id, requested());
      const failure = lost();
      renewedA.reject(failure);
      await flush();

      // b takes the send over from a with the stale prepared row, and its own renewal is refused.
      readB.resolve(prepared());
      await flush();
      const refusalB = apiError('SparkInvoiceExpired', 410);
      renewedB.reject(refusalB);
      await flush();
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();

      await tick();
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(a.ended.error).toBe(failure);

      rows.set(SEND_1.id, prepared());
      await tick();
      expect(b.ended.error).toBe(refusalB);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('of the same destination cancelled while another take-up holds the send refuses nothing, and that take-up closes it if its renewal fails', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      const { a, b, renewedA, renewedB } = await twoTakeUps(h, rows);

      b.cancel.now = true;
      renewedB.reject(apiError('SparkInvoiceExpired', 410));
      await flush();
      expect(b.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();

      const refusalA = apiError('SparkInvoiceExpired', 410);
      renewedA.reject(refusalA);
      await flush();
      expect(a.ended.error).toBe(refusalA);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('of the same destination cancelled while another take-up holds the send refuses nothing when its own renewal answers', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      const { a, b, renewedA, renewedB } = await twoTakeUps(h, rows);

      b.cancel.now = true;
      renewedB.resolve(prepared());
      await flush();
      expect(b.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();

      // The take-up that holds the send goes on with it.
      renewedA.resolve(prepared());
      await flush();
      expect(a.confirm).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });

    it('of the same destination cancelled after a take-up that lost its renewal answer ended reads the send again before it refuses it', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, prepared()]]);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      const renewedA = deferred<WalletSparkSend>();
      const renewedB = deferred<WalletSparkSend>();
      h.api.sparkRenewSend.mockReturnValueOnce(renewedA.promise).mockReturnValueOnce(renewedB.promise);
      h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_1.id)).mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      const a = startSend(h, requested(SEND_2));
      await flush();
      // b reads the send while a's renewal is on its way, and gets it as it was before that renewal.
      const readB = deferred<WalletSparkSend>();
      h.api.sparkSend.mockImplementationOnce(() => readB.promise);
      const b = startSend(h, requested(SEND_3));
      await flush();

      // a's renewal took effect (the send is requested again), its answer is lost: a ends with that error.
      rows.set(SEND_1.id, requested());
      const failure = lost();
      renewedA.reject(failure);
      await flush();
      expect(a.ended.error).toBe(failure);

      readB.resolve(prepared());
      await flush();
      b.cancel.now = true;
      renewedB.reject(apiError('SparkInvoiceExpired', 410));
      await flush();
      await tick();
      // Not refused from the row read before a's renewal: the send is requested, so it is waited for.
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();

      rows.set(SEND_1.id, prepared());
      await tick();
      expect(b.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('of the same request id waits for the refusal of a take-up under another request id that closes the send', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, prepared()]]);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      const renewed = deferred<WalletSparkSend>();
      h.api.sparkRenewSend.mockReturnValueOnce(renewed.promise);
      const refused = deferred<WalletSparkSend>();
      h.api.sparkRefuseSend.mockReturnValueOnce(refused.promise);
      h.api.sparkCreateSend
        .mockRejectedValueOnce(invoiceOpen(SEND_1.id))
        .mockResolvedValueOnce(prepared())
        .mockResolvedValueOnce({ ...prepared(), status: 'refused' });
      // A take-up of the invoice under its own request id is cancelled and closes the send: its refusal is on its way.
      const b = startSend(h, requested(SEND_2));
      await flush();
      b.cancel.now = true;
      renewed.reject(apiError('SparkInvoiceExpired', 410));
      await flush();
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);

      // The payment that made the send is taken up again by its request id meanwhile.
      const c = startSend(h, requested());
      await flush();
      expect(c.confirm).not.toHaveBeenCalled();
      refused.resolve({ ...prepared(), status: 'refused' });
      await flush();
      await tick();

      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(3);
      expect(c.ended.done).toBe(true);
      expect(c.confirm).not.toHaveBeenCalled();
      expectNothingSigned(h);
    });

    it('of the same destination whose create answer comes after the take-up closed the send binds it no more', async () => {
      const h = await start();
      h.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(RENEWAL.ownKey));
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise).mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      h.api.sparkSend.mockResolvedValue(prepared());
      h.api.sparkRenewSend.mockRejectedValueOnce(apiError('SparkInvoiceExpired', 410));
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      // A take-up of the invoice takes the send over, its renewal fails, and it closes the send.
      const b = startSend(h, requested(SEND_2));
      await flush();
      expect(b.ended.done).toBe(true);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);

      // The cancelled call's create answer arrives late: the closed send is not bound again.
      created.resolve(prepared());
      await flush();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(await h.renew(sendJob(SEND_1.id), [renewalLeaf()], ...renewalJobs())).not.toBe('signed');
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
    });

    it('of the same destination whose lost create answer is found after the take-up closed the send binds it no more', async () => {
      const h = await start();
      h.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(RENEWAL.ownKey));
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise).mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      h.api.sparkSend.mockResolvedValue(prepared());
      h.api.sparkSends.mockResolvedValue({ sends: [prepared()] });
      h.api.sparkRenewSend.mockRejectedValueOnce(apiError('SparkInvoiceExpired', 410));
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      // A take-up of the invoice takes the send over, its renewal fails, and it closes the send.
      const b = startSend(h, requested(SEND_2));
      await flush();
      expect(b.ended.done).toBe(true);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);

      // The cancelled call's create answer is lost, and the send is found in wallet-api's list: it is not bound again.
      created.reject(lost());
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(await h.renew(sendJob(SEND_1.id), [renewalLeaf()], ...renewalJobs())).not.toBe('signed');
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
    });

    it('of the same destination cancelled while another take-up holds the send refuses no leaf renewal of it while the signed records are read', async () => {
      const h = await start();
      h.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(RENEWAL.ownKey));
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      const { a, b, renewedA, renewedB } = await twoTakeUps(h, rows);
      // The control: the job of the held send gets the honest renewal.
      expect(await h.renew(sendJob(SEND_1.id), [renewalLeaf()], ...renewalJobs())).toBe('signed');

      // b is cancelled; its read of the signed records after the renewal answer is held up.
      const read = deferred<void>();
      let armed = true;
      const keys = h.records.keys.bind(h.records);
      jest.spyOn(h.records, 'keys').mockImplementation(async (namespace) => {
        if (armed) {
          armed = false;
          await read.promise;
        }
        return keys(namespace);
      });
      b.cancel.now = true;
      renewedB.resolve(prepared());
      await flush();
      expect(armed).toBe(false);
      expect(b.ended.done).toBe(false);
      expect(await h.renew(sendJob(SEND_1.id), [renewalLeaf()], ...renewalJobs())).toBe('signed');

      read.resolve();
      await flush();
      expect(b.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      renewedA.resolve(prepared());
      await flush();
      expect(a.confirm).toHaveBeenCalledTimes(1);
    });

    it('of the same destination cancelled while it waits for the preparation of a send another take-up holds refuses no leaf renewal of it and stops waiting', async () => {
      const h = await start();
      h.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(RENEWAL.ownKey));
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      const { a, b, renewedA, renewedB } = await twoTakeUps(h, rows);
      // b's renewal answers: the send is requested again, and b waits for its preparation.
      rows.set(SEND_1.id, requested());
      renewedB.resolve(requested());
      await flush();
      expect(b.ended.done).toBe(false);

      // b is cancelled while a still holds the send: a's job keeps its leaf renewals.
      b.cancel.now = true;
      expect(await h.renew(sendJob(SEND_1.id), [renewalLeaf()], ...renewalJobs())).toBe('signed');
      await tick();
      expect(b.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();

      rows.set(SEND_1.id, prepared());
      renewedA.resolve(prepared());
      await flush();
      expect(a.confirm).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });

    it.each([
      ['is refused', () => apiError('SparkInvoiceExpired', 410), 0],
      ['answer is lost', () => lost(), 1],
    ])(
      'cancelled while the renewal of its expired send is on its way, and the renewal %s, still closes the send',
      async (_label, failure, refusals) => {
        const h = await start();
        h.api.sparkCreateSend.mockResolvedValueOnce(requested());
        h.api.sparkSend.mockResolvedValueOnce({ ...prepared(), status: 'expired' }).mockResolvedValue(prepared());
        const renewed = deferred<WalletSparkSend>();
        h.api.sparkRenewSend.mockReturnValueOnce(renewed.promise);
        const { cancel, ended } = startSend(h, requested());
        await flush();
        await tick();
        expect(h.api.sparkRenewSend).toHaveBeenCalledTimes(1);

        cancel.now = true;
        renewed.reject(failure());
        await flush();
        await tick();

        expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
        expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(refusals);
        if (refusals) expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
        expect(await record(h)).toBeUndefined();
        expectNothingSigned(h);
      },
    );

    it('of the same destination cancelled while another take-up holds the send leaves the close to it when its renewal fails during the signed-records read', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      const { a, b, renewedA, renewedB } = await twoTakeUps(h, rows);

      // b is cancelled; its read of the signed records after its renewal answer is held up.
      const read = deferred<void>();
      let armed = true;
      const keys = h.records.keys.bind(h.records);
      jest.spyOn(h.records, 'keys').mockImplementation(async (namespace) => {
        if (armed) {
          armed = false;
          await read.promise;
        }
        return keys(namespace);
      });
      b.cancel.now = true;
      renewedB.resolve(prepared());
      await flush();
      expect(armed).toBe(false);

      // Meanwhile a's renewal took effect (the send is requested again), and its answer is lost.
      rows.set(SEND_1.id, requested());
      const failure = lost();
      renewedA.reject(failure);
      await flush();
      read.resolve();
      await flush();
      await tick();
      // Not refused from b's row read before a's renewal: a closes the send, and waits while it is requested.
      expect(b.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();

      rows.set(SEND_1.id, prepared());
      await tick();
      expect(a.ended.error).toBe(failure);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('of the same destination whose renewal fails after the cancelled call lost the answer of its own renewal reads the send again before it refuses it', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      const renewedFirst = deferred<WalletSparkSend>();
      const renewedSecond = deferred<WalletSparkSend>();
      h.api.sparkRenewSend.mockReturnValueOnce(renewedFirst.promise).mockReturnValueOnce(renewedSecond.promise);
      const first = startSend(h, requested());
      await flush();
      // The send expired; the first call renews it, and is cancelled while that renewal is on its way.
      rows.set(SEND_1.id, { ...prepared(), status: 'expired' });
      await tick();
      expect(h.api.sparkRenewSend).toHaveBeenCalledTimes(1);
      first.cancel.now = true;

      // A take-up of the invoice reads the send prepared, takes it over and renews it.
      rows.set(SEND_1.id, prepared());
      const second = startSend(h, requested(SEND_2));
      await flush();
      expect(h.api.sparkRenewSend).toHaveBeenCalledTimes(2);

      // The first renewal took effect (the send is requested again), its answer is lost.
      rows.set(SEND_1.id, requested());
      renewedFirst.reject(lost());
      await flush();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });

      const refusal = apiError('SparkInvoiceExpired', 410);
      renewedSecond.reject(refusal);
      await flush();
      await tick();
      // Not refused from the row the take-up read before that renewal: the send is requested, so it is waited for.
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();

      rows.set(SEND_1.id, prepared());
      await tick();
      expect(second.ended.error).toBe(refusal);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('of the same destination cancelled while another take-up holds the send closes it itself, read again, when that take-up ends otherwise during the signed-records read', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      const { a, b, renewedA, renewedB } = await twoTakeUps(h, rows);

      // b is cancelled; its read of the signed records after its renewal answer is held up.
      const read = deferred<void>();
      let armed = true;
      const keys = h.records.keys.bind(h.records);
      jest.spyOn(h.records, 'keys').mockImplementation(async (namespace) => {
        if (armed) {
          armed = false;
          await read.promise;
        }
        return keys(namespace);
      });
      b.cancel.now = true;
      renewedB.resolve(prepared());
      await flush();
      expect(armed).toBe(false);

      // Meanwhile a's renewal answers (the send is requested again), and a's next read fails for good.
      rows.set(SEND_1.id, requested());
      const refusal = apiError('Unauthorized', 401);
      h.api.sparkSend.mockRejectedValue(refusal);
      renewedA.resolve(requested());
      await flush();
      await tick();
      expect(a.ended.error).toBe(refusal);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));

      read.resolve();
      await flush();
      await tick();
      // b closes the send, but not from its row read before a's renewal: it is requested, so it is waited for.
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(b.ended.done).toBe(false);

      rows.set(SEND_1.id, prepared());
      await tick();
      expect(b.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('of the same destination cancelled after another take-up lost its renewal answer reads the send again before it refuses it', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      const { a, b, renewedA, renewedB } = await twoTakeUps(h, rows);

      // a's renewal took effect (the send is requested again), its answer is lost; b still holds the send.
      rows.set(SEND_1.id, requested());
      const failure = lost();
      renewedA.reject(failure);
      await flush();
      expect(a.ended.error).toBe(failure);

      // b is cancelled, and its renewal answers with the send as it was before a's renewal; the next read is lost.
      b.cancel.now = true;
      h.api.sparkSend.mockRejectedValueOnce(lost());
      renewedB.resolve(prepared());
      await flush();
      await tick();
      await tick();
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();

      rows.set(SEND_1.id, prepared());
      await tick();
      expect(b.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('of the same destination cancelled after a call lost the answer of its renewal of the expired send reads the send again before it refuses it', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, { ...prepared(), status: 'expired' }]]);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      const failure = lost();
      const renewed = deferred<WalletSparkSend>();
      h.api.sparkRenewSend
        .mockImplementationOnce(async () => {
          // The renewal took effect at wallet-api; its answer is lost, and the call is not cancelled.
          rows.set(SEND_1.id, requested());
          throw failure;
        })
        .mockReturnValueOnce(renewed.promise);
      const x = startSend(h, requested());
      await flush();
      await tick();
      expect(x.ended.error).toBe(failure);

      // A take-up of the invoice reads the send as it was before that renewal, and renews it.
      h.api.sparkSend.mockResolvedValueOnce(prepared());
      const b = startSend(h, requested(SEND_2));
      await flush();
      b.cancel.now = true;
      renewed.reject(apiError('SparkInvoiceExpired', 410));
      await flush();
      await tick();
      // Not refused from the row read before the lost renewal: the send is requested, so it is waited for.
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();

      rows.set(SEND_1.id, prepared());
      await tick();
      expect(b.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    /**
     * A send cancelled while its renewal is on its way, whose answer is lost: after that it is read as prepared once
     * (from before the renewal), and then, read again before the refusal, as `then` gives it.
     */
    async function readAgainAfterLostRenewal(h: Harness, then: () => void) {
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockResolvedValueOnce({ ...prepared(), status: 'expired' }).mockResolvedValueOnce(prepared());
      then();
      const renewed = deferred<WalletSparkSend>();
      h.api.sparkRenewSend.mockReturnValueOnce(renewed.promise);
      const sent = startSend(h, requested());
      await flush();
      await tick();
      sent.cancel.now = true;
      renewed.reject(lost());
      await flush();
      await tick();
      await tick();
      return sent;
    }

    it('refuses nothing and keeps the record when a send read again after a lost renewal answer stays requested and the session ends', async () => {
      const h = await start();
      const { ended } = await readAgainAfterLostRenewal(h, () => h.api.sparkSend.mockResolvedValue(requested()));
      expect(ended.done).toBe(false);

      await h.session.disconnect();
      await tick();
      // Ended while the send was still requested: as the preparation wait ends then.
      expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeDefined();
    });

    it('refuses nothing and keeps the record when the session ends while the reads of a send read again after a lost renewal answer do not arrive', async () => {
      const h = await start();
      const { ended } = await readAgainAfterLostRenewal(h, () => h.api.sparkSend.mockRejectedValue(lost()));
      expect(ended.done).toBe(false);

      await h.session.disconnect();
      await tick();
      // The newest row it read is prepared: it ends as cancelled.
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeDefined();
    });

    it('follows a send read again after a lost renewal answer as signed: never refused, the record kept', async () => {
      const h = await start();
      const signed = { ...prepared(), status: 'signed', signedAt: new Date().toISOString() };
      const { ended } = await readAgainAfterLostRenewal(h, () => h.api.sparkSend.mockResolvedValue(signed));
      // Followed until it is published; its record is not removed as for a declined send meanwhile.
      expect(ended.done).toBe(false);
      expect(await record(h)).toBeDefined();
      h.api.sparkSend.mockResolvedValue({ ...signed, status: 'published' });
      await tick();

      expect(ended.error).toBeUndefined();
      expect(ended.result).toMatchObject({ outcome: 'published' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });

    it('follows a cancelled send wallet-api answers as prepared and signed: it is never refused', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      await tick();
      h.api.sparkSend.mockResolvedValue({ ...prepared(), signedAt: new Date().toISOString() });
      await tick();

      expect(ended.error).toBeUndefined();
      expect(ended.result).toBeDefined();
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expectNothingSigned(h);
    });

    it('follows a prepared and signed send the user cancels while asked: it is never refused, its record kept', async () => {
      const h = await start();
      const signed = { ...prepared(), signedAt: new Date().toISOString() };
      h.api.sparkCreateSend.mockResolvedValueOnce(signed);
      h.api.sparkSend.mockResolvedValue(signed);
      const cancel = { now: false };
      const confirm: Confirm = jest.fn(() => {
        cancel.now = true;
        return false;
      });
      const { ended } = startSend(h, requested(), confirm, {}, cancel);
      await flush();
      await tick();

      expect(confirm).toHaveBeenCalledTimes(1);
      expect(ended.error).toBeUndefined();
      expect(ended.result).toMatchObject({ send: { id: SEND_1.id } });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeDefined();
      expectNothingSigned(h);
    });

    it('follows a send read again as signed while the session ends: never reported as cancelled, nothing refused', async () => {
      const h = await start();
      const signed = { ...prepared(), status: 'signed', signedAt: new Date().toISOString() };
      const read = deferred<WalletSparkSend>();
      const { ended } = await readAgainAfterLostRenewal(h, () => h.api.sparkSend.mockReturnValueOnce(read.promise));
      expect(ended.done).toBe(false);

      await h.session.disconnect();
      h.api.sparkSend.mockResolvedValue({ ...signed, status: 'published' });
      read.resolve(signed);
      await tick();

      expect(ended.error).toBeUndefined();
      expect(ended.result).toMatchObject({ outcome: 'published' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });

    it('ends with spark-timeout and removes the record when a send read again after a lost renewal answer stays requested', async () => {
      const h = await start();
      const { ended } = await readAgainAfterLostRenewal(h, () => h.api.sparkSend.mockResolvedValue(requested()));
      expect(ended.done).toBe(false);

      await tick(SPARK_SEND_CANCEL_CLOSE_MS);
      await tick();
      expect(ended.error).toMatchObject({ code: 'spark-timeout' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeUndefined();
    });

    it('ends with the error of a read again after a lost renewal answer that fails otherwise, and removes the record', async () => {
      const h = await start();
      const refusal = apiError('Unauthorized', 401);
      const { ended } = await readAgainAfterLostRenewal(h, () => h.api.sparkSend.mockRejectedValue(refusal));

      expect(ended.error).toBe(refusal);
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeUndefined();
    });

    it('of the same destination that takes the send up while the cancelled call reads it again after a lost renewal answer gets it handed over: nothing is refused', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      const { ended } = await readAgainAfterLostRenewal(h, () =>
        h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id)),
      );
      expect(ended.done).toBe(false);

      // A take-up of the invoice finds the send requested and takes it over.
      h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      const c = startSend(h, requested(SEND_2));
      await flush();
      rows.set(SEND_1.id, prepared());
      await tick();
      await tick();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(c.confirm).toHaveBeenCalledTimes(1);
      expect(await record(h)).toBeDefined();
    });

    it('of the same destination cancelled while it waits for a send another take-up holds closes it itself, read again, when that take-up ends during the signed-records read', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      const { a, b, renewedA, renewedB } = await twoTakeUps(h, rows);
      // b's renewal answers: the send is requested again, and b waits for its preparation.
      rows.set(SEND_1.id, requested());
      renewedB.resolve(requested());
      await flush();

      // b is cancelled while a holds the send; its read of the signed records is held up.
      const read = deferred<void>();
      let armed = true;
      const keys = h.records.keys.bind(h.records);
      jest.spyOn(h.records, 'keys').mockImplementation(async (namespace) => {
        if (armed) {
          armed = false;
          await read.promise;
        }
        return keys(namespace);
      });
      b.cancel.now = true;
      await tick();
      expect(armed).toBe(false);

      // a's renewal answers, and every read of a fails for good: a ends, closing nothing.
      const refusal = apiError('Unauthorized', 401);
      h.api.sparkSend.mockRejectedValue(refusal);
      renewedA.resolve(requested());
      await flush();
      await tick();
      expect(a.ended.error).toBe(refusal);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));

      read.resolve();
      await flush();
      await tick();
      // b takes the close back with its requested row: it waits for the preparation, then refuses the send.
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(b.ended.done).toBe(false);
      rows.set(SEND_1.id, prepared());
      await tick();
      expect(b.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('of the same destination that holds a send whose close a cancelled call left to it closes it itself when its read fails after that call ended', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      const { a, b, renewedA, renewedB } = await twoTakeUps(h, rows);

      // b is cancelled while a holds the send: it leaves the close to a and ends.
      b.cancel.now = true;
      renewedB.resolve(prepared());
      await flush();
      expect(b.ended.error).toMatchObject({ code: 'spark-send-cancelled' });

      // a's renewal answers (the send is requested again), and its next read fails for good.
      rows.set(SEND_1.id, requested());
      const refusal = apiError('Unauthorized', 401);
      h.api.sparkSend.mockRejectedValueOnce(refusal);
      renewedA.resolve(requested());
      await flush();
      await tick();
      // a closes the send for b: it reads it again, and waits while it is requested.
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(a.ended.done).toBe(false);

      rows.set(SEND_1.id, prepared());
      await tick();
      expect(a.ended.error).toBe(refusal);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('of the same destination whose renewal fails after it took over a send of a request id given in upper case removes that record too', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      h.api.sparkRenewSend.mockRejectedValueOnce(apiError('SparkInvoiceExpired', 410));
      const upper = SEND_1.clientRequestId.toUpperCase();
      const first = startSend(h, { ...requested(), clientRequestId: upper });
      await flush();
      expect(await record(h, upper)).toBeDefined();
      first.cancel.now = true;
      rows.set(SEND_1.id, prepared());
      // A take-up of the invoice takes the send over, its renewal fails, and it closes the send.
      const b = startSend(h, requested(SEND_2));
      await flush();
      await tick();
      expect(b.ended.done).toBe(true);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      // The cancelled call's record goes under the request id as this device stored it.
      expect(await record(h, upper)).toBeUndefined();
      expect(await record(h, SEND_2.clientRequestId)).toBeUndefined();
      expectNothingSigned(h);
    });

    it('of the same destination cancelled while a renewal is refused refuses the send as it was read', async () => {
      const h = await start();
      const renewed = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_2.id));
      // Every read after the take-up fails with a refusal that is no lost answer.
      h.api.sparkSend.mockResolvedValueOnce(prepared(SEND_2)).mockRejectedValue(apiError('Unauthorized', 401));
      h.api.sparkRenewSend.mockReturnValueOnce(renewed.promise);
      const { cancel, ended } = startSend(h, requested());
      await flush();

      cancel.now = true;
      renewed.reject(apiError('Forbidden', 403));
      await tick();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_2.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_2.id, { code: 'user-declined' }, 'tok');
    });

    it('of the same request id waits for a refusal that set out during its create, then answers the closed send', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      const refusal = deferred<WalletSparkSend>();
      h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
      h.api.sparkCreateSend
        .mockResolvedValueOnce(requested())
        .mockReturnValueOnce(created.promise)
        .mockResolvedValue({ ...requested(), status: 'refused' });
      h.api.sparkSend.mockResolvedValue(requested());
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      await tick();

      const second = startSend(h, requested());
      await flush();
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);
      // The send is prepared while the new call creates it: the cancelled call's refusal sets out.
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);

      created.resolve(prepared());
      await flush();
      expect(second.confirm).not.toHaveBeenCalled();
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);

      refusal.resolve({ ...requested(), status: 'refused' });
      await flush();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(3);
      expect(second.ended.result).toMatchObject({ outcome: 'refused', mayPayAgain: true });
      expect(second.confirm).not.toHaveBeenCalled();
      expectNothingSigned(h);
    });

    it('of the same request id cancelled while it waits for such a refusal ends cancelled and posts nothing again', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      const refusal = deferred<WalletSparkSend>();
      h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
      h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockReturnValueOnce(created.promise);
      h.api.sparkSend.mockResolvedValue(requested());
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      await tick();
      const second = startSend(h, requested());
      await flush();
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      created.resolve(prepared());
      await flush();

      second.cancel.now = true;
      refusal.resolve({ ...requested(), status: 'refused' });
      await flush();
      expect(second.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
    });

    it('of the same request id gets the send as wallet-api holds it when the refusal did not go through', async () => {
      const h = await start();
      const refusal = deferred<WalletSparkSend>();
      h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
      const first = await cancelledThenPrepared(h);

      h.api.sparkCreateSend.mockResolvedValue(prepared());
      const second = startSend(h, requested());
      await flush();
      expect(second.confirm).not.toHaveBeenCalled();

      // wallet-api did not take the refusal: the send is still prepared, and the new call reads it so.
      refusal.reject(apiError('Forbidden', 403));
      await flush();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);
      expect(second.confirm).toHaveBeenCalledTimes(1);
      expect(second.confirm.mock.calls[0][0]).toMatchObject({ id: SEND_1.id });
      expectNothingSigned(h);
    });

    it('of the same destination posts nothing again when it is cancelled while it waits for a refusal', async () => {
      const h = await start();
      const refusal = deferred<WalletSparkSend>();
      h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
      await cancelledThenPrepared(h);

      h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_1.id)).mockResolvedValueOnce(prepared(SEND_2));
      const second = startSend(h, requested(SEND_2));
      await flush();
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);

      second.cancel.now = true;
      refusal.resolve({ ...requested(), status: 'refused' });
      await flush();
      expect(second.ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);
      expect(second.confirm).not.toHaveBeenCalled();
    });

    it('of the same destination removes the record of the send it took up when it closes it', async () => {
      const h = await start();
      // The send another payment of this device made for the same invoice, with its record.
      await h.records.set(h.namespace, SEND_1.clientRequestId, { request: { destination: SEND_1.id }, storedAt: 1 });
      h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      h.api.sparkSend.mockResolvedValue(requested());
      const { cancel, ended } = startSend(h, requested(SEND_2));
      await flush();
      cancel.now = true;
      await tick();
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expect(await record(h, SEND_2.clientRequestId)).toBeUndefined();
      expect(await record(h, SEND_1.clientRequestId)).toBeUndefined();
    });

    it('of the same request id waits for a refusal on its way, then answers the closed send', async () => {
      const h = await start();
      const refusal = deferred<WalletSparkSend>();
      h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
      const first = await cancelledThenPrepared(h);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);

      h.api.sparkCreateSend.mockResolvedValue({ ...requested(), status: 'refused' });
      const second = startSend(h, requested());
      await flush();
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);

      refusal.resolve({ ...requested(), status: 'refused' });
      await flush();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);
      expect(second.ended.result).toMatchObject({ outcome: 'refused', mayPayAgain: true });
      expect(second.confirm).not.toHaveBeenCalled();
    });

    it('taken up from the list (no scanned text) waits for a refusal on its way, then answers the closed send', async () => {
      const h = await start();
      const refusal = deferred<WalletSparkSend>();
      h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
      const first = await cancelledThenPrepared(h);
      expect(await record(h)).toBeDefined();

      h.api.sparkCreateSend.mockResolvedValue({ ...requested(), status: 'refused' });
      const request = sparkSendRequestOfSend(prepared());
      expect(request).toBeDefined();
      expect(request).not.toHaveProperty('scanned');
      const ended: { error?: unknown; result?: unknown } = {};
      const confirm = unanswered();
      void h.session.send(request as NonNullable<typeof request>, confirm).then(
        (result) => Object.assign(ended, { result }),
        (error: unknown) => Object.assign(ended, { error }),
      );
      await flush();

      // The cancelled call removes the record once its refusal is through; the new call bound it before it waited.
      refusal.resolve({ ...requested(), status: 'refused' });
      await flush();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(ended.error).toBeUndefined();
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);
      expect(ended.result).toMatchObject({ outcome: 'refused', mayPayAgain: true });
      expect(confirm).not.toHaveBeenCalled();
    });

    it('of the same request id leaves the record alone when the cancelled call is still creating', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise).mockResolvedValue(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      const second = startSend(h, requested());
      await flush();

      created.reject(lost());
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(await record(h)).toBeDefined();
      expect(second.ended.done).toBe(false);
    });

    it('of the same request id takes nothing over from a call that is not cancelled', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValue(prepared());
      const first = startSend(h, requested());
      await flush();
      const second = startSend(h, requested());
      await flush();

      expect(first.confirm).toHaveBeenCalledTimes(1);
      expect(second.confirm).toHaveBeenCalledTimes(1);
      expect(first.ended.done).toBe(false);
    });

    it('of the same destination takes the send over from a cancelled call whose create answer is on its way', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      h.api.sparkCreateSend
        .mockReturnValueOnce(created.promise)
        .mockRejectedValueOnce(Object.assign(apiError('SparkInvoiceSendOpen', 409), { sendId: SEND_1.id }));
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      // The new call learns of the send from wallet-api before the cancelled call has its answer: it matches by request id.
      const second = startSend(h, requested(SEND_2));
      await flush();
      created.resolve(requested());
      await tick();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });

      rows.set(SEND_1.id, prepared());
      await tick();
      expect(second.confirm).toHaveBeenCalledTimes(1);
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });

    it('of the same destination takes over the send another send holds (409 SparkInvoiceSendOpen) while it is still prepared', async () => {
      const h = await start();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      h.api.sparkCreateSend
        .mockResolvedValueOnce(requested())
        .mockRejectedValueOnce(Object.assign(apiError('SparkInvoiceSendOpen', 409), { sendId: SEND_1.id }));
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      await tick();

      const second = startSend(h, requested(SEND_2));
      await flush();
      await tick();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });

      rows.set(SEND_1.id, prepared());
      await tick();
      expect(second.confirm).toHaveBeenCalledTimes(1);
      expect(second.confirm.mock.calls[0][0]).toMatchObject({ id: SEND_1.id });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });

    it('of the same destination waits for a refusal on its way, then posts again and gets a new send', async () => {
      const h = await start();
      const refusal = deferred<WalletSparkSend>();
      h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
      const first = await cancelledThenPrepared(h);

      h.api.sparkCreateSend
        .mockRejectedValueOnce(Object.assign(apiError('SparkInvoiceSendOpen', 409), { sendId: SEND_1.id }))
        .mockResolvedValueOnce(prepared(SEND_2));
      const second = startSend(h, requested(SEND_2));
      await flush();
      expect(second.confirm).not.toHaveBeenCalled();

      refusal.resolve({ ...requested(), status: 'refused' });
      await flush();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(3);
      expect(second.confirm).toHaveBeenCalledTimes(1);
      expect(second.confirm.mock.calls[0][0]).toMatchObject({ id: SEND_2.id });
      expect(h.api.sparkRenewSend).not.toHaveBeenCalled();
    });

    it.each([
      ['the same request id', () => requested(), 1],
      ['the same destination', () => requested(SEND_2), 2],
    ])(
      'of %s ends spark-session-not-running when the session is started for another key ring while it waits',
      async (_name, row, creates) => {
        const h = await start();
        const refusal = deferred<WalletSparkSend>();
        h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
        await cancelledThenPrepared(h);

        h.api.sparkCreateSend
          .mockRejectedValueOnce(Object.assign(apiError('SparkInvoiceSendOpen', 409), { sendId: SEND_1.id }))
          .mockResolvedValue(prepared(SEND_2));
        const second = startSend(h, row());
        await flush();
        expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(creates);

        // Another wallet is unlocked while the refusal of the cancelled send is still on its way.
        await h.reconnect(otherRing()());
        expect(h.session.sessionState).toMatchObject({ status: 'running' });
        refusal.resolve({ ...requested(), status: 'refused' });
        await flush();

        expect(second.ended.error).toMatchObject({ code: 'spark-session-not-running' });
        expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(creates);
        expect(second.confirm).not.toHaveBeenCalled();
        expectNothingSigned(h);
      },
    );

    it('that wallet-api answers with a send of its own starts at once and is not held by the cancelled one', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockResolvedValueOnce(prepared(SEND_2));
      h.api.sparkSend.mockResolvedValue(requested());
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      await tick();

      const second = startSend(h, requested(SEND_2));
      await flush();
      expect(second.confirm).toHaveBeenCalledTimes(1);
      expect(first.ended.done).toBe(false);
    });
  });
});
