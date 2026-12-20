import { loadShrincs, p521DemoPublicKey } from '@dfx.swiss/waystone';
import { schnorr } from '@noble/curves/secp256k1';
import { KeyRing, withPrivateKey, withWaystoneSharedKey, withWaystoneTripleSecrets } from '../derivation/keyring';
import { seedFromMnemonic } from '../derivation/v1';
import { WAYSTONE_TRIPLE_V2, waystoneTripleSecretsV2 } from '../derivation/waystone-triple-key';
import { bytesToHex } from '../util/bytes';
import { WalletError } from '../util/errors';
import fixture from './fixtures/waystone-triple-v2.json';
import v1 from './fixtures/waystone-shared-v1.json';

describe('WAYSTONE_TRIPLE_V2', () => {
  it('pins the frozen constants', () => {
    expect(WAYSTONE_TRIPLE_V2).toEqual({
      version: fixture.version,
      hkdfSalt: fixture.hkdfSalt,
      hkdfInfo: fixture.hkdfInfo,
      hkdfBytes: { secp256k1: 64, secp521r1: 128, shrincs: 48 },
      keyType: 'secp256k1+secp521r1+shrincs',
    });
    expect(Object.isFrozen(WAYSTONE_TRIPLE_V2)).toBe(true);
    expect(Object.isFrozen(WAYSTONE_TRIPLE_V2.hkdfInfo) && Object.isFrozen(WAYSTONE_TRIPLE_V2.hkdfBytes)).toBe(true);
  });

  it('leaves version 1 as it is: its vectors and constants are unchanged beside version 2', () => {
    expect(v1.version).toBe('waystone-shared/v1');
    expect(v1.hkdfSalt).not.toBe(WAYSTONE_TRIPLE_V2.hkdfSalt);
  });

  it.each(fixture.vectors)('matches the independently computed vector of "$mnemonic"', async (vector) => {
    const seed = seedFromMnemonic(vector.mnemonic);
    expect(bytesToHex(seed)).toBe(vector.seed);
    const secrets = waystoneTripleSecretsV2(seed);
    expect(bytesToHex(secrets.secp256k1SecretKey)).toBe(vector.secp256k1SecretKey);
    expect(bytesToHex(secrets.secp521r1SecretKey)).toBe(vector.secp521r1SecretKey);
    expect(bytesToHex(secrets.shrincsSeed)).toBe(vector.shrincsSeed);
    const shrincs = await loadShrincs();
    const shrincsKeys = shrincs.keygen(secrets.shrincsSeed);
    expect(bytesToHex(shrincsKeys.secretKey)).toBe(vector.shrincsSecretKey);
    const publicKey =
      bytesToHex(schnorr.getPublicKey(secrets.secp256k1SecretKey)) +
      bytesToHex(p521DemoPublicKey(secrets.secp521r1SecretKey)) +
      bytesToHex(shrincsKeys.publicKey);
    expect(publicKey).toBe(vector.publicKey);
  });

  it('refuses anything but a 64-byte seed', () => {
    for (const seed of [new Uint8Array(32), new Uint8Array(65), 'seed' as unknown as Uint8Array, undefined]) {
      expect(() => waystoneTripleSecretsV2(seed as Uint8Array)).toThrow(
        expect.objectContaining({ code: 'invalid-seed' }),
      );
    }
  });
});

describe('withWaystoneTripleSecrets', () => {
  const [vector] = fixture.vectors;
  const ring = () => KeyRing.fromMnemonic(vector.mnemonic, { bitcoinNetwork: 'testnet4' });

  it('passes the secrets of the ring seed and wipes all three afterwards', () => {
    let seen: { secp256k1SecretKey: Uint8Array; secp521r1SecretKey: Uint8Array; shrincsSeed: Uint8Array } | undefined;
    const hex = withWaystoneTripleSecrets(ring(), (secrets) => {
      seen = secrets;
      return bytesToHex(secrets.secp521r1SecretKey);
    });
    expect(hex).toBe(vector.secp521r1SecretKey);
    for (const key of Object.values(seen ?? {})) expect(key.every((byte: number) => byte === 0)).toBe(true);
  });

  it('wipes them also when the use throws, and refuses an asynchronous use', () => {
    let seen: Uint8Array | undefined;
    expect(() =>
      withWaystoneTripleSecrets(ring(), (secrets) => {
        seen = secrets.shrincsSeed;
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(seen?.every((byte) => byte === 0)).toBe(true);
    expect(() => withWaystoneTripleSecrets(ring(), async () => 1)).toThrow(
      expect.objectContaining({ code: 'async-key-use' }),
    );
  });

  it('is the same for every Bitcoin network of the same seed and refuses a wiped ring', () => {
    const keys = ring();
    const regtest = keys.forBitcoinNetwork('regtest', { env: 'dev', regtestEnvs: ['dev'] });
    expect(withWaystoneTripleSecrets(regtest, (s) => bytesToHex(s.secp256k1SecretKey))).toBe(vector.secp256k1SecretKey);
    keys.wipe();
    expect(() => withWaystoneTripleSecrets(keys, () => 1)).toThrow(WalletError);
    expect(() => withWaystoneTripleSecrets(keys, () => 1)).toThrow(expect.objectContaining({ code: 'keyring-wiped' }));
  });

  it('is independent of version 1 and of every key of the ring', () => {
    const keys = ring();
    const own = withWaystoneTripleSecrets(keys, (s) =>
      [s.secp256k1SecretKey, s.secp521r1SecretKey, s.shrincsSeed].map(bytesToHex),
    );
    const v1Key = withWaystoneSharedKey(keys, bytesToHex);
    const ringKeys = [
      withPrivateKey(keys, { family: 'bitcoin', chain: 0, index: 0 }, bytesToHex),
      withPrivateKey(keys, { family: 'evm', index: 0 }, bytesToHex),
      withPrivateKey(keys, { family: 'spark' }, bytesToHex),
    ];
    expect(new Set([...own, v1Key, ...ringKeys]).size).toBe(own.length + 1 + ringKeys.length);
    for (const key of own)
      for (const other of [v1Key, ...ringKeys]) expect(other.includes(key.slice(0, 32))).toBe(false);
  });
});
