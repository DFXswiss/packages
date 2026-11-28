import { InvalidWalletNameError } from './errors';

/** Maximum length of a wallet (passkey user) name, in Unicode code points. */
export const WALLET_NAME_MAX_LENGTH = 64;

/**
 * Characters a wallet name must not contain: control characters (C0, DEL, C1), line and paragraph separators,
 * lone surrogates and the bidi controls (ALM, LRM, RLM, LRE/RLE/PDF/LRO/RLO, LRI/RLI/FSI/PDI).
 */
const FORBIDDEN = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}؜‎‏\u202a-\u202e\u2066-\u2069]/u;

/**
 * Validates a wallet name for the passkey `user.name` / `user.displayName` and returns it trimmed. Throws
 * {@link InvalidWalletNameError} when it is not a string, is empty after trimming, is longer than
 * {@link WALLET_NAME_MAX_LENGTH} code points or contains a forbidden character.
 */
export function normalizeWalletName(name: unknown): string {
  if (typeof name !== 'string') throw new InvalidWalletNameError('must be a string');
  const trimmed = name.trim();
  const length = [...trimmed].length;
  if (length === 0) throw new InvalidWalletNameError('must not be empty');
  if (length > WALLET_NAME_MAX_LENGTH) {
    throw new InvalidWalletNameError(`must be at most ${WALLET_NAME_MAX_LENGTH} characters`);
  }
  if (FORBIDDEN.test(trimmed)) {
    throw new InvalidWalletNameError('must not contain control, line separator or bidi characters');
  }
  return trimmed;
}
