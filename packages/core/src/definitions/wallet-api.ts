/**
 * Contract of DFXswiss/wallet-api, reached through the DFX API host under `/v1/wallet/*` (front-api routes
 * that prefix to wallet-api, everything else to the DFX backend). wallet-api sessions are wallet sessions,
 * not DFX customer sessions: a wallet token is never sent to the backend and a customer token never to
 * wallet-api. Errors are `{ statusCode, code, message }` and surface as `ApiException` with `code` set.
 */

/** Bitcoin networks of the wallet-api Bitcoin endpoints. `BitcoinRegtest` never answers on PRD. */
export type WalletBitcoinBlockchain = 'Bitcoin' | 'BitcoinTestnet4' | 'BitcoinRegtest';

/** Chains of `PUT /wallet/addresses` (`UpsertAddressDto.chain`). */
export type WalletChainId = 'bitcoin' | 'ethereum' | 'spark';

/** Fiat currencies of the wallet-api history endpoints (lowercase, as on the wire). */
export type WalletFiatCurrency = 'chf' | 'eur' | 'usd';

/** Periods of the wallet-api history endpoints. */
export type WalletHistoryPeriod = '1d' | '1w' | '1m' | '1y' | 'all';

/**
 * One caller-supplied path segment of a wallet-api route, percent-encoded. A segment that a URL parser treats as `.` or
 * `..` (also written `%2e`, in any case) is refused: once `fetch` resolves the URL it would lead out of `wallet/`.
 */
export function walletSegment(value: string): string {
  const encoded = encodeURIComponent(value);
  if (/^(?:\.|%2e){1,2}$/i.test(encoded)) {
    throw new Error(`Path segment leaves wallet-api: ${value}`);
  }
  return encoded;
}

/**
 * The Esplora path of `WalletApiUrl.esplora`, kept below `wallet/esplora/<blockchain>/`: leading slashes are dropped
 * and every segment goes through {@link walletSegment}, so `..`, `?` and `#` cannot change the route.
 */
export function walletEsploraPath(path: string): string {
  try {
    return path
      .replace(/^\/+/, '')
      .split('/')
      .map((segment) => walletSegment(segment))
      .join('/');
  } catch {
    throw new Error(`Esplora path leaves wallet-api: ${path}`);
  }
}

/** Routes of wallet-api, relative to the versioned DFX API URL (`/v1`). */
export const WalletApiUrl = {
  registerBegin: 'wallet/register/begin',
  registerFinish: 'wallet/register/finish',
  authenticateBegin: 'wallet/authenticate/begin',
  authenticateFinish: 'wallet/authenticate/finish',
  revokeBegin: 'wallet/revoke/begin',
  revokeFinish: 'wallet/revoke/finish',
  credentials: 'wallet/credentials',
  addresses: 'wallet/addresses',
  config: 'wallet/config',
  chains: 'wallet/chains',
  list: (id: string) => `wallet/lists/${walletSegment(id)}`,
  prices: 'wallet/prices',
  btcPriceHistory: (currency: WalletFiatCurrency, period: WalletHistoryPeriod) =>
    `wallet/prices/btc/history?currency=${encodeURIComponent(currency)}&period=${encodeURIComponent(period)}`,
  ensAddress: 'wallet/ens/address',
  ensName: 'wallet/ens/name',
  lnurl: 'wallet/lnurl',
  lightningAddress: (address: string) => `wallet/lightning-address/${walletSegment(address)}`,
  diagnostics: 'wallet/diagnostics',
  esplora: (blockchain: WalletBitcoinBlockchain, path: string) =>
    `wallet/esplora/${walletSegment(blockchain)}/${walletEsploraPath(path)}`,
  evmRpc: (chainId: number | string) => `wallet/evm/${walletSegment(String(chainId))}/rpc`,
  bitcoinAccount: (blockchain: WalletBitcoinBlockchain) => `wallet/bitcoin/${walletSegment(blockchain)}/account`,
  bitcoinFees: (blockchain: WalletBitcoinBlockchain) => `wallet/bitcoin/${walletSegment(blockchain)}/fees`,
  bitcoinPrepare: (blockchain: WalletBitcoinBlockchain) => `wallet/bitcoin/${walletSegment(blockchain)}/prepare`,
  bitcoinSubmit: (blockchain: WalletBitcoinBlockchain) => `wallet/bitcoin/${walletSegment(blockchain)}/submit`,
  bitcoinBalanceHistory: (blockchain: WalletBitcoinBlockchain) =>
    `wallet/bitcoin/${walletSegment(blockchain)}/balance-history`,
  bitcoinDescriptor: (blockchain: WalletBitcoinBlockchain) => `wallet/bitcoin/${walletSegment(blockchain)}/descriptor`,
  importedSeeds: 'wallet/imported-seeds',
  importedSeedSlots: (id: string) => `wallet/imported-seeds/${walletSegment(id)}/slots`,
  importedSeedDelete: (id: string) => `wallet/imported-seeds/${walletSegment(id)}/delete`,
  importedSeedSlotDelete: (id: string, slotId: string) =>
    `wallet/imported-seeds/${walletSegment(id)}/slots/${walletSegment(slotId)}/delete`,
  sparkSession: 'wallet/spark/session',
  sparkState: 'wallet/spark/state',
  sparkSignRequests: 'wallet/spark/sign-requests',
  sparkSignRequestAnswer: (id: string) => `wallet/spark/sign-requests/${walletSegment(id)}/answer`,
  sparkSignRequestRefusal: (id: string) => `wallet/spark/sign-requests/${walletSegment(id)}/refusal`,
  sparkPayments: 'wallet/spark/payments',
  sparkReceives: 'wallet/spark/receive',
  sparkReceive: (id: string) => `wallet/spark/receive/${walletSegment(id)}`,
  sparkSends: 'wallet/spark/send',
  sparkSend: (id: string) => `wallet/spark/send/${walletSegment(id)}`,
  sparkSendSignature: (id: string) => `wallet/spark/send/${walletSegment(id)}/signature`,
  sparkSendRefusal: (id: string) => `wallet/spark/send/${walletSegment(id)}/refusal`,
};

