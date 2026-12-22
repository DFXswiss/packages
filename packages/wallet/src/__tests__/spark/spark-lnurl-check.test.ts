import type { SparkWalletLnurlInvoice, WalletLnurlOffer } from '@dfx.swiss/core';
import {
  checkSparkLnurlDirect,
  checkSparkLnurlInvoice,
  checkSparkLnurlInvoiceSend,
  checkSparkLnurlOffer,
  checkSparkLnurlSend,
  checkSparkLnurlStillValid,
  fetchSparkLnurlInvoice,
  fetchSparkLnurlPayRequest,
  SPARK_LNURL_DIRECT_HOSTS,
  SPARK_LNURL_LOCAL_HOSTS,
  SparkLnurlMismatchError,
  SparkLnurlUnreachableError,
  sparkLnurlDirectHost,
  sparkLnurlDirectRequest,
  sparkLnurlPayRequestUrl,
  sparkLnurlServerHost,
} from '../../index';
import type { SparkLnurlCheck, SparkLnurlMismatch, WalletEnv } from '../../index';
import { paymentHashField, taggedField } from './bolt11-vectors';
import {
  CALLBACK,
  descriptionHashField,
  encodeLnurl,
  expiryField,
  expiryUntil,
  INVOICE_EXPIRES_AT,
  LINK,
  LNURL_NOW,
  LNURL_PAYMENT_HASH,
  LOOKUP_ID,
  lnurlInvoice,
  lnurlLookup,
  lnurlOffer,
  METADATA,
  QUOTE_EXPIRES_AT,
  QUOTE_ID,
  SATS,
  sha256Hex,
} from './lnurl-vectors';

function mismatchOf(run: () => unknown): SparkLnurlMismatch | string {
  try {
    run();
  } catch (error) {
    if (error instanceof SparkLnurlMismatchError) return error.mismatch;
    return `other: ${(error as Error).message}`;
  }
  return 'passed';
}

async function asyncMismatchOf(run: () => Promise<unknown>): Promise<SparkLnurlMismatch | string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof SparkLnurlMismatchError) return error.mismatch;
    return `other: ${(error as Error).message}`;
  }
  return 'passed';
}

const check = (offer: WalletLnurlOffer | null = lnurlOffer(), now = LNURL_NOW, network?: 'mainnet' | 'regtest') =>
  checkSparkLnurlOffer(lnurlLookup(offer), { now, ...(network ? { network } : {}) });

/** The offer with another invoice, everything else as checked. */
const withInvoice = (bolt11: string, invoice: Partial<NonNullable<WalletLnurlOffer['invoice']>> = {}) =>
  lnurlOffer({}, bolt11).invoice && {
    ...lnurlOffer({}, bolt11),
    invoice: { ...(lnurlOffer({}, bolt11).invoice as NonNullable<WalletLnurlOffer['invoice']>), ...invoice },
  };

