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

/**
 * The only environment in which a build takes the SSP of a Spark network from wallet-api: a local run (`loc`), where
 * a full-stack test runs operators and an SSP of its own. Everywhere else the pin of {@link SPARK_NETWORKS} stands and
 * a server that names an SSP is refused.
 */
export const SPARK_LOCAL_SSP_ENV: WalletEnv = 'loc';

const COMPRESSED_PUBLIC_KEY = /^0[23][0-9a-f]{64}$/;

/**
 * The SSP identity of a local Spark network, checked for this build: `undefined` without one (the pin of the network
 * applies). A key is accepted only when the build's environment is `loc` and the network is `regtest`; in every other
 * environment, on mainnet, and without an environment it throws `network-not-allowed`, and anything but a compressed
 * public key in lower-case hex throws `invalid-network`. So no server can move the SSP a DEV, STG or PRD build signs
 * Lightning transfers to.
 */
export function checkSparkLocalSsp(
  identityPublicKey: unknown,
  network: SparkNetwork,
  gate?: SparkNetworkGate,
): string | undefined {
  if (identityPublicKey === undefined) return undefined;
  if (gate?.env !== SPARK_LOCAL_SSP_ENV || network !== 'regtest') {
    throw new WalletError(
      'network-not-allowed',
      `An SSP named by the server is accepted only on regtest in environment ${SPARK_LOCAL_SSP_ENV}`,
    );
  }
  if (typeof identityPublicKey !== 'string' || !COMPRESSED_PUBLIC_KEY.test(identityPublicKey)) {
    throw new WalletError('invalid-network', 'The SSP identity is no compressed public key in lower-case hex');
  }
  return identityPublicKey;
}

const OPERATOR_IDENTIFIER = /^[0-9a-f]{64}$/;
/** More operators than this are no Spark network a device signs for. */
export const SPARK_MAX_OPERATORS = 16;

function invalidOperators(): WalletError {
  return new WalletError('invalid-network', 'The operators of the local Spark network are malformed');
}

/**
 * The signing operators of a local Spark network, checked for this build: `undefined` without them (the pin of the
 * network applies). A local network runs operators of its own, whose keys exist only in that run, so they cannot be
 * pinned in the client and can only come from the server, exactly as its SSP ({@link checkSparkLocalSsp}). They are
 * therefore accepted under the same condition and no other: the build's environment is `loc` and the network is
 * `regtest`. In every other environment, on mainnet, and without an environment a named operator set throws
 * `network-not-allowed`, so no server can move the keys a DEV, STG or PRD build encrypts key shares to. A set that
 * is malformed throws `invalid-network`: a threshold that is no whole number from 1 to the number of operators, no
 * operator or more than {@link SPARK_MAX_OPERATORS}, an id that is no whole number from 0, an identifier that is not
 * 64 lower-case hex characters, a key that is no compressed public key in lower-case hex, or an id, identifier or
 * key that occurs twice.
 */
export function checkSparkLocalOperators(
  named: unknown,
  network: SparkNetwork,
  gate?: SparkNetworkGate,
): SparkOperatorSet | undefined {
  if (named === undefined) return undefined;
  if (gate?.env !== SPARK_LOCAL_SSP_ENV || network !== 'regtest') {
    throw new WalletError(
      'network-not-allowed',
      `Operators named by the server are accepted only on regtest in environment ${SPARK_LOCAL_SSP_ENV}`,
    );
  }
  const { threshold, operators } = (typeof named === 'object' && named !== null ? named : {}) as {
    threshold?: unknown;
    operators?: unknown;
  };
  if (!Array.isArray(operators) || operators.length === 0 || operators.length > SPARK_MAX_OPERATORS) {
    throw invalidOperators();
  }
  if (typeof threshold !== 'number' || !Number.isInteger(threshold) || threshold < 1 || threshold > operators.length) {
    throw invalidOperators();
  }
  const seen = new Set<string>();
  const checked = operators.map((operator: unknown): SparkOperator => {
    const { id, identifier, identityPublicKey } = (
      typeof operator === 'object' && operator !== null ? operator : {}
    ) as Record<string, unknown>;
    if (
      typeof id !== 'number' ||
      !Number.isInteger(id) ||
      id < 0 ||
      typeof identifier !== 'string' ||
      !OPERATOR_IDENTIFIER.test(identifier) ||
      typeof identityPublicKey !== 'string' ||
      !COMPRESSED_PUBLIC_KEY.test(identityPublicKey)
    ) {
      throw invalidOperators();
    }
    for (const unique of [`id:${id}`, `identifier:${identifier}`, `key:${identityPublicKey}`]) {
      if (seen.has(unique)) throw invalidOperators();
      seen.add(unique);
    }
    return { id, identifier, identityPublicKey };
  });
  return operatorSet(threshold, checked);
}

/**
 * The operators of the local Spark network of wallet-api's `GET /v1/wallet/config` (`sparkLocalOperators`), checked
 * for this build: pass the answer and the environment, and give the result to `SparkDeviceSession` as
 * `localOperators`. A config without the field (every deployed wallet-api) answers `undefined`; a config with it
 * throws `network-not-allowed` unless the build is a local one on regtest, and `invalid-network` for a malformed
 * field (see {@link checkSparkLocalOperators}).
 */
export function sparkLocalOperatorsOf(
  config: { sparkNetwork?: unknown; sparkLocalOperators?: unknown } | undefined,
  gate?: SparkNetworkGate,
): SparkOperatorSet | undefined {
  const named = config?.sparkLocalOperators;
  if (named === undefined) return undefined;
  return checkSparkLocalOperators(named === null ? {} : named, checkSparkNetwork(config?.sparkNetwork, gate), gate);
}

/**
 * The SSP of the local Spark network of wallet-api's `GET /v1/wallet/config` (`sparkLocalSsp`), checked for this
 * build: pass the answer and the environment, and give the result to `SparkDeviceSession` as
 * `localSspIdentityPublicKey`. A config without the field (every deployed wallet-api) answers `undefined`; a config
 * with it throws `network-not-allowed` unless the build is a local one on regtest (see {@link checkSparkLocalSsp}),
 * and `invalid-network` for a malformed field.
 */
export function sparkLocalSspOf(
  config: { sparkNetwork?: unknown; sparkLocalSsp?: unknown } | undefined,
  gate?: SparkNetworkGate,
): string | undefined {
  const named = config?.sparkLocalSsp;
  if (named === undefined) return undefined;
  const network = checkSparkNetwork(config?.sparkNetwork, gate);
  const key =
    typeof named === 'object' && named !== null ? (named as { identityPublicKey?: unknown }).identityPublicKey : null;
  return checkSparkLocalSsp(key === undefined ? null : key, network, gate);
}
