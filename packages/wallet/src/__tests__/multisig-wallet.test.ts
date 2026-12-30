import { HDKey } from '@scure/bip32';
import { mnemonicToSeedSync } from '@scure/bip39';
import { BITCOIN_BIP32_VERSIONS } from '../derivation/bitcoin-keys';
import { descriptorChecksum, KeyRing, MultisigWallet, MULTISIG_THRESHOLD } from '../index';
import type { MultisigKey } from '../index';
import {
  CORE_VECTORS,
  coreDescriptor,
  DESCRIPTOR,
  DEVICE_A,
  DEVICE_B,
  keyOf,
  named,
  WALLET,
  WALLET_KEY,
  WORDS,
} from './multisig-fixtures';

const [A, B, C] = [keyOf(DEVICE_A), keyOf(DEVICE_B), keyOf(WALLET_KEY)];
const write = (keys: string[], open = 'wsh(sortedmulti(2,') => `${open}${keys.join(',')}))`;
const code = (run: () => unknown) => {
  try {
    run();
    return undefined;
  } catch (error) {
    return (error as { code: string }).code;
  }
};
const parsed = (descriptor: unknown) => code(() => MultisigWallet.parse(descriptor as string, 'regtest'));

describe('MultisigWallet', () => {
  describe.each(CORE_VECTORS)('on $network', ({ network, checksum, addresses }) => {
    const descriptor = coreDescriptor(network);
    const wallet = MultisigWallet.parse(descriptor, network);

    it('has the descriptor and the checksum of Bitcoin Core', () => {
      expect(wallet).toMatchObject({ network, descriptor, checksum });
      expect(
        MultisigWallet.create(
          [DEVICE_A, WALLET_KEY, DEVICE_B].map((key) => keyOf(key as never, network)),
          network,
        ),
      ).toMatchObject({ descriptor });
    });

    it.each(addresses)('has the address of Bitcoin Core at %i/%i', (chain, index, address) => {
      expect(wallet.address(chain, index)).toMatchObject({ chain, index, address });
    });
  });

  it('gives one form for every way another coordinator writes the wallet', () => {
    const keys = [C, B, A];
    const upper = (key: MultisigKey) => named(key).replace(key.fingerprint, key.fingerprint.toUpperCase());
    const plain = write(keys.map((key) => named(key)));
    const forms = [
      plain,
      `${plain}#${descriptorChecksum(plain)}`,
      write([A, B, C].map(upper)),
      write(keys.map((key) => named(key).replace(/(\d)h/g, "$1'"))),
      write(keys.map((key) => named(key).replace(/(\d)h/g, '$1H'))),
      write(keys.map((key) => named(key, '/0/*'))),
      write(keys.map((key) => named(key, '/1/*'))),
      ` ${plain.replace(/,/g, ',\n  ')}\t`,
    ];
    // The checksum is the one of the text as it was written.
    forms.push(`${forms[3]}#${descriptorChecksum(forms[3])}`);
    for (const form of forms) expect(MultisigWallet.parse(form, 'regtest').descriptor).toBe(DESCRIPTOR);
  });

  it('describes an address with everything a signer needs, and hands out copies', () => {
    const first = WALLET.address(1, 7);
    const sorted = first.keys.map(({ publicKey }) => Buffer.from(publicKey).toString('hex'));
    expect(sorted).toEqual([...sorted].sort());
    expect(Buffer.from(first.witnessScript).toString('hex')).toBe(`52${sorted.map((key) => `21${key}`).join('')}53ae`);
    expect(first.keys.map(({ path }) => path)).toEqual(Array(3).fill("m/48'/1'/0'/2'/1/7"));
    expect(new Set(first.keys.map(({ fingerprint }) => fingerprint))).toEqual(new Set(Object.keys(WORDS)));
    const again = WALLET.address(1, 7);
    first.script.fill(0);
    first.witnessScript.fill(0);
    for (const key of first.keys) key.publicKey.fill(0);
    first.keys.length = 0;
    expect(WALLET.address(1, 7)).toEqual(again);
    expect(code(() => WALLET.address(2 as 0, 0))).toBe('invalid-derivation-path');
    expect(code(() => WALLET.address(0, 2 ** 31))).toBe('invalid-derivation-path');
  });

  it('never changes', () => {
    expect([WALLET, WALLET.keys, ...WALLET.keys].every(Object.isFrozen)).toBe(true);
    expect(MULTISIG_THRESHOLD).toBe(2);
  });

  it('finds a key by its fingerprint, path and extended public key', () => {
    expect([A, C, B].map((key) => WALLET.position(key))).toEqual([0, 1, 2]);
    for (const change of [{ fingerprint: B.fingerprint }, { path: "m/48'/1'/1'/2'" }, { xpub: B.xpub }]) {
      expect(WALLET.position({ ...A, ...change })).toBe(-1);
    }
  });

  it('takes a key of another account', () => {
    const master = HDKey.fromMasterSeed(mnemonicToSeedSync(WORDS[DEVICE_A]), BITCOIN_BIP32_VERSIONS.regtest);
    const path = "m/48'/1'/2147483647'/2'";
    const key = { ...A, path, xpub: master.derive(path).publicExtendedKey };
    const wallet = MultisigWallet.create([key, B, C], 'regtest');
    expect(wallet.position(key)).toBeGreaterThanOrEqual(0);
    expect(wallet.descriptor).toContain('[b8688df1/48h/1h/2147483647h/2h]');
    // No hardened step is as large as the next one.
    expect(code(() => MultisigWallet.create([{ ...key, path: "m/48'/1'/2147483648'/2'" }, B, C], 'regtest'))).toBe(
      'multisig-key-origin-missing',
    );
  });

  it('takes the key of the open wallet only when it is one of the three', () => {
    const ring = KeyRing.fromMnemonic(WORDS[WALLET_KEY], { bitcoinNetwork: 'regtest', env: 'loc' });
    const walletKey = ring.bitcoinMultisigAccount();
    expect(MultisigWallet.create([A, B, C], 'regtest', { walletKey }).descriptor).toBe(DESCRIPTOR);
    expect(MultisigWallet.create([A, B, C], 'regtest', {}).descriptor).toBe(DESCRIPTOR);
    const other = keyOf(WALLET_KEY, 'mainnet');
    expect(code(() => MultisigWallet.create([A, B, C], 'regtest', { walletKey: other }))).toBe(
      'multisig-wallet-key-missing',
    );
  });

  it('refuses a key without its origin at the BIP-48 path of the network', () => {
    const origins = [
      A.xpub,
      ...[
        'b8688df1',
        'b8688df1/48h/1h/0h',
        'b8688df1/48h/0h/0h/2h',
        'b8688df1/48h/1h/0h/1h',
        'b8688df1/48h/1h/0/2h',
        'b8688df1/48h/1h/00h/2h',
        'b8688df1/84h/1h/0h/2h',
        'b8688df1/48h/1h/0h/2h/0',
        'b8688d/48h/1h/0h/2h',
        '',
      ].map((origin) => `[${origin}]${A.xpub}`),
    ];
    for (const origin of origins) {
      expect([origin, parsed(write([`${origin}/<0;1>/*`, named(B), named(C)]))]).toEqual([
        origin,
        'multisig-key-origin-missing',
      ]);
    }
  });

  it('refuses two keys of one device', () => {
    const master = HDKey.fromMasterSeed(mnemonicToSeedSync(WORDS[DEVICE_A]), BITCOIN_BIP32_VERSIONS.regtest);
    const second = { ...A, path: "m/48'/1'/1'/2'", xpub: master.derive("m/48'/1'/1'/2'").publicExtendedKey };
    expect(parsed(write([A, second, C].map((key) => named(key))))).toBe('multisig-key-repeated');
    // The same key under another fingerprint.
    expect(parsed(write([A, { ...A, fingerprint: B.fingerprint }, C].map((key) => named(key))))).toBe(
      'multisig-key-repeated',
    );
  });

  it('refuses everything that is no 2-of-3 native segwit multisig of public keys of the network', () => {
    const keys = [A, B, C].map((key) => named(key));
    const good = write(keys);
    const node = HDKey.fromMasterSeed(mnemonicToSeedSync(WORDS[DEVICE_A]), BITCOIN_BIP32_VERSIONS.regtest);
    const withKey = (xpub: string) => write([named({ ...A, xpub }), keys[1], keys[2]]);
    const main = keyOf(DEVICE_A, 'mainnet').xpub;
    const others: unknown[] = [
      undefined,
      '',
      'wsh',
      `${good}#aaaaaaaa`,
      `${good}#`,
      write(keys, 'wsh(multi(2,'),
      write(keys, 'wsh(sortedmulti(1,'),
      write(keys, 'wsh(sortedmulti(3,'),
      `sh(${good})`,
      write(keys, 'sh(sortedmulti(2,'),
      write(keys.slice(1)),
      write([...keys, keys[0]]),
      write([named(A, '/0/*'), keys[1], keys[2]]),
      write([named(A, '/0/*'), named(B, '/0/*'), named(C, '/1/*')]),
      write(keys.map((key) => key.replace('/<0;1>/*', '/<1;0>/*'))),
      write(keys.map((key) => key.replace('/<0;1>/*', ''))),
      withKey(main),
      withKey(`${A.xpub.slice(0, -1)}1`),
      // The node of another depth, and of another last step.
      withKey(node.derive("m/48'/1'/0'").publicExtendedKey),
      withKey(node.derive("m/48'/1'/0'/1'").publicExtendedKey),
    ];
    for (const other of others) expect([other, parsed(other)]).toEqual([other, 'multisig-not-supported']);
    for (const list of [undefined, [A, B], [A, B, C, A]]) {
      expect(code(() => MultisigWallet.create(list as MultisigKey[], 'regtest'))).toBe('multisig-not-supported');
    }
    expect(code(() => MultisigWallet.parse(good, 'litecoin' as never))).toBe('invalid-network');
  });

  it('refuses a private key without a word about it', () => {
    const master = HDKey.fromMasterSeed(mnemonicToSeedSync(WORDS[DEVICE_A]), BITCOIN_BIP32_VERSIONS.regtest);
    const xprv = master.derive("m/48'/1'/0'/2'").privateExtendedKey;
    const wipe = jest.spyOn(HDKey.prototype, 'wipePrivateData');
    let refused: { code: string; message: string; cause?: unknown } | undefined;
    try {
      MultisigWallet.parse(write([named({ ...A, xpub: xprv }), named(B), named(C)]), 'regtest');
    } catch (error) {
      refused = error as typeof refused;
    }
    expect(refused).toMatchObject({ code: 'multisig-not-supported' });
    expect(refused?.message).not.toContain('tprv');
    expect(refused?.cause).toBeUndefined();
    expect(wipe).toHaveBeenCalledTimes(1);
    wipe.mockRestore();
  });
});