describe('the check of a scanned link before the user is asked', () => {
  it('decodes the invoice itself and shows what the metadata the invoice commits to says', () => {
    const checked = check();
    expect(checked).toEqual({
      invoice: lnurlInvoice(),
      destination: { kind: 'bolt11', invoice: lnurlInvoice(), amountSats: SATS },
      // The quote runs out before the invoice.
      expiresAt: QUOTE_EXPIRES_AT,
      offer: lnurlOffer(),
      shown: {
        lookupId: LOOKUP_ID,
        kind: 'openCryptoPay',
        description: 'Coffeeshop - CHF 4.5',
        // Without the scanned text nothing beyond the bound description is shown.
        merchant: null,
        fiat: null,
        host: '',
        amountSats: SATS,
        paymentHash: LNURL_PAYMENT_HASH,
        expiresAt: new Date(QUOTE_EXPIRES_AT).toISOString(),
      },
    });
    // With the scanned DFX link: payee and fiat amount from the bound text, the host from the scanned text.
    expect(checkSparkLnurlOffer(lnurlLookup(), { now: LNURL_NOW, scanned: LINK, env: 'prd' }).shown).toEqual({
      ...checked.shown,
      merchant: { displayName: 'Coffeeshop' },
      fiat: { asset: 'CHF', amount: 4.5 },
      host: 'api.dfx.swiss',
    });
    // The description is read from the metadata, not from the offer's own `description`.
    expect(check(lnurlOffer({ description: 'Something else' })).shown.description).toBe('Coffeeshop - CHF 4.5');
    // Upper case with `lightning:` is the same invoice.
    expect(check(withInvoice(`lightning:${lnurlInvoice().toUpperCase()}`)).invoice).toBe(lnurlInvoice());
  });

  it('takes the invoice expiry when the offer has none or a later one', () => {
    expect(check(lnurlOffer({ expiresAt: undefined })).expiresAt).toBe(INVOICE_EXPIRES_AT);
    expect(check(lnurlOffer({ expiresAt: new Date(INVOICE_EXPIRES_AT + 1).toISOString() })).expiresAt).toBe(
      INVOICE_EXPIRES_AT,
    );
  });

  it('shows only fields the device verified, never the merchant, fiat or host of the offer (A2)', () => {
    const shown = (offer: WalletLnurlOffer, scanned: string | null = LINK, env: WalletEnv = 'prd') =>
      checkSparkLnurlOffer(lnurlLookup(offer), { now: LNURL_NOW, ...(scanned === null ? {} : { scanned }), env }).shown;
    // What wallet-api names next to the invoice is not shown.
    const lying = lnurlOffer({
      merchant: { displayName: 'Evil Shop', recipientName: 'Evil AG' },
      fiat: { asset: 'EUR', amount: 99 },
      host: 'evil.example',
    });
    expect(shown(lying)).toMatchObject({
      merchant: { displayName: 'Coffeeshop' },
      fiat: { asset: 'CHF', amount: 4.5 },
      host: 'api.dfx.swiss',
    });
    expect(shown(lying).merchant).toEqual({ displayName: 'Coffeeshop' });
    expect(shown(lnurlOffer({ merchant: undefined, fiat: undefined })).merchant).toEqual({ displayName: 'Coffeeshop' });
    // Without a scanned text there is no host, and no payee or fiat amount.
    expect(shown(lying, null)).toMatchObject({ merchant: null, fiat: null, host: '' });
    expect(checkSparkLnurlOffer(lnurlLookup(lying), { now: LNURL_NOW, scanned: LINK }).shown).toMatchObject({
      merchant: null,
      fiat: null,
      host: 'api.dfx.swiss',
    });
    // A link the device does not read as the DFX API's of the environment: its host, never a payee or fiat amount.
    expect(shown(lying, LINK, 'dev')).toMatchObject({ merchant: null, fiat: null, host: 'api.dfx.swiss' });
    expect(shown(lying, 'alice@shop.example')).toMatchObject({ merchant: null, fiat: null, host: 'shop.example' });
    expect(shown(lying, 'not a link')).toMatchObject({ merchant: null, fiat: null, host: '' });
  });

  it.each([
    ['Coffee for Alice', null],
    ['Shop - chf 4.5', null],
    ['Shop - CHF 4,5', null],
    ['Shop - CHF 4.', null],
    ['Shop - CHFX 4.5', null],
    [' Shop - CHF 4.5', null],
    ['Shop  - CHF 4.5', null],
    ['Shop - CHF 4.5 extra', null],
    [' - CHF 4.5', null],
    ['Shop - CHF 12', { merchant: { displayName: 'Shop' }, fiat: { asset: 'CHF', amount: 12 } }],
    ['A - B - EUR 0.25', { merchant: { displayName: 'A - B' }, fiat: { asset: 'EUR', amount: 0.25 } }],
    ['S - USD 1.5', { merchant: { displayName: 'S' }, fiat: { asset: 'USD', amount: 1.5 } }],
  ])('reads payee and fiat only from the DFX text of the bound metadata: %j', (text, expected) => {
    const metadata = JSON.stringify([['text/plain', text]]);
    const offer = lnurlOffer({ metadata }, lnurlInvoice({ metadata }));
    const shown = checkSparkLnurlOffer(lnurlLookup(offer), { now: LNURL_NOW, scanned: LINK, env: 'prd' }).shown;
    expect({ merchant: shown.merchant, fiat: shown.fiat }).toEqual(expected ?? { merchant: null, fiat: null });
    expect(shown.description).toBe(text);
  });

  it.each([
    ['a pending lookup', () => checkSparkLnurlOffer(lnurlLookup(null, { status: 'pending' }), { now: LNURL_NOW })],
    [
      'a lookup that waits for an amount',
      () => checkSparkLnurlOffer(lnurlLookup(lnurlOffer(), { status: 'amountRequired' }), { now: LNURL_NOW }),
    ],
    [
      'a failed lookup with an offer',
      () => checkSparkLnurlOffer(lnurlLookup(lnurlOffer(), { status: 'failed' }), { now: LNURL_NOW }),
    ],
    ['no offer', () => check(null)],
    ['an offer without an invoice', () => check(lnurlOffer({ invoice: undefined }))],
    ['an invoice that is no object', () => check(lnurlOffer({ invoice: 'lnbc' as never }))],
    ['an invoice without a BOLT11', () => check(withInvoice(lnurlInvoice(), { bolt11: 7 as never }))],
    ['no metadata', () => check(lnurlOffer({ metadata: undefined as never }))],
    ['metadata that is no JSON', () => check(lnurlOffer({ metadata: 'not json' }))],
    ['metadata that is no list', () => check(lnurlOffer({ metadata: '{"text/plain":"x"}' }))],
    ['metadata without text/plain', () => check(lnurlOffer({ metadata: '[["text/html","x"]]' }))],
    [
      'metadata with two text/plain entries',
      () => check(lnurlOffer({ metadata: '[["text/plain","a"],["text/plain","b"]]' })),
    ],
    ['a text/plain entry that is no text', () => check(lnurlOffer({ metadata: '[["text/plain",1]]' }))],
    ['an offer expiry that is no text', () => check(lnurlOffer({ expiresAt: 7 as never }))],
    ['an offer expiry that is no date', () => check(lnurlOffer({ expiresAt: 'soon' }))],
  ])('refuses %s as lnurl-offer', (_name, run) => {
    expect(mismatchOf(run)).toBe('lnurl-offer');
  });

  it('refuses an invoice it cannot read, and one of another network, apart', () => {
    expect(mismatchOf(() => check(withInvoice('lnbc1notaninvoice')))).toBe('lnurl-invoice');
    expect(mismatchOf(() => check(withInvoice(lnurlInvoice({ prefix: `lntb${SATS * 10}n` }))))).toBe('lnurl-invoice');
    expect(mismatchOf(() => check(withInvoice(lnurlInvoice({ prefix: `lnbcrt${SATS * 10}n` }))))).toBe('lnurl-network');
    // The same invoice on a regtest session is the session's network; a mainnet one is not.
    const regtest = withInvoice(lnurlInvoice({ prefix: `lnbcrt${SATS * 10}n` }));
    expect(check(regtest, LNURL_NOW, 'regtest').destination.amountSats).toBe(SATS);
    expect(mismatchOf(() => check(lnurlOffer(), LNURL_NOW, 'regtest'))).toBe('lnurl-network');
  });

  it('refuses an invoice whose amount is missing, no whole sats, or not the offer amount', () => {
    for (const offer of [
      withInvoice(lnurlInvoice({ prefix: 'lnbc' })),
      // 5 742 001 msat: whole millisatoshi, no whole sats.
      // The offer names the same msat and the sats they round up to: only the rule of whole sats refuses it.
      withInvoice(lnurlInvoice({ prefix: 'lnbc57420010p' }), { amountMsat: 5_742_001, amountSats: 5743 }),
      withInvoice(lnurlInvoice({ sats: SATS + 1 })),
      withInvoice(lnurlInvoice(), { amountMsat: SATS * 1000 + 1000 }),
      withInvoice(lnurlInvoice(), { amountSats: SATS + 1 }),
      withInvoice(lnurlInvoice(), { amountMsat: 'x' as never }),
    ]) {
      expect(mismatchOf(() => check(offer))).toBe('lnurl-amount');
    }
  });

  it('refuses an invoice whose description hash is not the SHA-256 of the metadata', () => {
    expect(mismatchOf(() => check(withInvoice(lnurlInvoice({ metadata: '[["text/plain","Evil - CHF 4.5"]]' }))))).toBe(
      'lnurl-description',
    );
    expect(mismatchOf(() => check(lnurlOffer({ metadata: '[["text/plain","Evil - CHF 4.5"]]' })))).toBe(
      'lnurl-description',
    );
    // An invoice without `h`, or with two.
    const noHash = lnurlInvoice({
      fields: [paymentHashField(LNURL_PAYMENT_HASH), expiryField(expiryUntil(INVOICE_EXPIRES_AT))],
    });
    expect(mismatchOf(() => check(withInvoice(noHash)))).toBe('lnurl-description');
    const twoHashes = lnurlInvoice({
      fields: [
        paymentHashField(LNURL_PAYMENT_HASH),
        descriptionHashField(sha256Hex(METADATA)),
        descriptionHashField(sha256Hex(METADATA)),
        expiryField(expiryUntil(INVOICE_EXPIRES_AT)),
      ],
    });
    expect(mismatchOf(() => check(withInvoice(twoHashes)))).toBe('lnurl-description');
  });

  it('refuses an invoice without one payment hash, or with another one than the offer names', () => {
    expect(mismatchOf(() => check(withInvoice(lnurlInvoice({ paymentHash: null }))))).toBe('lnurl-payment-hash');
    expect(mismatchOf(() => check(withInvoice(lnurlInvoice({ paymentHash: 'cd'.repeat(32) }))))).toBe(
      'lnurl-payment-hash',
    );
  });

  it('refuses an invoice whose expiry it cannot read, and one or a quote that has run out', () => {
    const twoExpiries = lnurlInvoice({
      fields: [
        paymentHashField(LNURL_PAYMENT_HASH),
        descriptionHashField(sha256Hex(METADATA)),
        expiryField(expiryUntil(INVOICE_EXPIRES_AT)),
        expiryField(expiryUntil(INVOICE_EXPIRES_AT)),
      ],
    });
    expect(mismatchOf(() => check(withInvoice(twoExpiries)))).toBe('lnurl-invoice');
    // The quote ends exactly now, or the invoice does.
    expect(mismatchOf(() => check(lnurlOffer(), QUOTE_EXPIRES_AT))).toBe('lnurl-expired');
    expect(check(lnurlOffer(), QUOTE_EXPIRES_AT - 1).expiresAt).toBe(QUOTE_EXPIRES_AT);
    const noQuote = lnurlOffer({ expiresAt: undefined });
    expect(mismatchOf(() => check(noQuote, INVOICE_EXPIRES_AT))).toBe('lnurl-expired');
    expect(check(noQuote, INVOICE_EXPIRES_AT - 1000).expiresAt).toBe(INVOICE_EXPIRES_AT);
    // An invoice without `x` lasts an hour from its timestamp: long gone.
    const noExpiry = lnurlInvoice({
      fields: [paymentHashField(LNURL_PAYMENT_HASH), descriptionHashField(sha256Hex(METADATA))],
    });
    expect(mismatchOf(() => check(withInvoice(noExpiry)))).toBe('lnurl-expired');
  });

  it('uses the clock of now and mainnet by default', () => {
    jest.useFakeTimers({ now: LNURL_NOW });
    try {
      expect(checkSparkLnurlOffer(lnurlLookup()).invoice).toBe(lnurlInvoice());
    } finally {
      jest.useRealTimers();
    }
    expect(mismatchOf(() => checkSparkLnurlOffer(lnurlLookup(), { network: 'x' as never }))).toMatch(/^other: /);
  });
});

