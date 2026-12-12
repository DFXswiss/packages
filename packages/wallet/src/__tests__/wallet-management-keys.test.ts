import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { HDKey } from '@scure/bip32';
import { createBase58check } from '@scure/base';
import { looksLikePlaintextSecret, parseExtendedPublicKey, parseWif, wifPublicKeyHex } from '../index';
import { BITCOIN_BIP32_VERSIONS } from '../derivation/bitcoin-keys';
import { bytesToHex, concatBytes, hexToBytes } from '../util/bytes';

const base58check = createBase58check(sha256);

// Known WIF vectors of the Bitcoin wiki ("Wallet import format"): private key 0C28FCA3...AA1D.
const PRIVATE_KEY = '0c28fca386c7a227600b2fe50b7cae11ec86d3bf1fbe471be89827e19d72aa1d';
const WIF_COMPRESSED = 'KwdMAjGmerYanjeui5SHS7JkmpZvVipYvB2LJGU1ZxJwYvP98617';
const WIF_UNCOMPRESSED = '5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ';

function wif(version: number, key: Uint8Array, suffix?: number): string {
  return base58check.encode(
    concatBytes(new Uint8Array([version]), key, new Uint8Array(suffix === undefined ? [] : [suffix])),
  );
}

/** The account key `m/<purpose>'/<coin>'/0'` of a fixed seed, with the given version bytes. */
function accountKey(path: string, network: 'mainnet' | 'testnet4', version?: number, privateKey = false): string {
  const master = HDKey.fromMasterSeed(new Uint8Array(32).fill(1), BITCOIN_BIP32_VERSIONS[network]);
  const node = master.derive(path);
  const text = privateKey ? node.privateExtendedKey : node.publicExtendedKey;
  if (version === undefined) return text;
  const payload = base58check.decode(text);
  new DataView(payload.buffer, payload.byteOffset).setUint32(0, version);
  return base58check.encode(payload);
}

function fingerprint(network: 'mainnet' | 'testnet4'): string {
  const master = HDKey.fromMasterSeed(new Uint8Array(32).fill(1), BITCOIN_BIP32_VERSIONS[network]);
  return master.fingerprint.toString(16).padStart(8, '0');
}

describe('parseWif', () => {
  it('parses the known compressed and uncompressed mainnet keys', () => {
    const compressed = parseWif(` ${WIF_COMPRESSED} `, 'mainnet');
    expect(bytesToHex(compressed.privateKey)).toBe(PRIVATE_KEY);
    expect(compressed.compressed).toBe(true);
    expect(bytesToHex(compressed.publicKey)).toBe(bytesToHex(secp256k1.getPublicKey(hexToBytes(PRIVATE_KEY), true)));
    const uncompressed = parseWif(WIF_UNCOMPRESSED, 'mainnet');
    expect(uncompressed.compressed).toBe(false);
    expect(uncompressed.publicKey).toHaveLength(65);
    expect(wifPublicKeyHex(WIF_COMPRESSED, 'mainnet')).toMatch(/^0[23][0-9a-f]{64}$/);
  });

  it('takes a testnet key on testnet4 and regtest, never on mainnet', () => {
    const key = wif(0xef, hexToBytes(PRIVATE_KEY), 1);
    expect(bytesToHex(parseWif(key, 'testnet4').privateKey)).toBe(PRIVATE_KEY);
    expect(bytesToHex(parseWif(key, 'regtest').privateKey)).toBe(PRIVATE_KEY);
    expect(() => parseWif(key, 'mainnet')).toThrow(expect.objectContaining({ code: 'private-key-wrong-network' }));
    expect(() => parseWif(WIF_COMPRESSED, 'testnet4')).toThrow(
      expect.objectContaining({ code: 'private-key-wrong-network' }),
    );
  });

  it.each([
    ['no text', 5 as unknown as string],
    ['garbage', 'not a key'],
    ['a wrong checksum', `${WIF_COMPRESSED.slice(0, -1)}8`],
    ['a wrong length', wif(0x80, new Uint8Array(31).fill(1))],
    ['a wrong compression flag', wif(0x80, hexToBytes(PRIVATE_KEY), 2)],
    ['another version', wif(0x81, hexToBytes(PRIVATE_KEY), 1)],
    ['the key zero', wif(0x80, new Uint8Array(32), 1)],
    ['a key above the curve order', wif(0x80, new Uint8Array(32).fill(0xff), 1)],
  ])('refuses %s', (_name, value) => {
    expect(() => parseWif(value, 'mainnet')).toThrow(expect.objectContaining({ code: 'invalid-private-key' }));
  });
});

