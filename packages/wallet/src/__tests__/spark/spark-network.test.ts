/**
 * The Spark network of the device follows wallet-api (`sparkNetwork` of `GET /v1/wallet/config`): one table pins what
 * differs per network, regtest is refused in a production build exactly as Bitcoin regtest, and a session of one
 * network refuses destinations, packages and SSP identities of the other. Everything an app needs is imported through
 * the package root, as the published package is used.
 */
import { bech32m } from '@scure/base';
import type { WalletConfig, WalletSparkSignRequest } from '@dfx.swiss/core';
import { fixture } from '../spark-regtest-vectors';
import {
  checkSparkNetwork,
  checkSparkSend,
  decideSignRequest,
  decodeBolt11,
  decodeSparkAddress,
  DEFAULT_SPARK_NETWORK,
  encodeSparkAddress,
  isSparkNetwork,
  knownSparkNetwork,
  parseSparkDestination,
  SPARK_NETWORK_NAMES,
  SPARK_NETWORKS,
  SPARK_SSP_IDENTITY_PUBLIC_KEY,
  SparkDeviceSession,
  SparkDeviceSigner,
  SparkSendMismatchError,
  sparkNetworkOf,
  sparkNetworkOfAddress,
  WALLET_ENVS,
  WALLET_NETWORKS,
} from '../../index';
import type { SparkNetwork, SparkNetworkGate, SparkNetworkParams, WalletEnv } from '../../index';
import { bytesToHex, hexToBytes } from '../../util/bytes';
import { BOLT11_250K, BOLT11_EXAMPLE_PAYMENT_HASH, invoiceWithPrefix } from './bolt11-vectors';
import {
  FAKE_ACCOUNT_ID,
  fakeLoader,
  fakeModule,
  fakeSigners,
  fakeWalletApi,
  KAT,
  katKeys,
  OPERATOR_RECIPIENTS,
  withSignContext,
  transferLeaf,
} from './fake-signers';
import { refundJob, REFUSED, SEND_1, sendJob, startSession, swapSend } from './session-harness';
import { typedSends } from './typed-sends';

// These tests send to a destination the user typed (typed-sends.ts).
typedSends();

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const RECEIVER = fixture.vectors[1].spark;
const RECEIVER_KEY = Array.from(hexToBytes(RECEIVER.identityPublicKey));
const SSP_OF: Record<SparkNetwork, number[]> = {
  mainnet: Array.from(hexToBytes(SPARK_NETWORKS.mainnet.sspIdentityPublicKey)),
  regtest: Array.from(hexToBytes(SPARK_NETWORKS.regtest.sspIdentityPublicKey)),
};
/** The BOLT #11 example invoice of 250 000 sats with the regtest currency. */
const REGTEST_250K = invoiceWithPrefix('lnbcrt2500u');
const OTHER: Record<SparkNetwork, SparkNetwork> = { mainnet: 'regtest', regtest: 'mainnet' };
const ADDRESS: Record<SparkNetwork, string> = { mainnet: RECEIVER.address, regtest: RECEIVER.regtest.address };
const INVOICE: Record<SparkNetwork, string> = { mainnet: BOLT11_250K, regtest: REGTEST_250K };
const REQUEST_ID = '0b9d0b1c-6c1f-4d6e-9d1e-0c5c7b6a5f01';
/** An STG build that enables regtest itself: by default only LOC admits it (`DEFAULT_REGTEST_ENVS`). */
const GATE: SparkNetworkGate = { env: 'stg', regtestEnvs: ['stg'] };

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('SPARK_NETWORKS', () => {
  it('is the one frozen table of what the device pins per network', () => {
    // The operators of SDK 0.28.3's default configuration, written out: the same for both networks.
    const OPERATORS = {
      threshold: 2,
      operators: [
        {
          id: 0,
          identifier: '0000000000000000000000000000000000000000000000000000000000000001',
          identityPublicKey: '03dfbdff4b6332c220f8fa2ba8ed496c698ceada563fa01b67d9983bfc5c95e763',
        },
        {
          id: 1,
          identifier: '0000000000000000000000000000000000000000000000000000000000000002',
          identityPublicKey: '03e625e9768651c9be268e287245cc33f96a68ce9141b0b4769205db027ee8ed77',
        },
        {
          id: 2,
          identifier: '0000000000000000000000000000000000000000000000000000000000000003',
          identityPublicKey: '022eda13465a59205413086130a65dc0ed1b8f8e51937043161f8be0c369b1a410',
        },
      ],
    };
    const expected: Record<SparkNetwork, SparkNetworkParams> = {
      mainnet: {
        sdkNetwork: 'mainnet',
        sspIdentityPublicKey: '023e33e2920326f64ea31058d44777442d97d7d5cbfcf54e3060bc1695e5261c93',
        operators: OPERATORS,
        addressHrp: 'spark',
        bolt11Hrp: 'lnbc',
      },
      regtest: {
        sdkNetwork: 'regtest',
        sspIdentityPublicKey: '022bf283544b16c0622daecb79422007d167eca6ce9f0c98c0c49833b1f7170bfe',
        operators: OPERATORS,
        addressHrp: 'sparkrt',
        bolt11Hrp: 'lnbcrt',
      },
    };
    expect(SPARK_NETWORKS).toEqual(expected);
    expect(Object.isFrozen(SPARK_NETWORKS)).toBe(true);
    for (const network of SPARK_NETWORK_NAMES) expect(Object.isFrozen(SPARK_NETWORKS[network])).toBe(true);
    expect([...SPARK_NETWORK_NAMES]).toEqual(Object.keys(SPARK_NETWORKS));
    expect(Object.isFrozen(SPARK_NETWORK_NAMES)).toBe(true);
  });

  it('keeps mainnet as the default and as the network of every environment that is told nothing else', () => {
    expect(DEFAULT_SPARK_NETWORK).toBe('mainnet');
    expect(SPARK_SSP_IDENTITY_PUBLIC_KEY).toBe(SPARK_NETWORKS.mainnet.sspIdentityPublicKey);
    for (const env of WALLET_ENVS) expect(WALLET_NETWORKS[env].spark).toBe('mainnet');
  });

  it('pins two different SSP identities, both compressed public keys', () => {
    const keys = SPARK_NETWORK_NAMES.map((network) => SPARK_NETWORKS[network].sspIdentityPublicKey);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(key).toMatch(/^0[23][0-9a-f]{64}$/);
  });
});

