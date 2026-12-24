import { mnemonicFromPrfV1 } from '../derivation/v1';
import { seedCheckBitcoinAddress, withPrivateKey } from '../derivation/keyring';
// Through the package root, as an app uses it.
import { BitcoinSend, KeyRing, WalletError } from '../index';
import mutinynet from './fixtures/mutinynet-v1.json';

const ABANDON = mutinynet.vectors[0].mnemonic;
const MUTINYNET_RECEIVE0 = mutinynet.vectors[0].receive[0].address;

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

describe('KeyRing.withBitcoinNetwork', () => {
  it('derives the Mutinynet sibling of a mainnet ring without the seed being entered again', () => {
    const main = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    const sibling = main.withBitcoinNetwork('mutinynet');
    expect(sibling).not.toBe(main);
    expect(sibling.bitcoinNetwork).toBe('mutinynet');
    expect(sibling.bitcoinAddress(0, 0).address).toBe(MUTINYNET_RECEIVE0);
    expect(sibling.bitcoinAccount().xpub).toBe(mutinynet.vectors[0].xpub);
    expect(sibling.mnemonic()).toBe(main.mnemonic());
    // Spark (and with it Lightning on Spark) and EVM keys are those of the seed, unaffected by the Bitcoin network.
    expect(sibling.sparkIdentity()).toEqual(main.sparkIdentity());
    expect(sibling.evm(0)).toEqual(main.evm(0));
    // The ring it was made from keeps its own network.
    expect(main.bitcoinNetwork).toBe('mainnet');
    expect(main.bitcoinAddress(0, 0).address.startsWith('bc1q')).toBe(true);
  });

  it('signs with the sibling key of its own network', () => {
    const main = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    const sibling = main.withBitcoinNetwork('mutinynet');
    const key = withPrivateKey(sibling, { family: 'bitcoin', chain: 0, index: 0 }, (privateKey) => privateKey.slice());
    const own = withPrivateKey(main, { family: 'bitcoin', chain: 0, index: 0 }, (privateKey) => privateKey.slice());
    expect(key).not.toEqual(own);
    expect(new BitcoinSend({ api: {} as never, keys: sibling }).blockchain).toBe('BitcoinMutinynet');
  });

  it('is wiped with the ring it was made from, also a sibling of a sibling', () => {
    const main = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    const first = main.withBitcoinNetwork('mutinynet');
    const second = main.withBitcoinNetwork('testnet4');
    const nested = first.withBitcoinNetwork('mainnet');
    main.wipe();
    for (const ring of [main, first, second, nested]) {
      expect(ring.wiped).toBe(true);
      expectWalletError(() => ring.bitcoinAddress(0, 0), 'keyring-wiped');
      expectWalletError(() => ring.mnemonic(), 'keyring-wiped');
      expectWalletError(
        () => withPrivateKey(ring, { family: 'bitcoin', chain: 0, index: 0 }, () => undefined),
        'keyring-wiped',
      );
    }
    expectWalletError(() => main.withBitcoinNetwork('mutinynet'), 'keyring-wiped');
  });

  it('leaves the ring it was made from intact when the sibling is wiped, and makes a new one after', () => {
    const main = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    const sibling = main.withBitcoinNetwork('mutinynet');
    const other = main.withBitcoinNetwork('mutinynet');
    sibling.wipe();
    sibling.wipe();
    expect(sibling.wiped).toBe(true);
    expect(main.wiped).toBe(false);
    expect(other.bitcoinAddress(0, 0).address).toBe(MUTINYNET_RECEIVE0);
    const again = main.withBitcoinNetwork('mutinynet');
    expect(again.bitcoinAddress(0, 0).address).toBe(MUTINYNET_RECEIVE0);
    main.wipe();
    expect(other.wiped).toBe(true);
    expect(again.wiped).toBe(true);
  });

  it('owns a copy of the key material: wiping the sibling does not touch the seed of the ring it was made from', () => {
    const main = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    const before = main.bitcoinAddress(0, 1).address;
    main.withBitcoinNetwork('mutinynet').wipe();
    expect(main.withBitcoinNetwork('mainnet').bitcoinAddress(0, 1).address).toBe(before);
  });

  it('passes the network gate: regtest only on an enabled LOC build, never on PRD; an unknown network is refused', () => {
    const main = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    expectWalletError(() => main.withBitcoinNetwork('regtest'), 'network-not-allowed');
    expectWalletError(
      () => main.withBitcoinNetwork('regtest', { env: 'prd', regtestEnvs: ['prd'] }),
      'network-not-allowed',
    );
    expectWalletError(() => main.withBitcoinNetwork('regtest', { env: 'stg' }), 'network-not-allowed');
    expect(main.withBitcoinNetwork('regtest', { env: 'loc' }).bitcoinAddress(0, 0).address.startsWith('bcrt1q')).toBe(
      true,
    );
    expectWalletError(() => main.withBitcoinNetwork('signet' as never), 'invalid-network');
    expect(main.withBitcoinNetwork('mutinynet', { env: 'prd' }).bitcoinNetwork).toBe('mutinynet');
  });

  it('works alike for the ring of a PRF session, of a password session and of an imported seed with a passphrase', () => {
    // A PRF session derives its ring from the PRF output (derivation v1); a password session opens the same mnemonic
    // from its ciphertext. Both are a KeyRing, so the sibling needs no key of the session.
    const prf = KeyRing.fromMnemonic(mnemonicFromPrfV1(new Uint8Array(32).fill(7)), { bitcoinNetwork: 'mainnet' });
    const password = KeyRing.fromMnemonic(prf.mnemonic(), { bitcoinNetwork: 'mainnet' });
    expect(prf.withBitcoinNetwork('mutinynet').bitcoinAddress(0, 0)).toEqual(
      password.withBitcoinNetwork('mutinynet').bitcoinAddress(0, 0),
    );
    const imported = KeyRing.fromImportedSeed(
      { mnemonic: ABANDON, passphrase: 'TREZOR' },
      { bitcoinNetwork: 'mainnet' },
    );
    const importedSibling = imported.withBitcoinNetwork('mutinynet');
    expect(importedSibling.bitcoinAddress(0, 0).address).not.toBe(MUTINYNET_RECEIVE0);
    expect(importedSibling.bitcoinAddress(0, 0).address).toBe(
      KeyRing.fromImportedSeed(
        { mnemonic: ABANDON, passphrase: 'TREZOR' },
        { bitcoinNetwork: 'mutinynet' },
      ).bitcoinAddress(0, 0).address,
    );
    prf.wipe();
    password.wipe();
    imported.wipe();
    expect(importedSibling.wiped).toBe(true);
  });
});