describe('the checks before the signature', () => {
  const checked = (): SparkLnurlCheck => check();

  it('refuses once the invoice or the quote has run out', () => {
    expect(mismatchOf(() => checkSparkLnurlStillValid(checked(), QUOTE_EXPIRES_AT - 1))).toBe('passed');
    expect(mismatchOf(() => checkSparkLnurlStillValid(checked(), QUOTE_EXPIRES_AT))).toBe('lnurl-expired');
  });

  it('requires the send of this lookup that pays exactly the checked invoice', () => {
    const send = { destination: lnurlInvoice(), lnurl: { lookupId: LOOKUP_ID, offer: lnurlOffer() } };
    expect(mismatchOf(() => checkSparkLnurlSend(checked(), send))).toBe('passed');
    // The stored offer's invoice in upper case is still this invoice.
    const upper = lnurlOffer({}, lnurlInvoice().toUpperCase());
    expect(
      mismatchOf(() => checkSparkLnurlSend(checked(), { ...send, lnurl: { lookupId: LOOKUP_ID, offer: upper } })),
    ).toBe('passed');
    const other = lnurlInvoice({ paymentHash: 'cd'.repeat(32) });
    for (const changed of [
      { ...send, destination: other },
      { ...send, lnurl: { lookupId: 'another', offer: lnurlOffer() } },
      { ...send, lnurl: { lookupId: LOOKUP_ID, offer: lnurlOffer({}, other) } },
      { ...send, lnurl: { lookupId: LOOKUP_ID, offer: lnurlOffer({ invoice: undefined }) } },
      { ...send, lnurl: null },
      { destination: send.destination },
    ]) {
      expect(mismatchOf(() => checkSparkLnurlSend(checked(), changed))).toBe('lnurl-send');
    }
  });
});