describe('choosing the Spark network', () => {
  it.each([
    ['mainnet', true],
    ['regtest', true],
    ['testnet', false],
    ['signet', false],
    ['MAINNET', false],
    ['constructor', false],
    ['__proto__', false],
    ['', false],
    [undefined, false],
    [null, false],
    [0, false],
    [['regtest'], false],
  ])('knows %p: %p', (value, known) => {
    expect(isSparkNetwork(value)).toBe(known);
  });

  it('takes a missing network as mainnet and refuses every unknown value', () => {
    expect(knownSparkNetwork(undefined)).toBe('mainnet');
    expect(knownSparkNetwork('mainnet')).toBe('mainnet');
    expect(knownSparkNetwork('regtest')).toBe('regtest');
    for (const value of [null, '', 'testnet', 'Regtest', 'constructor', 1, {}, ['mainnet']]) {
      expect(codeOf(() => knownSparkNetwork(value))).toBe('invalid-network');
    }
  });

  const envs: [WalletEnv | undefined, boolean][] = [
    ['prd', false],
    ['dev', false],
    ['stg', false],
    ['loc', true],
    [undefined, false],
  ];

  it.each(envs)('allows regtest in environment %p: %p, as Bitcoin regtest', (env, allowed) => {
    expect(checkSparkNetwork('mainnet', { env })).toBe('mainnet');
    expect(checkSparkNetwork(undefined, { env })).toBe('mainnet');
    if (allowed) expect(checkSparkNetwork('regtest', { env })).toBe('regtest');
    else expect(codeOf(() => checkSparkNetwork('regtest', { env }))).toBe('network-not-allowed');
    expect(codeOf(() => checkSparkNetwork('signet', { env }))).toBe('invalid-network');
  });

  it('refuses regtest without a gate, in an environment the build does not list, and on PRD whatever is listed', () => {
    expect(codeOf(() => checkSparkNetwork('regtest'))).toBe('network-not-allowed');
    expect(codeOf(() => checkSparkNetwork('regtest', { env: 'stg', regtestEnvs: ['dev'] }))).toBe(
      'network-not-allowed',
    );
    expect(checkSparkNetwork('regtest', { env: 'dev', regtestEnvs: ['dev'] })).toBe('regtest');
    expect(codeOf(() => checkSparkNetwork('regtest', { env: 'prd', regtestEnvs: ['prd', 'dev'] }))).toBe(
      'network-not-allowed',
    );
  });

  it('reads the network of the config of wallet-api, absent on an older server', () => {
    const families = { bitcoin: true, spark: false, evm: false };
    const regtest: WalletConfig = { families, sparkNetwork: 'regtest' };
    const mainnet: WalletConfig = { families, sparkNetwork: 'mainnet' };
    const older: WalletConfig = { families };

    expect(sparkNetworkOf(regtest, { env: 'loc' })).toBe('regtest');
    expect(sparkNetworkOf(regtest, { env: 'dev', regtestEnvs: ['dev'] })).toBe('regtest');
    expect(codeOf(() => sparkNetworkOf(regtest, { env: 'dev' }))).toBe('network-not-allowed');
    expect(sparkNetworkOf(mainnet, { env: 'prd' })).toBe('mainnet');
    expect(sparkNetworkOf(older, { env: 'prd' })).toBe('mainnet');
    expect(sparkNetworkOf(older)).toBe('mainnet');
    expect(sparkNetworkOf(undefined)).toBe('mainnet');
    expect(codeOf(() => sparkNetworkOf(regtest, { env: 'prd' }))).toBe('network-not-allowed');
    expect(codeOf(() => sparkNetworkOf(regtest))).toBe('network-not-allowed');
    expect(codeOf(() => sparkNetworkOf({ sparkNetwork: 'testnet' }, { env: 'dev' }))).toBe('invalid-network');
    expect(codeOf(() => sparkNetworkOf({ sparkNetwork: null }, { env: 'dev' }))).toBe('invalid-network');
  });

  it('names the network of an address by its prefix', () => {
    expect(sparkNetworkOfAddress(RECEIVER.address)).toBe('mainnet');
    expect(sparkNetworkOfAddress(RECEIVER.address.toUpperCase())).toBe('mainnet');
    expect(sparkNetworkOfAddress(RECEIVER.regtest.address)).toBe('regtest');
    for (const other of ['sparkt1abc', 'sparkl1abc', 'sparkrt', 'spark', 'bc1qabc', '', 42, undefined, null]) {
      expect(sparkNetworkOfAddress(other)).toBeUndefined();
    }
  });
});

