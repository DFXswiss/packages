/**
 * The key ring carries the Spark network, like the Bitcoin network: its Spark address, and so everything an app
 * shows of it, is the one of that network. The identity key and every known-answer value of mainnet stay as they are.
 * The identity proof is signed by the key ring alone.
 */
import { fixture } from './spark-regtest-vectors';
import { KeyRing, LoginAutoSigner, PasskeyAuth, seedPublicData, signSparkIdentityProof } from '../index';
import type { PasskeyWallet } from '../index';
import { bytesToHex, utf8ToBytes } from '../util/bytes';
import { FAKE_ACCOUNT_ID, FAKE_CHALLENGE, katSignMessage, serverProofMessage } from './spark/fake-signers';

const VECTOR = fixture.vectors[0];
const SPARK = VECTOR.spark;

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('KeyRing: Spark network', () => {
  it('is on mainnet by default, with the known-answer address', () => {
    const keys = KeyRing.fromMnemonic(VECTOR.mnemonic, { bitcoinNetwork: 'mainnet' });

    expect(keys.sparkNetwork).toBe('mainnet');
    expect(keys.sparkIdentity()).toEqual({
      path: "m/8797555'/1'/0'",
      publicKey: Uint8Array.from(Buffer.from(SPARK.identityPublicKey, 'hex')),
      address: SPARK.address,
    });
    expect(
      KeyRing.fromMnemonic(VECTOR.mnemonic, { bitcoinNetwork: 'mainnet', sparkNetwork: 'mainnet' }).sparkIdentity()
        .address,
    ).toBe(SPARK.address);
  });

  it.each(fixture.vectors.map((vector) => [vector.spark.regtest.address, vector] as const))(
    'answers the regtest address %s for a regtest ring, with the same identity key',
    (address, vector) => {
      const keys = KeyRing.fromMnemonic(vector.mnemonic, {
        bitcoinNetwork: 'regtest',
        sparkNetwork: 'regtest',
        env: 'loc',
      });

      expect(keys.sparkNetwork).toBe('regtest');
      expect(keys.sparkIdentity().address).toBe(address);
      expect(bytesToHex(keys.sparkIdentity().publicKey)).toBe(vector.spark.identityPublicKey);
      // Asked twice: the cached answer is the same.
      expect(keys.sparkIdentity().address).toBe(address);
    },
  );

  it('keeps the Bitcoin side as it is, whatever the Spark network', () => {
    const mainnet = KeyRing.fromMnemonic(VECTOR.mnemonic, { bitcoinNetwork: 'testnet4', env: 'dev' });
    const regtest = KeyRing.fromMnemonic(VECTOR.mnemonic, {
      bitcoinNetwork: 'testnet4',
      sparkNetwork: 'regtest',
      env: 'loc',
    });

    expect(regtest.bitcoinAccount()).toEqual(mainnet.bitcoinAccount());
    expect(regtest.bitcoinAddress(0, 0)).toEqual(mainnet.bitcoinAddress(0, 0));
    expect(regtest.evm(0)).toEqual(mainnet.evm(0));
    expect(regtest.mnemonic()).toBe(mainnet.mnemonic());
  });

  it.each([
    ['regtest on PRD', { sparkNetwork: 'regtest', env: 'prd' }, 'network-not-allowed'],
    ['regtest without an environment', { sparkNetwork: 'regtest' }, 'network-not-allowed'],
    [
      'regtest where the build does not enable it',
      { sparkNetwork: 'regtest', env: 'stg', regtestEnvs: ['loc'] },
      'network-not-allowed',
    ],
    ['a network it does not know', { sparkNetwork: 'testnet' }, 'invalid-network'],
    ['null', { sparkNetwork: null }, 'invalid-network'],
  ])('refuses %s before anything is derived', (_label, options, code) => {
    const all = { bitcoinNetwork: 'mainnet', ...options } as unknown as Parameters<typeof KeyRing.fromMnemonic>[1];

    expect(codeOf(() => KeyRing.fromMnemonic(VECTOR.mnemonic, all))).toBe(code);
    expect(codeOf(() => KeyRing.fromImportedSeed({ mnemonic: VECTOR.mnemonic }, all))).toBe(code);
  });

  it('carries the Spark network of an imported seed as well', () => {
    const imported = KeyRing.fromImportedSeed(
      { mnemonic: VECTOR.mnemonic },
      { bitcoinNetwork: 'regtest', sparkNetwork: 'regtest', env: 'loc' },
    );
    expect(imported.sparkNetwork).toBe('regtest');
    expect(imported.sparkIdentity().address).toMatch(/^sparkrt1/);
    expect(KeyRing.fromImportedSeed({ mnemonic: VECTOR.mnemonic }, { bitcoinNetwork: 'mainnet' }).sparkNetwork).toBe(
      'mainnet',
    );
  });

  it('keeps its Spark network in a ring for another Bitcoin network', () => {
    const keys = KeyRing.fromMnemonic(VECTOR.mnemonic, {
      bitcoinNetwork: 'regtest',
      sparkNetwork: 'regtest',
      env: 'loc',
    });
    const testnet = keys.forBitcoinNetwork('testnet4');

    expect(testnet.sparkNetwork).toBe('regtest');
    expect(testnet.sparkIdentity().address).toBe(SPARK.regtest.address);
  });

  it('gives a ring of its own for another Spark network, gated like Bitcoin regtest', () => {
    const keys = KeyRing.fromMnemonic(VECTOR.mnemonic, { bitcoinNetwork: 'testnet4', env: 'stg' });
    const regtest = keys.forSparkNetwork('regtest', { env: 'loc' });

    expect(regtest.sparkNetwork).toBe('regtest');
    expect(regtest.sparkIdentity().address).toBe(SPARK.regtest.address);
    expect(regtest.bitcoinNetwork).toBe('testnet4');
    expect(regtest.bitcoinAddress(0, 0)).toEqual(keys.bitcoinAddress(0, 0));
    expect(keys.sparkIdentity().address).toBe(SPARK.address);
    expect(regtest.forSparkNetwork('mainnet').sparkIdentity().address).toBe(SPARK.address);

    // Each ring owns its key material.
    regtest.wipe();
    expect(keys.wiped).toBe(false);
    expect(keys.sparkIdentity().address).toBe(SPARK.address);

    expect(codeOf(() => keys.forSparkNetwork('regtest'))).toBe('network-not-allowed');
    expect(codeOf(() => keys.forSparkNetwork('regtest', { env: 'prd' }))).toBe('network-not-allowed');
    // DEV and STG only where the build enables regtest itself (`DEFAULT_REGTEST_ENVS` is LOC alone).
    expect(codeOf(() => keys.forSparkNetwork('regtest', { env: 'stg' }))).toBe('network-not-allowed');
    expect(keys.forSparkNetwork('regtest', { env: 'stg', regtestEnvs: ['stg'] }).sparkNetwork).toBe('regtest');
    expect(codeOf(() => keys.forSparkNetwork('signet' as 'regtest', { env: 'stg' }))).toBe('invalid-network');
    keys.wipe();
    expect(codeOf(() => keys.forSparkNetwork('mainnet'))).toBe('keyring-wiped');
  });

  it('shows the address of its network in the public data of the seed', () => {
    const mainnet = KeyRing.fromMnemonic(VECTOR.mnemonic, { bitcoinNetwork: 'regtest', env: 'loc' });
    const regtest = mainnet.forSparkNetwork('regtest', { env: 'loc' });

    expect(seedPublicData(mainnet).spark).toEqual({ identityPubkey: SPARK.identityPublicKey, address: SPARK.address });
    expect(seedPublicData(regtest).spark).toEqual({
      identityPubkey: SPARK.identityPublicKey,
      address: SPARK.regtest.address,
    });
    expect(seedPublicData(regtest).bitcoin).toEqual(seedPublicData(mainnet).bitcoin);
  });
});

