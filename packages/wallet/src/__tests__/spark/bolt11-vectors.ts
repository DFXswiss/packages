import { bech32 } from '@scure/base';
import { BOLT11_MAX_LENGTH } from '../../spark/device/bolt11';

// Examples of BOLT #11 (lightning/bolts, 11-payment-encoding.md): "Please make a donation of any amount" (no
// amount) and "1 cup coffee" (2500u = 250000 sats).
export const BOLT11_DONATION =
  'lnbc1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6rfwvs8qun0dfjkxaq9qrsgq357wnc5r2ueh7ck6q93dj32dlqnls087fxdwk8qakdyafkq3yap9us6v52vjjsrvywa6rt52cm9r9zqt8r2t7mlcwspyetp5h2tztugp9lfyql';
export const BOLT11_250K =
  'lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh';

/** A checksum-valid invoice with any human-readable part (the data part is the donation example's). */
export function invoiceWithPrefix(prefix: string): string {
  const { words } = bech32.decode(BOLT11_DONATION as `${string}1${string}`, BOLT11_MAX_LENGTH);
  return bech32.encode(prefix, words, BOLT11_MAX_LENGTH);
}