/** Error codes wallet-api answers with (`code` of the error body). Not exhaustive; unknown codes stay strings. */
export type WalletApiErrorCode =
  | 'SessionRequired'
  | 'SessionInvalid'
  | 'ChallengeInvalid'
  | 'ChallengeRateLimited'
  | 'PrfResultsRefused'
  | 'CrossDeviceRegistration'
  | 'PasskeyCredentialAlreadyRegistered'
  | 'PasskeyCredentialNotFound'
  | 'PasskeyCredentialRevoked'
  | 'DiagnosticInvalid'
  | 'DiagnosticTooLarge'
  | 'EsploraNotConfigured'
  | 'EsploraPathInvalid'
  | 'AddressInvalid'
  | 'HistoryLimitInvalid'
  | 'OutboundRequestFailed'
  | 'FeeEstimatesUnavailable'
  | 'DestinationInvalid'
  | 'DestinationWrongNetwork'
  | 'AmountInvalid'
  | 'FeeRateChoiceInvalid'
  | 'DestinationIsOwnAddress'
  | 'InsufficientFunds'
  | 'AmountBelowDust'
  | 'FeeExceedsAmount'
  | 'TooManyInputs'
  | 'PrepareRateLimited'
  | 'SubmitPayloadInvalid'
  | 'TransactionInvalid'
  | 'TransactionNotSigned'
  | 'PrepareNotFound'
  | 'PrepareExpired'
  | 'TransactionMismatch'
  | 'BroadcastRejected'
  | 'CurrencyInvalid'
  | 'PeriodInvalid'
  | 'PriceSourceNotConfigured'
  | 'WalletFamilyDisabled'
  | 'SparkAddressMissing'
  | 'SparkIdentityMismatch'
  | 'SparkSessionRequired'
  | 'SparkRequestNotFound'
  | 'SparkRequestClosed'
  | 'SparkRequestExpired'
  | 'SparkAnswerTooLarge'
  | 'SparkTooManyOpenRequests'
  | 'SparkDestinationUnsupported'
  | 'SparkAmountRequired'
  | 'SparkInvoiceSendOpen'
  // Imported seeds (M-03 part B) and the descriptors of one wallet.
  | 'EncryptedSecretInvalid'
  | 'SlotKindNotSupported'
  | 'CredentialNotOwned'
  | 'EncryptedSecretIdTaken'
  | 'TooManyImportedSeeds'
  | 'ImportedSeedNotFound'
  | 'SlotNotFound'
  | 'SlotExists'
  | 'TooManySlots'
  | 'LastSlot'
  | 'ImportedSeedRateLimited'
  | 'ImportIdInvalid'
  | 'WalletSelectorInvalid'
  | 'DescriptorInvalid'
  | 'DescriptorNotRegistered'
  | 'DescriptorRegisteredElsewhere'
  | 'DescriptorRegisteredInAccount'
  | 'DescriptorTypeRegistered'
  | 'TooManyDescriptors';

