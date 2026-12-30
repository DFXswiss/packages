/**
 * The binding of a payment to what the user scanned: wallet-api's destination answer is the party under suspicion.
 * The device reads the scanned text itself and accepts only an answer that names exactly what it read.
 */
import type { WalletDestination } from '@dfx.swiss/core';
import fixture from '../fixtures/derivation-v1.json';
import {
  bindSparkScannedDestination,
  checkSparkScannedSend,
  readSparkLnurlTarget,
  readSparkScannedDestination,
  SparkDestinationMismatchError,
} from '../../index';
import type { SparkScannedOptions } from '../../index';
import { BOLT11_250K, BOLT11_DONATION, invoiceWithPrefix } from './bolt11-vectors';
import { encodeLnurl, LINK } from './lnurl-vectors';

const SPARK_A = fixture.vectors[0].spark.address;
const SPARK_B = fixture.vectors[1].spark.address;
const BTC_A = 'bc1qqk2fea3uc4egh7y4uwlrcvm5szefwncl7qmdeh';
const BTC_B = 'bc1qq09e9qd6wsvz2zhc76svq6sjqdtuxakh6wyjxq';
const BTC_BASE58 = '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2';
const ADDRESS = 'alice@pay.example.com';
const ADDRESS_URL = 'https://pay.example.com/.well-known/lnurlp/alice';
const PRD: SparkScannedOptions = { env: 'prd', bitcoinNetwork: 'mainnet' };

function mismatchOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof SparkDestinationMismatchError) return error.mismatch;
    return `other: ${(error as Error).message}`;
  }
  return 'passed';
}

const spark = (normalized: string, change: Partial<WalletDestination> = {}): WalletDestination => ({
  kind: 'sparkAddress',
  family: 'spark',
  normalized,
  ...change,
});
const invoice = (normalized: string, change: Partial<WalletDestination> = {}): WalletDestination => ({
  kind: 'bolt11',
  family: 'spark',
  normalized,
  ...change,
});
const bitcoin = (normalized: string, change: Partial<WalletDestination> = {}): WalletDestination => ({
  kind: 'bitcoinAddress',
  family: 'bitcoin',
  normalized,
  blockchain: 'Bitcoin',
  ...change,
});
const lnurl = (kind: string, normalized: string, change: Partial<WalletDestination> = {}): WalletDestination => ({
  kind,
  family: 'spark',
  normalized,
  ...change,
});

