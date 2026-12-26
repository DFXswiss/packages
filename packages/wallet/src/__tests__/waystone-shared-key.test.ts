import { p521DemoPublicKey } from '@dfx.swiss/waystone';
import { WAYSTONE_SHARED_V1, waystoneSharedSecretKeyV1 } from '../derivation/waystone-shared-key';
import { KeyRing, withPrivateKey, withWaystoneSharedKey, type KeyPath } from '../derivation/keyring';
import { seedFromMnemonic } from '../derivation/v1';
import { bytesToHex, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import fixture from './fixtures/waystone-shared-v1.json';

describe('WAYSTONE_SHARED_V1', () => {
  it('pins the frozen constants', () => {
    expect(WAYSTONE_SHARED_V1).toEqual({
      version: fixture.version,
      hkdfSalt: fixture.hkdfSalt,
      hkdfInfo: fixture.hkdfInfo,
      hkdfBytes: 128,
      keyType: 'secp521r1',
    });
    expect(Object.isFrozen(WAYSTONE_SHARED_V1)).toBe(true);
  });

  it.each(fixture.vectors)('matches the known-answer vector of "$mnemonic"', (vector) => {
    const seed = seedFromMnemonic(vector.mnemonic);
    expect(bytesToHex(seed)).toBe(vector.seed);
    const secretKey = waystoneSharedSecretKeyV1(seed);
    expect(secretKey).toHaveLength(66);
    expect(bytesToHex(secretKey)).toBe(vector.secretKey);
    expect(bytesToHex(p521DemoPublicKey(secretKey))).toBe(vector.publicKey);
  });

  it('refuses anything but a 64-byte seed', () => {
    for (const seed of [new Uint8Array(32), new Uint8Array(65), 'seed' as unknown as Uint8Array, undefined]) {
      expect(() => waystoneSharedSecretKeyV1(seed as Uint8Array)).toThrow(
        expect.objectContaining({ code: 'invalid-seed' }),
      );
    }
  });
});

describe('withWaystoneSharedKey', () => {
  const [vector] = fixture.vectors;

  it('passes the key of the ring seed and wipes it afterwards', () => {
    const ring = KeyRing.fromMnemonic(vector.mnemonic, { bitcoinNetwork: 'testnet4' });
    let seen: Uint8Array | undefined;
    const hex = withWaystoneSharedKey(ring, (secretKey) => {
      seen = secretKey;
      return bytesToHex(secretKey);
    });
    expect(hex).toBe(vector.secretKey);
    expect(seen?.every((byte) => byte === 0)).toBe(true);
  });

  it('is the same for every Bitcoin network of the same seed', () => {
    const ring = KeyRing.fromMnemonic(vector.mnemonic, { bitcoinNetwork: 'testnet4' });
    const regtest = ring.forBitcoinNetwork('regtest', { env: 'dev', regtestEnvs: ['dev'] });
    const mainnet = ring.forBitcoinNetwork('mainnet');
    for (const keys of [regtest, mainnet]) expect(withWaystoneSharedKey(keys, bytesToHex)).toBe(vector.secretKey);
  });

  it('is no key of the ring: no Bitcoin, EVM or Spark key equals it or a part of it', () => {
    const ring = KeyRing.fromMnemonic(vector.mnemonic, { bitcoinNetwork: 'testnet4' });
    const shared = vector.secretKey;
    const paths: KeyPath[] = [
      { family: 'spark' },
      ...[0, 1, 2].map((index) => ({ family: 'evm' as const, index })),
      ...[0, 1].flatMap((chain) =>
        [0, 1, 2].map((index) => ({ family: 'bitcoin' as const, chain: chain as 0 | 1, index })),
      ),
    ];
    for (const path of paths) {
      const key = withPrivateKey(ring, path, bytesToHex);
      expect(shared.includes(key)).toBe(false);
      expect(shared.includes(key.slice(0, 16))).toBe(false);
    }
  });

  it('refuses a wiped ring and an asynchronous use, and wipes the key in both cases it ran', () => {
    const ring = KeyRing.fromMnemonic(vector.mnemonic, { bitcoinNetwork: 'testnet4' });
    let seen: Uint8Array | undefined;
    expect(() =>
      withWaystoneSharedKey(ring, (secretKey) => {
        seen = secretKey;
        return Promise.resolve(1);
      }),
    ).toThrow(expect.objectContaining({ code: 'async-key-use' }));
    expect(seen?.every((byte) => byte === 0)).toBe(true);

    ring.wipe();
    let error: unknown;
    try {
      withWaystoneSharedKey(ring, bytesToHex);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe('keyring-wiped');
  });

  it('gives each fixture mnemonic its own key', () => {
    const keys = fixture.vectors.map((entry) =>
      withWaystoneSharedKey(KeyRing.fromMnemonic(entry.mnemonic, { bitcoinNetwork: 'testnet4' }), bytesToHex),
    );
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(fixture.vectors.map((entry) => entry.secretKey));
    expect(hexToBytes(keys[0])).toHaveLength(66);
  });
});
