import fixture from '../fixtures/derivation-v1.json';
import {
  byteArrayHex,
  checkSparkSend,
  confirmedAmountSats,
  parseSparkDestination,
  SparkSendConfirmation,
  SparkSendMismatchError,
} from '../../spark/device/spark-send-check';
import { SPARK_SSP_IDENTITY_PUBLIC_KEY } from '../../spark/device/spark-ssp';
import { hexToBytes } from '../../util/bytes';
import { WalletError } from '../../util/errors';
import { BOLT11_250K, BOLT11_DONATION, invoiceWithPrefix } from './bolt11-vectors';
import { katKeys } from './fake-signers';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const SSP = Array.from(hexToBytes(SPARK_SSP_IDENTITY_PUBLIC_KEY));
const RECEIVER = fixture.vectors[1].spark;
const RECEIVER_KEY = Array.from(hexToBytes(RECEIVER.identityPublicKey));
const BITCOIN_ADDRESS = katKeys().bitcoinAddress(0, 0).address;
const INVOICE_1000 = invoiceWithPrefix('lnbc10u');
const INVOICE_2000 = invoiceWithPrefix('lnbc20u');

type Row = Parameters<typeof checkSparkSend>[0];

function prepared(target: unknown, amountSat: number, feeSat: number, receiver: unknown = SSP): Row {
  return {
    status: 'prepared',
    expiresAt: new Date(NOW + 60_000).toISOString(),
    amountSat,
    feeSat,
    package: {
      type: 'transfer',
      prepareTransfer: {
        transferId: 't',
        receiverPublicKey: receiver,
        leaves: [],
        operatorRecipients: [],
        threshold: 2,
      },
      amountSat,
      feeSat,
      target,
    },
  };
}

function confirm(destination: string, amountSats: number | undefined, maxTotalSats: number): SparkSendConfirmation {
  return { destination: parseSparkDestination(destination), amountSats, maxTotalSats };
}

/** The accepted send of each destination kind; each mismatch below changes one thing of one of them. */
const SPARK = () => ({
  row: prepared({ type: 'spark', address: RECEIVER.address }, 1000, 5, RECEIVER_KEY),
  confirmation: confirm(RECEIVER.address, 1000, 1005),
});
const BOLT11 = () => ({
  row: prepared({ type: 'lightning', bolt11: BOLT11_250K, feePolicy: 'feesExcluded' }, 250_000, 12),
  confirmation: confirm(BOLT11_250K, undefined, 250_012),
});
const BOLT11_AMOUNTLESS = () => ({
  row: prepared({ type: 'lightning', bolt11: BOLT11_DONATION }, 500, 3),
  confirmation: confirm(`lightning:${BOLT11_DONATION.toUpperCase()}`, 500, 503),
});
const LN_ADDRESS = () => ({
  row: prepared(
    { type: 'lightning', bolt11: INVOICE_1000, lnurlPay: { payRequest: { address: 'Alice@Example.com' } } },
    1000,
    4,
  ),
  confirmation: confirm('alice@example.com', 1000, 1004),
});
const COOP_EXIT = () => ({
  row: prepared({ type: 'coopExit', address: BITCOIN_ADDRESS, confirmationSpeed: 'fast' }, 20_000, 300),
  confirmation: confirm(BITCOIN_ADDRESS, 20_000, 20_300),
});

function mismatchOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SparkSendMismatchError);
    expect((error as WalletError).code).toBe('spark-send-mismatch');
    return (error as SparkSendMismatchError).mismatch;
  }
  throw new Error('expected a mismatch');
}

function withPackage(row: Row, change: Record<string, unknown>): Row {
  return { ...row, package: { ...(row.package as object), ...change } };
}

function withTarget(row: Row, target: unknown): Row {
  return withPackage(row, { target });
}

