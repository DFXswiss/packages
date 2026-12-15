import { sha256 } from '@noble/hashes/sha2';
import { createBase58check } from '@scure/base';
import { KeyRing, WalletError, bitcoinAccountDescriptor, bitcoinSegwitAccountKey, descriptorChecksum } from '../index';
import type { BitcoinAccountInfo } from '../index';

const ABANDON = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

// BIP-84 test vector account of "abandon … about"; descriptors and checksums cross-checked with Bitcoin Core's
// descsum reference (test_framework/descriptors.py) and embit 0.8.
const MAINNET_XPUB =
  'xpub6CatWdiZiodmUeTDp8LT5or8nmbKNcuyvz7WyksVFkKB4RHwCD3XyuvPEbvqAQY3rAPshWcMLoP2fMFMKHPJ4ZeZXYVUhLv1VMrjPC7PW6V';
// SLIP-132 forms of the same account keys; the zpub is the account key of the BIP-84 test vector, the vpub was
// cross-checked with embit 0.8.
const MAINNET_ZPUB =
  'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs';
const TESTNET_VPUB =
  'vpub5Y6cjg78GGuNLsaPhmYsiw4gYX3HoQiRBiSwDaBXKUafCt9bNwWQiitDk5VZ5BVxYnQdwoTyXSs2JHRPAgjAvtbBrf8ZhDYe2jWAqvZVnsc';
const TESTNET_TPUB =
  'tpubDC8msFGeGuwnKG9Upg7DM2b4DaRqg3CUZa5g8v2SRQ6K4NSkxUgd7HsL2XVWbVm39yBA4LAxysQAm397zwQSQoQgewGiYZqrA9DsP4zbQ1M';

function expectWalletError(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe(code);
    return;
  }
  throw new Error(`expected a WalletError with code ${code}, but nothing was thrown`);
}

function source(info: BitcoinAccountInfo) {
  return { bitcoinAccount: () => info };
}

describe('descriptorChecksum', () => {
  it('matches the BIP-380 test vector', () => {
    expect(descriptorChecksum('raw(deadbeef)')).toBe('89f8spxm');
  });

  it('covers every length of the last character group', () => {
    expect(descriptorChecksum('')).toBe('7h0w2xvg');
    expect(descriptorChecksum('a')).toBe('ywg0ausw');
    expect(descriptorChecksum('ab')).toBe('y064n3a6');
    expect(descriptorChecksum('abc')).toBe('a9q0wgyq');
  });

  it('refuses a character outside the BIP-380 input set', () => {
    expectWalletError(() => descriptorChecksum('wpkh(é)'), 'invalid-descriptor');
    expectWalletError(() => descriptorChecksum('raw(dead\nbeef)'), 'invalid-descriptor');
  });
});

