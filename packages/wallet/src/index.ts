// Public API. The Breez SDK's signer module is loaded lazily through `spark/loader.ts` only; nothing here imports it
// eagerly.

// Environment
export {
  WALLET_ENVS,
  isWalletEnv,
  RP_IDS,
  LOCAL_DEV_HOST,
  rpIdFor,
  SIGN_MESSAGE_PREFIX,
  WALLET_NETWORKS,
  BITCOIN_NETWORKS,
  isBitcoinNetwork,
  DEFAULT_REGTEST_ENVS,
  isRegtestAllowed,
} from './config/environment';
export type { WalletEnv, BitcoinNetwork, SparkNetwork, EvmNetworkKind, WalletNetworks } from './config/environment';
export { WALLET_API_BITCOIN_BLOCKCHAINS, walletApiBitcoinNetwork } from './config/wallet-api';

// Errors
export { WalletError, isWalletError } from './util/errors';

// Storage
export {
  WALLET_DB_NAME,
  MemoryKeyValueStore,
  IndexedDbKeyValueStore,
  createDefaultKeyValueStore,
} from './util/kv-store';
export type { KeyValueStore, IndexedDbKeyValueStoreOptions } from './util/kv-store';

// Derivation v1 (§7.1, §7.2)
export { DERIVATION_V1, PRF_OUTPUT_BYTES, prfInputV1, mnemonicFromPrfV1, normalizeMnemonicV1 } from './derivation/v1';
export { KeyRing } from './derivation/keyring';
export type {
  KeyRingOptions,
  BitcoinNetworkGate,
  BitcoinAccountInfo,
  BitcoinAccountKeys,
  BitcoinAddressInfo,
  SparkIdentityInfo,
} from './derivation/keyring';
export { BitcoinWatchAccount, WATCH_ACCOUNT_SCRIPT_TYPES } from './derivation/watch-account';
export type { BitcoinWatchAccountInput, WatchAccountScriptType } from './derivation/watch-account';
export type { BitcoinChain } from './derivation/bitcoin-keys';
export { BITCOIN_COIN_TYPE, BITCOIN_HRP } from './derivation/bitcoin-keys';
export { bitcoinAccountDescriptor, bitcoinSegwitAccountKey, descriptorChecksum } from './derivation/descriptor';
export type { BitcoinAccountDescriptors, BitcoinAccountSource } from './derivation/descriptor';
export { seedPublicData } from './derivation/public-data';
export type { SeedPublicData } from './derivation/public-data';
export { encodeSparkAddress, decodeSparkAddress } from './derivation/spark-keys';
export { seedCheck } from './derivation/seed-check';
export {
  RECOVERY_CHALLENGE_SIZE,
  RECOVERY_OPTION_COUNT,
  checkRecoveryWord,
  pickRecoveryChallenge,
  recoveryWordOptions,
  secureRandomIndex,
} from './derivation/recovery-challenge';
export type { RecoveryChallengeRandom } from './derivation/recovery-challenge';
export type { EvmAddress } from './derivation/evm-keys';

// Signing (§8.5, §9.3, D31)
export { LOGIN_TEMPLATES, buildLoginMessage } from './signing/login-messages';
export type { LoginTemplate } from './signing/login-messages';
export { LoginAutoSigner, LoginMessageMismatchError, eip191MessageHash } from './signing/auto-signer';
export { SPARK_LOGIN_TAG, sparkLoginDigestV1, verifySparkLogin } from './signing/spark-login';
export { bitcoinMessageMagicHash, verifyBitcoinMessage } from './signing/bitcoin-message';
export { isDfxLoginText } from './signing/login-text-guard';
export { bip322MessageHash, signBitcoinMessageBip322, verifyBip322Simple } from './signing/bip322';
export {
  MAX_FEE_RATE,
  bitcoinOutputScript,
  buildBitcoinSendPsbt,
  describeBitcoinPsbt,
  describeBitcoinPsbtKeys,
  finalizeSignedBitcoinPsbt,
  signBitcoinPsbt,
  bitcoinPsbtTxid,
} from './signing/bitcoin-psbt';
export type {
  BitcoinSpendableUtxo,
  BitcoinSendRequest,
  BitcoinPsbtKeys,
  BitcoinPsbtOutput,
  BitcoinPsbtSummary,
  BitcoinSendPsbt,
  ReplacedBitcoinPayment,
  SignedBitcoinTransaction,
} from './signing/bitcoin-psbt';
export { KeyRingPsbtSigner } from './signing/psbt-signer';
export type { BitcoinPsbtSigner, BitcoinPsbtSignContext } from './signing/psbt-signer';

