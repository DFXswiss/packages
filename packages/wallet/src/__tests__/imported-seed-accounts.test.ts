import { descriptorChecksum } from '../derivation/descriptor';
import { KeyRing } from '../derivation/keyring';
import { ImportAccount, importAccounts, importAddress, importPurpose } from '../imported-seed/descriptors';
import {
  IMPORT_NAME_MAX_LENGTH,
  buildImportedSeedPlaintext,
  decodeImportedSeedPlaintext,
  encodeImportedSeedPlaintext,
  normalizeImportName,
} from '../imported-seed/payload';
import { IMPORT_SCRIPT_TYPES, IMPORT_SPENDABLE_TYPES } from '../imported-seed/script-types';
import { utf8ToBytes } from '../util/bytes';

/** The mnemonic of the test vectors of BIP-44, BIP-49, BIP-84, and BIP-86. */
const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('accounts of an imported seed (decision E-28)', () => {
  const mainnet = KeyRing.fromImportedSeed({ mnemonic: ABANDON }, { bitcoinNetwork: 'mainnet' });
  const testnet = KeyRing.fromImportedSeed({ mnemonic: ABANDON }, { bitcoinNetwork: 'testnet4' });

  it('derives the four public accounts with origin and BIP-380 checksum', () => {
    const accounts = importAccounts(mainnet);
    expect(accounts.map((account) => [account.scriptType, account.path])).toEqual([
      ['wpkh', "m/84'/0'/0'"],
      ['tr', "m/86'/0'/0'"],
      ['sh-wpkh', "m/49'/0'/0'"],
      ['pkh', "m/44'/0'/0'"],
    ]);
    expect(accounts[0].fingerprint).toBe('73c5da0a');
    expect(accounts[0].xpub).toBe(
      'xpub6CatWdiZiodmUeTDp8LT5or8nmbKNcuyvz7WyksVFkKB4RHwCD3XyuvPEbvqAQY3rAPshWcMLoP2fMFMKHPJ4ZeZXYVUhLv1VMrjPC7PW6V',
    );
    expect(accounts[2].descriptor).toMatch(/^sh\(wpkh\(\[73c5da0a\/49h\/0h\/0h\]xpub[^/]+\/<0;1>\/\*\)\)#[a-z0-9]{8}$/);
    for (const account of accounts) {
      const [body, checksum] = account.descriptor.split('#');
      expect(descriptorChecksum(body)).toBe(checksum);
    }
  });

  it.each([
    ['wpkh', 0, 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'],
    ['wpkh', 1, 'bc1q8c6fshw2dlwun7ekn9qwf37cu2rn755upcp6el'],
    ['tr', 0, 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr'],
    ['tr', 1, 'bc1p3qkhfews2uk44qtvauqyr2ttdsw7svhkl9nkm9s9c3x4ax5h60wqwruhk7'],
    ['pkh', 0, '1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA'],
  ] as const)('gives the BIP test vector of %s chain %i', (type, chain, address) => {
    const account = importAccounts(mainnet).find((entry) => entry.scriptType === type) as ImportAccount;
    expect(importAddress(account, 'mainnet', chain, 0)).toBe(address);
  });

  it('gives the BIP-49 test vector on testnet', () => {
    const account = importAccounts(testnet).find((entry) => entry.scriptType === 'sh-wpkh') as ImportAccount;
    expect(account.path).toBe("m/49'/1'/0'");
    expect(importAddress(account, 'testnet4', 0, 0)).toBe('2Mww8dCYPUpKHofjgcXcBCEGmniw9CoaiD2');
  });

  it('matches the BIP-84 address of the key ring itself', () => {
    const account = importAccounts(mainnet)[0];
    expect(importAddress(account, 'mainnet', 0, 3)).toBe(mainnet.bitcoinAddress(0, 3).address);
  });

  it('uses the passphrase, and the v1 derivation of the passkey wallet stays untouched', () => {
    const withPassphrase = KeyRing.fromImportedSeed(
      { mnemonic: ABANDON, passphrase: 'TREZOR' },
      { bitcoinNetwork: 'mainnet' },
    );
    expect(withPassphrase.bitcoinAddress(0, 0).address).not.toBe(mainnet.bitcoinAddress(0, 0).address);
    expect(KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' }).bitcoinAddress(0, 0).address).toBe(
      mainnet.bitcoinAddress(0, 0).address,
    );
    expect(mainnet.mnemonic()).toBe(ABANDON);
    expect(() => KeyRing.fromImportedSeed({ mnemonic: 'abandon' }, { bitcoinNetwork: 'mainnet' })).toThrow();
  });

  it('refuses a wiped ring, an unknown type, and characters outside the descriptor set', () => {
    const ring = KeyRing.fromImportedSeed({ mnemonic: ABANDON }, { bitcoinNetwork: 'regtest', env: 'loc' });
    ring.wipe();
    expect(() => importAccounts(ring)).toThrow('wiped');
    const account = importAccounts(mainnet)[0];
    expect(() => importAddress({ ...account, scriptType: 'p2sh' as never }, 'mainnet', 0, 0)).toThrow(
      'Unknown script type',
    );
    expect(() => importAddress(account, 'mainnet', 2 as never, 0)).toThrow();
    expect(() => descriptorChecksum('wpkh(ä)')).toThrow('Descriptor contains a character outside BIP-380');
    // BIP-380 test vectors.
    expect(descriptorChecksum('raw(deadbeef)')).toBe('89f8spxm');
    expect(
      descriptorChecksum(
        "sh(multi(2,[00000000/111'/222]xprvA1RpRA33e1JQ7ifknakTFpgNXPmW2YvmhqLQYMmrj4xJXXWYpDPS3xz7iAxn8L39njGVyuoseXzU6rcxFLJ8HFsTjSyQbLYnMpCqE2VbFWc,xprv9uPDJpEQgRQfDcW7BkF7eTya6RPxXeJCqCJGHuCJ4GiRVLzkTXBAJMu2qaMWPrS7AANYqdq6vcBcBUdJCVVFceUvJFjaPdGZ2y9WACViL4L/0))",
      ),
    ).toBe('ggrsrxfy');
    expect(descriptorChecksum('a')).toHaveLength(8);
    expect(descriptorChecksum('ab')).toHaveLength(8);
  });

  it('names the purposes and spends BIP-84 only in this release', () => {
    expect(IMPORT_SCRIPT_TYPES.map(importPurpose)).toEqual([84, 86, 49, 44]);
    expect([...IMPORT_SPENDABLE_TYPES]).toEqual(['wpkh']);
  });
});

describe('plaintext of an imported seed (decisions E-26, E-29)', () => {
  const now = new Date('2026-12-07T10:00:00Z');

  it('holds words, passphrase, and name, and reads back what it wrote', () => {
    const plaintext = buildImportedSeedPlaintext(
      { mnemonic: ` ${ABANDON.toUpperCase()} `, passphrase: 'pass', name: ' Savings ' },
      now,
    );
    expect(plaintext).toEqual({
      t: 'bip39',
      v: 1,
      mnemonic: ABANDON,
      language: 'english',
      passphrase: 'pass',
      name: 'Savings',
      createdAt: '2026-12-07T10:00:00.000Z',
    });
    expect(decodeImportedSeedPlaintext(encodeImportedSeedPlaintext(plaintext))).toEqual(plaintext);
    expect(buildImportedSeedPlaintext({ mnemonic: ABANDON, name: 'x' }).passphrase).toBe('');
  });

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['too long', 'n'.repeat(IMPORT_NAME_MAX_LENGTH + 1)],
    ['a control character', 'a\u0007b'],
    ['no text', 5 as unknown as string],
  ])('refuses a name that is %s', (_name, name) => {
    expect(() => normalizeImportName(name)).toThrow('The name needs 1 to 64 characters');
  });

  it('accepts a name of 64 characters', () => {
    expect(normalizeImportName('ü'.repeat(IMPORT_NAME_MAX_LENGTH))).toHaveLength(IMPORT_NAME_MAX_LENGTH);
  });

  it.each([
    ['no JSON', 'x'],
    ['another type', JSON.stringify({ t: 'electrum', v: 1 })],
    ['another version', JSON.stringify({ t: 'bip39', v: 2 })],
    ['no passphrase', JSON.stringify({ t: 'bip39', v: 1, createdAt: 'x', language: 'english' })],
    ['no time', JSON.stringify({ t: 'bip39', v: 1, passphrase: '', language: 'english' })],
    ['an unknown language', JSON.stringify({ t: 'bip39', v: 1, passphrase: '', createdAt: 'x', language: 'elvish' })],
    ['null', 'null'],
  ])('refuses a decrypted payload with %s', (_name, text) => {
    expect(() => decodeImportedSeedPlaintext(utf8ToBytes(text))).toThrow('The imported seed is not readable');
  });
});
