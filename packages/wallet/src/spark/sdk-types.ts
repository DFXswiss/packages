/**
 * Structural types of the part of Breez SDK Spark (`@breeztech/breez-sdk-spark/web`, pinned in package.json) that
 * the wallet uses. The package is never imported at runtime outside `loader.ts`, and these types do not import it
 * either, so the wallet builds and type-checks without the SDK's type declarations. Field names follow the SDK's
 * TypeScript bindings; SDK amounts that are u64/u128 in Rust may arrive as `number` or `bigint`.
 */

export type SdkAmount = number | bigint;

export type SdkNetwork = 'mainnet' | 'regtest';

/** Bitcoin network names the SDK's parser reports for invoices and addresses. */
export type SdkBitcoinNetwork = 'bitcoin' | 'testnet3' | 'testnet4' | 'signet' | 'regtest' | string;

export interface SdkConfig {
  apiKey?: string;
  network: SdkNetwork;
  lnurlDomain?: string;
  [key: string]: unknown;
}

export interface SdkSeed {
  type: 'mnemonic';
  mnemonic: string;
  passphrase?: string;
}

export interface SdkConnectRequest {
  config: SdkConfig;
  seed: SdkSeed;
  storageDir: string;
}

export interface SdkGetInfoResponse {
  identityPubkey: string;
  balanceSats: SdkAmount;
}

export type SdkPaymentStatus = 'completed' | 'pending' | 'failed';
export type SdkPaymentType = 'send' | 'receive';
export type SdkPaymentMethod = 'lightning' | 'spark' | 'token' | 'deposit' | 'withdraw' | 'unknown';

export interface SdkLnurlPayInfo {
  lnAddress?: string;
  comment?: string;
  domain?: string;
}

export type SdkPaymentDetails =
  | { type: 'spark'; invoiceDetails?: { description?: string; invoice?: string } }
  | { type: 'token'; metadata?: unknown; txHash?: string }
  | {
      type: 'lightning';
      description?: string;
      preimage?: string;
      invoice: string;
      paymentHash: string;
      destinationPubkey?: string;
      lnurlPayInfo?: SdkLnurlPayInfo;
    }
  | { type: 'withdraw'; txId: string }
  | { type: 'deposit'; txId: string };

export interface SdkPayment {
  id: string;
  paymentType: SdkPaymentType;
  status: SdkPaymentStatus;
  amount: SdkAmount;
  fees: SdkAmount;
  /** Seconds since the epoch. */
  timestamp: number;
  method: SdkPaymentMethod;
  details?: SdkPaymentDetails;
}

export interface SdkLnurlPayRequestDetails {
  callback: string;
  /** Millisatoshis. */
  minSendable: number;
  /** Millisatoshis. */
  maxSendable: number;
  metadataStr: string;
  commentAllowed: number;
  domain: string;
  url: string;
  address?: string;
  [key: string]: unknown;
}

export interface SdkBolt11Details {
  invoice: { bolt11: string };
  network: SdkBitcoinNetwork;
  amountMsat?: number;
  description?: string;
  paymentHash: string;
  /** Seconds since the epoch. */
  timestamp: number;
  /** Seconds after `timestamp`. */
  expiry: number;
}

export type SdkInputType =
  | ({ type: 'bolt11Invoice' } & SdkBolt11Details)
  | { type: 'bitcoinAddress'; address: string; network: SdkBitcoinNetwork }
  | { type: 'sparkAddress'; address: string; identityPublicKey: string; network: string }
  | {
      type: 'sparkInvoice';
      invoice: string;
      identityPublicKey: string;
      network: string;
      amount?: SdkAmount;
      tokenIdentifier?: string;
      description?: string;
      /** Seconds since the epoch. */
      expiryTime?: number;
    }
  | ({ type: 'lnurlPay' } & SdkLnurlPayRequestDetails)
  | { type: 'lightningAddress'; address: string; payRequest: SdkLnurlPayRequestDetails }
  | { type: 'bip21'; amountSat?: number; assetId?: string; uri: string; paymentMethods: SdkInputType[] }
  // Kinds the wallet does not pay (LNURL-withdraw, LNURL-auth, BOLT12, URLs, …).
  | { type: 'lnurlWithdraw' | 'lnurlAuth' | 'bolt12Offer' | 'bolt12Invoice' | 'url' | 'silentPaymentAddress' };

export interface SdkOnchainSpeedFee {
  userFeeSat: SdkAmount;
  l1BroadcastFeeSat: SdkAmount;
}

export interface SdkOnchainFeeQuote {
  id: string;
  expiresAt: number;
  speedFast: SdkOnchainSpeedFee;
  speedMedium: SdkOnchainSpeedFee;
  speedSlow: SdkOnchainSpeedFee;
}

