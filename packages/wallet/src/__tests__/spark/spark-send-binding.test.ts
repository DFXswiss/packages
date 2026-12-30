/**
 * Every send is bound to an input this device holds (README "Scanned destination", resume): the scanned or typed text,
 * a lookup with its scanned text, an invoice the device fetched itself, or, for a send taken up again, the record the
 * device stored when the user started it. wallet-api is the party under suspicion: it lists the sends and their
 * destination and amount; the session, its records and its checks are the real ones.
 */
import { sparkSendRequestOfSend, sparkSendResume, type WalletSparkSend } from '@dfx.swiss/core';
import fixture from '../fixtures/derivation-v1.json';
import {
  SPARK_SEND_CREATE_ATTEMPTS,
  SPARK_SEND_RECORD_KEEP_MS,
  SPARK_SEND_RECORD_MAX_MS,
  SparkSendSignedError,
  SparkSendUnboundError,
  checkSparkScannedSend,
  forgetSparkSendRecords,
  type SparkSendRequest,
} from '../../index';
import { KeyRing } from '../../derivation/keyring';
import { mnemonicFromPrfV1, PRF_OUTPUT_BYTES } from '../../derivation/v1';
import { bytesToHex } from '../../util/bytes';
import { createDefaultKeyValueStore, type KeyValueStore } from '../../util/kv-store';
import { apiError, fakeLoader, fakeModule, fakeSigners, katKeys, transferLeaf } from './fake-signers';
import { BOLT11_250K } from './bolt11-vectors';
import { lnurlInvoice, lnurlLookup, LINK, LOOKUP_ID, METADATA, SATS } from './lnurl-vectors';
import {
  flush,
  NOW,
  otherKeys,
  preparedSend,
  RECEIVER,
  SEND_1,
  SEND_2,
  startSession,
  useFakeClock,
} from './session-harness';

useFakeClock();

const ATTACKER = fixture.vectors[0].spark.address;
const RECEIVER_ADDRESS = RECEIVER.address;
const NAMESPACE = `spark-send-records:${bytesToHex(katKeys().sparkIdentity().publicKey)}`;
const ID = SEND_1.clientRequestId as string;

async function session(records: KeyValueStore | null = createDefaultKeyValueStore()) {
  const harness = await startSession({
    session: { lnurlDirectCheck: { get: jest.fn() }, ...(records ? { sendRecords: records } : {}) },
  });
  harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
  return harness;
}

/** A send runs until it fails or waits for wallet-api; answers its error. */
async function run(harness: Awaited<ReturnType<typeof session>>, request: Record<string, unknown>) {
  const state: { error?: unknown } = {};
  const confirm = jest.fn(() => true);
  void harness.session.send(request, confirm).catch((error: unknown) => (state.error = error));
  await flush();
  return { state, confirm };
}

const codeOf = (error: unknown) => (error as { code?: string } | undefined)?.code;

/** A send wallet-api lists as prepared, to `destination`, with the request id of the user's payment. */
function listed(destination: string, amountSats: number, change: Partial<WalletSparkSend> = {}): WalletSparkSend {
  return {
    ...preparedSend({ ...SEND_1, address: destination }, [transferLeaf('leaf-p')]),
    destination,
    amountSats,
    ...change,
  };
}

