/**
 * A send this device signed a package of is never unbound, refused, renewed or declined from this device, whichever
 * call asks, and its record marked signed is never replaced or downgraded (README "Sending", "One payment, one signed
 * package"). The reproductions: two calls of one request id, the first signs and the second ends in another way; a
 * call that started before the signature writes its record after it; `declineSend` and `renewSend` of a signed send;
 * every path that deletes a record (decline, end of a send, `sends()`) while a call signs it.
 *
 * The tests run the real `SparkDeviceSession`; wallet-api, the SDK's signers and the record store are fakes.
 */
import type { WalletSparkSend } from '@dfx.swiss/core';
import type { SparkSendDecision } from '../../index';
import { createDefaultKeyValueStore } from '../../util/kv-store';
import type { KeyValueStore } from '../../util/kv-store';
import { katKeys, transferLeaf } from './fake-signers';
import { flush, NOW, preparedSend, refundJob, SEND_1, sendJob, startSession, useFakeClock } from './session-harness';

useFakeClock();

const JOB = sendJob('s-1');
const codeOf = (error: unknown) => (error as { code?: string } | undefined)?.code;
const lost = () => Object.assign(new Error('lost'), { statusCode: 0 });
const NAMESPACE = `spark-send-records:${Buffer.from(katKeys().sparkIdentity().publicKey).toString('hex')}`;

type Harness = Awaited<ReturnType<typeof startSession>>;

/** The refund of the signed package: answered only while the send keeps its binding. */
const refund = (harness: Harness) => harness.frost(JOB, refundJob('send', 'leaf-p', { value: 1005 }));

/**
 * A record store whose next `get` (or `keys`) can be held until `release()`, after `skip` such calls pass, and whose
 * `keys` can fail.
 */
function heldStore(inner: KeyValueStore = createDefaultKeyValueStore()) {
  let armed: 'get' | 'keys' | undefined;
  let skipping = 0;
  let failing = false;
  let release: (() => void) | undefined;
  const hold = async (op: 'get' | 'keys') => {
    if (failing && op === 'keys') throw new Error('store down');
    if (armed !== op) return;
    if (skipping > 0) {
      skipping--;
      return;
    }
    armed = undefined;
    await new Promise<void>((resolve) => (release = resolve));
  };
  const store: KeyValueStore = {
    // A held read has read already: its answer is the record as it was before the hold.
    get: async (namespace, key) => {
      const value = await inner.get(namespace, key);
      await hold('get');
      return value as never;
    },
    set: (namespace, key, value) => inner.set(namespace, key, value),
    delete: (namespace, key) => inner.delete(namespace, key),
    clear: (namespace) => inner.clear(namespace),
    keys: async (namespace) => {
      await hold('keys');
      return inner.keys(namespace);
    },
  };
  return {
    store,
    inner,
    holdNext: (op: 'get' | 'keys', skip = 0) => {
      armed = op;
      skipping = skip;
    },
    release: () => release?.(),
    fail: (on: boolean) => (failing = on),
  };
}

/** A call of `send` whose `confirm` answers when the test says so. */
function call(harness: Harness, row: WalletSparkSend) {
  let answer!: (decision: SparkSendDecision) => void;
  const asked = jest.fn(() => new Promise<SparkSendDecision>((resolve) => (answer = resolve)));
  const ended: { error?: unknown; done?: boolean } = {};
  void harness.session
    .send(
      {
        destination: row.destination,
        scanned: row.destination,
        amountSats: 1005,
        clientRequestId: SEND_1.clientRequestId,
      },
      asked,
    )
    .then(
      () => (ended.done = true),
      (error: unknown) => (ended.error = error),
    );
  return { asked, ended, answer: (decision: SparkSendDecision) => answer(decision) };
}

/**
 * Two calls of one request id, both asked; the first says yes and signs (its answer is lost, so it only follows), then
 * the second ends as `second` says.
 */