// Passkey (§6, §8.3, §8.4, §11.4)
export {
  checkPasskeyPlatform,
  isInAppBrowser,
  openInSystemBrowser,
  iosInstalledVersion,
  androidInstalledVersion,
} from './passkey/platform';
export type { PlatformReport, PlatformHost } from './passkey/platform';
export { PasskeyCeremonies } from './passkey/ceremonies';
export type {
  CeremonyCredentials,
  CeremonyWindow,
  PendingSeedPasskey,
  CreatedSeedPasskey,
  CreatedPasswordPasskey,
  SeedAssertion,
} from './passkey/ceremonies';
export {
  PasskeyError,
  EmbeddedContextError,
  WrongOriginError,
  PlatformUnsupportedError,
  InAppBrowserError,
  PrfMismatchError,
  PrfUnavailableError,
  CeremonySupersededError,
  CeremonyCancelledError,
  UserActivationMissingError,
  InvalidWalletNameError,
  classifyWebAuthnError,
} from './passkey/errors';
export { WALLET_NAME_MAX_LENGTH, normalizeWalletName } from './passkey/wallet-name';
export type { WebAuthnErrorKind } from './passkey/errors';
export { CredentialCache } from './passkey/credential-cache';
export type { CachedPasskeyCredential, CredentialStorage } from './passkey/credential-cache';
export { passkeyDiagnostic } from './passkey/diagnostics';
export type { PasskeyDiagnostic, PasskeyDiagnosticInput } from './passkey/diagnostics';
export { credentialToJSON } from './passkey/webauthn-json';
export type { WebAuthnJson } from './passkey/webauthn-json';

// Providers (D8, D23, D32, §9.2)
export { ChainRegistry } from './providers/chain-registry';
export { DfxData, ProviderUnavailableError } from './providers/dfx-data';
export type { DfxDataOptions } from './providers/dfx-data';
export { PricePolicy, PRICE_STALE_MS } from './providers/price';
export type { PricePolicyOptions } from './providers/price';
export { Blocklists } from './providers/blocklist';
export { EsploraClient, normalizeEsploraUrl } from './providers/esplora';
export type { EsploraClientOptions, EsploraUtxo, EsploraAddressStats, FetchLike } from './providers/esplora';
export type { WalletSnapshot, SnapshotAsset, SnapshotBlocklists } from './providers/snapshot';

