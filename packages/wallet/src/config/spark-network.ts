import { WalletError } from '../util/errors';
import type { SparkNetwork, WalletEnv } from './environment';
import { isRegtestAllowed } from './environment';

/**
 * What the device pins per Spark network. The network itself is not compiled in: it follows wallet-api
 * (`sparkNetwork` of `GET /v1/wallet/config`), which runs the Breez SDK in its sync service. Everything that depends
 * on the network reads it from this one table.
 */
export interface SparkNetworkParams {
  /** `Network` of the Breez SDK, for `defaultExternalSigners`. */
  readonly sdkNetwork: SparkNetwork;
  /**
   * Identity public key of the Spark service provider (SSP), pinned in the client: Lightning payments and leaf swaps
   * are transfers to the SSP, so the device signs such a transfer only when its receiver is exactly this key
   * (wallet-api docs/spark-spike.md, 6.1 and 6.2). Source: Breez SDK Spark 0.28.3,
   * `defaultConfig(network).sparkConfig.sspConfig.identityPublicKey` (read by running the SDK;
   * `spark-real-sdk.test.ts` compares both keys with the SDK installed in the test environment).
   */
  readonly sspIdentityPublicKey: string;
  /**
   * The signing operators of the network and their threshold, pinned in the client. The SDK's signer encrypts the
   * key shares of a claim, of a transfer and of a Lightning receive to the operator public keys the request names
   * and splits them with the threshold the request names; it checks neither. So the device answers such a request
   * only when its recipients and threshold are exactly these (`checkSparkOperatorRecipients`). Source: Breez SDK
   * Spark 0.28.3, `defaultConfig(network).sparkConfig` (`threshold`, `signingOperators`), read by running the SDK;
   * `spark-real-sdk.test.ts` compares the pins with the SDK installed in the test environment.
   */
  readonly operators: SparkOperatorSet;
  /** Human-readable part of a plain Spark address (`spark1…`, `sparkrt1…`). */
  readonly addressHrp: string;
  /** Human-readable part of a BOLT11 invoice without its amount (`lnbc…`, `lnbcrt…`). */
  readonly bolt11Hrp: string;
}

/** One signing operator of a Spark network. */
export interface SparkOperator {
  /** The operator's index in the SDK's configuration. */
  readonly id: number;
  /** The operator's FROST identifier: 32 bytes as 64 lower-case hex characters. */
  readonly identifier: string;
  /** The operator's identity public key, compressed, 66 lower-case hex characters. */
  readonly identityPublicKey: string;
}

/** The signing operators of a Spark network and the threshold their shares are split with. */
export interface SparkOperatorSet {
  readonly threshold: number;
  readonly operators: readonly SparkOperator[];
}

function operatorSet(threshold: number, operators: SparkOperator[]): SparkOperatorSet {
  return Object.freeze({ threshold, operators: Object.freeze(operators.map((operator) => Object.freeze(operator))) });
}

/**
 * The operators of SDK 0.28.3's `defaultConfig`: the same three, with threshold 2, for mainnet and for regtest (the
 * SDK's regtest is the public test network of the same operators).
 */
const SDK_OPERATORS: SparkOperatorSet = operatorSet(2, [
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
]);

export const SPARK_NETWORKS: Readonly<Record<SparkNetwork, SparkNetworkParams>> = Object.freeze({
  mainnet: Object.freeze({
    sdkNetwork: 'mainnet',
    sspIdentityPublicKey: '023e33e2920326f64ea31058d44777442d97d7d5cbfcf54e3060bc1695e5261c93',
    operators: SDK_OPERATORS,
    addressHrp: 'spark',
    bolt11Hrp: 'lnbc',
  }),
  regtest: Object.freeze({
    sdkNetwork: 'regtest',
    sspIdentityPublicKey: '022bf283544b16c0622daecb79422007d167eca6ce9f0c98c0c49833b1f7170bfe',
    operators: SDK_OPERATORS,
    addressHrp: 'sparkrt',
    bolt11Hrp: 'lnbcrt',
  }),
});

/** The network of a wallet-api that names none (a server before `sparkNetwork`), and of every option left out. */
export const DEFAULT_SPARK_NETWORK: SparkNetwork = 'mainnet';

export const SPARK_NETWORK_NAMES: readonly SparkNetwork[] = Object.freeze(['mainnet', 'regtest'] as const);

export function isSparkNetwork(value: unknown): value is SparkNetwork {
  return typeof value === 'string' && (SPARK_NETWORK_NAMES as readonly string[]).includes(value);
}

/** The environment of the app build, which decides whether Spark regtest is allowed (as for Bitcoin regtest). */
export interface SparkNetworkGate {
  /** Environment of the app build; required for `regtest`, which PRD never gets (see `isRegtestAllowed`). */
  env?: WalletEnv;
  /** Environments the app build enables regtest for; default `DEFAULT_REGTEST_ENVS` (DEV, STG, LOC). */
  regtestEnvs?: readonly WalletEnv[];
}

/**
 * A known Spark network: `undefined` is {@link DEFAULT_SPARK_NETWORK}, any other unknown value (also `null`, another
 * spelling or a network the device has no pins for) throws `invalid-network`. Says nothing about the environment.
 */
export function knownSparkNetwork(network: unknown): SparkNetwork {
  if (network === undefined) return DEFAULT_SPARK_NETWORK;
  if (!isSparkNetwork(network)) throw new WalletError('invalid-network', `Unknown Spark network: ${String(network)}`);
  return network;
}

/**
 * A known Spark network that the gate allows: `regtest` only in an enabled non-PRD environment, exactly as Bitcoin
 * regtest (`network-not-allowed` otherwise, also without an environment). A production build therefore never signs
 * for, derives an address of or pins the SSP of a test network, whatever a server answers.
 */
export function checkSparkNetwork(network: unknown, gate?: SparkNetworkGate): SparkNetwork {
  const known = knownSparkNetwork(network);
  if (known === 'regtest' && !isRegtestAllowed(gate?.env, gate?.regtestEnvs)) {
    throw new WalletError('network-not-allowed', `Spark regtest is not enabled in environment ${String(gate?.env)}`);
  }
  return known;
}

/**
 * The Spark network of wallet-api's `GET /v1/wallet/config`, checked for this build: pass the answer and the
 * environment, and give the result to `SparkDeviceSession` as `network`. A config without `sparkNetwork` (a
 * wallet-api that does not send it yet) is mainnet; an unknown value throws `invalid-network`, `regtest` where the
 * environment does not allow it `network-not-allowed`.
 */
export function sparkNetworkOf(config: { sparkNetwork?: unknown } | undefined, gate?: SparkNetworkGate): SparkNetwork {
  return checkSparkNetwork(config?.sparkNetwork, gate);
}

/** The network a plain Spark address names by its prefix (`spark1` mainnet, `sparkrt1` regtest); else `undefined`. */
export function sparkNetworkOfAddress(address: unknown): SparkNetwork | undefined {
  if (typeof address !== 'string') return undefined;
  const lower = address.toLowerCase();
  return SPARK_NETWORK_NAMES.find((network) => lower.startsWith(`${SPARK_NETWORKS[network].addressHrp}1`));
}
