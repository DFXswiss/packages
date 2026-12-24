/**
 * The Spark API of the package root carries no dead code: no local-network options or helpers (the session pins the
 * SSP and the operators of its network, and no server can name others), no error that is never thrown, and no helper
 * nothing calls.
 */
import * as wallet from '../../index';
import { SparkDeviceSession } from '../../index';
import { fakeLoader, fakeWalletApi } from './fake-signers';

describe('the Spark API of the package root', () => {
  it.each([
    'SPARK_LOCAL_SSP_ENV',
    'checkSparkLocalSsp',
    'sparkLocalSspOf',
    'checkSparkLocalOperators',
    'sparkLocalOperatorsOf',
    'SPARK_MAX_OPERATORS',
    'SparkSendTooLargeError',
    'sparkLnurlDirectRequired',
  ])('exports no %s', (name) => {
    expect(Object.keys(wallet)).not.toContain(name);
  });

  it('takes no SSP or operators of a server: a session on regtest in a local build pins those of regtest', () => {
    const session = new SparkDeviceSession({
      enabled: true,
      api: fakeWalletApi(),
      loader: fakeLoader(),
      network: 'regtest',
      env: 'loc',
      ...({ localSspIdentityPublicKey: 'not a key', localOperators: { threshold: 0, operators: [] } } as object),
    });
    // Options that are no longer read: the session neither checks nor uses them.
    expect(session.network).toBe('regtest');
  });
});