describe('a send taken up again is bound to what this device stored, never to the row wallet-api lists (R1)', () => {
  // The reviewer's reproduction. Red on 1ef99278: the session took the row's destination and signed to it.
  it('refuses a send wallet-api lists that this device never started: nothing is created or signed', async () => {
    const harness = await session();
    const row = listed(ATTACKER, 250_000);
    harness.api.sparkSends.mockResolvedValue({ sends: [row] });
    harness.api.sparkCreateSend.mockResolvedValue(row);

    const [shown] = (await harness.session.sends()).sends;
    expect(sparkSendResume(shown)).toBe('declineOnly');
    // Even a request built from the row (a caller that kept the request id) is refused.
    const { state, confirm } = await run(harness, { destination: ATTACKER, amountSats: 250_000, clientRequestId: ID });
    expect(state.error).toBeInstanceOf(SparkSendUnboundError);
    expect(codeOf(state.error)).toBe('spark-send-unbound');
    expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it("pays the stored destination and amount when wallet-api rewrites the row of the user's payment", async () => {
    const records = createDefaultKeyValueStore();
    await records.set(NAMESPACE, ID, {
      request: { destination: RECEIVER_ADDRESS, scanned: RECEIVER_ADDRESS, amountSats: 1005 },
      storedAt: NOW,
    });
    const harness = await session(records);
    const rewritten = listed(ATTACKER, 250_000);
    harness.api.sparkSends.mockResolvedValue({ sends: [rewritten] });
    harness.api.sparkCreateSend.mockResolvedValue(rewritten);

    const [shown] = (await harness.session.sends()).sends;
    expect(sparkSendResume(shown)).toBe('takeUp');
    const { state } = await run(harness, sparkSendRequestOfSend(shown) as Record<string, unknown>);
    // wallet-api is asked for the stored payment, not the listed one...
    expect(harness.api.sparkCreateSend).toHaveBeenCalledWith(
      { destination: RECEIVER_ADDRESS, amountSats: 1005, clientRequestId: ID },
      'tok',
    );
    // ...and a package to another receiver is not signed.
    expect(codeOf(state.error)).toBe('spark-send-mismatch');
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('takes the stored payment up again and signs it when wallet-api answers it honestly', async () => {
    const records = createDefaultKeyValueStore();
    await records.set(NAMESPACE, ID, {
      request: { destination: RECEIVER_ADDRESS, scanned: RECEIVER_ADDRESS, amountSats: 1005 },
      storedAt: NOW,
    });
    const harness = await session(records);
    harness.api.sparkCreateSend.mockResolvedValue(listed(RECEIVER_ADDRESS, 1005));
    const { state, confirm } = await run(harness, { clientRequestId: ID });
    expect(state.error).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('keeps the records of a wallet apart: another key ring holds none of them', async () => {
    const records = createDefaultKeyValueStore();
    await records.set(NAMESPACE, ID, {
      request: { destination: RECEIVER_ADDRESS, scanned: RECEIVER_ADDRESS, amountSats: 1005 },
      storedAt: NOW,
    });
    const harness = await session(records);
    await harness.session.connect(otherKeys());
    await flush();
    const { state } = await run(harness, { clientRequestId: ID });
    expect(codeOf(state.error)).toBe('spark-send-unbound');
    await harness.session.disconnect();
  });

  it('stores nothing and takes nothing up without a storage of the device', async () => {
    const harness = await session(null);
    harness.api.sparkCreateSend.mockResolvedValue(listed(RECEIVER_ADDRESS, 1005));
    await run(harness, {
      destination: RECEIVER_ADDRESS,
      scanned: RECEIVER_ADDRESS,
      amountSats: 1005,
      clientRequestId: ID,
    });
    expect(harness.api.sparkCreateSend).toHaveBeenCalledTimes(1);
    harness.api.sparkSends.mockResolvedValue({ sends: [listed(RECEIVER_ADDRESS, 1005)] });
    expect(sparkSendResume((await harness.session.sends()).sends[0])).toBe('declineOnly');
    // In this page load the session still knows that it signed a package of it (A1).
    const { state } = await run(harness, { clientRequestId: ID });
    expect(codeOf(state.error)).toBe('spark-send-signed');
    // After a reload (a new session) nothing is stored: the send is not bound.
    const reloaded = await session(null);
    const again = await run(reloaded, { clientRequestId: ID });
    expect(codeOf(again.state.error)).toBe('spark-send-unbound');
    await harness.session.disconnect();
    await reloaded.session.disconnect();
  });

  it('refuses a send without a request id and without anything the device holds', async () => {
    const harness = await session();
    const { state } = await run(harness, { destination: RECEIVER_ADDRESS, amountSats: 1005 });
    expect(codeOf(state.error)).toBe('spark-send-unbound');
    await harness.session.disconnect();
  });

  it('takes a lookup up again with its stored lookup and scanned text, never as a plain invoice', async () => {
    const records = createDefaultKeyValueStore();
    await records.set(NAMESPACE, ID, { request: { lookupId: LOOKUP_ID, scanned: LINK }, storedAt: NOW });
    const harness = await session(records);
    harness.api.lnurlLookup.mockResolvedValue(lnurlLookup());
    harness.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    await run(harness, { destination: lnurlInvoice(), clientRequestId: ID });
    expect(harness.api.lnurlLookup).toHaveBeenCalledWith(LOOKUP_ID, {}, 'tok');
    expect(harness.api.sparkCreateSend).toHaveBeenCalledWith({ lookupId: LOOKUP_ID, clientRequestId: ID }, 'tok');
    await harness.session.disconnect();
  });

  it('takes an invoice the device fetched itself up again with the stored invoice, checked again', async () => {
    const records = createDefaultKeyValueStore();
    const fetched = {
      kind: 'lightningAddress',
      address: 'alice@pay.example.com',
      link: 'https://pay.example.com/.well-known/lnurlp/alice',
      host: 'pay.example.com',
      metadata: METADATA,
      bolt11: lnurlInvoice(),
      amountSats: SATS,
    };
    await records.set(NAMESPACE, ID, { request: { lnurlInvoice: fetched }, storedAt: NOW });
    const harness = await session(records);
    harness.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    await run(harness, { destination: BOLT11_250K, clientRequestId: ID });
    expect(harness.api.sparkCreateSend).toHaveBeenCalledWith(
      { destination: lnurlInvoice(), clientRequestId: ID },
      'tok',
    );
    await harness.session.disconnect();
  });
});

describe('a send that pays the deposit of a swap through DFX', () => {
  const SWAP = { orderUid: 'Q1A2B3', targetAssetId: 'Bitcoin:BTC', targetAmount: '0.00001' };
  const PAYMENT = { destination: RECEIVER_ADDRESS, scanned: RECEIVER_ADDRESS, clientRequestId: ID };
  const PRF_MNEMONIC = mnemonicFromPrfV1(new Uint8Array(PRF_OUTPUT_BYTES).fill(7));

  // CONTRIBUTING.md, "Password wallets are equal to PRF wallets", point 5: run with a PRF ring and a password ring.
  it.each([
    ['a PRF session', () => KeyRing.fromMnemonic(PRF_MNEMONIC, { bitcoinNetwork: 'mainnet' })],
    ['a password session', katKeys],
  ])('names the swap when it is created and when it is taken up again, with %s', async (_session, ring) => {
    const sendRecords = createDefaultKeyValueStore();
    /** What a session of this wallet posts for `request`; each one starts anew, as after a reload. */
    const posted = async (request: Record<string, unknown>) => {
      const keys = ring();
      const loader = fakeLoader(fakeModule(fakeSigners(bytesToHex(keys.sparkIdentity().publicKey))));
      const harness = await startSession({ keys, session: { loader, sendRecords } });
      harness.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
      await run(harness, request);
      await harness.session.disconnect();
      return harness.api.sparkCreateSend.mock.calls;
    };
    const body = { destination: RECEIVER_ADDRESS, amountSats: 1005, clientRequestId: ID, swap: SWAP };
    expect(await posted({ ...PAYMENT, amountSats: 1005, swap: SWAP })).toEqual([[body, 'tok']]);

    // From wallet-api's list the send runs as the record of this device, its swap included.
    const row = listed(RECEIVER_ADDRESS, 1005, { dfxSwap: { ...SWAP, orderUid: 'another' } });
    expect(await posted(sparkSendRequestOfSend(row) as Record<string, unknown>)).toEqual([[body, 'tok']]);
  });

  it('names the swap with an amount in fiat, and none for an ordinary send', async () => {
    const harness = await session();
    harness.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    const amountFiat = { amount: '10.50', currency: 'chf' };
    await run(harness, { ...PAYMENT, amountFiat, swap: SWAP });
    await run(harness, { ...PAYMENT, amountFiat, clientRequestId: SEND_2.clientRequestId });
    expect(harness.api.sparkCreateSend.mock.calls.map(([body]) => body)).toStrictEqual([
      { destination: RECEIVER_ADDRESS, amountFiat, clientRequestId: ID, swap: SWAP },
      { destination: RECEIVER_ADDRESS, amountFiat, clientRequestId: SEND_2.clientRequestId },
    ]);
    await harness.session.disconnect();
  });

  it('names the swap next to a lookup', async () => {
    const records = createDefaultKeyValueStore();
    await records.set(NAMESPACE, ID, { request: { lookupId: LOOKUP_ID, scanned: LINK, swap: SWAP }, storedAt: NOW });
    const harness = await session(records);
    harness.api.lnurlLookup.mockResolvedValue(lnurlLookup());
    harness.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    await run(harness, { clientRequestId: ID });
    expect(harness.api.sparkCreateSend).toHaveBeenCalledWith(
      { lookupId: LOOKUP_ID, clientRequestId: ID, swap: SWAP },
      'tok',
    );
    await harness.session.disconnect();
  });

  it.each([
    [400, 'SwapInvalid'],
    [403, 'WalletFeatureDisabled'],
  ])('ends with the refusal of wallet-api (%i %s): nothing is asked or signed', async (status, code) => {
    const harness = await session();
    harness.api.sparkCreateSend.mockRejectedValue(apiError(code, status));
    const { state, confirm } = await run(harness, { ...PAYMENT, amountSats: 1005, swap: SWAP });
    expect(state.error).toMatchObject({ code, statusCode: status });
    expect(harness.api.sparkCreateSend).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  const OTHER_SWAPS: [label: string, swap: typeof SWAP | undefined, dfxSwap: typeof SWAP | null | undefined][] = [
    ['names no swap', SWAP, null],
    ['has no field for one', SWAP, undefined],
    ['pays another order', SWAP, { ...SWAP, orderUid: 'another' }],
    ['pays another target', SWAP, { ...SWAP, targetAssetId: 'Ethereum:ETH' }],
    ['pays another estimate', SWAP, { ...SWAP, targetAmount: '0.00002' }],
    ['pays a swap, unlike the payment', undefined, SWAP],
  ];
  const invoiceOpen = () => Object.assign(apiError('SparkInvoiceSendOpen', 409), { sendId: 's-1' });

  it.each(OTHER_SWAPS)('takes up no open send that %s', async (_label, swap, dfxSwap) => {
    const harness = await session();
    harness.api.sparkCreateSend.mockRejectedValue(invoiceOpen());
    harness.api.sparkSend.mockResolvedValue(listed(RECEIVER_ADDRESS, 1005, { dfxSwap }));
    const request = { ...PAYMENT, amountSats: 1005, clientRequestId: SEND_2.clientRequestId, swap };
    const { state, confirm } = await run(harness, request);
    expect(state.error).toMatchObject({ code: 'SparkInvoiceSendOpen', sendId: 's-1' });
    expect(harness.api.sparkRenewSend).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSend).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('takes up the open send of the same swap', async () => {
    const harness = await session();
    const open = listed(RECEIVER_ADDRESS, 1005, { dfxSwap: { ...SWAP } });
    harness.api.sparkCreateSend.mockRejectedValue(invoiceOpen());
    harness.api.sparkSend.mockResolvedValue(open);
    harness.api.sparkRenewSend.mockResolvedValue(open);
    const request = { ...PAYMENT, amountSats: 1005, clientRequestId: SEND_2.clientRequestId, swap: SWAP };
    const { state, confirm } = await run(harness, request);
    expect(state.error).toBeUndefined();
    expect(harness.api.sparkRenewSend).toHaveBeenCalledWith('s-1', 'tok');
    expect(confirm).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it.each(OTHER_SWAPS)('works on no created send that %s', async (_label, swap, dfxSwap) => {
    const harness = await session();
    harness.api.sparkCreateSend.mockResolvedValue(listed(RECEIVER_ADDRESS, 1005, { dfxSwap }));
    const { state, confirm } = await run(harness, { ...PAYMENT, amountSats: 1005, swap });
    expect(codeOf(state.error)).toBe('spark-send-mismatch');
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  // While `dfxSwap` is off wallet-api leaves the field out of every row, also of a send that was made for a swap.
  const BOUND = { destination: RECEIVER_ADDRESS, scanned: RECEIVER_ADDRESS, amountSats: 1005 };
  const ORDINARY = { ...PAYMENT, amountSats: 1005, clientRequestId: SEND_2.clientRequestId };

  it.each([
    ['names no swap', ID],
    ['names no swap, its request id in upper case', ID.toUpperCase()],
  ])('takes up an open send without the field when the record of this device %s', async (_label, id) => {
    const records = createDefaultKeyValueStore();
    await records.set(NAMESPACE, id, { request: BOUND, storedAt: NOW });
    const harness = await session(records);
    const open = listed(RECEIVER_ADDRESS, 1005, { dfxSwap: undefined });
    harness.api.sparkCreateSend.mockRejectedValue(invoiceOpen());
    harness.api.sparkSend.mockResolvedValue(open);
    harness.api.sparkRenewSend.mockResolvedValue(open);
    const { state, confirm } = await run(harness, ORDINARY);
    expect(state.error).toBeUndefined();
    expect(harness.api.sparkRenewSend).toHaveBeenCalledWith('s-1', 'tok');
    expect(confirm).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it.each([
    ['the record of this device names a swap', { ...BOUND, swap: SWAP }],
    ['this device holds no record of it', undefined],
  ])('takes up no open send without the field when %s', async (_label, bound) => {
    const records = createDefaultKeyValueStore();
    if (bound) await records.set(NAMESPACE, ID, { request: bound, storedAt: NOW });
    const harness = await session(records);
    harness.api.sparkCreateSend.mockRejectedValue(invoiceOpen());
    harness.api.sparkSend.mockResolvedValue(listed(RECEIVER_ADDRESS, 1005, { dfxSwap: undefined }));
    const { state, confirm } = await run(harness, ORDINARY);
    expect(state.error).toMatchObject({ code: 'SparkInvoiceSendOpen', sendId: 's-1' });
    expect(harness.api.sparkRenewSend).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSend).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('makes an ordinary payment while wallet-api leaves the field out', async () => {
    const harness = await session();
    harness.api.sparkCreateSend.mockResolvedValue(listed(RECEIVER_ADDRESS, 1005, { dfxSwap: undefined }));
    const { state, confirm } = await run(harness, { ...PAYMENT, amountSats: 1005 });
    expect(state.error).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('never runs the request id of a swap as an ordinary payment, and keeps its record', async () => {
    const records = createDefaultKeyValueStore();
    const record = { request: { ...BOUND, swap: SWAP }, storedAt: NOW };
    await records.set(NAMESPACE, ID, record);
    const harness = await session(records);
    // With the feature off wallet-api would answer the send of the swap for it.
    harness.api.sparkCreateSend.mockResolvedValue(listed(RECEIVER_ADDRESS, 1005, { dfxSwap: undefined }));
    const { state, confirm } = await run(harness, { ...PAYMENT, amountSats: 1005 });
    expect(state.error).toMatchObject({ code: 'spark-send-mismatch', mismatch: 'send' });
    expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(await records.get(NAMESPACE, ID)).toEqual(record);
    await harness.session.disconnect();
  });

  const UPPER = ID.toUpperCase();
  it.each<[label: string, id: string, stored: typeof SWAP | undefined, swap: typeof SWAP | undefined]>([
    ['without its swap, in upper case', UPPER, SWAP, undefined],
    ['with an added swap', ID, undefined, SWAP],
    ['with an added swap, in upper case', UPPER, undefined, SWAP],
    ['with another swap', ID, SWAP, { ...SWAP, orderUid: 'another' }],
    ['with another swap, in upper case', UPPER, SWAP, { ...SWAP, targetAmount: '0.00002' }],
  ])('refuses a request id named again %s, and keeps its record', async (_label, clientRequestId, stored, swap) => {
    const records = createDefaultKeyValueStore();
    const record = { request: { ...BOUND, ...(stored ? { swap: stored } : {}) }, storedAt: NOW };
    await records.set(NAMESPACE, ID, record);
    const harness = await session(records);
    const { state, confirm } = await run(harness, { ...PAYMENT, amountSats: 1005, clientRequestId, swap });
    expect(state.error).toMatchObject({ code: 'spark-send-mismatch', mismatch: 'send' });
    expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(await records.keys(NAMESPACE)).toEqual([ID]);
    expect(await records.get(NAMESPACE, ID)).toEqual(record);
    await harness.session.disconnect();
  });

  it('runs a request id named again in upper case with the same swap', async () => {
    const records = createDefaultKeyValueStore();
    await records.set(NAMESPACE, ID, { request: { ...BOUND, swap: SWAP }, storedAt: NOW });
    const harness = await session(records);
    harness.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    await run(harness, { ...PAYMENT, amountSats: 1005, clientRequestId: UPPER, swap: SWAP });
    const body = { destination: RECEIVER_ADDRESS, amountSats: 1005, clientRequestId: UPPER, swap: SWAP };
    expect(harness.api.sparkCreateSend.mock.calls).toStrictEqual([[body, 'tok']]);
    await harness.session.disconnect();
  });

  it('continues an ordinary payment without a swap after a retry with one was refused', async () => {
    const records = createDefaultKeyValueStore();
    const body = { destination: RECEIVER_ADDRESS, amountSats: 1005, clientRequestId: ID };
    /** Runs `request` in a session of its own, as after a reload; answers its error and what it posted. */
    const attempt = async (request: Record<string, unknown>) => {
      const harness = await session(records);
      harness.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
      const { state } = await run(harness, request);
      await harness.session.disconnect();
      return { error: state.error, posted: harness.api.sparkCreateSend.mock.calls };
    };
    const ordinary = { ...PAYMENT, amountSats: 1005 };
    expect((await attempt(ordinary)).posted).toStrictEqual([[body, 'tok']]);
    const refused = await attempt({ ...ordinary, swap: SWAP });
    expect(codeOf(refused.error)).toBe('spark-send-mismatch');
    expect(refused.posted).toEqual([]);
    expect((await attempt(ordinary)).posted).toStrictEqual([[body, 'tok']]);
    expect((await attempt({ clientRequestId: ID })).posted).toStrictEqual([[body, 'tok']]);
    expect(await records.get(NAMESPACE, ID)).toEqual({ request: BOUND, storedAt: expect.any(Number) });
  });

  // An expired send no longer holds the invoice at wallet-api, so another payment of it can be created.
  it('posts again when the open send of another swap reads expired', async () => {
    const harness = await session();
    const own = { id: 's-2', clientRequestId: SEND_2.clientRequestId, dfxSwap: SWAP };
    harness.api.sparkCreateSend
      .mockRejectedValueOnce(invoiceOpen())
      .mockResolvedValue(listed(RECEIVER_ADDRESS, 1005, own));
    harness.api.sparkSend.mockResolvedValue(listed(RECEIVER_ADDRESS, 1005, { status: 'expired' }));
    const { state, confirm } = await run(harness, { ...ORDINARY, swap: SWAP });
    expect(state.error).toBeUndefined();
    expect(harness.api.sparkCreateSend).toHaveBeenCalledTimes(2);
    expect(harness.api.sparkRenewSend).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('ends with the refusal when the expired send of another swap is named every time', async () => {
    const harness = await session();
    harness.api.sparkCreateSend.mockRejectedValue(invoiceOpen());
    harness.api.sparkSend.mockResolvedValue(listed(RECEIVER_ADDRESS, 1005, { status: 'expired' }));
    const { state } = await run(harness, { ...ORDINARY, swap: SWAP });
    expect(state.error).toMatchObject({ code: 'SparkInvoiceSendOpen', sendId: 's-1' });
    expect(harness.api.sparkCreateSend).toHaveBeenCalledTimes(SPARK_SEND_CREATE_ATTEMPTS);
    expect(harness.api.sparkRenewSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('marks an ordinary payment signed without a swap the caller adds while the user is asked', async () => {
    const records = createDefaultKeyValueStore();
    const harness = await session(records);
    harness.api.sparkCreateSend.mockResolvedValue(listed(RECEIVER_ADDRESS, 1005));
    const request: SparkSendRequest = { ...PAYMENT, amountSats: 1005 };
    const confirm = jest.fn(() => {
      request.swap = SWAP;
      return true;
    });
    void harness.session.send(request, confirm).catch(() => undefined);
    await flush();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(await records.get(NAMESPACE, ID)).toEqual({
      request: BOUND,
      storedAt: expect.any(Number),
      signedAt: expect.any(Number),
      sendId: 's-1',
    });
    await harness.session.disconnect();
  });

  /** A storage whose writes wait for `write`. */
  function slowStore() {
    const records = createDefaultKeyValueStore();
    const set = records.set.bind(records);
    let write!: () => void;
    const written = new Promise<void>((resolve) => (write = resolve));
    const slow = jest.spyOn(records, 'set').mockImplementation(async (...entry: Parameters<typeof set>) => {
      await written;
      return set(...entry);
    });
    return { records, slow, write };
  }

  it('stores and posts the fiat amount as it was started, also when the caller changes it meanwhile', async () => {
    const { records, write } = slowStore();
    const harness = await session(records);
    harness.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    const amountFiat = { amount: '10.50', currency: 'chf' };
    await run(harness, { ...PAYMENT, amountFiat });
    amountFiat.amount = '99.00';
    write();
    await flush();
    const started = { amount: '10.50', currency: 'chf' };
    const body = { destination: RECEIVER_ADDRESS, amountFiat: started, clientRequestId: ID };
    expect(harness.api.sparkCreateSend.mock.calls).toStrictEqual([[body, 'tok']]);
    expect(await records.get(NAMESPACE, ID)).toMatchObject({ request: { amountFiat: started } });
    await harness.session.disconnect();
  });

  it('stores and posts the fetched invoice as it was started, also when the caller changes it meanwhile', async () => {
    const { records, slow, write } = slowStore();
    const harness = await session(records);
    harness.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    const started = {
      kind: 'lightningAddress',
      address: 'alice@pay.example.com',
      link: 'https://pay.example.com/.well-known/lnurlp/alice',
      host: 'pay.example.com',
      metadata: METADATA,
      bolt11: lnurlInvoice(),
      amountSats: SATS,
    };
    const fetched = { ...started };
    await run(harness, { lnurlInvoice: fetched, clientRequestId: ID });
    expect(slow).toHaveBeenCalled();
    fetched.bolt11 = BOLT11_250K;
    fetched.amountSats = 250_000;
    write();
    await flush();
    const body = { destination: started.bolt11, clientRequestId: ID };
    expect(harness.api.sparkCreateSend.mock.calls).toStrictEqual([[body, 'tok']]);
    expect(await records.get(NAMESPACE, ID)).toEqual({
      request: { lnurlInvoice: started },
      storedAt: expect.any(Number),
    });
    await harness.session.disconnect();
  });

  it('stores exactly the swap it posts, also when the caller changes it while the storage waits', async () => {
    const { records, slow, write } = slowStore();
    const first = await session(records);
    first.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    // A field wallet-api does not know is not stored or posted either.
    const swap = { ...SWAP, note: 'x' };
    await run(first, { ...PAYMENT, amountSats: 1005, swap });
    expect(slow).toHaveBeenCalled();
    expect(first.api.sparkCreateSend).not.toHaveBeenCalled();
    swap.orderUid = 'changed';
    write();
    await flush();
    const body = { destination: RECEIVER_ADDRESS, amountSats: 1005, clientRequestId: ID, swap: SWAP };
    expect(first.api.sparkCreateSend.mock.calls).toStrictEqual([[body, 'tok']]);
    expect(((await records.get(NAMESPACE, ID)) as { request: object }).request).toHaveProperty('swap', SWAP);
    await first.session.disconnect();

    // Taken up again after a reload, it posts the same swap, so wallet-api answers the same send.
    const second = await session(records);
    second.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    await run(second, { clientRequestId: ID });
    expect(second.api.sparkCreateSend.mock.calls).toStrictEqual([[body, 'tok']]);
    await second.session.disconnect();
  });
});

describe('a request id stays with the payment it was started for', () => {
  const UPPER = ID.toUpperCase();
  const SWAP = { orderUid: 'Q1A2B3', targetAssetId: 'Bitcoin:BTC', targetAmount: '0.00001' };
  const to = (destination: string) => ({ destination, scanned: destination });
  const SATS_PAYMENT = { ...to(RECEIVER_ADDRESS), amountSats: 1005 };
  const FIAT_PAYMENT = { ...to(RECEIVER_ADDRESS), amountFiat: { amount: '10.50', currency: 'chf' } };
  const INVOICE_PAYMENT = to(lnurlInvoice());
  const LOOKUP_PAYMENT = { lookupId: LOOKUP_ID, scanned: LINK };
  const posts = (harness: Awaited<ReturnType<typeof session>>) => harness.api.sparkCreateSend.mock.calls;

  // Before, the record was replaced, and only then wallet-api refused the retry with 409 `SparkRequestIdConflict`.
  it.each<[label: string, stored: object, again: object, id?: string]>([
    ['another destination', SATS_PAYMENT, { ...to(ATTACKER), amountSats: 1005 }],
    ['another amount', SATS_PAYMENT, { ...SATS_PAYMENT, amountSats: 1006 }],
    ['another amount, in upper case', SATS_PAYMENT, { ...SATS_PAYMENT, amountSats: 1006 }, UPPER],
    ['an amount in fiat instead of sats', SATS_PAYMENT, FIAT_PAYMENT],
    ['another amount in fiat', FIAT_PAYMENT, { ...FIAT_PAYMENT, amountFiat: { amount: '10.51', currency: 'chf' } }],
    ['another currency', FIAT_PAYMENT, { ...FIAT_PAYMENT, amountFiat: { amount: '10.50', currency: 'eur' } }],
    ['an invoice instead of an address', SATS_PAYMENT, INVOICE_PAYMENT],
    ['an address instead of a lookup', LOOKUP_PAYMENT, SATS_PAYMENT],
  ])('refuses a retry with %s, and continues the first payment unchanged', async (_label, stored, again, id = ID) => {
    const records = createDefaultKeyValueStore();
    const record = { request: stored, storedAt: NOW };
    await records.set(NAMESPACE, ID, record);
    const harness = await session(records);
    const { state, confirm } = await run(harness, { ...again, clientRequestId: id });
    expect(state.error).toMatchObject({ code: 'spark-send-mismatch', mismatch: 'send' });
    expect(posts(harness)).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
    expect(await records.keys(NAMESPACE)).toEqual([ID]);
    expect(await records.get(NAMESPACE, ID)).toEqual(record);
    await harness.session.disconnect();

    const resumed = await session(records);
    resumed.api.lnurlLookup.mockResolvedValue(lnurlLookup());
    resumed.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    await run(resumed, { clientRequestId: ID });
    const { scanned: _scanned, ...posted } = stored as { scanned: string };
    expect(posts(resumed)).toStrictEqual([[{ ...posted, clientRequestId: ID }, 'tok']]);
    await resumed.session.disconnect();
  });

  it.each<[label: string, stored: object, again: object]>([
    [
      'its fiat amount written shorter',
      FIAT_PAYMENT,
      { ...FIAT_PAYMENT, amountFiat: { amount: '10.5', currency: 'chf' } },
    ],
    ['another maximum', SATS_PAYMENT, { ...SATS_PAYMENT, maxTotalSats: 2000 }],
    [
      'its invoice in upper case and the amount of the invoice',
      INVOICE_PAYMENT,
      { ...to(`LIGHTNING:${lnurlInvoice().toUpperCase()}`), amountSats: SATS },
    ],
  ])('runs a retry of the same payment with %s', async (_label, stored, again) => {
    const records = createDefaultKeyValueStore();
    await records.set(NAMESPACE, ID, { request: stored, storedAt: NOW });
    const harness = await session(records);
    harness.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    const { state } = await run(harness, { ...again, clientRequestId: ID });
    expect(state.error).toBeUndefined();
    expect(posts(harness)).toHaveLength(1);
    await harness.session.disconnect();
  });

  // Red on 9895cb60: both calls read that nothing was stored, both posted, and the payment ended before its signature.
  it.each([
    ['the same request id', ID],
    ['the request id in upper case', UPPER],
  ])('binds one of two simultaneous calls with different swaps, the second with %s', async (_label, id) => {
    const records = createDefaultKeyValueStore();
    const set = jest.spyOn(records, 'set');
    const harness = await session(records);
    harness.api.sparkCreateSend.mockResolvedValue(listed(RECEIVER_ADDRESS, 1005, { dfxSwap: SWAP }));
    const other = { ...SWAP, orderUid: 'another' };
    const [first, second] = await Promise.all([
      run(harness, { ...SATS_PAYMENT, clientRequestId: ID, swap: SWAP }),
      run(harness, { ...SATS_PAYMENT, clientRequestId: id, swap: other }),
    ]);
    // The second is refused before it wrote or posted anything; the first runs to its signature.
    expect(second.state.error).toMatchObject({ code: 'spark-send-mismatch', mismatch: 'send' });
    expect(second.confirm).not.toHaveBeenCalled();
    expect(first.state.error).toBeUndefined();
    expect(first.confirm).toHaveBeenCalledTimes(1);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    const body = { destination: RECEIVER_ADDRESS, amountSats: 1005, clientRequestId: ID, swap: SWAP };
    expect(posts(harness)).toStrictEqual([[body, 'tok']]);
    const written = set.mock.calls.filter(([namespace]) => namespace === NAMESPACE);
    const request = { ...SATS_PAYMENT, swap: SWAP };
    expect(written).toEqual([
      [NAMESPACE, ID, { request, storedAt: expect.any(Number) }],
      [NAMESPACE, ID, expect.objectContaining({ request, signedAt: expect.any(Number), sendId: 's-1' })],
    ]);
    await harness.session.disconnect();
  });

  it('lets the next call of a request id write when the write before it failed', async () => {
    const records = createDefaultKeyValueStore();
    jest.spyOn(records, 'set').mockRejectedValueOnce(new Error('storage full'));
    const harness = await session(records);
    harness.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    const [first, second] = await Promise.all([
      run(harness, { ...SATS_PAYMENT, clientRequestId: ID }),
      run(harness, { ...SATS_PAYMENT, amountSats: 1006, clientRequestId: ID }),
    ]);
    expect((first.state.error as Error).message).toBe('storage full');
    expect(second.state.error).toBeUndefined();
    expect(posts(harness)).toEqual([[expect.objectContaining({ amountSats: 1006 }), 'tok']]);
    await harness.session.disconnect();
  });

  // An earlier version kept a record per spelling of a request id. The store lists upper case first.
  it.each([
    ['the first of them names a swap', true, false, false],
    ['the last of them names a swap', false, true, false],
    ['none of them names a swap', false, false, true],
  ])(
    'with two records of one request id takes an open send without the field over only when none names a swap: %s',
    async (_label, upper, lower, taken) => {
      const records = createDefaultKeyValueStore();
      const bound = (swap: boolean) => ({
        request: { ...SATS_PAYMENT, ...(swap ? { swap: SWAP } : {}) },
        storedAt: NOW,
      });
      await records.set(NAMESPACE, UPPER, bound(upper));
      await records.set(NAMESPACE, ID, bound(lower));
      expect(await records.keys(NAMESPACE)).toEqual([UPPER, ID]);
      const harness = await session(records);
      const open = listed(RECEIVER_ADDRESS, 1005, { dfxSwap: undefined });
      harness.api.sparkCreateSend.mockRejectedValue(
        Object.assign(apiError('SparkInvoiceSendOpen', 409), { sendId: 's-1' }),
      );
      harness.api.sparkSend.mockResolvedValue(open);
      harness.api.sparkRenewSend.mockResolvedValue(open);
      const { state, confirm } = await run(harness, { ...SATS_PAYMENT, clientRequestId: SEND_2.clientRequestId });
      expect(codeOf(state.error)).toBe(taken ? undefined : 'SparkInvoiceSendOpen');
      expect(harness.api.sparkRenewSend).toHaveBeenCalledTimes(taken ? 1 : 0);
      expect(confirm).toHaveBeenCalledTimes(taken ? 1 : 0);
      await harness.session.disconnect();
    },
  );
});

describe('the records of the device', () => {
  const stored = async (records: KeyValueStore) => records.keys(NAMESPACE);

  it('stores what the user started before it is created, and drops it once the send is final', async () => {
    const records = createDefaultKeyValueStore();
    const harness = await session(records);
    harness.api.sparkCreateSend.mockImplementation(async () => {
      expect(await stored(records)).toEqual([ID]);
      return listed(RECEIVER_ADDRESS, 1005);
    });
    harness.api.sparkSignSend.mockResolvedValue({ ...listed(RECEIVER_ADDRESS, 1005), status: 'published' });
    await expect(
      harness.session.send(
        { destination: RECEIVER_ADDRESS, scanned: RECEIVER_ADDRESS, amountSats: 1005, clientRequestId: ID },
        () => true,
      ),
    ).resolves.toMatchObject({ outcome: 'published' });
    expect(await stored(records)).toEqual([]);
    expect(await records.get(NAMESPACE, ID)).toBeUndefined();
    await harness.session.disconnect();
  });

  it('drops the record of a declined send, of a final send wallet-api lists, and of an old unlisted one', async () => {
    const records = createDefaultKeyValueStore();
    const request = { destination: RECEIVER_ADDRESS, scanned: RECEIVER_ADDRESS, amountSats: 1005 };
    const harness = await session(records);

    await records.set(NAMESPACE, ID, { request, storedAt: NOW });
    harness.api.sparkRefuseSend.mockResolvedValue({ ...listed(RECEIVER_ADDRESS, 1005), status: 'refused' });
    await harness.session.declineSend('s-1');
    expect(await stored(records)).toEqual([]);

    await records.set(NAMESPACE, ID, { request, storedAt: NOW });
    await records.set(NAMESPACE, 'young', { request, storedAt: NOW });
    await records.set(NAMESPACE, 'old', { request, storedAt: NOW - SPARK_SEND_RECORD_KEEP_MS - 1 });
    // An old record of a send wallet-api still lists open stays: the send may be taken up again.
    await records.set(NAMESPACE, 'listed-open', { request, storedAt: NOW - SPARK_SEND_RECORD_KEEP_MS - 1 });
    harness.api.sparkSends.mockResolvedValue({
      sends: [
        { ...listed(RECEIVER_ADDRESS, 1005), status: 'published' },
        { ...listed(RECEIVER_ADDRESS, 1), clientRequestId: null },
        { ...listed(RECEIVER_ADDRESS, 1005), id: 's-2', clientRequestId: 'listed-open' },
      ],
    });
    await harness.session.sends();
    expect(await stored(records)).toEqual(['listed-open', 'young']);
    await harness.session.disconnect();
  });

  it('drops the record when a followed or read send is final, and keeps it while it is open', async () => {
    const records = createDefaultKeyValueStore();
    const harness = await session(records);
    await records.set(NAMESPACE, ID, { request: {}, storedAt: NOW });
    harness.api.sparkSend.mockResolvedValueOnce(listed(RECEIVER_ADDRESS, 1005));
    await harness.session.readSend('s-1');
    expect(await stored(records)).toEqual([ID]);
    harness.api.sparkSend.mockResolvedValue({ ...listed(RECEIVER_ADDRESS, 1005), status: 'failed' });
    await harness.session.followSend('s-1');
    expect(await stored(records)).toEqual([]);
    await records.set(NAMESPACE, ID, { request: {}, storedAt: NOW });
    await harness.session.readSend('s-1');
    expect(await stored(records)).toEqual([]);
    await harness.session.disconnect();
  });

  it('reads nothing and drops nothing while no wallet runs', async () => {
    const records = createDefaultKeyValueStore();
    await records.set(NAMESPACE, ID, { request: {}, storedAt: NOW - SPARK_SEND_RECORD_KEEP_MS - 1 });
    const harness = await session(records);
    await harness.session.disconnect();
    harness.api.sparkSends.mockResolvedValue({ sends: [listed(RECEIVER_ADDRESS, 1005)] });
    expect(sparkSendResume((await harness.session.sends()).sends[0])).toBe('declineOnly');
    expect(await stored(records)).toEqual([ID]);
  });
});

describe('a payment this device signed is never signed again as a new send (A1)', () => {
  const PAYMENT_BOUND = { destination: RECEIVER_ADDRESS, scanned: RECEIVER_ADDRESS, amountSats: 1005 };
  const PAYMENT = { ...PAYMENT_BOUND, clientRequestId: ID };
  const lost = () => Object.assign(new Error('lost'), { statusCode: 0 });

  /** The first attempt: the device signs, the answer to the signature is lost, wallet-api says nothing final. */
  async function signedOnce(records: KeyValueStore) {
    const harness = await session(records);
    harness.api.sparkCreateSend.mockResolvedValue(listed(RECEIVER_ADDRESS, 1005));
    const marked: unknown[] = [];
    harness.api.sparkSignSend.mockImplementation(async () => {
      marked.push(await records.get(NAMESPACE, ID));
      throw lost();
    });
    harness.api.sparkSend.mockReturnValue(new Promise(() => undefined));
    await run(harness, PAYMENT);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    return { harness, marked };
  }

  // The reviewer's reproduction. Red on 4a6a453e: after the reload the list offered "Continue this payment" and the
  // device signed a second package for the same payment.
  it('refuses the payment after a reload when wallet-api lists it as unsigned with a new send id', async () => {
    const records = createDefaultKeyValueStore();
    const { harness: first, marked } = await signedOnce(records);
    // The record was marked signed before the signature was posted.
    expect(marked).toEqual([expect.objectContaining({ signedAt: expect.any(Number), sendId: 's-1' })]);
    await first.session.disconnect();

    const second = await session(records);
    const relisted = listed(RECEIVER_ADDRESS, 1005, { id: 's-2' });
    second.api.sparkSends.mockResolvedValue({ sends: [relisted] });
    second.api.sparkCreateSend.mockResolvedValue(relisted);
    const [shown] = (await second.session.sends()).sends;
    expect(shown).toMatchObject({ id: 's-2', clientRequestId: null, deviceSigned: true });
    expect(sparkSendResume(shown)).toBe('declineOnly');
    expect(sparkSendRequestOfSend(shown)).toBeUndefined();

    // A caller that kept the request id, with or without the scanned text, is refused before anything is created.
    for (const request of [{ clientRequestId: ID }, PAYMENT]) {
      const { state, confirm } = await run(second, request);
      expect(state.error).toBeInstanceOf(SparkSendSignedError);
      expect(codeOf(state.error)).toBe('spark-send-signed');
      expect(confirm).not.toHaveBeenCalled();
    }
    expect(second.api.sparkCreateSend).not.toHaveBeenCalled();
    expect(second.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    // The signed record stays while the payment may still complete.
    expect(await records.get(NAMESPACE, ID)).toMatchObject({ sendId: 's-1' });
    await second.session.disconnect();
  });

  // Red on 4a6a453e: in the same page load "Try again" with the same request id signed a second package.
  it('refuses the payment again in the same page load, also with its scanned text', async () => {
    const records = createDefaultKeyValueStore();
    const { harness } = await signedOnce(records);
    harness.api.sparkCreateSend.mockClear();
    for (const request of [PAYMENT, { clientRequestId: ID }]) {
      const { state, confirm } = await run(harness, request);
      expect(codeOf(state.error)).toBe('spark-send-signed');
      expect(confirm).not.toHaveBeenCalled();
    }
    // Even with the record gone (cleared storage), this session remembers it.
    await records.clear(NAMESPACE);
    expect(codeOf((await run(harness, PAYMENT)).state.error)).toBe('spark-send-signed');
    harness.api.sparkSends.mockResolvedValue({ sends: [listed(RECEIVER_ADDRESS, 1005, { id: 's-2' })] });
    expect((await harness.session.sends()).sends[0]).toMatchObject({ clientRequestId: null, deviceSigned: true });
    expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    // A new scan is a new payment: a new request id, and a new send.
    const FRESH = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f09';
    harness.api.sparkCreateSend.mockResolvedValue(
      listed(RECEIVER_ADDRESS, 1005, { id: 's-3', clientRequestId: FRESH }),
    );
    const fresh = await run(harness, { ...PAYMENT, clientRequestId: FRESH });
    expect(fresh.state.error).toBeUndefined();
    expect(harness.api.sparkCreateSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  // The reviewer's reproduction. Red on 4d0646f5: the mark held only by the request id of the intent that signed, so a
  // send taken over through SparkInvoiceSendOpen (it keeps its own request id) was listed as "Continue this payment"
  // after a reload, and the device signed a second package of it.
  it('refuses a send it took over from another request id and signed, under that send id, after a reload', async () => {
    const records = createDefaultKeyValueStore();
    // The user started the payment before (request id ID, send s-1) and the page reloaded before any signature.
    await records.set(NAMESPACE, ID, { request: PAYMENT_BOUND, storedAt: NOW });
    const first = await session(records);
    // A new scan of the same code is a new intent; wallet-api names the open send s-1 that holds it.
    const taken = listed(RECEIVER_ADDRESS, 1005);
    first.api.sparkCreateSend.mockRejectedValue(
      Object.assign(new Error('SparkInvoiceSendOpen'), {
        code: 'SparkInvoiceSendOpen',
        statusCode: 409,
        sendId: 's-1',
      }),
    );
    first.api.sparkSend.mockResolvedValueOnce(taken).mockReturnValue(new Promise(() => undefined));
    first.api.sparkRenewSend.mockResolvedValue(taken);
    first.api.sparkSignSend.mockRejectedValue(lost());
    const OTHER = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f09';
    await run(first, { ...PAYMENT, clientRequestId: OTHER });
    expect(first.api.sparkRenewSend).toHaveBeenCalledWith('s-1', 'tok');
    expect(first.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(await records.get(NAMESPACE, OTHER)).toMatchObject({ signedAt: expect.any(Number), sendId: 's-1' });
    expect(await records.get(NAMESPACE, ID)).toMatchObject({ request: PAYMENT_BOUND });
    expect(((await records.get(NAMESPACE, ID)) as { signedAt?: number }).signedAt).toBeUndefined();
    await first.session.disconnect();

    // After a reload wallet-api lists s-1 with its own request id ID, prepared again.
    const second = await session(records);
    second.api.sparkSends.mockResolvedValue({ sends: [taken] });
    second.api.sparkCreateSend.mockResolvedValue(taken);
    const [shown] = (await second.session.sends()).sends;
    expect(shown).toMatchObject({ id: 's-1', clientRequestId: null, deviceSigned: true });
    expect(sparkSendResume(shown)).toBe('declineOnly');

    // A caller that kept the request id ID is refused once wallet-api names s-1: nothing is renewed, asked or signed.
    const { state, confirm } = await run(second, { clientRequestId: ID });
    expect(state.error).toBeInstanceOf(SparkSendSignedError);
    expect(confirm).not.toHaveBeenCalled();
    expect(second.api.sparkRenewSend).not.toHaveBeenCalled();
    expect(second.api.sparkRefuseSend).not.toHaveBeenCalled();
    expect(second.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();

    // A third scan that wallet-api answers with s-1 again is refused before s-1 is renewed.
    second.api.sparkCreateSend.mockRejectedValue(
      Object.assign(new Error('SparkInvoiceSendOpen'), {
        code: 'SparkInvoiceSendOpen',
        statusCode: 409,
        sendId: 's-1',
      }),
    );
    second.api.sparkSend.mockResolvedValue(taken);
    const third = await run(second, { ...PAYMENT, clientRequestId: '5f3a3c5e-1b7e-4c2a-9a6e-2d4f8b1c0e7a' });
    expect(codeOf(third.state.error)).toBe('spark-send-signed');
    expect(third.confirm).not.toHaveBeenCalled();
    expect(second.api.sparkRenewSend).not.toHaveBeenCalled();
    expect(second.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    await second.session.disconnect();
  });

  it('refuses a send of the same send id again in the same page load, also when its records went', async () => {
    const records = createDefaultKeyValueStore();
    const { harness } = await signedOnce(records);
    await records.clear(NAMESPACE);
    harness.api.sparkCreateSend.mockResolvedValue(listed(RECEIVER_ADDRESS, 1005));
    const { state, confirm } = await run(harness, {
      ...PAYMENT,
      clientRequestId: '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f09',
    });
    expect(codeOf(state.error)).toBe('spark-send-signed');
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('writes the signed record again when it went between the start and the signature', async () => {
    const records = createDefaultKeyValueStore();
    const harness = await session(records);
    harness.api.sparkCreateSend.mockImplementation(async () => {
      await records.clear(NAMESPACE);
      return listed(RECEIVER_ADDRESS, 1005);
    });
    await run(harness, PAYMENT);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(await records.get(NAMESPACE, ID)).toEqual({
      request: { destination: RECEIVER_ADDRESS, scanned: RECEIVER_ADDRESS, amountSats: 1005 },
      storedAt: Date.now(),
      signedAt: Date.now(),
      sendId: 's-1',
    });
    await harness.session.disconnect();
  });

  it('signs nothing when the mark cannot be stored', async () => {
    const records = createDefaultKeyValueStore();
    const failing: KeyValueStore = {
      get: (namespace, key) => records.get(namespace, key),
      keys: (namespace) => records.keys(namespace),
      delete: (namespace, key) => records.delete(namespace, key),
      clear: (namespace) => records.clear(namespace),
      set: async (namespace, key, value) => {
        if ((value as { signedAt?: number }).signedAt !== undefined) throw new Error('storage full');
        return records.set(namespace, key, value);
      },
    };
    const harness = await session(failing);
    harness.api.sparkCreateSend.mockResolvedValue(listed(RECEIVER_ADDRESS, 1005));
    harness.api.sparkRefuseSend.mockResolvedValue({ ...listed(RECEIVER_ADDRESS, 1005), status: 'refused' });
    const { state } = await run(harness, PAYMENT);
    expect((state.error as Error).message).toBe('storage full');
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });
});

describe('the records leave the device (A3)', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const request = { destination: RECEIVER_ADDRESS, scanned: RECEIVER_ADDRESS, amountSats: 1005 };

  it('keeps a record at most a week after its last activity, whatever wallet-api lists', async () => {
    const records = createDefaultKeyValueStore();
    const harness = await session(records);
    const now = Date.now();
    // A signed record wallet-api no longer lists stays beyond the day of an unsigned one.
    await records.set(NAMESPACE, 'signed-recent', { request, storedAt: now - 2 * DAY, signedAt: now - 2 * DAY });
    const signedAt = now - 9 * DAY;
    await records.set(NAMESPACE, 'signed-edge', { request, storedAt: now - SPARK_SEND_RECORD_MAX_MS, signedAt });
    await records.set(NAMESPACE, 'signed-old', { request, storedAt: now - SPARK_SEND_RECORD_MAX_MS - 1, signedAt });
    await records.set(NAMESPACE, 'listed-edge', { request, storedAt: now - SPARK_SEND_RECORD_MAX_MS });
    await records.set(NAMESPACE, 'listed-old', { request, storedAt: now - SPARK_SEND_RECORD_MAX_MS - 1 });
    const open = (id: string) => listed(RECEIVER_ADDRESS, 1005, { id: `s-${id}`, clientRequestId: id });
    harness.api.sparkSends.mockResolvedValue({ sends: [open('listed-edge'), open('listed-old'), open('signed-old')] });
    const { sends } = await harness.session.sends();
    expect(await records.keys(NAMESPACE)).toEqual(['listed-edge', 'signed-edge', 'signed-recent']);
    expect(sends.map((row) => [row.clientRequestId, row.deviceSigned])).toEqual([
      ['listed-edge', undefined],
      [null, undefined],
      [null, undefined],
    ]);
    expect(SPARK_SEND_RECORD_MAX_MS).toBe(7 * DAY);
    await harness.session.disconnect();
  });

  it('offers no send of a request id whose send wallet-api lists as final in the same answer', async () => {
    const records = createDefaultKeyValueStore();
    const harness = await session(records);
    await records.set(NAMESPACE, ID, { request, storedAt: Date.now() });
    harness.api.sparkSends.mockResolvedValue({
      sends: [{ ...listed(RECEIVER_ADDRESS, 1005), status: 'expired' }, listed(RECEIVER_ADDRESS, 1005, { id: 's-2' })],
    });
    const { sends } = await harness.session.sends();
    expect(sparkSendResume(sends[1])).toBe('declineOnly');
    expect(await records.keys(NAMESPACE)).toEqual([]);
    await harness.session.disconnect();
  });

  it('removes every record of every wallet at the sign-out', async () => {
    const records = createDefaultKeyValueStore();
    const harness = await session(records);
    harness.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    await run(harness, { ...request, clientRequestId: ID });
    await harness.session.connect(otherKeys());
    await flush();
    await run(harness, { ...request, clientRequestId: '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f09' });
    const other = `spark-send-records:${bytesToHex(otherKeys().sparkIdentity().publicKey)}`;
    expect(await records.keys(NAMESPACE)).toEqual([ID]);
    expect(await records.keys(other)).toEqual(['0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f09']);
    expect((await records.keys('spark-send-records')).sort()).toEqual(
      [NAMESPACE, other].map((namespace) => namespace.slice('spark-send-records:'.length)).sort(),
    );
    await records.set('unrelated', 'kept', 1);

    await forgetSparkSendRecords(records);
    expect(await records.keys(NAMESPACE)).toEqual([]);
    expect(await records.keys(other)).toEqual([]);
    expect(await records.keys('spark-send-records')).toEqual([]);
    expect(await records.get('unrelated', 'kept')).toBe(1);
    await harness.session.disconnect();
  });
});

describe('the amount of wallet-api is sent only when the scanned text names it (R2)', () => {
  const spark = { kind: 'spark' as const, address: RECEIVER_ADDRESS, identityPublicKey: '00' };
  const check = (scanned: string, request: Record<string, unknown>) => {
    try {
      checkSparkScannedSend(scanned, spark, request, { env: 'prd' });
      return 'passed';
    } catch (error) {
      return (error as { mismatch?: string }).mismatch;
    }
  };

  // Red on 1ef99278: only the app refused an amount of wallet-api for a Spark address without one in its code.
  it('refuses an amount of wallet-api for a Spark address or an amountless invoice whose code names none', async () => {
    expect(check(RECEIVER_ADDRESS, { amountSats: 99, amountFromCode: true })).toBe('amount');
    expect(check(RECEIVER_ADDRESS, { amountSats: 99 })).toBe('passed');
    expect(
      check(`bitcoin:?amount=0.00000099&lightning=${RECEIVER_ADDRESS}`, { amountSats: 99, amountFromCode: true }),
    ).toBe('passed');
    const harness = await session();
    const { state } = await run(harness, {
      destination: RECEIVER_ADDRESS,
      scanned: RECEIVER_ADDRESS,
      amountSats: 250_000,
      amountFromCode: true,
      clientRequestId: ID,
    });
    expect(codeOf(state.error)).toBe('spark-destination-mismatch');
    expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });
});

// Red on e603b2f3: the copy of the request was a spread, which drops what an object answers through its class.
describe('a request whose fields are getters of its class is held as it answers them', () => {
  /** A request of a class with a getter for each field of `getters`, its own fields `own`, and how often each was read. */
  function classRequest(getters: Partial<SparkSendRequest>, own: Partial<SparkSendRequest> = {}) {
    class Payment {}
    const reads: Record<string, number> = {};
    for (const [name, value] of Object.entries(getters)) {
      const get = () => {
        reads[name] = (reads[name] ?? 0) + 1;
        return value;
      };
      Object.defineProperty(Payment.prototype, name, { get });
    }
    return { request: Object.assign(new Payment(), own) as Record<string, unknown>, reads };
  }
  const FIELDS = { destination: RECEIVER_ADDRESS, scanned: RECEIVER_ADDRESS, amountSats: 1005, clientRequestId: ID };

  it('refuses an amount of wallet-api the scanned text does not name (amountFromCode)', async () => {
    const harness = await session();
    const { state } = await run(harness, classRequest({ amountFromCode: true }, FIELDS).request);
    expect(codeOf(state.error)).toBe('spark-destination-mismatch');
    expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('refuses a payment above the maximum (maxTotalSats)', async () => {
    const harness = await session();
    const { state } = await run(harness, classRequest({ maxTotalSats: 1000 }, FIELDS).request);
    expect(codeOf(state.error)).toBe('spark-amount-invalid');
    expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('posts and stores it under its request id, and reads each field once (clientRequestId)', async () => {
    const records = createDefaultKeyValueStore();
    const harness = await session(records);
    harness.api.sparkCreateSend.mockReturnValue(new Promise(() => undefined));
    const { request, reads } = classRequest(FIELDS);
    await run(harness, request);
    const body = { destination: RECEIVER_ADDRESS, amountSats: 1005, clientRequestId: ID };
    expect(harness.api.sparkCreateSend.mock.calls).toStrictEqual([[body, 'tok']]);
    expect(await records.keys(NAMESPACE)).toEqual([ID]);
    expect(reads).toEqual({ destination: 1, scanned: 1, amountSats: 1, clientRequestId: 1 });
    await harness.session.disconnect();
  });
});
