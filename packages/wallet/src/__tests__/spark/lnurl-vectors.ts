import type { WalletLnurlLookup, WalletLnurlOffer } from '@dfx.swiss/core';
import { sha256 } from '@noble/hashes/sha2';
import { bech32 } from '@scure/base';
import { invoiceOf, paymentHashField, taggedField } from './bolt11-vectors';

/**
 * Offers of scanned LNURL-pay and OpenCryptoPay links as wallet-api answers them (contract of wallet-api 6b66091d,
 * `src/lnurl/lnurl-offer.ts`), with invoices built word by word, never by the code under test.
 */

/** The timestamp of every invoice of `invoiceOf`: the words 1, 12, 18, 31, 28, 25, 2. */
export const INVOICE_TIMESTAMP = 1496314658;
/** The clock of the session tests (`session-harness.ts`). */
export const LNURL_NOW = Date.parse('2026-12-01T12:00:00.000Z');
export const METADATA = '[["text/plain","Coffeeshop - CHF 4.5"]]';
export const LNURL_PAYMENT_HASH = 'ab'.repeat(32);
export const SATS = 5742;
export const LOOKUP_ID = '0193002d-0000-7000-8000-0000000000c1';
export const LINK = 'https://api.dfx.swiss/v1/lnurlp/pl_8sJ2Kd9fQ1';
export const CALLBACK = 'https://api.dfx.swiss/v1/lnurlp/cb/pl_8sJ2Kd9fQ1';
export const QUOTE_ID = 'plq_Qe91Hf0Tz7';
/** The invoice expires an hour after {@link LNURL_NOW}, the quote fifteen minutes after it. */
export const INVOICE_EXPIRES_AT = LNURL_NOW + 3_600_000;
export const QUOTE_EXPIRES_AT = LNURL_NOW + 900_000;

export function sha256Hex(text: string): string {
  return Buffer.from(sha256(new TextEncoder().encode(text))).toString('hex');
}

/** `value` as `length` five-bit words, most significant first. */
export function numberWords(value: number, length: number): number[] {
  return Array.from({ length }, (_, index) => Math.floor(value / 32 ** (length - 1 - index)) % 32);
}

/** The tagged field `h` for a hash of 32 bytes (hex): type 23, 52 words. */
export function descriptionHashField(hash: string): number[] {
  return taggedField(23, bech32.toWords(Buffer.from(hash, 'hex')));
}

/** The tagged field `x`: the expiry in seconds from the timestamp. */
export function expiryField(seconds: number, length = 7): number[] {
  return taggedField(6, numberWords(seconds, length));
}

/** Seconds from {@link INVOICE_TIMESTAMP} to `at` (Unix milliseconds). */
export function expiryUntil(at: number): number {
  return Math.round(at / 1000) - INVOICE_TIMESTAMP;
}

/**
 * An invoice as DFX's callback answers it: `sats` in nano-bitcoin, the payment hash, the description hash of
 * `metadata`, and an expiry at `expiresAt`. `fields` replaces the tagged fields entirely.
 */
export function lnurlInvoice(
  options: {
    sats?: number;
    metadata?: string;
    paymentHash?: string | null;
    expiresAt?: number;
    prefix?: string;
    fields?: number[][];
  } = {},
): string {
  const sats = options.sats ?? SATS;
  const paymentHash = options.paymentHash === undefined ? LNURL_PAYMENT_HASH : options.paymentHash;
  const fields = options.fields ?? [
    ...(paymentHash === null ? [] : [paymentHashField(paymentHash)]),
    descriptionHashField(sha256Hex(options.metadata ?? METADATA)),
    expiryField(expiryUntil(options.expiresAt ?? INVOICE_EXPIRES_AT)),
  ];
  return invoiceOf(options.prefix ?? `lnbc${sats * 10}n`, ...fields);
}

/** The offer of an OpenCryptoPay link with its invoice, as the sync service of wallet-api checked it. */
export function lnurlOffer(change: Partial<WalletLnurlOffer> = {}, invoice = lnurlInvoice()): WalletLnurlOffer {
  return {
    kind: 'openCryptoPay',
    link: LINK,
    host: 'api.dfx.swiss',
    linkId: 'pl_8sJ2Kd9fQ1',
    callback: CALLBACK,
    metadata: METADATA,
    description: 'Coffeeshop - CHF 4.5',
    merchant: { displayName: 'Coffeeshop', recipientName: 'Coffeeshop GmbH' },
    minSendableMsat: SATS * 1000,
    maxSendableMsat: SATS * 1000,
    quote: { id: QUOTE_ID, expiresAt: new Date(QUOTE_EXPIRES_AT).toISOString(), paymentId: 'plp_3Hf72Kd0Za' },
    fiat: { asset: 'CHF', amount: 4.5 },
    invoice: {
      bolt11: invoice,
      amountMsat: SATS * 1000,
      amountSats: SATS,
      expiresAt: new Date(INVOICE_EXPIRES_AT).toISOString(),
      paymentHash: LNURL_PAYMENT_HASH,
      descriptionHash: sha256Hex(METADATA),
    },
    expiresAt: new Date(QUOTE_EXPIRES_AT).toISOString(),
    ...change,
  };
}

/** A lookup resolved to `offer`. */
export function lnurlLookup(
  offer: WalletLnurlOffer | null = lnurlOffer(),
  change: Partial<WalletLnurlLookup> = {},
): WalletLnurlLookup {
  return {
    id: LOOKUP_ID,
    kind: 'lnurlPay',
    target: LINK,
    address: null,
    amountSats: null,
    seenAmountSats: null,
    status: 'invoice',
    errorCode: null,
    offer,
    requestedAt: new Date(LNURL_NOW - 5000).toISOString(),
    resolvedAt: new Date(LNURL_NOW - 4000).toISOString(),
    ...change,
  };
}

/** The LNURL of `url` in upper case, as DFX writes it. */
export function encodeLnurl(url: string): string {
  return bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode(url)), 4096).toUpperCase();
}
