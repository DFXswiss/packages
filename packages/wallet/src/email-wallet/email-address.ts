import { WalletError } from '../util/errors';

/** Longest e-mail address (characters, after normalisation). */
export const EMAIL_MAX_LENGTH = 254;

/**
 * The e-mail address as wallet-api keys it: Unicode NFC, trimmed, lower case. Refused (`invalid-email`) when it is no
 * string, is longer than {@link EMAIL_MAX_LENGTH}, holds white space or a control character, or is not one `@` between
 * a non-empty local part and a domain with a dot.
 */
export function normalizeEmail(email: unknown): string {
  const normalized = typeof email === 'string' ? email.normalize('NFC').trim().toLowerCase() : '';
  if (
    [...normalized].length > EMAIL_MAX_LENGTH ||
    /[\s\p{Cc}]/u.test(normalized) ||
    !/^[^@]+@[^@.]+(\.[^@.]+)+$/u.test(normalized)
  ) {
    throw new WalletError('invalid-email', 'Enter a valid e-mail address');
  }
  return normalized;
}
