import { utf8ToBytes } from '../util/bytes';
import { InvalidWalletNameError } from './errors';

/**
 * Maximum length of a wallet (passkey user) name, in UTF-8 bytes. WebAuthn only guarantees that authenticators keep
 * `user.name` / `user.displayName` of up to 64 bytes; longer values may be truncated or refused.
 */
export const WALLET_NAME_MAX_LENGTH = 64;

/**
 * Characters a wallet name must not contain: control characters (C0, DEL, C1), line and paragraph separators,
 * lone surrogates and the bidi controls (ALM, LRM, RLM, LRE/RLE/PDF/LRO/RLO, LRI/RLI/FSI/PDI).
 */
const FORBIDDEN = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}؜‎‏‪-‮⁦-⁩]/u;

/**
 * Validates a wallet name for the passkey `user.name` / `user.displayName` and returns it trimmed. Throws
 * {@link InvalidWalletNameError} when it is not a string, is empty after trimming, contains a forbidden character or
 * is longer than {@link WALLET_NAME_MAX_LENGTH} UTF-8 bytes.
 */
export function normalizeWalletName(name: unknown): string {
  if (typeof name !== 'string') throw new InvalidWalletNameError('must be a string');
  const trimmed = name.trim();
  if (trimmed.length === 0) throw new InvalidWalletNameError('must not be empty');
  if (FORBIDDEN.test(trimmed)) {
    throw new InvalidWalletNameError('must not contain control, line separator or bidi characters');
  }
  if (utf8ToBytes(trimmed).byteLength > WALLET_NAME_MAX_LENGTH) {
    throw new InvalidWalletNameError(`must be at most ${WALLET_NAME_MAX_LENGTH} bytes in UTF-8`);
  }
  return trimmed;
}
