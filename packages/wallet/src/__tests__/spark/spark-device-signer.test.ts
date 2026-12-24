import fixture from '../fixtures/derivation-v1.json';
import regtest from '../fixtures/spark-regtest-addresses.json';
import walletPackage from '../../../package.json';
import { KeyRing } from '../../derivation/keyring';
import {
  BREEZ_SIGNER_METHODS,
  SPARK_ACCOUNT_NUMBER,
  SPARK_SIGNER_METHODS,
  SPARK_SIGNER_NETWORK,
  SparkDeviceSigner,
} from '../../spark/device/spark-device-signer';
import { bytesToHex } from '../../util/bytes';
import { WalletError } from '../../util/errors';
import {
  fakeLoader,
  fakeModule,
  fakeSigners,
  KAT_IDENTITY,
  KAT_MNEMONIC,
  katKeys,
  OTHER_IDENTITY,
  OPERATOR_RECIPIENTS,
} from './fake-signers';

// The real package is never loaded here; the shared loader's default import resolves to this mock.
jest.mock(
  '@breeztech/breez-sdk-spark/web',
  () => {
    const { fakeSigners: signers } = jest.requireActual('./fake-signers');
    return { __esModule: true, defaultExternalSigners: jest.fn(() => signers()) };
  },
  { virtual: true },
);

async function codeOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => {
      throw new Error('expected a failure');
    },
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(WalletError);
  return (error as WalletError).code;
}

const SDK = '@breeztech/breez-sdk-spark';

describe('SparkDeviceSigner', () => {
  it('creates the SDK signers for account 1 on mainnet from the mnemonic', async () => {
    const module = fakeModule();
    const signer = await SparkDeviceSigner.open({ enabled: true, keys: katKeys(), loader: fakeLoader(module) });
    expect(module.defaultExternalSigners).toHaveBeenCalledWith(KAT_MNEMONIC, null, 'mainnet', 1);
    expect(SPARK_SIGNER_NETWORK).toBe('mainnet');
    expect(SPARK_ACCOUNT_NUMBER).toBe(1);
    expect(signer.identityPublicKey).toBe(KAT_IDENTITY);
    expect(signer.closed).toBe(false);
  });

  it('uses the shared loader of the SDK when none is given', async () => {
    const signer = await SparkDeviceSigner.open({ enabled: true, keys: katKeys() });
    expect(signer.identityPublicKey).toBe(KAT_IDENTITY);
    signer.close();
  });

  it.each([
    ['off by default', {}],
    ['switched off', { enabled: false }],
    ['anything but true', { enabled: 'true' as unknown as boolean }],
  ])('refuses while Spark is %s, before the loader or the mnemonic is touched', async (_label, switches) => {
    const keys = katKeys();
    const mnemonic = jest.spyOn(keys, 'mnemonic');
    const identity = jest.spyOn(keys, 'sparkIdentity');
    const loader = fakeLoader();
    expect(await codeOf(SparkDeviceSigner.open({ keys, loader, ...switches }))).toBe('spark-disabled');
    expect(loader.load).not.toHaveBeenCalled();
    expect(mnemonic).not.toHaveBeenCalled();
    expect(identity).not.toHaveBeenCalled();
  });

  it('refuses a wiped key ring before loading anything', async () => {
    const keys = katKeys();
    keys.wipe();
    const loader = fakeLoader();
    expect(await codeOf(SparkDeviceSigner.open({ enabled: true, keys, loader }))).toBe('keyring-wiped');
    expect(loader.load).not.toHaveBeenCalled();
  });

  it.each([
    ['another wallet', { bytes: Array.from(Buffer.from(OTHER_IDENTITY, 'hex')) }],
    ['no bytes', {}],
    ['nothing', undefined],
  ])('refuses and frees the signers when the SDK reports %s as identity', async (_label, reported) => {
    const signers = fakeSigners();
    signers.sparkSigner.getIdentityPublicKey.mockResolvedValue(reported);
    const loader = fakeLoader(fakeModule(signers));
    expect(await codeOf(SparkDeviceSigner.open({ enabled: true, keys: katKeys(), loader }))).toBe(
      'spark-identity-mismatch',
    );
    expect(signers.sparkSigner.free).toHaveBeenCalled();
    expect(signers.breezSigner.free).toHaveBeenCalled();
    expect(signers.free).toHaveBeenCalled();
  });

  it('frees the signers when reading the identity fails', async () => {
    const signers = fakeSigners();
    signers.sparkSigner.getIdentityPublicKey.mockRejectedValue(new Error('wasm trap'));
    const loader = fakeLoader(fakeModule(signers));
    await expect(SparkDeviceSigner.open({ enabled: true, keys: katKeys(), loader })).rejects.toThrow('wasm trap');
    expect(signers.free).toHaveBeenCalled();
  });

  it('runs every method of both SDK signers with the given arguments', async () => {
    const signers = fakeSigners();
    const signer = await SparkDeviceSigner.open({
      enabled: true,
      keys: katKeys(),
      loader: fakeLoader(fakeModule(signers)),
    });
    for (const method of SPARK_SIGNER_METHODS) {
      await signer.call('spark', method, ['a', 1]);
      if (method !== 'getIdentityPublicKey') expect(signers.sparkSigner[method]).toHaveBeenCalledWith('a', 1);
    }
    for (const method of BREEZ_SIGNER_METHODS) {
      await expect(signer.call('breez', method, ["m/138'/0"])).resolves.toEqual({ bytes: [4] });
      expect(signers.breezSigner[method]).toHaveBeenCalledWith("m/138'/0");
    }
    const request = {
      transferId: 't',
      receiverPublicKey: [2],
      leaves: [],
      operatorRecipients: OPERATOR_RECIPIENTS,
      threshold: 2,
    };
    await signer.prepareTransfer(request);
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenLastCalledWith(request);
    // `this` is the SDK handle, as the WebAssembly bindings need it.
    expect(signers.sparkSigner.prepareTransfer.mock.contexts.at(-1)).toBe(signers.sparkSigner);
  });

  it.each([
    ['an unknown method', 'spark', 'exportSeed'],
    ['a method of the other signer', 'spark', 'signEcdsa'],
    ['free', 'spark', 'free'],
    ['a prototype name', 'breez', 'constructor'],
    ['an unknown signer', 'turnkey', 'getIdentityPublicKey'],
    ['a prototype signer name', 'toString', 'getIdentityPublicKey'],
  ])('reaches no other function: %s', async (_label, kind, method) => {
    const signer = await SparkDeviceSigner.open({ enabled: true, keys: katKeys(), loader: fakeLoader() });
    expect(await codeOf(signer.call(kind as 'spark', method, []))).toBe('spark-unknown-method');
  });

  it('refuses a method the SDK handle lacks', async () => {
    const signers = fakeSigners();
    delete (signers.breezSigner as Record<string, unknown>).hmacSha256;
    const signer = await SparkDeviceSigner.open({
      enabled: true,
      keys: katKeys(),
      loader: fakeLoader(fakeModule(signers)),
    });
    expect(await codeOf(signer.call('breez', 'hmacSha256', []))).toBe('spark-unknown-method');
  });

  it('frees both signers once on close and signs nothing afterwards', async () => {
    const signers = fakeSigners();
    const signer = await SparkDeviceSigner.open({
      enabled: true,
      keys: katKeys(),
      loader: fakeLoader(fakeModule(signers)),
    });
    signer.close();
    signer.close();
    expect(signer.closed).toBe(true);
    expect(signers.sparkSigner.free).toHaveBeenCalledTimes(1);
    expect(signers.breezSigner.free).toHaveBeenCalledTimes(1);
    expect(signers.free).toHaveBeenCalledTimes(1);
    expect(await codeOf(signer.call('spark', 'signFrost', [[]]))).toBe('spark-signer-closed');
    expect(signers.sparkSigner.signFrost).not.toHaveBeenCalled();
  });

  it('closes even when the SDK already freed a handle or has no free function', async () => {
    const signers = fakeSigners();
    signers.breezSigner.free.mockImplementation(() => {
      throw new Error('null pointer passed to rust');
    });
    delete (signers as { free?: unknown }).free;
    const signer = await SparkDeviceSigner.open({
      enabled: true,
      keys: katKeys(),
      loader: fakeLoader(fakeModule(signers)),
    });
    expect(() => signer.close()).not.toThrow();
    expect(signers.sparkSigner.free).toHaveBeenCalled();
  });
});

