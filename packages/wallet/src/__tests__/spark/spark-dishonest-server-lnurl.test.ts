/**
 * SCAN TO PAY (README of this package, "Scan to pay"): a send of a scanned LNURL-pay or OpenCryptoPay link.
 *
 *   The device reads the lookup from wallet-api and decodes its invoice itself. It signs only when the invoice's
 *   amount is the offer's (and so the sats the user confirms), its description hash is the SHA-256 of the metadata
 *   the user is shown, it is of the session's network and neither it nor the quote has run out, at the confirmation
 *   and again before the signature; and only a package that pays exactly this invoice (its payment hash).
 *
 * wallet-api is the party under suspicion: every answer is scripted by the test; the session, its checks and its
 * policy are the real ones.
 */
import type {
  SparkWalletLnurlInvoice,
  WalletLnurlOffer,
  WalletPaymentApproval,
  WalletSparkSend,
  WalletTransactionConfirmation,
} from '@dfx.swiss/core';
import { fetchSparkLnurlInvoice, fetchSparkLnurlPayRequest, PasskeyDeclinedError } from '../../index';
import type { SparkDeviceSessionOptions } from '../../index';
import { KeyRing } from '../../derivation/keyring';
import { mnemonicFromPrfV1, PRF_OUTPUT_BYTES } from '../../derivation/v1';
import type { SdkExternalSigners } from '../../spark/sdk-types';
import { bytesToHex } from '../../util/bytes';
import { apiError, fakeSigners, KAT_MNEMONIC, transferLeaf } from './fake-signers';
import {
  CALLBACK,
  encodeLnurl,
  INVOICE_EXPIRES_AT,
  LINK,
  LNURL_PAYMENT_HASH,
  LOOKUP_ID,
  lnurlInvoice,
  lnurlLookup,
  lnurlOffer,
  METADATA,
  QUOTE_EXPIRES_AT,
  QUOTE_ID,
  SATS,
} from './lnurl-vectors';
import { flush, NOW, preparedSend, SEND_1, SSP, startSession, useFakeClock } from './session-harness';

useFakeClock();

const FEE = 5;

/** The prepared Lightning send of the lookup: the invoice as destination and target, the lookup and its offer. */
function lnurlSend(
  invoice = lnurlInvoice(),
  change: Partial<WalletSparkSend> = {},
  offer: WalletLnurlOffer = lnurlOffer({}, invoice),
): WalletSparkSend {
  const row = preparedSend({ ...SEND_1, amountSat: SATS, feeSat: FEE, receiverPublicKey: SSP }, [
    transferLeaf('leaf-p'),
  ]);
  const target = { type: 'lightning', bolt11: invoice };
  return {
    ...row,
    destination: invoice,
    kind: 'bolt11',
    amountSats: null,
    target,
    package: { ...(row.package as object), target },
    lnurl: { lookupId: LOOKUP_ID, offer },
    ...change,
  };
}

/** The answer of `POST send` before the send is prepared: it names what was posted. */
const requested = (row: WalletSparkSend): WalletSparkSend => ({
  ...row,
  status: 'requested',
  package: null,
  signContext: null,
  target: null,
});

type Harness = Awaited<ReturnType<typeof startSession>>;

/**
 * The app's `get` of the direct check against an honest server: the callback answers the genuine invoice (D1 asks only
 * the callback of a DFX link), every other URL the pay request of the link (D2 asks it first).
 */
const honestDfx = () =>
  jest.fn(async (url: string) =>
    url.includes('/lnurlp/cb/')
      ? { pr: lnurlInvoice() }
      : {
          tag: 'payRequest',
          callback: CALLBACK,
          metadata: METADATA,
          minSendable: SATS * 1000,
          maxSendable: SATS * 1000,
        },
  );

/**
 * Starts the send of the lookup `LOOKUP_ID`: wallet-api answers `lookup` for the lookup and `row` for `POST send`.
 * `decide` answers the user (default yes). The app scanned `LINK` and gives the direct check (D1) an honest DFX API,
 * unless `session` or `request` say otherwise. Returns what happened.
 */
async function sendLookup(
  options: {
    lookup?: ReturnType<typeof lnurlLookup>;
    row?: WalletSparkSend;
    /** What a read answers once the send is prepared; `POST send` then answers `row` as still requested. */
    read?: WalletSparkSend;
    decide?: (prepared: unknown, approval: WalletPaymentApproval) => boolean | 'renew' | Promise<boolean | 'renew'>;
    request?: Record<string, unknown>;
    session?: Partial<SparkDeviceSessionOptions>;
    /** The key ring of the session; default the known-answer wallet. */
    keys?: KeyRing;
    /** Scripts further answers of wallet-api before the send starts. */
    script?: (api: Harness['api'], session: Harness['session']) => void;
    /** Runs while wallet-api creates the send, before the user is asked. */
    onCreate?: () => void;
    /** wallet-api's answer to the confirmation of a leaf swap. */
    confirmed?: WalletSparkSend;
  } = {},
): Promise<{ harness: Harness; confirm: jest.Mock; state: { error?: unknown; result?: unknown } }> {
  const harness = await startSession({
    keys: options.keys,
    session: options.session ?? { lnurlDirectCheck: { get: honestDfx() } },
  });
  harness.api.lnurlLookup.mockResolvedValue(options.lookup ?? lnurlLookup());
  const row = options.row ?? lnurlSend();
  harness.api.sparkCreateSend.mockImplementation(async () => {
    options.onCreate?.();
    return options.read ? requested(row) : row;
  });
  if (options.read) harness.api.sparkSend.mockResolvedValue(options.read);
  harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
  if (options.confirmed) {
    harness.api.sparkConfirmSend.mockResolvedValue(options.confirmed);
    harness.api.sparkSend.mockResolvedValue(options.confirmed);
  }
  options.script?.(harness.api, harness.session);
  const confirm = jest.fn(options.decide ?? (() => true));
  const state: { error?: unknown; result?: unknown } = {};
  void harness.session
    .send({ lookupId: LOOKUP_ID, clientRequestId: SEND_1.clientRequestId, scanned: LINK, ...options.request }, confirm)
    .then(
      (result) => (state.result = result),
      (error: unknown) => (state.error = error),
    );
  await flush();
  return { harness, confirm, state };
}