describe('Spark address per network', () => {
  it.each(fixture.vectors.map((vector) => [vector.name, vector.spark] as const))(
    'derives the known-answer regtest address of %s from the same identity key',
    (_name, spark) => {
      const publicKey = hexToBytes(spark.identityPublicKey);
      expect(encodeSparkAddress(publicKey, 'regtest')).toBe(spark.regtest.address);
      expect(spark.regtest.address).toMatch(/^sparkrt1[02-9ac-hj-np-z]{62}$/);
      expect(spark.regtest.address).toHaveLength(70);
      expect(bytesToHex(decodeSparkAddress(spark.regtest.address, 'regtest'))).toBe(spark.identityPublicKey);
      // Mainnet is what it was, with and without the argument.
      expect(encodeSparkAddress(publicKey)).toBe(spark.address);
      expect(encodeSparkAddress(publicKey, 'mainnet')).toBe(spark.address);
      expect(bytesToHex(decodeSparkAddress(spark.address, 'mainnet'))).toBe(spark.identityPublicKey);
      // The same payload under both prefixes.
      const payload = (address: string) => bech32m.decode(address as `${string}1${string}`, 1024).words;
      expect(payload(spark.regtest.address)).toEqual(payload(spark.address));
    },
  );

  it('refuses an address of the other network, and an unknown network', () => {
    expect(codeOf(() => decodeSparkAddress(RECEIVER.regtest.address))).toBe('invalid-spark-address');
    expect(codeOf(() => decodeSparkAddress(RECEIVER.regtest.address, 'mainnet'))).toBe('invalid-spark-address');
    expect(codeOf(() => decodeSparkAddress(RECEIVER.address, 'regtest'))).toBe('invalid-spark-address');
    const unknown = 'testnet' as SparkNetwork;
    expect(codeOf(() => decodeSparkAddress(RECEIVER.address, unknown))).toBe('invalid-network');
    expect(codeOf(() => encodeSparkAddress(hexToBytes(RECEIVER.identityPublicKey), unknown))).toBe('invalid-network');
  });

  it('leaves the address of the key ring on mainnet', () => {
    expect(katKeys().sparkIdentity().address).toBe(KAT.spark.address);
  });
});

