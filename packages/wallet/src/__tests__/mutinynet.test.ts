import { secp256k1 } from '@noble/curves/secp256k1';
import { hexToBytes } from '@noble/hashes/utils';
import { p2wpkh, SigHash, TEST_NETWORK, Transaction } from '@scure/btc-signer';
// Through the package root, as an app uses it: a missing export fails these tests.
import {
  BITCOIN_NETWORKS,
  bitcoinNetworkOf,
  bitcoinNetworksOf,
  describeBitcoinPsbt,
  isBitcoinNetwork,
  KeyRing,
  MUTINYNET,
  signBitcoinPsbt,
  WALLET_API_BITCOIN_BLOCKCHAINS,
  WalletError,
} from '../index';
import {
  BITCOIN_BASE58_VERSIONS,
  BITCOIN_BIP32_VERSIONS,
  BITCOIN_COIN_TYPE,
  BITCOIN_HRP,
  bitcoinAccountPath,
  p2wpkhKeyHash,
} from '../derivation/bitcoin-keys';
import { findBitcoinKey } from '../derivation/keyring';
import { BitcoinWatchAccount } from '../derivation/watch-account';
import { ChainRegistry } from '../providers/chain-registry';
import { parseWif } from '../wallet-management/keys';
import { bytesToHex } from '../util/bytes';
import derivation from './fixtures/derivation-v1.json';
import mutinynet from './fixtures/mutinynet-v1.json';

/**
 * Mutinynet (custom signet of mutinynet.com): the vectors of `fixtures/mutinynet-v1.json` were computed with
 * bitcoinjs-lib 6.1.7 + bip32 4.0.0 + tiny-secp256k1 2.2.3 + bip39 3.1.0 (`networks.testnet`), independent of the
 * wallet code, as was the signed spend of `spend`. Each address is also checked against `@scure/btc-signer` with its
 * `TEST_NETWORK` at run time.
 */

const ABANDON = mutinynet.vectors[0].mnemonic;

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

describe('Mutinynet identity', () => {
  it('names the signet of mutinynet.com with its challenge, block time and a checkpoint', () => {
    expect(MUTINYNET).toEqual({
      network: 'mutinynet',
      name: 'Mutinynet',
      url: 'https://mutinynet.com',
      signetChallenge: '512102f7561d208dd9ae99bf497273e16f389bdbd6c4742ddb8e6b216e64fa2928ad8f51ae',
      signetBlockTimeSeconds: 30,
      checkpoint: { height: 2_000_000, hash: '0000033ea7f4cb1016a27257ceb32a7900f92436dbd3080873a6344508c7a9b9' },
      hrp: 'tb',
      coinType: 1,
      walletApiBlockchain: 'BitcoinMutinynet',
    });
    expect(Object.isFrozen(MUTINYNET)).toBe(true);
    expect(Object.isFrozen(MUTINYNET.checkpoint)).toBe(true);
    expect(() => {
      (MUTINYNET as { signetChallenge: string }).signetChallenge = '51';
    }).toThrow(TypeError);
  });

  it('is a known network with the testnet HRP, coin type, versions and wallet-api blockchain', () => {
    expect([...BITCOIN_NETWORKS]).toEqual(['mainnet', 'testnet4', 'regtest', 'mutinynet']);
    expect(isBitcoinNetwork('mutinynet')).toBe(true);
    expect(isBitcoinNetwork('signet')).toBe(false);
    expect(BITCOIN_HRP.mutinynet).toBe(MUTINYNET.hrp);
    expect(BITCOIN_COIN_TYPE.mutinynet).toBe(MUTINYNET.coinType);
    expect(BITCOIN_BIP32_VERSIONS.mutinynet).toEqual(BITCOIN_BIP32_VERSIONS.testnet4);
    expect(BITCOIN_BASE58_VERSIONS.mutinynet).toEqual({ pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef });
    expect(bitcoinAccountPath('mutinynet')).toBe("m/84'/1'/0'");
    expect(WALLET_API_BITCOIN_BLOCKCHAINS.mutinynet).toBe('BitcoinMutinynet');
  });
});

