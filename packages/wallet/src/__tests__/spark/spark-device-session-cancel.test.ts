/**
 * Cancel before the yes (README "Cancel before the yes"): the user leaves a send while it is checked, prepared or
 * shown. `confirm` is not asked after the cancel, nothing is confirmed or signed, and the send is closed as
 * `user-declined` as soon as wallet-api has prepared it (it refuses only a prepared send), with its record removed as
 * for a declined send. Each race of the cancel has its test: the create answer still on its way, a lost answer, the
 * preparation failing or running out, the session ending, and a new send of the same payment while the cancelled one
 * is still closing (it takes nothing over: it waits until that close has ended, then posts again). From the user's yes
 * on a cancel has no effect.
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
  signRequest,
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
/** The unsigned record of the payment that made the send of {@link SEND_1}. */
const RECORD_1 = {
  request: { destination: RECEIVER.address, scanned: RECEIVER.address, amountSats: requested().amountSats },
  storedAt: 1,
};
/** The unsigned record of another payment, whose send is the one of {@link SEND_2}. */
const RECORD_2 = { request: { destination: lnurlInvoice(), scanned: lnurlInvoice() }, storedAt: 1 };
/** The payment of a call that takes up the send of {@link SEND_1}. */
const SEND_3 = { id: 's-3', clientRequestId: '0193002d-0000-7000-8000-0000000000a3' };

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

    it.each([
      ['closes a cancelled send', true, 'prepared'],
      ['ends a failed send', false, 'failed'],
    ])(
      '%s whose read names the request id of another payment: only the record of its own payment goes',
      async (_label, cancels, status) => {
        const h = await start();
        const another = { request: { destination: lnurlInvoice() }, storedAt: 1 };
        await h.records.set(h.namespace, SEND_2.clientRequestId, another);
        h.api.sparkCreateSend.mockResolvedValueOnce(requested());
        h.api.sparkSend.mockResolvedValue(requested());
        const { cancel, ended } = startSend(h, requested());
        await flush();
        expect(await record(h)).toBeDefined();
        cancel.now = cancels;
        h.api.sparkSend.mockResolvedValue({ ...prepared(), status, clientRequestId: SEND_2.clientRequestId });
        await tick();

        expect(ended.done).toBe(true);
        expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(cancels ? 1 : 0);
        expect(await record(h)).toBeUndefined();
        expect(await record(h, SEND_2.clientRequestId)).toEqual(another);
        expectNothingSigned(h);
      },
    );

    it('asks a read that did not arrive again while it waits to close the send', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      // The first read, made at once, still finds it requested; the next one, after the cancel, is lost.
      h.api.sparkSend.mockResolvedValueOnce(requested()).mockRejectedValueOnce(lost()).mockResolvedValue(prepared());
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      await tick();
      await tick();
      await tick();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
    });

    it('ends on any other failed read without a refusal, and removes the record', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      const refusal = apiError('Unauthorized', 401);
      // The first read, made at once, still finds it requested; the next one, after the cancel, is refused.
      h.api.sparkSend.mockResolvedValueOnce(requested()).mockRejectedValue(refusal);
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      await tick();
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

    it('creates nothing and removes no record when the cancel comes while the record is written', async () => {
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
      // The record of a send that was never created is left to the cleanup of `sends()`.
      expect(await record(h)).toBeDefined();
    });

    it('creates nothing when the cancel comes on the progress `creating`, and removes no record', async () => {
      const h = await start();
      const cancel = { now: false };
      const onProgress = (progress: { stage: string }) => {
        if (progress.stage === 'creating') cancel.now = true;
      };
      const { ended } = startSend(h, requested(), unanswered(), { onProgress }, cancel);
      await flush();

      expect(ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect(h.api.sparkCreateSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeDefined();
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

    it('ends cancelled without a refusal when no send was stored, and removes no record', async () => {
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
      // The record of a send that was never created is left to the cleanup of `sends()`.
      expect(await record(h)).toBeDefined();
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

    it('ends cancelled on a refusal of the create, which stored nothing, and removes no record', async () => {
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
      expect(await record(h)).toBeDefined();
    });

    it('keeps the record while another call of the same request id goes on when the create of the cancelled call fails', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise).mockReturnValue(new Promise(() => undefined));
      const first = startSend(h, requested());
      await flush();
      // Started before the cancel: it goes on with the record of the request id.
      const second = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      created.reject(apiError('SparkRequestIdConflict', 409));
      await flush();

      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(second.ended.done).toBe(false);
      expect(await record(h)).toBeDefined();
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

    it.each<[string, Partial<SparkSendRequest>, Partial<WalletSparkSend>]>([
      [
        'an amount in sats',
        { destination: RECEIVER.address, scanned: RECEIVER.address, amountSats: 1005 },
        { destination: RECEIVER.address, amountSats: 1005 },
      ],
      [
        'an invoice that fixes its amount',
        { lnurlInvoice: FETCHED },
        { destination: lnurlInvoice(), amountSats: SATS },
      ],
    ])(
      'of %s takes no send of its request id entered in fiat that converts to the same sats',
      async (_l, request, row) => {
        const h = await start();
        h.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(RENEWAL.ownKey));
        const created = deferred<WalletSparkSend>();
        h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
        // The request id was used before for a payment in fiat: the lost answer may have been its conflict.
        const inFiat = prepared(SEND_1, { ...row, amountFiat: { amount: '10.00', currency: 'chf' } });
        h.api.sparkSends.mockResolvedValue({ sends: [inFiat] });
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

        expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
        expect((ended.error as SparkSendCancelledError).sendId).toBeUndefined();
        expect(h.api.sparkSends).toHaveBeenCalledTimes(SPARK_SEND_CREATE_ATTEMPTS);
        expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
        expect(await record(h)).toBeDefined();
        // The send is not known to this session: no leaf renewal of its job is signed.
        expect(await h.renew(sendJob(SEND_1.id), [renewalLeaf()], ...renewalJobs())).toBe(REFUSED);
        expect(h.signers.sparkSigner.signFrost).not.toHaveBeenCalled();
      },
    );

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

    it('looks up, binds and removes nothing when wallet-api stopped the session during the lookup of a lost answer', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      h.api.sparkSends.mockResolvedValue({ sends: [prepared()] });
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      created.reject(lost());
      await flush();

      // wallet-api ends the session (same key ring, same run) while the call waits to look the send up.
      h.api.sparkSignRequests.mockRejectedValue(apiError('SessionInvalid', 401));
      await h.idle();
      expect(h.session.sessionState).toMatchObject({ status: 'stopped' });
      for (let i = 0; i < SPARK_SEND_CREATE_ATTEMPTS; i++) await tick();

      expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
      expect(h.api.sparkSends).not.toHaveBeenCalled();
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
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
        // The first read, made at once, still finds it requested; the next one, after the cancel, finds it ended.
        h.api.sparkSend.mockResolvedValueOnce(requested()).mockResolvedValue({ ...requested(), status });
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

      // The stop ends the read under way: the call ends as the session ended, and refuses nothing.
      expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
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

    it('ends cancelled and keeps the record when the key ring is wiped while the refusal is on its way', async () => {
      const h = await start();
      const refusal = deferred<WalletSparkSend>();
      h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
      const { ended } = await cancelledThenPrepared(h);
      // A lock the loop has not noticed yet: its long poll is still on its way.
      h.keys.wipe();
      expect(h.session.sessionState).toMatchObject({ status: 'running' });
      refusal.resolve({ ...requested(), status: 'refused' });
      await flush();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(await record(h)).toBeDefined();
    });

    it.each([
      ['the user cancelled while asked', true],
      ['the device signed after the yes', false],
    ])('removes no record of another wallet started while a signed send is followed (%s)', async (_label, cancels) => {
      const h = await start();
      const signed = { ...prepared(), signedAt: new Date().toISOString() };
      h.api.sparkCreateSend.mockResolvedValueOnce(cancels ? signed : prepared());
      h.api.sparkConfirmSend.mockResolvedValue(prepared());
      h.api.sparkSignSend.mockResolvedValue({ ...signed, status: 'signed' });
      const answer = deferred<WalletSparkSend>();
      h.api.sparkSend.mockReturnValue(answer.promise);
      const cancel = { now: false };
      const confirm: Confirm = jest.fn(() => {
        cancel.now = cancels;
        return !cancels;
      });
      const { ended } = startSend(h, requested(), confirm, {}, cancel);
      await flush();
      expect(h.api.sparkSend).toHaveBeenCalledTimes(1);
      expect(ended.done).toBe(false);

      // Another wallet, which holds an unsigned record of the same request id, is unlocked before the last answer.
      const other = otherRing()();
      const otherNamespace = `spark-send-records:${bytesToHex(other.sparkIdentity().publicKey)}`;
      await h.records.set(otherNamespace, SEND_1.clientRequestId, { request: { destination: 'sp1x' }, storedAt: 1 });
      await h.reconnect(other);
      answer.resolve({ ...signed, status: 'published' });
      await flush();

      expect(ended.result).toMatchObject({ outcome: 'published' });
      expect(await h.records.get(otherNamespace, SEND_1.clientRequestId)).toBeDefined();
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });

    it('neither knows nor renews the open send of its invoice when wallet-api stopped the session while that send was read', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      const open = deferred<WalletSparkSend>();
      h.api.sparkSend.mockReturnValueOnce(open.promise);
      const { confirm, ended } = startSend(h, requested());
      await flush();
      // wallet-api ends the session (same key ring, same run) while the open send of the invoice is read.
      h.api.sparkSignRequests.mockRejectedValue(apiError('SessionInvalid', 401));
      await h.idle();
      expect(h.session.sessionState).toMatchObject({ status: 'stopped' });
      open.resolve(prepared());
      await tick();

      expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
      expect(h.api.sparkRenewSend).not.toHaveBeenCalled();
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expectNothingSigned(h);
    });

    it('refuses nothing when wallet-api stopped the session while the user was asked and then cancelled', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(prepared());
      const answer = deferred<SparkSendDecision>();
      const confirm: Confirm = jest.fn(() => answer.promise);
      const { cancel, ended } = startSend(h, requested(), confirm);
      await flush();
      await tick();
      expect(confirm).toHaveBeenCalledTimes(1);
      // wallet-api ends the session (same key ring, same run): a stop is no decision about the send.
      h.api.sparkSignRequests.mockRejectedValue(apiError('SessionInvalid', 401));
      await h.idle();
      expect(h.session.sessionState).toMatchObject({ status: 'stopped' });
      cancel.now = true;
      answer.resolve(false);
      await tick();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expectNothingSigned(h);
      expect(await record(h)).toBeDefined();
    });

    it('refuses nothing when an earlier connect that still waited for the end of the session before takes over', async () => {
      const h = await start();
      const end = deferred<void>();
      h.api.sparkEndSession.mockReturnValueOnce(end.promise);
      // The first connect waits until wallet-api ended the session before; the second one starts a session meanwhile.
      const earlier = h.session.connect(h.keys);
      await h.session.connect(h.keys);
      await flush();
      expect(h.session.sessionState).toMatchObject({ status: 'running' });
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      const { cancel, confirm, ended } = startSend(h, requested());
      await flush();
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);

      // The first connect goes on: another run starts, and the send belongs to the one before.
      end.resolve();
      await earlier;
      cancel.now = true;
      created.resolve(prepared());
      await flush();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expectNothingSigned(h);
      expect(await record(h)).toBeDefined();
    });
  });

  describe('SparkDeviceSession.send: an answer that names another send', () => {
    /** Another send of the account, with a record of its own on this device. */
    const other = (status: string) => ({ ...prepared(SEND_2), status });
    async function withRecords() {
      const h = await start();
      await h.records.set(h.namespace, SEND_1.clientRequestId, RECORD_1);
      await h.records.set(h.namespace, SEND_2.clientRequestId, RECORD_2);
      return h;
    }
    async function expectMismatchAndRecords(h: Harness, ended: { error?: unknown }) {
      expect(ended.error).toMatchObject({ code: 'spark-send-mismatch', mismatch: 'send' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(await record(h, SEND_1.clientRequestId)).toBeDefined();
      expect(await record(h, SEND_2.clientRequestId)).toEqual(RECORD_2);
    }

    it.each([
      ['created', false, 'failed'],
      ['created', true, 'prepared'],
      ['taken up', false, 'failed'],
      ['taken up', true, 'prepared'],
    ])(
      'to the renewal of a send %s ends the call and removes no record (cancelled: %s, the other send %s)',
      async (how, cancels, status) => {
        const h = await withRecords();
        const renewed = deferred<WalletSparkSend>();
        h.api.sparkRenewSend.mockReturnValueOnce(renewed.promise);
        if (how === 'created') {
          h.api.sparkCreateSend.mockResolvedValueOnce({ ...prepared(), status: 'expired' });
        } else {
          h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_1.id));
          h.api.sparkSend.mockResolvedValue(prepared());
        }
        const { cancel, confirm, ended } = startSend(h, requested(how === 'created' ? SEND_1 : SEND_3));
        await flush();
        expect(h.api.sparkRenewSend).toHaveBeenCalledWith(SEND_1.id, 'tok');
        cancel.now = cancels;
        renewed.resolve(other(status));
        await tick();

        await expectMismatchAndRecords(h, ended);
        expect(confirm).not.toHaveBeenCalled();
        expectNothingSigned(h);
      },
    );

    it.each<[string, boolean, () => WalletSparkSend]>([
      ['another request id, failed', false, () => other('failed')],
      ['another request id, prepared', true, () => other('prepared')],
      ['another request id, signed', false, () => ({ ...other('signed'), signedAt: new Date().toISOString() })],
      ['its request id and another destination', false, () => prepared(SEND_1, { destination: lnurlInvoice() })],
      ['its request id and another amount', true, () => prepared(SEND_1, { amountSats: 2_000 })],
    ])(
      'to a create that names %s ends the call; nothing is bound or refused and no record is removed (cancelled: %s)',
      async (_label, cancels, answer) => {
        const h = await withRecords();
        h.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(RENEWAL.ownKey));
        const created = deferred<WalletSparkSend>();
        h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
        const { cancel, confirm, ended } = startSend(h, requested());
        await flush();
        cancel.now = cancels;
        const row = answer();
        created.resolve(row);
        await tick();

        await expectMismatchAndRecords(h, ended);
        expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);
        expect(h.api.sparkSends).not.toHaveBeenCalled();
        expect(confirm).not.toHaveBeenCalled();
        // The send is not known to this session: no leaf renewal of its job is signed.
        expect(await h.renew(sendJob(row.id), [renewalLeaf()], ...renewalJobs())).toBe(REFUSED);
        expectNothingSigned(h);
      },
    );

    it('to a create, signed under the request id of the call, is only followed: never a mismatch, never refused', async () => {
      const h = await withRecords();
      const signed = { ...prepared(SEND_1, { amountSats: 2_000 }), signedAt: new Date().toISOString() };
      h.api.sparkCreateSend.mockResolvedValueOnce({ ...signed, status: 'publishing' });
      h.api.sparkSend.mockResolvedValue({ ...signed, status: 'published' });
      const { confirm, ended } = startSend(h, requested());
      await tick();

      expect(ended.result).toMatchObject({ outcome: 'published', send: { id: SEND_1.id } });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expectNothingSigned(h);
    });

    it.each<[string, Partial<SparkSendRequest>, Partial<WalletSparkSend>]>([
      [
        'an amount in fiat',
        { destination: RECEIVER.address, scanned: RECEIVER.address, amountFiat: { amount: '10.5', currency: 'chf' } },
        { amountFiat: { amount: '10.50', currency: 'chf' } },
      ],
      [
        'a lookup',
        { lookupId: LOOKUP_ID, scanned: LINK },
        { destination: lnurlInvoice(), amountSats: null, lnurl: { lookupId: LOOKUP_ID } } as Partial<WalletSparkSend>,
      ],
      [
        'an invoice the device fetched itself',
        { lnurlInvoice: FETCHED },
        { destination: lnurlInvoice(), amountSats: null },
      ],
      [
        'a destination in upper case',
        { destination: RECEIVER.address.toUpperCase(), scanned: RECEIVER.address.toUpperCase(), amountSats: 1005 },
        {},
      ],
    ])(
      'but one to a create of %s names what was posted: its closed send is answered, also taken up again from the record',
      async (_label, request, row) => {
        const h = await start({ lnurlDirectCheck: { get: jest.fn() } });
        h.api.lnurlLookup.mockResolvedValue(lnurlLookup());
        // wallet-api answers the request id in lower case.
        const clientRequestId = SEND_1.clientRequestId.toUpperCase();
        h.api.sparkCreateSend.mockResolvedValue({ ...requested(), ...row });
        h.api.sparkSend.mockResolvedValue({ ...requested(), ...row });
        const cancel = { now: false };
        const first = h.session
          .send({ ...request, clientRequestId }, unanswered(), { cancelled: () => cancel.now })
          .catch((error: unknown) => error);
        await flush();
        expect(h.api.sparkSend).toHaveBeenCalled();
        const stored = await record(h, clientRequestId);
        cancel.now = true;
        h.api.sparkSend.mockResolvedValue({ ...prepared(), ...row });
        await tick();
        expect(await first).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });

        await h.records.set(h.namespace, clientRequestId, stored);
        h.api.sparkCreateSend.mockResolvedValue({ ...requested(), ...row, status: 'refused' });
        const again = await h.session.send({ clientRequestId } as SparkSendRequest, unanswered());
        expect(again).toMatchObject({ outcome: 'refused', mayPayAgain: true });
      },
    );

    /** `send` signs the send of {@link SEND_1} and follows it; its reads answer `row`. */
    async function following(h: Harness, row: WalletSparkSend | undefined, options: SparkSendOptions = {}) {
      h.api.sparkCreateSend.mockResolvedValueOnce(prepared());
      h.api.sparkConfirmSend.mockResolvedValue(prepared());
      h.api.sparkSignSend.mockResolvedValue(signedRow('signed'));
      h.api.sparkSend.mockResolvedValue(row);
      const confirm: Confirm = jest.fn(() => true);
      const { ended } = startSend(h, requested(), confirm, options);
      await flush();
      expect(h.api.sparkSignSend).toHaveBeenCalledTimes(1);
      return ended;
    }
    const signedRow = (status: string) => ({ ...prepared(), signedAt: new Date().toISOString(), status });
    /** The send is still on its way for the call, marked signed; nothing is refused and no record is removed. */
    async function expectStillFollowed(h: Harness, ended: { done: boolean }) {
      expect(ended.done).toBe(false);
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(await record(h)).toMatchObject({ signedAt: expect.any(Number), sendId: SEND_1.id });
      expect(await record(h, SEND_2.clientRequestId)).toEqual(RECORD_2);
    }

    it.each([
      ['on its way', () => other('publishing')],
      ['failed', () => other('failed')],
      ['missing', () => undefined],
    ])(
      'to a read that follows the signed send is ignored (the other send %s): the call ends with the send it signed',
      async (_label, row) => {
        const h = await withRecords();
        const ended = await following(h, row());
        await tick();
        await expectStillFollowed(h, ended);

        h.api.sparkSend.mockResolvedValue(signedRow('published'));
        await tick();
        await tick();
        expect(ended).toMatchObject({ done: true, result: { outcome: 'published', mayPayAgain: false } });
        expect(ended.result).toMatchObject({ send: { id: SEND_1.id } });
        expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
        expect(await record(h, SEND_2.clientRequestId)).toEqual(RECORD_2);
        const again = startSend(h, requested());
        await flush();
        expect(again.ended.error).toMatchObject({ code: 'spark-send-signed' });
      },
    );

    it('to every read that follows the signed send ends the call as pending at the deadline, and never spins', async () => {
      const h = await withRecords();
      const ended = await following(h, other('failed'), { followTimeoutMs: 10_000 });
      await tick(9_000);
      await expectStillFollowed(h, ended);
      await tick(1_000);

      expect(ended).toMatchObject({ done: true, result: { outcome: 'pending', final: false, mayPayAgain: false } });
      // Answers that come back at once are read at most twice a second.
      expect(h.api.sparkSend.mock.calls.length).toBeGreaterThan(5);
      expect(h.api.sparkSend.mock.calls.length).toBeLessThanOrEqual(22);
      await expectStillFollowed(h, { done: false });
      const again = startSend(h, requested());
      await flush();
      expect(again.ended.error).toMatchObject({ code: 'spark-send-signed' });
    });

    it('to a later read of `followSend` is ignored: it ends with the send it follows, or as pending at the deadline', async () => {
      const h = await withRecords();
      h.api.sparkSend.mockResolvedValueOnce(signedRow('publishing')).mockResolvedValueOnce(other('failed'));
      h.api.sparkSend.mockResolvedValue(signedRow('published'));
      const followed = h.session.followSend(SEND_1.id);
      await tick();
      await expect(followed).resolves.toMatchObject({ outcome: 'published', mayPayAgain: false });
      expect(await record(h, SEND_2.clientRequestId)).toEqual(RECORD_2);

      await h.records.set(h.namespace, SEND_1.clientRequestId, RECORD_1);
      h.api.sparkSend.mockResolvedValueOnce(signedRow('publishing')).mockResolvedValue(other('failed'));
      const waited = h.session.followSend(SEND_1.id, { timeoutMs: 3_000 });
      await tick(3_000);
      await expect(waited).resolves.toMatchObject({ outcome: 'pending', final: false, mayPayAgain: false });
      expect(await record(h)).toEqual(RECORD_1);
      expect(await record(h, SEND_2.clientRequestId)).toEqual(RECORD_2);
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
    });
  });

  describe('SparkDeviceSession.send: a cancel while the renewal of its send is on its way, or of a send answered as signed', () => {
    it('of a send taken up through SparkInvoiceSendOpen whose renewal answer is lost after the cancel waits for it to be prepared before refusing it', async () => {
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

    it.each([
      ['answers', (renewed: ReturnType<typeof deferred<WalletSparkSend>>) => renewed.resolve(requested(SEND_2))],
      ['fails', (renewed: ReturnType<typeof deferred<WalletSparkSend>>) => renewed.reject(apiError('Forbidden', 403))],
    ])(
      'of a send taken up through SparkInvoiceSendOpen, cancelled while it is renewed (the renewal %s), signs no leaf renewal, and closes the send',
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

    it('reads a send again after a lost renewal answer and refuses it only once it is prepared', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockResolvedValueOnce({ ...prepared(), status: 'expired' }).mockResolvedValue(requested());
      const renewed = deferred<WalletSparkSend>();
      h.api.sparkRenewSend.mockReturnValueOnce(renewed.promise);
      const { cancel, ended } = startSend(h, requested());
      await flush();
      await tick();
      expect(h.api.sparkRenewSend).toHaveBeenCalledTimes(1);

      // The renewal may have taken effect at wallet-api, but its answer is lost after the cancel.
      cancel.now = true;
      renewed.reject(lost());
      await tick();
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(ended.done).toBe(false);

      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('closes a send whose renewal is refused after the cancel as it was read: an expired send is not refused, its record goes', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockResolvedValueOnce({ ...prepared(), status: 'expired' }).mockResolvedValue(requested());
      const renewed = deferred<WalletSparkSend>();
      h.api.sparkRenewSend.mockReturnValueOnce(renewed.promise);
      const { cancel, ended } = startSend(h, requested());
      await flush();
      await tick();

      cancel.now = true;
      renewed.reject(apiError('Forbidden', 403));
      await tick();
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(await record(h)).toBeUndefined();
      expectNothingSigned(h);
    });

    it('follows a cancelled send wallet-api answers as prepared and signed: it is never refused', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      await tick();
      const signed = { ...prepared(), signedAt: new Date().toISOString() };
      h.api.sparkSend.mockResolvedValue(signed);
      await tick();
      // Signed: the row that still reads `prepared` is followed, not answered as open.
      expect(ended.done).toBe(false);
      h.api.sparkSend.mockResolvedValue({ ...signed, status: 'published' });
      await tick();

      expect(ended.error).toBeUndefined();
      expect(ended.result).toMatchObject({ send: { id: SEND_1.id, status: 'published' } });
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
      // Followed while it still reads `prepared`: it is signed, so it is on its way, not open.
      expect(ended.done).toBe(false);
      expect(await record(h)).toBeDefined();
      h.api.sparkSend.mockResolvedValue({ ...signed, status: 'published' });
      await tick();
      expect(ended.error).toBeUndefined();
      expect(ended.result).toMatchObject({ send: { id: SEND_1.id, status: 'published' } });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expectNothingSigned(h);
    });

    it('does not ask the user when the cancel comes on the progress `confirming`', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(prepared());
      const cancel = { now: false };
      const onProgress = ({ stage }: { stage: string }) => {
        if (stage === 'confirming') cancel.now = true;
      };
      const { confirm, ended } = startSend(h, requested(), unanswered(), { onProgress }, cancel);
      await flush();
      await tick();

      expect(confirm).not.toHaveBeenCalled();
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('closes the send as declined when the confirm step fails after the cancel', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(prepared());
      const cancel = { now: false };
      const cause = new Error('screen gone');
      const confirm: Confirm = jest.fn(async () => {
        cancel.now = true;
        throw cause;
      });
      const { ended } = startSend(h, requested(), confirm, {}, cancel);
      await flush();
      await tick();

      expect(ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect(ended.error).toMatchObject({ sendId: SEND_1.id, cause });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expectNothingSigned(h);
    });

    it('ends with the error of a confirm step that fails without a cancel', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(prepared());
      const cause = new Error('screen gone');
      const confirm: Confirm = jest.fn(async () => {
        throw cause;
      });
      const { ended } = startSend(h, requested(), confirm);
      await flush();
      await tick();

      expect(ended.error).toBe(cause);
      expectNothingSigned(h);
    });

    it('stays cancelled once the cancel answered `true`, also when it answers `false` again later', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      h.api.sparkSend.mockResolvedValue(prepared());
      // Answers `true` once after it is switched on, then `false` again.
      const pulse = { now: false };
      const cancelled = () => {
        const now = pulse.now;
        pulse.now = false;
        return now;
      };
      const { confirm, ended } = startSend(h, requested(), unanswered(), { cancelled });
      await flush();
      pulse.now = true;
      created.resolve(prepared());
      await flush();
      await tick();

      expect(confirm).not.toHaveBeenCalled();
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expectNothingSigned(h);
    });
  });

  describe('SparkDeviceSession.send: a new send while the cancelled one is closing', () => {
    it('of the same destination: a send taken up and cancelled while its renewal is refused is refused as it was read', async () => {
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

    it('of the same request id takes nothing over: it waits until the close of the cancelled call has ended, then posts again and answers the closed send', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockResolvedValue({ ...requested(), status: 'refused' });
      h.api.sparkSend.mockResolvedValue(requested());
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      await tick();
      expect(first.ended.done).toBe(false);

      const second = startSend(h, requested());
      await flush();
      await tick();
      // The cancelled send is still being prepared: the new call posts nothing and takes nothing over meanwhile.
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);
      expect(second.ended.done).toBe(false);

      // Prepared: the cancelled call refuses it and ends; only then the new call posts again.
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      await tick();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);
      expect(second.ended.result).toMatchObject({ outcome: 'refused', mayPayAgain: true });
      expect(second.confirm).not.toHaveBeenCalled();
      expectNothingSigned(h);
    });

    it('of the same request id can be cancelled while it waits for the close: it posts, asks and signs nothing', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      await tick();
      const second = startSend(h, requested());
      await flush();
      expect(second.ended.done).toBe(false);

      second.cancel.now = true;
      await tick();
      expect(second.ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect((second.ended.error as SparkSendCancelledError).sendId).toBeUndefined();
      expect(first.ended.done).toBe(false);
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);
      expect(second.confirm).not.toHaveBeenCalled();

      // The first call still closes its send.
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expectNothingSigned(h);
    });

    it('of the same request id cancelled during its create waits for the close of a call cancelled meanwhile, reads the send again and refuses nothing more once it reads refused', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      const refusal = deferred<WalletSparkSend>();
      h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
      h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockReturnValueOnce(created.promise);
      h.api.sparkSend.mockResolvedValue(requested());
      const first = startSend(h, requested());
      await flush();
      // The second call starts before the first is cancelled, so it does not wait and creates the send too.
      const second = startSend(h, requested());
      await flush();
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);
      first.cancel.now = true;
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);

      // The create answer of the second call comes while the first one's refusal is on its way: it waits for it.
      created.resolve(prepared());
      await flush();
      expect(second.confirm).not.toHaveBeenCalled();
      second.cancel.now = true;
      // The refusal of the first call closed the send: wallet-api reads it as refused from now on.
      h.api.sparkSend.mockResolvedValue({ ...requested(), status: 'refused' });
      refusal.resolve({ ...requested(), status: 'refused' });
      await tick();
      await tick();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(second.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expectNothingSigned(h);
    });

    it('of the same request id whose create answer comes while a call cancelled meanwhile closes the send waits for that close, then posts again', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend
        .mockResolvedValueOnce(requested())
        .mockReturnValueOnce(created.promise)
        .mockResolvedValue({ ...requested(), status: 'refused' });
      h.api.sparkSend.mockResolvedValue(requested());
      const first = startSend(h, requested());
      await flush();
      const second = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      await tick();

      created.resolve(requested());
      await flush();
      expect(second.ended.done).toBe(false);
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      await tick();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(3);
      expect(second.ended.result).toMatchObject({ outcome: 'refused', mayPayAgain: true });
      expectNothingSigned(h);
    });

    it('of the same destination waits for a cancelled call whose create answer is still on its way, then posts again and gets a new send', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      const rows = new Map<string, WalletSparkSend>([[SEND_1.id, requested()]]);
      h.api.sparkSend.mockImplementation(async (id: string) => rows.get(id));
      h.api.sparkCreateSend
        .mockReturnValueOnce(created.promise)
        .mockRejectedValueOnce(invoiceOpen(SEND_1.id))
        .mockResolvedValueOnce(prepared(SEND_2));
      const first = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      // The new call learns of the send from wallet-api before the cancelled call has its answer: it matches by request id.
      const second = startSend(h, requested(SEND_2));
      await flush();
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);
      created.resolve(requested());
      await tick();
      expect(second.ended.done).toBe(false);
      expect(h.api.sparkRenewSend).not.toHaveBeenCalled();

      rows.set(SEND_1.id, prepared());
      await tick();
      await tick();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(3);
      expect(second.confirm).toHaveBeenCalledTimes(1);
      expect(second.confirm.mock.calls[0][0]).toMatchObject({ id: SEND_2.id });
    });

    it('of the same destination ends with the error of the renewal of a send it takes up when it is not cancelled', async () => {
      const h = await start();
      const failure = apiError('Forbidden', 403);
      h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_2.id));
      h.api.sparkSend.mockResolvedValue(prepared(SEND_2));
      h.api.sparkRenewSend.mockRejectedValueOnce(failure);
      const { ended } = startSend(h, requested());
      await flush();

      expect(ended.error).toBe(failure);
      expectNothingSigned(h);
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

    it.each([
      ['closes it after a cancel', true, 'prepared', 'refused', SEND_1.clientRequestId],
      ['ends as it failed', false, 'failed', 'failed', SEND_1.clientRequestId],
      ['closes it after a cancel', true, 'prepared', 'refused', SEND_2.clientRequestId],
      ['ends as it failed', false, 'failed', 'failed', SEND_2.clientRequestId],
    ])(
      'of the same destination removes no record of the send it took up when it %s (cancelled: %s, %s, then %s, first read with the request id %s): `sends()` does',
      async (_label, cancels, status, final, named) => {
        const h = await start();
        await h.records.set(h.namespace, SEND_1.clientRequestId, RECORD_1);
        await h.records.set(h.namespace, SEND_2.clientRequestId, RECORD_2);
        h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_1.id));
        h.api.sparkSend.mockResolvedValueOnce({ ...requested(), clientRequestId: named });
        h.api.sparkSend.mockResolvedValue(requested());
        const { cancel, ended } = startSend(h, requested(SEND_3));
        await flush();
        cancel.now = cancels;
        h.api.sparkSend.mockResolvedValue({ ...prepared(), status });
        await tick();

        if (cancels) expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
        else expect(ended.result).toMatchObject({ outcome: 'failed' });
        expect(h.api.sparkRefuseSend.mock.calls.map(([id]) => id)).toEqual(cancels ? [SEND_1.id] : []);
        expect(await record(h, SEND_1.clientRequestId)).toEqual(RECORD_1);
        expect(await record(h, SEND_2.clientRequestId)).toEqual(RECORD_2);
        expect(await record(h, SEND_3.clientRequestId)).toBeDefined();

        // The record left signs nothing: a send resumed from it gets the closed send of wallet-api.
        const closed = { ...requested(), status: final };
        h.api.sparkCreateSend.mockResolvedValueOnce(closed);
        const left = await record(h, SEND_1.clientRequestId);
        const confirm = unanswered();
        const resumed = await h.session.send({ clientRequestId: SEND_1.clientRequestId } as SparkSendRequest, confirm);
        expect(resumed).toMatchObject({ outcome: final, mayPayAgain: true });
        expect(confirm).not.toHaveBeenCalled();
        expectNothingSigned(h);

        // The list removes it once the send is final, and only it (put back: the resumed send was the record's own).
        await h.records.set(h.namespace, SEND_1.clientRequestId, left);
        await h.records.set(h.namespace, SEND_2.clientRequestId, { ...RECORD_2, storedAt: Date.now() });
        h.api.sparkSends.mockResolvedValue({ sends: [closed] });
        await h.session.sends();
        expect(await record(h, SEND_1.clientRequestId)).toBeUndefined();
        expect(await record(h, SEND_2.clientRequestId)).toBeDefined();
        expect(await record(h, SEND_3.clientRequestId)).toBeDefined();
      },
    );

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

    it('of the same request id waits while the cancelled call is still creating, then stores its record again', async () => {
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

    it('of the same request id given in another case waits while the cancelled call is still creating', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise).mockResolvedValue(prepared());
      const upper = { ...requested(), clientRequestId: SEND_1.clientRequestId.toUpperCase() };
      const first = startSend(h, upper);
      await flush();
      first.cancel.now = true;
      // Resumed with the request id in lower case, as wallet-api answers it.
      const second = startSend(h, requested());
      await flush();
      await tick();
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);
      expect(second.confirm).not.toHaveBeenCalled();

      created.reject(apiError('SparkRequestIdConflict', 409));
      await flush();
      await tick();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);
      expect(second.confirm).toHaveBeenCalledTimes(1);
    });

    it('of the same request id does not wait for a call that is not cancelled', async () => {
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

    it('of the same destination whose read of the cancelled send returns after that call ended posts again and gets a new send', async () => {
      const h = await start();
      const refusal = deferred<WalletSparkSend>();
      h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
      const first = await cancelledThenPrepared(h);

      const read = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_1.id)).mockResolvedValueOnce(prepared(SEND_2));
      h.api.sparkSend.mockReturnValueOnce(read.promise);
      const second = startSend(h, requested(SEND_2));
      await flush();
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);

      refusal.resolve({ ...requested(), status: 'refused' });
      await flush();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      read.resolve({ ...requested(), status: 'refused' });
      await flush();

      expect(h.api.sparkRenewSend).not.toHaveBeenCalled();
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(3);
      expect(second.confirm).toHaveBeenCalledTimes(1);
      expect(second.confirm.mock.calls[0][0]).toMatchObject({ id: SEND_2.id });
    });

    it.each(['refused', 'failed'])(
      'of an invoice whose 409 names a %s send every time stops after SPARK_SEND_CREATE_ATTEMPTS requests',
      async (status) => {
        const h = await start();
        const closed = apiError('SparkRequestClosed', 409);
        h.api.sparkCreateSend.mockRejectedValue(invoiceOpen(SEND_1.id));
        h.api.sparkSend.mockResolvedValue({ ...requested(), status });
        h.api.sparkRenewSend.mockRejectedValue(closed);
        const { confirm, ended } = startSend(h, requested(SEND_2));
        await tick();

        expect(ended.error).toBe(closed);
        expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(SPARK_SEND_CREATE_ATTEMPTS);
        expect(h.api.sparkRenewSend).toHaveBeenCalledTimes(1);
        expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
        expect(confirm).not.toHaveBeenCalled();
      },
    );

    it('of an invoice whose 409 names a send that expired unsigned renews it, as before', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      h.api.sparkSend.mockResolvedValueOnce({ ...requested(), status: 'expired' });
      h.api.sparkRenewSend.mockResolvedValueOnce(prepared());
      const { confirm } = startSend(h, requested(SEND_2));
      await flush();

      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);
      expect(confirm.mock.calls[0][0]).toMatchObject({ id: SEND_1.id });
    });

    it('of an invoice whose 409 names a send that failed after its signature ends as open: nothing is posted again', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      h.api.sparkSend.mockResolvedValue({ ...requested(), status: 'failed', signedAt: new Date().toISOString() });
      const { ended } = startSend(h, requested(SEND_2));
      await flush();

      expect(ended.error).toMatchObject({ code: 'spark-send-open', sendId: SEND_1.id });
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['the same request id', () => requested(), 1, 'for another key ring', true],
      ['the same destination', () => requested(SEND_2), 2, 'for another key ring', true],
      ['the same request id', () => requested(), 1, 'again with the same key ring', false],
      ['the same destination', () => requested(SEND_2), 2, 'again with the same key ring', false],
    ])(
      'of %s ends spark-session-not-running when the session is started %s while it waits',
      async (_name, row, creates, _how, other) => {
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

        // The session is started again while the refusal of the cancelled send is still on its way.
        await h.reconnect(other ? otherRing()() : h.keys);
        expect(h.session.sessionState).toMatchObject({ status: 'running' });
        refusal.resolve({ ...requested(), status: 'refused' });
        await flush();

        expect(second.ended.error).toMatchObject({ code: 'spark-session-not-running' });
        expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(creates);
        expect(second.confirm).not.toHaveBeenCalled();
        expectNothingSigned(h);
      },
    );

    it.each([
      ['the same request id', () => requested(), 1],
      ['the same destination', () => requested(SEND_2), 2],
    ])(
      'of %s stops waiting and ends spark-session-not-running when wallet-api stops the session while it waits',
      async (_name, row, creates) => {
        const h = await start();
        const refusal = deferred<WalletSparkSend>();
        h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
        const first = await cancelledThenPrepared(h);

        h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_1.id)).mockResolvedValue(prepared(SEND_2));
        const second = startSend(h, row());
        await flush();
        expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(creates);
        expect(second.ended.done).toBe(false);

        // wallet-api ends the session (same key ring, same run) while the refusal of the cancelled send is on its way.
        h.api.sparkSignRequests.mockRejectedValue(apiError('SessionInvalid', 401));
        await h.idle();
        expect(h.session.sessionState).toMatchObject({ status: 'stopped' });
        await tick();

        // The new call does not wait for the cancelled one any more.
        expect(second.ended.error).toMatchObject({ code: 'spark-session-not-running' });
        expect(first.ended.done).toBe(false);
        refusal.resolve({ ...requested(), status: 'refused' });
        await flush();
        expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
        expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
        expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(creates);
        expect(second.confirm).not.toHaveBeenCalled();
        expectNothingSigned(h);
        expect(await record(h)).toBeDefined();
      },
    );

    it('of the same destination ends spark-session-not-running when the session is started again and the call is cancelled while it waits', async () => {
      const h = await start();
      const refusal = deferred<WalletSparkSend>();
      h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
      await cancelledThenPrepared(h);

      h.api.sparkCreateSend.mockRejectedValueOnce(invoiceOpen(SEND_1.id)).mockResolvedValue(prepared(SEND_2));
      const second = startSend(h, requested(SEND_2));
      await flush();
      await h.reconnect(h.keys);
      second.cancel.now = true;
      await tick();

      expect(second.ended.error).toMatchObject({ code: 'spark-session-not-running' });
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);
      expect(second.confirm).not.toHaveBeenCalled();
      expectNothingSigned(h);
      refusal.resolve({ ...requested(), status: 'refused' });
      await flush();
    });

    it('of the same request id keeps the record while another call of it goes on when the cancelled call closes the send', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockReturnValueOnce(created.promise);
      h.api.sparkSend.mockResolvedValue(requested());
      // The refusal does not go through: the send stays prepared for the other call.
      h.api.sparkRefuseSend.mockRejectedValueOnce(apiError('SparkRequestClosed', 409));
      const first = startSend(h, requested());
      await flush();
      const second = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      await flush();

      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      expect(await record(h)).toBeDefined();

      created.resolve(prepared());
      await flush();
      await tick();
      expect(second.confirm).toHaveBeenCalledTimes(1);
      expect(await record(h)).toBeDefined();
    });

    it('of the same request id in another case keeps the record the other call goes on with when the cancelled call closes the send', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockReturnValueOnce(created.promise);
      h.api.sparkSend.mockResolvedValue(requested());
      h.api.sparkRefuseSend.mockRejectedValueOnce(apiError('SparkRequestClosed', 409));
      // The cancelled call gives the request id in upper case; wallet-api's row and the other call name it in lower case.
      const first = startSend(h, { ...requested(), clientRequestId: SEND_1.clientRequestId.toUpperCase() });
      await flush();
      const second = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      await flush();

      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(second.ended.done).toBe(false);
      expect(await record(h)).toBeDefined();
    });

    it('of the same destination keeps the record of the send it took up while another call goes on under its request id', async () => {
      const h = await start();
      // Another payment of this device made the send for the invoice and goes on with it.
      h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockRejectedValueOnce(invoiceOpen(SEND_1.id));
      h.api.sparkSend.mockResolvedValue(requested());
      const owner = startSend(h, requested());
      await flush();
      const taker = startSend(h, requested(SEND_2));
      await flush();
      taker.cancel.now = true;
      await tick();
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();

      expect(taker.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(owner.ended.done).toBe(false);
      expect(await record(h, SEND_1.clientRequestId)).toBeDefined();
    });

    it('of the same request id removes the record when every call of it is cancelled and the refusals fail', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValue(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      h.api.sparkRefuseSend.mockRejectedValue(apiError('SparkRequestClosed', 409));
      const first = startSend(h, requested());
      await flush();
      const second = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      second.cancel.now = true;
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      await flush();

      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(second.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(await record(h)).toBeUndefined();
    });

    it('creates nothing and keeps a record stored before the call when it is cancelled before the create', async () => {
      const h = await start();
      const before = { request: { destination: SEND_1.destination }, storedAt: 1 };
      await h.records.set(h.namespace, SEND_1.clientRequestId, before);
      const cancel = { now: false };
      const onProgress = ({ stage }: { stage: string }) => {
        if (stage === 'creating') cancel.now = true;
      };
      const { ended } = startSend(h, requested(), unanswered(), { onProgress }, cancel);
      await flush();

      expect(ended.error).toBeInstanceOf(SparkSendCancelledError);
      expect(h.api.sparkCreateSend).not.toHaveBeenCalled();
      // No record is removed before the create: it is left to the cleanup of `sends()`.
      expect(await record(h)).toBeDefined();
    });

    it('taken up again with a stored record keeps that record when it is cancelled and the repeated POST is refused', async () => {
      const h = await start();
      // The record of the open send the user takes up again (`resumeSend`).
      const before = { request: { destination: SEND_1.destination }, storedAt: 1 };
      await h.records.set(h.namespace, SEND_1.clientRequestId, before);
      const created = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise);
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      created.reject(apiError('DestinationRateLimited', 429));
      await flush();

      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      // The send it names may still be open: its record stays, so it is not listed decline-only.
      expect(await record(h)).toBeDefined();
    });

    it('of the same request id keeps the record another call overwrote and made a send with when it is cancelled before its create', async () => {
      const h = await start();
      // The first call is held while it writes its record (after it read that none was stored).
      const held = deferred<void>();
      let holding = true;
      const set = h.records.set.bind(h.records);
      jest.spyOn(h.records, 'set').mockImplementation(async (namespace, key, value) => {
        if (namespace === h.namespace && holding) {
          holding = false;
          await held.promise;
        }
        return set(namespace, key, value);
      });
      const cancel = { now: false };
      const onProgress = ({ stage }: { stage: string }) => {
        if (stage === 'creating') cancel.now = true;
      };
      const first = startSend(h, requested(), unanswered(), { onProgress }, cancel);
      await flush();
      // Meanwhile the second call writes the record, gets its send created and ends on a failed read: the send stays
      // open, and the record names it.
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      const failure = apiError('Unauthorized', 401);
      h.api.sparkSend.mockRejectedValue(failure);
      const second = startSend(h, requested());
      await flush();
      await tick();
      expect(second.ended.error).toBe(failure);

      held.resolve();
      await flush();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled' });
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);
      expect(await record(h)).toBeDefined();
    });

    it('of the same request id cancelled while it waits for another call to close refuses its own send once prepared', async () => {
      const h = await start();
      // The create of the first call never answers: that call keeps closing while the second one waits for it.
      const created = deferred<WalletSparkSend>();
      const answered = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise).mockReturnValueOnce(answered.promise);
      h.api.sparkSend.mockResolvedValue(prepared());
      const first = startSend(h, requested());
      await flush();
      const second = startSend(h, requested());
      await flush();
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(2);
      // The first call is cancelled while both creates are on their way; the second gets its send answered and waits
      // for the close of the first.
      first.cancel.now = true;
      answered.resolve(requested());
      await tick();
      expect(second.ended.done).toBe(false);
      expect(h.api.sparkSend).not.toHaveBeenCalled();

      second.cancel.now = true;
      await tick();
      await tick();
      expect(second.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      // Its own send does not stay open: it is read again and refused as declined.
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expect(second.confirm).not.toHaveBeenCalled();
      expectNothingSigned(h);
    });

    it('gets no renewal of a leaf signed once it is cancelled while it waits for another call to close', async () => {
      const h = await start();
      h.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(RENEWAL.ownKey));
      // The create of the first call never answers; the second one gets the send answered and waits for the first.
      const created = deferred<WalletSparkSend>();
      const answered = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise).mockReturnValueOnce(answered.promise);
      const first = startSend(h, requested());
      await flush();
      const second = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      answered.resolve(requested());
      await flush();
      // The control: the send is known, and the call that waits is not cancelled.
      expect(await h.renew(sendJob(SEND_1.id), [renewalLeaf()], ...renewalJobs())).toBe('signed');
      const shares = h.signers.sparkSigner.signFrost.mock.calls.length;

      // The renewal comes right after the cancel, before the waiting call notices it.
      second.cancel.now = true;
      expect(await h.renew(sendJob(SEND_1.id), [renewalLeaf()], ...renewalJobs())).toBe(REFUSED);
      expect(h.signers.sparkSigner.signFrost).toHaveBeenCalledTimes(shares);
      expect(second.ended.done).toBe(false);
      expect(h.api.sparkSend).not.toHaveBeenCalled();
    });

    it('gets no renewal of a leaf signed that passed the policy before its cancelled call ended', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const { cancel, ended } = startSend(h, requested());
      await flush();
      cancel.now = true;
      await tick();
      expect(ended.done).toBe(false);
      const shares = h.signers.sparkSigner.signFrost.mock.calls.length;

      // The renewal passed the policy and waits for the wallet's own key of its leaf while the call ends.
      const key = deferred<Uint8Array>();
      h.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(() => key.promise);
      const request = signRequest({
        ...sendJob(SEND_1.id),
        method: 'signFrost',
        request: { args: [renewalJobs()], context: { purpose: 'renew', leaves: [renewalLeaf()] } },
      });
      await h.deliver([request]);
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      expect(ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });

      key.resolve(bytesOf(RENEWAL.ownKey));
      await flush();
      expect(h.outcome(request)).toBe(REFUSED);
      expect(h.signers.sparkSigner.signFrost).toHaveBeenCalledTimes(shares);
    });

    it('signs the renewal of a leaf again for a send a call that is not cancelled takes up after a cancel', async () => {
      const h = await start();
      h.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(RENEWAL.ownKey));
      // The refusal of the cancelled call does not go through: the send stays open.
      h.api.sparkRefuseSend.mockRejectedValue(apiError('Internal', 500));
      const first = await cancelledThenPrepared(h);
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });

      // A new call takes the send up again: its job gets the renewal signed.
      h.api.sparkCreateSend.mockResolvedValueOnce(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const second = startSend(h, requested());
      await flush();
      expect(second.ended.done).toBe(false);
      expect(await h.renew(sendJob(SEND_1.id), [renewalLeaf()], ...renewalJobs())).toBe('signed');
    });

    it('signs the renewal of a leaf for a send a new run takes up after a disconnect and connect during the records read of the cancelled call', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValue(requested());
      h.api.sparkSend.mockResolvedValue(requested());
      const first = startSend(h, requested());
      await flush();
      // The cancelled call reads the records (are they signed?) when it ends; that read is held.
      const held = deferred<void>();
      const keys = h.records.keys.bind(h.records);
      let holding = true;
      jest.spyOn(h.records, 'keys').mockImplementation(async (namespace) => {
        if (holding) {
          holding = false;
          await held.promise;
        }
        return keys(namespace);
      });
      first.cancel.now = true;
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      expect(first.ended.done).toBe(false);

      // The session is started again meanwhile, and a new call of the payment takes the send up.
      await h.reconnect(h.keys);
      h.api.sparkSend.mockResolvedValue(requested());
      const second = startSend(h, requested());
      await flush();
      held.resolve();
      await tick();
      expect(first.ended.done).toBe(true);
      expect(h.api.sparkRefuseSend).not.toHaveBeenCalled();
      expect(second.ended.done).toBe(false);

      h.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(RENEWAL.ownKey));
      expect(await h.renew(sendJob(SEND_1.id), [renewalLeaf()], ...renewalJobs())).toBe('signed');
    });

    it('signs the renewal of a leaf for a send that turns out signed while the cancelled call closes it', async () => {
      const h = await start();
      h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockResolvedValueOnce(prepared());
      h.api.sparkSend.mockResolvedValue(requested());
      h.api.sparkSignSend.mockResolvedValue({ ...prepared(), status: 'published' });
      const first = startSend(h, requested());
      await flush();
      // A second call of the payment is asked; the user says yes only later.
      const yes = deferred<SparkSendDecision>();
      const second = startSend(h, requested(), jest.fn(() => yes.promise) as Confirm);
      await flush();
      expect(second.confirm).toHaveBeenCalledTimes(1);

      // The first call is cancelled; its refusal is lost and asked again after a wait.
      h.api.sparkRefuseSend.mockRejectedValueOnce(lost());
      first.cancel.now = true;
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);

      // Meanwhile the second call signs the send: the first one refuses nothing more and only lets it be followed.
      yes.resolve(true);
      await flush();
      expect(second.ended.result).toMatchObject({ outcome: 'published' });
      await tick();
      expect(first.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);

      h.signers.sparkSigner.getPublicKeyForLeaf.mockImplementation(async () => bytesOf(RENEWAL.ownKey));
      expect(await h.renew(sendJob(SEND_1.id), [renewalLeaf()], ...renewalJobs())).toBe('signed');
    });

    it('refuses a send its create answered as prepared when the read after a cancel during the wait fails', async () => {
      const h = await start();
      // The create of the first call never answers: that call keeps closing while the second one waits for it.
      const created = deferred<WalletSparkSend>();
      const answered = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise).mockReturnValueOnce(answered.promise);
      const first = startSend(h, requested());
      await flush();
      const second = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      answered.resolve(prepared());
      await tick();
      expect(second.ended.done).toBe(false);

      // The second call is cancelled during the wait, and the read of its send fails.
      const failure = apiError('Unauthorized', 401);
      h.api.sparkSend.mockRejectedValue(failure);
      second.cancel.now = true;
      await tick();
      await tick();
      expect(second.ended.error).toBe(failure);
      // The send was answered as prepared: it is refused as declined, not left open.
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expect(second.confirm).not.toHaveBeenCalled();
      expectNothingSigned(h);
    });

    it('reads a send its create answered as prepared once without a long wait when it is cancelled while it waits for another call to close', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      const answered = deferred<WalletSparkSend>();
      h.api.sparkCreateSend.mockReturnValueOnce(created.promise).mockReturnValueOnce(answered.promise);
      const first = startSend(h, requested());
      await flush();
      const second = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      answered.resolve(prepared());
      await tick();
      expect(second.ended.done).toBe(false);
      const before = h.api.sparkSend.mock.calls.length;

      // Cancelled during the wait: the one read of its prepared send asks for no wait (wallet-api would hold a long
      // poll on the unchanged send for the whole wait), and the send is refused at once.
      h.api.sparkSend.mockResolvedValue(prepared());
      second.cancel.now = true;
      await tick();
      await tick();
      const reads = h.api.sparkSend.mock.calls.slice(before);
      expect(reads).toHaveLength(1);
      expect(reads[0][0]).toBe(SEND_1.id);
      expect(reads[0][2]).toEqual({ waitSeconds: 0, knownStatus: 'prepared' });
      expect(second.ended.error).toMatchObject({ code: 'spark-send-cancelled', sendId: SEND_1.id });
      expect(h.api.sparkRefuseSend).toHaveBeenCalledWith(SEND_1.id, { code: 'user-declined' }, 'tok');
      expect(second.confirm).not.toHaveBeenCalled();
      expectNothingSigned(h);
    });

    it('of the same request id cancelled while it waits after a create answered as signed follows that send and keeps its binding', async () => {
      const h = await start();
      const created = deferred<WalletSparkSend>();
      const refusal = deferred<WalletSparkSend>();
      const signed = { ...prepared(), status: 'signed', signedAt: new Date().toISOString() } as WalletSparkSend;
      h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
      h.api.sparkCreateSend.mockResolvedValueOnce(requested()).mockReturnValueOnce(created.promise);
      h.api.sparkSend.mockResolvedValue(requested());
      const first = startSend(h, requested());
      await flush();
      const second = startSend(h, requested());
      await flush();
      first.cancel.now = true;
      h.api.sparkSend.mockResolvedValue(prepared());
      await tick();
      expect(h.api.sparkRefuseSend).toHaveBeenCalledTimes(1);

      // The create answer of the second call names the send as signed while the first one's refusal is on its way.
      created.resolve(signed);
      await flush();
      second.cancel.now = true;
      h.api.sparkSend.mockResolvedValue({ ...signed, status: 'published' });
      await tick();
      await tick();

      expect(second.ended.error).toBeUndefined();
      expect(second.ended.result).toMatchObject({ send: { id: SEND_1.id, status: 'published' } });
      expect(second.confirm).not.toHaveBeenCalled();
      expectNothingSigned(h);
      refusal.resolve({ ...requested(), status: 'refused' });
      await flush();
    });

    it('of the same request id ends spark-session-not-running, not spark-send-signed, when the new run holds a signed record of it', async () => {
      const h = await start();
      const refusal = deferred<WalletSparkSend>();
      h.api.sparkRefuseSend.mockReturnValueOnce(refusal.promise);
      await cancelledThenPrepared(h);
      const second = startSend(h, requested());
      await flush();

      await h.reconnect(h.keys);
      await h.records.set(h.namespace, SEND_1.clientRequestId, {
        request: { destination: SEND_1.destination },
        storedAt: 1,
        signedAt: 2,
        sendId: SEND_1.id,
      });
      refusal.resolve({ ...requested(), status: 'refused' });
      await flush();
      await tick();

      expect(second.ended.error).toMatchObject({ code: 'spark-session-not-running' });
      expect(h.api.sparkCreateSend).toHaveBeenCalledTimes(1);
    });

    it('ends spark-session-not-running when the session is started again with the same key ring while the signed records are read', async () => {
      const h = await start();
      const read = deferred<undefined>();
      const get = h.records.get.bind(h.records);
      jest.spyOn(h.records, 'get').mockImplementationOnce(() => read.promise as never);
      const { confirm, ended } = startSend(h, requested());
      await flush();
      await h.reconnect(h.keys);
      jest.spyOn(h.records, 'get').mockImplementation(get);
      read.resolve(undefined);
      await flush();

      expect(ended.error).toMatchObject({ code: 'spark-session-not-running' });
      expect(h.api.sparkCreateSend).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    });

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