describe('BOLT11 per network', () => {
  it('reads a regtest invoice only as regtest and a mainnet invoice only as mainnet', () => {
    expect(decodeBolt11(REGTEST_250K, 'regtest')).toEqual({
      invoice: REGTEST_250K,
      amountMsat: BigInt(250_000_000),
      paymentHash: BOLT11_EXAMPLE_PAYMENT_HASH,
      timestamp: 1496314658,
      expirySeconds: 3600,
    });
    expect(decodeBolt11(`LIGHTNING:${REGTEST_250K.toUpperCase()}`, 'regtest').invoice).toBe(REGTEST_250K);
    expect(decodeBolt11(invoiceWithPrefix('lnbcrt'), 'regtest')).toEqual({
      invoice: invoiceWithPrefix('lnbcrt'),
      paymentHash: BOLT11_EXAMPLE_PAYMENT_HASH,
      timestamp: 1496314658,
      expirySeconds: 3600,
    });
    expect(decodeBolt11(BOLT11_250K, 'mainnet').amountMsat).toBe(BigInt(250_000_000));

    expect(codeOf(() => decodeBolt11(REGTEST_250K))).toBe('invalid-bolt11');
    expect(codeOf(() => decodeBolt11(REGTEST_250K, 'mainnet'))).toBe('invalid-bolt11');
    expect(codeOf(() => decodeBolt11(BOLT11_250K, 'regtest'))).toBe('invalid-bolt11');
    expect(codeOf(() => decodeBolt11(BOLT11_250K, 'signet' as SparkNetwork))).toBe('invalid-network');
  });

  it.each([
    ['testnet', 'lntb10u'],
    ['signet', 'lntbs10u'],
    ['a regtest prefix with more letters', 'lnbcrtx10u'],
    ['a zero amount', 'lnbcrt0u'],
    ['a multiplier without amount', 'lnbcrtu'],
  ])('refuses %s on regtest', (_label, prefix) => {
    expect(codeOf(() => decodeBolt11(invoiceWithPrefix(prefix), 'regtest'))).toBe('invalid-bolt11');
  });

  it('names the network in the refusal', () => {
    expect(() => decodeBolt11(REGTEST_250K)).toThrow('Not a Bitcoin mainnet invoice');
    expect(() => decodeBolt11(BOLT11_250K, 'regtest')).toThrow('Not a Bitcoin regtest invoice');
  });
});

