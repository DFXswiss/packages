import { sha256 } from '@noble/hashes/sha2';
import { createBase58check } from '@scure/base';
import { HDKey } from '@scure/bip32';
import { wordlist as english } from '@scure/bip39/wordlists/english';
// Through the package root, as the app uses them (CONTRIBUTING, "Adding or changing an API call").
import {
  descriptorChecksum,
  importAddress,
  importPreview,
  parseAccountDescriptor,
  recognizeWalletImport,
  type ImportPreview,
  type RecognizedImport,
  type UnsupportedImportReason,
} from '../index';
import { BITCOIN_BIP32_VERSIONS } from '../derivation/bitcoin-keys';
import { concatBytes } from '../util/bytes';

const base58check = createBase58check(sha256);

const MAIN_ROOT = HDKey.fromMasterSeed(new Uint8Array(32).fill(7), BITCOIN_BIP32_VERSIONS.mainnet);
const TEST_ROOT = HDKey.fromMasterSeed(new Uint8Array(32).fill(7), BITCOIN_BIP32_VERSIONS.testnet4);
const XPUB = MAIN_ROOT.derive("m/84'/0'/0'").publicExtendedKey;
const XPRV = MAIN_ROOT.derive("m/84'/0'/0'").privateExtendedKey;
const TPUB = TEST_ROOT.derive("m/84'/1'/0'").publicExtendedKey;

/** The same key under another SLIP-132 version (ypub, zpub, …). */
function withVersion(key: string, version: number): string {
  const payload = Uint8Array.from(base58check.decode(key));
  payload.set([version >>> 24, (version >>> 16) & 0xff, (version >>> 8) & 0xff, version & 0xff], 0);
  return base58check.encode(payload);
}
const YPUB = withVersion(XPUB, 0x049d7cb2);
const ZPUB = withVersion(XPUB, 0x04b24746);

const KEY = new Uint8Array(32).fill(0x44);
const wif = (version: number, compressed = true) =>
  base58check.encode(concatBytes(new Uint8Array([version]), KEY, new Uint8Array(compressed ? [1] : [])));
const MAIN_WIF = wif(0x80);
const MAIN_WIF_UNCOMPRESSED = wif(0x80, false);
const TEST_WIF = wif(0xef);

const BC1 = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const TB1 = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
const P2PKH = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const P2SH = '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy';

/** The Counterparty burn address: a valid mainnet P2PKH address with no digit but its leading `1`. */
const COUNTERPARTY = '1CounterpartyXXXXXXXXXXXXXXXUWLpVr';

/**
 * A base58 address of `version` (0x00 P2PKH, 0x05 P2SH, 0x6f/0xc4 on the test networks) with no digit after its first
 * character: the first such key hash in a fixed sequence (about one in 250 qualifies).
 */
function digitFreeAddress(version: number, seed: number): string {
  for (let index = 0; ; index++) {
    const hash = sha256(new Uint8Array([seed, index & 0xff, index >> 8])).slice(0, 20);
    const address = base58check.encode(concatBytes(new Uint8Array([version]), hash));
    if (!/[1-9]/.test(address.slice(1))) return address;
  }
}

const WORDS = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const ABOUT = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const ART = `${'abandon '.repeat(23)}art`;

const seedQr = (words: string) =>
  words
    .split(' ')
    .map((word) => String(english.indexOf(word)).padStart(4, '0'))
    .join('');

const unsupported = (reason: UnsupportedImportReason): RecognizedImport => ({ kind: 'unsupported', reason });

function withChecksum(descriptor: string): string {
  return `${descriptor}#${descriptorChecksum(descriptor)}`;
}