describe('seedCheckBitcoinAddress', () => {
  const regtestReceive0 = 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk';

  it("answers the ring's own receive 0 on its network and derives every other network's", () => {
    const main = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    expect(seedCheckBitcoinAddress(main, 'mainnet', 'prd')).toBe(main.bitcoinAddress(0, 0).address);
    expect(seedCheckBitcoinAddress(main, 'mutinynet', 'prd')).toBe(MUTINYNET_RECEIVE0);
    expect(seedCheckBitcoinAddress(main, 'testnet4', 'stg')).toBe(MUTINYNET_RECEIVE0);
    expect(main.wiped).toBe(false);
  });

  it('compares regtest outside PRD whatever the regtest list says, from the test network key, without a regtest ring', () => {
    const main = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    const derive = jest.spyOn(main, 'forBitcoinNetwork');
    for (const env of ['dev', 'stg', 'loc'] as const) {
      expect(seedCheckBitcoinAddress(main, 'regtest', env)).toBe(regtestReceive0);
    }
    expect(derive.mock.calls.map(([network]) => network)).toEqual(['testnet4', 'testnet4', 'testnet4']);
    const regtest = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'regtest', env: 'loc' });
    expect(seedCheckBitcoinAddress(regtest, 'regtest', 'prd')).toBe(regtestReceive0);
  });

  it('never takes a regtest address for the seed on PRD or without a known environment', () => {
    const main = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    const derive = jest.spyOn(main, 'forBitcoinNetwork');
    expect(seedCheckBitcoinAddress(main, 'regtest', 'prd')).toBeUndefined();
    expect(seedCheckBitcoinAddress(main, 'regtest', undefined)).toBeUndefined();
    expect(seedCheckBitcoinAddress(main, 'regtest', 'test' as never)).toBeUndefined();
    expect(derive).not.toHaveBeenCalled();
  });

  it('answers undefined when the ring was wiped and it must derive another network', () => {
    const main = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    main.wipe();
    expect(seedCheckBitcoinAddress(main, 'mutinynet', 'dev')).toBeUndefined();
    expect(seedCheckBitcoinAddress(main, 'regtest', 'dev')).toBeUndefined();
    expectWalletError(() => seedCheckBitcoinAddress(main, 'mainnet', 'dev'), 'keyring-wiped');
  });
});