describe.each(SPARK_NETWORK_NAMES)('destinations and packages of a %s session', (network) => {
  const other = OTHER[network];

  function prepared(target: unknown, amountSat: number, feeSat: number, receiver: number[]) {
    return {
      status: 'prepared' as const,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      amountSat,
      feeSat,
      package: {
        type: 'transfer',
        prepareTransfer: {
          transferId: 't',
          receiverPublicKey: receiver,
          leaves: [],
          operatorRecipients: OPERATOR_RECIPIENTS,
          threshold: 2,
        },
        amountSat,
        feeSat,
        target,
      },
    };
  }

  function mismatchOf(run: () => unknown): string | undefined {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(SparkSendMismatchError);
      return (error as SparkSendMismatchError).mismatch;
    }
    return undefined;
  }

  it('reads the address and the invoice of its own network', () => {
    expect(parseSparkDestination(` ${ADDRESS[network].toUpperCase()} `, network)).toEqual({
      kind: 'spark',
      address: ADDRESS[network],
      identityPublicKey: RECEIVER.identityPublicKey,
    });
    expect(parseSparkDestination(`lightning:${INVOICE[network]}`, network)).toEqual({
      kind: 'bolt11',
      invoice: INVOICE[network],
      amountSats: 250_000,
    });
  });

  it('refuses the address and the invoice of the other network', () => {
    for (const text of [ADDRESS[other], INVOICE[other], `lightning:${INVOICE[other]}`]) {
      expect(codeOf(() => parseSparkDestination(text, network))).toBe('spark-destination-unsupported');
    }
  });

  it('signs a Spark send to the confirmed identity and a Lightning send to the SSP of its network', () => {
    const spark = {
      destination: parseSparkDestination(ADDRESS[network], network),
      amountSats: 1000,
      maxTotalSats: 1005,
    };
    const sparkRow = prepared({ type: 'spark', address: ADDRESS[network] }, 1000, 0, RECEIVER_KEY);
    expect(checkSparkSend(sparkRow, spark, { now: NOW, network }).receiverPublicKey).toEqual(RECEIVER_KEY);

    const lightning = { destination: parseSparkDestination(INVOICE[network], network), maxTotalSats: 250_012 };
    const lightningRow = prepared({ type: 'lightning', bolt11: INVOICE[network] }, 250_000, 12, SSP_OF[network]);
    expect(checkSparkSend(lightningRow, lightning, { now: NOW, network }).receiverPublicKey).toEqual(SSP_OF[network]);
  });

  it('refuses a Lightning package that pays the SSP of the other network', () => {
    const lightning = { destination: parseSparkDestination(INVOICE[network], network), maxTotalSats: 250_012 };
    const row = prepared({ type: 'lightning', bolt11: INVOICE[network] }, 250_000, 12, SSP_OF[other]);
    expect(mismatchOf(() => checkSparkSend(row, lightning, { now: NOW, network }))).toBe('receiver');
    // Only an explicit key of the caller replaces the pinned one.
    const options = { now: NOW, network, sspIdentityPublicKey: SPARK_NETWORKS[other].sspIdentityPublicKey };
    expect(checkSparkSend(row, lightning, options).receiverPublicKey).toEqual(SSP_OF[other]);
  });

  it('refuses a package for a destination of the other network, although everything else matches', () => {
    const spark = { destination: parseSparkDestination(ADDRESS[other], other), amountSats: 1000, maxTotalSats: 1005 };
    const sparkRow = prepared({ type: 'spark', address: ADDRESS[other] }, 1000, 0, RECEIVER_KEY);
    expect(checkSparkSend(sparkRow, spark, { now: NOW, network: other }).transferId).toBe('t');
    expect(mismatchOf(() => checkSparkSend(sparkRow, spark, { now: NOW, network }))).toBe('network');

    const lightning = { destination: parseSparkDestination(INVOICE[other], other), maxTotalSats: 250_012 };
    const lightningRow = prepared({ type: 'lightning', bolt11: INVOICE[other] }, 250_000, 12, SSP_OF[network]);
    expect(mismatchOf(() => checkSparkSend(lightningRow, lightning, { now: NOW, network }))).toBe('network');
  });

  it('refuses a target of the other network for a destination of its own', () => {
    const spark = {
      destination: parseSparkDestination(ADDRESS[network], network),
      amountSats: 1000,
      maxTotalSats: 1005,
    };
    const row = prepared({ type: 'spark', address: ADDRESS[other] }, 1000, 0, RECEIVER_KEY);
    expect(mismatchOf(() => checkSparkSend(row, spark, { now: NOW, network }))).toBe('target');
  });

  it('signs a leaf swap only with the SSP of its network', () => {
    // A leaf swap is signed inside a send the user confirmed, and nowhere else.
    const context = { receives: new Map(), sends: new Set(['s-1']), confirmedSend: () => true, network };
    const swap = (receiver: number[]) =>
      decideSignRequest(
        {
          job: 'send',
          jobRef: 's-1',
          signer: 'spark',
          method: 'prepareTransfer',
          args: [
            { transferId: 't', receiverPublicKey: receiver, operatorRecipients: OPERATOR_RECIPIENTS, threshold: 2 },
          ],
        },
        context,
      );
    expect(swap(SSP_OF[network])).toEqual({ allow: true });
    expect(swap(SSP_OF[other])).toEqual({ allow: false, code: 'policy', reason: 'receiver-not-ssp' });
    expect(swap(RECEIVER_KEY)).toEqual({ allow: false, code: 'policy', reason: 'receiver-not-ssp' });
  });
});

describe('sign policy and send check without a usable network', () => {
  const swap = {
    transferId: 't',
    receiverPublicKey: SSP_OF.mainnet,
    operatorRecipients: OPERATOR_RECIPIENTS,
    threshold: 2,
  };
  const request = { job: 'send', jobRef: 's-1', signer: 'spark', method: 'prepareTransfer', args: [swap] };
  const sends = { sends: new Set(['s-1']), confirmedSend: () => true };

  it('pins the mainnet SSP when the context names no network', () => {
    expect(decideSignRequest(request, { receives: new Map(), ...sends })).toEqual({ allow: true });
  });

  it('signs no leaf swap for a network it has no SSP for', () => {
    const context = { receives: new Map(), ...sends, network: 'signet' as SparkNetwork };
    expect(decideSignRequest(request, context)).toEqual({ allow: false, code: 'policy', reason: 'receiver-not-ssp' });
    const noReceiver = { ...request, args: [{ transferId: 't', receiverPublicKey: [] }] };
    expect(decideSignRequest(noReceiver, context)).toMatchObject({ allow: false });
  });

  it('refuses to check a send or read a destination for an unknown network', () => {
    const confirmation = { destination: parseSparkDestination(RECEIVER.address), amountSats: 1, maxTotalSats: 1 };
    const row = { status: 'prepared' as const, expiresAt: null, amountSat: 1, feeSat: 0, package: null };
    expect(codeOf(() => checkSparkSend(row, confirmation, { network: 'signet' as SparkNetwork }))).toBe(
      'invalid-network',
    );
    expect(codeOf(() => parseSparkDestination(RECEIVER.address, 'signet' as SparkNetwork))).toBe('invalid-network');
  });
});

