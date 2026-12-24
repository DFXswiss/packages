import { NETWORK, p2wpkh } from '@scure/btc-signer';
import { BITCOIN_NETWORKS } from '../config/environment';
import {
  bitcoinAccountPath,
  bitcoinAddressPath,
  checkChain,
  checkIndex,
  hash160,
  isP2wpkhAddressOf,
  p2wpkhAddress,
  p2wpkhKeyHash,
  p2wpkhScript,
} from '../derivation/bitcoin-keys';
import { KeyRing } from '../derivation/keyring';
import { WalletError } from '../util/errors';
import mutinynet from './fixtures/mutinynet-v1.json';

// Receive 0 of the abandon mnemonic on the test networks (coin type 1'), encoded with each network's HRP.
const [VECTOR] = mutinynet.vectors;
const PUBLIC_KEY = Uint8Array.from(Buffer.from(VECTOR.receive[0].publicKey, 'hex'));
const ADDRESSES = {
  // Encoded by a second implementation (@scure/btc-signer), with the mainnet HRP.
  mainnet: p2wpkh(PUBLIC_KEY, NETWORK).address as string,
  testnet4: VECTOR.receive[0].address,
  mutinynet: VECTOR.receive[0].address,
  regtest: 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk',
} as const;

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

describe('Bitcoin key helpers', () => {
  it('encodes the P2WPKH address of a compressed key on every network', () => {
    for (const network of BITCOIN_NETWORKS) {
      expect(p2wpkhAddress(PUBLIC_KEY, network)).toBe(ADDRESSES[network]);
      expect(isP2wpkhAddressOf(ADDRESSES[network], PUBLIC_KEY, network)).toBe(true);
    }
    // The key of receive 1 is not the key of receive 0's address.
    const other = KeyRing.fromMnemonic(VECTOR.mnemonic, { bitcoinNetwork: 'mainnet' }).bitcoinAddress(0, 1).publicKey;
    expect(isP2wpkhAddressOf(ADDRESSES.mainnet, other, 'mainnet')).toBe(false);
    expect(isP2wpkhAddressOf(ADDRESSES.regtest, PUBLIC_KEY, 'mainnet')).toBe(false);
  });

  it('refuses a key that is not a 33-byte compressed key', () => {
    const uncompressed = new Uint8Array(65).fill(4);
    const wrongPrefix = Uint8Array.from(PUBLIC_KEY);
    wrongPrefix[0] = 0x04;
    for (const key of [uncompressed, wrongPrefix, PUBLIC_KEY.subarray(1), 'key' as unknown as Uint8Array]) {
      expectWalletError(() => p2wpkhAddress(key, 'mainnet'), 'invalid-public-key');
    }
    expect(p2wpkhAddress(Uint8Array.from([0x03, ...PUBLIC_KEY.subarray(1)]), 'mainnet').startsWith('bc1q')).toBe(true);
  });

  it('decodes only P2WPKH addresses of exactly the network, in one case', () => {
    expect(p2wpkhKeyHash(ADDRESSES.mainnet, 'mainnet')).toEqual(hash160(PUBLIC_KEY));
    expect(p2wpkhKeyHash(ADDRESSES.mainnet.toUpperCase(), 'mainnet')).toEqual(hash160(PUBLIC_KEY));
    const mixed = `bc1Q${ADDRESSES.mainnet.slice(4)}`;
    expect(p2wpkhKeyHash(mixed, 'mainnet')).toBeUndefined();
    expect(p2wpkhKeyHash(ADDRESSES.mainnet, 'testnet4')).toBeUndefined();
    expect(p2wpkhKeyHash(42 as unknown as string, 'mainnet')).toBeUndefined();
    // A segwit v1 (bech32m) Taproot address and a P2WSH address are no P2WPKH address.
    expect(p2wpkhKeyHash('bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr', 'mainnet')).toBeUndefined();
    expect(p2wpkhKeyHash('bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3', 'mainnet')).toBeUndefined();
    expect(p2wpkhKeyHash('bc1qnotanaddress', 'mainnet')).toBeUndefined();
  });

  it('builds the P2WPKH output script of a 20-byte key hash only', () => {
    const keyHash = hash160(PUBLIC_KEY);
    expect(p2wpkhScript(keyHash)).toEqual(Uint8Array.from([0x00, 0x14, ...keyHash]));
    for (const value of [keyHash.subarray(1), new Uint8Array(32), 'hash' as unknown as Uint8Array]) {
      expectWalletError(() => p2wpkhScript(value), 'invalid-public-key');
    }
  });

  it('builds the BIP-84 paths and refuses an unknown network, chain or index', () => {
    expect(bitcoinAccountPath('mainnet')).toBe("m/84'/0'/0'");
    expect(bitcoinAddressPath('mutinynet', 1, 7)).toBe("m/84'/1'/0'/1/7");
    for (const network of ['signet', 'toString', '__proto__']) {
      expectWalletError(() => bitcoinAccountPath(network as never), 'invalid-network');
      expectWalletError(() => p2wpkhAddress(PUBLIC_KEY, network as never), 'invalid-network');
      expect(p2wpkhKeyHash(ADDRESSES.mainnet, network as never)).toBeUndefined();
    }
    expectWalletError(() => checkChain(2), 'invalid-derivation-path');
    for (const index of [-1, 0x80000000, 1.5, Number.NaN]) {
      expectWalletError(() => checkIndex(index), 'invalid-derivation-path');
    }
    expect(() => checkIndex(0x7fffffff)).not.toThrow();
  });
});
