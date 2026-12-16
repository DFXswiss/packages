import { PASSWORD_MIN_LENGTH } from './passphrase';

/** A rough strength of a new password, for the hint next to the field; only `too-short` is refused. */
export type PasswordStrength = 'too-short' | 'weak' | 'fair' | 'strong';

const CHARACTER_CLASSES = [/\p{Ll}/u, /\p{Lu}/u, /\p{Nd}/u, /[^\p{Ll}\p{Lu}\p{Nd}]/u];

/** Fewer different characters than this make a password weak whatever its length ("aaaaaaaaaaaa"). */
const MIN_DISTINCT_CHARACTERS = 5;

/**
 * Rates a new password on this device; it is never sent. Counts characters after Unicode NFKC as
 * {@link checkNewPassword} does: `too-short` below {@link PASSWORD_MIN_LENGTH} (the only refusal), `weak` with fewer
 * than five different characters or one kind of character (lower case, upper case, digits, others) below 14
 * characters, `strong` from 16 characters with two kinds or from 12 characters with three kinds, `fair` otherwise.
 * It is a hint against obvious choices, not an estimate of the time to guess the password.
 */
export function passwordStrength(password: string): PasswordStrength {
  const characters = typeof password === 'string' ? [...password.normalize('NFKC')] : [];
  const length = characters.length;
  if (length < PASSWORD_MIN_LENGTH) return 'too-short';
  const kinds = CHARACTER_CLASSES.filter((kind) => characters.some((character) => kind.test(character))).length;
  if (new Set(characters).size < MIN_DISTINCT_CHARACTERS || (kinds === 1 && length < 14)) return 'weak';
  if ((length >= 16 && kinds >= 2) || (length >= 12 && kinds >= 3)) return 'strong';
  return 'fair';
}