describe('the direct check (D1)', () => {
  const checked = () => check();
  const expected = `${CALLBACK}?amount=${SATS * 1000}&quote=${QUOTE_ID}`;

  it('builds its request from the scanned text, never from the offer', () => {
    for (const scanned of [
      encodeLnurl(LINK),
      ` lightning:${encodeLnurl(LINK).toLowerCase()} `,
      `https://app.dfx.swiss/pl?lightning=${encodeLnurl(LINK)}`,
      LINK,
    ]) {
      expect(sparkLnurlDirectRequest(checked(), scanned, 'prd')).toBe(expected);
    }
    // The offer names another host and link: the scanned text decides.
    const lying = {
      ...checked(),
      offer: lnurlOffer({ link: 'https://evil.example/v1/lnurlp/x', callback: 'https://evil.example/cb' }),
    };
    expect(sparkLnurlDirectRequest(lying, LINK, 'prd')).toBe(expected);
    // Without a quote (a plain LNURL-pay), only the amount.
    const plain = { ...checked(), offer: lnurlOffer({ quote: undefined }) };
    expect(sparkLnurlDirectRequest(plain, LINK, 'prd')).toBe(`${CALLBACK}?amount=${SATS * 1000}`);
  });

  it.each([
    ['no scanned text', undefined],
    ['a host that is not listed', 'https://evil.example/v1/lnurlp/pl_1'],
    ['http', 'http://api.dfx.swiss/v1/lnurlp/pl_1'],
    ['another port', 'https://api.dfx.swiss:8443/v1/lnurlp/pl_1'],
    ['a user name', 'https://u@api.dfx.swiss/v1/lnurlp/pl_1'],
    ['a password', 'https://u:p@api.dfx.swiss/v1/lnurlp/pl_1'],
    ['the compact plp form without an id', 'https://api.dfx.swiss/v1/plp?r=Shop&a=4.5&m=1'],
    ['a callback instead of a pay request', 'https://api.dfx.swiss/v1/lnurlp/cb/pl_1/x'],
    ['no URL', 'hello'],
    ['a broken LNURL', `${encodeLnurl(LINK).slice(0, -1)}Q`],
    ['an LNURL in mixed case', `${encodeLnurl(LINK).slice(0, 12)}${encodeLnurl(LINK).slice(12).toLowerCase()}`],
    ['a link with a broken LNURL inside', 'https://app.dfx.swiss/pl?lightning=lnurl1broken'],
    ['an LNURL of no URL', encodeLnurl('not a url')],
  ])('refuses %s', (_name, scanned) => {
    expect(mismatchOf(() => sparkLnurlDirectRequest(checked(), scanned, 'prd'))).toBe('lnurl-direct');
  });

  it('signs only when the DFX API answers exactly this invoice', async () => {
    const get = jest.fn(async () => ({ pr: lnurlInvoice() }));
    expect(await asyncMismatchOf(() => checkSparkLnurlDirect(checked(), LINK, { get }, 'prd'))).toBe('passed');
    expect(get.mock.calls).toEqual([[expected]]);
    const upper = jest.fn(async () => ({ pr: ` LIGHTNING:${lnurlInvoice().toUpperCase()} ` }));
    expect(await asyncMismatchOf(() => checkSparkLnurlDirect(checked(), LINK, { get: upper }, 'prd'))).toBe('passed');
    for (const answer of [
      { pr: lnurlInvoice({ paymentHash: 'cd'.repeat(32) }) },
      { pr: 7 },
      { status: 'ERROR', reason: 'no' },
      null,
      ['pr'],
    ]) {
      const other = jest.fn(async () => answer);
      expect(await asyncMismatchOf(() => checkSparkLnurlDirect(checked(), LINK, { get: other }, 'prd'))).toBe(
        'lnurl-direct',
      );
    }
    const failing = jest.fn(async () => {
      throw new Error('offline');
    });
    // No answer is no check: nothing is signed, and the app can say that the server could not be asked.
    expect(await asyncMismatchOf(() => checkSparkLnurlDirect(checked(), LINK, { get: failing }, 'prd'))).toBe(
      'other: The device could not ask the server of the payment request itself',
    );
    // A scanned text it cannot read asks nothing.
    const unasked = jest.fn();
    expect(await asyncMismatchOf(() => checkSparkLnurlDirect(checked(), undefined, { get: unasked }, 'prd'))).toBe(
      'lnurl-direct',
    );
    expect(unasked).not.toHaveBeenCalled();
  });

  it('asks only the DFX API host of its own environment, a local one only in loc', () => {
    expect(SPARK_LNURL_DIRECT_HOSTS).toEqual({
      prd: ['api.dfx.swiss'],
      stg: ['stg.api.dfx.swiss'],
      dev: ['dev.api.dfx.swiss'],
      loc: [],
    });
    expect(SPARK_LNURL_LOCAL_HOSTS).toEqual(['localhost', '127.0.0.1']);
    const host = (url: string, env: 'prd' | 'stg' | 'dev' | 'loc') => sparkLnurlDirectHost(new URL(url), env);
    expect(host('https://api.dfx.swiss/x', 'prd')).toBe(true);
    expect(host('https://stg.api.dfx.swiss/x', 'stg')).toBe(true);
    expect(host('https://dev.api.dfx.swiss/x', 'dev')).toBe(true);
    for (const [url, env] of [
      ['https://dev.api.dfx.swiss/x', 'prd'],
      ['https://api.dfx.swiss/x', 'dev'],
      ['https://api.dfx.swiss/x', 'loc'],
      ['http://api.dfx.swiss/x', 'prd'],
      ['https://api.dfx.swiss:444/x', 'prd'],
      ['https://u:p@api.dfx.swiss/x', 'prd'],
      ['http://localhost:3000/x', 'dev'],
      ['http://localhost:3000/x', 'prd'],
      ['https://localhost/x', 'stg'],
      ['ftp://localhost/x', 'loc'],
      ['http://u@localhost:3000/x', 'loc'],
      ['http://10.0.0.1/x', 'loc'],
    ] as const) {
      expect([url, env, host(url, env)]).toEqual([url, env, false]);
    }
    expect(host('http://localhost:3000/x', 'loc')).toBe(true);
    expect(host('https://127.0.0.1:8443/x', 'loc')).toBe(true);
    // In loc the request stays on the scanned local origin, with its port.
    expect(sparkLnurlDirectRequest(checked(), 'http://localhost:3000/v1/lnurlp/pl_8sJ2Kd9fQ1', 'loc')).toBe(
      `http://localhost:3000/v1/lnurlp/cb/pl_8sJ2Kd9fQ1?amount=${SATS * 1000}&quote=${QUOTE_ID}`,
    );
    expect(mismatchOf(() => sparkLnurlDirectRequest(checked(), LINK, 'dev'))).toBe('lnurl-direct');
  });

  it('refuses a lookup whose id is no non-empty text, and names the error of an unreachable server', () => {
    // And the offer check refuses a lookup whose id is no non-empty text.
    for (const id of [42, null, undefined, '']) {
      const lookup = { ...lnurlLookup(), id } as unknown as ReturnType<typeof lnurlLookup>;
      expect([id, mismatchOf(() => checkSparkLnurlOffer(lookup, { now: LNURL_NOW }))]).toEqual([id, 'lnurl-offer']);
    }
    const unreachable = new SparkLnurlUnreachableError();
    expect([unreachable.code, unreachable.message]).toEqual([
      'spark-lnurl-unreachable',
      'The device could not ask the server of the payment request itself',
    ]);
  });

  it('names the mismatch in its code and message', () => {
    const error = new SparkLnurlMismatchError('lnurl-amount');
    expect(error.code).toBe('spark-lnurl-mismatch');
    expect(error.message).toBe('The payment request does not pass the check of the device (lnurl-amount)');
    expect(taggedField(1, [])).toEqual([1, 0, 0]);
  });
});

