/**
 * A local Spark network (a full-stack test with operators and an SSP of its own): wallet-api of a local run names the
 * SSP of that network, and only a local build on regtest takes it. Everywhere else the pinned SSP stands and a server
 * that names one is refused. Everything an app needs is imported through the package root.
 */
import type { WalletConfig } from '@dfx.swiss/core';
import fixture from '../fixtures/derivation-v1.json';
import {
  checkSparkLocalSsp,
  SPARK_LOCAL_SSP_ENV,
  SPARK_NETWORKS,
  SparkDeviceSession,
  sparkLocalSspOf,
  WALLET_ENVS,
} from '../../index';
import type { SparkNetwork, WalletEnv } from '../../index';
import { hexToBytes } from '../../util/bytes';
import { FAKE_ACCOUNT_ID, fakeLoader, fakeWalletApi, OTHER_IDENTITY, transferLeaf } from './fake-signers';
import { refundJob, REFUSED, SEND_1, sendJob, startSession, swapSend } from './session-harness';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
/** The SSP of the local network: any valid key that is none of the pinned ones. */
const LOCAL_SSP = OTHER_IDENTITY;
const DEPLOYED = WALLET_ENVS.filter((env) => env !== 'loc');

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('the SSP of a local Spark network', () => {
  it('is taken in the local environment only', () => {
    expect(SPARK_LOCAL_SSP_ENV).toBe('loc');
    expect(LOCAL_SSP).not.toBe(SPARK_NETWORKS.regtest.sspIdentityPublicKey);
    expect(LOCAL_SSP).not.toBe(SPARK_NETWORKS.mainnet.sspIdentityPublicKey);
  });

  it('is absent without a key, in every environment and on both networks', () => {
    for (const env of [...WALLET_ENVS, undefined]) {
      for (const network of ['mainnet', 'regtest'] as SparkNetwork[]) {
        expect(checkSparkLocalSsp(undefined, network, { env })).toBeUndefined();
        expect(sparkLocalSspOf({ sparkNetwork: network }, { env })).toBeUndefined();
      }
      expect(sparkLocalSspOf(undefined, { env })).toBeUndefined();
      expect(sparkLocalSspOf({}, { env })).toBeUndefined();
    }
  });

  it('is accepted on regtest in a local build', () => {
    expect(checkSparkLocalSsp(LOCAL_SSP, 'regtest', { env: 'loc' })).toBe(LOCAL_SSP);
    const config: WalletConfig = {
      families: { bitcoin: true, spark: true, evm: false },
      sparkNetwork: 'regtest',
      sparkLocalSsp: { identityPublicKey: LOCAL_SSP },
    };
    expect(sparkLocalSspOf(config, { env: 'loc' })).toBe(LOCAL_SSP);
  });

  it.each(DEPLOYED)('is refused in a %s build, whatever the server answers', (env: WalletEnv) => {
    for (const network of ['mainnet', 'regtest'] as SparkNetwork[]) {
      expect(codeOf(() => checkSparkLocalSsp(LOCAL_SSP, network, { env }))).toBe('network-not-allowed');
    }
    const config = {
      sparkNetwork: env === 'prd' ? 'mainnet' : 'regtest',
      sparkLocalSsp: { identityPublicKey: LOCAL_SSP },
    };
    expect(codeOf(() => sparkLocalSspOf(config, { env }))).toBe('network-not-allowed');
    // Also the pinned key itself is not taken from a server there: the field alone is refused.
    const pinned = { ...config, sparkLocalSsp: { identityPublicKey: SPARK_NETWORKS.regtest.sspIdentityPublicKey } };
    expect(codeOf(() => sparkLocalSspOf(pinned, { env }))).toBe('network-not-allowed');
  });

  it('is refused on mainnet, without an environment, and where the build does not allow regtest', () => {
    expect(codeOf(() => checkSparkLocalSsp(LOCAL_SSP, 'mainnet', { env: 'loc' }))).toBe('network-not-allowed');
    expect(codeOf(() => checkSparkLocalSsp(LOCAL_SSP, 'regtest'))).toBe('network-not-allowed');
    expect(codeOf(() => checkSparkLocalSsp(LOCAL_SSP, 'regtest', {}))).toBe('network-not-allowed');
    const config = { sparkLocalSsp: { identityPublicKey: LOCAL_SSP } };
    expect(codeOf(() => sparkLocalSspOf(config, { env: 'loc' }))).toBe('network-not-allowed'); // no network: mainnet
    const regtest = { ...config, sparkNetwork: 'regtest' };
    expect(codeOf(() => sparkLocalSspOf(regtest, { env: 'loc', regtestEnvs: ['dev'] }))).toBe('network-not-allowed');
    expect(codeOf(() => sparkLocalSspOf({ ...config, sparkNetwork: 'signet' }, { env: 'loc' }))).toBe(
      'invalid-network',
    );
  });

  it.each([
    ['null', null],
    ['a number', 7],
    ['an uncompressed key', `04${'ab'.repeat(64)}`],
    ['a key in upper case', LOCAL_SSP.toUpperCase()],
    ['a key that is too short', LOCAL_SSP.slice(2)],
    ['text that is no key', 'ssp'],
  ])('refuses %s as the key', (_label, key) => {
    expect(codeOf(() => checkSparkLocalSsp(key, 'regtest', { env: 'loc' }))).toBe('invalid-network');
  });

  it.each([
    ['no object', 'ssp'],
    ['null', null],
    ['an object without the key', {}],
    ['an object with a malformed key', { identityPublicKey: 'ssp' }],
  ])('refuses a config field that is %s', (_label, field) => {
    const config = { sparkNetwork: 'regtest', sparkLocalSsp: field };
    expect(codeOf(() => sparkLocalSspOf(config, { env: 'loc' }))).toBe('invalid-network');
  });
});