describe('parseExtendedPublicKey', () => {
  const xpub84 = accountKey("m/84'/0'/0'", 'mainnet');
  const zpub = accountKey("m/84'/0'/0'", 'mainnet', 0x04b24746);
  const ypub = accountKey("m/49'/0'/0'", 'mainnet', 0x049d7cb2);
  const tpub = accountKey("m/86'/1'/0'", 'testnet4');
  const vpub = accountKey("m/84'/1'/0'", 'testnet4', 0x045f1cf6);
  const upub = accountKey("m/49'/1'/0'", 'testnet4', 0x044a5262);

  it('takes the script type from the origin, else the version, else the given type, else pkh', () => {
    expect(parseExtendedPublicKey(`[${fingerprint('mainnet')}/84'/0'/0']${xpub84}`, 'mainnet')).toEqual({
      extendedKey: `[${fingerprint('mainnet')}/84'/0'/0']${xpub84}`,
      scriptType: 'wpkh',
    });
    expect(parseExtendedPublicKey(`[${fingerprint('mainnet')}/86h/0h/0h]${xpub84}`, 'mainnet').scriptType).toBe('tr');
    expect(parseExtendedPublicKey(zpub, 'mainnet')).toEqual({ extendedKey: zpub, scriptType: 'wpkh' });
    expect(parseExtendedPublicKey(ypub, 'mainnet').scriptType).toBe('sh-wpkh');
    expect(parseExtendedPublicKey(xpub84, 'mainnet').scriptType).toBe('pkh');
    expect(parseExtendedPublicKey(xpub84, 'mainnet', 'tr').scriptType).toBe('tr');
    expect(parseExtendedPublicKey(` ${tpub}\n`, 'testnet4')).toEqual({ extendedKey: tpub, scriptType: 'pkh' });
    expect(parseExtendedPublicKey(vpub, 'regtest').scriptType).toBe('wpkh');
    expect(parseExtendedPublicKey(upub, 'testnet4', 'sh-wpkh').scriptType).toBe('sh-wpkh');
    expect(parseExtendedPublicKey(`[${fingerprint('testnet4')}/44'/1'/0']${tpub}`, 'testnet4').scriptType).toBe('pkh');
  });

  it('reads the origin as wallet-api does: numbers, the coin of the network, an account below 2^31', () => {
    const padded = `[${fingerprint('mainnet')}/084'/00'/2147483647']${xpub84}`;
    expect(parseExtendedPublicKey(padded, 'mainnet')).toEqual({ extendedKey: padded, scriptType: 'wpkh' });
    const unhardened = `[${fingerprint('mainnet')}/84'/0'/0']${accountKey("m/84'/0'/0", 'mainnet')}`;
    expect(parseExtendedPublicKey(unhardened, 'mainnet').scriptType).toBe('wpkh');
    for (const origin of ["84'/2'/0'", "84'/1'/0'", "84'/0'/2147483648'", "84'/0'/4294967296'"]) {
      expect(() => parseExtendedPublicKey(`[${fingerprint('mainnet')}/${origin}]${xpub84}`, 'mainnet')).toThrow(
        expect.objectContaining({ code: 'invalid-extended-key' }),
      );
    }
    expect(() => parseExtendedPublicKey(`[${fingerprint('testnet4')}/84'/0'/0']${vpub}`, 'testnet4')).toThrow(
      expect.objectContaining({ code: 'invalid-extended-key' }),
    );
  });

  it('refuses sources that disagree', () => {
    for (const [key, type] of [
      [`[${fingerprint('mainnet')}/84'/0'/0']${ypub}`, undefined],
      [zpub, 'tr'],
      [`[${fingerprint('mainnet')}/44'/0'/0']${xpub84}`, 'wpkh'],
    ] as const) {
      expect(() => parseExtendedPublicKey(key, 'mainnet', type)).toThrow(
        expect.objectContaining({ code: 'extended-key-script-type-conflict' }),
      );
    }
  });

  it('refuses a private extended key on the device', () => {
    for (const key of [
      accountKey("m/84'/0'/0'", 'mainnet', undefined, true),
      accountKey("m/84'/0'/0'", 'mainnet', 0x04b2430c, true),
      accountKey("m/84'/1'/0'", 'testnet4', undefined, true),
    ]) {
      expect(() => parseExtendedPublicKey(key, 'mainnet')).toThrow(
        expect.objectContaining({ code: 'extended-private-key' }),
      );
    }
  });

  it('refuses a key of another network', () => {
    expect(() => parseExtendedPublicKey(tpub, 'mainnet')).toThrow(
      expect.objectContaining({ code: 'extended-key-wrong-network' }),
    );
    expect(() => parseExtendedPublicKey(zpub, 'testnet4')).toThrow(
      expect.objectContaining({ code: 'extended-key-wrong-network' }),
    );
  });

  it.each([
    ['no text', 7 as unknown as string],
    ['garbage', 'xpub-not-a-key'],
    ['a wrong checksum', `${xpub84.slice(0, -1)}${xpub84.endsWith('1') ? '2' : '1'}`],
    ['another length', base58check.encode(new Uint8Array(77))],
    ['an unknown version', accountKey("m/84'/0'/0'", 'mainnet', 0x0295b43f)],
    ['a master key', HDKey.fromMasterSeed(new Uint8Array(32).fill(1)).publicExtendedKey],
    ['an address key (depth 5)', accountKey("m/84'/0'/0'/0/0", 'mainnet')],
    ['an origin with two steps', `[${fingerprint('mainnet')}/84'/0']${xpub84}`],
    ['an origin with an unhardened step', `[${fingerprint('mainnet')}/84'/0'/0]${xpub84}`],
    ['an unknown purpose', `[${fingerprint('mainnet')}/85'/0'/0']${xpub84}`],
    ['an unhardened account without origin', accountKey("m/84'/0'/0", 'mainnet')],
  ])('refuses %s', (_name, value) => {
    expect(() => parseExtendedPublicKey(value, 'mainnet')).toThrow(
      expect.objectContaining({ code: 'invalid-extended-key' }),
    );
  });

  it('refuses a key that is no curve point', () => {
    const payload = base58check.decode(xpub84);
    payload.set(concatBytes(new Uint8Array([2]), new Uint8Array(32).fill(0xff)), 45);
    expect(() => parseExtendedPublicKey(base58check.encode(payload), 'mainnet')).toThrow(
      expect.objectContaining({ code: 'invalid-extended-key' }),
    );
  });
});