describe('The DFX login with a Spark address stays on mainnet', () => {
  const login = VECTOR.login.prd.spark;

  it('signs the login of the mainnet address with a regtest ring, and not of the regtest address', () => {
    const keys = KeyRing.fromMnemonic(VECTOR.mnemonic, {
      bitcoinNetwork: 'regtest',
      sparkNetwork: 'regtest',
      env: 'loc',
    });
    const signer = new LoginAutoSigner(keys, 'prd');

    expect(login.address).toBe(SPARK.address);
    expect(signer.sign('spark', login.address, login.message)).toBe(login.signature);
    expect(codeOf(() => signer.sign('spark', SPARK.regtest.address, login.message))).toBe('login-message-mismatch');
  });

  it('compares the Spark record of the DFX backend with the mainnet address of a regtest ring', () => {
    const keys = KeyRing.fromMnemonic(VECTOR.mnemonic, {
      bitcoinNetwork: 'mainnet',
      sparkNetwork: 'regtest',
      env: 'loc',
    });
    const flow = new PasskeyAuth({} as ConstructorParameters<typeof PasskeyAuth>[0]);
    const path = keys.sparkIdentity().path;
    const wallet = {
      addresses: [
        { address: SPARK.address, family: 'Spark', path },
        { address: SPARK.regtest.address, family: 'Spark', path },
      ],
    } as unknown as PasskeyWallet;

    expect(flow.verifyServerAddresses(wallet, keys).map((row) => row.matches)).toEqual([true, false]);
  });
});

describe('signSparkIdentityProof', () => {
  const keys = KeyRing.fromMnemonic(VECTOR.mnemonic, { bitcoinNetwork: 'mainnet' });
  const message = utf8ToBytes(serverProofMessage('address', FAKE_ACCOUNT_ID, SPARK.identityPublicKey, FAKE_CHALLENGE));

  it('signs a proof message as the SDK signer does: 64 bytes r || s over SHA-256, the same on every network', () => {
    const signature = signSparkIdentityProof(keys, message);

    expect(signature).toBeInstanceOf(Uint8Array);
    expect(signature).toHaveLength(64);
    expect(Array.from(signature)).toEqual(katSignMessage(message).bytes);
    const regtest = keys.forSparkNetwork('regtest', { env: 'loc' });
    expect(signSparkIdentityProof(regtest, message)).toEqual(signature);
  });

  it.each([
    ['a text without the title', utf8ToBytes('purpose: address\naccount: a')],
    ['a DFX login text', utf8ToBytes(VECTOR.login.prd.spark.message)],
    ['the title alone', utf8ToBytes('DFX wallet: prove Spark identity')],
    ['the title followed by a space', utf8ToBytes('DFX wallet: prove Spark identity purpose: address')],
    ['the title after other bytes', utf8ToBytes('x\nDFX wallet: prove Spark identity\npurpose: address')],
    ['nothing', new Uint8Array(0)],
    ['a text that is no bytes', 'DFX wallet: prove Spark identity\npurpose: address' as unknown as Uint8Array],
  ])('signs nothing but a proof: refuses %s', (_label, bytes) => {
    expect(codeOf(() => signSparkIdentityProof(keys, bytes))).toBe('spark-identity-message-invalid');
  });

  it('signs nothing with a wiped key ring', () => {
    const wiped = KeyRing.fromMnemonic(VECTOR.mnemonic, { bitcoinNetwork: 'mainnet' });
    wiped.wipe();
    expect(codeOf(() => signSparkIdentityProof(wiped, message))).toBe('keyring-wiped');
  });
});