// --- WebAuthn JSON (shapes of @simplewebauthn/server, base64url strings) -----------------------------------

export type WalletAuthenticatorTransport = 'ble' | 'cable' | 'hybrid' | 'internal' | 'nfc' | 'smart-card' | 'usb';

export interface WalletCredentialDescriptorJSON {
  /** Credential id, base64url. */
  id: string;
  type: 'public-key';
  transports?: WalletAuthenticatorTransport[];
}

/** `PublicKeyCredentialCreationOptionsJSON`. */
export interface WalletCreationOptionsJSON {
  rp: { name: string; id?: string };
  /** `user.id` is base64url; wallet-api sets it to the `userHandle` of the ceremony. */
  user: { id: string; name: string; displayName: string };
  /** Base64url. */
  challenge: string;
  pubKeyCredParams: { alg: number; type: 'public-key' }[];
  timeout?: number;
  excludeCredentials?: WalletCredentialDescriptorJSON[];
  authenticatorSelection?: {
    authenticatorAttachment?: 'platform' | 'cross-platform';
    requireResidentKey?: boolean;
    residentKey?: 'discouraged' | 'preferred' | 'required';
    userVerification?: 'discouraged' | 'preferred' | 'required';
  };
  hints?: string[];
  attestation?: 'direct' | 'enterprise' | 'indirect' | 'none';
  attestationFormats?: string[];
  extensions?: Record<string, unknown>;
}

/** `PublicKeyCredentialRequestOptionsJSON`. */
export interface WalletRequestOptionsJSON {
  /** Base64url. */
  challenge: string;
  timeout?: number;
  rpId?: string;
  allowCredentials?: WalletCredentialDescriptorJSON[];
  userVerification?: 'discouraged' | 'preferred' | 'required';
  hints?: string[];
  extensions?: Record<string, unknown>;
}

/** `RegistrationResponseJSON` or `AuthenticationResponseJSON`; PRF results must be stripped. */
export type WalletWebAuthnResponseJSON = Record<string, unknown>;

// --- Passkeys -----------------------------------------------------------------------------------------------

/** `POST /wallet/register/begin` (public). */
export interface WalletRegisterBeginResponse extends WalletCreationOptionsJSON {
  rpId: string;
  rpName: string;
  /** UUID; send it back with the finish call. */
  challengeId: string;
  /** Base64url user handle; equals `user.id`. */
  userHandle: string;
}

/** `POST /wallet/register/finish` (public). */
export interface WalletRegisterFinishRequest {
  challengeId: string;
  /** `RegistrationResponseJSON` of a platform authenticator, PRF results stripped. */
  response: WalletWebAuthnResponseJSON;
}

/** `POST /wallet/authenticate/begin` (public). Without `credentialId` the options allow any discoverable credential. */
export interface WalletAuthenticateBeginRequest {
  credentialId?: string;
}

export interface WalletAuthenticateBeginResponse extends WalletRequestOptionsJSON {
  challengeId: string;
}

/** `POST /wallet/authenticate/finish` (public). */
export interface WalletAuthenticateFinishRequest {
  challengeId: string;
  /** `AuthenticationResponseJSON`, PRF results stripped. */
  response: WalletWebAuthnResponseJSON;
}

/** Answer of register/finish and authenticate/finish: a wallet session, not a DFX customer session. */
export interface WalletSessionResponse {
  token: string;
  accountId: string;
}

/** `POST /wallet/revoke/begin` (bearer). */
export type WalletRevokeBeginResponse = WalletAuthenticateBeginResponse;

/** `POST /wallet/revoke/finish` (bearer). */
export type WalletRevokeFinishRequest = WalletAuthenticateFinishRequest;

export interface WalletRevokeFinishResponse {
  /** ISO 8601. Every session of the account issued before this instant is invalid. */
  revokedAt: string;
}

/** `GET /wallet/credentials` (bearer), newest first. */
export interface WalletCredential {
  /** Credential id, base64url. */
  id: string;
  backupEligible: boolean;
  backedUp: boolean;
  revokedAt: string | null;
  createdAt: string;
}