async function firstSignsThenSecond(second: SparkSendDecision | 'failed', records = heldStore()) {
  const harness = await startSession({ session: { sendRecords: records.store } });
  const { api, signers } = harness;
  const row = preparedSend(SEND_1, [transferLeaf('leaf-p')]);
  api.sparkCreateSend.mockResolvedValue(row);
  api.sparkSignSend.mockRejectedValue(lost());
  api.sparkSend.mockImplementation(() => new Promise(() => undefined));
  api.sparkRenewSend.mockResolvedValue(row);
  const first = call(harness, row);
  const other = call(harness, row);
  await flush();
  expect([first.asked.mock.calls.length, other.asked.mock.calls.length]).toEqual([1, 1]);
  first.answer(true);
  await flush();
  expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
  return { harness, records, first, other, row };
}

describe('two calls of one request id: the first signs, the second ends in another way', () => {
  it.each([
    ['the user declines it', false as SparkSendDecision],
    ['the user asks for a current package', 'renew' as SparkSendDecision],
  ])('neither unbinds, refuses nor renews the signed send when %s', async (_label, decision) => {
    const { harness, other } = await firstSignsThenSecond(decision);
    other.answer(decision);
    await flush();
    expect(other.ended.error).toBeDefined();
    expect(harness.api.sparkRefuseSend).not.toHaveBeenCalled();
    expect(harness.api.sparkRenewSend).not.toHaveBeenCalled();
    // The send keeps its binding: the FROST shares of its refunds are still answered.
    expect(await refund(harness)).toBe('signed');
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('neither unbinds nor refuses it when its records cannot be read at the end of the second call', async () => {
    const records = heldStore();
    const { harness, other } = await firstSignsThenSecond(false, records);
    records.fail(true);
    other.answer(false);
    await flush();
    expect(codeOf(other.ended.error)).toBe('spark-send-declined');
    expect(harness.api.sparkRefuseSend).not.toHaveBeenCalled();
    records.fail(false);
    expect(await refund(harness)).toBe('signed');
    await harness.session.disconnect();
  });

  it('refuses no send at the end of a call while the records that could name it signed cannot be read', async () => {
    const records = heldStore();
    const harness = await startSession({ session: { sendRecords: records.store } });
    const row = preparedSend(SEND_1, [transferLeaf('leaf-p')]);
    harness.api.sparkCreateSend.mockResolvedValue(row);
    const only = call(harness, row);
    await flush();
    records.fail(true);
    only.answer(false);
    await flush();
    // The call ends with its own error; the send is left to expire at wallet-api instead of being refused.
    expect(codeOf(only.ended.error)).toBe('spark-send-declined');
    expect(harness.api.sparkRefuseSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('does not unbind it when a read of the second call answers it failed', async () => {
    const harness = await startSession({ session: { sendRecords: createDefaultKeyValueStore() } });
    const { api } = harness;
    const row = preparedSend(SEND_1, [transferLeaf('leaf-p')]);
    // The second call is created while the send is still being prepared, and reads it until it is not.
    api.sparkCreateSend
      .mockResolvedValueOnce(row)
      .mockResolvedValueOnce({ ...row, status: 'requested', package: null });
    api.sparkSignSend.mockRejectedValue(lost());
    const reads: ((answer: WalletSparkSend) => void)[] = [];
    api.sparkSend.mockImplementation(() => new Promise((resolve) => reads.push(resolve)));
    const first = call(harness, row);
    await flush();
    const other = call(harness, row);
    await flush();
    first.answer(true);
    await flush();
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    // The second call reads since it was created; the first follows only since its signature.
    expect(reads.length).toBe(2);
    reads[0]({ ...row, status: 'failed', errorCode: 'x' });
    await flush();
    expect(other.ended.done).toBe(true);
    expect(api.sparkRefuseSend).not.toHaveBeenCalled();
    expect(await refund(harness)).toBe('signed');
    await harness.session.disconnect();
  });
});

describe('the record of a signed send', () => {
  it('is never replaced by a call of the same request id that started before the signature', async () => {
    const records = heldStore();
    const harness = await startSession({ session: { sendRecords: records.store } });
    const { api } = harness;
    const row = preparedSend(SEND_1, [transferLeaf('leaf-p')]);
    api.sparkCreateSend.mockResolvedValue(row);
    api.sparkSignSend.mockRejectedValue(lost());
    api.sparkSend.mockImplementation(() => new Promise(() => undefined));
    const first = call(harness, row);
    await flush();
    // The second call reads the record before the first signs (not signed yet), and is held right there.
    records.holdNext('get');
    const other = call(harness, row);
    await flush();
    first.answer(true);
    await flush();
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(await records.inner.get(NAMESPACE, SEND_1.clientRequestId)).toMatchObject({ sendId: 's-1' });
    records.release();
    await flush();
    // The second call ends as signed, and the record stays marked signed: after a reload it is listed as signed.
    expect(codeOf(other.ended.error)).toBe('spark-send-signed');
    const record = await records.inner.get<{ signedAt?: number; sendId?: string }>(NAMESPACE, SEND_1.clientRequestId);
    expect(record?.signedAt).toEqual(expect.any(Number));
    expect(record?.sendId).toBe('s-1');
    expect(api.sparkCreateSend).toHaveBeenCalledTimes(1);
    expect(api.sparkRefuseSend).not.toHaveBeenCalled();
    await harness.session.disconnect();

    const reloaded = await startSession({ session: { sendRecords: records.store } });
    reloaded.api.sparkSends.mockResolvedValue({ sends: [row] });
    const listed = await reloaded.session.sends();
    expect(listed.sends[0]).toMatchObject({ id: 's-1', clientRequestId: null, deviceSigned: true });
    await reloaded.session.disconnect();
  });

  it('is never replaced by a call whose own re-read before its write saw the record unsigned', async () => {
    const records = heldStore();
    const harness = await startSession({ session: { sendRecords: records.store } });
    const { api } = harness;
    const row = preparedSend(SEND_1, [transferLeaf('leaf-p')]);
    api.sparkCreateSend.mockResolvedValue(row);
    api.sparkSignSend.mockRejectedValue(lost());
    api.sparkSend.mockImplementation(() => new Promise(() => undefined));
    const first = call(harness, row);
    await flush();
    // The second call passes its first read (`send` refuses a signed request) and is held in the read its record
    // write makes right before the write: it has read the record unsigned.
    records.holdNext('get', 1);
    const other = call(harness, row);
    await flush();
    first.answer(true);
    await flush();
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(await records.inner.get(NAMESPACE, SEND_1.clientRequestId)).toMatchObject({ sendId: 's-1' });
    records.release();
    await flush();
    expect(codeOf(other.ended.error)).toBe('spark-send-signed');
    const record = await records.inner.get<{ signedAt?: number; sendId?: string }>(NAMESPACE, SEND_1.clientRequestId);
    expect(record?.signedAt).toEqual(expect.any(Number));
    expect(record?.sendId).toBe('s-1');
    expect(api.sparkCreateSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();

    // After a reload the send is listed as signed by this device, so it is never taken up and signed again.
    const reloaded = await startSession({ session: { sendRecords: records.store } });
    reloaded.api.sparkSends.mockResolvedValue({ sends: [row] });
    expect((await reloaded.session.sends()).sends[0]).toMatchObject({ clientRequestId: null, deviceSigned: true });
    await reloaded.session.disconnect();
  });
});

describe('declineSend and renewSend of a signed send', () => {
  async function signed() {
    const records = heldStore();
    const harness = await startSession({ session: { sendRecords: records.store } });
    const row = preparedSend(SEND_1, [transferLeaf('leaf-p')]);
    harness.api.sparkCreateSend.mockResolvedValue(row);
    harness.api.sparkSignSend.mockRejectedValue(lost());
    harness.api.sparkSend.mockImplementation(() => new Promise(() => undefined));
    harness.api.sparkRefuseSend.mockResolvedValue({ ...row, status: 'refused' });
    harness.api.sparkRenewSend.mockResolvedValue(row);
    const first = call(harness, row);
    await flush();
    first.answer(true);
    await flush();
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    return { harness, records, row };
  }

  it('refuses to decline it in this session: nothing is refused, unbound or forgotten', async () => {
    const { harness, records } = await signed();
    const error = await harness.session.declineSend('s-1').catch((failure: unknown) => failure);
    expect(codeOf(error)).toBe('spark-send-signed');
    expect(harness.api.sparkRefuseSend).not.toHaveBeenCalled();
    expect(await refund(harness)).toBe('signed');
    expect(await records.inner.get(NAMESPACE, SEND_1.clientRequestId)).toMatchObject({ sendId: 's-1' });
    await harness.session.disconnect();
  });

  it('refuses to renew it in this session', async () => {
    const { harness } = await signed();
    const error = await harness.session.renewSend('s-1').catch((failure: unknown) => failure);
    expect(codeOf(error)).toBe('spark-send-signed');
    expect(harness.api.sparkRenewSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('refuses both after a reload, by the record of the send', async () => {
    const { harness, records } = await signed();
    await harness.session.disconnect();
    const reloaded = await startSession({ session: { sendRecords: records.store } });
    for (const run of [() => reloaded.session.declineSend('s-1'), () => reloaded.session.renewSend('s-1')]) {
      expect(codeOf(await run().catch((failure: unknown) => failure))).toBe('spark-send-signed');
    }
    expect(reloaded.api.sparkRefuseSend).not.toHaveBeenCalled();
    expect(reloaded.api.sparkRenewSend).not.toHaveBeenCalled();
    expect(await records.inner.get(NAMESPACE, SEND_1.clientRequestId)).toMatchObject({ sendId: 's-1' });
    await reloaded.session.disconnect();
  });

  it('keeps a record marked signed when another send of its request id is declined', async () => {
    const records = heldStore();
    // The request id signed send s-9 (taken over from another request id); wallet-api lists s-1 under it.
    await records.inner.set(NAMESPACE, SEND_1.clientRequestId, {
      request: { destination: 'x', amountSats: 1 },
      storedAt: Date.now(),
      signedAt: Date.now(),
      sendId: 's-9',
    });
    const harness = await startSession({ session: { sendRecords: records.store } });
    const row = preparedSend(SEND_1, [transferLeaf('leaf-p')]);
    harness.api.sparkRefuseSend.mockResolvedValue({ ...row, status: 'refused' });
    await harness.session.declineSend('s-1');
    expect(harness.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
    expect(await records.inner.get(NAMESPACE, SEND_1.clientRequestId)).toMatchObject({ sendId: 's-9' });
    await harness.session.disconnect();
  });
});

/**
 * Every path that deletes a record judges the record as it is right before the delete, and keeps it while a call of
 * this session is signing it: the decline, the end of a send (`readSend` and the other callers of `settled`), the
 * final rows and the clean-up of `sends()`.
 */
describe('a record that is signed while a path that deletes records runs', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const SIGNED_ELSEWHERE = { request: { destination: 'x', amountSats: 1 }, signedAt: NOW, sendId: 's-9' };

  async function session(records = heldStore()) {
    const harness = await startSession({ session: { sendRecords: records.store } });
    const row = preparedSend(SEND_1, [transferLeaf('leaf-p')]);
    harness.api.sparkCreateSend.mockResolvedValue(row);
    harness.api.sparkSignSend.mockRejectedValue(lost());
    harness.api.sparkSend.mockImplementation(() => new Promise(() => undefined));
    return { harness, records, row };
  }

  const stored = (records: ReturnType<typeof heldStore>) =>
    records.inner.get<{ signedAt?: number; sendId?: string }>(NAMESPACE, SEND_1.clientRequestId);

  it('keeps it when a call signs it between the read and the delete of a decline', async () => {
    const { harness, records, row } = await session();
    let refuse!: (send: WalletSparkSend) => void;
    harness.api.sparkRefuseSend.mockImplementation(() => new Promise((resolve) => (refuse = resolve)));
    const first = call(harness, row);
    await flush();
    // wallet-api answers the decline of s-9 with the request id of the send the call is about to sign.
    const declined = harness.session.declineSend('s-9');
    await flush();
    records.holdNext('get');
    refuse({ ...row, id: 's-9', status: 'refused' });
    await flush();
    first.answer(true);
    await flush();
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    records.release();
    await declined;
    expect(await stored(records)).toMatchObject({ signedAt: expect.any(Number), sendId: 's-1' });
    await harness.session.disconnect();
  });

  it('keeps it when another send of its request id ends (readSend)', async () => {
    const records = heldStore();
    await records.inner.set(NAMESPACE, SEND_1.clientRequestId, { ...SIGNED_ELSEWHERE, storedAt: NOW });
    const { harness, row } = await session(records);
    harness.api.sparkSend.mockResolvedValue({ ...row, status: 'refused' });
    expect((await harness.session.readSend('s-1')).final).toBe(true);
    expect(await stored(records)).toMatchObject({ sendId: 's-9' });
    await harness.session.disconnect();
  });

  it('keeps it when a call signs it while another send of its request id is read to its end', async () => {
    const { harness, records, row } = await session();
    let answer!: (send: WalletSparkSend) => void;
    harness.api.sparkSend.mockImplementation((id: string) =>
      id === 's-2' ? new Promise((resolve) => (answer = resolve)) : new Promise(() => undefined),
    );
    const first = call(harness, row);
    await flush();
    const read = harness.session.readSend('s-2');
    await flush();
    first.answer(true);
    await flush();
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    answer({ ...row, id: 's-2', status: 'refused' });
    expect((await read).final).toBe(true);
    expect(await stored(records)).toMatchObject({ signedAt: expect.any(Number), sendId: 's-1' });
    await harness.session.disconnect();
  });

  it('keeps it when sends() lists another send of its request id as final', async () => {
    const records = heldStore();
    await records.inner.set(NAMESPACE, SEND_1.clientRequestId, { ...SIGNED_ELSEWHERE, storedAt: NOW });
    const { harness, row } = await session(records);
    harness.api.sparkSends.mockResolvedValue({ sends: [{ ...row, status: 'refused' }] });
    await harness.session.sends();
    expect(await stored(records)).toMatchObject({ sendId: 's-9' });
    await harness.session.disconnect();
  });

  it.each([
    ['an unsigned record older than a day of a send wallet-api does not list', 2 * DAY, false],
    ['a record older than a week of a listed send', 8 * DAY, true],
  ])('keeps it when the clean-up of sends() read %s before a call took it up and signed it', async (_l, age, list) => {
    const records = heldStore();
    const { harness, row } = await session(records);
    await records.inner.set(NAMESPACE, SEND_1.clientRequestId, {
      request: { destination: row.destination, amountSats: 1005 },
      storedAt: NOW - age,
    });
    harness.api.sparkSends.mockResolvedValue({ sends: list ? [row] : [] });
    // sends() reads the old record and is held right there; a call takes the request up and signs it meanwhile.
    records.holdNext('get');
    const listing = harness.session.sends();
    await flush();
    const first = call(harness, row);
    await flush();
    first.answer(true);
    await flush();
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    records.release();
    const listed = await listing;
    expect(await stored(records)).toMatchObject({ signedAt: expect.any(Number), sendId: 's-1' });
    if (list) expect(listed.sends[0]).toMatchObject({ clientRequestId: null, deviceSigned: true });
    await harness.session.disconnect();
  });
});
