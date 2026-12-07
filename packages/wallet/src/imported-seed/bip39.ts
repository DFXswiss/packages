import { hmac } from '@noble/hashes/hmac';
import { sha512 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { validateMnemonic } from '@scure/bip39';
import { wordlist as czech } from '@scure/bip39/wordlists/czech';
import { wordlist as english } from '@scure/bip39/wordlists/english';
import { wordlist as french } from '@scure/bip39/wordlists/french';
import { wordlist as italian } from '@scure/bip39/wordlists/italian';
import { wordlist as japanese } from '@scure/bip39/wordlists/japanese';
import { wordlist as korean } from '@scure/bip39/wordlists/korean';
import { wordlist as portuguese } from '@scure/bip39/wordlists/portuguese';
import { wordlist as chineseSimplified } from '@scure/bip39/wordlists/simplified-chinese';
import { wordlist as spanish } from '@scure/bip39/wordlists/spanish';
import { wordlist as chineseTraditional } from '@scure/bip39/wordlists/traditional-chinese';
import { WalletError } from '../util/errors';

/**
 * Validation of BIP-39 recovery words for the import of an existing seed (M-03 part B, decision E-30: every official
 * wordlist). This is separate from derivation v1 of the passkey wallet, which stays 12 English words.
 */

export type Bip39Language =
  | 'english'
  | 'japanese'
  | 'korean'
  | 'spanish'
  | 'chinese_simplified'
  | 'chinese_traditional'
  | 'french'
  | 'italian'
  | 'czech'
  | 'portuguese';

/** The ten official BIP-39 wordlists, in the order a word that is in several lists is attributed. */
export const BIP39_WORDLISTS: Readonly<Record<Bip39Language, readonly string[]>> = Object.freeze({
  english,
  japanese,
  korean,
  spanish,
  chinese_simplified: chineseSimplified,
  chinese_traditional: chineseTraditional,
  french,
  italian,
  czech,
  portuguese,
});

export const BIP39_LANGUAGES = Object.keys(BIP39_WORDLISTS) as Bip39Language[];

/** Word counts of a BIP-39 mnemonic (128 to 256 bits of entropy). */
export const BIP39_WORD_COUNTS: readonly number[] = [12, 15, 18, 21, 24];

export type ImportMnemonicErrorCode =
  | 'mnemonic-empty'
  | 'mnemonic-word-count'
  | 'mnemonic-unknown-word'
  | 'mnemonic-checksum'
  | 'mnemonic-electrum';

/** Why recovery words were refused; `wordIndex` (0-based) names the first unknown word. No word is in the message. */
export class ImportMnemonicError extends WalletError {
  constructor(
    code: ImportMnemonicErrorCode,
    message: string,
    readonly wordIndex?: number,
  ) {
    super(code, message);
  }
}

export interface ImportMnemonic {
  /** NFKD, lower case, words separated by one ASCII space: the text the seed is derived from. */
  mnemonic: string;
  language: Bip39Language;
  wordCount: number;
  /**
   * The words are valid BIP-39 and also carry Electrum's seed mark (about 1 in 256 BIP-39 phrases do by chance). The
   * app asks whether they come from Electrum: an Electrum seed imported as BIP-39 gives other, empty addresses.
   */
  electrumLike: boolean;
}

/** Scripts whose characters Electrum joins without spaces before it checks the seed mark. */
const CJK_SPACE =
  /(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]) (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu;

/** NFKD and lower case, split at any whitespace (also the ideographic space of Japanese mnemonics). */
export function importMnemonicWords(input: string): string[] {
  if (typeof input !== 'string') return [];
  return (
    input
      .normalize('NFKD')
      .toLowerCase()
      // NFKD turns the ideographic space (U+3000) into a plain space; `\s` covers the rest.
      .split(/\s+/u)
      .filter((word) => word.length > 0)
  );
}

/** The wordlist entries in NFKD, as the input is compared (the lists are stored in NFKD already). */
const NORMALIZED: Readonly<Record<Bip39Language, ReadonlySet<string>>> = Object.freeze(
  Object.fromEntries(
    BIP39_LANGUAGES.map((language) => [
      language,
      new Set(BIP39_WORDLISTS[language].map((word) => word.normalize('NFKD'))),
    ]),
  ) as unknown as Record<Bip39Language, ReadonlySet<string>>,
);

/**
 * Whether the text is an Electrum seed (its own format, not BIP-39): Electrum marks a seed by the first hex digits of
 * HMAC-SHA-512 keyed with "Seed version" over the normalised text.
 */
export function isElectrumSeed(words: string[]): boolean {
  const text = words.join(' ').normalize('NFKD').replace(/\p{M}/gu, '').replace(CJK_SPACE, '');
  const version = bytesToHex(hmac(sha512, utf8ToBytes('Seed version'), utf8ToBytes(text)));
  return ['01', '100', '101', '102'].some((prefix) => version.startsWith(prefix));
}

/**
 * Checks recovery words of any official BIP-39 wordlist: 12, 15, 18, 21, or 24 words of one list with a valid
 * checksum. Throws {@link ImportMnemonicError}: `mnemonic-empty`, `mnemonic-word-count`, `mnemonic-unknown-word`
 * (with the index of the first word that is in no list the other words fit), `mnemonic-checksum`, or
 * `mnemonic-electrum` for an Electrum seed.
 */
export function normalizeImportMnemonic(input: string): ImportMnemonic {
  const words = importMnemonicWords(input);
  if (words.length === 0) throw new ImportMnemonicError('mnemonic-empty', 'Enter the recovery words');
  if (!BIP39_WORD_COUNTS.includes(words.length)) {
    if (isElectrumSeed(words)) {
      throw new ImportMnemonicError('mnemonic-electrum', 'Electrum seeds are not BIP-39 recovery words');
    }
    throw new ImportMnemonicError('mnemonic-word-count', 'BIP-39 recovery words are 12, 15, 18, 21, or 24 words');
  }
  const candidates = BIP39_LANGUAGES.filter((language) => words.every((word) => NORMALIZED[language].has(word)));
  if (candidates.length === 0) {
    // The list that knows the most words names the first one it does not know.
    const best = BIP39_LANGUAGES.map((language) => ({
      language,
      known: words.filter((word) => NORMALIZED[language].has(word)).length,
    })).sort((a, b) => b.known - a.known)[0];
    const wordIndex = words.findIndex((word) => !NORMALIZED[best.language].has(word));
    throw new ImportMnemonicError('mnemonic-unknown-word', `Word ${wordIndex + 1} is not a BIP-39 word`, wordIndex);
  }
  const mnemonic = words.join(' ');
  const language = candidates.find((candidate) => validateMnemonic(mnemonic, BIP39_WORDLISTS[candidate] as string[]));
  if (!language) {
    if (isElectrumSeed(words)) {
      throw new ImportMnemonicError('mnemonic-electrum', 'Electrum seeds are not BIP-39 recovery words');
    }
    throw new ImportMnemonicError('mnemonic-checksum', 'The recovery words do not match their checksum');
  }
  return { mnemonic, language, wordCount: words.length, electrumLike: isElectrumSeed(words) };
}

/** A BIP-39 passphrase as BIP-39 derives the seed from it: NFKD. Empty when there is none. */
export function normalizeBip39Passphrase(passphrase: string | undefined): string {
  return (passphrase ?? '').normalize('NFKD');
}

/**
 * Up to `limit` words of the list that start with `prefix` (NFKD, lower case), for the word input. Without a language,
 * every list is searched in the order of {@link BIP39_LANGUAGES} and duplicates are dropped.
 */
export function suggestBip39Words(prefix: string, language?: Bip39Language, limit = 5): string[] {
  const needle = (prefix ?? '').normalize('NFKD').toLowerCase().trim();
  if (needle.length === 0 || limit < 1) return [];
  const result = new Set<string>();
  for (const candidate of language ? [language] : BIP39_LANGUAGES) {
    for (const word of NORMALIZED[candidate]) {
      if (word.startsWith(needle)) result.add(word);
      if (result.size >= limit) return [...result];
    }
  }
  return [...result];
}
