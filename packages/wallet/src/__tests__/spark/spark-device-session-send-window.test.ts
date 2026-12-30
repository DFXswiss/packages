/**
 * The windows of a send between a check and the step it guards (README of this package, "Spark device session"):
 *
 * - The key ring is checked again directly before the user's yes binds the send (for a leaf swap and for a package)
 *   and directly before its package is signed, after every request in between: a session started for another key ring
 *   while the device waits for a request (here: the read of its send records) never gets the swap or the package of
 *   the first wallet signed by its signer.
 * - The yes of a send is used up in the same synchronous step as its check: two calls of one request id that were both
 *   confirmed sign one package, not two.
 * - The passkey confirmation is bound to the destination the device shows: a send whose stored destination is another
 *   is refused before anything is asked.
 *
 * The tests run the real `SparkDeviceSession`; wallet-api, the SDK's signers and the record store are fakes.
 */
import type { WalletSparkSend } from '@dfx.swiss/core';
import { SparkSendMismatchError } from '../../index';
import { checkSparkStoredDestination } from '../../spark/device/spark-send-check';
import type { ConfirmableSparkSend, SparkTransactionConfirmer } from '../../spark/device/spark-send-confirmation';
import { createDefaultKeyValueStore } from '../../util/kv-store';
import type { KeyValueStore } from '../../util/kv-store';
import { BOLT11_DONATION } from './bolt11-vectors';
import { apiError, katKeys, transferLeaf } from './fake-signers';
import {
  flush,
  otherKeys,
  preparedSend,
  RECEIVER,
  REFUSED,
  SEND_1,
  sendJob,
  startSession,
  swapSend,
  useFakeClock,
} from './session-harness';

useFakeClock();

const JOB = sendJob('s-1');
const codeOf = (error: unknown) => (error as { code?: string } | undefined)?.code;

/**
 * A record store whose `keys` call can be held: `hold(n)` makes the n-th next call wait until `release()`. The device
 * reads its records with `keys` right before it binds a confirmed send and right before it signs its package.
 */
function heldStore() {
  const inner = createDefaultKeyValueStore();
  let countdown = 0;
  let release: (() => void) | undefined;
  const state = { held: false };
  const store: KeyValueStore = {
    get: (namespace, key) => inner.get(namespace, key),
    set: (namespace, key, value) => inner.set(namespace, key, value),
    delete: (namespace, key) => inner.delete(namespace, key),
    clear: (namespace) => inner.clear(namespace),
    keys: async (namespace) => {
      if (countdown > 0 && --countdown === 0) {
        state.held = true;
        await new Promise<void>((resolve) => (release = resolve));
      }
      return inner.keys(namespace);
    },
  };
  return {
    store,
    hold: (call: number) => (countdown = call),
    held: () => state.held,
    release: () => release?.(),
  };
}

/** A send the user is asked for and answers when the test says so. */
async function heldSend(row: WalletSparkSend, swap = false) {
  const records = heldStore();
  const harness = await startSession({ session: { sendRecords: records.store } });
  let answer!: (decision: boolean) => void;
  const asked = () => new Promise<boolean>((resolve) => (answer = resolve));
  const { ended } = swap ? await harness.openSwap(row, asked) : await harness.openSend([row], asked);
  return { harness, records, ended, answer: (decision: boolean) => answer(decision) };
}

