import type { WalletListAddress, WalletListEntry, WalletUltraWallet } from '@dfx.swiss/core';
import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import { p2wpkhAddress } from '../derivation/bitcoin-keys';
import { descriptorChecksum, hardwareCanShowAddress, importAddress, walletReceiveAddress } from '../index';
import { checkWalletOfAccount, unusedChangeIndexes } from '../wallet-management/xpub-wallet';
import { ABANDON, ACCOUNT, DEVICE_WALLET, ring, walletRow } from './hardware/fixtures';
import { CORE_VECTORS, coreDescriptor, ultraRow } from './multisig-fixtures';
import { BitcoinWatchAccount } from '../derivation/watch-account';

// The receive address of an xpub wallet is public data: it is the same for a PRF, a password and an e-mail session, and
// no function here takes a key or a session.

/**
 * The account keys of "abandon … about" on mainnet, account 0 of BIP-84, 86, 49 and 44, each with and without its key
 * origin. Checksums and addresses (chain 0 at 0 and 7) were made with Bitcoin Core 29.2, `getdescriptorinfo` and
 * `deriveaddresses "<descriptor>" "[0,7]"`.
 */
const VECTORS: [scriptType: string, origin: 'with' | 'without', descriptor: string, first: string, seventh: string][] =
  [
    [
      'wpkh',
      'with',
      'wpkh([73c5da0a/84h/0h/0h]xpub6CatWdiZiodmUeTDp8LT5or8nmbKNcuyvz7WyksVFkKB4RHwCD3XyuvPEbvqAQY3rAPshWcMLoP2fMFMKHPJ4ZeZXYVUhLv1VMrjPC7PW6V/<0;1>/*)#qf45pmyh',
      'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
      'bc1qhxgzmkmwvrlwvlfn4qe57lx2qdfg8phycnsarn',
    ],
    [
      'wpkh',
      'without',
      'wpkh(xpub6CatWdiZiodmUeTDp8LT5or8nmbKNcuyvz7WyksVFkKB4RHwCD3XyuvPEbvqAQY3rAPshWcMLoP2fMFMKHPJ4ZeZXYVUhLv1VMrjPC7PW6V/<0;1>/*)#3r0wrtd9',
      'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu',
      'bc1qhxgzmkmwvrlwvlfn4qe57lx2qdfg8phycnsarn',
    ],
    [
      'tr',
      'with',
      'tr([73c5da0a/86h/0h/0h]xpub6BgBgsespWvERF3LHQu6CnqdvfEvtMcQjYrcRzx53QJjSxarj2afYWcLteoGVky7D3UKDP9QyrLprQ3VCECoY49yfdDEHGCtMMj92pReUsQ/<0;1>/*)#xf07c0qd',
      'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr',
      'bc1pxsvy7ep2awd5x9lg90tgm4xre8wxcuj5cpgun8hmzwqnltqha8pqkkf3st',
    ],
    [
      'tr',
      'without',
      'tr(xpub6BgBgsespWvERF3LHQu6CnqdvfEvtMcQjYrcRzx53QJjSxarj2afYWcLteoGVky7D3UKDP9QyrLprQ3VCECoY49yfdDEHGCtMMj92pReUsQ/<0;1>/*)#fxqmx45h',
      'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr',
      'bc1pxsvy7ep2awd5x9lg90tgm4xre8wxcuj5cpgun8hmzwqnltqha8pqkkf3st',
    ],
    [
      'sh-wpkh',
      'with',
      'sh(wpkh([73c5da0a/49h/0h/0h]xpub6C6nQwHaWbSrzs5tZ1q7m5R9cPK9eYpNMFesiXsYrgc1P8bvLLAet9JfHjYXKjToD8cBRswJXXbbFpXgwsswVPAZzKMa1jUp2kVkGVUaJa7/<0;1>/*))#zmygnj3e',
      '37VucYSaXLCAsxYyAPfbSi9eh4iEcbShgf',
      '3KHhcgwPgYF9hE77zaKy2G36dpkcNtvQ33',
    ],
    [
      'sh-wpkh',
      'without',
      'sh(wpkh(xpub6C6nQwHaWbSrzs5tZ1q7m5R9cPK9eYpNMFesiXsYrgc1P8bvLLAet9JfHjYXKjToD8cBRswJXXbbFpXgwsswVPAZzKMa1jUp2kVkGVUaJa7/<0;1>/*))#j62klm6f',
      '37VucYSaXLCAsxYyAPfbSi9eh4iEcbShgf',
      '3KHhcgwPgYF9hE77zaKy2G36dpkcNtvQ33',
    ],
    [
      'pkh',
      'with',
      'pkh([73c5da0a/44h/0h/0h]xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj/<0;1>/*)#kw28l7md',
      '1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA',
      '1B1wDxGPrfqWSi4qvQvaPdunD6kon3CeDG',
    ],
    [
      'pkh',
      'without',
      'pkh(xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj/<0;1>/*)#34zak0jj',
      '1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA',
      '1B1wDxGPrfqWSi4qvQvaPdunD6kon3CeDG',
    ],
  ];