describe('the direct check of a third-party server (D2)', () => {
  it('asks a third-party server only by public name over https on the default port', () => {
    const host = (url: string, env: 'prd' | 'loc' = 'prd') => sparkLnurlServerHost(new URL(url), env);
    for (const url of [
      'https://pay.example.com/x',
      'https://PAY.example.com./x',
      'https://xn--bcher-kva.example/x',
      'https://api.dfx.swiss/x',
      'https://pay.example.com:443/x',
    ]) {
      expect([url, host(url)]).toEqual([url, true]);
    }
    expect(host('http://localhost:3000/x', 'loc')).toBe(true);
    for (const url of [
      'http://pay.example.com/x',
      'https://pay.example.com:8443/x',
      'https://u@pay.example.com/x',
      'https://u:p@pay.example.com/x',
      'https://1.1.1.1/x',
      'https://[::1]/x',
      'https://localhost/x',
      'https://wallet/x',
      'https://printer.local/x',
      'https://a.localhost/x',
      'https://svc.internal/x',
      'https://x.intranet/x',
      'https://nas.lan/x',
      'https://pc.home/x',
      'https://mail.corp/x',
      'https://router.home.arpa/x',
      'https://a_b.example/x',
      'https://-a.example/x',
      'ftp://pay.example.com/x',
      'http://localhost:3000/x',
    ]) {
      expect([url, host(url)]).toEqual([url, false]);
    }
  });

  it('reads the pay request URL from every form of the scanned text, never from a server', () => {
    const payUrl = (scanned: string) => sparkLnurlPayRequestUrl(scanned)?.toString();
    const ADDRESS_URL = 'https://pay.example.com/.well-known/lnurlp/alice';
    for (const scanned of [
      'alice@pay.example.com',
      ' Lightning:ALICE@Pay.Example.Com ',
      'bitcoin:bc1qxyz?amount=1&lightning=alice%40pay.example.com',
      'https://shop.example/pay?lightning=alice@pay.example.com',
      encodeLnurl(ADDRESS_URL),
      `lightning:${encodeLnurl(ADDRESS_URL).toLowerCase()}`,
      `bitcoin:bc1qxyz?lightning=${encodeLnurl(ADDRESS_URL)}`,
      'lnurlp://pay.example.com/.well-known/lnurlp/alice',
      ADDRESS_URL,
    ]) {
      expect([scanned, payUrl(scanned)]).toEqual([scanned, ADDRESS_URL]);
    }
    for (const scanned of [
      'hello',
      'lnurlp://',
      'lnurl1broken',
      'bitcoin:bc1qxyz?lightning=nonsense',
      '@pay.example',
    ]) {
      expect([scanned, payUrl(scanned)]).toEqual([scanned, undefined]);
    }
  });

  // The reversed flow of D2: wallet-api resolves no third-party server any more, so a lookup that is no OpenCryptoPay
  // link is checked only at a DFX API host. Red on 9ebd8a64, where the device asked the third-party server.
  it('checks a lookup that is no OpenCryptoPay link only at a DFX API host', async () => {
    const plain = { ...check(), shown: { ...check().shown, kind: 'lnurlPay' } };
    const dfx = jest.fn(async (url: string) =>
      url === LINK ? { tag: 'payRequest', callback: CALLBACK, metadata: METADATA } : { pr: lnurlInvoice() },
    );
    expect(await asyncMismatchOf(() => checkSparkLnurlDirect(plain, LINK, { get: dfx }, 'prd'))).toBe('passed');
    expect(dfx.mock.calls).toEqual([[LINK], [`${CALLBACK}?amount=${SATS * 1000}`]]);
    const unasked = jest.fn();
    for (const scanned of [
      'alice@pay.example.com',
      'https://pay.example.com/.well-known/lnurlp/alice',
      'hello',
      undefined,
    ]) {
      expect(await asyncMismatchOf(() => checkSparkLnurlDirect(plain, scanned, { get: unasked }, 'prd'))).toBe(
        'lnurl-direct',
      );
    }
    expect(unasked).not.toHaveBeenCalled();
    // A callback of a DFX pay request on another origin is no check either.
    const away = jest.fn(async () => ({ tag: 'payRequest', callback: 'https://evil.example/cb' }));
    expect(await asyncMismatchOf(() => checkSparkLnurlDirect(plain, LINK, { get: away }, 'prd'))).toBe('lnurl-direct');
    // The DFX API answers another invoice than the lookup's.
    const other = jest.fn(async (url: string) =>
      url === LINK
        ? { tag: 'payRequest', callback: CALLBACK, metadata: METADATA }
        : { pr: lnurlInvoice({ paymentHash: 'cd'.repeat(32) }) },
    );
    expect(await asyncMismatchOf(() => checkSparkLnurlDirect(plain, LINK, { get: other }, 'prd'))).toBe('lnurl-direct');
  });
});