describe('Spark identity known-answer vectors', () => {
  it('pins the Breez SDK version that derived the identity keys of the frozen vectors again', () => {
    // The frozen derivation v1 fixture names the SDK it was made with; the SDK this package depends on derived the same
    // identity keys again for fixtures/spark-regtest-addresses.json, which pins them for each vector.
    expect((fixture.provenance.libraries as Record<string, string>)[SDK]).toBe('0.27.2');
    const derivedWith = (regtest.provenance.libraries as Record<string, string>)[SDK];
    expect(derivedWith).toBe('0.28.3');
    expect((walletPackage.dependencies as Record<string, string>)[SDK]).toBe(derivedWith);
    expect(regtest.vectors.map(({ name, identityPublicKey }) => [name, identityPublicKey])).toEqual(
      fixture.vectors.map(({ name, spark }) => [name, spark.identityPublicKey]),
    );
  });

  it.each(fixture.vectors.map((vector) => [vector.name, vector] as const))(
    'opens %s only with its account-1 identity',
    async (_name, vector) => {
      const keys = KeyRing.fromMnemonic(vector.mnemonic, { bitcoinNetwork: 'mainnet' });
      expect(keys.sparkIdentity().path).toBe("m/8797555'/1'/0'");
      expect(bytesToHex(keys.sparkIdentity().publicKey)).toBe(vector.spark.identityPublicKey);
      const module = fakeModule(fakeSigners(vector.spark.identityPublicKey));
      const signer = await SparkDeviceSigner.open({ enabled: true, keys, loader: fakeLoader(module) });
      expect(signer.identityPublicKey).toBe(vector.spark.identityPublicKey);
      expect(module.defaultExternalSigners.mock.calls[0]).toEqual([vector.mnemonic, null, 'mainnet', 1]);
    },
  );
});