// --- Addresses ----------------------------------------------------------------------------------------------

/** `PUT /wallet/addresses` (bearer); refused when the chain's family is off in `GET /wallet/config`. */
export interface WalletUpsertAddressRequest {
  chain: WalletChainId;
  /** 1..512 characters. */
  address: string;
}

/**
 * A stored address (`AddressesService`). `chain` and `address` are the upserted values; further fields of the
 * service answer pass through untyped.
 */
export interface WalletAddress {
  chain: WalletChainId;
  address: string;
  [field: string]: unknown;
}

// --- Config -------------------------------------------------------------------------------------------------

/** The families the app shows: exactly those that are `true`. */
export interface WalletFamilies {
  /** Bitcoin on-chain. */
  bitcoin: boolean;
  /** Spark and Lightning. */
  spark: boolean;
  /** EVM chains. */
  evm: boolean;
}

/** `GET /wallet/config` (public). */
export interface WalletConfig {
  families: WalletFamilies;
}

// --- Prices -------------------------------------------------------------------------------------------------

/**
 * `GET /wallet/prices` (public): the JSON of the configured price source, passed through. Its shape depends on
 * the source; on STG it is `{ bitcoin: { chf, eur, usd } }`.
 */
export type WalletApiPrices = Record<string, Record<string, number>>;

/**
 * One point of `GET /wallet/prices/btc/history?currency=&period=` (public, at most 120 points). Errors: 400
 * `CurrencyInvalid`/`PeriodInvalid`, 503 `PriceSourceNotConfigured`, 502 `OutboundRequestFailed`.
 */
export interface WalletBtcPricePoint {
  /** Unix seconds. */
  time: number;
  /** Price of 1 BTC in the requested currency. */
  price: number;
}

// --- Diagnostics --------------------------------------------------------------------------------------------

/** `POST /wallet/diagnostics` (optional bearer): any JSON object up to 16 KiB serialized. */
export type WalletDiagnostic = Record<string, unknown>;

export interface WalletDiagnosticResponse {
  accepted: true;
}

// --- Bitcoin ------------------------------------------------------------------------------------------------

/** Script types of the account descriptors of an imported seed (BIP-84, BIP-86, BIP-49, BIP-44). */
export type WalletBitcoinScriptType = 'wpkh' | 'tr' | 'sh-wpkh' | 'pkh';

/**
 * The wallet a descriptor-based read answers (M-03 part B): without `importId` the passkey wallet, with it one imported
 * seed of the account, optionally only its descriptor of `scriptType`. Not together with `addresses`.
 */
export interface WalletBitcoinWalletSelector {
  importId?: string;
  scriptType?: WalletBitcoinScriptType;
}

/**
 * `POST /wallet/bitcoin/:blockchain/account` (bearer): the given addresses, or without them the addresses of the
 * registered descriptors of one wallet.
 */
export interface WalletBitcoinAccountRequest extends WalletBitcoinWalletSelector {
  /** 1..50 P2WPKH addresses of the network. */
  addresses?: string[];
  /** 1..100, default 50. */
  historyLimit?: number;
}

/** `POST /wallet/bitcoin/:blockchain/descriptor` (bearer). */
export interface WalletBitcoinDescriptorRequest {
  /** Public account descriptor; BIP-84 `wpkh(...)` for the passkey wallet, all four types with `importId`. */
  descriptor: string;
  /** The imported seed the descriptor belongs to. */
  importId?: string;
}

export interface WalletBitcoinDescriptorResponse {
  descriptorId: string;
  /** The stored spelling, with checksum. */
  descriptor: string;
  /** When the sync service finished the gap-limit scan; null while it scans. */
  scannedAt: string | null;
}

// --- Imported seeds (M-03 part B) ---------------------------------------------------------------------------

/** AES-256-GCM ciphertext made on the device; binary fields base64url without padding. */
export interface WalletEncryptedPayload {
  v: 1;
  alg: 'A256GCM';
  /** 12 bytes. */
  nonce: string;
  /** 32..4096 bytes, tag included. */
  ciphertext: string;
}

/** Slot kinds; `passphrase` is reserved for the project for passkeys without PRF (refused until it exists). */
export type WalletEncryptedSlotKind = 'passkey-prf' | 'passphrase';

