import { bytesToUtf8, utf8ToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import { BIP39_LANGUAGES, Bip39Language, normalizeBip39Passphrase, normalizeImportMnemonic } from './bip39';

/** Longest name of an imported wallet, after trimming. */
export const IMPORT_NAME_MAX_LENGTH = 64;

/**
 * What the device encrypts for one imported seed (decisions E-26, E-29): the words, the optional BIP-39 passphrase,
 * and the name. It exists only in the memory of the tab; the server stores it encrypted.
 */
export interface ImportedSeedPlaintext {
  t: 'bip39';
  v: 1;
  /** NFKD, words separated by one space. */
  mnemonic: string;
  language: Bip39Language;
  /** NFKD; empty when there is none. */
  passphrase: string;
  name: string;
  createdAt: string;
}

/** A name of 1 to 64 characters after trimming, without control characters. */
export function normalizeImportName(name: string): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed.length === 0 || [...trimmed].length > IMPORT_NAME_MAX_LENGTH || /\p{Cc}/u.test(trimmed)) {
    throw new WalletError('invalid-import-name', `The name needs 1 to ${IMPORT_NAME_MAX_LENGTH} characters`);
  }
  return trimmed;
}

/** The plaintext of a new import from the user's input; checks words, passphrase, and name. */
export function buildImportedSeedPlaintext(
  input: { mnemonic: string; passphrase?: string; name: string },
  now: Date = new Date(),
): ImportedSeedPlaintext {
  const { mnemonic, language } = normalizeImportMnemonic(input.mnemonic);
  return {
    t: 'bip39',
    v: 1,
    mnemonic,
    language,
    passphrase: normalizeBip39Passphrase(input.passphrase),
    name: normalizeImportName(input.name),
    createdAt: now.toISOString(),
  };
}

/** UTF-8 JSON bytes; the caller wipes them after encrypting. */
export function encodeImportedSeedPlaintext(plaintext: ImportedSeedPlaintext): Uint8Array {
  return utf8ToBytes(JSON.stringify(plaintext));
}

/** Parses the decrypted bytes and checks them as at the import; `invalid-imported-seed` otherwise. */
export function decodeImportedSeedPlaintext(bytes: Uint8Array): ImportedSeedPlaintext {
  let value: Partial<ImportedSeedPlaintext>;
  try {
    value = JSON.parse(bytesToUtf8(bytes));
  } catch {
    throw new WalletError('invalid-imported-seed', 'The imported seed is not readable');
  }
  if (
    value?.t !== 'bip39' ||
    value.v !== 1 ||
    typeof value.passphrase !== 'string' ||
    typeof value.createdAt !== 'string' ||
    !BIP39_LANGUAGES.includes(value.language as Bip39Language)
  ) {
    throw new WalletError('invalid-imported-seed', 'The imported seed is not readable');
  }
  const checked = normalizeImportMnemonic(value.mnemonic as string);
  return {
    t: 'bip39',
    v: 1,
    mnemonic: checked.mnemonic,
    language: value.language as Bip39Language,
    passphrase: value.passphrase,
    name: normalizeImportName(value.name as string),
    createdAt: value.createdAt,
  };
}