const used = (chain: 0 | 1 | null, index: number | null): WalletListAddress =>
  ({ chain, index, used: true }) as unknown as WalletListAddress;
const unused = (chain: 0 | 1, index: number): WalletListAddress => ({ ...used(chain, index), used: false });

type ReceiveView = Pick<WalletListEntry, 'descriptor' | 'addresses' | 'receive' | 'receiveMissing'>;
const [, , DESCRIPTOR, FIRST, SEVENTH] = VECTORS[0];
const wallet = (change: Partial<ReceiveView>): ReceiveView => ({
  descriptor: DESCRIPTOR,
  addresses: [],
  receive: null,
  receiveMissing: null,
  ...change,
});

/**
 * The BIP-84 account of the same words on the test networks, made with Bitcoin Core 29.2 like {@link VECTORS}, once with
 * `-chain=testnet4` and once with `-chain=regtest`.
 */
const TEST_DESCRIPTOR =
  'wpkh([73c5da0a/84h/1h/0h]tpubDC8msFGeGuwnKG9Upg7DM2b4DaRqg3CUZa5g8v2SRQ6K4NSkxUgd7HsL2XVWbVm39yBA4LAxysQAm397zwQSQoQgewGiYZqrA9DsP4zbQ1M/<0;1>/*)#lxek0ef2';