describe('SparkDeviceSession on a local Spark network', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  /**
   * A session on the local network whose user confirmed a send to a regtest address together with its leaf swap: a
   * leaf swap needs that confirmation.
   */
  async function confirmedSend(localSspIdentityPublicKey: string | undefined) {
    const harness = await startSession({ session: { network: 'regtest', env: 'loc', localSspIdentityPublicKey } });
    const send = { ...SEND_1, address: fixture.vectors[1].spark.regtest.address };
    await harness.openSwap(swapSend(send, 1000));
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(1);
    const swap = (receiver: string) =>
      harness.transfer(sendJob('s-1'), [transferLeaf('leaf-w')], {
        receiverPublicKey: Array.from(hexToBytes(receiver)),
      });
    /** Whether the device signs the hash of the refund of the swapped leaf that pays `receiver`. */
    const refundTo = (receiver: string) => harness.frost(sendJob('s-1'), refundJob('swap', 'leaf-w', { receiver }));
    return { harness, swap, refundTo };
  }

  it('signs a leaf swap only to the SSP of the local network, no longer to the pinned one', async () => {
    const { harness, swap, refundTo } = await confirmedSend(LOCAL_SSP);
    expect(await swap(SPARK_NETWORKS.regtest.sspIdentityPublicKey)).toBe(REFUSED);
    expect(await swap(SPARK_NETWORKS.mainnet.sspIdentityPublicKey)).toBe(REFUSED);
    expect(await swap(LOCAL_SSP)).toBe('signed');
    // The refunds of that swap pay the local SSP: the device signs their hash, and not one of a refund to the pinned.
    expect(await refundTo(SPARK_NETWORKS.regtest.sspIdentityPublicKey)).toBe(REFUSED);
    expect(await refundTo(LOCAL_SSP)).toBe('signed');
    await harness.session.disconnect();
  });

  it('keeps the pinned SSP of regtest without a local one', async () => {
    const { harness, swap, refundTo } = await confirmedSend(undefined);
    expect(await swap(LOCAL_SSP)).toBe(REFUSED);
    expect(await swap(SPARK_NETWORKS.regtest.sspIdentityPublicKey)).toBe('signed');
    expect(await refundTo(LOCAL_SSP)).toBe(REFUSED);
    expect(await refundTo(SPARK_NETWORKS.regtest.sspIdentityPublicKey)).toBe('signed');
    await harness.session.disconnect();
  });

  it.each([
    ['in a DEV build', { network: 'regtest', env: 'dev' }, 'network-not-allowed'],
    ['in a STG build', { network: 'regtest', env: 'stg' }, 'network-not-allowed'],
    ['in a PRD build', { network: 'mainnet', env: 'prd' }, 'network-not-allowed'],
    ['on mainnet in a local build', { network: 'mainnet', env: 'loc' }, 'network-not-allowed'],
    ['without a network in a local build', { env: 'loc' }, 'network-not-allowed'],
  ] as const)('does not start with a local SSP %s', (_label, options, code) => {
    const construct = (localSspIdentityPublicKey: unknown) =>
      new SparkDeviceSession({
        enabled: true,
        api: fakeWalletApi(),
        loader: fakeLoader(),
        accountId: FAKE_ACCOUNT_ID,
        ...options,
        localSspIdentityPublicKey: localSspIdentityPublicKey as string,
      });
    expect(codeOf(() => construct(LOCAL_SSP))).toBe(code);
    expect(codeOf(() => construct(undefined))).toBeUndefined();
  });

  it('does not start with a malformed local SSP', () => {
    const construct = () =>
      new SparkDeviceSession({
        enabled: true,
        api: fakeWalletApi(),
        loader: fakeLoader(),
        accountId: FAKE_ACCOUNT_ID,
        network: 'regtest',
        env: 'loc',
        localSspIdentityPublicKey: 'ssp',
      });
    expect(codeOf(construct)).toBe('invalid-network');
  });
});