describe('SparkDeviceSigner on a network', () => {
  it.each([
    ['mainnet when it is given none', {}, 'mainnet'],
    ['mainnet', { network: 'mainnet' as const }, 'mainnet'],
    ['mainnet on PRD', { network: 'mainnet' as const, env: 'prd' as const }, 'mainnet'],
    ['regtest on STG', { network: 'regtest' as const, ...GATE }, 'regtest'],
    ['regtest on LOC', { network: 'regtest' as const, env: 'loc' as const }, 'regtest'],
  ])('creates the SDK signers for %s', async (_label, options, network) => {
    const signers = fakeSigners();
    const module = fakeModule(signers);
    const keys = katKeys();

    const signer = await SparkDeviceSigner.open({ enabled: true, keys, loader: fakeLoader(module), ...options });

    expect(module.defaultExternalSigners).toHaveBeenCalledWith(keys.mnemonic(), null, network, 1);
    expect(signer.network).toBe(network);
    // The identity is the same on every network.
    expect(signer.identityPublicKey).toBe(KAT.spark.identityPublicKey);
    signer.close();
  });

  it.each([
    ['regtest on PRD', { network: 'regtest' as const, env: 'prd' as const }, 'network-not-allowed'],
    ['regtest without an environment', { network: 'regtest' as const }, 'network-not-allowed'],
    ['regtest on DEV by default', { network: 'regtest' as const, env: 'dev' as const }, 'network-not-allowed'],
    [
      'regtest in an environment the build does not enable',
      { network: 'regtest' as const, env: 'stg' as const, regtestEnvs: ['dev'] as WalletEnv[] },
      'network-not-allowed',
    ],
    ['an unknown network', { network: 'signet' as SparkNetwork, env: 'stg' as const }, 'invalid-network'],
  ])('refuses %s before the SDK is loaded or the mnemonic is read', async (_label, options, code) => {
    const loader = fakeLoader();
    const keys = katKeys();
    const mnemonic = jest.spyOn(keys, 'mnemonic');
    const identity = jest.spyOn(keys, 'sparkIdentity');

    await expect(SparkDeviceSigner.open({ enabled: true, keys, loader, ...options })).rejects.toMatchObject({ code });

    expect(loader.load).not.toHaveBeenCalled();
    expect(mnemonic).not.toHaveBeenCalled();
    expect(identity).not.toHaveBeenCalled();
  });

  it('reports the switch first: a disabled signer with a refused network is spark-disabled', async () => {
    const open = SparkDeviceSigner.open({ keys: katKeys(), loader: fakeLoader(), network: 'regtest', env: 'prd' });
    await expect(open).rejects.toMatchObject({ code: 'spark-disabled' });
  });
});