const TEST_VECTORS = [
  ['testnet4', 'tb1q6rz28mcfaxtmd6v789l9rrlrusdprr9pqcpvkl', 'tb1qfsryn6hh2yhpxpp7m9dh54x89wettyfk45jn6y'],
  ['regtest', 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk', 'bcrt1qfsryn6hh2yhpxpp7m9dh54x89wettyfkhat7dd'],
] as const;

describe('walletReceiveAddress', () => {
  it.each(TEST_VECTORS)('gives the address on %s and refuses the one of another network', (network, first, seventh) => {
    const view = (index: number, address: string) =>
      wallet({ descriptor: TEST_DESCRIPTOR, receive: { index, address } });
    expect(walletReceiveAddress(view(0, first), network)).toEqual({ address: first, index: 0 });
    expect(walletReceiveAddress(view(7, seventh), network)).toEqual({ address: seventh, index: 7 });
    const others = TEST_VECTORS.filter(([name]) => name !== network).map(([, address]) => address);
    for (const address of [...others, FIRST]) {
      expect(() => walletReceiveAddress(view(0, address), network)).toThrow(
        expect.objectContaining({ code: 'receive-address-mismatch' }),
      );
    }
  });

  it.each(VECTORS)('gives the address of a %s wallet %s an origin', (_type, _origin, descriptor, first, seventh) => {
    const view = wallet({ descriptor, receive: { index: 0, address: first } });
    expect(walletReceiveAddress(view, 'mainnet')).toEqual({ address: first, index: 0 });
    const later = wallet({ descriptor, addresses: [used(0, 2)], receive: { index: 7, address: seventh } });
    expect(walletReceiveAddress(later, 'mainnet')).toEqual({ address: seventh, index: 7 });
  });

  it.each(VECTORS)('refuses another address for %s %s an origin', (_type, _origin, descriptor, first, seventh) => {
    for (const receive of [
      { index: 0, address: seventh },
      { index: 7, address: first },
      { index: 0, address: '1BoatSLRHtKNngkdXEeobR76b53LETtpyT' },
    ]) {
      expect(() => walletReceiveAddress(wallet({ descriptor, receive }), 'mainnet')).toThrow(
        expect.objectContaining({ code: 'receive-address-mismatch' }),
      );
    }
  });

  it('refuses an index at or below a used one, and allows one further ahead', () => {
    const receive = { index: 7, address: SEVENTH };
    for (const row of [used(0, 7), used(0, 8), used(0, 400)]) {
      expect(() => walletReceiveAddress(wallet({ receive, addresses: [used(0, 0), row] }), 'mainnet')).toThrow(
        expect.objectContaining({ code: 'receive-address-used' }),
      );
    }
    // Used change addresses, unused receive addresses and rows without `used` (an older wallet-api) say nothing.
    const older = { ...used(0, 12), used: undefined };
    const addresses = [used(0, 6), used(1, 30), unused(0, 7), unused(0, 9), older, used(null, null)];
    expect(walletReceiveAddress(wallet({ receive, addresses }), 'mainnet')).toEqual({ address: SEVENTH, index: 7 });
    expect(walletReceiveAddress(wallet({ receive }), 'mainnet')).toEqual({ address: SEVENTH, index: 7 });
  });

  it('names why there is no address; an unknown or missing reason is a sync error', () => {
    for (const reason of ['scanning', 'address-cap', 'sync-error'] as const) {
      expect(walletReceiveAddress(wallet({ receiveMissing: reason }), 'mainnet')).toEqual({ missing: reason });
    }
    for (const reason of [null, undefined, 'something-new']) {
      const view = wallet({ receive: undefined, receiveMissing: reason as never });
      expect(walletReceiveAddress(view, 'mainnet')).toEqual({ missing: 'sync-error' });
    }
  });

  it('reads a stored descriptor with any origin, as wallet-api does', () => {
    // wallet-api stores the origin a user gives, whatever its path: the key is at the depth the origin names.
    const master = HDKey.fromMasterSeed(mnemonicToSeedSync(ABANDON));
    const stored = (type: string, origin: string, path: string) => {
      const body = `${type}([${origin}]${master.derive(path).publicExtendedKey}/<0;1>/*)`;
      return `${body}#${descriptorChecksum(body)}`;
    };
    const cases: [type: string, origin: string, path: string][] = [
      ['wpkh', '73c5da0a/44h/0h/0h', "m/44'/0'/0'"],
      ['wpkh', "73C5DA0A/84'/0'/0'/2", "m/84'/0'/0'/2"],
      ['tr', '73c5da0a/44H/0H/0H', "m/44'/0'/0'"],
      ['pkh', '73c5da0a', 'm'],
      ['wpkh', '00000000/2147483647h', "m/2147483647'"],
    ];
    for (const [type, origin, path] of cases) {
      const descriptor = stored(type, origin, path);
      const scriptType = type as 'wpkh';
      const { publicExtendedKey: xpub } = master.derive(path);
      const address = importAddress({ scriptType, xpub }, 'mainnet', 0, 7);
      expect(walletReceiveAddress(wallet({ descriptor, receive: { index: 7, address } }), 'mainnet')).toEqual({
        address,
        index: 7,
      });
      // Only the BIP-84 account itself is shown on a device.
      expect(hardwareCanShowAddress({ descriptor }, 'mainnet')).toBe(false);
    }
    // The address of the first one is the P2WPKH address of `m/44'/0'/0'/0/7`, made from its key alone.
    const [type, origin, path] = cases[0];
    const publicKey = master.derive(`${path}/0/7`).publicKey as Uint8Array;
    const address = p2wpkhAddress(publicKey, 'mainnet');
    expect(
      walletReceiveAddress(
        wallet({ descriptor: stored(type, origin, path), receive: { index: 7, address } }),
        'mainnet',
      ),
    ).toEqual({ address, index: 7 });
  });

  it('reads a key without its checksum, for one chain and in its SLIP-132 form', () => {
    const [body] = DESCRIPTOR.split('#') as [string];
    const zpub =
      'zpub6rFR7y4Q2AijBEqTUquhVz398htDFrtymD9xYYfG1m4wAcvPhXNfE3EfH1r1ADqtfSdVCToUG868RvUUkgDKf31mGDtKsAYz2oz2AGutZYs';
    for (const descriptor of [body, body.replace('<0;1>', '0'), body.replace(/xpub\w+/, zpub)]) {
      const view = wallet({ descriptor, receive: { index: 0, address: FIRST } });
      expect(walletReceiveAddress(view, 'mainnet')).toEqual({ address: FIRST, index: 0 });
    }
  });

  it.each(CORE_VECTORS)('gives the address of a multisig wallet on $network', ({ network, addresses }) => {
    const descriptor = coreDescriptor(network);
    const [[, , first], [, , seventh]] = addresses;
    const view = (index: number, address: string, rows: WalletUltraWallet['addresses'] = []) => ({
      descriptor,
      addresses: rows,
      receive: { index, address },
      receiveMissing: null,
    });
    const last = view(7, seventh, [ultraRow(0, 6, true), ultraRow(1, 30, true), ultraRow(0, 7, false)]);
    expect(walletReceiveAddress(view(0, first), network)).toEqual({ address: first, index: 0 });
    expect(walletReceiveAddress(last, network)).toEqual({ address: seventh, index: 7 });
    for (const [index, address] of [
      [0, seventh],
      [7, first],
      [0, addresses[2][2]],
    ] as const) {
      expect(() => walletReceiveAddress(view(index, address), network)).toThrow(
        expect.objectContaining({ code: 'receive-address-mismatch' }),
      );
    }
    for (const used of [7, 8]) {
      expect(() => walletReceiveAddress(view(7, seventh, [ultraRow(0, used, true)]), network)).toThrow(
        expect.objectContaining({ code: 'receive-address-used' }),
      );
    }
    for (const reason of ['scanning', 'address-cap', 'sync-error'] as const) {
      const none = { descriptor, addresses: [], receive: null, receiveMissing: reason };
      expect(walletReceiveAddress(none, network)).toEqual({ missing: reason });
    }
    // An older wallet-api names neither.
    expect(walletReceiveAddress({ descriptor, addresses: [] }, network)).toEqual({ missing: 'sync-error' });
  });

  it('shows no address of a descriptor it cannot read', () => {
    const receive = { index: 0, address: FIRST };
    const code = (view: ReceiveView, network: 'mainnet' | 'regtest' = 'mainnet') => {
      try {
        return walletReceiveAddress(view, network);
      } catch (error) {
        return (error as { code: string }).code;
      }
    };
    expect(code(wallet({ receive, descriptor: null }))).toBe('invalid-descriptor');
    expect(code(wallet({ receive, descriptor: `${DESCRIPTOR.slice(0, -1)}q` }))).toBe('descriptor-checksum');
    expect(code(wallet({ receive }), 'regtest')).toBe('extended-key-wrong-network');
    expect(code(wallet({ receive, descriptor: TEST_DESCRIPTOR }))).toBe('extended-key-wrong-network');
    const body = DESCRIPTOR.split('#')[0] as string;
    const xprv = HDKey.fromMasterSeed(mnemonicToSeedSync(ABANDON)).derive("m/84'/0'/0'").privateExtendedKey;
    for (const [descriptor, expected] of [
      ['', 'invalid-descriptor'],
      [`${body}#`, 'descriptor-checksum'],
      [body.replace(/xpub\w+/, xprv), 'plaintext-secret-refused'],
      // Not a key at all, and a broken one.
      [body.replace(/xpub\w+/, 'xpub'), 'invalid-descriptor'],
      [body.replace('PC7PW6V', 'PC7PW6W'), 'invalid-descriptor'],
      // The address of a Base58Check text that is no key.
      [body.replace(/xpub\w+/, '1BoatSLRHtKNngkdXEeobR76b53LETtpyT'), 'invalid-descriptor'],
      // The depth of the key is not the one of its origin, or not that of an account without an origin.
      [body.replace('/0h]', '/0h/0]'), 'invalid-descriptor'],
      [body.replace('/84h/0h/0h', ''), 'invalid-descriptor'],
      [body.replace('/84h/0h/0h', '/84h/0h/2147483648h'), 'invalid-descriptor'],
      ['wsh(multi(1,x))', 'multisig-not-supported'],
      ['combo(x)', 'descriptor-not-supported'],
    ]) {
      expect([descriptor, code(wallet({ receive, descriptor }))]).toEqual([descriptor, expected]);
    }
    for (const index of [-1, 1.5, 2 ** 31]) {
      expect(code(wallet({ receive: { index, address: FIRST } }))).toBe('invalid-derivation-path');
    }
  });
});

describe('hardwareCanShowAddress', () => {
  it.each(VECTORS)('of a %s wallet %s an origin', (scriptType, origin, descriptor) => {
    expect(hardwareCanShowAddress({ descriptor }, 'mainnet')).toBe(scriptType === 'wpkh' && origin === 'with');
  });

  it('needs a known fingerprint and the BIP-84 path of the network', () => {
    const withOrigin = (origin: string) => {
      const body = (DESCRIPTOR.split('#')[0] as string).replace('73c5da0a/84h/0h/0h', origin);
      return hardwareCanShowAddress({ descriptor: `${body}#${descriptorChecksum(body)}` }, 'mainnet');
    };
    expect(withOrigin("73C5DA0A/84'/0'/0'")).toBe(true);
    expect(withOrigin('00000000/84h/0h/0h')).toBe(false);
    expect(withOrigin('73c5da0a/84h/1h/0h')).toBe(false);
    expect(withOrigin('73c5da0a/84h/0h')).toBe(false);
    expect(hardwareCanShowAddress({ descriptor: null }, 'mainnet')).toBe(false);
    expect(hardwareCanShowAddress({ descriptor: DESCRIPTOR }, 'regtest')).toBe(false);
    expect(hardwareCanShowAddress(DEVICE_WALLET, 'regtest')).toBe(true);
  });
});

describe('the wallet of a connected signer', () => {
  it('is the wallet of exactly this account', () => {
    expect(() => checkWalletOfAccount(DEVICE_WALLET, ACCOUNT)).not.toThrow();
    const mismatch = expect.objectContaining({ code: 'account-mismatch' });
    // Another network, another account, another script type, and the same key without its origin.
    expect(() => checkWalletOfAccount({ ...DEVICE_WALLET, blockchains: ['Bitcoin'] }, ACCOUNT)).toThrow(mismatch);
    const mainnet = BitcoinWatchAccount.fromKeyRing(ring('mainnet'));
    const others = [VECTORS[1][2], VECTORS[2][2], VECTORS[4][2]];
    expect(() => checkWalletOfAccount({ descriptor: DESCRIPTOR, blockchains: ['Bitcoin'] }, mainnet)).not.toThrow();
    for (const descriptor of others) {
      expect(() => checkWalletOfAccount({ descriptor, blockchains: ['Bitcoin'] }, mainnet)).toThrow(mismatch);
    }
    const foreign = (DESCRIPTOR.split('#')[0] as string).replace(
      /xpub\w+/,
      (VECTORS[2][2].match(/xpub\w+/) as string[])[0],
    );
    const descriptor = `${foreign}#${descriptorChecksum(foreign)}`;
    expect(() => checkWalletOfAccount({ descriptor, blockchains: ['Bitcoin'] }, mainnet)).toThrow(mismatch);
  });

  it('may take its change at the unused change addresses only', () => {
    const addresses = [
      walletRow(0, 3, false),
      walletRow(1, 0, true),
      walletRow(1, 1, false),
      walletRow(1, 4, false),
      { ...walletRow(1, 5, false), used: undefined },
      { ...walletRow(1, 6, false), index: null },
    ];
    expect(unusedChangeIndexes({ addresses })).toEqual([1, 4]);
  });
});