// Session and flows (§8, D5, X24)
export { PasskeyAuth, PasskeyRefusedError } from './session/passkey-auth';
export type { WalletState, AuthResult, PasskeyRefusal, RegisterExtras, PasskeyAuthDeps } from './session/passkey-auth';
export {
  TRANSACTION_CONFIRMATION_DOMAIN,
  WalletApiAuth,
  transactionConfirmationDigest,
} from './session/wallet-api-auth';
export type { RecoveryExport, WalletApiAuthDeps, WalletApiAuthResult } from './session/wallet-api-auth';
export {
  BitcoinSend,
  BitcoinSubmitError,
  bitcoinFeeRateSteps,
  estimateBitcoinVsize,
  FEE_RATE_STEP,
  INCREMENTAL_RELAY_FEE_RATE,
  MAX_CHANGE_ADDED_TO_FEE,
  MAX_PREPARE_FEE_RATE,
  MIN_FEE_RATE,
  RECEIVE_ADDRESS_COUNT,
  replacedBitcoinPayment,
  verifyBitcoinCancelPrepare,
  verifyBitcoinPrepare,
} from './session/bitcoin-send';
export type {
  BitcoinFeeRateBound,
  BitcoinSendOptions,
  BitcoinSendKeyOptions,
  BitcoinSendSignerOptions,
  BitcoinSendParams,
  BitcoinSendResult,
  BitcoinPrepareExpectation,
  BitcoinVsizeEstimate,
  PreparedBitcoinCancel,
  PreparedBitcoinChildPaysForParent,
  PreparedBitcoinReplaceByFee,
  PreparedBitcoinSend,
  PreparedBitcoinSpeedUp,
  BitcoinSpeedUpOptions,
  BitcoinSpeedUpTarget,
  ConfirmableBitcoinPayment,
  SubmittableBitcoinPayment,
  TransactionConfirmer,
} from './session/bitcoin-send';
// Speeding up an unconfirmed transaction (wallet-api feature `bitcoinSpeedUp`): the checks of this device.
export {
  MAX_SPEED_UP_VERSIONS,
  P2WPKH_OUTPUT_VBYTES,
  verifyBitcoinChildPaysForParentPrepare,
  verifyBitcoinSpeedUpPrepare,
} from './session/bitcoin-speed-up';
export type { BitcoinSpeedUpCheck, BitcoinSpeedUpExpectation } from './session/bitcoin-speed-up';
// Imported seeds (M-03 part B): existing BIP-39 words as further wallets, encrypted on this device before wallet-api
// stores them.
export {
  ENCRYPTED_SECRET_FORMAT_VERSION,
  ENCRYPTED_SECRET_MAX_SLOTS,
  EncryptedSecretUnreadableError,
  prfInputEncryptedSecretV1,
  deriveSlotKey,
  encryptSecret,
  decryptSecret,
  addSlot as addEncryptedSecretSlot,
  PASSPHRASE_KDF_LIMITS,
  PASSPHRASE_KDF_NEW_SLOT_MAX_MEMORY_KIB,
  checkPassphraseKdf,
  checkNewPassphraseKdf,
  passphraseKdfText,
  openDataKey,
  decryptPayload,
  slotRequest,
} from './encrypted-secret/encrypted-secret';
export type {
  EncryptedPayload,
  EncryptedSlot,
  EncryptedSecretContext,
  EncryptedSecretPurpose,
  EncryptedSecretUnreadableReason,
  PassphraseKdf,
  PassphraseSlotKey,
  SecretSlotKey,
  SlotKey,
} from './encrypted-secret/encrypted-secret';
// Password wallet (wallet-api `passwordWallet`): the seed of a passkey without PRF, under a personal password.
export {
  PASSPHRASE_KDF_DEFAULTS,
  PASSWORD_MIN_LENGTH,
  checkNewPassword,
  derivePassphraseKey,
  newPassphraseKdf,
  nobleArgon2id,
} from './encrypted-secret/passphrase';
export type { Argon2idFunction } from './encrypted-secret/passphrase';
export { passwordStrength } from './encrypted-secret/password-strength';
export type { PasswordStrength } from './encrypted-secret/password-strength';
export {
  DEVICE_UNLOCK_MAX_DAYS,
  DEVICE_UNLOCK_NAMESPACE,
  DEVICE_UNLOCK_USE_NAMESPACE,
  PasswordWallet,
  WALLET_SEED_ENTROPY_BYTES,
  decodeWalletSeedPlaintext,
  encodeWalletSeedPlaintext,
} from './password-wallet/password-wallet';
export type {
  PasswordChangeAssertion,
  PasswordChangeCommit,
  PasswordWalletDeps,
  PasswordWalletSession,
  WalletSeedPlaintext,
} from './password-wallet/password-wallet';
// E-mail and password accounts (wallet-api `emailPasswordLogin`): a password wallet that signs in without a passkey.
export { EMAIL_MAX_LENGTH, normalizeEmail } from './email-wallet/email-address';
export {
  EMAIL_CONFIRMATION_SIGNATURE_DOMAIN,
  EMAIL_CONFIRM_INFO,
  EMAIL_LOGIN_PROOF_INFO,
  deriveEmailCredentials,
  deriveEmailLoginProof,
  emailConfirmationMessage,
  signEmailConfirmation,
} from './email-wallet/email-keys';
export { EmailPasswordWallet } from './email-wallet/email-password-wallet';
export type { EmailPasswordWalletDeps, EmailWalletSignIn } from './email-wallet/email-password-wallet';
export { confirmWithPassword, emailPasswordConfirmer } from './email-wallet/email-confirmation';
export type { EmailPasswordPrompt } from './email-wallet/email-confirmation';
// Wallet management (wallet-api `walletManagement`): watch-only wallets and private keys encrypted on this device.
export { looksLikePlaintextSecret, parseExtendedPublicKey, parseWif, wifPublicKeyHex } from './wallet-management/keys';
export type { ParsedExtendedPublicKey, ParsedWif } from './wallet-management/keys';
export { importPreview, parseAccountDescriptor, recognizeWalletImport } from './wallet-management/recognize';
export type { ImportPreview, RecognizedImport, UnsupportedImportReason } from './wallet-management/recognize';
export {
  WalletManagement,
  buildPrivateKeyWalletRequest,
  decodePrivateKeyPlaintext,
  decryptPrivateKeyWallet,
  encodePrivateKeyPlaintext,
} from './wallet-management/wallet-management';
export type {
  ManagedWallet,
  PrivateKeyPlaintext,
  WalletManagementDeps,
  WalletManagementSession,
  WatchOnlyWalletOptions,
} from './wallet-management/wallet-management';
export {
  BIP39_LANGUAGES,
  BIP39_WORD_COUNTS,
  ImportMnemonicError,
  importMnemonicWords,
  isElectrumSeed,
  normalizeImportMnemonic,
  normalizeBip39Passphrase,
  suggestBip39Words,
} from './imported-seed/bip39';
export type { Bip39Language, ImportMnemonic, ImportMnemonicErrorCode } from './imported-seed/bip39';
export { IMPORT_SCRIPT_TYPES, IMPORT_SPENDABLE_TYPES } from './imported-seed/script-types';
export type { ImportScriptType } from './imported-seed/script-types';
export { importAccounts, importAddress } from './imported-seed/descriptors';
export type { ImportAccount } from './imported-seed/descriptors';
export { IMPORT_NAME_MAX_LENGTH, normalizeImportName } from './imported-seed/payload';
export { IMPORT_SEND_SCAN, ImportedWallets, MAX_IMPORTED_WALLETS } from './imported-seed/imported-wallets';
export type {
  ImportedWalletsDeps,
  ImportedWalletsSession,
  ImportedWalletEntry,
  OpenedImportedWallet,
} from './imported-seed/imported-wallets';
export { IdleLock } from './session/idle-lock';
export type { IdleDelay, IdleLockOptions } from './session/idle-lock';
export { TabLock } from './session/tab-lock';
export type { LockManagerLike } from './session/tab-lock';