describe('SparkDeviceSession on a network', () => {
  type Deferred<T> = { promise: Promise<T>; resolve(value: T): void };

  function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((ok) => (resolve = ok));
    return { promise, resolve };
  }

  async function flush(): Promise<void> {
    for (let i = 0; i < 10; i++) await jest.advanceTimersByTimeAsync(0);
  }

  async function start(network: SparkNetwork | undefined, gate: SparkNetworkGate = GATE) {
    const api = fakeWalletApi();
    const signers = fakeSigners();
    const module = fakeModule(signers);
    const waiting: Deferred<{ requests: WalletSparkSignRequest[] }>[] = [];
    api.sparkSignRequests.mockImplementation(() => {
      const next = deferred<{ requests: WalletSparkSignRequest[] }>();
      waiting.push(next);
      return next.promise;
    });
    const session = new SparkDeviceSession({
      enabled: true,
      api,
      loader: fakeLoader(module),
      environment: { visible: () => true, online: () => true, subscribe: () => () => undefined },
      token: 'tok',
      accountId: FAKE_ACCOUNT_ID,
      ...(network === undefined ? {} : { network }),
      ...gate,
    });
    const keys = katKeys();
    await session.connect(keys);
    await flush();
    const respond = async (requests: WalletSparkSignRequest[]) => {
      await flush();
      (waiting.shift() as Deferred<{ requests: WalletSparkSignRequest[] }>).resolve({ requests });
      await flush();
    };
    return { api, signers, module, session, keys, respond };
  }

  function sendRow(network: SparkNetwork, status: string, target: unknown, receiver: number[], amountSat = 1000) {
    const ready = status === 'prepared';
    // A Lightning payment has a fee; a send to a Spark address has none.
    const feeSat = (target as { type?: unknown } | null)?.type === 'spark' ? 0 : 5;
    const pkg = {
      type: 'transfer',
      prepareTransfer: {
        transferId: 't',
        receiverPublicKey: receiver,
        leaves: [],
        operatorRecipients: OPERATOR_RECIPIENTS,
        threshold: 2,
      },
      amountSat,
      feeSat,
      target,
    };
    // The destination as wallet-api stores it: the invoice of a Lightning payment, the address of a Spark send.
    const lightning = (target as { type?: unknown; bolt11?: string } | null)?.type === 'lightning';
    return withSignContext({
      id: 's-1',
      destination: lightning ? (target as { bolt11: string }).bolt11.toLowerCase() : ADDRESS[network],
      amountSats: amountSat,
      clientRequestId: REQUEST_ID,
      status,
      package: ready ? pkg : null,
      amountSat: ready ? amountSat : null,
      feeSat: ready ? feeSat : null,
      target: ready ? target : null,
      paymentId: null,
      errorCode: null,
      createdAt: new Date(NOW).toISOString(),
      preparedAt: null,
      signedAt: null,
      publishedAt: null,
      expiresAt: ready ? new Date(NOW + 60_000).toISOString() : null,
      updatedAt: new Date(NOW).toISOString(),
    });
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    ['regtest on PRD', { network: 'regtest' as const, env: 'prd' as const }, 'network-not-allowed'],
    ['regtest without an environment', { network: 'regtest' as const }, 'network-not-allowed'],
    [
      'regtest on PRD although the build lists it',
      { network: 'regtest' as const, env: 'prd' as const, regtestEnvs: ['prd'] as WalletEnv[] },
      'network-not-allowed',
    ],
    ['an unknown network', { network: 'testnet' as SparkNetwork, env: 'stg' as const }, 'invalid-network'],
    ['no network at all (null)', { network: null as unknown as SparkNetwork, env: 'stg' as const }, 'invalid-network'],
  ])('cannot be created for %s, switched on or off', (_label, options, code) => {
    for (const enabled of [true, false]) {
      const api = fakeWalletApi();
      const loader = fakeLoader();
      expect(
        codeOf(
          () =>
            new SparkDeviceSession({
              enabled,
              api,
              loader,
              ...options,
            }),
        ),
      ).toBe(code);
      expect(loader.load).not.toHaveBeenCalled();
      expect(api.sparkStartSession).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['mainnet when it is given none', undefined, {}, 'mainnet'],
    ['mainnet on PRD', 'mainnet' as const, { env: 'prd' as const }, 'mainnet'],
    ['regtest on STG', 'regtest' as const, GATE, 'regtest'],
    ['regtest on LOC', 'regtest' as const, { env: 'loc' as const }, 'regtest'],
  ])('runs on %s and opens the SDK signers of that network', async (_label, network, gate, expected) => {
    const { api, module, session, keys } = await start(network, gate);

    expect(session.network).toBe(expected);
    expect(session.sessionState.status).toBe('running');
    expect(module.defaultExternalSigners).toHaveBeenCalledWith(keys.mnemonic(), null, expected, 1);
    // The identity announced to wallet-api does not depend on the network.
    expect(api.sparkStartSession).toHaveBeenCalledWith(
      expect.objectContaining({ identityPublicKey: KAT.spark.identityPublicKey }),
      'tok',
    );
    // The identity proof is the same on every network: the key and the message do not name one.
    expect(api.sparkIdentityChallenge).toHaveBeenCalledWith(
      { identityPublicKey: KAT.spark.identityPublicKey, purpose: 'session' },
      'tok',
    );
    await session.disconnect();
  });

  it.each(SPARK_NETWORK_NAMES)(
    'on %s refuses a destination of the other network before anything is created',
    async (network) => {
      const { api, session } = await start(network);
      const confirm = jest.fn(() => true);

      for (const destination of [ADDRESS[OTHER[network]], INVOICE[OTHER[network]]]) {
        const request = { destination, amountSats: 1000, maxTotalSats: 300_000 };
        await expect(session.send(request, confirm)).rejects.toMatchObject({ code: 'spark-destination-unsupported' });
      }
      expect(api.sparkCreateSend).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      await session.disconnect();
    },
  );

  it.each(SPARK_NETWORK_NAMES)('on %s sends to an address of its network and signs the transfer', async (network) => {
    const { api, signers, session } = await start(network);
    const target = { type: 'spark', address: ADDRESS[network] };
    api.sparkCreateSend.mockResolvedValue(sendRow(network, 'prepared', target, RECEIVER_KEY));
    api.sparkSignSend.mockResolvedValue(sendRow(network, 'published', target, RECEIVER_KEY));

    const request = {
      destination: ADDRESS[network],
      amountSats: 1000,
      maxTotalSats: 1005,
      clientRequestId: REQUEST_ID,
    };
    await expect(session.send(request, () => true)).resolves.toMatchObject({ outcome: 'published' });

    expect(api.sparkCreateSend).toHaveBeenCalledWith(
      expect.objectContaining({ destination: ADDRESS[network], amountSats: 1000 }),
      'tok',
    );
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    await session.disconnect();
  });

  it.each(SPARK_NETWORK_NAMES)(
    'on %s signs nothing for a Lightning package that pays the SSP of the other network',
    async (network) => {
      const { api, signers, session } = await start(network);
      const target = { type: 'lightning', bolt11: INVOICE[network] };
      api.sparkCreateSend.mockResolvedValue(sendRow(network, 'prepared', target, SSP_OF[OTHER[network]], 250_000));
      const confirm = jest.fn(() => true);

      const request = { destination: INVOICE[network], maxTotalSats: 250_005, clientRequestId: REQUEST_ID };
      const failure = await session.send(request, confirm).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(SparkSendMismatchError);
      expect((failure as SparkSendMismatchError).mismatch).toBe('receiver');
      expect(confirm).not.toHaveBeenCalled();
      expect(signers.sparkSigner.prepareTransfer).not.toHaveBeenCalled();
      expect(api.sparkRefuseSend).toHaveBeenCalledWith('s-1', { code: 'policy' }, 'tok');
      await session.disconnect();
    },
  );

  it.each(SPARK_NETWORK_NAMES)('on %s pays a Lightning invoice through the SSP of its network', async (network) => {
    const { api, signers, session } = await start(network);
    const target = { type: 'lightning', bolt11: INVOICE[network] };
    api.sparkCreateSend.mockResolvedValue(sendRow(network, 'prepared', target, SSP_OF[network], 250_000));
    api.sparkSignSend.mockResolvedValue(sendRow(network, 'published', target, SSP_OF[network], 250_000));

    const request = { destination: INVOICE[network], maxTotalSats: 250_005, clientRequestId: REQUEST_ID };
    await expect(session.send(request, () => true)).resolves.toMatchObject({ outcome: 'published' });
    expect(signers.sparkSigner.prepareTransfer).toHaveBeenCalledWith(
      expect.objectContaining({ receiverPublicKey: SSP_OF[network] }),
    );
    await session.disconnect();
  });

  it.each(SPARK_NETWORK_NAMES)('on %s signs a leaf swap only with the SSP of its network', async (network) => {
    // A leaf swap is signed inside a send the user confirmed with it: a send to an address of the session's network.
    const harness = await startSession({ session: { network, ...GATE } });
    const address = network === 'mainnet' ? RECEIVER.address : RECEIVER.regtest.address;
    await harness.openSwap(swapSend({ ...SEND_1, address }, 1000));
    expect(harness.api.sparkConfirmSend).toHaveBeenCalledTimes(1);

    const swap = (receiverPublicKey: number[]) =>
      harness.transfer(sendJob('s-1'), [transferLeaf('leaf-w')], { transferId: 'a', receiverPublicKey });
    expect(await swap(SSP_OF[OTHER[network]])).toBe(REFUSED);
    expect(await swap(SSP_OF[network])).toBe('signed');
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenCalledTimes(1);
    expect(harness.signers.sparkSigner.prepareTransfer).toHaveBeenLastCalledWith(
      expect.objectContaining({ transferId: 'a' }),
    );
    // The refunds of the swap pay that SSP: the device signs their hash, and none of a refund to the other one.
    const refundTo = (receiver: string) => harness.frost(sendJob('s-1'), refundJob('swap', 'leaf-w', { receiver }));
    expect(await refundTo(SPARK_NETWORKS[OTHER[network]].sspIdentityPublicKey)).toBe(REFUSED);
    expect(await refundTo(SPARK_NETWORKS[network].sspIdentityPublicKey)).toBe('signed');
    await harness.session.disconnect();
  });
});