/** Nothing of the first wallet's send is confirmed or signed by either signer. */
function nothingSigned(harness: Awaited<ReturnType<typeof startSession>>) {
  expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
  expect(harness.otherSigners.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
  expect(harness.signerCalls(harness.otherSigners)).toEqual([]);
  expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
}

describe('a session started for another key ring while a confirmed send waits for a request', () => {
  it('binds no leaf swap: the yes ends before the swap is confirmed or answered', async () => {
    const { harness, records, ended, answer } = await heldSend(swapSend(SEND_1, 1000), true);
    records.hold(1);
    answer(true);
    await flush();
    expect(records.held()).toBe(true);
    await harness.reconnect(otherKeys());
    records.release();
    await flush();
    // No sign request of the swap is answered, by neither signer.
    expect(await harness.transfer(JOB, [transferLeaf('leaf-w')])).toBe(REFUSED);
    nothingSigned(harness);
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(codeOf(ended.error)).toBe('spark-session-not-running');
    await harness.reconnect(katKeys());
    await harness.session.disconnect();
  });

  it('binds no package: the yes ends before it is confirmed at wallet-api', async () => {
    const { harness, records, ended, answer } = await heldSend(preparedSend(SEND_1, [transferLeaf('leaf-p')]));
    records.hold(1);
    answer(true);
    await flush();
    expect(records.held()).toBe(true);
    await harness.reconnect(otherKeys());
    records.release();
    await flush();
    nothingSigned(harness);
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(codeOf(ended.error)).toBe('spark-session-not-running');
    await harness.reconnect(katKeys());
    await harness.session.disconnect();
  });

  it('signs no package: the key ring is checked again directly before the signature', async () => {
    const { harness, records, ended, answer } = await heldSend(preparedSend(SEND_1, [transferLeaf('leaf-p')]));
    // The first read binds the yes; the second is the one right before the signature.
    records.hold(2);
    answer(true);
    await flush();
    expect(records.held()).toBe(true);
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(1);
    await harness.reconnect(otherKeys());
    records.release();
    await flush();
    nothingSigned(harness);
    expect(codeOf(ended.error)).toBe('spark-session-not-running');
    await harness.reconnect(katKeys());
    await harness.session.disconnect();
  });
});

describe('two calls of one request id, both confirmed', () => {
  it('sign one package of the send: the second call ends refused as signed and leaves the first one bound', async () => {
    const harness = await startSession({ session: { sendRecords: createDefaultKeyValueStore() } });
    const { api, signers } = harness;
    const row = preparedSend(SEND_1, [transferLeaf('leaf-p')]);
    api.sparkCreateSend.mockResolvedValue(row);
    api.sparkSignSend.mockResolvedValue({ ...row, status: 'published' });
    let yes!: () => void;
    const both = new Promise<boolean>((resolve) => (yes = () => resolve(true)));
    const confirm = jest.fn(() => both);
    const request = {
      destination: row.destination,
      scanned: row.destination,
      amountSats: 1005,
      clientRequestId: SEND_1.clientRequestId,
    };
    const ends = [harness.session.send(request, confirm), harness.session.send(request, confirm)].map((call) =>
      call.then(
        (result) => ({ result, error: undefined as unknown }),
        (error: unknown) => ({ result: undefined, error }),
      ),
    );
    await flush();
    expect(confirm).toHaveBeenCalledTimes(2);
    yes();
    await flush();
    const [first, second] = await Promise.all(ends);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(api.sparkSignSend).toHaveBeenCalledTimes(1);
    expect([codeOf(first.error), codeOf(second.error)].filter((code) => code !== undefined)).toEqual([
      'spark-send-signed',
    ]);
    expect([first.result, second.result].filter(Boolean)).toHaveLength(1);
    // The send of the package that was signed is neither refused nor unbound: the FROST shares of its refunds are
    // still answered.
    expect(api.sparkRefuseSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });
});

describe('a send another request id marked signed between the yes and the signature', () => {
  it('is refused as signed right before the signature, and keeps its binding', async () => {
    const records = createDefaultKeyValueStore();
    const harness = await startSession({ session: { sendRecords: records } });
    const { api, signers } = harness;
    const row = preparedSend(SEND_1, [transferLeaf('leaf-p')]);
    // While the confirmation of the yes is on its way, a record of another request id of this wallet (another page
    // load) names the send as signed by this device.
    const namespace = `spark-send-records:${Buffer.from(katKeys().sparkIdentity().publicKey).toString('hex')}`;
    api.sparkConfirmSend.mockImplementation(async () => {
      await records.set(namespace, '0193002d-0000-7000-8000-0000000000ff', {
        request: { destination: row.destination, amountSats: 1005 },
        storedAt: Date.now(),
        signedAt: Date.now(),
        sendId: 's-1',
      });
      return row;
    });
    const { ended } = await harness.openSend([row], () => true);
    await flush();
    expect(api.sparkConfirmSend).toHaveBeenCalledTimes(1);
    expect(signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(api.sparkSignSend).not.toHaveBeenCalled();
    expect(codeOf(ended.error)).toBe('spark-send-signed');
    // A send this device signed is never refused at wallet-api: it may complete.
    expect(api.sparkRefuseSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });
});

describe('the passkey confirmation of a send is bound to the destination the device shows', () => {
  /** A gate while wallet-api has the feature off: it sees the send the device would confirm, and asks nothing. */
  const gateOff = () => jest.fn(async (_send: ConfirmableSparkSend) => undefined);

  it('refuses a send whose stored destination is not the destination the device shows, before anything is asked', async () => {
    const gate = gateOff();
    const harness = await startSession({ session: { confirmTransaction: gate as SparkTransactionConfirmer } });
    const last = RECEIVER.address.slice(-1);
    const other = `${RECEIVER.address.slice(0, -1)}${last === 'q' ? 'p' : 'q'}`;
    const row = preparedSend(SEND_1, [transferLeaf('leaf-p')]);
    // The create names what was posted; the send is read with another destination once it is prepared.
    const created = { ...row, status: 'requested', package: null, signContext: null };
    harness.api.sparkCreateSend.mockResolvedValueOnce(created);
    harness.api.sparkSend.mockResolvedValue({ ...row, destination: other });
    const confirm = jest.fn(() => true);
    const ended: { error?: unknown } = {};
    void harness.session
      .send(
        {
          destination: RECEIVER.address,
          scanned: RECEIVER.address,
          amountSats: 1005,
          clientRequestId: SEND_1.clientRequestId,
        },
        confirm,
      )
      .catch((failure: unknown) => (ended.error = failure));
    await flush();
    expect(gate).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(ended.error).toBeInstanceOf(SparkSendMismatchError);
    expect((ended.error as SparkSendMismatchError).mismatch).toBe('destination');
    expect(harness.api.sparkRefuseSend.mock.calls).toEqual([['s-1', { code: 'policy' }, 'tok']]);
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });

  it('binds the confirmation to the destination it shows when the send stores exactly that one', async () => {
    const gate = gateOff();
    const harness = await startSession({ session: { confirmTransaction: gate as SparkTransactionConfirmer } });
    harness.api.sparkCreateSend.mockResolvedValueOnce(preparedSend(SEND_1, [transferLeaf('leaf-p')]));
    const confirm = jest.fn(() => new Promise<boolean>(() => undefined));
    void harness.session
      .send(
        {
          destination: RECEIVER.address,
          scanned: RECEIVER.address,
          amountSats: 1005,
          clientRequestId: SEND_1.clientRequestId,
        },
        confirm,
      )
      .catch(() => undefined);
    await flush();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(gate.mock.calls.map(([send]) => send.destination)).toEqual([RECEIVER.address]);
    await harness.session.disconnect();
  });

  it('binds the confirmation of a send taken up that wallet-api stored without a request id to no request id', async () => {
    const gate = gateOff();
    const harness = await startSession({ session: { confirmTransaction: gate as SparkTransactionConfirmer } });
    const open = { ...preparedSend(SEND_1, [transferLeaf('leaf-p')]), clientRequestId: null };
    harness.api.sparkCreateSend.mockRejectedValueOnce(
      Object.assign(apiError('SparkInvoiceSendOpen', 409), { sendId: SEND_1.id }),
    );
    harness.api.sparkSend.mockResolvedValue(open);
    harness.api.sparkRenewSend.mockResolvedValueOnce(open);
    const confirm = jest.fn(() => new Promise<boolean>(() => undefined));
    const { clientRequestId } = SEND_1;
    void harness.session
      .send({ destination: RECEIVER.address, scanned: RECEIVER.address, amountSats: 1005, clientRequestId }, confirm)
      .catch(() => undefined);
    await flush();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(gate.mock.calls.map(([send]) => [send.id, send.clientRequestId])).toEqual([[SEND_1.id, null]]);
    await harness.session.disconnect();
  });

  it('compares the stored text with what the device shows: an invoice in lower case, a Spark address', () => {
    const invoice = { kind: 'bolt11' as const, invoice: BOLT11_DONATION };
    expect(checkSparkStoredDestination(invoice, BOLT11_DONATION)).toBe(BOLT11_DONATION);
    expect(checkSparkStoredDestination(invoice, BOLT11_DONATION.toUpperCase())).toBe(BOLT11_DONATION.toUpperCase());
    const spark = { kind: 'spark' as const, address: RECEIVER.address, identityPublicKey: RECEIVER.identityPublicKey };
    expect(checkSparkStoredDestination(spark, RECEIVER.address)).toBe(RECEIVER.address);
    for (const stored of [`lightning:${BOLT11_DONATION}`, RECEIVER.address, '', null, undefined, 42]) {
      expect(() => checkSparkStoredDestination(invoice, stored)).toThrow(SparkSendMismatchError);
    }
    expect(() => checkSparkStoredDestination(spark, BOLT11_DONATION)).toThrow(SparkSendMismatchError);
  });
});