describe('recognizeWalletImport', () => {
  it('reads addresses of the network, BIP-21 URIs and lists, and merges duplicates', () => {
    expect(recognizeWalletImport(` ${BC1} `, 'mainnet')).toEqual({ kind: 'addresses', addresses: [BC1] });
    expect(recognizeWalletImport(BC1.toUpperCase(), 'mainnet')).toEqual({ kind: 'addresses', addresses: [BC1] });
    expect(recognizeWalletImport(`BITCOIN:${BC1.toUpperCase()}?amount=0.1&label=My Wallet`, 'mainnet')).toEqual({
      kind: 'addresses',
      addresses: [BC1],
    });
    expect(recognizeWalletImport(`bitcoin://${P2PKH}`, 'mainnet')).toEqual({ kind: 'addresses', addresses: [P2PKH] });
    expect(recognizeWalletImport(`${BC1}, ${P2PKH};${P2SH}\n bitcoin:${BC1}`, 'mainnet')).toEqual({
      kind: 'addresses',
      addresses: [BC1, P2PKH, P2SH],
    });
    expect(recognizeWalletImport(TB1, 'testnet4')).toEqual({ kind: 'addresses', addresses: [TB1] });
  });

  it('reads a BIP-21 URI with brackets and spaces in its label as one address, not as a descriptor', () => {
    for (const uri of [
      `bitcoin:${BC1}?label=Shop (Zurich)`,
      `bitcoin:${BC1}?label=Shop%20(Zurich)&amount=0.1`,
      `BITCOIN:${BC1.toUpperCase()}?label=Shop (Zurich) and more`,
    ]) {
      expect(recognizeWalletImport(uri, 'mainnet')).toEqual({ kind: 'addresses', addresses: [BC1] });
    }
  });

  it('never drops an entry after a BIP-21 query, on the next line or on the same line', () => {
    expect(recognizeWalletImport(`bitcoin:${BC1}?amount=0.1\n${P2PKH}`, 'mainnet')).toEqual({
      kind: 'addresses',
      addresses: [BC1, P2PKH],
    });
    expect(recognizeWalletImport(`bitcoin:${BC1}?amount=0.1\r\nbitcoin:${P2SH}?label=b`, 'mainnet')).toEqual({
      kind: 'addresses',
      addresses: [BC1, P2SH],
    });
    expect(recognizeWalletImport(`bitcoin:${BC1}?amount=0.1 ${P2PKH}`, 'mainnet')).toEqual({
      kind: 'addresses',
      addresses: [BC1, P2PKH],
    });
    // A label with spaces before a second line: the line is split, and its rest is no address.
    expect(recognizeWalletImport(`bitcoin:${BC1}?label=Shop (Zurich)\n${P2PKH}`, 'mainnet')).toEqual(
      unsupported('unknown'),
    );
    expect(recognizeWalletImport(`bitcoin:${BC1}?amount=0.1 ${TB1}`, 'mainnet')).toEqual(unsupported('wrong-network'));
  });

  it('reads base58 addresses without digits as addresses, not as words', () => {
    const mainnet = [COUNTERPARTY, digitFreeAddress(0x00, 1), digitFreeAddress(0x05, 2)];
    const testnet = [digitFreeAddress(0x6f, 3), digitFreeAddress(0x6f, 4), digitFreeAddress(0xc4, 5)];
    for (const address of [...mainnet, ...testnet]) expect(address.slice(1)).not.toMatch(/[1-9]/);
    expect(testnet[0]).toMatch(/^[mn]/);
    for (const address of mainnet) {
      expect(recognizeWalletImport(address, 'mainnet')).toEqual({ kind: 'addresses', addresses: [address] });
    }
    for (const address of testnet) {
      expect(recognizeWalletImport(address, 'testnet4')).toEqual({ kind: 'addresses', addresses: [address] });
    }
    expect(recognizeWalletImport(mainnet.join('\n'), 'mainnet')).toEqual({ kind: 'addresses', addresses: mainnet });
    expect(recognizeWalletImport(`${testnet.join(', ')}; ${TB1}`, 'testnet4')).toEqual({
      kind: 'addresses',
      addresses: [...testnet, TB1],
    });
    expect(recognizeWalletImport(testnet.join(' '), 'regtest')).toEqual({ kind: 'addresses', addresses: testnet });
    // Of another network they are named so, as any address.
    expect(recognizeWalletImport(testnet.join(' '), 'mainnet')).toEqual(unsupported('wrong-network'));
    expect(recognizeWalletImport(`${COUNTERPARTY} ${testnet[0]}`, 'mainnet')).toEqual(unsupported('wrong-network'));
    // Words next to such an address stay no seed.
    expect(recognizeWalletImport(`${COUNTERPARTY} abandon`, 'mainnet')).toEqual(unsupported('unknown'));
  });

  it('refuses addresses of another network, unknown entries and more than 50 addresses', () => {
    expect(recognizeWalletImport(TB1, 'mainnet')).toEqual(unsupported('wrong-network'));
    expect(recognizeWalletImport(`${BC1} ${TB1}`, 'mainnet')).toEqual(unsupported('wrong-network'));
    expect(recognizeWalletImport(`${TB1} ${BC1}`, 'testnet4')).toEqual(unsupported('wrong-network'));
    expect(recognizeWalletImport(`${BC1} abc123`, 'mainnet')).toEqual(unsupported('unknown'));
    expect(recognizeWalletImport(`${TB1} abc123`, 'mainnet')).toEqual(unsupported('unknown'));
    expect(recognizeWalletImport('bitcoin:?lightning=lnbc1', 'mainnet')).toEqual(unsupported('unknown'));
    const many = Array.from({ length: 51 }, (_, index) =>
      importAddress({ scriptType: 'wpkh', xpub: XPUB }, 'mainnet', 0, index),
    );
    expect(recognizeWalletImport(many.join('\n'), 'mainnet')).toEqual(unsupported('too-many-addresses'));
    expect(recognizeWalletImport([...many.slice(0, 50), many[0]].join(' '), 'mainnet')).toMatchObject({
      kind: 'addresses',
      addresses: many.slice(0, 50),
    });
  });

  it('reads account keys with the script type only where the origin or version fixes it', () => {
    expect(recognizeWalletImport(XPUB, 'mainnet')).toEqual({ kind: 'xpub', extendedKey: XPUB });
    expect(recognizeWalletImport(`bitcoin:${XPUB}`, 'mainnet')).toEqual(unsupported('unknown'));
    expect(recognizeWalletImport(YPUB, 'mainnet')).toEqual({ kind: 'xpub', extendedKey: YPUB, scriptType: 'sh-wpkh' });
    expect(recognizeWalletImport(ZPUB, 'mainnet')).toEqual({ kind: 'xpub', extendedKey: ZPUB, scriptType: 'wpkh' });
    expect(recognizeWalletImport(`[d34db33f/44'/0'/0']${XPUB}`, 'mainnet')).toEqual({
      kind: 'xpub',
      extendedKey: `[d34db33f/44'/0'/0']${XPUB}`,
      scriptType: 'pkh',
    });
    expect(recognizeWalletImport(`[d34db33f/86h/0h/0h]${XPUB}`, 'mainnet')).toEqual({
      kind: 'xpub',
      extendedKey: `[d34db33f/86h/0h/0h]${XPUB}`,
      scriptType: 'tr',
    });
    expect(recognizeWalletImport(TPUB, 'testnet4')).toEqual({ kind: 'xpub', extendedKey: TPUB });
    expect(recognizeWalletImport(TPUB, 'regtest')).toEqual({ kind: 'xpub', extendedKey: TPUB });
  });

  it('refuses private extended keys, keys of another network and keys whose sources disagree', () => {
    expect(recognizeWalletImport(XPRV, 'mainnet')).toEqual(unsupported('extended-private-key'));
    expect(recognizeWalletImport(TPUB, 'mainnet')).toEqual(unsupported('wrong-network'));
    expect(recognizeWalletImport(`[d34db33f/84'/0'/0']${YPUB}`, 'mainnet')).toEqual(unsupported('unknown'));
  });

  it('reads WIF keys of the network', () => {
    expect(recognizeWalletImport(` ${MAIN_WIF} `, 'mainnet')).toEqual({ kind: 'private-key', wif: MAIN_WIF });
    expect(recognizeWalletImport(MAIN_WIF_UNCOMPRESSED, 'mainnet')).toEqual({
      kind: 'private-key',
      wif: MAIN_WIF_UNCOMPRESSED,
    });
    expect(recognizeWalletImport(TEST_WIF, 'regtest')).toEqual({ kind: 'private-key', wif: TEST_WIF });
    expect(recognizeWalletImport(TEST_WIF, 'mainnet')).toEqual(unsupported('wrong-network'));
  });

  it('reads recovery words, also numbered or separated by commas, and checks their checksum', () => {
    const seed = { kind: 'seed', mnemonic: WORDS, wordCount: 12 };
    expect(recognizeWalletImport(WORDS, 'mainnet')).toEqual(seed);
    expect(recognizeWalletImport(WORDS.toUpperCase().split(' ').join(',\n'), 'mainnet')).toEqual(seed);
    expect(
      recognizeWalletImport(
        WORDS.split(' ')
          .map((word, index) => `${index + 1}. ${word}`)
          .join('\n'),
        'mainnet',
      ),
    ).toEqual(seed);
    expect(recognizeWalletImport(ART, 'mainnet')).toEqual({ kind: 'seed', mnemonic: ART, wordCount: 24 });
    expect(recognizeWalletImport(WORDS.replace('yellow', 'legal'), 'mainnet')).toEqual(unsupported('seed-checksum'));
    expect(recognizeWalletImport(WORDS.split(' ').slice(0, 11).join(' '), 'mainnet')).toEqual(unsupported('unknown'));
    expect(recognizeWalletImport('hello', 'mainnet')).toEqual(unsupported('unknown'));
  });

  it('reads a Standard SeedQR of 12 and 24 words', () => {
    expect(recognizeWalletImport(seedQr(WORDS), 'mainnet')).toEqual({ kind: 'seed', mnemonic: WORDS, wordCount: 12 });
    expect(recognizeWalletImport(seedQr(ART), 'testnet4')).toEqual({ kind: 'seed', mnemonic: ART, wordCount: 24 });
    expect(recognizeWalletImport(seedQr(WORDS.replace('yellow', 'legal')), 'mainnet')).toEqual(
      unsupported('seed-checksum'),
    );
    expect(recognizeWalletImport('9999'.repeat(12), 'mainnet')).toEqual(unsupported('unknown'));
    expect(recognizeWalletImport('1'.repeat(47), 'mainnet')).toEqual(unsupported('unknown'));
  });

  it('reads single-key account descriptors with or without checksum', () => {
    const wpkh = `wpkh([d34db33f/84h/0h/0h]${XPUB}/<0;1>/*)`;
    expect(recognizeWalletImport(wpkh, 'mainnet')).toEqual({
      kind: 'descriptor',
      descriptor: wpkh,
      scriptType: 'wpkh',
    });
    expect(recognizeWalletImport(` ${withChecksum(wpkh)} `, 'mainnet')).toEqual({
      kind: 'descriptor',
      descriptor: withChecksum(wpkh),
      scriptType: 'wpkh',
    });
    for (const [descriptor, scriptType] of [
      [`sh(wpkh([d34db33f/49'/0'/0']${XPUB}/0/*))`, 'sh-wpkh'],
      [`tr(${XPUB}/<0;1>/*)`, 'tr'],
      [`pkh([d34db33f]${XPUB}/0/*)`, 'pkh'],
      [`wpkh([d34db33f/84h/1h/0h]${TPUB}/<0;1>/*)`, 'wpkh'],
    ]) {
      expect(recognizeWalletImport(descriptor, descriptor.includes('tpub') ? 'testnet4' : 'mainnet')).toEqual({
        kind: 'descriptor',
        descriptor,
        scriptType,
      });
    }
  });

  it('turns a SLIP-132 key in a descriptor into xpub/tpub with a new checksum, as wallet-api takes it', () => {
    const VPUB = withVersion(TPUB, 0x045f1cf6);
    const UPUB = withVersion(TPUB, 0x044a5262);
    const cases: [string, string, string, 'mainnet' | 'testnet4'][] = [
      [
        withChecksum(`wpkh([d34db33f/84h/0h/0h]${ZPUB}/<0;1>/*)`),
        withChecksum(`wpkh([d34db33f/84h/0h/0h]${XPUB}/<0;1>/*)`),
        'wpkh',
        'mainnet',
      ],
      [`sh(wpkh(${YPUB}/0/*))`, `sh(wpkh(${XPUB}/0/*))`, 'sh-wpkh', 'mainnet'],
      [withChecksum(`wpkh(${VPUB}/<0;1>/*)`), withChecksum(`wpkh(${TPUB}/<0;1>/*)`), 'wpkh', 'testnet4'],
      [
        `sh(wpkh([d34db33f/49h/1h/0h]${UPUB}/0/*))`,
        `sh(wpkh([d34db33f/49h/1h/0h]${TPUB}/0/*))`,
        'sh-wpkh',
        'testnet4',
      ],
    ];
    for (const [input, descriptor, scriptType, network] of cases) {
      expect(recognizeWalletImport(input, network)).toEqual({ kind: 'descriptor', descriptor, scriptType });
      expect(parseAccountDescriptor(input, network)).toEqual({ descriptor, scriptType });
    }
    // The checksum of the input is checked as it was written; a SLIP-132 key keeps its own script type.
    const zpub = `wpkh(${ZPUB}/<0;1>/*)`;
    expect(recognizeWalletImport(`${zpub}#${descriptorChecksum(`wpkh(${XPUB}/<0;1>/*)`)}`, 'mainnet')).toEqual(
      unsupported('descriptor-checksum'),
    );
    expect(recognizeWalletImport(`tr(${ZPUB}/<0;1>/*)`, 'mainnet')).toEqual(unsupported('descriptor-not-supported'));
    expect(recognizeWalletImport(`wpkh(${VPUB}/<0;1>/*)`, 'mainnet')).toEqual(unsupported('wrong-network'));
  });

  it('refuses descriptors longer than wallet-api takes (300 characters)', () => {
    const long = `wsh(sortedmulti(2,${XPUB}/0/*,${XPUB}/1/*,${XPUB}/2/*))`;
    expect(long.length).toBeGreaterThan(300);
    expect(recognizeWalletImport(long, 'mainnet')).toEqual(unsupported('descriptor-not-supported'));
    expect(recognizeWalletImport(`note(${'x'.repeat(300)})`, 'mainnet')).toEqual(unsupported('unknown'));
    expect(() => parseAccountDescriptor('x'.repeat(301), 'mainnet')).toThrow(
      expect.objectContaining({ code: 'invalid-descriptor' }),
    );
    // A real account descriptor is far below the limit.
    expect(withChecksum(`sh(wpkh([d34db33f/49h/0h/0h]${XPUB}/<0;1>/*))`).length).toBeLessThan(200);
  });

  it('refuses descriptors with a private key, a wrong checksum, another kind or another network', () => {
    const wpkh = `wpkh(${XPUB}/<0;1>/*)`;
    expect(recognizeWalletImport(`wpkh(${XPRV}/<0;1>/*)`, 'mainnet')).toEqual(unsupported('descriptor-private-key'));
    expect(recognizeWalletImport(`wpkh(${MAIN_WIF})`, 'mainnet')).toEqual(unsupported('descriptor-private-key'));
    expect(recognizeWalletImport(`${wpkh}#qqqqqqqq`, 'mainnet')).toEqual(unsupported('descriptor-checksum'));
    expect(recognizeWalletImport('wpkh(é)#qqqqqqqq', 'mainnet')).toEqual(unsupported('unknown'));
    expect(recognizeWalletImport(withChecksum(`wsh(sortedmulti(2,${XPUB}/0/*,${XPUB}/1/*))`), 'mainnet')).toEqual(
      unsupported('descriptor-not-supported'),
    );
    expect(recognizeWalletImport(`addr(${BC1})`, 'mainnet')).toEqual(unsupported('descriptor-not-supported'));
    expect(recognizeWalletImport(`tr([d34db33f/84h/0h/0h]${XPUB}/<0;1>/*)`, 'mainnet')).toEqual(
      unsupported('descriptor-not-supported'),
    );
    expect(recognizeWalletImport(`wpkh(${TPUB}/<0;1>/*)`, 'mainnet')).toEqual(unsupported('wrong-network'));
    expect(recognizeWalletImport('wpkh(xpub1234/0/*)', 'mainnet')).toEqual(unsupported('unknown'));
    expect(recognizeWalletImport('see (below)', 'mainnet')).toEqual(unsupported('unknown'));
  });

  it('answers unknown for empty and non-text input', () => {
    expect(recognizeWalletImport('  ', 'mainnet')).toEqual(unsupported('unknown'));
    expect(recognizeWalletImport(undefined as unknown as string, 'mainnet')).toEqual(unsupported('unknown'));
  });
});

describe('importPreview', () => {
  const preview = (input: string, network: 'mainnet' | 'testnet4' = 'mainnet'): ImportPreview =>
    importPreview(recognizeWalletImport(input, network), network);

  const short = `${XPUB.slice(0, 8)}...${XPUB.slice(-6)}`;

  it('gives addresses by count and the first one', () => {
    expect(preview(BC1)).toEqual({
      kind: 'addresses',
      watchOnly: true,
      canSend: false,
      addressCount: 1,
      firstAddress: BC1,
    });
    expect(preview(`${P2PKH} ${BC1} ${P2PKH}`)).toEqual({
      kind: 'addresses',
      watchOnly: true,
      canSend: false,
      addressCount: 2,
      firstAddress: P2PKH,
    });
  });

  it('shortens keys and gives the script type when it is known', () => {
    expect(preview(XPUB)).toEqual({ kind: 'xpub', watchOnly: true, canSend: false, keyShort: short });
    expect(preview(`[d34db33f/86h/0h/0h]${XPUB}`)).toEqual({
      kind: 'xpub',
      watchOnly: true,
      canSend: false,
      keyShort: short,
      scriptType: 'tr',
    });
    expect(preview(withChecksum(`sh(wpkh([d34db33f/49h/0h/0h]${XPUB}/<0;1>/*))`))).toEqual({
      kind: 'descriptor',
      watchOnly: true,
      canSend: false,
      keyShort: short,
      scriptType: 'sh-wpkh',
    });
    expect(preview(`pkh(${XPUB}/0/*)`)).toMatchObject({ keyShort: short, scriptType: 'pkh' });
    // A descriptor the caller made by hand is shortened as a whole.
    expect(
      importPreview(
        { kind: 'descriptor', descriptor: 'wpkh(abcdefghijklmnopqrstuvwxyz)', scriptType: 'wpkh' },
        'mainnet',
      ).keyShort,
    ).toBe('wpkh(abc...vwxyz)');
  });

  it('gives the address of a private key and of recovery words and whether they can send, never the secret', () => {
    const compressed = preview(MAIN_WIF);
    expect(compressed).toEqual({
      kind: 'private-key',
      watchOnly: false,
      canSend: true,
      firstAddress: expect.stringMatching(/^bc1q/),
      scriptType: 'wpkh',
    });
    // An uncompressed key is watched as P2PKH, which this app does not send from.
    expect(preview(MAIN_WIF_UNCOMPRESSED)).toEqual({
      kind: 'private-key',
      watchOnly: false,
      canSend: false,
      firstAddress: expect.stringMatching(/^1/),
      scriptType: 'pkh',
    });
    expect(preview(TEST_WIF, 'testnet4').firstAddress).toMatch(/^tb1q/);
    // BIP-84 test vector: the first receive address of "abandon … about".
    expect(preview(ABOUT)).toEqual({
      kind: 'seed',
      watchOnly: false,
      canSend: true,
      wordCount: 12,
      firstAddress: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
    });
    expect(preview(ART)).toMatchObject({ wordCount: 24 });
    expect(preview(ABOUT, 'testnet4').firstAddress).toMatch(/^tb1q/);
    const text = JSON.stringify([compressed, preview(ABOUT), preview(MAIN_WIF_UNCOMPRESSED)]);
    for (const secret of [MAIN_WIF, MAIN_WIF_UNCOMPRESSED, 'abandon']) expect(text).not.toContain(secret);
  });

  it('wipes the private data of every node it derives for the first seed address', () => {
    const wipe = jest.spyOn(HDKey.prototype, 'wipePrivateData');
    try {
      preview(ABOUT);
      const nodes = wipe.mock.contexts as HDKey[];
      // The root (depth 0) and the derived receive node (depth 5), both without their private key afterwards.
      expect(nodes.map((node) => node.depth).sort()).toEqual([0, 5]);
      for (const node of nodes) expect(node.privateKey).toBeNull();
    } finally {
      wipe.mockRestore();
    }
  });

  it('gives nothing for an input that cannot be added', () => {
    expect(preview('nothing')).toEqual({ kind: 'unsupported', watchOnly: true, canSend: false });
  });
});