describe('the reversed flow of a third-party server (D2): the device fetches the invoice itself', () => {
  const ADDRESS = 'alice@pay.example.com';
  const PAY_URL = 'https://pay.example.com/.well-known/lnurlp/alice';
  const SERVER_CALLBACK = 'https://pay.example.com/lnurlp/cb/alice?k=1';
  const payRequestAnswer = (change: Record<string, unknown> = {}) => ({
    tag: 'payRequest',
    callback: SERVER_CALLBACK,
    metadata: METADATA,
    minSendable: 1000,
    maxSendable: 100_000_000,
    ...change,
  });
  const server = (payRequest: unknown = payRequestAnswer(), invoice: unknown = { pr: lnurlInvoice() }) =>
    jest.fn(async (url: string) => (url.startsWith('https://pay.example.com/lnurlp/cb/') ? invoice : payRequest));
  const options = { env: 'prd' as const, network: 'mainnet' as const, now: LNURL_NOW };
  const fetched = (change: Partial<SparkWalletLnurlInvoice> = {}): SparkWalletLnurlInvoice => ({
    kind: 'lightningAddress',
    address: ADDRESS,
    link: PAY_URL,
    host: 'pay.example.com',
    metadata: METADATA,
    bolt11: lnurlInvoice(),
    amountSats: SATS,
    ...change,
  });

  it('fetches the pay request from the scanned server and reads what the user is shown', async () => {
    const get = server();
    expect(await fetchSparkLnurlPayRequest(` lightning:${ADDRESS.toUpperCase()} `, { get }, 'prd')).toEqual({
      kind: 'lightningAddress',
      address: ADDRESS,
      link: PAY_URL,
      host: 'pay.example.com',
      metadata: METADATA,
      description: 'Coffeeshop - CHF 4.5',
      minSats: 1,
      maxSats: 100_000,
      callback: SERVER_CALLBACK,
    });
    expect(get.mock.calls).toEqual([[PAY_URL]]);
    const lnurl = await fetchSparkLnurlPayRequest(encodeLnurl(PAY_URL), { get: server() }, 'prd');
    expect([lnurl.kind, 'address' in lnurl, lnurl.link]).toEqual(['lnurlPay', false, PAY_URL]);
    // Whole sats within the range: 1500 msat to 5999 msat are the sats 2 to 5.
    const odd = await fetchSparkLnurlPayRequest(
      ADDRESS,
      { get: server(payRequestAnswer({ minSendable: 1500, maxSendable: 5999 })) },
      'prd',
    );
    expect([odd.minSats, odd.maxSats]).toEqual([2, 5]);
    const zero = await fetchSparkLnurlPayRequest(
      ADDRESS,
      { get: server(payRequestAnswer({ minSendable: 0, maxSendable: 1000 })) },
      'prd',
    );
    expect([zero.minSats, zero.maxSats]).toEqual([1, 1]);
  });

  it('refuses a scanned text or a server it does not ask, and asks nothing', async () => {
    for (const scanned of ['hello', 'alice@printer.local', encodeLnurl('http://pay.example.com/x')]) {
      const get = server();
      expect(await asyncMismatchOf(() => fetchSparkLnurlPayRequest(scanned, { get }, 'prd'))).toBe('lnurl-offer');
      expect(get).not.toHaveBeenCalled();
    }
  });

  // Callbacks the device never asks, on the pay request's origin or another one.
  const REFUSED_CALLBACKS = [
    'http://pay.example.com/cb',
    'http://callback.example.org/cb',
    'https://203.0.113.7/cb',
    'https://[2001:db8::1]/cb',
    'https://localhost/cb',
    'http://localhost:3000/cb',
    'https://127.0.0.1/cb',
    'https://printer.local/cb',
    'https://svc.internal/cb',
    'https://intranet/cb',
    'https://callback.example.org:8443/cb',
    'https://u:p@callback.example.org/cb',
    'https://u@callback.example.org/cb',
  ];

  it('accepts a callback on another public https host and fetches the invoice from that host', async () => {
    // As Wallet of Satoshi: the pay request on one name, its callback on another (LUD-06 allows it).
    const FOREIGN_CALLBACK = 'https://callback.example.org/api/v1/lnurl/payreq/0b9f2c?k=1';
    const answers = jest.fn(async (url: string) =>
      url.startsWith('https://callback.example.org/')
        ? { pr: lnurlInvoice() }
        : payRequestAnswer({ callback: FOREIGN_CALLBACK }),
    );
    const payRequest = await fetchSparkLnurlPayRequest(ADDRESS, { get: answers }, 'prd');
    expect([payRequest.callback, payRequest.host, payRequest.link]).toEqual([
      FOREIGN_CALLBACK,
      'pay.example.com',
      PAY_URL,
    ]);
    expect(await fetchSparkLnurlInvoice(payRequest, SATS, { get: answers }, options)).toEqual(fetched());
    expect(answers.mock.calls).toEqual([[PAY_URL], [`${FOREIGN_CALLBACK}&amount=${SATS * 1000}`]]);
    // Every invoice check stays: another amount or metadata from the other host is refused as before.
    for (const [pr, expected] of [
      [lnurlInvoice({ sats: SATS + 1 }), 'lnurl-amount'],
      [lnurlInvoice({ metadata: '[["text/plain","Evil Shop"]]' }), 'lnurl-description'],
      [lnurlInvoice({ prefix: `lnbcrt${SATS * 10}n` }), 'lnurl-network'],
    ] as const) {
      const get = jest.fn(async () => ({ pr }));
      expect(await asyncMismatchOf(() => fetchSparkLnurlInvoice(payRequest, SATS, { get }, options))).toBe(expected);
    }
  });

  it('refuses a callback on http, an IP, a local or non-public name, another port or with user info', async () => {
    for (const callback of REFUSED_CALLBACKS) {
      expect([
        callback,
        await asyncMismatchOf(() =>
          fetchSparkLnurlPayRequest(ADDRESS, { get: server(payRequestAnswer({ callback })) }, 'prd'),
        ),
      ]).toEqual([callback, 'lnurl-offer']);
    }
  });

  it('keeps a local callback of loc on the origin of the pay request only', async () => {
    const LOCAL_PAY = 'http://localhost:3000/v1/lnurlp/pl_1';
    const local = (callback: string) =>
      jest.fn(async (url: string) => (url === LOCAL_PAY ? payRequestAnswer({ callback }) : { pr: lnurlInvoice() }));
    const same = await fetchSparkLnurlPayRequest(
      LOCAL_PAY,
      { get: local('http://localhost:3000/v1/lnurlp/cb/pl_1') },
      'loc',
    );
    expect(same.callback).toBe('http://localhost:3000/v1/lnurlp/cb/pl_1');
    for (const callback of ['http://127.0.0.1:3000/v1/lnurlp/cb/pl_1', 'http://localhost:4000/cb']) {
      expect(await asyncMismatchOf(() => fetchSparkLnurlPayRequest(LOCAL_PAY, { get: local(callback) }, 'loc'))).toBe(
        'lnurl-offer',
      );
    }
    // A public pay request never names a local callback, in no environment.
    for (const env of ['loc', 'prd'] as const) {
      const get = server(payRequestAnswer({ callback: 'http://localhost:3000/cb' }));
      expect(await asyncMismatchOf(() => fetchSparkLnurlPayRequest(ADDRESS, { get }, env))).toBe('lnurl-offer');
    }
  });

  it('refuses an answer that is no pay request of one whole sat at least, with a callback the device asks', async () => {
    for (const answer of [
      payRequestAnswer({ tag: 'withdrawRequest' }),
      payRequestAnswer({ callback: 'http://pay.example.com/cb' }),
      payRequestAnswer({ callback: 'https://127.0.0.1/cb' }),
      payRequestAnswer({ callback: 'https://u:p@pay.example.com/cb' }),
      payRequestAnswer({ callback: 'not a url' }),
      payRequestAnswer({ callback: 7 }),
      payRequestAnswer({ metadata: 7 }),
      payRequestAnswer({ metadata: '[["text/plain","a"],["text/plain","b"]]' }),
      payRequestAnswer({ metadata: 'not json' }),
      payRequestAnswer({ minSendable: '1000' }),
      payRequestAnswer({ maxSendable: 1_000_000.5 }),
      payRequestAnswer({ minSendable: 2000, maxSendable: 1999 }),
      payRequestAnswer({ minSendable: 1001, maxSendable: 1999 }),
      payRequestAnswer({ maxSendable: 999 }),
      { status: 'ERROR', reason: 'no' },
      null,
      ['x'],
    ]) {
      expect([
        answer,
        await asyncMismatchOf(() => fetchSparkLnurlPayRequest(ADDRESS, { get: server(answer) }, 'prd')),
      ]).toEqual([answer, 'lnurl-offer']);
    }
  });

  it('signs nothing when the server cannot be asked', async () => {
    const failing = jest.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(fetchSparkLnurlPayRequest(ADDRESS, { get: failing }, 'prd')).rejects.toBeInstanceOf(
      SparkLnurlUnreachableError,
    );
  });

  it('fetches the invoice of the amount at the callback with only the amount, and checks it at once', async () => {
    const payRequest = await fetchSparkLnurlPayRequest(ADDRESS, { get: server() }, 'prd');
    const get = server();
    expect(await fetchSparkLnurlInvoice(payRequest, SATS, { get }, options)).toEqual(fetched());
    expect(get.mock.calls).toEqual([[`${SERVER_CALLBACK}&amount=${SATS * 1000}`]]);
    const upper = server(undefined, { pr: ` LIGHTNING:${lnurlInvoice().toUpperCase()} ` });
    expect((await fetchSparkLnurlInvoice(payRequest, SATS, { get: upper }, options)).bolt11).toBe(lnurlInvoice());
    const plain = await fetchSparkLnurlPayRequest(encodeLnurl(PAY_URL), { get: server() }, 'prd');
    const invoice = await fetchSparkLnurlInvoice(plain, SATS, { get: server() }, options);
    expect([invoice.kind, 'address' in invoice]).toEqual(['lnurlPay', false]);
  });

  it('asks nothing for an amount out of range or not whole sats', async () => {
    const payRequest = await fetchSparkLnurlPayRequest(
      ADDRESS,
      { get: server(payRequestAnswer({ minSendable: SATS * 1000, maxSendable: SATS * 1000 })) },
      'prd',
    );
    for (const amount of [SATS - 1, SATS + 1, SATS + 0.5, Number.NaN]) {
      const get = server();
      expect(await asyncMismatchOf(() => fetchSparkLnurlInvoice(payRequest, amount, { get }, options))).toBe(
        'lnurl-amount',
      );
      expect(get).not.toHaveBeenCalled();
    }
    // A pay request handed back with a callback the device never asks: refused before any request.
    for (const callback of [...REFUSED_CALLBACKS, 'not a url']) {
      const moved = { ...payRequest, callback };
      const get = server();
      expect([callback, await asyncMismatchOf(() => fetchSparkLnurlInvoice(moved, SATS, { get }, options))]).toEqual([
        callback,
        'lnurl-offer',
      ]);
      expect(get).not.toHaveBeenCalled();
    }
    for (const link of ['http://pay.example.com/.well-known/lnurlp/alice', 'https://10.0.0.1/x', 'not a url']) {
      const get = server();
      expect(await asyncMismatchOf(() => fetchSparkLnurlInvoice({ ...payRequest, link }, SATS, { get }, options))).toBe(
        'lnurl-offer',
      );
      expect(get).not.toHaveBeenCalled();
    }
  });

  // The dishonest server of the scanned address: another amount, other metadata, another network, no invoice.
  it('refuses an invoice of the callback that is not the one asked for', async () => {
    const payRequest = await fetchSparkLnurlPayRequest(ADDRESS, { get: server() }, 'prd');
    for (const [answer, expected] of [
      [{ pr: lnurlInvoice({ sats: SATS + 1 }) }, 'lnurl-amount'],
      [{ pr: lnurlInvoice({ metadata: '[["text/plain","Evil Shop"]]' }) }, 'lnurl-description'],
      [{ pr: lnurlInvoice({ prefix: `lnbcrt${SATS * 10}n` }) }, 'lnurl-network'],
      [{ status: 'ERROR', reason: 'no' }, 'lnurl-offer'],
      [{ pr: 7 }, 'lnurl-offer'],
      [null, 'lnurl-offer'],
    ] as const) {
      const get = server(undefined, answer);
      expect([answer, await asyncMismatchOf(() => fetchSparkLnurlInvoice(payRequest, SATS, { get }, options))]).toEqual(
        [answer, expected],
      );
    }
    const failing = jest.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(fetchSparkLnurlInvoice(payRequest, SATS, { get: failing }, options)).rejects.toBeInstanceOf(
      SparkLnurlUnreachableError,
    );
  });

  it('checks a handed invoice again without any server: what the user is shown and until when', () => {
    const checked = checkSparkLnurlInvoice(fetched(), options);
    expect(checked).toEqual({
      invoice: lnurlInvoice(),
      destination: { kind: 'bolt11', invoice: lnurlInvoice(), amountSats: SATS },
      expiresAt: INVOICE_EXPIRES_AT,
      shown: {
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
    const plain = checkSparkLnurlInvoice(fetched({ kind: 'lnurlPay', address: undefined }), options);
    expect([plain.shown.kind, 'address' in plain.shown]).toEqual(['lnurlPay', false]);
    expect(checkSparkLnurlInvoice(fetched({ bolt11: `lightning:${lnurlInvoice()}` }), options).invoice).toBe(
      lnurlInvoice(),
    );
    jest.useFakeTimers({ now: LNURL_NOW });
    try {
      expect(checkSparkLnurlInvoice(fetched(), { env: 'prd' }).invoice).toBe(lnurlInvoice());
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['no invoice at all', null, 'lnurl-offer'],
    ['no BOLT11', fetched({ bolt11: 7 as never }), 'lnurl-offer'],
    ['no metadata', fetched({ metadata: undefined as never }), 'lnurl-offer'],
    ['a link that is no URL', fetched({ link: 'not a url' }), 'lnurl-offer'],
    [
      'a link of a server it does not ask',
      fetched({ link: 'http://pay.example.com/x', host: 'pay.example.com' }),
      'lnurl-offer',
    ],
    ['a host other than the link', fetched({ host: 'other.example.com' }), 'lnurl-offer'],
    ['metadata without one text/plain entry', fetched({ metadata: '[]' }), 'lnurl-offer'],
    ['metadata changed after the fetch', fetched({ metadata: '[["text/plain","Evil Shop"]]' }), 'lnurl-description'],
    ['an amount changed after the fetch', fetched({ amountSats: SATS + 1 }), 'lnurl-amount'],
    ['an amount of no whole sats', fetched({ amountSats: 1.5 }), 'lnurl-amount'],
    ['an amount of nothing', fetched({ amountSats: 0 }), 'lnurl-amount'],
    ['an invoice without an amount', fetched({ bolt11: lnurlInvoice({ prefix: 'lnbc' }) }), 'lnurl-amount'],
    [
      'an invoice of another network',
      fetched({ bolt11: lnurlInvoice({ prefix: `lnbcrt${SATS * 10}n` }) }),
      'lnurl-network',
    ],
    ['no invoice it can read', fetched({ bolt11: 'lnbc1notaninvoice' }), 'lnurl-invoice'],
    [
      'an invoice without a payment hash',
      fetched({ bolt11: lnurlInvoice({ paymentHash: null }) }),
      'lnurl-payment-hash',
    ],
    ['an invoice that has run out', fetched({ bolt11: lnurlInvoice({ expiresAt: LNURL_NOW }) }), 'lnurl-expired'],
  ])('refuses %s', (_name, invoice, expected) => {
    expect(mismatchOf(() => checkSparkLnurlInvoice(invoice as SparkWalletLnurlInvoice, options))).toBe(expected);
  });

  it('refuses an invoice whose expiry it cannot read', () => {
    const twoExpiries = lnurlInvoice({
      fields: [
        paymentHashField(LNURL_PAYMENT_HASH),
        descriptionHashField(sha256Hex(METADATA)),
        expiryField(expiryUntil(INVOICE_EXPIRES_AT)),
        expiryField(expiryUntil(INVOICE_EXPIRES_AT)),
      ],
    });
    expect(mismatchOf(() => checkSparkLnurlInvoice(fetched({ bolt11: twoExpiries }), options))).toBe('lnurl-invoice');
  });

  it('requires a prepared send that pays exactly the fetched invoice and is no send of a lookup', () => {
    const checked = checkSparkLnurlInvoice(fetched(), options);
    expect(mismatchOf(() => checkSparkLnurlInvoiceSend(checked, { destination: lnurlInvoice() }))).toBe('passed');
    expect(mismatchOf(() => checkSparkLnurlInvoiceSend(checked, { destination: lnurlInvoice(), lnurl: null }))).toBe(
      'passed',
    );
    for (const send of [
      { destination: lnurlInvoice({ paymentHash: 'cd'.repeat(32) }) },
      { destination: lnurlInvoice(), lnurl: { lookupId: LOOKUP_ID, offer: lnurlOffer() } },
    ]) {
      expect(mismatchOf(() => checkSparkLnurlInvoiceSend(checked, send))).toBe('lnurl-send');
    }
  });
});