/** The data key, wrapped on the device for one key slot. */
export interface WalletEncryptedSlotRequest {
  v: 1;
  /** Lower-case UUID chosen by the device. */
  id: string;
  kind: WalletEncryptedSlotKind;
  /** WebAuthn credential id (base64url) of an active passkey of the account. */
  credentialId: string;
  nonce: string;
  /** 48 bytes. */
  wrappedKey: string;
}

export interface WalletEncryptedSlot extends Omit<WalletEncryptedSlotRequest, 'credentialId'> {
  credentialId: string | null;
  kdf: Record<string, unknown> | null;
  createdAt: string;
}

/** `POST /wallet/imported-seeds` (bearer). */
export interface WalletImportedSeedRequest {
  /** Lower-case UUID chosen by the device; bound into the associated data. */
  id: string;
  payload: WalletEncryptedPayload;
  /** 1..10. */
  slots: WalletEncryptedSlotRequest[];
}

export interface WalletImportedSeed {
  id: string;
  createdAt: string;
  updatedAt: string;
  payload: WalletEncryptedPayload;
  slots: WalletEncryptedSlot[];
}

/** `GET /wallet/imported-seeds` (bearer). */
export interface WalletImportedSeedList {
  items: WalletImportedSeed[];
}

/** Integer satoshis. */
export interface WalletBitcoinBalance {
  confirmed: number;
  unconfirmed: number;
  total: number;
}

export interface WalletBitcoinAddressSummary extends WalletBitcoinBalance {
  address: string;
  txCount: number;
  /** Drives the device's gap-limit discovery. */
  used: boolean;
  /** Not synced yet (no balance yet); the client asks again. */
  syncing?: boolean;
}

export interface WalletBitcoinAccountUtxo {
  txid: string;
  vout: number;
  value: number;
  address: string;
  confirmed: boolean;
  height: number | null;
  confirmations: number;
}

export type WalletBitcoinDirection = 'incoming' | 'outgoing' | 'self';

export interface WalletBitcoinHistoryEntry {
  txid: string;
  confirmed: boolean;
  /** Typed nullable for unconfirmed transactions. */
  height: number | null;
  /** Unix seconds; typed nullable for unconfirmed transactions. */
  time: number | null;
  confirmations: number;
  /** Signed satoshis from the wallet's point of view. */
  netAmount: number;
  fee: number;
  direction: WalletBitcoinDirection;
}

export interface WalletBitcoinAccount {
  blockchain: WalletBitcoinBlockchain;
  tipHeight: number;
  balance: WalletBitcoinBalance;
  addresses: WalletBitcoinAddressSummary[];
  utxos: WalletBitcoinAccountUtxo[];
  /** First Esplora page per address, merged and cut at `historyLimit`; not paginated. */
  history: WalletBitcoinHistoryEntry[];
  historyLimit: number;
  /** `false` when older transactions exist. */
  historyComplete: boolean;
}

/** `GET /wallet/bitcoin/:blockchain/fees` (bearer). Whole sat/vB for 1, 6 and 144 blocks. */
export interface WalletBitcoinFees {
  blockchain: WalletBitcoinBlockchain;
  source: 'esplora' | 'fallback';
  unit: 'sat/vB';
  rates: { fast: number; normal: number; slow: number };
}

export type WalletBitcoinFeeRateChoice = 'fast' | 'normal' | 'slow';

interface WalletBitcoinPrepareBase {
  /** 1..50 own P2WPKH addresses whose UTXOs may be spent. */
  addresses: string[];
  changeAddress: string;
  destination: string;
  /** Integer satoshis as a decimal string, or `max` (everything spendable, no change). */
  amount: string;
  /** Default `true`. */
  rbf?: boolean;
  /** Default `false`. */
  includeUnconfirmed?: boolean;
  /** Default `false`. */
  allowOwnDestination?: boolean;
}

/** `POST /wallet/bitcoin/:blockchain/prepare` (bearer): `feeRate` XOR `feeRateSatPerVb`. */
export type WalletBitcoinPrepareRequest = WalletBitcoinPrepareBase &
  ({ feeRate?: WalletBitcoinFeeRateChoice; feeRateSatPerVb?: never } | { feeRateSatPerVb: number; feeRate?: never });

export interface WalletBitcoinPrepareInput {
  txid: string;
  vout: number;
  value: number;
  /** The device signs input `i` with the key of `inputs[i].address`. */
  address: string;
}

export interface WalletBitcoinPrepareOutput {
  address: string;
  value: number;
  kind: 'destination' | 'change';
}