describe('the device reads the scanned text itself', () => {
  it('reads an invoice, a Spark address, an LNURL-pay, a Lightning address and a Bitcoin address', () => {
    expect(readSparkScannedDestination(` lightning:${BOLT11_250K.toUpperCase()} `, PRD)).toEqual({
      kind: 'bolt11',
      network: 'mainnet',
      invoice: BOLT11_250K,
      amountSats: 250000,
    });
    expect(readSparkScannedDestination(BOLT11_DONATION, PRD)).toEqual({
      kind: 'bolt11',
      network: 'mainnet',
      invoice: BOLT11_DONATION,
    });
    expect(readSparkScannedDestination(SPARK_A.toUpperCase(), PRD)).toEqual({
      kind: 'sparkAddress',
      network: 'mainnet',
      address: SPARK_A,
    });
    expect(readSparkScannedDestination(encodeLnurl(LINK), PRD)).toEqual({
      kind: 'lnurlPay',
      url: LINK,
      resolver: 'service',
    });
    expect(readSparkScannedDestination(`Lightning:${ADDRESS.toUpperCase()}`, PRD)).toEqual({
      kind: 'lightningAddress',
      url: ADDRESS_URL,
      address: ADDRESS,
      resolver: 'device',
    });
    expect(readSparkScannedDestination(BTC_BASE58, PRD)).toEqual({
      kind: 'bitcoinAddress',
      network: 'mainnet',
      address: BTC_BASE58,
    });
    // Without a network the device reads a Bitcoin address of any network.
    expect(readSparkScannedDestination('tb1qujdt2kky62tfu5nmjdzs0dx0suq9zhey6dgklq', { env: 'prd' })).toMatchObject({
      network: 'testnet4',
    });
  });

  it('reads a regtest invoice too; the session checks the network', () => {
    expect(readSparkScannedDestination(invoiceWithPrefix('lnbcrt'), PRD)).toMatchObject({
      kind: 'bolt11',
      network: 'regtest',
    });
  });

  it('reads an LNURL-pay of the DFX API of its environment for a lookup, of any other public host for the device', () => {
    expect(readSparkScannedDestination(LINK, PRD)).toMatchObject({ resolver: 'service' });
    expect(readSparkScannedDestination(LINK, { env: 'dev' })).toMatchObject({ resolver: 'device' });
    expect(readSparkScannedDestination('https://dev.api.dfx.swiss/v1/plp?r=Shop', { env: 'dev' })).toMatchObject({
      kind: 'lnurlPay',
      resolver: 'service',
    });
    expect(readSparkScannedDestination(`https://app.dfx.swiss/pl?lightning=${encodeLnurl(LINK)}`, PRD)).toMatchObject({
      url: LINK,
    });
    expect(readSparkScannedDestination('lnurlp://pay.example.com/lnurlp/x', PRD)).toMatchObject({
      url: 'https://pay.example.com/lnurlp/x',
      resolver: 'device',
    });
    expect(readSparkScannedDestination('http://localhost:3000/v1/lnurlp/pl_1', { env: 'loc' })).toMatchObject({
      resolver: 'service',
    });
  });

  it.each([
    ['nothing', ''],
    ['text', 'hello'],
    ['an LNURL-withdraw', encodeLnurl('https://pay.example.com/w?tag=withdrawRequest')],
    ['an lnurlw URI', 'lnurlw://pay.example.com/w'],
    ['a broken LNURL', `${encodeLnurl(LINK).slice(0, -1)}Q`],
    ['an LNURL of no web URL', encodeLnurl('ftp://pay.example.com/x')],
    ['an lnurlp URI that is no URL', 'lnurlp://'],
    ['a link without an LNURL', 'https://pay.example.com/pay'],
    ['a link with a broken LNURL', 'https://app.dfx.swiss/pl?lightning=nonsense'],
    ['a link that is no URL', 'https://'],
    ['an LNURL of a local name', encodeLnurl('https://printer.local/lnurlp/x')],
    ['a Lightning address of a local name', 'alice@printer.local'],
    ['a Bitcoin address of another network', 'tb1qujdt2kky62tfu5nmjdzs0dx0suq9zhey6dgklq'],
    ['a URI with an address of another network', 'bitcoin:tb1qujdt2kky62tfu5nmjdzs0dx0suq9zhey6dgklq'],
    [
      'a URI with an address of another network and a Lightning value',
      `bitcoin:tb1qujdt2kky62tfu5nmjdzs0dx0suq9zhey6dgklq?lightning=${BOLT11_DONATION}`,
    ],
    [
      'a link whose Lightning value is a plain URL',
      'https://shop.example.com/?lightning=https://pay.example.com/lnurlp/x',
    ],
    ['a URI with an amount below a sat', `bitcoin:${BTC_A}?amount=0.000000001`],
    ['a URI with an amount that is no number', `bitcoin:${BTC_A}?amount=abc`],
    ['a URI with an amount given twice', `bitcoin:${BTC_A}?amount=1&amount=1`],
    ['a URI with a required parameter', `bitcoin:${BTC_A}?req-pay=1`],
    ['a URI with a value that cannot be decoded', `bitcoin:${BTC_A}?label=%E0%A4%A`],
    ['a URI without address and Lightning', 'bitcoin:?amount=1'],
    ['a URI without address with an unreadable Lightning value', 'bitcoin:?lightning=nonsense'],
  ])('refuses %s as unreadable', (_name, text) => {
    expect(mismatchOf(() => readSparkScannedDestination(text, PRD))).toBe('unreadable');
  });

  it('refuses a value that is no text', () => {
    expect(mismatchOf(() => readSparkScannedDestination(undefined as never, PRD))).toBe('unreadable');
    const error = new SparkDestinationMismatchError('kind');
    expect([error.code, error.message]).toEqual([
      'spark-destination-mismatch',
      'The destination is not the one that was scanned (kind)',
    ]);
  });

  it('reads a BIP-21 URI with its address, amount and Lightning value', () => {
    expect(
      readSparkScannedDestination(
        `BITCOIN:${BTC_A.toUpperCase()}?AMOUNT=0.0025&label=x&lightning=${BOLT11_DONATION}`,
        PRD,
      ),
    ).toEqual({
      kind: 'bip21',
      address: { kind: 'bitcoinAddress', network: 'mainnet', address: BTC_A },
      amountSats: 250000,
      lightning: { kind: 'bolt11', network: 'mainnet', invoice: BOLT11_DONATION },
    });
    expect(readSparkScannedDestination(`bitcoin:${BTC_A}?amount=21&flag`, PRD)).toEqual({
      kind: 'bip21',
      address: { kind: 'bitcoinAddress', network: 'mainnet', address: BTC_A },
      amountSats: 2_100_000_000,
    });
    // A Lightning value the device cannot read leaves only the address.
    expect(readSparkScannedDestination(`bitcoin:${BTC_A}?lightning=nonsense`, PRD)).toEqual({
      kind: 'bip21',
      address: { kind: 'bitcoinAddress', network: 'mainnet', address: BTC_A },
    });
    expect(readSparkScannedDestination(`bitcoin:?lightning=${encodeURIComponent(ADDRESS)}`, PRD)).toEqual({
      kind: 'bip21',
      lightning: { kind: 'lightningAddress', url: ADDRESS_URL, address: ADDRESS, resolver: 'device' },
    });
  });

  it('reads an LNURL target only by the rules of wallet-api', () => {
    expect(readSparkLnurlTarget(`lightning:${encodeLnurl(LINK).toLowerCase()}`)?.url.toString()).toBe(LINK);
    expect(readSparkLnurlTarget('https://api.dfx.swiss/v1/paymentLink/payment?x=1')?.kind).toBe('lnurlPay');
    expect(readSparkLnurlTarget('https://api.dfx.swiss/v1/lnurlp/cb/pl_1')).toBeUndefined();
    expect(readSparkLnurlTarget(encodeLnurl('ftp://pay.example.com/x'))).toBeUndefined();
    expect(readSparkLnurlTarget(encodeLnurl('https://pay.example.com/a?tag=login'))).toBeUndefined();
    expect(readSparkLnurlTarget(encodeLnurl('https://pay.example.com/a?tag=channelRequest'))).toBeUndefined();
    expect(readSparkLnurlTarget(encodeLnurl('https://pay.example.com/a?tag=payRequest'))?.kind).toBe('lnurlPay');
  });
});

