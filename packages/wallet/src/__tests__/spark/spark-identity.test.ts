import fixture from '../fixtures/derivation-v1.json';
import walletPackage from '../../../package.json';
import { KeyRing } from '../../derivation/keyring';
import { SparkSdk } from '../../spark/spark-sdk';
import { bytesToHex } from '../../util/bytes';
import { WalletError } from '../../util/errors';
import { fakeInstance, fakeLoader, fakeModule } from './fake-breez';

const SDK = '@breeztech/breez-sdk-spark';

describe('Spark identity known-answer vectors', () => {
  it('pins the Breez SDK version the vectors were generated with', () => {
    // The account-1 identity below was proven against this exact SDK release (scripts/kat/generate.mjs).
    const generatedWith = (fixture.provenance.libraries as Record<string, string>)[SDK];
    expect(generatedWith).toBe('0.27.2');
    expect((walletPackage.dependencies as Record<string, string>)[SDK]).toBe(generatedWith);
  });

  it.each(fixture.vectors.map((vector) => [vector.name, vector] as const))(
    'connects %s only with its account-1 identity',
    async (_name, vector) => {
      const keys = KeyRing.fromMnemonic(vector.mnemonic, { bitcoinNetwork: 'mainnet' });
      expect(keys.sparkIdentity().path).toBe("m/8797555'/1'/0'");
      expect(bytesToHex(keys.sparkIdentity().publicKey)).toBe(vector.spark.identityPublicKey);
      expect(keys.sparkIdentity().address).toBe(vector.spark.address);

      const module = fakeModule(fakeInstance(vector.spark.identityPublicKey));
      const sdk = await SparkSdk.connect({ enabled: true, loader: fakeLoader(module), apiKey: 'k', keys });
      expect(sdk.identityPublicKey).toBe(vector.spark.identityPublicKey);
      expect(module.connect.mock.calls[0][0].seed).toEqual({ type: 'mnemonic', mnemonic: vector.mnemonic });
    },
  );

  it('refuses the identity of another wallet (e.g. an SDK that picked another account)', async () => {
    const [ours, other] = fixture.vectors;
    const keys = KeyRing.fromMnemonic(ours.mnemonic, { bitcoinNetwork: 'mainnet' });
    const instance = fakeInstance(other.spark.identityPublicKey);
    const error = await SparkSdk.connect({
      enabled: true,
      loader: fakeLoader(fakeModule(instance)),
      apiKey: 'k',
      keys,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WalletError);
    expect((error as WalletError).code).toBe('spark-identity-mismatch');
    expect(instance.disconnect).toHaveBeenCalled();
  });
});
