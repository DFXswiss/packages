import type { SparkNetwork } from '../../config/environment';
import { checkSparkNetwork, SPARK_NETWORKS } from '../../config/spark-network';
import type { SparkNetworkGate } from '../../config/spark-network';
import type { KeyRing } from '../../derivation/keyring';
import { bytesToHex } from '../../util/bytes';
import { WalletError } from '../../util/errors';
import { sharedSparkSdkLoader } from '../loader';
import type {
  BreezSdkModule,
  SdkExternalSigners,
  SdkPreparedTransfer,
  SdkPrepareTransferRequest,
  SdkSignerHandle,
} from '../sdk-types';

/**
 * The network of a signer that is given none: mainnet. The network of a session follows wallet-api
 * (`SparkDeviceSignerOptions.network`, `sparkNetworkOf`).
 */
export const SPARK_SIGNER_NETWORK = 'mainnet' as const;

/** The Spark identity of the wallet is account 1 (`m/8797555'/1'/0'`), pinned by the known-answer vectors. */
export const SPARK_ACCOUNT_NUMBER = 1;

/**
 * The methods of the SDK's `ExternalSparkSigner` (0.28.3) that travel as sign requests, in camelCase as in its
 * TypeScript bindings. Its two synchronous questions, `isRemote` and `supportsAdaptorV2` (new in 0.28.3), are not
 * listed: the proxy signer of wallet-api's sync service answers them itself, so they never reach the device and are
 * refused here as unknown methods. `spark-real-sdk.test.ts` compares both lists with the signers of the installed SDK.
 */
export const SPARK_SIGNER_METHODS = [
  'getIdentityPublicKey',
  'getPublicKeyForLeaf',
  'getStaticDepositPublicKey',
  'signAuthenticationChallenge',
  'signMessage',
  'signLeafRefundSpend',
  'signFrost',
  'prepareTransfer',
  'prepareClaim',
  'prepareLightningReceive',
  'prepareStaticDeposit',
  'startStaticDepositRefund',
  'signStaticDepositRefund',
  'startWatchtowerExitRecovery',
  'signWatchtowerExitRecovery',
  'signSparkInvoice',
  'prepareTokenTransaction',
  'prepareStaticDepositClaim',
] as const;

/** The methods of the SDK's `ExternalBreezSigner` (0.28.3). Each takes the derivation path as its last argument. */
export const BREEZ_SIGNER_METHODS = [
  'derivePublicKey',
  'signEcdsa',
  'signEcdsaRecoverable',
  'encryptEcies',
  'decryptEcies',
  'signHashSchnorr',
  'hmacSha256',
] as const;

/**
 * How long one call of the SDK's signer may take. A signer call only computes, in milliseconds; a call that has not
 * answered after this time hangs (for example on an argument the SDK cannot read) and is given up. The time is far
 * below what wallet-api's sync service waits for an answer (60 s, 30 s for the operator login), so the device
 * answers or refuses before the server gives up.
 */
export const SPARK_SIGNER_CALL_TIMEOUT_MS = 10_000;

export type SparkSignerMethod = (typeof SPARK_SIGNER_METHODS)[number];
export type BreezSignerMethod = (typeof BREEZ_SIGNER_METHODS)[number];
export type SparkSignerKind = 'spark' | 'breez';

const METHODS: Readonly<Record<SparkSignerKind, readonly string[]>> = {
  spark: SPARK_SIGNER_METHODS,
  breez: BREEZ_SIGNER_METHODS,
};

export interface SparkSdkLoaderLike {
  load(): Promise<BreezSdkModule>;
}

export interface SparkDeviceSignerOptions extends SparkNetworkGate {
  /**
   * Spark network of the SDK's signers; default mainnet. Pass `sparkNetworkOf(config, { env, regtestEnvs })` of
   * wallet-api's `GET /v1/wallet/config`. `regtest` needs `env` of an enabled non-PRD environment (by default only
   * LOC; a DEV or STG build names itself in `regtestEnvs`; `network-not-allowed` otherwise); an unknown value is
   * `invalid-network`. Both are refused before the loader or the mnemonic is touched.
   */
  network?: SparkNetwork;
  /**
   * The Spark switch; anything but `true` is off. Pass `families.spark` of wallet-api's `GET /v1/wallet/config`.
   * While it is off, `open` refuses before the loader or the mnemonic is touched.
   */
  enabled?: boolean;
  /** Unlocked keys; the mnemonic goes to the SDK's signers in memory and is not kept here. */
  keys: KeyRing;
  /** Default: the shared loader of the real SDK. */
  loader?: SparkSdkLoaderLike;
}

function signerError(code: string, message: string): WalletError {
  return new WalletError(code, message);
}