export interface WalletBitcoinPrepare {
  /** UUID; valid for 10 minutes. */
  prepareId: string;
  expiresAt: string;
  blockchain: WalletBitcoinBlockchain;
  /** Unsigned PSBT v0, base64; every input has `witnessUtxo`, no BIP-32 paths. */
  psbt: string;
  /** Submit only accepts a transaction with exactly this txid. */
  txid: string;
  destination: string;
  amount: number;
  fee: number;
  feeRate: number;
  change: number;
  changeAddress: string | null;
  /** Remainder below 294 sat that went into the fee. */
  changeAddedToFee: number;
  vsize: number;
  rbf: boolean;
  totalInput: number;
  uneconomicalUtxos: number;
  inputs: WalletBitcoinPrepareInput[];
  outputs: WalletBitcoinPrepareOutput[];
}

/** `POST /wallet/bitcoin/:blockchain/submit` (bearer): exactly one of `transactionHex` or `psbt` (signed). */
export type WalletBitcoinSubmitRequest = { prepareId: string } & (
  | { transactionHex: string; psbt?: never }
  | { psbt: string; transactionHex?: never }
);

export interface WalletBitcoinSubmitResponse {
  txid: string;
  prepareId: string;
  /** `true` for a repeat of an already submitted transaction (no second broadcast). */
  alreadySubmitted: boolean;
}

/** `POST /wallet/bitcoin/:blockchain/balance-history` (bearer). */
export interface WalletBitcoinBalanceHistoryRequest extends WalletBitcoinWalletSelector {
  /** 1..50 own addresses of the network; without them the registered descriptors of one wallet. */
  addresses?: string[];
  currency: WalletFiatCurrency;
  period: WalletHistoryPeriod;
}

export interface WalletBitcoinBalanceHistoryPoint {
  /** Unix seconds. */
  time: number;
  /** Balance in integer satoshis as a decimal string. */
  btc: string;
  /** Balance valued in the requested currency at `time`. */
  fiat: number;
}

export interface WalletBitcoinBalanceHistory {
  blockchain: WalletBitcoinBlockchain;
  currency: WalletFiatCurrency;
  period: WalletHistoryPeriod;
  /** At most 120 points. */
  points: WalletBitcoinBalanceHistoryPoint[];
  /** `false` when the history behind the points is incomplete. */
  complete: boolean;
  /** `false` on `Bitcoin`; `true` on `BitcoinTestnet4` and `BitcoinRegtest`, where the fiat values are test values. */
  testValue: boolean;
}

// --- Spark --------------------------------------------------------------------------------------------------
// The Breez SDK runs in the sync service of wallet-api; the device only signs (wallet-api docs/spark-spike.md). All
// Spark routes are bearer routes and answer 403 `WalletFamilyDisabled` while the spark family is off.
//
// SDK values inside `request.args`, `answer`, `package` and `signature` are JSON with two tagged forms: a byte array
// (`Uint8Array`) is `{ "$bytes": "<lower-case hex>" }`, a `bigint` is `{ "$bigint": "<decimal>" }`. The SDK's
// `number[]` byte fields stay plain arrays.

/** `PUT /wallet/spark/session` (bearer): starts or renews the device session. */
export interface WalletSparkStartSessionRequest {
  /** Compressed identity public key of account 1 (hex); must match the stored Spark address. */
  identityPublicKey: string;
}

export interface WalletSparkSessionView {
  live: boolean;
  startedAt: string;
  lastSeenAt: string;
}

/** Answer of `PUT /wallet/spark/session` and `GET /wallet/spark/state` (bearer). */
export interface WalletSparkState {
  session: WalletSparkSessionView | null;
  wallet: { status: string; errorCode: string | null; balanceSats: number | null; syncedAt: string | null };
}

/** The job of the sync service that caused a sign request. */
export type WalletSparkJob = 'session' | 'claim' | 'receive' | 'send';

/** `spark`: the SDK's `ExternalSparkSigner`; `breez`: its `ExternalBreezSigner`. */
export type WalletSparkSignerKind = 'spark' | 'breez';

/** One pending call of the sync service's signer proxy. */
export interface WalletSparkSignRequest {
  id: string;
  /** A string on the wire; anything but {@link WalletSparkJob} is refused by the device. */
  job: WalletSparkJob | string;
  /** Id of the receive or send request for the jobs `receive` and `send`, else null. */
  jobRef: string | null;
  signer: WalletSparkSignerKind | string;
  /** SDK signer method in camelCase, e.g. `signAuthenticationChallenge`. */
  method: string;
  /** `{ args: [...] }`, the method arguments in the JSON encoding above. */
  request: unknown;
  createdAt: string;
  expiresAt: string;
}