describe('parseSparkDestination', () => {
  it('reads a plain Spark address with its identity, in any case', () => {
    expect(parseSparkDestination(` ${RECEIVER.address.toUpperCase()} `)).toEqual({
      kind: 'spark',
      address: RECEIVER.address,
      identityPublicKey: RECEIVER.identityPublicKey,
    });
  });

  it('reads BOLT11 invoices with and without amount', () => {
    expect(parseSparkDestination(BOLT11_250K)).toEqual({ kind: 'bolt11', invoice: BOLT11_250K, amountSats: 250_000 });
    expect(parseSparkDestination(`lightning:${BOLT11_DONATION}`)).toEqual({ kind: 'bolt11', invoice: BOLT11_DONATION });
  });

  it('reads Lightning addresses and mainnet Bitcoin addresses', () => {
    expect(parseSparkDestination('Alice@Example.COM')).toEqual({
      kind: 'lightningAddress',
      address: 'alice@example.com',
    });
    expect(parseSparkDestination(BITCOIN_ADDRESS)).toEqual({ kind: 'bitcoin', address: BITCOIN_ADDRESS });
  });

  it.each([
    ['a broken Spark address', `${RECEIVER.address.slice(0, -1)}x`],
    ['a broken invoice', `${BOLT11_250K.slice(0, -1)}x`],
    ['a regtest invoice', invoiceWithPrefix('lnbcrt10u')],
    [
      'an LNURL',
      'lnurl1dp68gurn8ghj7um9wfmxjcm99e3k7mf0v9cxj0m385ekvcenxc6r2c35xvukxefcv5mkvv34x5ekzd3ev56nyd3hxqurzepexejxxepnxscrvwfnv9nxzcn9xq6xyefhvgcxxcmyxymnserxfq5fns',
    ],
    ['a testnet Bitcoin address', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'],
    ['a BIP-21 URI', `bitcoin:${BITCOIN_ADDRESS}?amount=0.001`],
    ['empty text', '   '],
    ['no text', 42],
  ])('refuses %s', (_label, text) => {
    let error: unknown;
    try {
      parseSparkDestination(text as string);
    } catch (caught) {
      error = caught;
    }
    expect((error as WalletError).code).toBe('spark-destination-unsupported');
  });
});

describe('confirmedAmountSats', () => {
  it('takes the amount of an invoice that carries one, and the entered amount otherwise', () => {
    expect(confirmedAmountSats(confirm(BOLT11_250K, undefined, 1))).toBe(250_000);
    expect(confirmedAmountSats(confirm(BOLT11_250K, 250_000, 1))).toBe(250_000);
    expect(confirmedAmountSats(confirm(BOLT11_DONATION, 7, 1))).toBe(7);
    expect(confirmedAmountSats(confirm(RECEIVER.address, undefined, 1))).toBeUndefined();
  });

  it('refuses an entered amount that differs from the invoice', () => {
    expect(() => confirmedAmountSats(confirm(BOLT11_250K, 1, 1))).toThrow(WalletError);
  });
});

describe('checkSparkSend: accepted sends', () => {
  it.each([
    ['a Spark address (receiver: its identity)', SPARK, RECEIVER_KEY],
    ['a BOLT11 invoice with amount (receiver: SSP)', BOLT11, SSP],
    ['an amount-less BOLT11 invoice with the user amount', BOLT11_AMOUNTLESS, SSP],
    ['a Lightning address (invoice amount read on the device)', LN_ADDRESS, SSP],
    ['a cooperative exit (receiver: SSP)', COOP_EXIT, SSP],
  ])('returns the transfer to sign for %s', (_label, make, receiver) => {
    const { row, confirmation } = make();
    expect(checkSparkSend(row, confirmation, { now: NOW })).toMatchObject({
      transferId: 't',
      receiverPublicKey: receiver,
    });
  });

  it('uses the clock and the pinned SSP key by default and takes others from the options', () => {
    const { row, confirmation } = BOLT11();
    const fresh = { ...row, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    expect(checkSparkSend(fresh, confirmation).transferId).toBe('t');
    expect(
      checkSparkSend(withPackage(row, { prepareTransfer: { receiverPublicKey: RECEIVER_KEY } }), confirmation, {
        now: NOW,
        sspIdentityPublicKey: RECEIVER.identityPublicKey.toUpperCase(),
      }).receiverPublicKey,
    ).toEqual(RECEIVER_KEY);
  });
});

describe('checkSparkSend: every mismatch is refused', () => {
  const cases: [string, () => { row: Row; confirmation: SparkSendConfirmation }, string][] = [
    [
      'a send that is not prepared',
      () => ({ ...SPARK(), row: { ...SPARK().row, status: 'requested' } }),
      'not-prepared',
    ],
    [
      'an expired package',
      () => ({ ...SPARK(), row: { ...SPARK().row, expiresAt: new Date(NOW).toISOString() } }),
      'expired',
    ],
    ['a package without expiry', () => ({ ...SPARK(), row: { ...SPARK().row, expiresAt: null } }), 'expired'],
    ['a missing package', () => ({ ...SPARK(), row: { ...SPARK().row, package: null } }), 'package-invalid'],
    ['a swap package', () => ({ ...SPARK(), row: withPackage(SPARK().row, { type: 'swap' }) }), 'package-type'],
    ['a token package', () => ({ ...SPARK(), row: withPackage(SPARK().row, { type: 'token' }) }), 'package-type'],
    [
      'a package without transfer',
      () => ({ ...SPARK(), row: withPackage(SPARK().row, { prepareTransfer: 1 }) }),
      'package-invalid',
    ],
    ['a package without target', () => ({ ...SPARK(), row: withTarget(SPARK().row, undefined) }), 'package-invalid'],
    ['a target without type', () => ({ ...SPARK(), row: withTarget(SPARK().row, { type: 1 }) }), 'package-invalid'],
    [
      'a zero amount',
      () => ({ ...SPARK(), row: { ...withPackage(SPARK().row, { amountSat: 0 }), amountSat: 0 } }),
      'amount-invalid',
    ],
    [
      'a fractional amount',
      () => ({ ...SPARK(), row: { ...withPackage(SPARK().row, { amountSat: 1.5 }), amountSat: 1.5 } }),
      'amount-invalid',
    ],
    [
      'a negative fee',
      () => ({ ...SPARK(), row: { ...withPackage(SPARK().row, { feeSat: -1 }), feeSat: -1 } }),
      'amount-invalid',
    ],
    [
      'a row amount other than the package',
      () => ({ ...SPARK(), row: { ...SPARK().row, amountSat: 999 } }),
      'amount-invalid',
    ],
    ['a row fee other than the package', () => ({ ...SPARK(), row: { ...SPARK().row, feeSat: 4 } }), 'amount-invalid'],
    [
      'another Spark address',
      () => ({
        ...SPARK(),
        row: withTarget(SPARK().row, { type: 'spark', address: fixture.vectors[2].spark.address }),
      }),
      'target',
    ],
    [
      'a Spark invoice instead of the address',
      () => ({
        ...SPARK(),
        row: withTarget(SPARK().row, { type: 'spark', address: RECEIVER.address, sparkInvoice: 'x' }),
      }),
      'target',
    ],
    [
      'a Lightning target for a Spark address',
      () => ({
        ...SPARK(),
        row: withTarget(SPARK().row, BOLT11().row.package && (BOLT11().row.package as { target: unknown }).target),
      }),
      'target',
    ],
    [
      'another invoice',
      () => ({ ...BOLT11(), row: withTarget(BOLT11().row, { type: 'lightning', bolt11: INVOICE_1000 }) }),
      'target',
    ],
    [
      'an invoice that is not text',
      () => ({ ...BOLT11(), row: withTarget(BOLT11().row, { type: 'lightning', bolt11: 7 }) }),
      'target',
    ],
    [
      'an LNURL target for a pasted invoice',
      () => ({
        ...BOLT11(),
        row: withTarget(BOLT11().row, { type: 'lightning', bolt11: BOLT11_250K, lnurlPay: { payRequest: {} } }),
      }),
      'target',
    ],
    [
      'an on-chain target for an invoice',
      () => ({ ...BOLT11(), row: withTarget(BOLT11().row, { type: 'coopExit', address: BITCOIN_ADDRESS }) }),
      'target',
    ],
    [
      'another Lightning address',
      () => ({
        ...LN_ADDRESS(),
        row: withTarget(LN_ADDRESS().row, {
          type: 'lightning',
          bolt11: INVOICE_1000,
          lnurlPay: { payRequest: { address: 'mallory@example.com' } },
        }),
      }),
      'target',
    ],
    [
      'a pay request without address',
      () => ({
        ...LN_ADDRESS(),
        row: withTarget(LN_ADDRESS().row, {
          type: 'lightning',
          bolt11: INVOICE_1000,
          lnurlPay: { payRequest: { domain: 'example.com' } },
        }),
      }),
      'target',
    ],
    [
      'a plain invoice for a Lightning address',
      () => ({ ...LN_ADDRESS(), row: withTarget(LN_ADDRESS().row, { type: 'lightning', bolt11: INVOICE_1000 }) }),
      'target',
    ],
    [
      'a Spark target for a Lightning address',
      () => ({ ...LN_ADDRESS(), row: withTarget(LN_ADDRESS().row, { type: 'spark', address: RECEIVER.address }) }),
      'target',
    ],
    [
      'another Bitcoin address',
      () => ({
        ...COOP_EXIT(),
        row: withTarget(COOP_EXIT().row, { type: 'coopExit', address: katKeys().bitcoinAddress(0, 1).address }),
      }),
      'target',
    ],
    [
      'a Spark target for a Bitcoin address',
      () => ({ ...COOP_EXIT(), row: withTarget(COOP_EXIT().row, { type: 'spark', address: RECEIVER.address }) }),
      'target',
    ],
    [
      'a Spark amount other than confirmed',
      () => ({ ...SPARK(), confirmation: { ...SPARK().confirmation, amountSats: 999 } }),
      'amount',
    ],
    [
      'a Spark send without confirmed amount',
      () => ({ ...SPARK(), confirmation: { ...SPARK().confirmation, amountSats: undefined } }),
      'amount',
    ],
    [
      'an invoice amount other than the package',
      () => ({ ...BOLT11(), row: prepared((BOLT11().row.package as { target: unknown }).target, 249_999, 12) }),
      'amount',
    ],
    [
      'an entered amount other than the invoice',
      () => ({ ...BOLT11(), confirmation: { ...BOLT11().confirmation, amountSats: 1 } }),
      'amount',
    ],
    [
      'an amount-less invoice without entered amount',
      () => ({ ...BOLT11_AMOUNTLESS(), confirmation: { ...BOLT11_AMOUNTLESS().confirmation, amountSats: undefined } }),
      'amount',
    ],
    [
      'an amount-less invoice with another amount',
      () => ({ ...BOLT11_AMOUNTLESS(), confirmation: { ...BOLT11_AMOUNTLESS().confirmation, amountSats: 501 } }),
      'amount',
    ],
    [
      'a Lightning-address invoice of another amount',
      () => ({
        ...LN_ADDRESS(),
        row: withTarget(LN_ADDRESS().row, {
          type: 'lightning',
          bolt11: INVOICE_2000,
          lnurlPay: { payRequest: { address: 'alice@example.com' } },
        }),
      }),
      'amount',
    ],
    [
      'a Lightning-address invoice without amount',
      () => ({
        ...LN_ADDRESS(),
        row: withTarget(LN_ADDRESS().row, {
          type: 'lightning',
          bolt11: BOLT11_DONATION,
          lnurlPay: { payRequest: { address: 'alice@example.com' } },
        }),
      }),
      'amount',
    ],
    [
      'a Lightning-address invoice that is broken',
      () => ({
        ...LN_ADDRESS(),
        row: withTarget(LN_ADDRESS().row, {
          type: 'lightning',
          bolt11: 'lnbc1broken',
          lnurlPay: { payRequest: { address: 'alice@example.com' } },
        }),
      }),
      'amount',
    ],
    [
      'a total above the maximum',
      () => ({ ...SPARK(), confirmation: { ...SPARK().confirmation, maxTotalSats: 1004 } }),
      'total',
    ],
    [
      'a maximum that is not whole sats',
      () => ({ ...SPARK(), confirmation: { ...SPARK().confirmation, maxTotalSats: 1e20 } }),
      'total',
    ],
    [
      'a Spark transfer to the SSP',
      () => ({ ...SPARK(), row: withPackage(SPARK().row, { prepareTransfer: { receiverPublicKey: SSP } }) }),
      'receiver',
    ],
    [
      'a Lightning transfer to someone else',
      () => ({ ...BOLT11(), row: withPackage(BOLT11().row, { prepareTransfer: { receiverPublicKey: RECEIVER_KEY } }) }),
      'receiver',
    ],
    [
      'an on-chain transfer to someone else',
      () => ({
        ...COOP_EXIT(),
        row: withPackage(COOP_EXIT().row, { prepareTransfer: { receiverPublicKey: RECEIVER_KEY } }),
      }),
      'receiver',
    ],
    [
      'a receiver with entries that are not bytes',
      () => ({
        ...SPARK(),
        row: withPackage(SPARK().row, {
          prepareTransfer: { receiverPublicKey: RECEIVER_KEY.map((byte) => byte + 256) },
        }),
      }),
      'receiver',
    ],
    [
      'a receiver that is not a list',
      () => ({
        ...SPARK(),
        row: withPackage(SPARK().row, { prepareTransfer: { receiverPublicKey: RECEIVER.identityPublicKey } }),
      }),
      'receiver',
    ],
  ];

  it.each(cases)('refuses %s', (_label, make, mismatch) => {
    const { row, confirmation } = make();
    expect(mismatchOf(() => checkSparkSend(row, confirmation, { now: NOW }))).toBe(mismatch);
  });
});

describe('byteArrayHex', () => {
  it('reads SDK byte fields and refuses anything else', () => {
    expect(byteArrayHex([0, 255])).toBe('00ff');
    expect(byteArrayHex('00ff')).toBeUndefined();
    expect(byteArrayHex([1.5])).toBeUndefined();
    expect(byteArrayHex([-1])).toBeUndefined();
  });
});