// Spark device signer (the Breez SDK runs in the sync service of wallet-api; this device only signs and talks only
// to wallet-api; mainnet in every environment, D28). The loader itself is not exported: the SDK's signer module is
// loaded only behind the Spark switch (`SparkDeviceSession.connect` / `SparkDeviceSigner.open`).
export { SparkSdkUnavailableError } from './spark/loader';
export {
  SPARK_RETRY_BASE_MS,
  SPARK_RETRY_MAX_MS,
  SPARK_RETRY_JITTER,
  browserEnvironment,
  sparkRetryDelay,
} from './spark/environment';
export type { SparkEnvironment, BrowserScope } from './spark/environment';
export { SPARK_CODEC_MAX_DEPTH, encodeSparkJson, decodeSparkJson } from './spark/device/spark-codec';
export {
  SPARK_SIGNER_NETWORK,
  SPARK_ACCOUNT_NUMBER,
  SPARK_SIGNER_METHODS,
  BREEZ_SIGNER_METHODS,
  SparkDeviceSigner,
} from './spark/device/spark-device-signer';
export type {
  SparkSignerMethod,
  BreezSignerMethod,
  SparkSignerKind,
  SparkSdkLoaderLike,
  SparkDeviceSignerOptions,
} from './spark/device/spark-device-signer';
export { SPARK_SIGN_JOBS, BREEZ_PATH_ALLOW_LIST, decideSignRequest } from './spark/device/spark-sign-policy';
export type {
  SparkSignJob,
  StartedReceive,
  SparkSignContext,
  DecodedSignRequest,
  SparkRefusalReason,
  SparkSignDecision,
} from './spark/device/spark-sign-policy';
export { SPARK_SSP_IDENTITY_PUBLIC_KEY } from './spark/device/spark-ssp';
export { BOLT11_MAX_LENGTH, BOLT11_MIN_DATA_WORDS, decodeBolt11, msatToSats } from './spark/device/bolt11';
export type { Bolt11Info } from './spark/device/bolt11';
export {
  SparkSendMismatchError,
  parseSparkDestination,
  confirmedAmountSats,
  checkSparkSend,
  byteArrayHex,
} from './spark/device/spark-send-check';
export type { SparkDestination, SparkSendConfirmation, SparkSendMismatch } from './spark/device/spark-send-check';
export {
  SPARK_POLL_WAIT_SECONDS,
  SPARK_DEFER_MS,
  SPARK_REQUEST_POLL_MS,
  SPARK_RECEIVE_TIMEOUT_MS,
  SPARK_SEND_PREPARE_TIMEOUT_MS,
  SPARK_MAX_STARTED,
  SparkDeviceSession,
} from './spark/device/spark-device-session';
export type {
  SparkDeviceStatus,
  SparkDeviceStopReason,
  SparkDeviceState,
  SparkSignOutcome,
  SparkDeviceSessionEvents,
  SparkDeviceSessionOptions,
  SparkPreparedSend,
  SparkSendRequest,
} from './spark/device/spark-device-session';
export type {
  BreezSdkModule,
  SdkBytes,
  SdkExternalSigners,
  SdkLnurlPayRequestDetails,
  SdkPreparedTransfer,
  SdkPrepareTransferRequest,
  SdkSignerHandle,
  SdkTransferTarget,
  SdkUnsignedTransferPackage,
} from './spark/sdk-types';