describe("the device binds wallet-api's answer to the scanned text", () => {
  it('accepts the honest answer of every kind and returns what the device read', () => {
    expect(bindSparkScannedDestination(SPARK_A, spark(SPARK_A), PRD).paid).toMatchObject({ address: SPARK_A });
    expect(
      bindSparkScannedDestination(
        BOLT11_250K,
        invoice(BOLT11_250K, { amountSats: 250000, amountSource: 'invoice' }),
        PRD,
      ).paid,
    ).toMatchObject({ invoice: BOLT11_250K, amountSats: 250000 });
    expect(bindSparkScannedDestination(BOLT11_DONATION, invoice(BOLT11_DONATION), PRD).paid).toMatchObject({
      kind: 'bolt11',
    });
    expect(
      bindSparkScannedDestination(
        ADDRESS,
        lnurl('lightningAddress', ADDRESS_URL, { address: ADDRESS, resolver: 'device' }),
        PRD,
      ).paid,
    ).toMatchObject({ resolver: 'device' });
    // An answer of a wallet-api before `resolver`.
    expect(bindSparkScannedDestination(LINK, lnurl('lnurlPay', LINK), PRD).paid).toMatchObject({ resolver: 'service' });
    expect(bindSparkScannedDestination(BTC_A, bitcoin(BTC_A), PRD).paid).toMatchObject({ address: BTC_A });
    expect(bindSparkScannedDestination(BTC_A.toUpperCase(), bitcoin(BTC_A), PRD).paid).toMatchObject({
      kind: 'bitcoinAddress',
    });
  });

  it('accepts of a BIP-21 URI its address or its Lightning value, with the amount of the URI', () => {
    const uri = `bitcoin:${BTC_A}?amount=0.0025&lightning=${BOLT11_DONATION}`;
    expect(bindSparkScannedDestination(uri, bitcoin(BTC_A, { amountSats: 250000, amountSource: 'uri' }), PRD)).toEqual({
      read: expect.objectContaining({ kind: 'bip21' }),
      paid: { kind: 'bitcoinAddress', network: 'mainnet', address: BTC_A },
      uriAmountSats: 250000,
    });
    expect(
      bindSparkScannedDestination(uri, invoice(BOLT11_DONATION, { amountSats: 250000, amountSource: 'uri' }), PRD),
    ).toMatchObject({ paid: { kind: 'bolt11' }, uriAmountSats: 250000 });
    // The invoice's own amount is paid; the URI's other amount is only named.
    const own = `bitcoin:${BTC_A}?amount=0.001&lightning=${BOLT11_250K}`;
    expect(
      bindSparkScannedDestination(
        own,
        invoice(BOLT11_250K, { amountSats: 250000, amountSource: 'invoice', uriAmountSats: 100000 }),
        PRD,
      ).paid,
    ).toMatchObject({ kind: 'bolt11' });
    expect(
      bindSparkScannedDestination(`bitcoin:${BTC_A}?lightning=${SPARK_A}`, spark(SPARK_A), PRD).paid,
    ).toMatchObject({ address: SPARK_A });
    expect(bindSparkScannedDestination(`bitcoin:${BTC_A}`, bitcoin(BTC_A), PRD).uriAmountSats).toBeUndefined();
  });

  it('accepts an OpenCryptoPay link that only Bitcoin can pay, and no other target of the Bitcoin family', () => {
    const only = { family: 'bitcoin', openCryptoPay: true, resolver: 'service' };
    expect(bindSparkScannedDestination(encodeLnurl(LINK), lnurl('lnurlPay', LINK, only), PRD).paid).toEqual({
      kind: 'lnurlPay',
      url: LINK,
      resolver: 'service',
    });
    const other = LINK.replace('pl_', 'plx_');
    const thirdParty = 'https://pay.example.com/lnurlp/x';
    const refused: [string, WalletDestination, string][] = [
      [LINK, lnurl('lnurlPay', LINK, { ...only, openCryptoPay: undefined }), 'kind'],
      [LINK, lnurl('lnurlPay', LINK, { ...only, family: 'evm' }), 'kind'],
      [LINK, lnurl('lnurlPay', other, only), 'destination'],
      [LINK, bitcoin(BTC_A, { openCryptoPay: true }), 'kind'],
      [encodeLnurl(thirdParty), lnurl('lnurlPay', thirdParty, only), 'kind'],
      [ADDRESS, lnurl('lightningAddress', ADDRESS_URL, { ...only, address: ADDRESS }), 'kind'],
    ];
    for (const [scanned, answer, expected] of refused) {
      expect(mismatchOf(() => bindSparkScannedDestination(scanned, answer, PRD))).toBe(expected);
    }
  });

  it('takes a link as an OpenCryptoPay link only when it reads one itself, for Spark and for Bitcoin', () => {
    const api = 'https://api.dfx.swiss/v1';
    const bind = (url: string, change: Partial<WalletDestination>) =>
      mismatchOf(() => bindSparkScannedDestination(encodeLnurl(url), lnurl('lnurlPay', url, change), PRD));
    const payments = ['lnurlp/pl_1', 'lnurlp/plp_1', 'plp?r=Shop', 'paymentLink/payment?r=Shop'];
    const ordinary = ['lnurlp/plx_1', 'lnurlp/1', 'lnurlp/xpl_1', 'lnurlp/pl_', 'lnurlp/pl_1/x', 'other/pl_1'];
    const elsewhere = 'https://pay.example.com/v1/lnurlp/pl_1';
    for (const family of ['spark', 'bitcoin']) {
      const flagged = { family, openCryptoPay: true };
      expect(payments.map((path) => bind(`${api}/${path}`, flagged))).toEqual(payments.map(() => 'passed'));
      expect(ordinary.map((path) => bind(`${api}/${path}`, flagged))).toEqual(ordinary.map(() => 'kind'));
      expect(bind(elsewhere, flagged)).toBe('kind');
    }
    // Without the mark they are paid over Lightning, with the checks of every other LNURL.
    expect([...ordinary.map((path) => `${api}/${path}`), elsewhere].map((url) => bind(url, {}))).toEqual(
      [...ordinary, elsewhere].map(() => 'passed'),
    );
    // Nothing else is ever such a link.
    const flag = { openCryptoPay: true };
    expect(mismatchOf(() => bindSparkScannedDestination(SPARK_A, spark(SPARK_A, flag), PRD))).toBe('kind');
    expect(mismatchOf(() => bindSparkScannedDestination(BTC_A, bitcoin(BTC_A, flag), PRD))).toBe('kind');
    const donation = invoice(BOLT11_DONATION, flag);
    expect(mismatchOf(() => bindSparkScannedDestination(BOLT11_DONATION, donation, PRD))).toBe('kind');
  });

  // The reviewer's attacks: wallet-api names another destination or amount than the one scanned.
  it.each([
    ['scanned Spark address A, wallet-api names B', SPARK_A, spark(SPARK_B), 'destination'],
    ['scanned Lightning address, wallet-api names its own invoice', ADDRESS, invoice(BOLT11_DONATION), 'kind'],
    ['scanned LNURL, wallet-api names its own invoice', encodeLnurl(LINK), invoice(BOLT11_250K), 'kind'],
    ['scanned invoice, wallet-api names another invoice', BOLT11_DONATION, invoice(BOLT11_250K), 'destination'],
    ['scanned invoice, wallet-api names a Spark address', BOLT11_DONATION, spark(SPARK_A), 'kind'],
    ['scanned Spark address, wallet-api names an amount', SPARK_A, spark(SPARK_A, { amountSats: 1 }), 'amount'],
    [
      'scanned invoice without amount, wallet-api names an amount',
      BOLT11_DONATION,
      invoice(BOLT11_DONATION, { amountSats: 5, amountSource: 'uri' }),
      'amount',
    ],
    [
      'scanned invoice, wallet-api names another amount',
      BOLT11_250K,
      invoice(BOLT11_250K, { amountSats: 1, amountSource: 'invoice' }),
      'amount',
    ],
    [
      'scanned invoice, wallet-api names its amount as one of a URI',
      BOLT11_250K,
      invoice(BOLT11_250K, { amountSats: 250000, amountSource: 'uri' }),
      'amount',
    ],
    [
      'scanned invoice, wallet-api names a URI amount that was not scanned',
      BOLT11_250K,
      invoice(BOLT11_250K, { amountSats: 250000, amountSource: 'invoice', uriAmountSats: 7 }),
      'amount',
    ],
    ['scanned Bitcoin address A, wallet-api names B', BTC_A, bitcoin(BTC_B), 'destination'],
    ['scanned Bitcoin address, wallet-api names no address', BTC_A, bitcoin('nonsense'), 'destination'],
    ['scanned Bitcoin address, wallet-api names a Spark address', BTC_A, spark(SPARK_A), 'kind'],
    ['scanned Spark address, wallet-api names a Bitcoin address', SPARK_A, bitcoin(BTC_A), 'kind'],
    [
      'scanned Spark address, wallet-api names it of the Bitcoin family',
      SPARK_A,
      spark(SPARK_A, { family: 'bitcoin' }),
      'kind',
    ],
    ['scanned Bitcoin address, wallet-api names an amount', BTC_A, bitcoin(BTC_A, { amountSats: 9 }), 'amount'],
    [
      'scanned Lightning address, wallet-api names another server',
      ADDRESS,
      lnurl('lightningAddress', 'https://evil.example.com/.well-known/lnurlp/alice', { address: ADDRESS }),
      'destination',
    ],
    [
      'scanned Lightning address, wallet-api names another address',
      ADDRESS,
      lnurl('lightningAddress', ADDRESS_URL, { address: 'bob@pay.example.com' }),
      'destination',
    ],
    [
      'scanned Lightning address, wallet-api names it a DFX link for a lookup',
      ADDRESS,
      lnurl('lightningAddress', ADDRESS_URL, { address: ADDRESS, resolver: 'service' }),
      'resolver',
    ],
    [
      'scanned LNURL, wallet-api names it a Lightning address',
      encodeLnurl(LINK),
      lnurl('lightningAddress', LINK),
      'kind',
    ],
    [
      'scanned LNURL, wallet-api names an amount',
      encodeLnurl(LINK),
      lnurl('lnurlPay', LINK, { amountSats: 5 }),
      'amount',
    ],
    ['scanned text the device cannot read', 'hello', spark(SPARK_A), 'unreadable'],
  ])('refuses: %s', (_name, scanned, answer, expected) => {
    expect(mismatchOf(() => bindSparkScannedDestination(scanned, answer, PRD))).toBe(expected);
  });

  it.each([
    [
      'wallet-api swaps the fallback address of a BIP-21 URI',
      `bitcoin:${BTC_A}?amount=0.0025`,
      bitcoin(BTC_B, { amountSats: 250000, amountSource: 'uri' }),
      'destination',
    ],
    [
      'wallet-api names another amount of a BIP-21 URI',
      `bitcoin:${BTC_A}?amount=0.0025`,
      bitcoin(BTC_A, { amountSats: 260000, amountSource: 'uri' }),
      'amount',
    ],
    ['wallet-api drops the amount of a BIP-21 URI', `bitcoin:${BTC_A}?amount=0.0025`, bitcoin(BTC_A), 'amount'],
    [
      'wallet-api names an address of a URI that has none',
      `bitcoin:?lightning=${BOLT11_DONATION}`,
      bitcoin(BTC_A),
      'kind',
    ],
    [
      'wallet-api names Lightning for a URI whose Lightning value the device cannot read',
      `bitcoin:${BTC_A}?lightning=nonsense`,
      invoice(BOLT11_DONATION),
      'kind',
    ],
    [
      'wallet-api names another invoice than the one of the URI',
      `bitcoin:${BTC_A}?lightning=${BOLT11_DONATION}`,
      invoice(BOLT11_250K, { amountSats: 250000, amountSource: 'invoice' }),
      'destination',
    ],
    [
      'wallet-api names another amount for the invoice of the URI',
      `bitcoin:${BTC_A}?amount=0.0025&lightning=${BOLT11_DONATION}`,
      invoice(BOLT11_DONATION, { amountSats: 1, amountSource: 'uri' }),
      'amount',
    ],
    [
      'wallet-api names an address of the Lightning family',
      `bitcoin:${BTC_A}`,
      { ...bitcoin(BTC_A), family: 'spark' },
      'kind',
    ],
  ])('refuses: %s', (_name, scanned, answer, expected) => {
    expect(mismatchOf(() => bindSparkScannedDestination(scanned, answer, PRD))).toBe(expected);
  });
});

