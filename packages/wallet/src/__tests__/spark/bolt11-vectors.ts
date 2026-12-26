import { bech32 } from '@scure/base';
import { BOLT11_MAX_LENGTH } from '../../spark/device/bolt11';

// Examples of BOLT #11 (lightning/bolts, 11-payment-encoding.md): "Please make a donation of any amount" (no
// amount) and "1 cup coffee" (2500u = 250000 sats).
export const BOLT11_DONATION =
  'lnbc1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6rfwvs8qun0dfjkxaq9qrsgq357wnc5r2ueh7ck6q93dj32dlqnls087fxdwk8qakdyafkq3yap9us6v52vjjsrvywa6rt52cm9r9zqt8r2t7mlcwspyetp5h2tztugp9lfyql';
export const BOLT11_250K =
  'lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh';

/** The payment hash of both examples (BOLT #11). */
export const BOLT11_EXAMPLE_PAYMENT_HASH = '0001020304050607080900010203040506070809000102030405060708090102';

/** The words of a tagged field: its type, its length in words (two words) and its data. */
export function taggedField(type: number, data: number[]): number[] {
  return [type, data.length >> 5, data.length & 31, ...data];
}

/** The tagged field `p` for a payment hash of 32 bytes (hex): type 1, 52 words. */
export function paymentHashField(paymentHash: string): number[] {
  return taggedField(1, bech32.toWords(Buffer.from(paymentHash, 'hex')));
}

/**
 * A checksum-valid invoice built word by word (never by the code under test): the human-readable part `prefix`
 * (`lnbc10u` is 1000 sats), a timestamp, the tagged `fields` and a signature of zeros, which nothing here checks.
 */
export function invoiceOf(prefix: string, ...fields: number[][]): string {
  const timestamp = [1, 12, 18, 31, 28, 25, 2];
  const signature: number[] = Array(104).fill(0);
  return bech32.encode(prefix, [...timestamp, ...fields.flat(), ...signature], BOLT11_MAX_LENGTH);
}

/** An invoice with the payment hash `paymentHash` and a description field, of 1000 sats unless `prefix` says else. */
export function invoiceFor(paymentHash: string, prefix = 'lnbc10u'): string {
  return invoiceOf(prefix, paymentHashField(paymentHash), taggedField(13, [1, 2, 3]));
}

/** A checksum-valid invoice with any human-readable part (the data part is the donation example's). */
export function invoiceWithPrefix(prefix: string): string {
  const { words } = bech32.decode(BOLT11_DONATION as `${string}1${string}`, BOLT11_MAX_LENGTH);
  return bech32.encode(prefix, words, BOLT11_MAX_LENGTH);
}
