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
  MUTINYNET,
} from './config/environment';
export type { WalletEnv, BitcoinNetwork, SparkNetwork, EvmNetworkKind, WalletNetworks } from './config/environment';
export {
  WALLET_API_BITCOIN_BLOCKCHAINS,
  walletApiBitcoinNetwork,
  walletApiBitcoinNetworkForMode,
  bitcoinNetworkOf,
  bitcoinNetworksOf,
} from './config/wallet-api';
export {
  SPARK_NETWORKS,
  SPARK_NETWORK_NAMES,
  DEFAULT_SPARK_NETWORK,
  isSparkNetwork,
  knownSparkNetwork,
  checkSparkNetwork,
  sparkNetworkOf,
  sparkNetworkOfAddress,
} from './config/spark-network';
export type { SparkNetworkParams, SparkNetworkGate, SparkOperator, SparkOperatorSet } from './config/spark-network';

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
// A 2-of-3 multisig of own keys (`docs/own-key-wallets.md` of DFXswiss/app): the wallet, its PSBTs and its signers.
export { MULTISIG_THRESHOLD, MultisigWallet } from './multisig/multisig-wallet';
export type { MultisigAddress, MultisigKey } from './multisig/multisig-wallet';
export { describeMultisigPsbt, signMultisigPsbt } from './signing/multisig-psbt';
export type {
  MultisigPsbtInput,
  MultisigPsbtOutput,
  MultisigPsbtSummary,
  MultisigSignContext,
  RequireLive,
} from './signing/multisig-psbt';
export { KeyRingMultisigSigner, signMultisigKeyProof } from './signing/multisig-signer';
export type { MultisigKeyProof, MultisigSigner } from './signing/multisig-signer';
// EVM transactions (README "EVM transactions"): checked against the confirmed intent, then signed; no other EVM signer.
export {
  EVM_NETWORKS,
  EVM_SIMULATED_NETWORKS,
  EVM_SIMULATED_TOKENS,
  evmNetworksOf,
  findEvmNetwork,
  findEvmToken,
} from './evm/evm-networks';
export type { EvmNetwork, EvmToken, EvmTransactionType } from './evm/evm-networks';
export { EVM_TOKENS } from './evm/evm-tokens';
export type { EvmCancelIntent, EvmIntent, EvmSpeedUpIntent, EvmTransferIntent } from './evm/evm-intent';
export { EVM_WITHDRAW_ALL } from './evm/evm-deuro-frankencoin';
export type {
  EvmDeuroFrankencoinIntent,
  EvmExchangeIntent,
  EvmExchangeRoute,
  EvmExchangeSpeedUpIntent,
  EvmExchangeStep,
  EvmSavingsIntent,
  EvmSavingsSpeedUpIntent,
  EvmSavingsStep,
  EvmSavingsVersion,
} from './evm/evm-deuro-frankencoin';
export { checkEvmTransaction } from './evm/evm-check';
export type { EvmTransactionSummary, PreparedEvmTransaction } from './evm/evm-check';
export { signEvmTransaction } from './evm/evm-signer';
export type { EvmSignRequest, SignedEvmTransaction } from './evm/evm-signer';
// The device's own reading of a scanned EVM address or ERC-681 text (README "EVM destination").
export { bindEvmDestination, EvmDestinationMismatchError, readEvmDestination } from './evm/evm-destination';
export type {
  EvmAddressDestination,
  EvmDestination,
  EvmDestinationAnswer,
  EvmDestinationMismatch,
  EvmPaymentDestination,
} from './evm/evm-destination';
// Payments on the EVM networks through wallet-api (README "EVM send flow").
export { EvmPaymentRefusedError, EvmSend, EvmSubmitError } from './session/evm-send';
export type {
  EvmPaymentReview,
  EvmReplaceParams,
  EvmReviewer,
  EvmSendOptions,
  EvmSendParams,
  EvmSendResult,
  EvmSpeedUpParams,
  SignedEvmPayment,
} from './session/evm-send';
export type { EvmKeptPayment } from './evm/evm-payment';
export { EVM_CONFIRMATION_DOMAIN, evmConfirmationDigest } from './evm/evm-confirmation';
export type { ConfirmableEvmPayment, EvmTransactionConfirmer } from './evm/evm-confirmation';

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
// The passkey confirmation of a Spark send (wallet-api feature `transactionPasskeyConfirmation`).
export {
  PasskeyDeclinedError,
  SPARK_CONFIRMATION_CHALLENGE_LIFETIME_MS,
  SPARK_CONFIRMATION_REFRESH_MS,
  SPARK_SEND_CONFIRMATION_DOMAIN,
  SparkConfirmationRestartError,
  SparkSendApproval,
  checkSparkSendConfirmationChallenge,
  isTransactionConfirmationRequired,
  sparkSendConfirmationDigest,
} from './spark/device/spark-send-confirmation';
export type {
  ConfirmableSparkSend,
  PreparedSparkConfirmation,
  SparkSendApprovalOptions,
  SparkTransactionConfirmer,
} from './spark/device/spark-send-confirmation';
export type { RecoveryExport, WalletApiAuthDeps, WalletApiAuthResult } from './session/wallet-api-auth';
export {
  BitcoinConfirmationError,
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
  BitcoinPaymentParams,
  BitcoinSendParams,
  BitcoinAccountSendParams,
  BitcoinSendResult,
  BitcoinPrepareExpectation,
  BitcoinAccountPrepareExpectation,
  BitcoinVsizeEstimate,
  PreparedBitcoinAccountSend,
  PreparedBitcoinCancel,
  PreparedBitcoinChildPaysForParent,
  PreparedBitcoinReplaceByFee,
  PreparedBitcoinSend,
  PreparedBitcoinSpeedUp,
  BitcoinSpeedUpOptions,
  BitcoinSpeedUpTarget,
  BeforeSignAccountCheck,
  BeforeSignCheck,
  ConfirmableBitcoinPayment,
  SubmittableBitcoinPayment,
  TransactionConfirmer,
} from './session/bitcoin-send';
// Paying an OpenCryptoPay link on Bitcoin on-chain (wallet-api feature `openCryptoPay`), through `BitcoinSend`.
export { openCryptoPayRecoveryApi, openCryptoPaySendApi, openCryptoPaySendParams } from './session/open-crypto-pay';
export type { OpenCryptoPayRecoveryOptions, OpenCryptoPaySendOptions } from './session/open-crypto-pay';
export {
  estimateMultisigVsize,
  MultisigConfirmationError,
  MultisigSend,
  MultisigSubmitError,
  verifyMultisigPrepare,
} from './session/multisig-send';
export type {
  BeforeSignMultisigCheck,
  MultisigPrepareExpectation,
  MultisigSendOptions,
  MultisigSendParams,
  MultisigSendResult,
  MultisigSendWallet,
  MultisigSigners,
  MultisigSignProgress,
  PreparedMultisigSend,
  SignedMultisigTransaction,
  SubmittableMultisigPayment,
} from './session/multisig-send';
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
export {
  confirmWithPassword,
  emailEvmConfirmer,
  emailPasswordConfirmer,
  emailSparkSendConfirmer,
} from './email-wallet/email-confirmation';
export type { EmailPasswordPrompt } from './email-wallet/email-confirmation';
// Wallet management (wallet-api `walletManagement`): watch-only wallets and private keys encrypted on this device.
export { looksLikePlaintextSecret, parseExtendedPublicKey, parseWif, wifPublicKeyHex } from './wallet-management/keys';
export type { ParsedExtendedPublicKey, ParsedWif } from './wallet-management/keys';
export { importPreview, parseAccountDescriptor, recognizeWalletImport } from './wallet-management/recognize';
export type { ImportPreview, RecognizedImport, UnsupportedImportReason } from './wallet-management/recognize';
export { hardwareCanShowAddress, walletReceiveAddress } from './wallet-management/xpub-wallet';
export type { WalletReceiveAddress } from './wallet-management/xpub-wallet';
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
// to wallet-api; on the Spark network wallet-api's config names, mainnet by default). The loader itself is not exported: the SDK's signer module is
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
  SPARK_SIGNER_CALL_TIMEOUT_MS,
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
export {
  SPARK_IDENTITY_PROOF_TITLE,
  sparkIdentityProofMessage,
  sparkProofBytes,
  containsSparkIdentityProofTitle,
  sparkIdentitySignatureHex,
  proveSparkIdentity,
  signSparkIdentityProof,
  withSparkIdentityProof,
} from './spark/device/spark-identity-proof';
export type { SparkIdentityProofRequest } from './spark/device/spark-identity-proof';
export {
  SPARK_SIGN_JOBS,
  BREEZ_PATH_ALLOW_LIST,
  SPARK_MAX_RECEIVE_PREPARATIONS,
  decideSignRequest,
} from './spark/device/spark-sign-policy';
export {
  SPARK_LOGIN_CHALLENGE_MAX_SKEW_SECONDS,
  parseSparkLoginChallenge,
  sparkLoginChallengeRefusal,
} from './spark/device/spark-login-challenge';
export type { SparkLoginChallenge, SparkLoginChallengeRefusal } from './spark/device/spark-login-challenge';
export { SPARK_CLAIM_JOBS, SPARK_MAX_OPEN_CLAIMS, SparkClaimRule } from './spark/device/spark-claim-rule';
export { sparkClaimLeafIds, sparkTransferLeafIds, sparkTransferLeafKeysBound } from './spark/device/spark-leaf-rule';
export {
  SPARK_MAX_JOB_SIGHASHES,
  SPARK_MAX_SIGHASH_JOBS,
  SPARK_SWAP_MAX_SATS,
  SPARK_SWAP_TOO_LARGE_MESSAGE,
  SparkSighashError,
  SparkSighashRule,
  checkSparkDirectTx,
  checkSparkSendValue,
  checkSparkSwapValue,
  sparkExpectedSighashes,
} from './spark/device/spark-sighash-rule';
export type { SparkExpectedSighash, SparkSighashMismatch } from './spark/device/spark-sighash-rule';
export { SPARK_MAX_HELD_LEAVES, SparkHeldLeafRule } from './spark/device/spark-held-leaf-rule';
export {
  SPARK_DIRECT_FEE_SATS,
  buildSparkRefunds,
  buildSparkTx,
  parseSparkTx,
  sparkClaimSequences,
  sparkDirectValue,
  sparkHtlcScript,
  sparkKeyScript,
  sparkPrevout,
  sparkTransferSequences,
  buildSparkNodeTxs,
  sparkTimelock,
  SPARK_INITIAL_SEQUENCES,
  SPARK_ZERO_SEQUENCES,
} from './spark/device/spark-refund-tx';
export {
  buildSparkRenewal,
  sparkRenewalSighashes,
  SPARK_DECREMENT_MIN_TIMELOCK,
  SPARK_NODE_RENEWAL_TIMELOCK,
} from './spark/device/spark-renewal';
export type { SparkRenewalJob, SparkRenewalTx } from './spark/device/spark-renewal';
export type {
  SparkBuiltTx,
  SparkNodeTxs,
  SparkParsedTx,
  SparkPrevout,
  SparkRefundSequences,
  SparkRefundTx,
  SparkRefundVariant,
  SparkTxInput,
  SparkTxOutput,
} from './spark/device/spark-refund-tx';
export { SPARK_MAX_ANSWER_BYTES, sparkClaimSigningPayload } from './spark/device/spark-claim-payload';
export { checkSparkClaimRequest, checkSparkOperatorRecipients } from './spark/device/spark-operators';
export type { SparkOperatorMismatch } from './spark/device/spark-operators';
export type {
  LightningAddressBinding,
  SparkSignJob,
  StartedReceive,
  SparkSignContext,
  DecodedSignRequest,
  SparkRefusalReason,
  SparkSignDecision,
} from './spark/device/spark-sign-policy';
export { SPARK_SSP_IDENTITY_PUBLIC_KEY } from './spark/device/spark-ssp';
export {
  BOLT11_DEFAULT_EXPIRY_SECONDS,
  BOLT11_MAX_EXPIRY_SECONDS,
  BOLT11_MAX_LENGTH,
  BOLT11_MIN_DATA_WORDS,
  bolt11DescriptionHash,
  bolt11ExpiresAt,
  bolt11ExpirySeconds,
  bolt11PaymentHash,
  bolt11Timestamp,
  decodeBolt11,
  msatToSats,
} from './spark/device/bolt11';
export {
  DFX_PAYMENT_TEXT,
  SPARK_LNURL_DIRECT_HOSTS,
  SPARK_LNURL_LOCAL_HOSTS,
  SparkLnurlMismatchError,
  SparkLnurlUnreachableError,
  checkSparkLnurlDirect,
  checkSparkLnurlInvoice,
  checkSparkLnurlInvoiceSend,
  checkSparkLnurlOffer,
  checkSparkLnurlSend,
  checkSparkLnurlStillValid,
  fetchSparkLnurlInvoice,
  fetchSparkLnurlPayRequest,
  sparkLnurlDirectHost,
  sparkLnurlDirectRequest,
  sparkLnurlPayRequestUrl,
  sparkLnurlServerHost,
  readSparkLnurlTarget,
} from './spark/device/spark-lnurl-check';
export type {
  SparkLnurlCheck,
  SparkLnurlDirectCheck,
  SparkLnurlInvoiceCheck,
  SparkLnurlMismatch,
  SparkLnurlPayRequest,
  SparkLnurlTarget,
} from './spark/device/spark-lnurl-check';
// The binding of a payment to what the user scanned: the device reads the scanned text itself (README "Scanned
// destination").
export {
  SparkDestinationMismatchError,
  bindSparkScannedDestination,
  checkSparkScannedSend,
  readSparkScannedDestination,
} from './spark/device/spark-scanned-destination';
export type {
  SparkBoundDestination,
  SparkScannedBip21,
  SparkScannedBitcoin,
  SparkScannedDestination,
  SparkScannedLightning,
  SparkScannedMismatch,
  SparkScannedOptions,
} from './spark/device/spark-scanned-destination';
// The wallet's own Lightning address (wallet-api docs/lightning-address.md): its name, and the one message it signs.
export {
  LIGHTNING_ADDRESS_DOMAINS,
  LIGHTNING_ADDRESS_NAME_LABEL,
  LIGHTNING_ADDRESS_NAME_LENGTH,
  LNURL_MESSAGE_PREFIX,
  LNURL_MESSAGE_VALIDITY_SECONDS,
  LNURL_MESSAGE_VERSION,
  checkLightningAddressRegister,
  isLnurlServerMessage,
  isSparkIdentityProofText,
  lightningAddressDescription,
  lightningAddressName,
  lightningAddressOf,
  lightningAddressRegisterMessage,
  normalizeLightningAddressDomain,
} from './spark/lightning-address';
export type { LightningAddressRegister, LightningAddressRegisterRefusal } from './spark/lightning-address';
export type { Bolt11Info } from './spark/device/bolt11';
export {
  SparkSendMismatchError,
  SPARK_FIAT_CURRENCIES,
  parseSparkDestination,
  confirmedAmountSats,
  fiatAmountCents,
  checkSparkFiatQuote,
  checkSparkSend,
  checkSparkSwapSend,
  byteArrayHex,
} from './spark/device/spark-send-check';
export type { SparkDestination, SparkSendConfirmation, SparkSendMismatch } from './spark/device/spark-send-check';
export {
  SPARK_POLL_WAIT_SECONDS,
  SPARK_DEFER_MS,
  SPARK_ADDRESS_READ_TIMEOUT_MS,
  SPARK_ADDRESS_RETRY_MAX_MS,
  SPARK_RECEIVE_FOLLOW_MS,
  SPARK_RECEIVE_FOLLOW_GRACE_MS,
  SPARK_SIGN_ANSWER_MARGIN_MS,
  SPARK_REQUEST_POLL_MS,
  SPARK_RECEIVE_TIMEOUT_MS,
  SPARK_SEND_PREPARE_TIMEOUT_MS,
  SPARK_MAX_STARTED,
  SPARK_MAX_RENEWED_SIGHASHES,
  SPARK_RENEWAL_MAX_SIGNATURES,
  SPARK_PARALLEL_KEY_ANSWERS,
  SPARK_SEND_FOLLOW_TIMEOUT_MS,
  SPARK_SEND_MAX_RENEWALS,
  SPARK_SEND_CREATE_ATTEMPTS,
  SPARK_SEND_CANCEL_CLOSE_MS,
  LIGHTNING_ADDRESS_MISMATCH,
  SparkDeviceSession,
  SparkSendOpenError,
  SparkSendUnboundError,
  SparkSendSignedError,
  forgetSparkSendRecords,
  SPARK_SEND_RECORD_KEEP_MS,
  SPARK_SEND_RECORD_MAX_MS,
  SparkFeeIncreasedError,
  SparkSwapTooLargeError,
  SparkSwapChangedError,
  SparkSendRateLimitedError,
  SparkSendGoneError,
  SparkSendCancelledError,
  SparkReceiveMismatchError,
  isSparkAnswerTooLarge,
  sparkSendResult,
} from './spark/device/spark-device-session';
export { SPARK_SEND_WAIT_SECONDS, SPARK_SEND_READ_TIMEOUT_MS } from './spark/device/spark-send-wait';
export type {
  SparkReceiveMismatch,
  SparkLightningAddressState,
  SparkDeviceStatus,
  SparkDeviceStopReason,
  SparkDeviceState,
  SparkSignOutcome,
  SparkDeviceSessionEvents,
  SparkDeviceSessionOptions,
  SparkPreparedSend,
  SparkSendRequest,
  SparkSendDecision,
  SparkSendStage,
  SparkSendProgress,
  SparkSendOutcome,
  SparkSendResult,
  SparkSendOptions,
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

// Waystone / P2MR regtest experiment (wallet-api switch `waystoneRegtest`) and the EXPERIMENTAL offline Waystone
// signing demo: the wallet glue. The P2MR, spend and signing logic lives in `@dfx.swiss/waystone`; the constants below
// are re-exported from it so an app needs only this package.
export { WaystoneRegtestExperiment } from './waystone/regtest-experiment';
export type {
  WaystoneCheck,
  WaystoneRegtestApi,
  WaystoneRegtestExperimentDeps,
  WaystoneRegtestReport,
} from './waystone/regtest-experiment';
export { runWaystoneOfflineDemo } from './waystone/offline-demo';
export type { WaystoneDemoOptions } from './waystone/offline-demo';
export { WAYSTONE_LIVE_MAX_FEE_SATS, WAYSTONE_LIVE_MIN_AMOUNT_SATS, WaystoneLiveWallet } from './waystone/live-wallet';
export type {
  WaystoneLiveAccount,
  WaystoneLiveAddress,
  WaystoneLiveApi,
  WaystoneLiveErrorCode,
  WaystoneLiveFaucet,
  WaystoneLiveFaucetEntry,
  WaystoneLiveKeyType,
  WaystoneLivePayment,
  WaystoneLiveSendRequest,
  WaystoneLiveSendResult,
  WaystoneLiveUtxo,
  WaystoneLiveWalletOptions,
} from './waystone/live-wallet';
// The wallet's stable Waystone test identity on the shared DEV network (one secp521r1 P2MR address per wallet, derived
// from its seed; DEV only, switch `waystoneRegtest`).
export {
  WAYSTONE_SHARED_CONFIRMATION_BLOCKCHAIN,
  WAYSTONE_SHARED_ENVS,
  WAYSTONE_SHARED_KEY_TYPE,
  WAYSTONE_SHARED_VERSION,
  WaystoneSharedWallet,
} from './waystone/shared-wallet';
export type {
  WaystoneSharedAddress,
  WaystoneSharedApi,
  WaystoneSharedConfirmer,
  WaystoneSharedErrorCode,
  WaystoneSharedKeyType,
  WaystoneSharedPayment,
  WaystoneSharedSendResult,
  WaystoneSharedWalletOptions,
} from './waystone/shared-wallet';
// The wallet's stable Waystone identity of the DFX test network v2 on the shared DEV network: the one key type
// secp256k1 + secp521r1 + SHRINCS (flag 0xa7), no other type and no fallback; it replaces `WaystoneSharedWallet` in the
// app (DEV only, switch `waystoneRegtest`).
export {
  WAYSTONE_TRIPLE_CONFIRMATION_BLOCKCHAIN,
  WAYSTONE_TRIPLE_ENVS,
  WAYSTONE_TRIPLE_MAX_FEE_RATE_SAT_VB,
  WAYSTONE_TRIPLE_VERSION,
  WaystoneTripleWallet,
  waystoneTripleSignedVsize,
} from './waystone/triple-wallet';
export type {
  WaystoneTripleAddress,
  WaystoneTripleApi,
  WaystoneTripleConfirmer,
  WaystoneTripleErrorCode,
  WaystoneTripleKeyType,
  WaystoneTripleOpenOptions,
  WaystoneTriplePayment,
  WaystoneTripleSendResult,
  WaystoneTripleWalletOptions,
} from './waystone/triple-wallet';
export { WAYSTONE_TRIPLE_KEY_TYPE } from '@dfx.swiss/waystone';
export {
  P2MR_SPEC,
  WAYSTONE_DEMO_ASSUMPTIONS,
  WAYSTONE_DEMO_KEY_TYPES,
  WAYSTONE_PROPOSAL_URL,
  WAYSTONE_UNSUPPORTED,
} from '@dfx.swiss/waystone';
export type {
  WaystoneDemoKeyType,
  WaystoneDemoReport,
  WaystoneUnsupported,
  WaystoneUnsupportedPart,
} from '@dfx.swiss/waystone';