/** `GET /wallet/spark/sign-requests?waitSeconds=0..25` (bearer, long poll; also the session's heartbeat). */
export interface WalletSparkSignRequests {
  requests: WalletSparkSignRequest[];
}

/** `POST /wallet/spark/sign-requests/:id/answer` (bearer, 204): the method's result in the JSON encoding above. */
export interface WalletSparkAnswerRequest {
  answer: unknown;
}

/** Refusal codes the device sends; the server accepts any `^[a-z][a-z-]{0,39}$`. */
export type WalletSparkRefusalCode = 'policy' | 'unknown-method' | 'invalid-request' | 'user-declined' | 'locked';

/**
 * `POST /wallet/spark/sign-requests/:id/refusal` (bearer, 204), and `POST /wallet/spark/send/:id/refusal` (bearer; closes
 * a prepared send as `refused` and answers the send).
 */
export interface WalletSparkRefusalRequest {
  code: WalletSparkRefusalCode;
}

export interface WalletSparkPaymentsQuery {
  /** 0..10000, default 0. */
  offset?: number;
  /** 1..100, default 20. */
  limit?: number;
}

export interface WalletSparkPayment {
  id: string;
  direction: string;
  method: string;
  status: string;
  amountSats: number;
  feeSats: number;
  paidAt: string | null;
  details: unknown;
}

/** `GET /wallet/spark/payments?offset&limit` (bearer). */
export interface WalletSparkPayments {
  payments: WalletSparkPayment[];
}

/** `POST /wallet/spark/receive` (bearer). */
export interface WalletSparkCreateReceiveRequest {
  method: 'bolt11' | 'sparkAddress';
  amountSats?: number;
  /** At most 639 characters. */
  description?: string;
}

/** Answer of `POST /wallet/spark/receive` and `GET /wallet/spark/receive/:id` (bearer). */
export interface WalletSparkReceive {
  id: string;
  method: 'bolt11' | 'sparkAddress' | string;
  amountSats: number | null;
  description: string | null;
  /** `requested`, `ready` or `failed`. */
  status: 'requested' | 'ready' | 'failed' | string;
  paymentRequest: string | null;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

/** `POST /wallet/spark/send` (bearer). */
export interface WalletSparkCreateSendRequest {
  /**
   * What the user pasted or scanned: a mainnet Spark address or a mainnet BOLT11 invoice (an optional `lightning:`
   * prefix is dropped). Anything else is refused with 400 `SparkDestinationUnsupported`.
   */
  destination: string;
  amountSats?: number;
}

/**
 * `publishing`: the sync service is publishing the signed package; `unknown`: the outcome of a publish is not known
 * yet and is settled from the wallet's payments, never by publishing again.
 */
export type WalletSparkSendStatus =
  | 'requested'
  | 'prepared'
  | 'signed'
  | 'publishing'
  | 'published'
  | 'unknown'
  | 'failed'
  | 'refused'
  | 'expired';

/** Answer of `POST /wallet/spark/send` and `GET /wallet/spark/send/:id` (bearer). */
export interface WalletSparkSend {
  id: string;
  destination: string;
  amountSats: number | null;
  status: WalletSparkSendStatus | string;
  /** The SDK's `UnsignedTransferPackage` in the JSON encoding above, while `prepared`. */
  package: unknown;
  amountSat: number | null;
  feeSat: number | null;
  /** The SDK's `TransferTarget`. */
  target: unknown;
  paymentId: string | null;
  errorCode: string | null;
  createdAt: string;
  preparedAt: string | null;
  signedAt: string | null;
  publishedAt: string | null;
  expiresAt: string | null;
  updatedAt: string;
}

/** `POST /wallet/spark/send/:id/signature` (bearer): the SDK's `TransferSignature` in the JSON encoding above. */
export interface WalletSparkSendSignatureRequest {
  signature: { type: 'transfer'; signed: unknown };
}

// --- Proxies ------------------------------------------------------------------------------------------------

/** JSON-RPC request or batch item for `POST /wallet/evm/:chainId/rpc`. */
export interface WalletEvmRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown[];
}
