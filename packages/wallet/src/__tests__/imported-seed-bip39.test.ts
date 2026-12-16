import { entropyToMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39';
import { wordlist as english } from '@scure/bip39/wordlists/english';
import {
  BIP39_LANGUAGES,
  BIP39_WORDLISTS,
  ImportMnemonicError,
  importMnemonicWords,
  isElectrumSeed,
  normalizeBip39Passphrase,
  normalizeImportMnemonic,
  suggestBip39Words,
} from '../imported-seed/bip39';
import { bytesToHex } from '../util/bytes';

/** Official BIP-39 vector (trezor/python-mnemonic vectors.json, english, entropy 00…00, 256 bits). */
const VECTOR_24 = {
  mnemonic: `${'abandon '.repeat(23)}art`,
  seed: 'bda85446c68413707090a52022edd26a1c9462295029f2e60cd7c4f2bbd3097170af7a4d73245cafa9c3cca8d561a7c3de6f5d4a10be8ed2a5e608d68f92fcc8',
};

function code(run: () => unknown): { code: string; wordIndex?: number } {
  try {
    run();
  } catch (error) {
    const failure = error as ImportMnemonicError;
    return { code: failure.code, ...(failure.wordIndex !== undefined ? { wordIndex: failure.wordIndex } : {}) };
  }
  return { code: 'ok' };
}

describe('recovery words of an import (BIP-39, decision E-30)', () => {
  it('knows the ten official wordlists with 2048 words each', () => {
    expect(BIP39_LANGUAGES).toHaveLength(10);
    for (const language of BIP39_LANGUAGES) expect(BIP39_WORDLISTS[language]).toHaveLength(2048);
  });

  it.each([16, 20, 24, 28, 32])('accepts %i bytes of entropy in every language', (bytes) => {
    for (const language of BIP39_LANGUAGES) {
      const entropy = new Uint8Array(bytes).map((_, i) => (i * 37 + bytes) & 0xff);
      const mnemonic = entropyToMnemonic(entropy, BIP39_WORDLISTS[language] as string[]);
      const result = normalizeImportMnemonic(mnemonic);
      expect(result.wordCount).toBe((bytes * 8 + bytes / 4) / 11);
      expect(validateMnemonic(result.mnemonic, BIP39_WORDLISTS[result.language] as string[])).toBe(true);
      // The seed is that of the original text: BIP-39 normalises it in the same way.
      expect(bytesToHex(mnemonicToSeedSync(result.mnemonic, 'x'))).toBe(bytesToHex(mnemonicToSeedSync(mnemonic, 'x')));
    }
  });

  it('matches the BIP-39 test vector with the passphrase TREZOR', () => {
    const { mnemonic, language } = normalizeImportMnemonic(
      '  Abandon abandon abandon abandon abandon abandon\nabandon abandon abandon abandon abandon about ',
    );
    expect(language).toBe('english');
    expect(bytesToHex(mnemonicToSeedSync(mnemonic, normalizeBip39Passphrase('TREZOR')))).toBe(
      'c55257c360c07c72029aebc1b53c05ed0362ada38ead3e3e9efa3708e53495531f09a6987599d18264c1e1c92f2cf141630c7a3c4ab7c81b2f001698e7463b04',
    );
  });

  it('matches the official 24-word vector with the passphrase TREZOR', () => {
    const { mnemonic, wordCount } = normalizeImportMnemonic(VECTOR_24.mnemonic);
    expect(wordCount).toBe(24);
    expect(bytesToHex(mnemonicToSeedSync(mnemonic, normalizeBip39Passphrase('TREZOR')))).toBe(VECTOR_24.seed);
  });

  it('flags valid BIP-39 words that carry the Electrum seed mark', () => {
    const find = () => {
      for (let n = 0; ; n++) {
        const entropy = new Uint8Array(16).map((_, i) => (n * 31 + i * 7) & 0xff);
        const mnemonic = entropyToMnemonic(entropy, english);
        if (isElectrumSeed(mnemonic.split(' '))) return mnemonic;
      }
    };
    expect(normalizeImportMnemonic(find()).electrumLike).toBe(true);
    expect(normalizeImportMnemonic('abandon '.repeat(11) + 'about').electrumLike).toBe(false);
  });

  it('joins CJK characters as Electrum does before checking its mark', () => {
    expect(isElectrumSeed(['的', '一'])).toBe(isElectrumSeed(['的一']));
  });

  it('reads the ideographic spaces of a Japanese mnemonic', () => {
    const japanese = entropyToMnemonic(new Uint8Array(16), BIP39_WORDLISTS.japanese as string[]);
    expect(japanese).toContain('　');
    const result = normalizeImportMnemonic(japanese);
    expect(result.language).toBe('japanese');
    expect(result.mnemonic).not.toContain('　');
  });

  it('normalises a passphrase to NFKD and keeps an absent one empty', () => {
    expect(normalizeBip39Passphrase('Ｐａｓｓ')).toBe('Pass');
    expect(normalizeBip39Passphrase(undefined)).toBe('');
  });

  it.each([
    ['nothing', '', { code: 'mnemonic-empty' }],
    ['no text', 7 as unknown as string, { code: 'mnemonic-empty' }],
    ['11 words', 'abandon '.repeat(11), { code: 'mnemonic-word-count' }],
    [
      'a word of no list',
      `${'abandon '.repeat(5)}bitcoin ${'abandon '.repeat(5)}about`,
      { code: 'mnemonic-unknown-word', wordIndex: 5 },
    ],
    ['a wrong checksum', 'abandon '.repeat(12), { code: 'mnemonic-checksum' }],
  ])('refuses %s', (_name, input, expected) => {
    expect(code(() => normalizeImportMnemonic(input))).toEqual(expected);
  });

  it('refuses an Electrum seed with its own message', () => {
    // A deterministic search for English word sets that Electrum marks as a seed and that are no BIP-39 mnemonic.
    const find = (count: number) => {
      for (let n = 0; ; n++) {
        const words = Array.from({ length: count }, (_, i) => english[(n * 7919 + i * 104729) % 2048]);
        if (isElectrumSeed(words) && !validateMnemonic(words.join(' '), english)) return words.join(' ');
      }
    };
    expect(code(() => normalizeImportMnemonic(find(12)))).toEqual({ code: 'mnemonic-electrum' });
    expect(code(() => normalizeImportMnemonic(find(13)))).toEqual({ code: 'mnemonic-electrum' });
    expect(isElectrumSeed(importMnemonicWords('abandon '.repeat(11) + 'about'))).toBe(false);
  });

  it('splits at any whitespace in NFKD and lower case', () => {
    expect(importMnemonicWords(' ABANDON\tabout\n ')).toEqual(['abandon', 'about']);
    expect(importMnemonicWords(undefined as unknown as string)).toEqual([]);
  });

  it('suggests words of one list or of all lists', () => {
    expect(suggestBip39Words('aba', 'english')).toEqual(['abandon']);
    expect(suggestBip39Words('ZOO', 'english')).toEqual(['zoo']);
    expect(suggestBip39Words('ab', undefined, 3)).toHaveLength(3);
    expect(suggestBip39Words('a', 'english', 2)).toEqual(['abandon', 'ability']);
    expect(suggestBip39Words('qqq')).toEqual([]);
    expect(suggestBip39Words('', 'english')).toEqual([]);
    expect(suggestBip39Words('a', 'english', 0)).toEqual([]);
    expect(suggestBip39Words(undefined as unknown as string)).toEqual([]);
  });
});