/**
 * The device's Spark signer: the SDK's local signers of `defaultExternalSigners(mnemonic, null, network, 1)`. It
 * only computes; it opens no connection (`spark-real-sdk.test.ts` proves it with the real SDK). It executes a method
 * of either signer when asked; whether a request may be signed at all is decided before, by `decideSignRequest`.
 */
export class SparkDeviceSigner {
  private signers?: { all: SdkExternalSigners; spark: SdkSignerHandle; breez: SdkSignerHandle };

  private constructor(
    signers: SdkExternalSigners,
    readonly identityPublicKey: string,
    /** The Spark network the signers were created for. */
    readonly network: SparkNetwork,
  ) {
    this.signers = { all: signers, spark: signers.sparkSigner, breez: signers.breezSigner };
  }

  /**
   * Creates the signers. Refuses with `spark-disabled` while the switch is off (nothing is loaded, the mnemonic is not
   * read), with `invalid-network` or `network-not-allowed` for a network this build may not sign on (likewise before
   * anything is loaded), and with `spark-identity-mismatch` when the SDK's identity is not the key ring's Spark
   * identity.
   */
  static async open(options: SparkDeviceSignerOptions): Promise<SparkDeviceSigner> {
    if (options.enabled !== true) throw signerError('spark-disabled', 'Spark is switched off');
    const network = checkSparkNetwork(options.network, { env: options.env, regtestEnvs: options.regtestEnvs });
    const identity = bytesToHex(options.keys.sparkIdentity().publicKey);
    const module = await (options.loader ?? sharedSparkSdkLoader()).load();
    const signers = module.defaultExternalSigners(
      options.keys.mnemonic(),
      null,
      SPARK_NETWORKS[network].sdkNetwork,
      SPARK_ACCOUNT_NUMBER,
    );
    const signer = new SparkDeviceSigner(signers, identity, network);
    try {
      const reported = (await signer.call('spark', 'getIdentityPublicKey', [])) as { bytes?: unknown };
      if (!Array.isArray(reported?.bytes) || bytesToHex(Uint8Array.from(reported.bytes)) !== identity) {
        throw signerError('spark-identity-mismatch', 'The SDK identity is not the Spark identity of this wallet');
      }
    } catch (error) {
      signer.close();
      throw error;
    }
    return signer;
  }

  get closed(): boolean {
    return this.signers === undefined;
  }

  /**
   * Runs `method` of the `kind` signer with `args`. Only the SDK's signer methods are reachable. A call that has not
   * answered after `timeoutMs` (default {@link SPARK_SIGNER_CALL_TIMEOUT_MS}) throws `spark-signer-timeout`; whatever
   * it answers later is dropped and reaches no caller.
   */
  async call(
    kind: SparkSignerKind,
    method: string,
    args: readonly unknown[],
    timeoutMs = SPARK_SIGNER_CALL_TIMEOUT_MS,
  ): Promise<unknown> {
    const signers = this.signers;
    if (!signers) throw signerError('spark-signer-closed', 'The Spark signer is closed');
    if (!Object.prototype.hasOwnProperty.call(METHODS, kind) || !METHODS[kind].includes(method)) {
      throw signerError('spark-unknown-method', 'Not a method of the SDK signer');
    }
    const handle = signers[kind];
    const fn = handle[method];
    if (typeof fn !== 'function') throw signerError('spark-unknown-method', 'The SDK signer lacks this method');
    return new Promise<unknown>((resolve, reject) => {
      // Once the timer has fired, the promise is settled: a late answer or error of the call changes nothing.
      const timer = setTimeout(
        () => reject(signerError('spark-signer-timeout', 'The Spark signer did not answer in time')),
        timeoutMs,
      );
      const settle = (done: () => void) => {
        clearTimeout(timer);
        done();
      };
      Promise.resolve()
        .then(() => (fn as (...rest: unknown[]) => unknown).apply(handle, [...args]))
        .then(
          (value) => settle(() => resolve(value)),
          (error: unknown) => settle(() => reject(error)),
        );
    });
  }

  /** Signs a transfer the device checked before (`checkSparkSend`). */
  async prepareTransfer(request: SdkPrepareTransferRequest): Promise<SdkPreparedTransfer> {
    return (await this.call('spark', 'prepareTransfer', [request])) as SdkPreparedTransfer;
  }

  /** Frees the signers and their key material in the SDK's memory; later calls throw `spark-signer-closed`. */
  close(): void {
    const signers = this.signers;
    this.signers = undefined;
    if (!signers) return;
    for (const handle of [signers.spark, signers.breez, signers.all]) {
      try {
        handle.free?.();
      } catch {
        // Already freed by the SDK (a handle freed through its parent); nothing else holds the keys.
      }
    }
  }
}