describe('Mutinynet derivation', () => {
  it.each(mutinynet.vectors.map((vector, i) => [i, vector] as const))(
    'derives the independent BIP-84 vectors of mnemonic %i',
    (_i, vector) => {
      const ring = KeyRing.fromMnemonic(vector.mnemonic, { bitcoinNetwork: 'mutinynet' });
      expect(ring.bitcoinNetwork).toBe('mutinynet');
      expect(ring.bitcoinAccount()).toEqual({
        path: vector.accountPath,
        xpub: vector.xpub,
        fingerprint: vector.fingerprint,
      });
      for (const [chain, list] of [
        [0, vector.receive],
        [1, vector.change],
      ] as const) {
        for (const expected of list) {
          const actual = ring.bitcoinAddress(chain, expected.index);
          expect(actual.path).toBe(expected.path);
          expect(bytesToHex(actual.publicKey)).toBe(expected.publicKey);
          expect(actual.address).toBe(expected.address);
          expect(actual.address.startsWith('tb1q')).toBe(true);
          // A second implementation of the address: @scure/btc-signer with its testnet (and signet) parameters.
          expect(p2wpkh(actual.publicKey, TEST_NETWORK).address).toBe(expected.address);
        }
      }
      ring.wipe();
    },
  );

  it('derives the same keys and addresses as testnet4 (same coin type and HRP), so v1 stays as it is', () => {
    for (const vector of derivation.vectors) {
      const ring = KeyRing.fromMnemonic(vector.mnemonic, { bitcoinNetwork: 'mutinynet' });
      expect(ring.bitcoinAccount().xpub).toBe(vector.bitcoin.testnet4.xpub);
      for (const expected of vector.bitcoin.testnet4.receive) {
        expect(ring.bitcoinAddress(0, expected.index).address).toBe(expected.address);
      }
      for (const expected of vector.bitcoin.testnet4.change) {
        expect(ring.bitcoinAddress(1, expected.index).address).toBe(expected.address);
      }
    }
  });

  it('keeps EVM and Spark keys of the seed, whatever the Bitcoin network', () => {
    const main = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    const ring = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mutinynet' });
    expect(ring.evm(0)).toEqual(main.evm(0));
    expect(ring.sparkIdentity()).toEqual(main.sparkIdentity());
  });

  it('is allowed in every environment, PRD included, without a regtest list', () => {
    for (const env of ['prd', 'dev', 'stg', 'loc'] as const) {
      expect(KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mutinynet', env, regtestEnvs: [] }).bitcoinNetwork).toBe(
        'mutinynet',
      );
    }
    expect(KeyRing.fromImportedSeed({ mnemonic: ABANDON }, { bitcoinNetwork: 'mutinynet' }).bitcoinNetwork).toBe(
      'mutinynet',
    );
  });

  it('finds its own tb1 addresses and decodes the P2WPKH addresses of its HRP only', () => {
    const ring = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mutinynet' });
    const [vector] = mutinynet.vectors;
    expect(findBitcoinKey(ring, vector.change[1].address)).toMatchObject({ chain: 1, index: 1 });
    expect(findBitcoinKey(ring, vector.receive[0].address.toUpperCase())).toMatchObject({ chain: 0, index: 0 });
    expect(findBitcoinKey(ring, 'bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk')).toBeUndefined();
    expect(p2wpkhKeyHash(vector.receive[0].address, 'mutinynet')).toEqual(
      p2wpkhKeyHash(vector.receive[0].address, 'testnet4'),
    );
    expect(p2wpkhKeyHash('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'mutinynet')).toBeUndefined();
  });

  it('reads a watch-only Mutinynet account and a test network WIF key', () => {
    const [vector] = mutinynet.vectors;
    const watch = BitcoinWatchAccount.fromXpub({
      bitcoinNetwork: 'mutinynet',
      xpub: vector.xpub,
      fingerprint: vector.fingerprint,
      path: vector.accountPath,
    });
    expect(watch.bitcoinAddress(0, 0).address).toBe(vector.receive[0].address);
    // The WIF of private key 1 on the test networks (version 0xef, compressed).
    const wif = parseWif('cMahea7zqjxrtgAbB7LSGbcQUr1uX1ojuat9jZodMN87JcbXMTcA', 'mutinynet');
    expect(bytesToHex(wif.publicKey)).toBe('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');
  });

  it('maps Mutinynet to BitcoinMutinynet in the DFX chain list, which offers it only where it has it', () => {
    const chain = (blockchain: string) =>
      ({ blockchain, family: 'Bitcoin', isTestnet: true, walletSupported: true }) as never;
    expect(ChainRegistry.fromApi([chain('BitcoinMutinynet')]).bitcoin('prd', 'mutinynet').blockchain).toBe(
      'BitcoinMutinynet',
    );
    expectWalletError(
      () => ChainRegistry.fromApi([chain('BitcoinTestnet4')]).bitcoin('dev', 'mutinynet'),
      'chain-unavailable',
    );
  });
});

describe('Mutinynet signing', () => {
  it('signs a Mutinynet PSBT exactly as an independent implementation does (segwit v0 signature hash)', () => {
    const { spend } = mutinynet;
    const ring = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mutinynet' });

    const summary = describeBitcoinPsbt(ring, spend.unsignedPsbt);
    expect(summary.network).toBe('mutinynet');
    expect(summary.fee).toBe(1_000n);
    expect(summary.outputs).toEqual([
      expect.objectContaining({ address: spend.destination, amount: 30_000n, change: false }),
      expect.objectContaining({ address: spend.changeAddress, amount: 19_000n, change: true }),
    ]);

    const signed = signBitcoinPsbt(ring, spend.unsignedPsbt);
    expect(signed.hex).toBe(spend.signedHex);
    expect(signed.txid).toBe(spend.txid);

    // The signature verifies under the standard BIP-143 signature hash, which signet uses unchanged: computed here by
    // @scure/btc-signer from the raw transaction and checked with @noble/curves.
    const tx = Transaction.fromRaw(hexToBytes(signed.hex));
    expect(tx.id).toBe(spend.txid);
    const [der, publicKey] = tx.getInput(0).finalScriptWitness as Uint8Array[];
    expect(der[der.length - 1]).toBe(SigHash.ALL);
    const [vector] = mutinynet.vectors;
    expect(bytesToHex(publicKey)).toBe(vector.receive[0].publicKey);
    const keyHash = p2wpkhKeyHash(vector.receive[0].address, 'mutinynet') as Uint8Array;
    const scriptCode = hexToBytes(`76a914${bytesToHex(keyHash)}88ac`);
    const hash = tx.preimageWitnessV0(0, scriptCode, SigHash.ALL, 50_000n);
    const signature = secp256k1.Signature.fromDER(der.subarray(0, der.length - 1)).toCompactRawBytes();
    expect(secp256k1.verify(signature, hash, publicKey)).toBe(true);
    expect(secp256k1.verify(signature, tx.preimageWitnessV0(0, scriptCode, SigHash.ALL, 50_001n), publicKey)).toBe(
      false,
    );
  });

  it('refuses the PSBT with a ring of another network', () => {
    const ring = KeyRing.fromMnemonic(ABANDON, { bitcoinNetwork: 'mainnet' });
    expect(() => signBitcoinPsbt(ring, mutinynet.spend.unsignedPsbt)).toThrow(WalletError);
  });
});

describe('bitcoinNetworkOf with Mutinynet', () => {
  const tb1 = mutinynet.vectors[0].receive[0].address;

  it('lists both test networks of a tb1 address and keeps testnet4 as the answer without an expected network', () => {
    expect(bitcoinNetworksOf(tb1)).toEqual(['testnet4', 'mutinynet']);
    expect(bitcoinNetworksOf(tb1.toUpperCase())).toEqual(['testnet4', 'mutinynet']);
    expect(bitcoinNetworksOf('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu')).toEqual(['mainnet']);
    expect(bitcoinNetworksOf('bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk')).toEqual(['regtest']);
    expect(bitcoinNetworksOf('1BoatSLRHtKNngkdXEeobR76b53LETtpyT')).toEqual([]);
    expect(bitcoinNetworksOf(undefined)).toEqual([]);
    expect(bitcoinNetworkOf(tb1)).toBe('testnet4');
    expect(bitcoinNetworkOf(42)).toBeUndefined();
  });

  it('answers the expected network when the prefix allows it, and the prefix network otherwise', () => {
    expect(bitcoinNetworkOf(tb1, 'mutinynet')).toBe('mutinynet');
    expect(bitcoinNetworkOf(tb1, 'testnet4')).toBe('testnet4');
    expect(bitcoinNetworkOf(tb1, 'mainnet')).toBe('testnet4');
    expect(bitcoinNetworkOf('bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', 'mutinynet')).toBe('mainnet');
    expect(bitcoinNetworkOf('bcrt1q6rz28mcfaxtmd6v789l9rrlrusdprr9pz3cppk', 'regtest')).toBe('regtest');
    expect(bitcoinNetworkOf('xyz', 'mutinynet')).toBeUndefined();
  });
});
