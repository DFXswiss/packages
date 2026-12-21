/**
 * Structural types of the part of Breez SDK Spark (`@breeztech/breez-sdk-spark/web`, pinned in package.json) that
 * the device signer uses. The package is never imported at runtime outside `loader.ts`, and these types do not import
 * it either, so the wallet builds and type-checks without the SDK's type declarations. Field names follow the SDK's
 * TypeScript bindings of 0.28.3 (`ExternalSparkSigner`, `ExternalBreezSigner`, `UnsignedTransferPackage`).
 */

/** `PublicKeyBytes`, `EcdsaSignatureBytes`, `SchnorrSignatureBytes`, ...: the SDK's byte wrappers. */
export interface SdkBytes {
  bytes: number[];
}

export interface SdkTreeNodeId {
  id: string;
}

/**
 * `ExternalFrostJob` of `signFrost`, as far as the device checks it. `adaptorV2` is new in 0.28.3 and required there:
 * the SDK's signer does not read a job without it. It says whether an adaptor signature (leaf swap) is made with
 * version 2 adaptor signing; the SDK sets it only for a signer whose `supportsAdaptorV2()` answers true.
 */
export interface SdkFrostJob {
  adaptorV2: boolean;
  /** `ExternalFrostDerivation`: the key to sign with, e.g. `{ type: 'signingLeaf', leafId: { id } }`. */
  derivation?: unknown;
  adaptorPublicKey?: number[];
  [key: string]: unknown;
}

/** `ExternalPrepareTransferRequest`: what the device signs for a transfer. */
export interface SdkPrepareTransferRequest {
  transferId: string;
  /** Compressed public key of the receiver's identity. */
  receiverPublicKey: number[];
  leaves: unknown[];
  operatorRecipients: unknown[];
  threshold: number;
}

/** `ExternalPreparedTransfer`: the device's signature of a transfer. */
export interface SdkPreparedTransfer {
  operatorPackages: unknown[];
  newLeafKeys: unknown[];
  transferUserSignature: SdkBytes;
}

export interface SdkLnurlPayRequestDetails {
  /** The Lightning address the pay request was resolved from, when it came from one. */
  address?: string;
  domain?: string;
  [key: string]: unknown;
}

/** `TransferTarget` of a client-signed send. */
export type SdkTransferTarget =
  | { type: 'spark'; address: string; sparkInvoice?: string }
  | {
      type: 'lightning';
      bolt11: string;
      lnurlPay?: { payRequest: SdkLnurlPayRequestDetails; comment?: string; [key: string]: unknown };
      [key: string]: unknown;
    }
  | { type: 'coopExit'; address: string; [key: string]: unknown };

/** `UnsignedTransferPackage`; the device signs only `transfer` packages. */
export type SdkUnsignedTransferPackage =
  | {
      type: 'transfer';
      prepareTransfer: SdkPrepareTransferRequest;
      amountSat: number;
      feeSat: number;
      target: SdkTransferTarget;
    }
  | { type: 'swap' | 'token' | 'tokenBatch' | 'tokenPull'; [key: string]: unknown };

/** A Rust-backed signer handle (`ExternalSparkSignerHandle`, `ExternalBreezSignerHandle`). */
export interface SdkSignerHandle {
  free?(): void;
  [method: string]: unknown;
}

/** `ExternalSigners` of `defaultExternalSigners`: both signers only compute, they open no connection. */
export interface SdkExternalSigners {
  readonly sparkSigner: SdkSignerHandle;
  readonly breezSigner: SdkSignerHandle;
  free?(): void;
}

export type SdkNetwork = 'mainnet' | 'regtest';

/** The SDK's entry module, as far as the device signer uses it. `default` initialises the WebAssembly module. */
export interface BreezSdkModule {
  default?: () => Promise<unknown>;
  defaultExternalSigners(
    mnemonic: string,
    passphrase: string | null,
    network: SdkNetwork,
    accountNumber: number,
  ): SdkExternalSigners;
}