export type SdkSendPaymentMethod =
  | { type: 'bolt11Invoice'; invoiceDetails: unknown; sparkTransferFeeSats?: SdkAmount; lightningFeeSats: SdkAmount }
  | { type: 'bitcoinAddress'; address: unknown; feeQuote: SdkOnchainFeeQuote }
  | { type: 'sparkAddress'; address: string; fee: SdkAmount; tokenIdentifier?: string }
  | { type: 'sparkInvoice'; sparkInvoiceDetails: unknown; fee: SdkAmount; tokenIdentifier?: string };

export interface SdkPrepareSendPaymentResponse {
  paymentMethod: SdkSendPaymentMethod;
  amount: SdkAmount;
  tokenIdentifier?: string;
}

export interface SdkPrepareLnurlPayResponse {
  amountSats: SdkAmount;
  feeSats: SdkAmount;
  comment?: string;
  payRequest: SdkLnurlPayRequestDetails;
  [key: string]: unknown;
}

export type SdkSendPaymentOptions =
  | { type: 'bolt11Invoice'; preferSpark: boolean; completionTimeoutSecs?: number }
  | { type: 'bitcoinAddress'; confirmationSpeed: 'fast' | 'medium' | 'slow' };

export interface SdkDepositInfo {
  txid: string;
  vout: number;
  amountSats: SdkAmount;
  claimError?: unknown;
}

export interface SdkLightningAddressInfo {
  lightningAddress: string;
  lnurl: string;
  username: string;
  description: string;
}

export type SdkEvent =
  | { type: 'synced' }
  | { type: 'paymentSucceeded'; payment: SdkPayment }
  | { type: 'paymentPending'; payment: SdkPayment }
  | { type: 'paymentFailed'; payment: SdkPayment }
  | { type: 'unclaimedDeposits'; unclaimedDeposits: SdkDepositInfo[] }
  | { type: 'claimedDeposits'; claimedDeposits: SdkDepositInfo[] }
  | { type: 'newDeposits'; newDeposits: SdkDepositInfo[] }
  | { type: 'optimization' | 'lightningAddressChanged' };

export interface SdkEventListener {
  onEvent(event: SdkEvent): void;
}

/** A connected SDK instance (`BreezSdk`). */
export interface BreezSdkInstance {
  getInfo(request: { ensureSynced?: boolean }): Promise<SdkGetInfoResponse>;
  addEventListener(listener: SdkEventListener): Promise<string>;
  removeEventListener(id: string): Promise<boolean | void>;
  disconnect(): Promise<void>;
  listPayments(request: {
    offset?: number;
    limit?: number;
    sortAscending?: boolean;
    assetFilter?: { type: 'bitcoin' };
  }): Promise<{ payments: SdkPayment[] }>;
  getPayment(request: { paymentId: string }): Promise<{ payment: SdkPayment }>;
  parse(input: string): Promise<SdkInputType>;
  prepareSendPayment(request: { paymentRequest: string; amount?: bigint }): Promise<SdkPrepareSendPaymentResponse>;
  sendPayment(request: {
    prepareResponse: SdkPrepareSendPaymentResponse;
    options?: SdkSendPaymentOptions;
    idempotencyKey?: string;
  }): Promise<{ payment: SdkPayment }>;
  prepareLnurlPay(request: {
    amountSats: number;
    payRequest: SdkLnurlPayRequestDetails;
    comment?: string;
    validateSuccessActionUrl?: boolean;
  }): Promise<SdkPrepareLnurlPayResponse>;
  lnurlPay(request: {
    prepareResponse: SdkPrepareLnurlPayResponse;
    idempotencyKey?: string;
  }): Promise<{ payment: SdkPayment }>;
  receivePayment(request: {
    paymentMethod:
      | { type: 'sparkAddress' }
      | { type: 'bitcoinAddress' }
      | { type: 'bolt11Invoice'; description: string; amountSats?: number };
  }): Promise<{ paymentRequest: string; fee?: SdkAmount }>;
  registerLightningAddress(request: { username: string; description?: string }): Promise<SdkLightningAddressInfo>;
  getLightningAddress(): Promise<SdkLightningAddressInfo | undefined | null>;
  listUnclaimedDeposits(request: Record<string, never>): Promise<{ deposits: SdkDepositInfo[] }>;
  claimDeposit(request: {
    txid: string;
    vout: number;
    maxFee?: { type: 'fixed'; amount: number };
  }): Promise<{ payment: SdkPayment }>;
  signMessage(request: { message: string; compact: boolean }): Promise<{ pubkey: string; signature: string }>;
  updateUserSettings(request: { sparkPrivateModeEnabled?: boolean }): Promise<void>;
}

/** The SDK's `web` entry module. `default` initialises the WebAssembly module. */
export interface BreezSdkModule {
  default?: () => Promise<unknown>;
  defaultConfig(network: SdkNetwork): SdkConfig;
  connect(request: SdkConnectRequest): Promise<BreezSdkInstance>;
}