describe('bitcoinAccountDescriptor', () => {
  it('builds the mainnet descriptors of the BIP-84 test vector', () => {
    const ring = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    const key = `[73c5da0a/84h/0h/0h]${MAINNET_XPUB}`;
    expect(bitcoinAccountDescriptor(ring)).toEqual({
      multipath: `wpkh(${key}/<0;1>/*)#qf45pmyh`,
      receive: `wpkh(${key}/0/*)#afwvtk2s`,
      change: `wpkh(${key}/1/*)#vatdkr6g`,
    });
  });

  it('builds the testnet descriptors with tpub and coin type 1', () => {
    const ring = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'testnet4' });
    const key = `[73c5da0a/84h/1h/0h]${TESTNET_TPUB}`;
    expect(bitcoinAccountDescriptor(ring)).toEqual({
      multipath: `wpkh(${key}/<0;1>/*)#lxek0ef2`,
      receive: `wpkh(${key}/0/*)#evh9fu0w`,
      change: `wpkh(${key}/1/*)#gcjy5flk`,
    });
  });

  it('builds the regtest descriptors like testnet4', () => {
    const ring = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'dev' });
    expect(bitcoinAccountDescriptor(ring).receive).toBe(`wpkh([73c5da0a/84h/1h/0h]${TESTNET_TPUB}/0/*)#evh9fu0w`);
  });

  it('holds no private key material', () => {
    const ring = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    const all = Object.values(bitcoinAccountDescriptor(ring)).join(' ');
    expect(all).not.toMatch(/[xt]prv/);
    for (const word of ['abandon', 'about']) expect(all).not.toContain(word);
  });

  it('throws for a wiped key ring', () => {
    const ring = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    ring.wipe();
    expectWalletError(() => bitcoinAccountDescriptor(ring), 'keyring-wiped');
  });

  it('refuses an account path other than BIP-84 account 0', () => {
    for (const path of ["m/44'/0'/0'", "m/84'/0'/1'", "m/84'/2'/0'", 'm/84h/0h/0h', '']) {
      expectWalletError(
        () => bitcoinAccountDescriptor(source({ path, xpub: MAINNET_XPUB, fingerprint: '73c5da0a' })),
        'invalid-descriptor',
      );
    }
  });

  it('refuses a malformed fingerprint', () => {
    for (const fingerprint of ['73C5DA0A', '73c5da0', '73c5da0a0', 'zzzzzzzz']) {
      expectWalletError(
        () => bitcoinAccountDescriptor(source({ path: "m/84'/0'/0'", xpub: MAINNET_XPUB, fingerprint })),
        'invalid-descriptor',
      );
    }
  });

  it('refuses an extended key that is malformed, of the other network or with a wrong Base58 checksum', () => {
    const cases: [string, string][] = [
      ["m/84'/0'/0'", TESTNET_TPUB],
      ["m/84'/1'/0'", MAINNET_XPUB],
      // A corrupted key must not get a fresh, valid descriptor checksum.
      ["m/84'/0'/0'", `${MAINNET_XPUB.slice(0, -1)}W`],
      ["m/84'/0'/0'", MAINNET_XPUB.replace('xpub', 'xprv')],
      ["m/84'/0'/0'", `${MAINNET_XPUB})`],
      ["m/84'/0'/0'", `${MAINNET_XPUB}1`],
      ["m/84'/0'/0'", 'xpub'],
    ];
    for (const [path, xpub] of cases) {
      expectWalletError(
        () => bitcoinAccountDescriptor(source({ path, xpub, fingerprint: '73c5da0a' })),
        'invalid-descriptor',
      );
    }
  });
});

describe('serialized key checks', () => {
  const base58check = createBase58check(sha256);

  // The vector xpub with one field of its 78 serialized bytes changed, re-encoded with a valid Base58 checksum.
  function changed(offset: number, bytes: number[]): string {
    const payload = Uint8Array.from(base58check.decode(MAINNET_XPUB));
    payload.set(bytes, offset);
    return base58check.encode(payload);
  }

  it('refuses a key of another version, depth or account although its Base58 checksum is valid', () => {
    const cases = [
      changed(0, [0x04, 0x88, 0xb2, 0x1f]), // not the xpub version
      changed(4, [2]), // depth 2 instead of the account level 3
      changed(9, [0x80, 0, 0, 1]), // account 1' instead of 0'
    ];
    for (const xpub of cases) {
      expect(xpub).toHaveLength(111);
      for (const run of [bitcoinAccountDescriptor, bitcoinSegwitAccountKey]) {
        expectWalletError(
          () => run(source({ path: "m/84'/0'/0'", xpub, fingerprint: '73c5da0a' })),
          'invalid-descriptor',
        );
      }
    }
  });
});

describe('bitcoinSegwitAccountKey', () => {
  it('gives the BIP-84 zpub of the test vector on mainnet', () => {
    const ring = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    expect(bitcoinSegwitAccountKey(ring)).toBe(MAINNET_ZPUB);
  });

  it('gives the vpub on test networks', () => {
    expect(bitcoinSegwitAccountKey(KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'testnet4' }))).toBe(TESTNET_VPUB);
    expect(bitcoinSegwitAccountKey(KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'dev' }))).toBe(
      TESTNET_VPUB,
    );
  });

  it('refuses what the descriptor refuses and a key with a wrong Base58 checksum', () => {
    expectWalletError(
      () => bitcoinSegwitAccountKey(source({ path: "m/44'/0'/0'", xpub: MAINNET_XPUB, fingerprint: '73c5da0a' })),
      'invalid-descriptor',
    );
    const broken = `${MAINNET_XPUB.slice(0, -1)}W`;
    expectWalletError(
      () => bitcoinSegwitAccountKey(source({ path: "m/84'/0'/0'", xpub: broken, fingerprint: '73c5da0a' })),
      'invalid-descriptor',
    );
  });

  it('throws for a wiped key ring', () => {
    const ring = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    ring.wipe();
    expectWalletError(() => bitcoinSegwitAccountKey(ring), 'keyring-wiped');
  });
});