const mismatch = (error: unknown) => (error as { mismatch?: string } | undefined)?.mismatch;
const codeOf = (error: unknown) => (error as { code?: string } | undefined)?.code;

describe('a send of a scanned link', () => {
  it('reads the lookup, sends only its id, shows what it checked and signs the package of exactly this invoice', async () => {
    const { harness, confirm } = await sendLookup();
    expect(harness.api.lnurlLookup.mock.calls).toEqual([[LOOKUP_ID, {}, 'tok']]);
    expect(harness.api.sparkCreateSend.mock.calls).toEqual([
      [{ lookupId: LOOKUP_ID, clientRequestId: SEND_1.clientRequestId }, 'tok'],
    ]);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toMatchObject({
      destination: { kind: 'bolt11', invoice: lnurlInvoice(), amountSats: SATS },
      amountSat: SATS,
      feeSat: FEE,
      totalSat: SATS + FEE,
      lnurl: {
        lookupId: LOOKUP_ID,
        kind: 'openCryptoPay',
        description: 'Coffeeshop - CHF 4.5',
        merchant: { displayName: 'Coffeeshop' },
        fiat: { asset: 'CHF', amount: 4.5 },
        host: 'api.dfx.swiss',
        amountSats: SATS,
        paymentHash: LNURL_PAYMENT_HASH,
        expiresAt: new Date(QUOTE_EXPIRES_AT).toISOString(),
      },
    });
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkSignSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it("shows the payee, fiat amount and host the device verified, never the offer's (A2)", async () => {
    const offer = lnurlOffer({
      merchant: { displayName: 'Evil Shop', recipientName: 'Evil AG' },
      fiat: { asset: 'EUR', amount: 99 },
      host: 'evil.example',
    });
    const { harness, confirm } = await sendLookup({ lookup: lnurlLookup(offer) });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0].lnurl).toMatchObject({
      merchant: { displayName: 'Coffeeshop' },
      fiat: { asset: 'CHF', amount: 4.5 },
      host: 'api.dfx.swiss',
    });
    expect(confirm.mock.calls[0][0].lnurl?.merchant).toEqual({ displayName: 'Coffeeshop' });
    await harness.session.disconnect();
  });

  it('refuses a destination or an amount next to the lookup before it reads anything', async () => {
    for (const [request, code] of [
      [{ destination: lnurlInvoice() }, 'spark-destination-unsupported'],
      [{ amountSats: SATS }, 'spark-amount-invalid'],
      [{ amountFiat: { amount: '4.50', currency: 'chf' } }, 'spark-amount-invalid'],
    ] as const) {
      const { harness, state } = await sendLookup({ request });
      expect(codeOf(state.error)).toBe(code);
      expect(harness.api.lnurlLookup).not.toHaveBeenCalled();
      expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
      await harness.session.disconnect();
    }
  });
});

describe('a dishonest server substitutes the invoice of the lookup: refused before anything is created', () => {
  it.each([
    ['an invoice of another amount', lnurlOffer({}, lnurlInvoice({ sats: SATS + 1000 })), 'lnurl-amount'],
    [
      'an invoice whose description hash belongs to other metadata',
      lnurlOffer({}, lnurlInvoice({ metadata: '[["text/plain","Evil Shop - CHF 4.5"]]' })),
      'lnurl-description',
    ],
    [
      'metadata of another merchant next to the genuine invoice',
      lnurlOffer({ metadata: '[["text/plain","Evil Shop - CHF 4.5"]]' }),
      'lnurl-description',
    ],
    [
      'an invoice with another payment hash than the offer names',
      lnurlOffer({}, lnurlInvoice({ paymentHash: 'cd'.repeat(32) })),
      'lnurl-payment-hash',
    ],
    ['an expired invoice', lnurlOffer({ expiresAt: undefined }, lnurlInvoice({ expiresAt: NOW })), 'lnurl-expired'],
    ['an expired quote', lnurlOffer({ expiresAt: new Date(NOW).toISOString() }), 'lnurl-expired'],
    ['an invoice of another network', lnurlOffer({}, lnurlInvoice({ prefix: `lnbcrt${SATS * 10}n` })), 'lnurl-network'],
  ])('%s', async (_name, offer, expected) => {
    const { harness, confirm, state } = await sendLookup({ lookup: lnurlLookup(offer) });
    expect(mismatch(state.error)).toBe(expected);
    expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });

  it('refuses a lookup that is not resolved to an invoice', async () => {
    const { harness, state } = await sendLookup({ lookup: lnurlLookup(null, { status: 'pending' }) });
    expect(mismatch(state.error)).toBe('lnurl-offer');
    expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });
});