// Waystone / P2MR regtest experiment (wallet-api switch `waystoneRegtest`): BIP-360 only, no broadcast.
export { P2MR_SPEC, WAYSTONE_PROPOSAL_URL, WAYSTONE_UNSUPPORTED } from './waystone/sources';
export type { WaystoneUnsupported, WaystoneUnsupportedPart } from './waystone/sources';
export {
  P2MR_MAX_DEPTH,
  P2MR_WITNESS_VERSION,
  TAPSCRIPT_LEAF_VERSION,
  decodeP2mrAddress,
  p2mrAddress,
  p2mrLeafHash,
  p2mrOutput,
  p2mrScriptPubKey,
  p2mrTree,
  verifyP2mrControlBlock,
} from './waystone/p2mr';
export type { P2mrLeaf, P2mrLeafInput, P2mrTree, P2mrTreeNode } from './waystone/p2mr';
export { checkP2mrInput, p2mrSigHash, signP2mrChecksigLeaf } from './waystone/p2mr-spend';
export type { P2mrPrevout, P2mrSpendCheck, P2mrSpendError, P2mrSigMsgInput } from './waystone/p2mr-spend';
export { parseRawTx, serializeRawTx } from './waystone/transaction';
export type { RawTx, RawTxInput, RawTxOutput } from './waystone/transaction';
export { WaystoneRegtestExperiment, waystoneRegtestSpend } from './waystone/regtest-experiment';
// EXPERIMENTAL offline Waystone signing demo: assumed leaf version, flags and secp521r1 scheme; no interoperability.
export {
  WAYSTONE_DEMO_ASSUMPTIONS,
  WAYSTONE_DEMO_HASH_TYPE,
  WAYSTONE_DEMO_KEY_TYPES,
  WAYSTONE_DEMO_LEAF_VERSION,
  checkWaystoneDemoInput,
  parseWaystoneDemoLeaf,
  runWaystoneOfflineDemo,
  waystoneDemoLeafScript,
} from './waystone/demo/offline-demo';
export type {
  WaystoneDemoKeyType,
  WaystoneDemoKeyTypeInfo,
  WaystoneDemoOptions,
  WaystoneDemoReport,
} from './waystone/demo/offline-demo';
export {
  P521_DEMO_PUBLIC_KEY_BYTES,
  P521_DEMO_SIGNATURE_BYTES,
  p521DemoPublicKey,
  p521DemoSign,
  p521DemoVerify,
} from './waystone/demo/p521-schnorr';
export type {
  WaystoneCheck,
  WaystoneRegtestApi,
  WaystoneRegtestExperimentDeps,
  WaystoneRegtestReport,
  WaystoneRegtestSpend,
} from './waystone/regtest-experiment';