describe('looksLikePlaintextSecret', () => {
  const xprv = accountKey("m/84'/0'/0'", 'mainnet', undefined, true);

  it.each([
    ['a WIF key', WIF_COMPRESSED],
    ['an uncompressed WIF key', WIF_UNCOMPRESSED],
    ['a private extended key', xprv],
    ['a private extended key inside a descriptor', `wpkh([deadbeef/84'/0'/0']${xprv}/0/*)`],
    ['32 bytes in hex', PRIVATE_KEY],
    ['32 bytes in 0x hex', `0x${PRIVATE_KEY.toUpperCase()}`],
    ['twelve words', 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'],
  ])('finds %s', (_name, value) => {
    expect(looksLikePlaintextSecret(value)).toBe(true);
  });

  const words = 'legal winner thank year wave sausage worth useful legal winner thank yellow'.split(' ');

  it.each([
    ['comma-separated words', [words.join(', ')]],
    ['numbered words', [words.map((word, index) => `${index + 1}.${word}`).join(' ')]],
    ['tightly numbered words', [words.map((word, index) => `${index + 1}${word}`).join(',')]],
    ['words in capitals behind a label', [`Recovery: ${words.join('-').toUpperCase()}`]],
    ['one word per entry', words],
    ['words split over two entries', [words.slice(0, 6).join(' '), words.slice(6).join(' ')]],
    ['words in a script without case', [Array(12).fill('あいう').join('・')]],
    ['twelve Han words without separators', ['的一是在不了有和人这中大']],
    ['twelve Han words in groups of four', ['的一是在 不了有和 人这中大']],
    ['twelve Han words over two entries', ['的一是在不了', '有和人这中大']],
    ['a WIF key inside a longer base58 run', [`2${WIF_COMPRESSED}xyz`]],
    ['an uncompressed WIF key glued to other text', [`abc${WIF_UNCOMPRESSED}`]],
    ['a private extended key of another version', [accountKey("m/84'/0'/0'", 'mainnet', 0x02aa7a99, true)]],
    ['a run too long to check', ['5'.repeat(400)]],
  ])('finds %s', (_name, value) => {
    expect(looksLikePlaintextSecret(value)).toBe(true);
  });

  it.each([
    ['eleven words over two entries', [words.slice(0, 5).join(' '), words.slice(5, 11).join(' ')]],
    ['eleven Han words', ['的一是在不了有和人这中']],
    [
      'twelve words broken by an entry that is no text',
      [...words.slice(0, 6), 5 as unknown as string, ...words.slice(6)],
    ],
    ['mixed-case pieces such as base64url', [Array(12).fill('aBcD').join('-')]],
    ['one-letter pieces', [Array(12).fill('a').join(' ')]],
    ['addresses', ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx']],
    ['a public extended key glued to a letter', [`a${accountKey("m/84'/0'/0'", 'mainnet')}`]],
  ])('passes %s', (_name, value) => {
    expect(looksLikePlaintextSecret(value)).toBe(false);
  });

  it.each([
    ['an address', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'],
    ['a public extended key', accountKey("m/84'/0'/0'", 'mainnet')],
    ['eleven words', 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'],
    ['a public key in hex', `02${PRIVATE_KEY}`],
    ['no text', undefined as unknown as string],
  ])('passes %s', (_name, value) => {
    expect(looksLikePlaintextSecret(value)).toBe(false);
  });
});