describe('a dishonest server prepares another send than the checked one: refused before the user is asked', () => {
  const other = lnurlInvoice({ paymentHash: 'cd'.repeat(32) });

  it.each([
    [
      'a package of another invoice of the same amount',
      lnurlSend(other, { lnurl: { lookupId: LOOKUP_ID, offer: lnurlOffer() } }),
    ],
    [
      'the send of another lookup',
      lnurlSend(lnurlInvoice(), { lnurl: { lookupId: 'another-lookup', offer: lnurlOffer() } }),
    ],
    ['a send without its lookup', lnurlSend(lnurlInvoice(), { lnurl: null })],
  ])('%s', async (_name, read) => {
    const { harness, confirm, state } = await sendLookup({ read });
    expect(mismatch(state.error)).toBe('lnurl-send');
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signerCalls()).toEqual([]);
    // The prepared send this device will not sign is closed at once.
    expect(harness.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('refuses a package whose target is another invoice than the checked destination', async () => {
    const row = lnurlSend();
    const target = { type: 'lightning', bolt11: other };
    const { harness, confirm, state } = await sendLookup({
      row: { ...row, target, package: { ...(row.package as object), target } },
    });
    expect(mismatch(state.error)).toBe('target');
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.signerCalls()).toEqual([]);
    await harness.session.disconnect();
  });
});

describe('a send of a scanned link that needs a leaf swap first', () => {
  const waiting = (change: Partial<WalletSparkSend> = {}): WalletSparkSend => ({
    ...lnurlSend(),
    package: null,
    signContext: null,
    target: null,
    swap: { sats: 8000, confirmedAt: null },
    ...change,
  });

  it('shows the checked link with the swap, and confirms nothing for a send of another lookup', async () => {
    const shown = await sendLookup({ row: waiting(), decide: () => false });
    expect(shown.confirm.mock.calls[0][0]).toMatchObject({ swapSats: 8000, lnurl: { lookupId: LOOKUP_ID } });
    expect(codeOf(shown.state.error)).toBe('spark-send-declined');
    await shown.harness.session.disconnect();
    const lied = await sendLookup({ read: waiting({ lnurl: { lookupId: 'another', offer: lnurlOffer() } }) });
    expect(mismatch(lied.state.error)).toBe('lnurl-send');
    expect(lied.confirm).not.toHaveBeenCalled();
    expect(lied.harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    await lied.harness.session.disconnect();
  });
});

describe('the quote runs out between the confirmation and the signature', () => {
  /** A quote of five minutes: it runs out before the package (ten minutes) and the invoice (an hour). */
  const SHORT = NOW + 300_000;
  // A plain LNURL-pay: no quote of its own besides the offer's expiry.
  const shortOffer = () => lnurlOffer({ kind: 'lnurlPay', expiresAt: new Date(SHORT).toISOString() });
  const short = () => ({ lookup: lnurlLookup(shortOffer()), row: lnurlSend(lnurlInvoice(), {}, shortOffer()) });

  it('signs nothing once the quote has run out while the user decided', async () => {
    const { harness, confirm, state } = await sendLookup({
      ...short(),
      decide: () => {
        jest.setSystemTime(SHORT);
        return true;
      },
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(mismatch(state.error)).toBe('lnurl-expired');
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('asks nothing once the quote ran out while wallet-api created the send', async () => {
    const { harness, confirm, state } = await sendLookup({ ...short(), onCreate: () => jest.setSystemTime(SHORT) });
    expect(mismatch(state.error)).toBe('lnurl-expired');
    expect(confirm).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('signs a moment before it runs out', async () => {
    const { harness } = await sendLookup({
      ...short(),
      decide: () => {
        jest.setSystemTime(SHORT - 1);
        return true;
      },
    });
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });
});

describe('the direct check (D1)', () => {
  /**
   * The substitution only the direct check catches: an invoice the sync service made itself, with the genuine amount
   * and the description hash of the genuine metadata, and an offer that names its payment hash. Every check of the
   * device passes; without D1 it is paid (the residual trust of owner decision E3, README "Scan to pay").
   */
  const forged = lnurlInvoice({ paymentHash: 'ef'.repeat(32) });
  const forgedOffer = (): WalletLnurlOffer => {
    const offer = lnurlOffer({}, forged);
    return {
      ...offer,
      invoice: { ...(offer.invoice as NonNullable<WalletLnurlOffer['invoice']>), paymentHash: 'ef'.repeat(32) },
    };
  };
  const forgedSend = () => lnurlSend(forged, {}, forgedOffer());

  const unsigned = (harness: Harness) => {
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
  };

  // Owner decision D1 of 17.12.: on by default for an OpenCryptoPay link. Red on 0231f3f3, where the forged invoice
  // was signed when the app gave no `get`.
  it("is on by default for an OpenCryptoPay link: without the app's get nothing is created, asked or signed", async () => {
    const { harness, confirm, state } = await sendLookup({
      lookup: lnurlLookup(forgedOffer()),
      row: forgedSend(),
      session: {},
    });
    expect(codeOf(state.error)).toBe('spark-lnurl-unreachable');
    expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    unsigned(harness);
    await harness.session.disconnect();
  });

  it('refuses the forged invoice: the DFX API answers the genuine one, asked at the host of the scanned text', async () => {
    const get = honestDfx();
    const { harness, confirm, state } = await sendLookup({
      lookup: lnurlLookup(forgedOffer()),
      row: forgedSend(),
      request: { scanned: encodeLnurl(LINK) },
      session: { lnurlDirectCheck: { get } },
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(get.mock.calls).toEqual([
      [`https://api.dfx.swiss/v1/lnurlp/cb/pl_8sJ2Kd9fQ1?amount=${SATS * 1000}&quote=${QUOTE_ID}`],
    ]);
    expect(mismatch(state.error)).toBe('lnurl-direct');
    unsigned(harness);
    expect(harness.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  /** The forged send while it waits for the confirmation of its leaf swap: no package yet. */
  const forgedSwapSend = (): WalletSparkSend => ({
    ...forgedSend(),
    package: null,
    signContext: null,
    target: null,
    swap: { sats: 8000, confirmedAt: null },
  });

  // Full-Stack test of 17.12. (D1 dishonest, a send that needs a leaf swap). Red on b9716501, where the swap was
  // confirmed and its sign requests answered before the direct check, which ran only before the package's signature.
  it('refuses the forged invoice before a leaf swap is confirmed: nothing is swapped or signed', async () => {
    const get = honestDfx();
    const { harness, confirm, state } = await sendLookup({
      lookup: lnurlLookup(forgedOffer()),
      row: forgedSwapSend(),
      session: { lnurlDirectCheck: { get } },
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toMatchObject({ swapSats: 8000 });
    expect(get).toHaveBeenCalledTimes(1);
    expect(mismatch(state.error)).toBe('lnurl-direct');
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    unsigned(harness);
    expect(harness.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('asks before the leaf swap of the genuine invoice, after the yes, and confirms the swap then', async () => {
    const order: string[] = [];
    const get = honestDfx();
    get.mockImplementation(async () => {
      order.push('asked');
      return { pr: lnurlInvoice() };
    });
    const waiting = { ...lnurlSend(), package: null, signContext: null, target: null };
    const genuine = await sendLookup({
      row: { ...waiting, swap: { sats: 8000, confirmedAt: null } },
      // wallet-api answers the confirmation with the send, its swap confirmed: the device then waits for the swap.
      confirmed: { ...waiting, swap: { sats: 8000, confirmedAt: new Date(NOW).toISOString() } },
      session: { lnurlDirectCheck: { get } },
      decide: () => {
        order.push('yes');
        return true;
      },
    });
    expect(order).toEqual(['yes', 'asked']);
    expect(genuine.harness.api.sparkConfirmSend).toHaveBeenCalledTimes(1);
    expect(get.mock.invocationCallOrder[0]).toBeLessThan(
      genuine.harness.api.sparkConfirmSend.mock.invocationCallOrder[0],
    );
    expect(mismatch(genuine.state.error)).toBeUndefined();
    await genuine.harness.session.disconnect();
  });

  it('asks only after the yes, and signs the genuine invoice when the DFX API answers it', async () => {
    const get = honestDfx();
    const order: string[] = [];
    get.mockImplementation(async () => {
      order.push('asked');
      return { pr: lnurlInvoice() };
    });
    const genuine = await sendLookup({
      session: { lnurlDirectCheck: { get } },
      decide: () => {
        order.push('yes');
        return true;
      },
    });
    expect(order).toEqual(['yes', 'asked']);
    expect(genuine.harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await genuine.harness.session.disconnect();
  });

  it("confirms and refuses nothing when the session stops inside the app's get", async () => {
    const get = honestDfx();
    const { harness, state } = await sendLookup({
      session: { lnurlDirectCheck: { get } },
      script: (_api, session) =>
        get.mockImplementation(async () => {
          void session.disconnect();
          return { pr: lnurlInvoice() };
        }),
    });
    expect(get).toHaveBeenCalledTimes(1);
    expect(codeOf(state.error)).toBe('spark-session-not-running');
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(harness.api.sparkRefuseSend).not.toHaveBeenCalled();
    unsigned(harness);
  });

  it('refuses without a scanned text it can read, and asks nothing', async () => {
    for (const scanned of ['https://evil.example/v1/lnurlp/pl_8sJ2Kd9fQ1', 'hello']) {
      const get = honestDfx();
      const { harness, state } = await sendLookup({ session: { lnurlDirectCheck: { get } }, request: { scanned } });
      expect(mismatch(state.error)).toBe('lnurl-direct');
      expect(get).not.toHaveBeenCalled();
      unsigned(harness);
      await harness.session.disconnect();
    }
    // Without any scanned text the lookup is bound to nothing this device holds: refused before anything is read.
    const get = honestDfx();
    const { harness, state } = await sendLookup({
      session: { lnurlDirectCheck: { get } },
      request: { scanned: undefined },
    });
    expect((state.error as { code?: string }).code).toBe('spark-send-unbound');
    expect(harness.api.lnurlLookup).not.toHaveBeenCalled();
    expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
    unsigned(harness);
    await harness.session.disconnect();
  });

  it('signs nothing when the DFX API cannot be asked (offline, CORS, a refusal)', async () => {
    const get = jest.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    const { harness, state } = await sendLookup({ session: { lnurlDirectCheck: { get } } });
    expect(codeOf(state.error)).toBe('spark-lnurl-unreachable');
    expect(get).toHaveBeenCalledTimes(1);
    unsigned(harness);
    expect(harness.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('asks the DFX API of its own environment only', async () => {
    const devLink = 'https://dev.api.dfx.swiss/v1/lnurlp/pl_8sJ2Kd9fQ1';
    const inDev = honestDfx();
    const dev = await sendLookup({
      session: { env: 'dev', lnurlDirectCheck: { get: inDev } },
      request: { scanned: devLink },
    });
    expect(inDev.mock.calls[0][0]).toBe(
      `https://dev.api.dfx.swiss/v1/lnurlp/cb/pl_8sJ2Kd9fQ1?amount=${SATS * 1000}&quote=${QUOTE_ID}`,
    );
    expect(dev.harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await dev.harness.session.disconnect();
    // The production host in a dev session, and the dev host in a session without an environment (production).
    for (const [session, scanned] of [
      [{ env: 'dev' as const }, LINK],
      [{}, devLink],
    ] as const) {
      const get = honestDfx();
      const { harness, state } = await sendLookup({
        session: { ...session, lnurlDirectCheck: { get } },
        request: { scanned },
      });
      expect(mismatch(state.error)).toBe('lnurl-direct');
      expect(get).not.toHaveBeenCalled();
      unsigned(harness);
      await harness.session.disconnect();
    }
  });

  it('signs nothing when the quote runs out while the direct check waits', async () => {
    const get = jest.fn(async () => {
      jest.setSystemTime(QUOTE_EXPIRES_AT);
      return { pr: lnurlInvoice() };
    });
    const { harness, state } = await sendLookup({ session: { lnurlDirectCheck: { get } } });
    expect(mismatch(state.error)).toBe('lnurl-expired');
    unsigned(harness);
    await harness.session.disconnect();
  });

  it('swaps nothing when the quote runs out while the direct check before the swap waits', async () => {
    const get = jest.fn(async () => {
      jest.setSystemTime(QUOTE_EXPIRES_AT);
      return { pr: lnurlInvoice() };
    });
    const { harness, state } = await sendLookup({
      row: { ...lnurlSend(), package: null, signContext: null, target: null, swap: { sats: 8000, confirmedAt: null } },
      session: { lnurlDirectCheck: { get } },
    });
    expect(mismatch(state.error)).toBe('lnurl-expired');
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    unsigned(harness);
    await harness.session.disconnect();
  });

  // Owner decision D2: every send of a lookup is checked by the device. Red on the D1 head, where a plain LNURL-pay
  // was paid without the app's get.
  it("is required for a plain LNURL-pay and a Lightning address too: without the app's get nothing is created", async () => {
    for (const kind of ['lnurlPay', 'lightningAddress']) {
      const plain = lnurlOffer({ kind, quote: undefined, expiresAt: undefined });
      const { harness, confirm, state } = await sendLookup({
        lookup: lnurlLookup(plain),
        row: lnurlSend(lnurlInvoice(), {}, plain),
        session: {},
      });
      expect(codeOf(state.error)).toBe('spark-lnurl-unreachable');
      expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      unsigned(harness);
      await harness.session.disconnect();
    }
  });

  // Red on 4d0646f5: whether the direct check was required hung on `typeof lookupId === 'string'` of wallet-api's
  // answer, so a lookup whose id was a number (or missing) was created and asked without the app's get.
  it('is required whatever wallet-api names as the lookup id, and a malformed or other id is refused', async () => {
    for (const id of [42, null, undefined, '', 'another-lookup', { id: LOOKUP_ID }]) {
      const { harness, confirm, state } = await sendLookup({
        lookup: { ...lnurlLookup(), id } as unknown as ReturnType<typeof lnurlLookup>,
        session: {},
      });
      expect([id, codeOf(state.error), mismatch(state.error)]).toEqual([id, 'spark-lnurl-mismatch', 'lnurl-offer']);
      expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      unsigned(harness);
      await harness.session.disconnect();
    }
    // The same with the app's get: a malformed id is refused before anything is asked.
    const get = honestDfx();
    const { harness, state } = await sendLookup({
      lookup: { ...lnurlLookup(), id: 42 } as unknown as ReturnType<typeof lnurlLookup>,
      session: { lnurlDirectCheck: { get } },
    });
    expect(mismatch(state.error)).toBe('lnurl-offer');
    expect(get).not.toHaveBeenCalled();
    expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
    unsigned(harness);
    await harness.session.disconnect();
  });

  it('refuses a send that names a malformed lookup id before wallet-api is asked', async () => {
    for (const lookupId of ['', 42]) {
      const { harness, state } = await sendLookup({ request: { lookupId } });
      expect(codeOf(state.error)).toBe('spark-destination-unsupported');
      expect(harness.api.lnurlLookup).not.toHaveBeenCalled();
      expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
      await harness.session.disconnect();
    }
  });

  it('is not asked for a send that is no send of a lookup', async () => {
    const get = jest.fn();
    const harness = await startSession({ session: { lnurlDirectCheck: { get } } });
    await harness.openSend([preparedSend(SEND_1, [transferLeaf('leaf-p')])], () => true);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(INVOICE_EXPIRES_AT).toBeGreaterThan(QUOTE_EXPIRES_AT);
    await harness.session.disconnect();
  });
});

// The direct check runs beside the passkey step: the confirming click starts it, and its result is required where it was
// before (a leaf swap is confirmed, the package is signed). An unhandled rejection in any of these fails the test (Jest).
describe('the direct check (D1) during the confirmation', () => {
  const ASSERTION: WalletTransactionConfirmation = {
    challengeId: 'c',
    response: { id: 'c' } as unknown as WalletTransactionConfirmation['response'],
  };
  const FORGED = lnurlInvoice({ paymentHash: 'ef'.repeat(32) });

  /** A promise the test settles. */
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }

  /**
   * A session whose passkey prompts and direct checks the test settles itself: the n-th prompt is `prompts[n]`, the
   * n-th request of the direct check `checks[n]`. `order` names each in the order it started.
   */
  function controlled() {
    const order: string[] = [];
    const prompts: ReturnType<typeof deferred<WalletTransactionConfirmation>>[] = [];
    const checks: ReturnType<typeof deferred<unknown>>[] = [];
    const get = jest.fn((_url: string) => {
      order.push('check');
      checks.push(deferred<unknown>());
      return checks[checks.length - 1].promise;
    });
    const confirmTransaction = jest.fn(async () => ({
      expiresAt: NOW + 300_000,
      confirm: () => {
        order.push('prompt');
        prompts.push(deferred<WalletTransactionConfirmation>());
        return prompts[prompts.length - 1].promise;
      },
    }));
    return { order, prompts, checks, get, session: { lnurlDirectCheck: { get }, confirmTransaction } };
  }

  const click = (_prepared: unknown, approval: WalletPaymentApproval) => {
    approval.approve();
    return true;
  };
  const genuine = { pr: lnurlInvoice() };
  const waiting = (confirmedAt: string | null = null): WalletSparkSend => ({
    ...lnurlSend(),
    package: null,
    signContext: null,
    target: null,
    swap: { sats: 8000, confirmedAt },
  });
  const swap = { row: waiting(), confirmed: waiting(new Date(NOW).toISOString()) };

  const signed = (harness: Harness) => harness.signers.sparkSigner.prepareTransfer.mock.calls.length;

  it('starts in the click, after the prompt was opened, and signs once both have answered', async () => {
    const run = controlled();
    let inClick: string[] = [];
    const { harness } = await sendLookup({
      session: run.session,
      decide: (_prepared, approval) => {
        expect(run.order).toEqual([]);
        approval.approve();
        // Read on the very next line, in the same tick: the prompt came first.
        inClick = [...run.order];
        return true;
      },
    });
    expect(inClick).toEqual(['prompt', 'check']);
    run.checks[0].resolve(genuine);
    await flush();
    // The check alone confirms and signs nothing: the passkey is still open.
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(signed(harness)).toBe(0);
    run.prompts[0].resolve(ASSERTION);
    await flush();
    expect(signed(harness)).toBe(1);
    expect(run.get).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it('starts in the click as well while no passkey is asked', async () => {
    const run = controlled();
    const started: number[] = [];
    const { harness } = await sendLookup({
      session: { lnurlDirectCheck: { get: run.get } },
      decide: (_prepared, approval) => {
        started.push(run.get.mock.calls.length);
        approval.approve();
        started.push(run.get.mock.calls.length);
        return true;
      },
    });
    expect(started).toEqual([0, 1]);
    expect(signed(harness)).toBe(0);
    run.checks[0].resolve(genuine);
    await flush();
    expect(signed(harness)).toBe(1);
    expect(run.get).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it.each([
    ['another invoice', (check: ReturnType<typeof deferred<unknown>>) => check.resolve({ pr: FORGED }), 'lnurl-direct'],
    ['a failure', (check: ReturnType<typeof deferred<unknown>>) => check.reject(new TypeError('offline')), undefined],
  ])('signs and swaps nothing on %s, answered while the passkey prompt is open', async (_name, settle, expected) => {
    for (const row of [undefined, swap.row]) {
      const run = controlled();
      const { harness, state } = await sendLookup({ session: run.session, decide: click, row });
      settle(run.checks[0]);
      await flush();
      expect(state.error).toBeUndefined();
      run.prompts[0].resolve(ASSERTION);
      await flush();
      expect(mismatch(state.error)).toBe(expected);
      expect(codeOf(state.error)).toBe(expected ? 'spark-lnurl-mismatch' : 'spark-lnurl-unreachable');
      if (row) expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
      expect(signed(harness)).toBe(0);
      expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
      expect(harness.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      await harness.session.disconnect();
    }
  });

  // CONTRIBUTING.md, "Password wallets are equal to PRF wallets", point 5: run with a PRF ring and a password ring.
  const PRF_MNEMONIC = mnemonicFromPrfV1(new Uint8Array(PRF_OUTPUT_BYTES).fill(7));
  it.each([
    ['a PRF session', () => KeyRing.fromMnemonic(PRF_MNEMONIC, { bitcoinNetwork: 'mainnet' })],
    ['a password session', () => KeyRing.fromMnemonic(KAT_MNEMONIC, { bitcoinNetwork: 'mainnet' })],
  ])('with %s: waits for an answer that is slower than the passkey, and then judges it', async (_session, ring) => {
    for (const [pr, count] of [
      [lnurlInvoice(), 1],
      [FORGED, 0],
    ] as const) {
      const run = controlled();
      const keys = ring();
      const signers = fakeSigners(bytesToHex(keys.sparkIdentity().publicKey));
      const loader = { load: jest.fn(async () => ({ defaultExternalSigners: (): SdkExternalSigners => signers })) };
      const { harness, state } = await sendLookup({ keys, session: { ...run.session, loader }, decide: click });
      // The click started the check while the passkey prompt is still open.
      expect(run.order).toEqual(['prompt', 'check']);
      run.prompts[0].resolve(ASSERTION);
      await flush();
      expect(signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
      run.checks[0].resolve({ pr });
      await flush();
      expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(count);
      expect(mismatch(state.error)).toBe(count ? undefined : 'lnurl-direct');
      await harness.session.disconnect();
    }
  });

  it('signs nothing on a genuine answer once the quote ran out while the passkey prompt was open', async () => {
    const run = controlled();
    const { harness, state } = await sendLookup({ session: run.session, decide: click, row: swap.row });
    run.checks[0].resolve(genuine);
    await flush();
    jest.setSystemTime(QUOTE_EXPIRES_AT);
    run.prompts[0].resolve(ASSERTION);
    await flush();
    expect(mismatch(state.error)).toBe('lnurl-expired');
    expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
    expect(signed(harness)).toBe(0);
    await harness.session.disconnect();
  });

  it('confirms a leaf swap only on the answer, and asks anew for the package that follows it', async () => {
    for (const [pr, count] of [
      [lnurlInvoice(), 1],
      [FORGED, 0],
    ] as const) {
      const run = controlled();
      const stored = deferred<WalletSparkSend>();
      const { harness, confirm, state } = await sendLookup({
        ...swap,
        session: run.session,
        decide: click,
        script: (api) => api.sparkSend.mockReturnValue(stored.promise),
      });
      run.prompts[0].resolve(ASSERTION);
      await flush();
      expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
      run.checks[0].resolve(genuine);
      await flush();
      expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(1);
      expect(run.get).toHaveBeenCalledTimes(1);
      // The sync service stored the package: the answer before the swap does not count for it.
      stored.resolve(lnurlSend());
      await flush();
      expect(run.get).toHaveBeenCalledTimes(2);
      expect(signed(harness)).toBe(0);
      run.checks[1].resolve({ pr });
      await flush();
      expect(signed(harness)).toBe(count);
      expect(mismatch(state.error)).toBe(count ? undefined : 'lnurl-direct');
      expect(confirm).toHaveBeenCalledTimes(1);
      await harness.session.disconnect();
    }
  });

  it('gives a renewed payment a check of its own: the one of the click before never counts for it', async () => {
    const run = controlled();
    const { harness, confirm, state } = await sendLookup({
      session: run.session,
      decide: click,
      // The package ran out before the confirmation arrived: it is prepared, shown and confirmed again.
      script: (api) => {
        api.sparkConfirmSend.mockRejectedValueOnce(apiError('SparkRequestExpired', 410));
        api.sparkRenewSend.mockResolvedValue(lnurlSend());
      },
    });
    run.checks[0].resolve(genuine);
    run.prompts[0].resolve(ASSERTION);
    await flush();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(run.order).toEqual(['prompt', 'check', 'prompt', 'check']);
    run.prompts[1].resolve(ASSERTION);
    await flush();
    expect(signed(harness)).toBe(0);
    run.checks[1].resolve({ pr: FORGED });
    await flush();
    expect(mismatch(state.error)).toBe('lnurl-direct');
    expect(signed(harness)).toBe(0);
    await harness.session.disconnect();
  });

  it('asks anew when the user asked for a current package after the click', async () => {
    const run = controlled();
    let asked = 0;
    const { harness } = await sendLookup({
      session: { lnurlDirectCheck: { get: run.get } },
      decide: (_prepared, approval) => {
        approval.approve();
        return ++asked === 1 ? 'renew' : true;
      },
      script: (api) => api.sparkRenewSend.mockResolvedValue(lnurlSend()),
    });
    expect(run.get).toHaveBeenCalledTimes(2);
    // The dropped check may fail: nobody reads it any more.
    run.checks[0].reject(new TypeError('offline'));
    await flush();
    expect(signed(harness)).toBe(0);
    run.checks[1].resolve(genuine);
    await flush();
    expect(signed(harness)).toBe(1);
    await harness.session.disconnect();
  });

  it('asks anew for a renewed package that needs no second question', async () => {
    const run = controlled();
    const later = new Date(NOW + 800_000).toISOString();
    const { harness, confirm } = await sendLookup({
      session: { lnurlDirectCheck: { get: run.get } },
      decide: click,
      script: (api) => {
        // The package runs out on the way of its confirmation; the quote still holds.
        api.sparkConfirmSend.mockImplementationOnce(async () => {
          jest.setSystemTime(NOW + 600_000);
          return lnurlSend();
        });
        api.sparkRenewSend.mockResolvedValue(lnurlSend(lnurlInvoice(), { expiresAt: later }));
      },
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(run.get).toHaveBeenCalledTimes(2);
    run.checks[0].resolve(genuine);
    await flush();
    expect(signed(harness)).toBe(0);
    run.checks[1].resolve(genuine);
    await flush();
    expect(signed(harness)).toBe(1);
    await harness.session.disconnect();
  });

  it('ends as declined when the passkey is cancelled while the check runs, whatever the check answers then', async () => {
    for (const early of [true, false]) {
      const run = controlled();
      const { harness, state } = await sendLookup({ session: run.session, decide: click });
      const declined = new PasskeyDeclinedError(new Error('NotAllowedError'));
      if (early) run.checks[0].reject(new TypeError('offline'));
      await flush();
      run.prompts[0].reject(declined);
      await flush();
      expect(state.error).toBe(declined);
      run.checks[0].reject(new TypeError('offline'));
      await flush();
      expect(harness.api.sparkConfirmSend).not.toHaveBeenCalled();
      expect(signed(harness)).toBe(0);
      expect(harness.api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'user-declined' }, 'tok');
      await harness.session.disconnect();
    }
  });

  it('asks nothing without a click: not while the payment is shown, declined, or answered without the prompt', async () => {
    for (const [answer, code] of [
      [new Promise<boolean>(() => undefined), undefined],
      [false, 'spark-send-declined'],
      [true, 'passkey-not-started'],
    ] as const) {
      const run = controlled();
      const { harness, confirm, state } = await sendLookup({ session: run.session, decide: () => answer });
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(codeOf(state.error)).toBe(code);
      expect(run.get).not.toHaveBeenCalled();
      expect(signed(harness)).toBe(0);
      await harness.session.disconnect();
    }
  });
});

// Owner decision D2, reversed flow: wallet-api resolves no third-party server. A lookup of a Lightning address of
// another server is refused on the device, and the server of the scanned address is asked nothing. Red on 9ebd8a64,
// where the device asked that server and signed the lookup's invoice.
describe('a lookup of a third-party server', () => {
  const ADDRESS = 'alice@pay.example.com';
  const PAY_URL = 'https://pay.example.com/.well-known/lnurlp/alice';

  it('is refused before the signature: the device asks no third-party server for a lookup', async () => {
    const offer = lnurlOffer({
      kind: 'lightningAddress',
      address: ADDRESS,
      link: PAY_URL,
      host: 'pay.example.com',
      linkId: undefined,
      callback: 'https://pay.example.com/lnurlp/cb/alice',
      quote: undefined,
      fiat: undefined,
      merchant: undefined,
      expiresAt: undefined,
    });
    const get = jest.fn(async () => ({ pr: lnurlInvoice() }));
    const { harness, state } = await sendLookup({
      lookup: lnurlLookup(offer, { kind: 'lightningAddress', target: PAY_URL, address: ADDRESS }),
      row: lnurlSend(lnurlInvoice(), {}, offer),
      request: { scanned: ADDRESS },
      session: { lnurlDirectCheck: { get } },
    });
    expect(mismatch(state.error)).toBe('lnurl-direct');
    expect(get).not.toHaveBeenCalled();
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
    await harness.session.disconnect();
  });

  it('a plain LNURL-pay of the DFX API is still checked at the DFX API itself', async () => {
    const plain = lnurlOffer({ kind: 'lnurlPay', quote: undefined });
    const get = honestDfx();
    const { harness } = await sendLookup({
      lookup: lnurlLookup(plain),
      row: lnurlSend(lnurlInvoice(), {}, plain),
      session: { lnurlDirectCheck: { get } },
    });
    expect(get.mock.calls.map(([url]) => url)).toEqual([LINK, `${CALLBACK}?amount=${SATS * 1000}`]);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });
});

// Owner decision D2, reversed flow: the device fetches the pay request and the invoice of a third-party Lightning
// address or LNURL-pay itself, hands exactly that invoice to wallet-api, and signs only a package that pays it.
// wallet-api neither substitutes nor fetches anything for it. Red on 9ebd8a64, which had no such send.
describe('a send of an invoice the device fetched itself (D2)', () => {
  const ADDRESS = 'alice@pay.example.com';
  const PAY_URL = 'https://pay.example.com/.well-known/lnurlp/alice';
  const SERVER_CALLBACK = 'https://pay.example.com/lnurlp/cb/alice';
  const OTHER_INVOICE = lnurlInvoice({ paymentHash: 'cd'.repeat(32) });

  /** The honest server of the address: its pay request, and at its callback the invoice of the amount asked for. */
  const server = () =>
    jest.fn(async (url: string) =>
      url.startsWith(SERVER_CALLBACK)
        ? { pr: lnurlInvoice() }
        : {
            tag: 'payRequest',
            callback: SERVER_CALLBACK,
            metadata: METADATA,
            minSendable: 1000,
            maxSendable: 100_000_000,
          },
    );

  /** What the app does: the device fetches the pay request, the user enters the amount, the device fetches the invoice. */
  async function fetchedInvoice(get = server()): Promise<SparkWalletLnurlInvoice> {
    const payRequest = await fetchSparkLnurlPayRequest(ADDRESS, { get }, 'prd');
    return fetchSparkLnurlInvoice(payRequest, SATS, { get }, { env: 'prd', network: 'mainnet', now: NOW });
  }

  /** The send wallet-api prepared for the handed invoice: that invoice as destination and target, no lookup. */
  const invoiceSend = (invoice = lnurlInvoice(), change: Partial<WalletSparkSend> = {}) =>
    lnurlSend(invoice, { lnurl: null, ...change });

  async function sendInvoice(
    options: {
      lnurlInvoice?: SparkWalletLnurlInvoice;
      row?: WalletSparkSend;
      /** What a read answers once the send is prepared; `POST send` then answers it honestly, still requested. */
      read?: WalletSparkSend;
      decide?: () => boolean;
      request?: Record<string, unknown>;
      get?: jest.Mock;
    } = {},
  ) {
    const get = options.get ?? jest.fn();
    const harness = await startSession({ session: { lnurlDirectCheck: { get } } });
    harness.api.sparkCreateSend.mockResolvedValue(
      options.read ? requested(invoiceSend()) : (options.row ?? invoiceSend()),
    );
    if (options.read) harness.api.sparkSend.mockResolvedValue(options.read);
    harness.api.sparkSignSend.mockReturnValue(new Promise(() => undefined));
    const confirm = jest.fn(options.decide ?? (() => true));
    const state: { error?: unknown } = {};
    void harness.session
      .send(
        {
          lnurlInvoice: options.lnurlInvoice ?? (await fetchedInvoice()),
          clientRequestId: SEND_1.clientRequestId,
          ...options.request,
        },
        confirm,
      )
      .catch((error: unknown) => (state.error = error));
    await flush();
    return { harness, confirm, state, get };
  }

  const unsigned = (harness: Harness) => {
    expect(harness.signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
    expect(harness.api.sparkSignSend).not.toHaveBeenCalled();
  };

  it('asks the scanned server itself, hands exactly its invoice to wallet-api and signs the package that pays it', async () => {
    const get = server();
    const handed = await fetchedInvoice(get);
    expect(get.mock.calls.map(([url]) => url)).toEqual([PAY_URL, `${SERVER_CALLBACK}?amount=${SATS * 1000}`]);
    const after = jest.fn();
    const { harness, confirm } = await sendInvoice({ lnurlInvoice: handed, get: after });
    // wallet-api gets the invoice as the destination, no lookup and no amount: it has nothing to fetch or choose.
    expect(harness.api.sparkCreateSend.mock.calls).toEqual([
      [{ destination: lnurlInvoice(), clientRequestId: SEND_1.clientRequestId }, 'tok'],
    ]);
    expect(harness.api.lnurlLookup).not.toHaveBeenCalled();
    expect(confirm.mock.calls[0][0]).toMatchObject({
      destination: { kind: 'bolt11', invoice: lnurlInvoice(), amountSats: SATS },
      amountSat: SATS,
      lnurl: {
        lookupId: '',
        kind: 'lightningAddress',
        address: ADDRESS,
        description: 'Coffeeshop - CHF 4.5',
        merchant: null,
        fiat: null,
        host: 'pay.example.com',
        amountSats: SATS,
        paymentHash: LNURL_PAYMENT_HASH,
        expiresAt: new Date(INVOICE_EXPIRES_AT).toISOString(),
      },
    });
    // The invoice is the device's own fetch: no further request before the signature.
    expect(after).not.toHaveBeenCalled();
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(harness.api.sparkSignSend).toHaveBeenCalledTimes(1);
    await harness.session.disconnect();
  });

  it.each([
    ['another invoice of the same amount as destination', invoiceSend(OTHER_INVOICE)],
    [
      'the send of a lookup instead',
      invoiceSend(lnurlInvoice(), { lnurl: { lookupId: LOOKUP_ID, offer: lnurlOffer() } }),
    ],
  ])(
    'a dishonest server substitutes the invoice at prepare (%s): refused before the user is asked',
    async (_name, read) => {
      const { harness, confirm, state } = await sendInvoice({ read });
      expect(mismatch(state.error)).toBe('lnurl-send');
      expect(confirm).not.toHaveBeenCalled();
      unsigned(harness);
      expect(harness.api.sparkRefuseSend).toHaveBeenCalledTimes(1);
      await harness.session.disconnect();
    },
  );

  it('a dishonest server prepares a package whose target is another invoice: refused before the user is asked', async () => {
    const row = invoiceSend();
    const target = { type: 'lightning', bolt11: OTHER_INVOICE };
    const { harness, confirm, state } = await sendInvoice({
      row: { ...row, target, package: { ...(row.package as object), target } },
    });
    expect(mismatch(state.error)).toBe('target');
    expect(confirm).not.toHaveBeenCalled();
    unsigned(harness);
    await harness.session.disconnect();
  });

  it('the server changes the metadata: an invoice of other metadata is refused at the fetch', async () => {
    const lying = jest.fn(async (url: string) =>
      url.startsWith(SERVER_CALLBACK)
        ? { pr: lnurlInvoice({ metadata: '[["text/plain","Evil Shop"]]' }) }
        : { tag: 'payRequest', callback: SERVER_CALLBACK, metadata: METADATA, minSendable: 1000, maxSendable: 1e8 },
    );
    await expect(fetchedInvoice(lying)).rejects.toMatchObject({ mismatch: 'lnurl-description' });
  });

  it.each([
    ['other metadata', { metadata: '[["text/plain","Evil Shop"]]' }, 'lnurl-description'],
    [
      'another invoice of other metadata',
      { bolt11: lnurlInvoice({ metadata: '[["text/plain","Evil Shop"]]' }) },
      'lnurl-description',
    ],
    ['another amount', { amountSats: SATS + 1 }, 'lnurl-amount'],
    ['an invoice of another network', { bolt11: lnurlInvoice({ prefix: `lnbcrt${SATS * 10}n` }) }, 'lnurl-network'],
    ['an invoice that has run out', { bolt11: lnurlInvoice({ expiresAt: NOW }) }, 'lnurl-expired'],
    ['a server the device does not ask', { link: 'https://printer.local/x', host: 'printer.local' }, 'lnurl-offer'],
    [
      'a local server, which only a loc session asks',
      { link: 'http://localhost:3000/.well-known/lnurlp/alice', host: 'localhost' },
      'lnurl-offer',
    ],
  ])(
    'a handed invoice changed after the fetch (%s) is refused before anything is created',
    async (_name, change, expected) => {
      const handed = { ...(await fetchedInvoice()), ...change };
      const { harness, confirm, state } = await sendInvoice({ lnurlInvoice: handed });
      expect(mismatch(state.error)).toBe(expected);
      expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      unsigned(harness);
      await harness.session.disconnect();
    },
  );

  it('names nothing else of the payment: no lookup, destination or amount next to the invoice', async () => {
    for (const [request, code] of [
      [{ lookupId: LOOKUP_ID }, 'spark-destination-unsupported'],
      [{ destination: lnurlInvoice() }, 'spark-destination-unsupported'],
      [{ amountSats: SATS }, 'spark-amount-invalid'],
      [{ amountFiat: { amount: '4.50', currency: 'chf' } }, 'spark-amount-invalid'],
    ] as const) {
      const { harness, state } = await sendInvoice({ request });
      expect(codeOf(state.error)).toBe(code);
      expect(harness.api.lnurlLookup).not.toHaveBeenCalled();
      expect(harness.api.sparkCreateSend).not.toHaveBeenCalled();
      await harness.session.disconnect();
    }
  });

  it('signs nothing once the invoice has run out while the user decided, and signs a moment before', async () => {
    // An invoice of five minutes: it runs out before the package (ten minutes).
    const SHORT = NOW + 300_000;
    const short = lnurlInvoice({ expiresAt: SHORT });
    const handed = { ...(await fetchedInvoice()), bolt11: short };
    const late = await sendInvoice({
      lnurlInvoice: handed,
      row: invoiceSend(short),
      decide: () => {
        jest.setSystemTime(SHORT);
        return true;
      },
    });
    expect(late.confirm).toHaveBeenCalledTimes(1);
    expect(mismatch(late.state.error)).toBe('lnurl-expired');
    unsigned(late.harness);
    await late.harness.session.disconnect();
    jest.setSystemTime(NOW);
    const inTime = await sendInvoice({
      lnurlInvoice: handed,
      row: invoiceSend(short),
      decide: () => {
        jest.setSystemTime(SHORT - 1);
        return true;
      },
    });
    expect(inTime.harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await inTime.harness.session.disconnect();
  });
});