describe('the binding inside the signer', () => {
  const check = (scanned: string, destination: Parameters<typeof checkSparkScannedSend>[1], request = {}) =>
    mismatchOf(() => checkSparkScannedSend(scanned, destination, request, { env: 'prd' }));
  const sparkA = { kind: 'spark' as const, address: SPARK_A, identityPublicKey: '00' };
  const donation = { kind: 'bolt11' as const, invoice: BOLT11_DONATION };
  const coffee = { kind: 'bolt11' as const, invoice: BOLT11_250K, amountSats: 250000 };

  it('sends only the scanned invoice or Spark address, with the amount of a URI', () => {
    expect(check(SPARK_A, sparkA, { amountSats: 5 })).toBe('passed');
    expect(check(BOLT11_250K, coffee)).toBe('passed');
    expect(check(BOLT11_250K, coffee, { amountSats: 250000 })).toBe('passed');
    expect(check(`bitcoin:${BTC_A}?amount=0.00001&lightning=${BOLT11_DONATION}`, donation, { amountSats: 1000 })).toBe(
      'passed',
    );
    expect(check(`bitcoin:?lightning=${SPARK_A}`, sparkA, { amountSats: 7 })).toBe('passed');
  });

  it.each([
    ['another Spark address than the scanned one', SPARK_B, sparkA, {}, 'destination'],
    ['an invoice for a scanned Lightning address', ADDRESS, donation, {}, 'kind'],
    ['an invoice for a scanned LNURL', encodeLnurl(LINK), donation, {}, 'kind'],
    ['an invoice for a scanned Bitcoin address', BTC_A, donation, {}, 'kind'],
    ['another invoice than the scanned one', BOLT11_250K, donation, {}, 'destination'],
    ['an invoice with an amount other than its own', BOLT11_250K, coffee, { amountSats: 1 }, 'amount'],
    [
      'an invoice with its amount in fiat',
      BOLT11_250K,
      coffee,
      { amountFiat: { amount: '1', currency: 'chf' } },
      'amount',
    ],
    [
      'another amount than the URI names',
      `bitcoin:${BTC_A}?amount=0.00001&lightning=${BOLT11_DONATION}`,
      donation,
      { amountSats: 999 },
      'amount',
    ],
    [
      'an amount in fiat for a URI with an amount',
      `bitcoin:?amount=0.00001&lightning=${SPARK_A}`,
      sparkA,
      { amountSats: 1000, amountFiat: { amount: '1', currency: 'chf' } },
      'amount',
    ],
    ['a text the device cannot read', 'hello', sparkA, {}, 'unreadable'],
  ])('refuses %s', (_name, scanned, destination, request, expected) => {
    expect(check(scanned, destination, request)).toBe(expected);
  });
});
