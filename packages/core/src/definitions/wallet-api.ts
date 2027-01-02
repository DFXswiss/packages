import { ApiException } from './error';

/**
 * Contract of DFXswiss/wallet-api, reached through the DFX API host under `/v1/wallet/*` (front-api routes
 * that prefix to wallet-api, everything else to the DFX backend). wallet-api sessions are wallet sessions,
 * not DFX customer sessions: a wallet token is never sent to the backend and a customer token never to
 * wallet-api. Errors are `{ statusCode, code, message }` and surface as `ApiException` with `code` set.
 */

/**
 * Bitcoin networks of the wallet-api Bitcoin endpoints. `BitcoinRegtest` never answers on PRD, with one exception: the
 * payment confirmation of a Waystone prepare names it as the chain (`WalletWaystoneLiveSubmitRequest.confirmation`).
 * `BitcoinMutinynet` is the public custom signet Mutinynet, the network of the testnet mode
 * (`WalletSettings.networkMode`).
 */
export type WalletBitcoinBlockchain = 'Bitcoin' | 'BitcoinTestnet4' | 'BitcoinRegtest' | 'BitcoinMutinynet';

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

/** The asset key of a price, chart or position route as a path segment; an empty key is refused like `.` and `..`. */
function walletAssetSegment(asset: string): string {
  if (asset === '') {
    throw new Error('Asset key is empty');
  }
  return walletSegment(asset);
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
  logout: 'wallet/logout',
  // The reload secret of the session (`sessionReloadSecret`).
  sessionReloadSecret: 'wallet/session/reload-secret',
  addresses: 'wallet/addresses',
  config: 'wallet/config',
  chains: 'wallet/chains',
  list: (id: string) => `wallet/lists/${walletSegment(id)}`,
  prices: 'wallet/prices',
  btcPriceHistory: (currency: WalletFiatCurrency, period: WalletHistoryPeriod) =>
    `wallet/prices/btc/history?currency=${encodeURIComponent(currency)}&period=${encodeURIComponent(period)}`,
  btcValue: (sats: string, currency: WalletFiatCurrency, blockchain?: WalletBitcoinBlockchain) =>
    `wallet/prices/btc/value?sats=${encodeURIComponent(sats)}&currency=${encodeURIComponent(currency)}${
      blockchain === undefined ? '' : `&blockchain=${encodeURIComponent(blockchain)}`
    }`,
  // The value of an amount of any asset of the registry (`fiatValues`).
  assetValue: (assetId: string, amount: string, currency: WalletFiatCurrency) =>
    `wallet/prices/value${walletQuery({ assetId, amount, currency })}`,
  // Price, chart and position of one asset; `asset` is the asset key, upper and lower case included.
  assetPrice: (asset: string) => `wallet/assets/${walletAssetSegment(asset)}/price`,
  assetPriceHistory: (asset: string, currency: WalletFiatCurrency, period: WalletHistoryPeriod) =>
    `wallet/assets/${walletAssetSegment(asset)}/price/history${walletQuery({ currency, period })}`,
  assetPosition: (asset: string, currency: WalletFiatCurrency, period: WalletHistoryPeriod) =>
    `wallet/assets/${walletAssetSegment(asset)}/position${walletQuery({ currency, period })}`,
  ensAddress: 'wallet/ens/address',
  ensName: 'wallet/ens/name',
  lnurl: 'wallet/lnurl',
  // The LNURL lookups of scan to pay (switch `walletLookups.lnurl` of wallet-api).
  lnurlLookups: 'wallet/lnurl/lookups',
  lnurlLookup: (id: string, waitSeconds?: number) =>
    `wallet/lnurl/lookups/${walletSegment(id)}${
      waitSeconds === undefined ? '' : `?waitSeconds=${encodeURIComponent(String(waitSeconds))}`
    }`,
  lnurlLookupRenew: (id: string) => `wallet/lnurl/lookups/${walletSegment(id)}/renew`,
  // Paying an OpenCryptoPay link (`openCryptoPay`).
  openCryptoPayPayments: 'wallet/open-crypto-pay/payments',
  openCryptoPayPayment: (id: string, waitSeconds?: number) =>
    `wallet/open-crypto-pay/payments/${walletSegment(id)}${walletQuery({ waitSeconds })}`,
  openCryptoPayRenew: (id: string) => `wallet/open-crypto-pay/payments/${walletSegment(id)}/renew`,
  openCryptoPaySelect: (id: string) => `wallet/open-crypto-pay/payments/${walletSegment(id)}/select`,
  openCryptoPayPrepare: (id: string) => `wallet/open-crypto-pay/payments/${walletSegment(id)}/prepare`,
  openCryptoPaySubmit: (id: string) => `wallet/open-crypto-pay/payments/${walletSegment(id)}/submit`,
  openCryptoPayRecoverPrepare: (id: string) => `wallet/open-crypto-pay/payments/${walletSegment(id)}/recover/prepare`,
  openCryptoPayRecoverSubmit: (id: string) => `wallet/open-crypto-pay/payments/${walletSegment(id)}/recover/submit`,
  lightningAddress: (address: string) => `wallet/lightning-address/${walletSegment(address)}`,
  diagnostics: 'wallet/diagnostics',
  esplora: (blockchain: WalletBitcoinBlockchain, path: string) =>
    `wallet/esplora/${walletSegment(blockchain)}/${walletEsploraPath(path)}`,
  // Outdated: wallet-api has removed its JSON-RPC route and answers 404; the EVM routes below take its place.
  evmRpc: (chainId: number | string) => `wallet/evm/${walletSegment(String(chainId))}/rpc`,
  // The EVM networks (family `evm`): the account of the session, its payments and their fees.
  evmAccount: (network: WalletEvmNetworkId) => `wallet/evm/${walletSegment(network)}/account`,
  evmTransactions: (network: WalletEvmNetworkId, query: WalletEvmTransactionsQuery = {}) =>
    `wallet/evm/${walletSegment(network)}/transactions${walletQuery({
      limit: query.limit,
      cursor: query.cursor,
      assetId: query.assetId,
    })}`,
  evmFees: (network: WalletEvmNetworkId) => `wallet/evm/${walletSegment(network)}/fees`,
  evmPrepare: (network: WalletEvmNetworkId) => `wallet/evm/${walletSegment(network)}/prepare`,
  evmCancelPrepare: (network: WalletEvmNetworkId, prepareId: string) =>
    `wallet/evm/${walletSegment(network)}/prepare/${walletSegment(prepareId)}/cancel`,
  // The confirmation of one prepared payment (`transactionPasskeyConfirmation`).
  evmConfirmBegin: (network: WalletEvmNetworkId, prepareId: string) =>
    `wallet/evm/${walletSegment(network)}/prepare/${walletSegment(prepareId)}/confirm/begin`,
  evmSubmit: (network: WalletEvmNetworkId) => `wallet/evm/${walletSegment(network)}/submit`,
  evmPayment: (network: WalletEvmNetworkId, prepareId: string) =>
    `wallet/evm/${walletSegment(network)}/payments/${walletSegment(prepareId)}`,
  // A new version of a payment that was sent and is in no block yet.
  evmPrepareSpeedUp: (network: WalletEvmNetworkId, prepareId: string) =>
    `wallet/evm/${walletSegment(network)}/payments/${walletSegment(prepareId)}/speed-up`,
  evmPrepareCancel: (network: WalletEvmNetworkId, prepareId: string) =>
    `wallet/evm/${walletSegment(network)}/payments/${walletSegment(prepareId)}/cancel`,
  bitcoinAccount: (blockchain: WalletBitcoinBlockchain) => `wallet/bitcoin/${walletSegment(blockchain)}/account`,
  bitcoinFees: (blockchain: WalletBitcoinBlockchain) => `wallet/bitcoin/${walletSegment(blockchain)}/fees`,
  bitcoinPrepare: (blockchain: WalletBitcoinBlockchain) => `wallet/bitcoin/${walletSegment(blockchain)}/prepare`,
  bitcoinSubmit: (blockchain: WalletBitcoinBlockchain) => `wallet/bitcoin/${walletSegment(blockchain)}/submit`,
  bitcoinCancelPrepare: (blockchain: WalletBitcoinBlockchain, prepareId: string) =>
    `wallet/bitcoin/${walletSegment(blockchain)}/prepare/${walletSegment(prepareId)}/cancel`,
  bitcoinCheckPrepare: (blockchain: WalletBitcoinBlockchain, prepareId: string) =>
    `wallet/bitcoin/${walletSegment(blockchain)}/prepare/${walletSegment(prepareId)}/check`,
  // The passkey confirmation of one prepared payment (`transactionPasskeyConfirmation`).
  bitcoinConfirmBegin: (blockchain: WalletBitcoinBlockchain, prepareId: string) =>
    `wallet/bitcoin/${walletSegment(blockchain)}/prepare/${walletSegment(prepareId)}/confirm/begin`,
  // Cancelling a sent payment with a replacement (`bitcoinCancel`).
  bitcoinPrepareCancel: (blockchain: WalletBitcoinBlockchain, txid: string) =>
    `wallet/bitcoin/${walletSegment(blockchain)}/outgoing/${walletSegment(txid)}/cancel`,
  // Speeding up an unconfirmed transaction (`bitcoinSpeedUp`): a sent payment by replace-by-fee, an incoming one by a
  // child that pays for its parent.
  bitcoinPrepareSpeedUp: (blockchain: WalletBitcoinBlockchain, txid: string) =>
    `wallet/bitcoin/${walletSegment(blockchain)}/outgoing/${walletSegment(txid)}/speed-up`,
  bitcoinPrepareChildPaysForParent: (blockchain: WalletBitcoinBlockchain, txid: string) =>
    `wallet/bitcoin/${walletSegment(blockchain)}/incoming/${walletSegment(txid)}/speed-up`,
  bitcoinBalanceHistory: (blockchain: WalletBitcoinBlockchain) =>
    `wallet/bitcoin/${walletSegment(blockchain)}/balance-history`,
  bitcoinDescriptor: (blockchain: WalletBitcoinBlockchain) => `wallet/bitcoin/${walletSegment(blockchain)}/descriptor`,
  importedSeeds: 'wallet/imported-seeds',
  importedSeedSlots: (id: string) => `wallet/imported-seeds/${walletSegment(id)}/slots`,
  importedSeedDelete: (id: string) => `wallet/imported-seeds/${walletSegment(id)}/delete`,
  importedSeedSlotDelete: (id: string, slotId: string) =>
    `wallet/imported-seeds/${walletSegment(id)}/slots/${walletSegment(slotId)}/delete`,
  sparkIdentityChallenge: 'wallet/spark/identity-challenge',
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
  sparkSendRenew: (id: string) => `wallet/spark/send/${walletSegment(id)}/renew`,
  sparkSendConfirm: (id: string) => `wallet/spark/send/${walletSegment(id)}/confirm`,
  // The passkey confirmation of one prepared Spark send (`transactionPasskeyConfirmation`).
  sparkSendConfirmBegin: (id: string) => `wallet/spark/send/${walletSegment(id)}/confirm/begin`,
  /** `GET`: the sends that are not final, and those that became final in the last 24 hours. */
  sparkSendList: 'wallet/spark/sends',
  // What a scanned, pasted or typed text is and which family pays it (`destinationCheck`).
  destination: 'wallet/destination',
  sparkLightningAddress: 'wallet/spark/lightning-address',
  // Asset registry (switch `assetList`), portfolio (`portfolioHistory`), chain receipts (`chainReceipts`).
  assets: 'wallet/assets',
  // What can be swapped through DFX (`dfxSwap`).
  swapAssets: 'wallet/swap/assets',
  portfolio: 'wallet/portfolio',
  portfolioHistory: 'wallet/portfolio/history',
  bitcoinTransactionReceipt: (blockchain: WalletBitcoinBlockchain, txid: string) =>
    `wallet/bitcoin/${walletSegment(blockchain)}/transactions/${walletSegment(txid)}/receipt`,
  // Password wallet (`passwordWallet`).
  seed: 'wallet/seed',
  seedPasswordBegin: 'wallet/seed/password/begin',
  seedPassword: 'wallet/seed/password',
  // E-mail and password accounts (`emailPasswordLogin`, together with `passwordWallet`).
  emailPrelogin: 'wallet/email/prelogin',
  emailRegister: 'wallet/email/register',
  emailLogin: 'wallet/email/login',
  emailPassword: 'wallet/email/password',
  // Wallet management (`walletManagement`).
  wallets: 'wallet/wallets',
  walletsAddresses: 'wallet/wallets/addresses',
  walletsXpub: 'wallet/wallets/xpub',
  walletsXpubCandidates: 'wallet/wallets/xpub/candidates',
  walletsDescriptor: 'wallet/wallets/descriptor',
  walletsPrivateKey: 'wallet/wallets/private-key',
  walletSlots: (id: string) => `wallet/wallets/${walletSegment(id)}/slots`,
  walletSlotDelete: (id: string, slotId: string) =>
    `wallet/wallets/${walletSegment(id)}/slots/${walletSegment(slotId)}/delete`,
  walletDelete: (id: string) => `wallet/wallets/${walletSegment(id)}/delete`,
  // The name of a watch-only wallet (`walletNames`).
  walletName: (id: string) => `wallet/wallets/${walletSegment(id)}/name`,
  // The proof that binds an `xpub` wallet to the account as a device account (`walletManagement`, `hardwareWallets`).
  walletDeviceChallenge: (id: string) => `wallet/wallets/${walletSegment(id)}/device/challenge`,
  walletDevice: (id: string) => `wallet/wallets/${walletSegment(id)}/device`,
  // The settings of the account, its display currency (`walletSettings`).
  settings: 'wallet/settings',
  // The regtest-only Waystone/P2MR experiment (`waystoneRegtest`): no broadcast, synthetic keys and prevouts only.
  waystoneRegtestPrepare: 'wallet/waystone/regtest/prepare',
  waystoneRegtestVerify: 'wallet/waystone/regtest/verify',
  // The live Waystone path (`waystoneRegtest`): coins of a test network, which have no value.
  waystoneLiveAddress: 'wallet/waystone/regtest/live/address',
  waystoneLiveFaucet: 'wallet/waystone/regtest/live/faucet',
  waystoneLiveAccount: 'wallet/waystone/regtest/live/account',
  waystoneLivePrepare: 'wallet/waystone/regtest/live/prepare',
  waystoneLiveSubmit: 'wallet/waystone/regtest/live/submit',
  // DFX account link and merged history (`dfxHistory`), business receipts and CoinTracking export (`businessReceipts`).
  dfxLink: 'wallet/dfx-link',
  dfxLinkDelete: 'wallet/dfx-link/delete',
  history: 'wallet/history',
  historyEntry: (id: string) => `wallet/history/${walletSegment(id)}`,
  historyReceipt: (id: string) => `wallet/history/${walletSegment(id)}/receipt`,
  historyCoinTracking: 'wallet/history/export/cointracking',
  // Fiat balances of the linked DFX account (`fiatBalances`).
  fiat: 'wallet/fiat',
  // DFX Ultra, the watch-only 2-of-3 multisig account (`ultra`).
  ultraDescriptor: (blockchain: WalletBitcoinBlockchain) => `wallet/ultra/${walletSegment(blockchain)}/descriptor`,
  ultraDescriptorChallenge: (blockchain: WalletBitcoinBlockchain) =>
    `wallet/ultra/${walletSegment(blockchain)}/descriptor/challenge`,
  ultraDescriptorDelete: (blockchain: WalletBitcoinBlockchain) =>
    `wallet/ultra/${walletSegment(blockchain)}/descriptor/delete`,
  ultraAccount: (blockchain: WalletBitcoinBlockchain) => `wallet/ultra/${walletSegment(blockchain)}/account`,
  ultraPrepare: (blockchain: WalletBitcoinBlockchain) => `wallet/ultra/${walletSegment(blockchain)}/prepare`,
  ultraCombine: (blockchain: WalletBitcoinBlockchain) => `wallet/ultra/${walletSegment(blockchain)}/combine`,
  ultraSubmit: (blockchain: WalletBitcoinBlockchain) => `wallet/ultra/${walletSegment(blockchain)}/submit`,
};

/**
 * The query string of a wallet-api route (`?a=1&b=x`), every value percent-encoded; `undefined` values are left out,
 * and without any value it is empty.
 */
export function walletQuery(params: Record<string, string | number | undefined>): string {
  const parts = Object.entries(params)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

/** Error codes wallet-api answers with (`code` of the error body). Not exhaustive; unknown codes stay strings. */
export type WalletApiErrorCode =
  | 'SessionRequired'
  | 'SessionInvalid'
  | 'ChallengeInvalid'
  | 'ChallengeRateLimited'
  | 'RegistrationRateLimited'
  | 'PrfResultsRefused'
  | 'CrossDeviceRegistration'
  | 'PasskeyCredentialAlreadyRegistered'
  | 'PasskeyCredentialNotFound'
  | 'PasskeyCredentialRevoked'
  | 'LastCredential'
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
  // Feature `customFeeRate`: a `feeRateSatPerVb` outside `custom` of `GET fees`; the refusal carries `min` and `max`.
  | 'FeeRateOutOfRange'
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
  // 410: this prepared payment (a payment, a cancellation, a speed-up) can no longer be sent, prepare a new one. The
  // refusal names why in `reason` (`WalletPrepareExpiredReason`). For Bitcoin never because time passed; an older
  // wallet-api names no `reason` and also answers it once 10 minutes (DFX Ultra: 60) are over. An EVM payment has an end
  // (`expiresAt` of `WalletEvmPayment`).
  | 'PrepareExpired'
  // `POST prepare/:prepareId/cancel` of a payment that was submitted: it is never released.
  | 'PrepareAlreadySubmitted'
  | 'SubmitRateLimited'
  // `addresses` of a prepare (also of a speed-up) that belong to more than one wallet of the account.
  | 'AddressesOfSeveralWallets'
  | 'TransactionMismatch'
  // Feature `transactionPasskeyConfirmation`: a signed submit without `confirmation` (403), or with one wallet-api
  // refused (400: another payment, account or session, used, expired, no user verification, a revoked passkey).
  // Nothing was queued. A Spark send is confirmed before its signature: while the feature is on, `send/:id/confirm`
  // answers the same two codes for its `confirmation`, and `send/:id/signature` answers 403
  // `TransactionConfirmationRequired` for a package whose amount and fee were not confirmed there, and stores nothing.
  | 'TransactionConfirmationRequired'
  | 'TransactionConfirmationInvalid'
  // 409 of `confirm/begin` for an e-mail account that has no confirmation key yet (created before the key): the app asks
  // the user to sign in again, which sends the key (`isConfirmationKeyMissing`).
  | 'ConfirmationKeyMissing'
  | 'BroadcastRejected'
  | 'CurrencyInvalid'
  | 'PeriodInvalid'
  // 404 of the price, price history and position of an asset: no asset with this key is listed.
  | 'AssetNotFound'
  | 'WalletFamilyDisabled'
  | 'SparkAddressMissing'
  | 'SparkIdentityMismatch'
  | 'SparkIdentityProofRequired'
  | 'SparkIdentityProofInvalid'
  | 'SparkIdentityInUse'
  | 'SparkSessionRequired'
  | 'SparkRequestNotFound'
  | 'SparkRequestClosed'
  | 'SparkRequestExpired'
  | 'SparkAnswerTooLarge'
  | 'SparkTooManyOpenRequests'
  | 'SparkDestinationUnsupported'
  | 'SparkAmountRequired'
  | 'SparkInvoiceSendOpen'
  | 'SparkAmountConflict'
  | 'SparkAmountInvalid'
  | 'SparkInvoiceExpired'
  | 'SparkRequestIdConflict'
  // The destination check (`POST /wallet/destination`).
  | 'DestinationRateLimited'
  | 'DestinationUnrecognized'
  | 'DestinationUnsupported'
  | 'DestinationOtherNetwork'
  | 'DestinationExpired'
  // Paying an OpenCryptoPay link (`openCryptoPay`). 409 `OpenCryptoPayUnresolved`: an earlier payment of the same link
  // may still be paid, over whichever method, so no other one starts; also the answer to a second Spark send of a
  // payment. 409 `OpenCryptoPayMethodUnavailable`: also a prepare whose provider asks for a minimum fee rate wallet-api
  // does not pay. 410 `OpenCryptoPayExpired`: also a prepare or submit in the last 15 seconds of the quote.
  | 'OpenCryptoPayNotFound'
  | 'OpenCryptoPayNotReady'
  | 'OpenCryptoPayMethodUnavailable'
  | 'OpenCryptoPayUnresolved'
  | 'OpenCryptoPayNotRecoverable'
  | 'OpenCryptoPayExpired'
  | 'OpenCryptoPayRateLimited'
  // The payment life cycle (wallet-api docs/payment-lifecycle.md).
  | 'PaymentUnresolved'
  | 'PaymentNotSubmitted'
  | 'BroadcastFailed'
  | 'SignatureInvalid'
  | 'PsbtTooLarge'
  | 'TooManyUnconfirmedAncestors'
  | 'AddressNotOwned'
  | 'AccountSyncPending'
  | 'AccountRateLimited'
  | 'ChainSyncStale'
  | 'FeeEstimatesStale'
  | 'SpendLockBusy'
  | 'TooManyAddresses'
  | 'DescriptorNotRegistered'
  | 'DerivationUnknown'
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
  | 'ImportedSeedPaymentPending'
  | 'ImportedSeedRateLimited'
  | 'ImportIdInvalid'
  | 'WalletSelectorInvalid'
  | 'DescriptorInvalid'
  | 'DescriptorChecksumInvalid'
  | 'DescriptorKindNotSupported'
  | 'DescriptorRegisteredElsewhere'
  | 'DescriptorRegisteredInAccount'
  | 'DescriptorTypeRegistered'
  | 'TooManyDescriptors'
  // A feature that is deployed but switched off in this environment (`walletFeatures` of wallet-api): every route of
  // the feature answers 403 before any other work. `features` of `GET /wallet/config` lists the switches; the packages
  // learn that a feature is off from this code, and read `features` themselves only where a request to a switched-off
  // route must not be sent at all (`walletManagement` in a password change).
  | 'WalletFeatureDisabled'
  // The swap through DFX a payment pays (`dfxSwap`). 400: `swap` of a Bitcoin prepare or a Spark send is not a valid
  // {@link WalletPaymentSwap}, names the paid asset or one that `targets` of `GET /wallet/swap/assets` does not list at
  // that moment as its target, has an amount with more decimals than the target asset, comes together with a `sale`, or
  // is of a payment on a Bitcoin test network. A repeated Spark send with a known `clientRequestId` finds its send also
  // when the target is no longer listed.
  | 'SwapInvalid'
  // Portfolio and receipts.
  | 'PortfolioRateLimited'
  | 'PricesNotSynced'
  | 'ReceiptRateLimited'
  | 'TxidInvalid'
  | 'LanguageInvalid'
  | 'TransactionNotFound'
  | 'TransactionDropped'
  // Password wallet.
  | 'SeedProtectionInvalid'
  | 'SeedProtectionMismatch'
  | 'WalletSeedExists'
  | 'WalletSeedRateLimited'
  | 'KdfParametersTooWeak'
  | 'PassphraseSlotsMismatch'
  | 'PlaintextSecretRefused'
  | 'ChallengeLockBusy'
  // E-mail and password accounts. `EmailInvalid` (400): not `local@domain.tld`, white space or a control character, or
  // longer than 254 characters after NFC, trim and lower case.
  | 'EmailInvalid'
  | 'EmailTaken'
  | 'EmailLoginFailed'
  | 'EmailLoginRateLimited'
  // 503: wallet-api's e-mail login secrets are not set; the app treats it like the feature switched off.
  | 'EmailLoginNotConfigured'
  // 400: a login proof that is not 32 bytes in canonical base64url.
  | 'LoginProofInvalid'
  // 400: a confirmation public key (`confirmPublicKey` of register and login, `newConfirmPublicKey` of the password
  // change) that is not 32 bytes in canonical base64url.
  | 'ConfirmPublicKeyInvalid'
  // 409: the e-mail password change for an account that has no e-mail login (a passkey account).
  | 'EmailAccountRequired'
  // 400: a wallet name of the registration that is empty, longer than 64 characters or holds a control or format
  // character.
  | 'WalletNameInvalid'
  // Wallet management.
  | 'ExtendedKeyInvalid'
  | 'PublicKeyInvalid'
  | 'WalletNotFound'
  | 'TooManyWallets'
  | 'AddressInOtherWallet'
  | 'WalletPaymentPending'
  | 'PasskeyWalletNotRemovable'
  | 'WalletsRateLimited'
  | 'WalletFilterInvalid'
  | 'PasskeyNotConfigured'
  // Wallet names (`walletNames`): a name that is not 1 to 64 characters without control characters after trimming, and
  // a wallet whose kind keeps no name here (the passkey wallet, a seed, a private-key wallet).
  | 'WalletNameInvalid'
  | 'WalletNameNotSupported'
  // Own-key wallets (device accounts and Ultra key sets): 409 for a `prepare` of a wallet that is not bound to the
  // account, 400 for a proof that is wrong, used or expired, 429 for a sixth open challenge of the account; for a key set
  // another account has bound, 409 while only one of its keys signed, and 400 for two keys of one device.
  | 'ProofRequired'
  | 'SecondProofRequired'
  | 'KeyFingerprintRepeated'
  | 'ProofInvalid'
  | 'ProofRateLimited'
  // Wallet settings (`walletSettings`): 400 for a currency other than CHF, EUR or USD (`CurrencyInvalid`), an
  // `expertMode` that is no boolean, a `networkMode` other than `mainnet` or `testnet`, `testnet` without expert mode
  // (`NetworkModeRequiresExpertMode`, also when expert mode is switched off while the testnet mode stays) and a request
  // without any setting (`SettingsEmpty`); 429 `WalletSettingsRateLimited`.
  | 'ExpertModeInvalid'
  | 'NetworkModeInvalid'
  | 'NetworkModeRequiresExpertMode'
  | 'SettingsEmpty'
  | 'WalletSettingsRateLimited'
  // The Waystone regtest experiment (`waystoneRegtest`): 400 for a public key that is no valid Wayscript key or a
  // malformed verify request, 429 for the per-account budget, 403 where the environment serves no `BitcoinRegtest`.
  | 'WaystonePublicKeyInvalid'
  | 'WaystoneRequestInvalid'
  | 'WaystoneRateLimited'
  | 'WaystoneRegtestUnavailable'
  // The live Waystone regtest path (`waystoneRegtest`, `/wallet/waystone/regtest/live/*`).
  // 503: the node does not answer or follows other rules, or the request does not name the `rulesVersion` of wallet-api.
  | 'WaystoneNodeUnavailable'
  | 'WaystoneAddressMismatch'
  // 400: a key type of a lower `rulesVersion`.
  | 'WaystoneKeyTypeRetired'
  // The shared mode: 400 for a registration without `stableAddress: true`, 409 for another stable address of the account.
  | 'WaystoneStableAddressRequired'
  | 'WaystoneStableAddressLocked'
  // 409: faucet, prepare or submit before the address is registered.
  | 'WaystoneAddressMissing'
  // 400: an amount that is no whole number of sats or below the smallest payment.
  | 'WaystoneAmountInvalid'
  | 'WaystoneFaucetLimited'
  // 403: the shared network has no faucet (`faucet.available` false).
  | 'WaystoneFaucetUnavailable'
  | 'WaystoneDestinationInvalid'
  | 'WaystoneUtxoLocked'
  | 'WaystoneInsufficientFunds'
  | 'WaystonePrepareExpired'
  | 'WaystonePrepareUsed'
  // 409: a prepare of a lower `rulesVersion`.
  | 'WaystonePrepareStale'
  // 404: a submit of a prepare wallet-api does not know (or no longer keeps).
  | 'WaystonePrepareNotFound'
  | 'WaystoneTransactionMismatch'
  | 'WaystoneWitnessInvalid'
  // DFX account link and merged history, business receipts.
  | 'DfxCredentialInvalid'
  | 'DfxLinkActive'
  | 'DfxLinkNotConfigured'
  | 'DfxHistoryRateLimited'
  | 'HistoryCursorInvalid'
  | 'HistoryEntryNotFound'
  | 'ScopeInvalid'
  // DFX Ultra.
  | 'PsbtCountInvalid'
  | 'SignatureRateLimited'
  // Cancelling a payment (`bitcoinCancel`).
  | 'PaymentNotFound'
  | 'PaymentConfirmed'
  | 'PaymentNotBroadcast'
  | 'PaymentNotCancellable'
  | 'CancelPending'
  | 'PaymentHasDescendants'
  | 'CancelNotAffordable'
  | 'PaymentCancelled'
  // Speeding up a transaction (`bitcoinSpeedUp`); `FeeRateTooLow` carries `min`, `PaymentSpedUp` `replacedBy`.
  | 'SpeedUpNotPossible'
  | 'PaymentAlreadyConfirmed'
  | 'PaymentSpentOnward'
  | 'PaymentNotReplaceable'
  | 'FeeRateTooLow'
  | 'SpeedUpSendsEverything'
  | 'ParentNotFound'
  | 'ParentConfirmed'
  | 'ParentReplaced'
  | 'ParentIsOutgoingPayment'
  | 'OutputNotSpendable'
  | 'OutputAlreadySpent'
  | 'OutputBelowCost'
  | 'AncestryUnknown'
  | 'ParentFeeSufficient'
  | 'PaymentSpedUp'
  // The EVM networks. 403 `WalletNetworkDisabled`: the network is switched off; 404 `EvmNetworkUnknown`: none of the
  // six; 409 `AddressNotRegistered`: the account has stored no EVM address (`PUT /wallet/addresses`, chain `ethereum`);
  // 400 `AssetUnsupported`: the asset is not one of this network that can be sent; 409 `NonceTaken`: another payment of
  // the address took the nonce, nothing was sent, prepare again.
  | 'WalletNetworkDisabled'
  | 'EvmNetworkUnknown'
  | 'AddressNotRegistered'
  | 'AssetUnsupported'
  | 'NonceTaken'
  // 422 of `GET /wallet/prices/value`: the asset has no price source.
  | 'AssetWithoutPrice';

/**
 * Whether `error` is wallet-api's refusal of a feature that is switched off in this environment (403
 * `WalletFeatureDisabled`). The app hides the feature then; the same request will be refused until a deploy switches
 * it on. Read by `code`, never by message.
 */
export function isWalletFeatureDisabled(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'WalletFeatureDisabled';
}

/**
 * Whether `error` says that the e-mail account has no confirmation key yet (409 `ConfirmationKeyMissing` of
 * `confirm/begin`): nothing was signed, and the app asks the user to sign in again, which sends the key
 * (`POST email/login` with `confirmPublicKey`). Reads the `code` of the error itself, of a refusal it carries
 * (`refusal.code`) and of its `cause` (an error that wraps it), never the message.
 */
export function isConfirmationKeyMissing(error: unknown): boolean {
  const codeOf = (value: unknown): unknown =>
    typeof value === 'object' && value !== null ? (value as { code?: unknown }).code : undefined;
  if (typeof error !== 'object' || error === null) return false;
  const { refusal, cause } = error as { refusal?: unknown; cause?: unknown };
  return [error, refusal, cause].some((value) => codeOf(value) === 'ConfirmationKeyMissing');
}

/**
 * Why a prepared payment can no longer be sent (`reason` of 410 `PrepareExpired`): `released`, given up by a cancel, by a
 * submit without a signed transaction, or with its imported wallet; `superseded`, a newer prepare of the account ended it
 * (also the oldest one when 20 are open); `inputsSpent`, a coin it spends is spent or no longer exists; `feeTooLow`, its
 * fee rate is below what the network accepts now. An older wallet-api names none, and a newer one can add values: treat
 * both as the general case and show the refusal's `userMessage`.
 */
export type WalletPrepareExpiredReason = 'released' | 'superseded' | 'inputsSpent' | 'feeTooLow';

/**
 * A refusal of a wallet-api payment route (`POST account`, `prepare`, `submit` of `/wallet/bitcoin/:blockchain/`),
 * read from the `ApiException` the client throws. `userMessage` is a sentence meant for the user (show it, never the
 * code); `retryable` says whether the same request can succeed when it is sent again; `prepareId` names the
 * payment that is still being sent (`PaymentUnresolved`); `min` and `max` are the bounds of a custom fee rate in
 * sat/vB (`FeeRateOutOfRange`; `FeeRateTooLow` of a speed-up carries `min` alone); `replacedBy` is the txid of the
 * speed-up that is in a block instead of the submitted transaction (`PaymentSpedUp`). `max` of `TooManyInputs` is the
 * highest amount in satoshis one payment of the Ultra wallet can send. `sendId` is the Spark send that holds an invoice (`SparkInvoiceSendOpen`).
 * `openCryptoPayId` is the OpenCryptoPay payment that is still being sent (`PaymentUnresolved`): read it with
 * `openCryptoPayPayment`.
 * `reason` says why a destination cannot be paid (`DestinationUnsupported`; {@link WalletDestinationUnsupportedReason})
 * or why a prepared payment can no longer be sent (`PrepareExpired`; {@link WalletPrepareExpiredReason}, an older
 * wallet-api names none), and the cause of another refusal that names one.
 */
export interface WalletApiRefusal {
  statusCode: number;
  code: WalletApiErrorCode | string;
  userMessage: string;
  retryable: boolean;
  prepareId?: string;
  min?: number;
  max?: number;
  replacedBy?: string;
  sendId?: string;
  openCryptoPayId?: string;
  reason?: WalletDestinationUnsupportedReason | WalletPrepareExpiredReason | string;
}

/**
 * The refusal of a wallet-api payment route, or `undefined` when `error` is none: another error, a network error,
 * a code outside wallet-api's catalog (`BadRequest`, `PayloadTooLarge`, `SessionRequired`, `SessionInvalid`,
 * `WalletFamilyDisabled`, `WalletNetworkDisabled` come without `userMessage` and `retryable`), or an answer of a
 * wallet-api that does not send them yet. Then nothing about a retry is known.
 */
export function walletApiRefusal(error: unknown): WalletApiRefusal | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { statusCode, code, userMessage, retryable, prepareId, min, max, replacedBy, sendId, openCryptoPayId, reason } =
    error as Partial<WalletApiRefusal>;
  if (
    typeof retryable !== 'boolean' ||
    typeof userMessage !== 'string' ||
    typeof code !== 'string' ||
    typeof statusCode !== 'number'
  ) {
    return undefined;
  }
  return {
    statusCode,
    code,
    userMessage,
    retryable,
    ...(typeof prepareId === 'string' ? { prepareId } : {}),
    // Fee rate bounds are multiples of 0.1 sat/vB (the lowest is 0.1), not whole numbers.
    ...(typeof min === 'number' && Number.isFinite(min) ? { min } : {}),
    ...(typeof max === 'number' && Number.isFinite(max) ? { max } : {}),
    ...(typeof replacedBy === 'string' ? { replacedBy } : {}),
    ...(typeof sendId === 'string' ? { sendId } : {}),
    ...(typeof openCryptoPayId === 'string' ? { openCryptoPayId } : {}),
    ...(typeof reason === 'string' ? { reason } : {}),
  };
}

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

/**
 * How the seed of a wallet account is protected, fixed at registration: `prf` (the default) derives it on the device
 * from the passkey's PRF output; `password` (a passkey without PRF, switch `passwordWallet`) stores a seed the device
 * drew and encrypted under a personal password (`GET`/`POST /wallet/seed`).
 */
export type WalletSeedProtection = 'prf' | 'password';

/** `POST /wallet/register/finish` (public). */
export interface WalletRegisterFinishRequest {
  challengeId: string;
  /** `RegistrationResponseJSON` of a platform authenticator, PRF results stripped. */
  response: WalletWebAuthnResponseJSON;
  /**
   * Absent means `prf`. Sent only for a password account: while the switch `passwordWallet` is off, a request that
   * carries it is refused with 403 `WalletFeatureDisabled` (never silently registered as `prf`); another value is 400
   * `SeedProtectionInvalid`.
   */
  seedProtection?: WalletSeedProtection;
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

/**
 * `POST /wallet/session/reload-secret` (bearer, switch `sessionReloadSecret`): the reload secret of the session of the
 * token, 32 random bytes in base64url without padding, the same for the whole session. wallet-api hands it out only
 * while the session is live (401 `SessionInvalid` afterwards) and erases it at sign-out and revocation. A device that
 * keeps something over a page reload encrypts it under this secret as well, and holds the secret in memory only.
 */
export interface WalletSessionReloadSecret {
  secret: string;
}

/** `POST /wallet/revoke/begin` (bearer). */
export type WalletRevokeBeginResponse = WalletAuthenticateBeginResponse;

/**
 * `POST /wallet/revoke/finish` (bearer). Revoking the last active passkey of the account needs `confirmLast: true`;
 * without it wallet-api answers 409 `LastCredential`; the passkey stays active and the challenge is used up, so a new
 * ceremony is needed.
 */
export interface WalletRevokeFinishRequest extends WalletAuthenticateFinishRequest {
  confirmLast?: boolean;
}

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
  /**
   * `true` on the only active passkey of the account, `false` on every other row (also on every row while two or more
   * passkeys are active or none is). A client warns before blocking that passkey from this field and does not count
   * the list itself (measure M-05). Absent from a wallet-api that does not send it yet; treat that as `false`.
   */
  lastActive?: boolean;
}

// --- Addresses ----------------------------------------------------------------------------------------------

/**
 * `PUT /wallet/addresses` (bearer); refused when the chain's family is off in `GET /wallet/config`. A `spark` address
 * is stored only with the proof that the device holds its identity key ({@link WalletSparkIdentityProof} for purpose
 * `address`): 400 `SparkIdentityProofRequired` without `challenge` or `signature`, 403 `SparkIdentityProofInvalid` for
 * a proof that does not hold. Other chains take neither field.
 *
 * An `ethereum` address is `0x` and 40 hex digits, all in lower case, all in upper case, or in mixed case with the
 * right EIP-55 checksum, and not the zero address. Any other text of 1 to 512 characters answers 400 `AddressInvalid`
 * with a `userMessage` and `retryable: false`; an address that is missing, empty, longer or no text answers 400
 * `BadRequest` without them. An account has one address per chain: the same `ethereum` address in another case answers
 * the stored one, another address 409 `AddressConflict`.
 *
 * These answers need the family `evm` on and at least one EVM network `true` in `networks` of `GET /wallet/config`.
 * wallet-api checks both after the session and before it validates the body: while the family is off, every request for
 * chain `ethereum` answers 403 `WalletFamilyDisabled`, whatever its address; while the family is on and no EVM network
 * is, one whose address is a text, also an empty, too long or malformed one, answers 403 `WalletNetworkDisabled`, and
 * one whose address is missing or no text still 400 `BadRequest`. Both 403 come without `userMessage` and `retryable`.
 */
export interface WalletUpsertAddressRequest extends Partial<WalletSparkIdentityProof> {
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

/**
 * The feature switches of wallet-api (`walletFeatures`), each deployed switched off until it is released. While one is
 * off, its routes answer 403 `WalletFeatureDisabled`. A later wallet-api may add more.
 */
export type WalletFeatureName =
  | 'assetList'
  | 'bitcoinCancel'
  | 'bitcoinSpeedUp'
  | 'businessReceipts'
  | 'chainReceipts'
  | 'customFeeRate'
  // `POST /wallet/destination`: what a scanned, pasted or typed text is and which family pays it.
  | 'destinationCheck'
  | 'dfxHistory'
  // The swap through DFX: `GET /wallet/swap/assets` and `swap` of a payment. It does not depend on the evm family.
  | 'dfxSwap'
  // The e-mail and password login. Its effective state: true only while wallet-api's `emailPasswordLogin` and
  // `passwordWallet` are on and its two e-mail secrets are set.
  | 'emailPasswordLogin'
  | 'fiatBalances'
  | 'fiatValues'
  | 'hardwareWallets'
  | 'lastPasskeyConfirmation'
  // The wallet's own Lightning address (`GET /wallet/spark/lightning-address`); needs the spark family.
  | 'lightningAddress'
  | 'liveUpdates'
  | 'nextBlockFee'
  | 'opaqueHistoryIds'
  // Paying an OpenCryptoPay link of DFX with a method the link offers and the wallet serves; no part of a chain family.
  | 'openCryptoPay'
  | 'passwordWallet'
  | 'portfolioHistory'
  | 'sessionReloadSecret'
  // The passkey confirmation of every signed payment; the only switch of it (the app has none of its own).
  | 'transactionPasskeyConfirmation'
  | 'ultra'
  | 'walletManagement'
  | 'walletNames'
  | 'walletSettings'
  // The regtest-only Waystone/P2MR experiment for passkey wallets (`/wallet/waystone/regtest/*`).
  | 'waystoneRegtest'
  // The once-only welcome grant of a new account's stable Waystone address on the shared test network
  // (`stableAddress: true` of `POST /wallet/waystone/regtest/live/address`, `welcomeGrant` of its answers).
  | 'waystoneWelcomeGrant';

/**
 * `features` of `GET /wallet/config`: every switch of this wallet-api with its state. A switch an older wallet-api does
 * not know is absent: `isWalletFeatureEnabled` (for the app) counts it as off; the packages themselves read only
 * `walletManagement` in `PasswordWallet.changePassword`, where a missing switch counts as on.
 */
export type WalletFeatures = Partial<Record<WalletFeatureName, boolean>>;

/**
 * The user-facing networks of wallet-api's wallet registry, by their exact identifiers. Each has its own switch in
 * wallet-api's configuration; Spark and Lightning are separate networks although they share infrastructure, and
 * Waystone is its own chain, not `BitcoinRegtest`.
 */
export type WalletNetworkId =
  | 'Bitcoin'
  | 'BitcoinMutinynet'
  | 'BitcoinTestnet4'
  | 'BitcoinRegtest'
  | 'Spark'
  | 'Lightning'
  | WalletEvmNetworkId
  | 'Waystone';

/** The networks of the family `evm`. One address (chain `ethereum` of `PUT /wallet/addresses`) serves all of them. */
export type WalletEvmNetworkId = 'Ethereum' | 'BinanceSmartChain' | 'Polygon' | 'Arbitrum' | 'Optimism' | 'Base';

/** Every {@link WalletEvmNetworkId}, in the order of the registry. */
export const WALLET_EVM_NETWORK_IDS: readonly WalletEvmNetworkId[] = Object.freeze([
  'Ethereum',
  'BinanceSmartChain',
  'Polygon',
  'Arbitrum',
  'Optimism',
  'Base',
] as const);

/** Every {@link WalletNetworkId}, in the order of the registry. */
export const WALLET_NETWORK_IDS: readonly WalletNetworkId[] = Object.freeze([
  'Bitcoin',
  'BitcoinMutinynet',
  'BitcoinTestnet4',
  'BitcoinRegtest',
  'Spark',
  'Lightning',
  ...WALLET_EVM_NETWORK_IDS,
  'Waystone',
] as const);

/**
 * `networks` of `GET /wallet/config` as it comes on the wire: every network of the registry with its effective
 * availability. Read it only through {@link isWalletNetworkEnabled} and its companions, which grant a network only for an
 * own entry that is exactly `true`.
 */
export type WalletConfigNetworks = Partial<Record<WalletNetworkId, boolean>>;

/** The availability of every {@link WalletNetworkId}, as {@link walletNetworkAvailability} reads it. */
export type WalletNetworkAvailability = Readonly<Record<WalletNetworkId, boolean>>;

/** The Spark network of an environment: `mainnet` (`spark1…`, `lnbc…`) or `regtest` (`sparkrt1…`, `lnbcrt…`). */
export type WalletSparkNetwork = 'mainnet' | 'regtest';

/** `GET /wallet/config` (public). */
export interface WalletConfig {
  families: WalletFamilies;
  /**
   * The Spark network wallet-api and its sync service run on, also while the spark family is off. wallet-api allows
   * `regtest` only on LOC, DEV and STG, never on PRD; the device of `@dfx.swiss/wallet` follows a `regtest` only where
   * its build admits regtest (LOC by default, DEV or STG when the app names them in `regtestEnvs`). A wallet-api that
   * does not send the field yet runs on mainnet: absent means `mainnet`.
   */
  sparkNetwork?: WalletSparkNetwork;
  /**
   * The feature switches of wallet-api (`walletFeatures`), each true while the feature is offered. Absent from an older
   * wallet-api. The app shows a feature only while its switch is `true` (`isWalletFeatureEnabled`).
   */
  features?: WalletFeatures;
  /**
   * The effective availability of each wallet network, computed by wallet-api, the only authority on it. Absent from an
   * older wallet-api. Read it with {@link isWalletNetworkEnabled}: a missing, malformed, unknown or `false` entry, and a
   * missing table, grant no network.
   */
  networks?: WalletConfigNetworks;
}

/** Whether `config` reports `feature` switched on; an absent switch or `features` counts as off. */
export function isWalletFeatureEnabled(config: WalletConfig | undefined, feature: WalletFeatureName): boolean {
  return config?.features?.[feature] === true;
}

/** Whether `value` is one of {@link WALLET_NETWORK_IDS}. */
export function isWalletNetworkId(value: unknown): value is WalletNetworkId {
  return typeof value === 'string' && (WALLET_NETWORK_IDS as readonly string[]).includes(value);
}

/** The own data property `key` of `value` when `value` is a plain object (no array, no null); inherited keys never count. */
function ownValue(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

/**
 * Whether `config` carries a `networks` table at all (an own entry that is not `undefined`), also a malformed one. An
 * older wallet-api sends none; then the packages keep their behaviour of before the table, and
 * {@link isWalletNetworkEnabled} still grants nothing. With a table, it alone decides which network is available.
 */
export function hasWalletNetworks(config: WalletConfig | undefined): boolean {
  return ownValue(config, 'networks') !== undefined;
}

/**
 * Whether wallet-api reports `network` available in `config`: only an own entry of a known network in a plain-object
 * `networks` table that is exactly `true`. A missing config or table (an older wallet-api), a malformed table, an
 * unknown network, an inherited, missing or non-boolean entry, and `false` all count as off.
 */
export function isWalletNetworkEnabled(config: WalletConfig | undefined, network: WalletNetworkId): boolean {
  return isWalletNetworkId(network) && ownValue(ownValue(config, 'networks'), network) === true;
}

/** The availability of every network of {@link WALLET_NETWORK_IDS} in `config`, each as {@link isWalletNetworkEnabled}. */
export function walletNetworkAvailability(config: WalletConfig | undefined): WalletNetworkAvailability {
  const availability = {} as Record<WalletNetworkId, boolean>;
  for (const network of WALLET_NETWORK_IDS) availability[network] = isWalletNetworkEnabled(config, network);
  return Object.freeze(availability);
}

/** The networks `config` reports available, in the order of {@link WALLET_NETWORK_IDS}; empty without a table. */
export function enabledWalletNetworks(config: WalletConfig | undefined): WalletNetworkId[] {
  return WALLET_NETWORK_IDS.filter((network) => isWalletNetworkEnabled(config, network));
}

// --- Wallet settings (switch `walletSettings`) ----------------------------------------------------------------

/** The display currencies of the wallet settings (upper case, as on the wire). */
export type WalletDisplayCurrency = 'CHF' | 'EUR' | 'USD';

/** The network modes of the wallet settings: the Bitcoin mainnet, or the test network (Mutinynet) of expert mode. */
export type WalletNetworkMode = 'mainnet' | 'testnet';

export const WALLET_DISPLAY_CURRENCIES: readonly WalletDisplayCurrency[] = Object.freeze([
  'CHF',
  'EUR',
  'USD',
] as const);

export const WALLET_NETWORK_MODES: readonly WalletNetworkMode[] = Object.freeze(['mainnet', 'testnet'] as const);

/**
 * `GET /wallet/settings` (bearer), also the answer of `POST`: the settings of the account, stored by wallet-api instead
 * of on the device. `currency` is `CHF`, `expertMode` false and `networkMode` `mainnet` until they are changed;
 * `networkMode` `testnet` needs `expertMode`. 403 `WalletFeatureDisabled`, 429 `WalletSettingsRateLimited` (with
 * `Retry-After`); never cached. `WalletApi` answers it through {@link normalizeWalletSettings}.
 */
export interface WalletSettings {
  currency: WalletDisplayCurrency;
  expertMode: boolean;
  networkMode: WalletNetworkMode;
}

/**
 * `POST /wallet/settings` (bearer): the settings to change, at least one; the others stay as they are. 400
 * `CurrencyInvalid`, `ExpertModeInvalid`, `NetworkModeInvalid`, `NetworkModeRequiresExpertMode`, `SettingsEmpty`.
 */
export type WalletSettingsUpdate = {
  [K in keyof WalletSettings]: Pick<WalletSettings, K> & Partial<WalletSettings>;
}[keyof WalletSettings];

/**
 * The request of `POST /wallet/settings`. A currency-only request (`{ currency }`) is still one. Use
 * {@link WalletSettingsUpdate}.
 *
 * @deprecated Since the settings have `expertMode` and `networkMode`: the same type as {@link WalletSettingsUpdate}.
 */
export type WalletSettingsRequest = WalletSettingsUpdate;

/**
 * The settings of a `GET` or `POST /wallet/settings` answer with the defaults of an older wallet-api, which answers
 * only `currency`: a missing or non-boolean `expertMode` is false, a missing or unknown `networkMode` is `mainnet`,
 * and `testnet` without expert mode is `mainnet` (wallet-api never stores that pair). `currency` is passed on as
 * answered. Fields wallet-api adds later are kept.
 */
export function normalizeWalletSettings(settings: WalletSettings | Pick<WalletSettings, 'currency'>): WalletSettings {
  const raw = settings as Partial<WalletSettings>;
  const expertMode = raw.expertMode === true;
  const networkMode = expertMode && raw.networkMode === 'testnet' ? 'testnet' : 'mainnet';
  return { ...raw, currency: raw.currency as WalletDisplayCurrency, expertMode, networkMode };
}

/**
 * The body of `POST /wallet/settings` for `update`: exactly the settings it names (keys whose value is `undefined`
 * are left out). Throws `SettingsEmpty` (as an {@link ApiException} with status 400, before anything is sent) when it
 * names none. The values are not checked here; wallet-api refuses a wrong one.
 */
export function walletSettingsBody(update: WalletSettingsUpdate): Partial<WalletSettings> {
  const body: Partial<WalletSettings> = {};
  for (const key of ['currency', 'expertMode', 'networkMode'] as const) {
    const value = (update as Partial<WalletSettings> | undefined)?.[key];
    if (value !== undefined) (body as Record<string, unknown>)[key] = value;
  }
  if (Object.keys(body).length === 0) {
    throw new ApiException(400, 'The settings request names no setting', 'SettingsEmpty');
  }
  return body;
}

// --- Waystone regtest experiment (switch `waystoneRegtest`) -----------------------------------------------------

/**
 * `POST /wallet/waystone/regtest/prepare` (bearer): the whole public key (lower-case hex) of a disposable key the device
 * made for this one run, in the form of the Waystone standard (https://waystone.info/standard/). It is never derived from
 * the wallet seed. 400 `WaystonePublicKeyInvalid`.
 */
export interface WalletWaystonePrepareRequest {
  publicKey: string;
}

/** One leaf of the script tree; the script, its hash and its control block in hex. */
export interface WalletWaystoneLeaf {
  leafVersion: number;
  script: string;
  leafHash: string;
  controlBlock: string;
}

/** One spent output of the synthetic spend: its value and scriptPubKey (hex). */
export interface WalletWaystonePrevout {
  amountSats: number;
  scriptPubKey: string;
}

/** A part of the Waystone drafts the experiment does not implement, with the reason in plain words. */
export interface WalletWaystoneUnsupported {
  part: string;
  reason: string;
}

/**
 * Answer of `POST /wallet/waystone/regtest/prepare`: the P2MR output of a two-leaf tree over the device's key, and an
 * unsigned spend of a synthetic prevout (never on chain) through leaf `spend.leafIndex`. Regtest only, never broadcast.
 * 403 `WalletFeatureDisabled` while the switch is off and `WaystoneRegtestUnavailable` where the environment serves no
 * `BitcoinRegtest`; 429 `WaystoneRateLimited` (with `Retry-After`); never cached.
 */
export interface WalletWaystonePrepare {
  /** As on the live path (`WalletWaystoneKeyType` says how a client reads it); absent from an older wallet-api. */
  rulesVersion?: number;
  network: 'regtest';
  blockchain: 'BitcoinRegtest';
  broadcast: false;
  /** The drafts wallet-api follows, by name, each pinned to a commit. */
  sources: Record<string, { repository?: string; commit: string; file?: string; version?: string }>;
  output: { merkleRoot: string; scriptPubKey: string; address: string };
  leaves: WalletWaystoneLeaf[];
  spend: {
    unsignedTx: string;
    inputIndex: number;
    prevouts: WalletWaystonePrevout[];
    leafIndex: number;
    hashType: number;
    sigHash: string;
  };
  unsupported: WalletWaystoneUnsupported[];
}

/**
 * `POST /wallet/waystone/regtest/verify` (bearer): a transaction, one prevout per input, and the witness of
 * `inputIndex`, which wallet-api checks by the Waystone drafts with its own implementation. 400
 * `WaystoneRequestInvalid`.
 */
export interface WalletWaystoneVerifyRequest {
  unsignedTx: string;
  prevouts: WalletWaystonePrevout[];
  inputIndex: number;
  witness: string[];
}

/** Answer of `POST /wallet/waystone/regtest/verify`; `error` names the first rule the witness breaks. */
export interface WalletWaystoneVerify {
  valid: boolean;
  error?: string;
  leafVersion?: number;
  merkleRoot?: string;
}

// --- Live Waystone regtest path (switch `waystoneRegtest`) -------------------------------------------------------

/**
 * The Waystone standard is defined by waystone.info alone: https://waystone.info/standard/. Its rules are drafts, not
 * active on Bitcoin, and the coins of the test network have no value.
 *
 * Every answer of this path carries `rulesVersion`, a field of wallet-api: the requests below name the one a client works
 * with. An older wallet-api sends none, and a client must treat Waystone as not available where the answer names another
 * one or none.
 *
 * The key types: `secp256k1+secp521r1+shrincs` is the only one a registration takes. The other two only name history.
 */
export type WalletWaystoneKeyType = 'secp521r1' | 'secp256k1+secp521r1' | 'secp256k1+secp521r1+shrincs';

/**
 * `POST /wallet/waystone/regtest/live/address` (bearer): registers the device's P2MR address for the account.
 * `publicKey` is the whole public key of the standard in lower-case hex. wallet-api recomputes
 * the address from it and answers 400 `WaystoneAddressMismatch` when it differs, 400 `WaystoneKeyTypeRetired` for a key
 * type of a lower `rulesVersion` and 503 `WaystoneNodeUnavailable` for another `rulesVersion`.
 */
export interface WalletWaystoneLiveAddressRequest {
  rulesVersion: 3;
  keyType: WalletWaystoneKeyType;
  publicKey: string;
  address: string;
  /**
   * `true` only for the wallet's stable address of the shared test network (`WaystoneTripleWallet` of
   * `@dfx.swiss/wallet`), which that network requires; without it no welcome grant is created. With `true`
   * wallet-api may create the account's once-only welcome grant (`welcomeGrant`); a failing condition of the grant
   * never fails the registration.
   */
  stableAddress?: boolean;
}

/** The states of the once-only welcome grant of the shared test network. */
export type WalletWaystoneWelcomeGrantStatus = 'pending' | 'queued' | 'confirmed' | 'failed';

/**
 * The account's once-only welcome grant of the shared test network (wallet-api switch `waystoneWelcomeGrant`): created
 * at the first `stableAddress: true` registration of a new account, paid on-chain by wallet-api's sync service. No
 * client action claims it.
 */
export interface WalletWaystoneWelcomeGrant {
  status: WalletWaystoneWelcomeGrantStatus;
  amountSats: number;
  /** The P2MR address it pays (moves with a new stable registration only while `pending`). */
  address: string;
  txid: string | null;
  height: number | null;
  confirmations: number | null;
  /** Why it `failed`, or why it waits. */
  reason: string | null;
  /** `true` for a grant that was not paid to the current address, so one of a lower `rulesVersion`: history only. */
  retired?: boolean;
  /** The rules version the grant belongs to. */
  rulesVersion?: number;
}

/** Answer of `POST /wallet/waystone/regtest/live/address`: the registered address and its scriptPubKey (hex). */
export interface WalletWaystoneLiveAddress {
  rulesVersion?: number;
  address: string;
  scriptPubKey: string;
  keyType: WalletWaystoneKeyType;
  /** The account's welcome grant, `null` without one; absent from a wallet-api without the grant. */
  welcomeGrant?: WalletWaystoneWelcomeGrant | null;
}

/**
 * Answer of `POST /wallet/waystone/regtest/live/faucet` (bearer, no body): the faucet request, queued until wallet-api's
 * node paid and mined it. 409 without a registered address, 429 `WaystoneFaucetLimited` (with `Retry-After`).
 */
export interface WalletWaystoneLiveFaucet {
  rulesVersion?: number;
  requestId: string;
  status: 'queued';
}

/** One unspent output of the registered address on wallet-api's regtest node. */
export interface WalletWaystoneLiveUtxo {
  txid: string;
  vout: number;
  amountSats: number;
  height: number;
  confirmations: number;
}

/** One faucet request: queued until wallet-api's node paid and mined it. */
export interface WalletWaystoneLiveFaucetEntry {
  id: string;
  status: 'queued' | 'paid' | 'failed';
  txid: string | null;
  blockHash: string | null;
  height: number | null;
  reason: string | null;
  /** ISO 8601. */
  createdAt: string;
  /** The rules version the entry belongs to; an entry with a lower one is history, its chain has ended. */
  rulesVersion?: number;
}

/** One submitted payment and what wallet-api's node did with it. */
export interface WalletWaystoneLivePayment {
  id: string;
  txid: string;
  status: 'queued' | 'confirmed' | 'rejected';
  /** Sats to the destination. */
  amountSats: number;
  feeSats: number;
  blockHash: string | null;
  height: number | null;
  /** 0 unless the payment is `confirmed` on the present chain and the height of the node is known. */
  confirmations: number;
  /** The node's rejection text for `rejected`. */
  reason: string | null;
  /** ISO 8601. */
  createdAt: string;
  /** The rules version the entry belongs to; an entry with a lower one is history, its chain has ended. */
  rulesVersion?: number;
}

/**
 * One output that the chain paid to the registered address: the welcome grant, the change of an own payment, or
 * `received` for everything else.
 */
export interface WalletWaystoneLiveIncoming {
  txid: string;
  vout: number;
  amountSats: number;
  height: number;
  confirmations: number;
  kind: 'received' | 'change' | 'welcomeGrant';
}

/** `isolated`: wallet-api's own node with a faucet. `shared`: the shared test network, without a faucet. */
export type WalletWaystoneLiveMode = 'isolated' | 'shared';

/**
 * `GET /wallet/waystone/regtest/live/account` (bearer): the registered address (null before `address`, also for
 * an address of a lower `rulesVersion`), its coins on wallet-api's regtest node, the faucet budget, the
 * payments and what it received. `node` is `unavailable` while the node does not answer; never cached.
 */
export interface WalletWaystoneLiveAccount {
  rulesVersion?: number;
  address: string | null;
  keyType: WalletWaystoneKeyType | null;
  balanceSats: number;
  utxos: WalletWaystoneLiveUtxo[];
  mode: WalletWaystoneLiveMode;
  faucet: {
    /** Whether there is a faucet at all: false in the mode `shared`. */
    available: boolean;
    remaining: number;
    /** ISO 8601; null while a request is possible. */
    nextAt: string | null;
    requests: WalletWaystoneLiveFaucetEntry[];
  };
  payments: WalletWaystoneLivePayment[];
  /** Newest first, at most 20; always empty in the mode `isolated`. */
  incoming: WalletWaystoneLiveIncoming[];
  node: { status: 'ok' | 'unavailable'; height: number | null };
  /** The address page of the regtest explorer, where one is configured. */
  explorerUrl: string | null;
  /** The account's welcome grant, `null` without one; absent from a wallet-api without the grant. */
  welcomeGrant?: WalletWaystoneWelcomeGrant | null;
}

/**
 * `POST /wallet/waystone/regtest/live/prepare` (bearer): a payment from the registered address. 400
 * `WaystoneDestinationInvalid` (not a regtest P2MR address), 409 `WaystoneUtxoLocked`, 422 `WaystoneInsufficientFunds`,
 * 503 `WaystoneNodeUnavailable` for another `rulesVersion`.
 */
export interface WalletWaystoneLivePrepareRequest {
  rulesVersion: 3;
  destination: string;
  amountSats: number;
}

/** The control data of one input of a prepared payment: the revealed leaf and its control block (hex). */
export interface WalletWaystoneLiveInput {
  index: number;
  leafScript: string;
  controlBlock: string;
}

/**
 * Answer of `POST /wallet/waystone/regtest/live/prepare`: the unsigned transaction (hex), one prevout per input, the leaf
 * each input reveals, the hash type, `keyVersion` (the key type byte of the public key), the fee and the change back to the address. The UTXOs stay locked until `expiresAt` (ISO 8601).
 */
export interface WalletWaystoneLivePrepare {
  rulesVersion?: number;
  prepareId: string;
  unsignedTx: string;
  prevouts: WalletWaystonePrevout[];
  inputs: WalletWaystoneLiveInput[];
  hashType: 1;
  keyVersion: number;
  /**
   * The fee in sats: the exact signed vsize at 1 sat/vB with the change output counted, at least 1000 (for example 1670
   * for one input and 12685 for eight). The wallet signs only a fee within its own bound, which the unsigned transaction
   * must pay exactly.
   */
  feeSats: number;
  changeSats: number;
  expiresAt: string;
}

/**
 * `POST /wallet/waystone/regtest/live/submit` (bearer): the signed transaction (hex) of a prepare. 410
 * `WaystonePrepareExpired`, 409 `WaystonePrepareStale`, 400 `WaystoneTransactionMismatch` (not the prepared transaction)
 * and `WaystoneWitnessInvalid` (wallet-api's own check refused a witness), 503 `WaystoneNodeUnavailable`: nothing is
 * queued then. 409 `WaystonePrepareUsed` is no such refusal: a payment of this prepare is queued already.
 */
export interface WalletWaystoneLiveSubmitRequest {
  prepareId: string;
  signedTx: string;
  /**
   * The payment confirmation of a prepare of the stable address (`stableAddress: true`, `shared` mode), as on the
   * Bitcoin submit (feature `transactionPasskeyConfirmation`): the passkey assertion or the e-mail account's signature
   * of the challenge that `POST /wallet/bitcoin/BitcoinRegtest/prepare/:prepareId/confirm/begin` answers for this
   * Waystone `prepareId` (same route and answer as for a Bitcoin prepare; the challenge digest names `BitcoinRegtest`,
   * the `prepareId` and the device's txid). While the feature is on, wallet-api queues a stable payment only with it
   * (403 `TransactionConfirmationRequired`, 400 `TransactionConfirmationInvalid`); while it is off it ignores it. The
   * disposable (ephemeral) registration never sends one.
   */
  confirmation?: WalletSubmitConfirmation;
}

/**
 * Answer of `POST /wallet/waystone/regtest/live/submit`: the payment, queued for the next block of the node, with the
 * txid of the signed transaction. Any other answer says nothing about the payment.
 */
export interface WalletWaystoneLiveSubmit {
  rulesVersion?: number;
  paymentId: string;
  txid: string;
  status: 'queued';
}

// --- Destination --------------------------------------------------------------------------------------------

/** `POST /wallet/destination` (bearer; switch `destinationCheck`). */
export interface WalletDestinationRequest {
  /** The raw text of a QR code, a paste or a manual entry, 1 to 2048 characters; the app decodes nothing itself. */
  input: string;
  /** The blockchain id of the Bitcoin routes the wallet pays on; default `Bitcoin`. */
  blockchain?: WalletBitcoinBlockchain | string;
}

/** `evmAddress` (while the evm family is on): an EVM address, or an ERC-681 payment request of a native coin or token. */
export type WalletDestinationKind = 'bolt11' | 'sparkAddress' | 'bitcoinAddress' | 'evmAddress';

/**
 * `reason` of a `DestinationUnsupported`. wallet-api sends only `hostNotAllowed`, for scan to pay: an LNURL-pay or a
 * Lightning address of a host that is not on the environment's list. The others exist only in its design
 * (`docs/evm-foundation.md`), for EVM texts: `notAPayment`, a request that is no payment or has no valid target;
 * `nameNotSupported`, an ENS name in place of the address; `assetNotListed`, a contract that is not in the registry of
 * the network.
 */
export type WalletDestinationUnsupportedReason =
  | 'hostNotAllowed'
  | 'notAPayment'
  | 'nameNotSupported'
  | 'assetNotListed';

/** Where the amount of a destination answer comes from: the BOLT11 invoice, or the `amount` of a BIP-21 URI. */
export type WalletDestinationAmountSource = 'invoice' | 'uri';

/**
 * The wallet family that pays a destination: `spark` for `bolt11` and `sparkAddress`, `bitcoin` for `bitcoinAddress`,
 * `evm` for `evmAddress`.
 */
export type WalletDestinationFamily = 'spark' | 'bitcoin' | 'evm';

/**
 * Answer of `POST /wallet/destination` (200; the route stores nothing). Refusals: 403 `WalletFeatureDisabled`, 401
 * `SessionRequired`/`SessionInvalid`, 400 `BadRequest`, 429 `DestinationRateLimited`, 400 `DestinationUnrecognized`,
 * `DestinationUnsupported` (its `reason` is `hostNotAllowed`, for a host that is not listed; the reasons for an EVM text
 * exist only in wallet-api's design, {@link WalletDestinationUnsupportedReason}), `DestinationOtherNetwork`,
 * `DestinationExpired`,
 * `DestinationInvalid` (an EVM address with a wrong checksum) (these carry `userMessage` and `retryable`, see
 * {@link walletApiRefusal}), 404 `EsploraNotConfigured` for a blockchain the Bitcoin routes do not
 * answer for.
 */
export interface WalletDestination {
  kind: WalletDestinationKind | string;
  family: WalletDestinationFamily | string;
  /**
   * Only for `lnurlPay` and `lightningAddress`: `service` for a link of a listed DFX API host, resolved by wallet-api in
   * a lookup; `device` for a third-party server, whose pay request and invoice the device fetches itself
   * (`fetchSparkLnurlPayRequest`, `fetchSparkLnurlInvoice` of `@dfx.swiss/wallet`, owner decision D2). Absent on a
   * wallet-api before the field: then every such target is a lookup.
   */
  resolver?: 'service' | 'device' | string;
  /**
   * Only for the `lnurlPay` of an OpenCryptoPay link while the feature `openCryptoPay` is on: the link is paid through
   * `POST /wallet/open-crypto-pay/payments` ({@link WalletOpenCryptoPayPayment}). `family` is then `spark`, or `bitcoin`
   * when only Bitcoin can pay it. Absent for every other target and on a wallet-api before the field.
   */
  openCryptoPay?: boolean;
  /** Only for `lightningAddress`: the address in lower case. */
  address?: string;
  /**
   * The destination as the send routes take it (`POST /wallet/spark/send`, `POST /wallet/bitcoin/:blockchain/prepare`,
   * `recipient` of `POST /wallet/evm/:network/prepare`).
   */
  normalized: string;
  /** Only for `evmAddress`: the networks that are on and can pay to it. */
  networks?: WalletEvmNetworkId[];
  /**
   * Only for an ERC-681 text: the network it names (Ethereum when it names none), the asset and the amount in its
   * smallest unit, where the text has one. `@dfx.swiss/wallet` reads the text itself and compares (`bindEvmDestination`).
   */
  network?: WalletEvmNetworkId;
  /** Only for an ERC-681 text; the `id` of `GET /wallet/assets`. */
  assetId?: string;
  /** Only for an ERC-681 text: a whole decimal number in the smallest unit of the asset. */
  amount?: string;
  /** Only for `bitcoinAddress`: the blockchain id of the Bitcoin routes. */
  blockchain?: string;
  /** The amount the destination asks for, in sats: of the invoice, or of a BIP-21 URI. */
  amountSats?: number;
  /**
   * Where `amountSats` comes from; present exactly when `amountSats` is. `invoice`: the amount the BOLT11 invoice
   * carries, which Lightning pays whatever is sent with it, so the Spark send goes without an amount. `uri`: the
   * `amount` of a BIP-21 URI (always for `bitcoinAddress`); for `bolt11` and `sparkAddress` the destination fixes no
   * amount itself, so the client shows it for confirmation and sends it with the Spark send as `amountSats`
   * ({@link sparkSendRequestOfDestination}). Absent on a wallet-api before the field.
   */
  amountSource?: WalletDestinationAmountSource | string;
  /**
   * Only for `bolt11` from a BIP-21 URI whose `amount` differs from the invoice's: the URI's amount, in sats.
   * `amountSats` stays the invoice's, which is what is paid; this one is only shown.
   */
  uriAmountSats?: number;
  /** Only for `bolt11`: when the invoice expires, ISO 8601. */
  expiresAt?: string;
  /**
   * Only for the `bitcoinAddress` of a BIP-21 URI whose `lightning` value is not paid: the address is the on-chain
   * fallback of that value, with the reason it was not taken. Never pay it silently: show the payment as on-chain, not
   * Lightning, with its on-chain fee, for the user to confirm. Absent on a wallet-api before the field.
   */
  fallback?: WalletDestinationFallback;
}

/** Why the `lightning` value of a BIP-21 URI was not paid; a reason this client does not know is a string as well. */
export type WalletDestinationFallbackReason =
  | 'expired'
  | 'otherNetwork'
  | 'hostNotAllowed'
  | 'unsupported'
  | 'unrecognized';

export interface WalletDestinationFallback {
  from: 'lightning' | string;
  reason: WalletDestinationFallbackReason | string;
}

// --- Prices -------------------------------------------------------------------------------------------------

/**
 * `GET /wallet/prices` (public): the current BTC prices that wallet-api's sync service stored, in every environment
 * `{ bitcoin: { chf, eur, usd }, sourceTime, syncedAt, ageSeconds, stale }`. `sourceTime` (ISO) is the oldest source
 * time of the currencies, `syncedAt` (ISO) the last successful sync, `ageSeconds` the seconds since then, and `stale`
 * is true once that is more than 60 seconds ago (the prices are still answered). Error: 503 `PricesNotSynced` while
 * no price is stored.
 */
export interface WalletApiPrices {
  /** Price of 1 BTC per currency; a currency the sync service has no price for yet is absent. */
  bitcoin: { chf?: number; eur?: number; usd?: number };
  /** ISO 8601. */
  sourceTime: string;
  /** ISO 8601. */
  syncedAt: string;
  ageSeconds: number;
  stale: boolean;
}

/**
 * One point of `GET /wallet/prices/btc/history?currency=chf|eur|usd&period=1d|1w|1m|1y|all` (public, oldest first,
 * at most 120 points), read from the series wallet-api's sync service stores. Errors: 400 `CurrencyInvalid` /
 * `PeriodInvalid` (missing, repeated, or not exactly one of the lower-case values), 503 `PricesNotSynced` while the
 * series is not stored yet.
 */
export interface WalletBtcPricePoint {
  /** Unix seconds. */
  time: number;
  /** Price of 1 BTC in the requested currency. */
  price: number;
}

/**
 * `GET /wallet/prices/btc/value?sats=&currency=` (public, wallet-api feature `fiatValues`): the value of an amount of
 * sats in one currency at the stored BTC price; with `blockchain`, `testValue` says whether those are coins of a test
 * network. Errors: 403 `WalletFeatureDisabled` while the feature is off, 400 `CurrencyInvalid`/`SatsInvalid` (an integer
 * from 0 to 21 million BTC in sats without leading zeros), 404 `EsploraNotConfigured` (a `blockchain` wallet-api does
 * not know here), 503 `PricesNotSynced`. Every error carries `Cache-Control: no-store`.
 */
export interface WalletBtcValue {
  /** The sats asked for, as a decimal string. */
  sats: string;
  currency: WalletFiatCurrency;
  /** The value in `currency`: a decimal string with 2 decimals, rounded half-up. */
  value: string;
  /** Source time of the price, ISO 8601. */
  sourceTime: string;
  /** `true` once the price is older than 60 seconds; it is still answered. */
  stale: boolean;
  /**
   * `true` when `blockchain` named a test network (`BitcoinTestnet4`, `BitcoinRegtest`): the coins have no market value
   * and are valued at the BTC mainnet price, as `testValue` of the balance history. `false` for `Bitcoin` or without it.
   */
  testValue: boolean;
}

/**
 * `GET /wallet/prices/value?assetId=&amount=&currency=` (public, wallet-api feature `fiatValues`): as
 * {@link WalletBtcValue}, for every asset of the registry. Errors in this order: 403 `WalletFeatureDisabled`; 400
 * `CurrencyInvalid`, `AmountInvalid`; 404 `AssetNotFound`; 422 `AssetWithoutPrice`; 503 `PricesNotSynced`.
 */
export interface WalletAssetValue {
  /** The `id` of `GET /wallet/assets`. */
  assetId: string;
  /** The amount asked for, a whole decimal number in the smallest unit of the asset. */
  amount: string;
  currency: WalletFiatCurrency;
  /** The value in `currency`: a decimal string with 2 decimals, rounded half-up. */
  value: string;
  /** Source time of the price, ISO 8601. */
  sourceTime: string;
  stale: boolean;
  /** `true` for a test asset, valued at the price of the real one (the EVM assets everywhere but in Production). */
  testValue: boolean;
}

// --- Price, chart and position of every asset ---------------------------------------------------------------

/**
 * `known`; `stale` (older than its fresh time, still answered); `unknown` (every price is null, never 0, and `reason`
 * says why).
 */
export type WalletAssetPriceState = 'known' | 'stale' | 'unknown';

/**
 * Why a price is not known. `no_source`: the asset has no price source. `not_synced`: no price is stored yet.
 * `outdated`: the source time is more than 24 hours old. `quote_unknown`: the price of a contract is stored
 * (`contractPrice`), but none of it in CHF, EUR or USD. `simulated`: only a simulated price of a real asset is stored.
 */
export type WalletAssetPriceReason = 'no_source' | 'not_synced' | 'outdated' | 'quote_unknown' | 'simulated';

/** Why a price history has no points: a stale or simulated history is still answered. */
export type WalletAssetPriceHistoryReason = Extract<WalletAssetPriceReason, 'no_source' | 'not_synced'>;

/** `market`: the market data provider; `contract`: the price the asset's own contract states. */
export type WalletAssetPriceSource = 'market' | 'contract';

/** The price a contract states, counted in another asset. */
export interface WalletAssetContractPrice {
  /** A decimal string, e.g. `1311.09`. */
  price: string;
  /** Asset key of the asset the price is counted in, e.g. `ZCHF`. */
  asset: string;
}

/**
 * `GET /wallet/assets/:asset/price` (public): the current price of one asset in all three currencies, per asset and
 * never per network. An unknown price is answered with 200, `null` and its `reason`. Error: 404 `AssetNotFound`.
 */
export interface WalletAssetPrice {
  /** The asset key, e.g. `BTC` or `test:BTC`: opaque, compared exactly, upper and lower case included. */
  asset: string;
  state: WalletAssetPriceState;
  /** Null unless `state` is `unknown`. */
  reason: WalletAssetPriceReason | null;
  /** Null when the asset has no price source. */
  source: WalletAssetPriceSource | null;
  /**
   * Price of one whole unit of the asset; null, never 0, while it is unknown. One currency can be null while `state` is
   * `known` or `stale`: only that currency has no price then.
   */
  chf: number | null;
  eur: number | null;
  usd: number | null;
  /** Null for a market price and while the contract's price is not known. Set when `reason` is `quote_unknown`. */
  contractPrice: WalletAssetContractPrice | null;
  /**
   * ISO 8601, the oldest of the answered prices, or of those that are `outdated`; null without either (nothing stored,
   * or only a withheld simulated price).
   */
  sourceTime: string | null;
  /** ISO 8601, of the same prices as `sourceTime`. */
  syncedAt: string | null;
  /** The price comes from wallet-api's simulator (never on production); also true when it is withheld for that. */
  simulated: boolean;
  /** A test coin, shown at the price of the real coin. */
  testValue: boolean;
}

export interface WalletAssetPricePoint {
  /** Unix seconds. */
  time: number;
  /** Price of one whole unit of the asset in the requested currency. */
  price: number;
}

/** The change of the price from the first to the last stored point of a period, computed by wallet-api. */
export interface WalletAssetPriceChange {
  /** In the requested currency. */
  absolute: number;
  /** In percent, with 2 decimals. */
  percent: number;
  /** Unix seconds of the first point. */
  from: number;
  /** Unix seconds of the last point. */
  to: number;
  /** False when the history starts later than the period, by more than a fiftieth of it. */
  wholePeriod: boolean;
}

/**
 * `GET /wallet/assets/:asset/price/history?currency=&period=` (public): the chart of one asset. Without a stored history
 * it answers 200 with no points. Errors: 400 `CurrencyInvalid` / `PeriodInvalid`, 404 `AssetNotFound`.
 */
export interface WalletAssetPriceHistory {
  /** The asset key, as in {@link WalletAssetPrice}. */
  asset: string;
  currency: WalletFiatCurrency;
  period: WalletHistoryPeriod;
  /** The state of the history, not of the current price; `unknown` exactly without points. */
  state: WalletAssetPriceState;
  /** Null unless `state` is `unknown`. */
  reason: WalletAssetPriceHistoryReason | null;
  source: WalletAssetPriceSource | null;
  /** At most 120 points, oldest first. */
  points: WalletAssetPricePoint[];
  /** Null with fewer than two points. */
  change: WalletAssetPriceChange | null;
  /** Follows the stored current price; false without points. */
  simulated: boolean;
  testValue: boolean;
}

/** {@link WalletSyncState}, or `unavailable`: the environment serves no balance of the asset at the moment. */
export type WalletAssetPositionState = WalletSyncState | 'unavailable';

/** The part of a position on one network. */
export interface WalletAssetPositionNetwork {
  /** Network id of the asset registry, e.g. `Bitcoin` or `Spark`. */
  network: string;
  /** Integer of the smallest unit on this network as a decimal string; null while unknown. */
  amount: string | null;
  /** The unit of this `amount`; it may differ from that of the position. */
  decimals: number;
  /** In the requested currency; null while the amount or the price is unknown. */
  value: number | null;
  /** Percentage of the whole amount, with 2 decimals; null while a network syncs and when the amount is 0. */
  share: number | null;
  state: WalletSyncState;
}

export interface WalletAssetPositionPriceChange extends WalletAssetPriceChange {
  period: WalletHistoryPeriod;
}

/** The price of one whole unit in the currency of the position. */
export interface WalletAssetPositionPrice {
  state: WalletAssetPriceState;
  /** Null unless `state` is `unknown`. */
  reason: WalletAssetPriceReason | null;
  source: WalletAssetPriceSource | null;
  /** Null while unknown, never 0. */
  price: number | null;
  /** ISO 8601; null while no price is stored. */
  sourceTime: string | null;
  /** The change of the price over the requested period, no profit or loss of the customer; null when not known. */
  change: WalletAssetPositionPriceChange | null;
}

/**
 * `GET /wallet/assets/:asset/position?currency=&period=` (bearer): the balance of one asset over all wallets and
 * networks of the account, summed and valued by wallet-api. Errors: 400 `CurrencyInvalid` / `PeriodInvalid`, 401
 * without a session, 404 `AssetNotFound`.
 */
export interface WalletAssetPosition {
  /** The asset key, as in {@link WalletAssetPrice}. */
  asset: string;
  currency: WalletFiatCurrency;
  state: WalletAssetPositionState;
  /** The unit of `amount`. */
  decimals: number;
  /**
   * Integer of the smallest unit as a decimal string, `0` when the account holds none; null while a network syncs (never
   * a partial sum) or `state` is `unavailable`.
   */
  amount: string | null;
  /** Sum of the values of the networks; null while the amount or the price is unknown. */
  value: number | null;
  networks: WalletAssetPositionNetwork[];
  price: WalletAssetPositionPrice;
  /** ISO 8601; null before the sync service first computed the account. */
  syncedAt: string | null;
  simulated: boolean;
  testValue: boolean;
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
 * `POST /wallet/bitcoin/:blockchain/account` (bearer): `addresses`, or `receiveAddresses` for the receive scan of
 * wallet-api (the BIP-84 receive addresses from index 0, in derivation order; wallet-api watches only the first
 * `max(5, last used index + 1 + 5)` and answers `receiveIndex`, `receiveAddress` and `receiveAddressReused`), or
 * neither for the addresses of the registered descriptors of one wallet (`WalletBitcoinWalletSelector`, M-03 part B).
 */
export type WalletBitcoinAccountRequest = {
  /** 1..100, default 50. */
  historyLimit?: number;
} & (
  | {
      /** 1..50 P2WPKH addresses of the network. */
      addresses: string[];
      receiveAddresses?: never;
      importId?: never;
      scriptType?: never;
    }
  | {
      /** 1..50 P2WPKH receive addresses of the network, from index 0. */
      receiveAddresses: string[];
      addresses?: never;
      importId?: never;
      scriptType?: never;
    }
  | (WalletBitcoinWalletSelector & { addresses?: never; receiveAddresses?: never })
);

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

/**
 * Slot kinds: `passkey-prf` (a key from the PRF output of one passkey) and `passphrase` (a key from the personal
 * password with Argon2id; accepted while the switch `passwordWallet` is on, else 400 `SlotKindNotSupported`).
 */
export type WalletEncryptedSlotKind = 'passkey-prf' | 'passphrase';

/**
 * The data key, wrapped on the device for one `passkey-prf` key slot. A `passphrase` slot has its own shape,
 * {@link WalletPassphraseSlotRequest}; `kind` keeps its earlier type so existing callers still compile.
 */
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

/**
 * The Argon2id parameters of a `passphrase` slot, exactly these fields; wallet-api answers them in this field order,
 * which is the order the device binds them into the associated data. Floors (400 `KdfParametersTooWeak`):
 * `memoryKiB` 65536, `iterations` 3, `salt` 16 bytes; ceilings of a slot sent to it (400 `EncryptedSecretInvalid`):
 * 262144 (256 MiB), 64, 64 bytes. A slot stored before the memory ceiling fell from 1048576 is answered as stored.
 */
export interface WalletPassphraseKdf {
  name: 'argon2id';
  version: 19;
  memoryKiB: number;
  iterations: number;
  parallelism: 1;
  /** Base64url, 16..64 bytes. */
  salt: string;
}

/** The data key, wrapped on the device under a key from the personal password (switch `passwordWallet`). */
export interface WalletPassphraseSlotRequest {
  v: 1;
  /** Lower-case UUID chosen by the device. */
  id: string;
  kind: 'passphrase';
  kdf: WalletPassphraseKdf;
  /** Absent or null: a passphrase slot belongs to no passkey. */
  credentialId?: null;
  nonce: string;
  /** 48 bytes. */
  wrappedKey: string;
}

/** A key slot as the device sends it. */
export type WalletSlotRequest = WalletEncryptedSlotRequest | WalletPassphraseSlotRequest;

/** A stored key slot; `credentialId` is null and `kdf` set exactly for a `passphrase` slot. */
export interface WalletEncryptedSlot {
  v: 1;
  id: string;
  kind: WalletEncryptedSlotKind;
  credentialId: string | null;
  kdf: WalletPassphraseKdf | null;
  nonce: string;
  wrappedKey: string;
  createdAt: string;
}

/**
 * `POST /wallet/imported-seeds` (bearer). While `passwordWallet` is on, at most one slot may be a `passphrase` slot and
 * wallet-api refuses a body that carries a plaintext secret (400 `PlaintextSecretRefused`).
 */
export interface WalletImportedSeedRequest {
  /** Lower-case UUID chosen by the device; bound into the associated data. */
  id: string;
  payload: WalletEncryptedPayload;
  /** 1..10. */
  slots: WalletSlotRequest[];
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
  /**
   * Feature `bitcoinSpeedUp` (only while it is on): whether this unconfirmed transaction can be sped up now, a payment
   * of the account by `bitcoinPrepareSpeedUp`, another one by `bitcoinPrepareChildPaysForParent`; else the code the
   * route answers. It reads what the route reads: an incoming row whose unconfirmed outputs of this wallet are all
   * spent (for an older wallet-api also by a payment that is only prepared) says `OutputAlreadySpent`. Absent from a
   * wallet-api without the feature or while it is off.
   */
  speedUp?: WalletBitcoinSpeedUpState;
  /** Feature `bitcoinSpeedUp`: what a replacement the account sent does to its payment; null for any other. */
  replacementKind?: WalletBitcoinReplacementKind | null;
  /** {@link WalletHistoryId} of this transaction's entry of the merged history. */
  historyId?: WalletHistoryId;
  /** Only on a transaction the account sent for a DFX sale: the sale its prepare named. Absent on every other row. */
  sale?: WalletBitcoinSale;
  /**
   * Feature `dfxSwap` (only while it is on), only on a transaction the account sent for a swap through DFX: the swap
   * its prepare named. Absent on every other row.
   */
  swap?: WalletPaymentSwap;
}

/**
 * Whether a transaction can be sped up now (feature `bitcoinSpeedUp`). `possible` covers what wallet-api knows
 * without a fee rate: the route may still refuse for the rate or the funds.
 */
export interface WalletBitcoinSpeedUpState {
  possible: boolean;
  /** While `possible` is false: the code the route answers instead (for example `PaymentAlreadyConfirmed`). */
  reason?: WalletApiErrorCode | string;
}

/** What a replacement the account sent does to its payment: cancel it, or speed it up (feature `bitcoinSpeedUp`). */
export type WalletBitcoinReplacementKind = 'cancel' | 'speedUp';

/**
 * wallet-api feature `opaqueHistoryIds`: the opaque id of a chain transaction's entry of the merged history (`h-` and
 * 22 base64url characters, random per account; it does not reveal the txid), as `historyEntry` and `historyReceipt`
 * take it. Absent while the feature is off and from an older wallet-api: then the entry has its old id.
 */
export type WalletHistoryId = string;

/**
 * Status of a submitted payment in wallet-api's outbox: `queued` (wallet-api holds the signed payment, the node has
 * not accepted it yet: the payment is unresolved), `broadcast` (the node took it), `confirmed` (in a block),
 * `rejected` (the node refused it), `failed` (not accepted within 24 hours) or `replaced` (a cancelling replacement of
 * it is in a block, so it never will be; feature `bitcoinCancel`). Only the sync service of wallet-api moves it.
 */
export type WalletBitcoinOutgoingStatus = 'queued' | 'broadcast' | 'rejected' | 'failed' | 'confirmed' | 'replaced';

/**
 * The state of the newest cancelling replacement of a payment (feature `bitcoinCancel`): `pending` (being sent or
 * waiting for a block), `cancelled` (in a block; the refund is back in the wallet), `confirmedFirst` (the payment
 * reached a block first, so it was not cancelled) or `failed` (the node refused the replacement while the payment is
 * still unconfirmed; it may be cancelled again).
 */
export type WalletBitcoinCancellationState = 'pending' | 'cancelled' | 'confirmedFirst' | 'failed';

/** The newest cancelling replacement of a payment, as wallet-api reports it. */
export interface WalletBitcoinCancellation {
  /** Txid of the replacement. */
  txid: string;
  state: WalletBitcoinCancellationState;
  /** Satoshis; the fee of the replacement. */
  fee: number;
  /** Satoshis the replacement pays back to the wallet. */
  refund: number;
  /** The node's reason, for `failed` only. */
  reason: string | null;
}

/** A submitted payment of the account (`outgoing[]` and `unresolvedPayment` of the account answer). */
export interface WalletBitcoinOutgoing {
  txid: string;
  /** Null for a payment whose prepared row is gone (submitted before wallet-api kept them). */
  prepareId: string | null;
  status: WalletBitcoinOutgoingStatus;
  /** Satoshis reaching the destination. */
  amount: number;
  fee: number;
  destination: string;
  createdAt: string;
  broadcastAt: string | null;
  confirmedAt: string | null;
  blockHeight: number | null;
  /** Broadcast attempts so far. */
  attempts: number;
  /** The node's reason, for `rejected` and `failed` only. */
  reason: string | null;
  /**
   * Set on a cancelling replacement: the txid of the payment it cancels; its `destination` is the wallet's own. Absent
   * from a wallet-api without the feature `bitcoinCancel`.
   */
  replacesTxid?: string | null;
  /**
   * `true` when `bitcoinPrepareCancel` would prepare a cancellation of this payment now; wallet-api decides it (always
   * `false` while its feature `bitcoinCancel` is off). Absent from a wallet-api without the feature.
   */
  cancellable?: boolean;
  /** Its newest cancelling replacement, or null. Absent from a wallet-api without the feature. */
  cancellation?: WalletBitcoinCancellation | null;
  /**
   * Feature `bitcoinSpeedUp` (only while it is on): whether `bitcoinPrepareSpeedUp` would prepare a speed-up of this
   * row now, else the code it answers; always not possible on a replacement. An older wallet-api
   * says `PaymentSpentOnward` also while a payment that is only prepared spends an output of any version of this one.
   */
  speedUp?: WalletBitcoinSpeedUpState;
  /** Feature `bitcoinSpeedUp`: with `replacesTxid`, whether this row cancels its payment or speeds it up; null else. */
  replacementKind?: WalletBitcoinReplacementKind | null;
  /** Feature `bitcoinSpeedUp`: the live version of this payment (its newest speed-up on its way), else its own txid. */
  currentTxid?: string;
  /** Feature `bitcoinSpeedUp`: the incoming transaction this row pays for (child pays for parent), else null. */
  parentTxid?: string | null;
  /** {@link WalletHistoryId} of this payment's entry of the merged history. */
  historyId?: WalletHistoryId;
  /**
   * The DFX sale this payment pays, as its prepare named it (a speed-up of it carries the same); null for an ordinary
   * payment and a cancellation. Show such a payment as a sale, never as a payment to `destination` (DFX's deposit
   * address). Absent from an older wallet-api.
   */
  sale?: WalletBitcoinSale | null;
  /**
   * Feature `dfxSwap` (only while it is on): the swap through DFX this payment pays, as its prepare named it (a
   * speed-up of it carries the same); null for any other payment and a cancellation. Show such a payment as a swap,
   * never as a payment to `destination` (DFX's deposit address).
   */
  swap?: WalletPaymentSwap | null;
  /**
   * The OpenCryptoPay payment this transaction pays, or whose coins it takes back (then with `replacesTxid`); absent from
   * every other transaction. {@link unfinishedOpenCryptoPayIds} finds the payments that did not end.
   */
  openCryptoPayId?: string;
}

/** The body of `POST /wallet/bitcoin/:blockchain/outgoing/:txid/speed-up` (feature `bitcoinSpeedUp`). */
export interface WalletBitcoinSpeedUpRequest {
  /** sat/vB in steps of 0.1 within `custom` of `GET fees`, above the rate of the version it replaces by 0.1. */
  feeRateSatPerVb: number;
  /**
   * Own P2WPKH addresses of the wallet that sent the payment whose confirmed coins may be added when the change does
   * not cover the higher fee; without them only the change pays.
   */
  addresses?: string[];
  /** As in prepare: a hardware wallet (feature `hardwareWallets`). */
  bip32Derivation?: boolean;
}

/** The body of `POST /wallet/bitcoin/:blockchain/incoming/:txid/speed-up` (feature `bitcoinSpeedUp`). */
export interface WalletBitcoinChildPaysForParentRequest {
  /** Own P2WPKH addresses whose outputs of the transaction the child spends; as `addresses` of prepare. */
  addresses: string[];
  /** sat/vB in steps of 0.1 within `custom` of `GET fees`: the rate of child, parent and its ancestors together. */
  feeRateSatPerVb: number;
  bip32Derivation?: boolean;
}

/** What both speed-up routes answer (feature `bitcoinSpeedUp`); sign `psbt` and submit it like a payment. */
export interface WalletBitcoinSpeedUpPrepareBase {
  prepareId: string;
  /** @deprecated Without meaning, as `expiresAt` of {@link WalletBitcoinPrepare}. */
  expiresAt: string;
  blockchain: WalletBitcoinBlockchain;
  /** Unsigned PSBT v0, base64; every input carries `witnessUtxo` and `nonWitnessUtxo`. */
  psbt: string;
  /** Submit only accepts a transaction with exactly this txid. */
  txid: string;
  /** The address of the output to the destination (outgoing) or to the wallet (incoming). */
  destination: string;
  /**
   * Satoshis paid now: the fee of the version that is replaced (outgoing), or of the parent and its unconfirmed
   * ancestors (incoming, an unknown fee counted as 0).
   */
  currentFee: number;
  /** sat/vB of `currentFee`, rounded up to 0.1. */
  currentFeeRate: number;
  /** Satoshis; the fee of the new transaction. */
  fee: number;
  /**
   * sat/vB: the rate of the replacement (outgoing), or of child, parent and its ancestors together (incoming), rounded
   * up to 0.1; at least the chosen rate.
   */
  feeRate: number;
  /** Satoshis the speed-up costs on top of what is paid now. */
  additionalFee: number;
  /** Satoshis that stay in the wallet: the change (outgoing) or the child's output (incoming). */
  remaining: number;
  /** Upper bound of the virtual size of the signed transaction. */
  vsize: number;
  totalInput: number;
  inputs: WalletBitcoinPrepareInput[];
  outputs: WalletBitcoinPrepareOutput[];
  /** The bounds the rate was checked against. */
  feeRateLimits: WalletBitcoinFeeRateLimits;
  /**
   * Hex: the signed version that is replaced (outgoing), or the parent as stored, without witness (incoming), so that
   * the device reads recipient, amount and the current fee from the transaction itself.
   */
  originalTransactionHex: string;
  /** The part of `fee` for unconfirmed ancestors, as on prepare; always present for incoming. */
  packageFee?: WalletBitcoinPackageFee;
  /** Feature `fiatValues`: `amount` and `fee` at the stored BTC prices, as on prepare. For display only. */
  fiat?: WalletBitcoinPrepareFiat;
}

/**
 * `POST /wallet/bitcoin/:blockchain/outgoing/:txid/speed-up` (bearer, feature `bitcoinSpeedUp`): the replacement of
 * the account's unconfirmed payment with the same amount to the same destination and a higher fee (replace-by-fee),
 * from its change first, then from confirmed coins of `addresses`. Release it with `bitcoinCancelPrepare` when the
 * user declines.
 */
export interface WalletBitcoinSpeedUpPrepare extends WalletBitcoinSpeedUpPrepareBase {
  kind: 'speedUp';
  /** The payment it speeds up (the outgoing row with `replacesTxid` null). */
  replacesTxid: string;
  /** The version it replaces: the payment or its live speed-up; `originalTransactionHex` is this transaction. */
  currentTxid: string;
  /** Satoshis to the destination: the payment's amount, never changed. */
  amount: number;
  /** Satoshis; the new change, 0 without change output. */
  change: number;
  changeAddress: string | null;
  /** Satoshis of a remainder below 294 that went into the fee. */
  changeAddedToFee: number;
  /** Confirmed coins of `addresses` added to the inputs. */
  addedInputs: number;
  /**
   * Hex: the signed transactions of every version of the payment, in order, from the first one (txid `replacesTxid`)
   * to the one this speed-up replaces (txid `currentTxid`), both inclusive. Each version spends every input of the one
   * before and pays the same destination the same amount. A first speed-up has one element, equal to
   * `originalTransactionHex`, which always equals the last element. The device checks the whole chain.
   */
  versionTransactionsHex: string[];
}

/**
 * `POST /wallet/bitcoin/:blockchain/incoming/:txid/speed-up` (bearer, feature `bitcoinSpeedUp`): a child that spends
 * the wallet's outputs of the unconfirmed incoming transaction to one own address, with a fee that lets child, parent
 * and its unconfirmed ancestors together pay the chosen rate. Release it with `bitcoinCancelPrepare` when the user
 * declines.
 */
export interface WalletBitcoinChildPaysForParentPrepare extends WalletBitcoinSpeedUpPrepareBase {
  kind: 'childPaysForParent';
  /** The incoming transaction the child pays for; `originalTransactionHex` is this transaction. */
  parentTxid: string;
  /** Satoshis of the child's output, equal to `remaining`. */
  amount: number;
  packageFee: WalletBitcoinPackageFee;
}

/**
 * `POST /wallet/bitcoin/:blockchain/outgoing/:txid/cancel` (bearer, feature `bitcoinCancel`): the prepared replacement
 * that cancels an unconfirmed payment of the account. It spends every input of the payment and pays everything but its
 * fee to `refundAddress`, an own address of the wallet. Sign `psbt` and submit it with `prepareId` like a payment
 * (`bitcoinSubmit`); release it with `bitcoinCancelPrepare` when the user declines.
 */
export interface WalletBitcoinCancelPrepare {
  prepareId: string;
  /** @deprecated Without meaning, as `expiresAt` of {@link WalletBitcoinPrepare}. */
  expiresAt: string;
  blockchain: WalletBitcoinBlockchain;
  /** The payment it cancels. */
  replacesTxid: string;
  /** Unsigned PSBT v0, base64; every input carries `witnessUtxo` and `nonWitnessUtxo`; one output. */
  psbt: string;
  /** Submit only accepts a transaction with exactly this txid. */
  txid: string;
  refundAddress: string;
  /** Satoshis back to the wallet. */
  refund: number;
  /** Satoshis; the fee of the replacement. */
  fee: number;
  /** sat/vB: the fee over `vsize`, rounded up to the next 0.1. */
  feeRate: number;
  /** Upper bound of the virtual size of the signed replacement. */
  vsize: number;
  /** Satoshis; the fee of the payment it cancels (wallet-api's word; `@dfx.swiss/wallet` proves it from `originalTransaction`). */
  originalFee: number;
  /** Satoshis; what the payment it cancels pays to its destination. */
  originalAmount: number;
  /**
   * The signed transaction of the payment it cancels, hex, as it was submitted; its txid is `replacesTxid`. Optional:
   * a wallet-api before DFXswiss/wallet-api#173 does not send it.
   */
  originalTransaction?: string;
  totalInput: number;
  inputs: WalletBitcoinPrepareInput[];
  /** The one output, to `refundAddress`. */
  outputs: WalletBitcoinPrepareOutput[];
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
  /** Once every address is synced, when the sync service last confirmed the tip (ISO); null before. */
  syncedAt?: string | null;
  /**
   * `true` when every address is synced at a current tip (and, with `receiveAddresses`, the scanned window is wide
   * enough); `false` while wallet-api is still syncing: show the answer as the last known state and ask again.
   */
  complete?: boolean;
  /** Submitted payments that are not final yet, and those that became final in the last 7 days, newest first. */
  outgoing?: WalletBitcoinOutgoing[];
  /**
   * The unresolved payment of the account on this blockchain (its oldest `queued` payment), or null. While there is
   * one, `prepare` answers 409 `PaymentUnresolved`. Absent from a wallet-api that does not report it yet.
   */
  unresolvedPayment?: WalletBitcoinOutgoing | null;
  /** With `receiveAddresses`: the index of the address to show and to receive the change. */
  receiveIndex?: number;
  /** With `receiveAddresses`: the address at `receiveIndex`. */
  receiveAddress?: string;
  /** With `receiveAddresses`: every address sent is used, so `receiveAddress` is used already. */
  receiveAddressReused?: boolean;
}

/** `GET /wallet/bitcoin/:blockchain/fees` (bearer). sat/vB in steps of 0.1 (at least 0.1) for 1, 6 and 144 blocks. */
export interface WalletBitcoinFees {
  blockchain: WalletBitcoinBlockchain;
  /**
   * `sync`: the node's estimates stored by wallet-api's sync service. `fallback`: fixed rates of BitcoinTestnet4 and
   * BitcoinRegtest outside production while there is no estimate.
   */
  source: 'sync' | 'fallback';
  unit: 'sat/vB';
  /**
   * When the sync service stored the estimates (ISO), null without them. wallet-api always sends it; optional so that
   * fees built by a caller (fixtures, mocks) keep compiling.
   */
  syncedAt?: string | null;
  /** True when the estimates are older than 2 minutes. Always sent, optional like `syncedAt`. */
  stale?: boolean;
  /** sat/vB, multiples of 0.1 of at least 0.1 (the relay minimum of Bitcoin Core since 29.1). */
  rates: { fast: number; normal: number; slow: number };
  /**
   * Feature `customFeeRate` of wallet-api: the bounds of `feeRateSatPerVb` in prepare, from these rates. Absent while
   * the feature is off (or on a wallet-api without it): then there are no bounds to show.
   */
  custom?: WalletBitcoinFeeRateLimits;
}

/** The bounds of a custom fee rate in sat/vB (multiples of 0.1), both included (feature `customFeeRate` of wallet-api). */
export interface WalletBitcoinFeeRateLimits {
  /** The relay minimum, 0.1 sat/vB. */
  min: number;
  /** Five times the `fast` rate, at least 10 and at most 1000 sat/vB. */
  max: number;
}

export type WalletBitcoinFeeRateChoice = 'fast' | 'normal' | 'slow';

interface WalletBitcoinPreparePayment {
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

interface WalletBitcoinPrepareBase extends WalletBitcoinPreparePayment {
  /** 1..50 own P2WPKH addresses whose UTXOs may be spent. */
  addresses: string[];
  changeAddress: string;
  /**
   * Default `false`. `true` for a hardware wallet (switch `hardwareWallets`, 403 `WalletFeatureDisabled` while it is
   * off): every input and the change output carry the BIP-32 derivation of the registered descriptor they come from
   * (422 `DerivationUnknown` when they do not come from one registered descriptor of the account).
   */
  bip32Derivation?: boolean;
}

interface WalletBitcoinDevicePrepareBase extends WalletBitcoinPreparePayment {
  /** The `id` of the bound `xpub` wallet (`WalletListEntry.device`). */
  importId: string;
  bip32Derivation: true;
}

type WalletBitcoinPrepareFeeRate =
  | { feeRate?: WalletBitcoinFeeRateChoice; feeRateSatPerVb?: never }
  | { feeRateSatPerVb: number; feeRate?: never };

/** What a payment pays at DFX: a sale, a swap, or neither (an ordinary payment); wallet-api refuses both at once. */
type WalletBitcoinPrepareTrade =
  | {
      /**
       * The DFX sale this payment pays (wallet-api README "Sales"): wallet-api stores it with the payment and answers
       * the payment as a sale everywhere (`sale` of the outgoing and history rows, a `sell` entry of the merged
       * history), never as a payment to its destination. 400 `SaleInvalid` for an invalid one. Absent for an ordinary
       * payment.
       */
      sale?: WalletBitcoinSale;
      swap?: never;
    }
  | {
      /**
       * The swap through DFX whose deposit this payment pays (wallet-api README "Swap", feature `dfxSwap`): wallet-api
       * stores it with the payment and answers the payment as a swap everywhere (`swap` of the outgoing and history
       * rows, one `swap` entry of the merged history). 400 `SwapInvalid` for an invalid one or one next to a `sale`,
       * 403 `WalletFeatureDisabled` while the feature is off. Absent for an ordinary payment.
       */
      swap?: WalletPaymentSwap;
      sale?: never;
    };

/**
 * The swap through DFX a payment pays (feature `dfxSwap`), of a Bitcoin payment and of a Spark send. It marks the
 * payment from the first second and proves nothing. The merged history joins the payment to DFX's transaction only once
 * DFX names the payment itself: its chain transaction, for Lightning its payment hash, for Spark the id of its transfer
 * (a Lightning or Spark payment only when it is completed). Until then the payment is an entry of its own.
 */
export interface WalletPaymentSwap {
  /**
   * The `uid` of the order as the DFX API answered it: 1 to 64 characters of `[A-Za-z0-9_-]`. The mark of the payment;
   * the history joins nothing by it.
   */
  orderUid: string;
  /**
   * The asset the user receives: the `assetId` of one of the `targets` that `GET /wallet/swap/assets` lists at that
   * moment ({@link WalletSwapAssets}), other than the asset the payment pays.
   */
  targetAssetId: string;
  /**
   * The amount DFX estimated, in units of the target asset: a plain decimal string above zero without a sign, an
   * exponent or a leading zero (`"0.00019"`), at most 30 digits before the point and as many after it as the target
   * asset has decimals. The history shows DFX's own amount instead once DFX names one.
   */
  targetAmount: string;
}

/**
 * The DFX sale a payment pays: the fiat currency DFX pays out (three capital letters), the proceeds DFX quoted (a
 * decimal string above zero, at most 2 decimals; a quote, DFX fixes the rate when it processes the sale), and the payout
 * account masked to its country code, `…` and its last four characters (`CH…2957`), or null. Never the full IBAN.
 */
export interface WalletBitcoinSale {
  currency: string;
  amount: string;
  payoutAccount?: string | null;
}

/** `POST /wallet/bitcoin/:blockchain/prepare` (bearer): `feeRate` XOR `feeRateSatPerVb`, at most one of `sale`, `swap`. */
export type WalletBitcoinPrepareRequest = WalletBitcoinPrepareBase &
  WalletBitcoinPrepareFeeRate &
  WalletBitcoinPrepareTrade;

/**
 * The same route for a device account: `importId` in place of `addresses` and `changeAddress`. wallet-api spends the
 * coins of that wallet only, chooses its change address and names the derivation of every input and of the change; it
 * releases the wallet's earlier prepared payments that were not submitted. 409 `ProofRequired` for a wallet that is not
 * bound to the account ({@link WalletDeviceProofRequest}).
 */
export type WalletBitcoinDevicePrepareRequest = WalletBitcoinDevicePrepareBase &
  WalletBitcoinPrepareFeeRate &
  WalletBitcoinPrepareTrade;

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
  /** UUID; it can be submitted until wallet-api answers that the payment can no longer be sent (`PrepareExpired`). */
  prepareId: string;
  /**
   * @deprecated Without meaning: a prepared payment has no time limit, and wallet-api alone says when it can no longer
   * be sent. Never compare it with the clock of a device. It is still sent for released apps, as a date in the far
   * future; an older wallet-api names 10 minutes after the prepare.
   */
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
  /**
   * Feature `customFeeRate` of wallet-api: the bounds `feeRateSatPerVb` was checked against. Only for
   * `feeRateSatPerVb` while the feature is on; a rate outside them is refused with 422 `FeeRateOutOfRange`, whose
   * refusal ({@link walletApiRefusal}) carries `min` and `max`.
   */
  feeRateLimits?: WalletBitcoinFeeRateLimits;
  /**
   * wallet-api feature `fiatValues`: the values of `amount` and `fee` at the stored BTC prices. Absent while the feature
   * is off or no price is stored. For display only: it is no part of the checks of the PSBT.
   */
  fiat?: WalletBitcoinPrepareFiat;
  /**
   * Only when the payment spends an unconfirmed output (`includeUnconfirmed`): the part of `fee` that pays for its
   * unconfirmed ancestors, so the payment and those ancestors together pay `feeRate` (child pays for parent).
   */
  packageFee?: WalletBitcoinPackageFee;
}

/** `packageFee` of a prepared payment that spends unconfirmed outputs. */
export interface WalletBitcoinPackageFee {
  /** Sats in `fee` for the unconfirmed ancestors; 0 when they pay `feeRate` already. At most `feeRate × ancestorVsize`. */
  fee: number;
  /**
   * Unconfirmed transactions the payment depends on, itself not counted (mempool policy: at most 24); 0 (with `fee` and
   * `ancestorVsize` 0) when none was found after all, for example a parent confirmed meanwhile.
   */
  ancestorCount: number;
  /** vB of the ancestors `fee` pays for; 0 when `fee` is 0. */
  ancestorVsize: number;
}

/** The values of a prepared payment in one currency: decimal strings with 2 decimals, rounded half-up. */
export interface WalletBitcoinPrepareFiatValue {
  /** Value of `amount`, the sats reaching the destination. */
  amount: string;
  /** Value of `fee`. */
  fee: string;
}

/**
 * `fiat` of `POST /wallet/bitcoin/:blockchain/prepare`: each currency with a stored price (a currency without one is
 * absent), and `sourceTime` and `stale` of the oldest of these prices.
 */
export type WalletBitcoinPrepareFiat = Partial<Record<WalletFiatCurrency, WalletBitcoinPrepareFiatValue>> & {
  sourceTime: string;
  stale: boolean;
  /** `true` on a test network (`BitcoinTestnet4`, `BitcoinRegtest`): valued at the BTC mainnet price, no market value. */
  testValue: boolean;
};

/**
 * `POST /wallet/bitcoin/:blockchain/submit` (bearer): at most one of `transactionHex` or `psbt` (signed). Without
 * either, wallet-api answers the stored outcome of the prepared payment (409 `PaymentNotSubmitted` when its signed
 * transaction never arrived, so nothing was sent; wallet-api then ends the prepared payment, and a later submit of it
 * answers 410).
 */
export type WalletBitcoinSubmitRequest = { prepareId: string; confirmation?: WalletSubmitConfirmation } & (
  | { transactionHex: string; psbt?: never }
  | { psbt: string; transactionHex?: never }
  | { transactionHex?: never; psbt?: never }
);

/**
 * `POST /wallet/bitcoin/:blockchain/prepare/:prepareId/confirm/begin` (bearer, feature `transactionPasskeyConfirmation`;
 * 403 `WalletFeatureDisabled` while it is off): WebAuthn request options for the active passkeys of the account, for
 * one prepared payment (a payment, a cancelling replacement, a DFX Ultra payment, or with `BitcoinRegtest` a prepare of
 * the account's stable Waystone address wherever wallet-api offers Waystone,
 * `WalletWaystoneLiveSubmitRequest.confirmation`), valid once, for 5 minutes, in this session. The `challenge` (base64url) is 64 bytes: 32 random bytes, then SHA-256 of the UTF-8 text
 * `dfx-wallet-transaction-confirmation:v1` + `\n` + blockchain + `\n` + lower-case `prepareId` + `\n` + lower-case
 * `txid` (no trailing newline). A device confirms only a challenge whose last 32 bytes are that digest of the payment
 * it signs (`transactionConfirmationDigest` of `@dfx.swiss/wallet`). 404 `PrepareNotFound`,
 * `PasskeyCredentialNotFound`; 409 `PrepareAlreadySubmitted`; 410 `PrepareExpired`; 429 `PrepareRateLimited`,
 * `ChallengeRateLimited`; 503 `ChallengeLockBusy`. For an e-mail account (feature `emailPasswordLogin`, no passkey)
 * the same bound challenge comes without the WebAuthn options and with `keyParameters`; 409 `ConfirmationKeyMissing`
 * while the account has no confirmation key yet. The answer names no end: the challenge lives 5 minutes and is used
 * once. The payment has no time limit a device could read: wallet-api alone ends it, with 410 `PrepareExpired`.
 */
export interface WalletTransactionConfirmationBeginResponse extends WalletAuthenticateBeginResponse {
  prepareId: string;
  /** The txid of the prepared payment the challenge is bound to. */
  txid: string;
  /**
   * How the payment is to be confirmed: `passkey`, a WebAuthn assertion of a passkey of the account for `challenge`;
   * `password`, the confirmation for an e-mail account without a passkey. A wallet-api that does not send it (none
   * does before DFXswiss/wallet-api#176, which adds it) means `passkey`. `WalletApiAuth.transactionConfirmation` of
   * `@dfx.swiss/wallet` confirms with the passkey only and refuses `password` (`confirmation-mismatch`); the e-mail
   * confirmation (`emailPasswordConfirmer`) confirms only `password` (or no kind, with `keyParameters`).
   */
  kind?: 'passkey' | 'password';
  /** For an e-mail account only: how its device derives the confirmation key from the wallet password. */
  keyParameters?: WalletEmailConfirmationKeyParameters;
}

/**
 * What an e-mail account's device needs to derive its confirmation key (wallet-api README, "Transaction confirmation",
 * "E-mail accounts"): the Argon2id parameters of its login proof (`auth_kdf`), the algorithm and the HKDF info of the
 * key, so no prelogin is needed after a reload or on another device.
 */
export interface WalletEmailConfirmationKeyParameters {
  kdf: WalletPassphraseKdf;
  algorithm: 'Ed25519';
  /** `dfx-wallet-email-confirm-v1`. */
  keyInfo: string;
}

/**
 * `confirmation` of a signed submit (feature `transactionPasskeyConfirmation`): the `challengeId` of
 * {@link WalletTransactionConfirmationBeginResponse} and the WebAuthn assertion of a passkey of the account for its
 * challenge, without PRF results. While the feature is on, wallet-api queues a signed payment only with it (403
 * `TransactionConfirmationRequired`, 400 `TransactionConfirmationInvalid`); a repeat of a payment it queued already and
 * a submit without a signed transaction need none. While it is off, wallet-api ignores it.
 */
export interface WalletTransactionConfirmation {
  challengeId: string;
  /** `AuthenticationResponseJSON`, PRF results stripped. */
  response: WalletWebAuthnResponseJSON;
  /**
   * Not from wallet-api, whose `confirm/begin` answer names no end (the challenge lives 5 minutes): an end a gate of the
   * device (`confirmTransaction`) may note, for information alone. `BitcoinSend` of `@dfx.swiss/wallet` neither compares
   * it with a clock nor sends it; whether a confirmation still counts is wallet-api's answer to the submit
   * (`TransactionConfirmationInvalid`). No part of the request; wallet-api ignores it.
   */
  expiresAt?: string;
}

/**
 * The confirmation of an e-mail account, which has no passkey (feature `emailPasswordLogin`): the `challengeId` of the
 * same `confirm/begin` and the Ed25519 signature of the account's confirmation key (its public key is the
 * `confirmPublicKey` of register and login, `newConfirmPublicKey` of the password change) over the UTF-8 text
 * `dfx-wallet-email-transaction-confirmation:v1`, a line feed, then the 64 challenge bytes. wallet-api decides the kind
 * of the account from its database; a wrong signature counts in the e-mail login's failure throttle.
 */
export interface WalletEmailTransactionConfirmation {
  challengeId: string;
  /** 64 bytes, base64url. */
  signature: string;
}

/**
 * `confirmation` of a signed submit (Bitcoin and DFX Ultra): the passkey assertion ({@link WalletTransactionConfirmation},
 * what `WalletApiAuth.transactionConfirmation` answers) or the signature of an e-mail account
 * ({@link WalletEmailTransactionConfirmation}). A name of its own, so `WalletTransactionConfirmation` stays the passkey
 * shape.
 */
export type WalletSubmitConfirmation = WalletTransactionConfirmation | WalletEmailTransactionConfirmation;

export interface WalletBitcoinSubmitResponse {
  txid: string;
  prepareId: string;
  /** `true` for a repeat of an already submitted transaction (no second broadcast). */
  alreadySubmitted: boolean;
  /**
   * `broadcast` (HTTP 200), `queued` (HTTP 202: not sent yet, the sync service keeps trying; the payment is
   * unresolved) or `confirmed` (HTTP 200).
   */
  status?: 'queued' | 'broadcast' | 'confirmed';
  /** {@link WalletHistoryId} of the payment's entry of the merged history, on 200 and 202 alike. */
  historyId?: WalletHistoryId;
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

// --- EVM networks (family `evm`) ----------------------------------------------------------------------------
// Every route needs a wallet session and works on the account's one EVM address. In this order they refuse with 403
// `WalletFamilyDisabled`, 403 `WalletNetworkDisabled` (404 `EvmNetworkUnknown` for another `:network`) and 401. wallet-api
// answers from its database; its sync service alone reads the chains. Amounts are whole decimal numbers in the smallest
// unit of the asset, as text; times are ISO 8601.

/** Hex text with `0x`: an address (with the EIP-55 checksum in answers), a hash, call data or a signed transaction. */
export type WalletHex = `0x${string}`;

export type WalletEvmFeeChoice = 'slow' | 'normal' | 'fast';

export interface WalletEvmBalance {
  /** The `id` of `GET /wallet/assets`. */
  assetId: string;
  amount: string;
}

/** `GET /wallet/evm/:network/account` (bearer). 409 `AddressNotRegistered`. */
export interface WalletEvmAccount {
  network: WalletEvmNetworkId;
  address: WalletHex;
  /** The chain id transactions are signed for: the real one in Production, the simulated one elsewhere. */
  chainId: number;
  syncedAt: string | null;
  /** False while the first sync, the old history or an unexplained difference is open. */
  complete: boolean;
  /** Every asset of the network the address holds. */
  balances: WalletEvmBalance[];
  /**
   * One row per version of a payment: first those that are `queued` or `broadcast`, then those that ended in the last 7
   * days, each newest first, together at most 50.
   */
  outgoing: WalletEvmPayment[];
  /** True while a payment is `queued`: a prepare is refused then (`PaymentUnresolved`). */
  unresolved: boolean;
}

/** Query of `GET /wallet/evm/:network/transactions`: `limit` 1 to 100, 50 without it; `cursor` is a `nextCursor`. */
export interface WalletEvmTransactionsQuery {
  limit?: number;
  cursor?: string;
  assetId?: string;
}

/** `adjustment`: a change of a balance without a transaction that explains it. */
export type WalletEvmTransactionKind = 'native' | 'internal' | 'token' | 'fee' | 'adjustment';

export interface WalletEvmTransactionEntry {
  id: string;
  /** Null only for an `adjustment`. */
  hash: WalletHex | null;
  kind: WalletEvmTransactionKind;
  assetId: string;
  /** Signed: negative for what left the address. */
  amount: string;
  counterparty: WalletHex | null;
  /** The fee the address paid for the transaction, in the native coin; null when another address paid it. */
  fee: string | null;
  time: string;
  confirmations: number;
  success: boolean;
}

/** `GET /wallet/evm/:network/transactions` (bearer), newest first. 409 `AddressNotRegistered`, 400 `BadRequest`. */
export interface WalletEvmTransactionPage {
  entries: WalletEvmTransactionEntry[];
  /** Null on the last page. */
  nextCursor: string | null;
  syncedAt: string | null;
  complete: boolean;
}

/** `eip1559` on every network but BNB Smart Chain, which uses `legacy`. */
export type WalletEvmGasPrice =
  | { type: 'eip1559'; maxFeePerGas: string; maxPriorityFeePerGas: string }
  | { type: 'legacy'; gasPrice: string };

/**
 * `GET /wallet/evm/:network/fees` (bearer): the gas price of each choice; `transferCost` is the highest fee of a transfer
 * of the native coin at this price. 503 `FeeEstimatesUnavailable`.
 */
export type WalletEvmFees = Record<WalletEvmFeeChoice, WalletEvmGasPrice & { transferCost: string }> & {
  syncedAt: string;
};

/**
 * `POST /wallet/evm/:network/prepare` (bearer): a payment of `amount`, or of everything (`max`), to `recipient`.
 * `allowOwnDestination` is needed to pay to the own address (422 `DestinationIsOwnAddress` else).
 */
export type WalletEvmPrepareRequest = {
  assetId: string;
  recipient: WalletHex;
  fee: WalletEvmFeeChoice;
  allowOwnDestination?: boolean;
} & ({ amount: string; max?: never } | { max: true; amount?: never });

/** What a payment does. A later wallet-api adds types; a device signs none it does not know. */
export interface WalletEvmAction {
  type: 'transfer';
  assetId: string;
  recipient: WalletHex;
  /** Null while a `max` payment is `estimating`. */
  amount: string | null;
}

/**
 * `estimating` until the sync service has the gas and the fee; then `prepared` (to sign) or `refused`; `queued` and
 * `broadcast` after the submit; `confirmed`, `rejected` (never on the chain), `reverted` (mined, but what was confirmed
 * was not moved), `replaced` and `expired` are ends.
 */
export type WalletEvmPaymentState =
  | 'estimating'
  | 'prepared'
  | 'refused'
  | 'queued'
  | 'broadcast'
  | 'confirmed'
  | 'rejected'
  | 'reverted'
  | 'replaced'
  | 'expired';

export type WalletEvmPaymentKind = 'payment' | 'speedUp' | 'cancel';

/**
 * Why a payment is `refused`; nothing was signed. `InsufficientFundsForFee` names the native coin: `missing` is what the
 * address needs for the fee (for a payment of the native coin, `required` includes the amount).
 */
export type WalletEvmPaymentRefusal =
  | { code: 'WouldRevert' }
  | {
      code: 'InsufficientFunds' | 'InsufficientFundsForFee';
      assetId: string;
      required: string;
      available: string;
      missing: string;
    };

/** The unsigned transaction of a prepared payment. Its access list is always empty. */
export type WalletEvmUnsignedTransaction = WalletEvmGasPrice & {
  chainId: number;
  nonce: number;
  to: WalletHex;
  value: string;
  data: WalletHex;
  gasLimit: string;
};

export interface WalletEvmSigning {
  transaction: WalletEvmUnsignedTransaction;
  /** A device computes the hash itself, compares it and signs its own, never this one. */
  signingHash: WalletHex;
}

/** In the native coin. */
export interface WalletEvmPaymentFee {
  assetId: string;
  /** The highest fee of the payment: gas limit times the highest gas price, plus the L1 data fee with a reserve. */
  ceiling: string;
  /** An estimate within `ceiling`; the signature does not bound it (Optimism and Base charge it on top of the gas). */
  l1DataFee: string;
}

/** `reason` is the {@link WalletApiErrorCode} the route would answer. */
export type WalletEvmPossible = { possible: true } | { possible: false; reason: WalletApiErrorCode | string };

/** Decimal strings with 2 decimals; null where the asset has no price in the currency. */
export interface WalletEvmFiatValue {
  amount: string | null;
  /** Value of `fee.ceiling`. */
  fee: string | null;
}

/** A currency without any price is absent. */
export type WalletEvmFiat = Partial<Record<WalletFiatCurrency, WalletEvmFiatValue>> & {
  sourceTime: string;
  stale: boolean;
  /** `true` on a simulated chain (everywhere but Production), where the coins are worth nothing. */
  testValue: boolean;
};

/**
 * One version of a payment: the answer of every payment route. `GET /wallet/evm/:network/payments/:prepareId` (bearer)
 * reads it; ask again while it is `estimating`. 404 `PrepareNotFound`.
 */
export interface WalletEvmPayment {
  prepareId: string;
  network: WalletEvmNetworkId;
  /** The address the nonce was read for and that has to sign. A device signs only when it is the address of its own key. */
  from: WalletHex;
  state: WalletEvmPaymentState;
  kind: WalletEvmPaymentKind;
  /** For a `speedUp` and a `cancel`: the `prepareId` of the payment itself, its first version. */
  replaces: string | null;
  /**
   * For a `speedUp` and a `cancel` while `signing` is there: the signed transactions of all versions so far, from the
   * payment itself to the newest, so that a device proves by its own signatures what it replaces. Else empty.
   */
  versionTransactions: WalletHex[];
  /** For a `speedUp` and a `cancel`, the action of the payment they replace. */
  action: WalletEvmAction;
  /** There exactly while the state is `prepared`. */
  signing: WalletEvmSigning | null;
  /** Null while `estimating`. */
  fee: WalletEvmPaymentFee | null;
  /** The values of the amount and of `fee.ceiling`, only while `prepared`; absent without any price. */
  fiat?: WalletEvmFiat;
  speedUp: WalletEvmPossible;
  cancel: WalletEvmPossible;
  /** Only while `refused`. */
  refusal: WalletEvmPaymentRefusal | null;
  /** Until when it can be submitted. */
  expiresAt: string;
  hash: WalletHex | null;
  confirmations: number;
}

/** `POST /wallet/evm/:network/payments/:prepareId/speed-up` (bearer). */
export interface WalletEvmSpeedUpRequest {
  fee: WalletEvmFeeChoice;
}

/**
 * `POST /wallet/evm/:network/prepare/:prepareId/confirm/begin` (bearer, feature `transactionPasskeyConfirmation`; 403
 * `WalletFeatureDisabled` while it is off), as {@link WalletTransactionConfirmationBeginResponse} for Bitcoin, with
 * another digest and without a `txid` (the transaction hash covers the signature). The last 32 bytes of the challenge are
 * SHA-256 of the UTF-8 text `dfx-wallet-evm-confirmation:v1` + `\n` + network id + `\n` + lower-case `prepareId` + `\n` +
 * lower-case signing hash with `0x` (no trailing newline). A device confirms only that digest of the payment it signs.
 * The answer names no end: the challenge lives 5 minutes and is used once, and the payment ends at its own `expiresAt`
 * ({@link WalletEvmPayment}). `kind` is always there and tells the two forms apart: `passkey`, with the WebAuthn request
 * options for the active passkeys of the account beside the other fields; `password`, an e-mail account, without them.
 */
export type WalletEvmConfirmationBeginResponse = { prepareId: string } & (
  | (WalletAuthenticateBeginResponse & { kind: 'passkey'; keyParameters?: never })
  | {
      kind: 'password';
      /** base64url of 64 bytes: 32 random ones, then the digest. */
      challenge: string;
      /** Goes into `confirmation.challengeId` of the submit, as for a passkey. */
      challengeId: string;
      /** How the device derives the confirmation key from the wallet password. */
      keyParameters?: WalletEmailConfirmationKeyParameters;
    }
);

/**
 * `POST /wallet/evm/:network/submit` (bearer). Without `transaction` the answer is the outcome of an earlier submit (409
 * `PaymentNotSubmitted` when none arrived). Repeating a submit is safe: the first stored transaction counts.
 */
export type WalletEvmSubmitRequest = { prepareId: string } & (
  | { transaction: WalletHex; confirmation?: WalletSubmitConfirmation }
  | { transaction?: never; confirmation?: never }
);

// --- Asset registry (switch `assetList`) --------------------------------------------------------------------

/** Wallet families of the registry (`WalletFamilies` keys). */
export type WalletAssetFamily = 'bitcoin' | 'evm' | 'spark';

/** One network of `GET /wallet/assets`. */
export interface WalletRegistryNetwork {
  /** Stable key, e.g. `Bitcoin`, `BitcoinTestnet4`. */
  id: string;
  name: string;
  family: WalletAssetFamily;
  testnet: boolean;
}

/** One asset of `GET /wallet/assets`; the app shows only these, sorted by `sortOrder`. */
export interface WalletRegistryAsset {
  /** Stable key `<network id>:<symbol>`, e.g. `Bitcoin:BTC`; the `assetId` of the portfolio. */
  id: string;
  /**
   * Key of the asset this entry is a form of, e.g. `BTC` for `Bitcoin:BTC` and `Spark:BTC`: entries with the same key
   * are the same asset on different networks. Opaque: compare it, never read a meaning from it or from the symbol. It
   * does not say which holding of the portfolio an entry is in; only `parts` of {@link WalletPortfolioHolding} does.
   */
  asset: string;
  network: string;
  family: WalletAssetFamily;
  symbol: string;
  name: string;
  decimals: number;
  type: 'native' | 'token';
  /** Set exactly for a token. */
  contractAddress: string | null;
  /** Whether the app may offer sending and receiving it. */
  send: boolean;
  receive: boolean;
  sortOrder: number;
}

/**
 * `GET /wallet/assets` (public): the central, read-only registry of supported networks and assets. Entries of a family
 * that is off and, on production, test networks are left out. 403 `WalletFeatureDisabled` while `assetList` is off.
 */
export interface WalletAssetRegistry {
  networks: WalletRegistryNetwork[];
  assets: WalletRegistryAsset[];
  /** ISO 8601; moves whenever an entry is added, changed or removed. */
  updatedAt: string;
}

// --- Swap through DFX (switch `dfxSwap`) --------------------------------------------------------------------

const WALLET_SWAP_PAYMENTS = ['bitcoin', 'lightning', 'spark', 'evm'] as const;
const WALLET_SWAP_LOGINS = ['bitcoin', 'spark', 'evm'] as const;

/** How the wallet pays the deposit of a swap: exactly the values this client knows ({@link knownWalletSwapAssets}). */
export type WalletSwapPayment = (typeof WALLET_SWAP_PAYMENTS)[number];

/**
 * The wallet address the DFX session must be signed in with: DFX pays a swap out to that address. Exactly the values
 * this client knows ({@link knownWalletSwapAssets}).
 */
export type WalletSwapLogin = (typeof WALLET_SWAP_LOGINS)[number];

interface WalletSwapAsset {
  /** The id of the asset in `GET /wallet/assets`, e.g. `Bitcoin:BTC`. */
  assetId: string;
  /** The wallet network the coins move on, e.g. `Bitcoin`; `Lightning` moves the balance of the Spark wallet. */
  networkId: string;
  /** The id of the asset at DFX: `sourceAsset.id` or `targetAsset.id` of the order. */
  dfxAssetId: number;
}

export interface WalletSwapSource extends WalletSwapAsset {
  payment: WalletSwapPayment;
}

export interface WalletSwapTarget extends WalletSwapAsset {
  login: WalletSwapLogin;
}

/**
 * `GET /wallet/swap/assets` (public): what can be swapped through DFX. A pair is every source with every target of
 * another `assetId`. Both lists are empty while DFX's list was never read or was last read more than 60 minutes ago.
 * 403 `WalletFeatureDisabled` while `dfxSwap` is off. `WalletApi` answers it through {@link knownWalletSwapAssets}.
 */
export interface WalletSwapAssets {
  /** When DFX's asset list was last read, ISO 8601; null before the first read. */
  updated: string | null;
  sources: WalletSwapSource[];
  targets: WalletSwapTarget[];
}

/**
 * The answer of `GET /wallet/swap/assets` without the sources and targets whose `payment` or `login` this client does
 * not know: a newer wallet-api may add one, and an app cannot pay or receive such a swap before it is updated.
 */
export function knownWalletSwapAssets(assets: WalletSwapAssets): WalletSwapAssets {
  return {
    ...assets,
    sources: assets.sources.filter(({ payment }) => WALLET_SWAP_PAYMENTS.includes(payment)),
    targets: assets.targets.filter(({ login }) => WALLET_SWAP_LOGINS.includes(login)),
  };
}

// --- Portfolio (switch `portfolioHistory`) ------------------------------------------------------------------

/** `synced`; `syncing` (initial synchronization, values unknown); `stale` (last known values, not current). */
export type WalletSyncState = 'synced' | 'syncing' | 'stale';

/**
 * Where a portfolio asset comes from: `chain` (the wallets synced from the chain), `spark` (the account's Spark wallet,
 * while the family `spark` is on) or `fiat` (the EUR and CHF balances of the linked DFX account, while the switches
 * `fiatBalances` and `dfxHistory` are on).
 */
export type WalletPortfolioSource = 'chain' | 'spark' | 'fiat';

/** The portfolio assets of the fiat balances (source `fiat`); their balance is in cents. */
export type WalletPortfolioFiatAssetId = 'fiat:EUR' | 'fiat:CHF';

/** One asset of the portfolio. An unknown balance or value is `null` with its state, never 0. */
export interface WalletPortfolioAsset {
  /** `<network id>:<symbol>` of the asset registry, or `fiat:EUR` / `fiat:CHF` of the source `fiat`. */
  assetId: WalletPortfolioFiatAssetId | string;
  /** A later source may follow; show an unknown one like any other asset. */
  source: WalletPortfolioSource | string;
  /** Integer of the smallest unit (sats for BTC, cents for a fiat balance) as a decimal string; null while unknown. */
  balance: string | null;
  value: number | null;
  state: WalletSyncState;
  /** A test network valued with the BTC mainnet price. */
  testValue: boolean;
}

/**
 * One asset of the portfolio overview, summed by wallet-api over all its networks; a fiat balance is a holding with one
 * part. Coins of test networks are holdings of their own and never add to real money.
 */
export interface WalletPortfolioHolding {
  /**
   * Opaque key of the holding: an asset of the registry, e.g. `BTC` or `test:BTC`; `fiat:EUR` / `fiat:CHF` for a fiat
   * balance; where the registry states no asset, the `assetId` of its parts, for a test value `test:<assetId>`. It can
   * differ from the registry's `asset` of a part: `Spark:BTC` (registry `BTC`) is in `test:BTC` while Spark runs on a
   * test network. Never match a holding by the registry's `asset`; only `parts` names its entries.
   */
  asset: WalletPortfolioFiatAssetId | string;
  /** E.g. `BTC`; `EUR` / `CHF` for a fiat balance. */
  symbol: string;
  name: string;
  /** The unit of `balance`: the largest number of decimals of the asset over its networks, 2 for a fiat balance. */
  decimals: number;
  /** Sum over the networks in the unit of `decimals`, an integer as a decimal string; null unless every part is known. */
  balance: string | null;
  /** Sum of the parts' values in the currency of the portfolio; null unless every part's value is known. */
  value: number | null;
  /** `syncing` while any part is (`balance` and `value` are then null, never a partial sum), else `stale` likewise. */
  state: WalletSyncState;
  /** Coins of a test network, as in {@link WalletPortfolioAsset}. */
  testValue: boolean;
  /** The entries of `assets` summed here, each balance in the unit of its own registry entry. */
  parts: WalletPortfolioAsset[];
}

/** The fields both portfolio answers share. */
export interface WalletPortfolioStatus {
  currency: WalletFiatCurrency;
  state: WalletSyncState;
  /** ISO 8601; null before the sync service first computed the account. */
  syncedAt: string | null;
  /** ISO 8601. */
  pricesSyncedAt: string | null;
  pricesStale: boolean;
  testValue: boolean;
}

/**
 * `GET /wallet/portfolio?currency=` (bearer), answered from wallet-api's database. Errors: 400 `CurrencyInvalid`, 403
 * `WalletFeatureDisabled`, 429 `PortfolioRateLimited`, 503 `PricesNotSynced`.
 */
export interface WalletPortfolio extends WalletPortfolioStatus {
  /** Null while any asset's value is unknown (never a partial sum). */
  total: number | null;
  /** One entry per network and asset. The overview lists `holdings`, never these. */
  assets: WalletPortfolioAsset[];
  /**
   * The overview: one entry per asset, in display order; every entry of `assets` is a part of exactly one. Absent from
   * an older wallet-api: the overview is then not available, and a client never sums `assets` itself.
   */
  holdings?: WalletPortfolioHolding[];
}

export interface WalletPortfolioPoint {
  /** Unix seconds. */
  time: number;
  /** Null while syncing. */
  value: number | null;
}

/**
 * `GET /wallet/portfolio/history?currency=&period=` (bearer): at most 120 points, oldest first, on a fixed grid; the
 * last point equals `total` of the portfolio. Errors as the portfolio, and 400 `PeriodInvalid`.
 */
export interface WalletPortfolioHistory extends WalletPortfolioStatus {
  period: WalletHistoryPeriod;
  points: WalletPortfolioPoint[];
}

// --- Receipts (switch `chainReceipts`) -----------------------------------------------------------------------

export type WalletReceiptLanguage = 'de' | 'en' | 'fr' | 'it';

/** The query string of a receipt (`?currency=…&language=…&importId=…`), every value percent-encoded. */
export function walletReceiptQuery(query: WalletReceiptQuery): string {
  const { currency, language, importId } = query;
  return `?${Object.entries({ currency, language, importId })
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`)
    .join('&')}`;
}

/**
 * Query of `GET /wallet/bitcoin/:blockchain/transactions/:txid/receipt` (bearer). The answer is a PDF
 * (`application/pdf`, as a download); errors 400 `TxidInvalid`/`CurrencyInvalid`/`LanguageInvalid`/`ImportIdInvalid`,
 * 403 `WalletFamilyDisabled`/`WalletFeatureDisabled`, 404 `TransactionNotFound`, 409 `TransactionDropped`, 429
 * `ReceiptRateLimited`, 503 `PricesNotSynced`.
 */
export interface WalletReceiptQuery {
  currency: WalletFiatCurrency;
  /** Default `en`. */
  language?: WalletReceiptLanguage;
  /** The wallet of the receipt: absent for the passkey wallet, else the id of an imported seed or wallet. */
  importId?: string;
}

// --- Password wallet (switch `passwordWallet`) --------------------------------------------------------------

/** An encrypted secret as wallet-api stores it (the shape of an imported seed). */
export type WalletEncryptedSecret = WalletImportedSeed;

/** `GET /wallet/seed` (bearer). `walletSeed` is null for a `prf` account and before a password account stored it. */
export interface WalletSeedState {
  seedProtection: WalletSeedProtection;
  walletSeed: WalletEncryptedSecret | null;
}

/**
 * `POST /wallet/seed` (bearer): the wallet's own seed, drawn and encrypted on the device, with exactly one passphrase
 * slot. Once per `password` account (409 `WalletSeedExists`, 409 `SeedProtectionMismatch` for a `prf` account).
 */
export interface WalletSeedRequest {
  /** Lower-case UUID chosen by the device. */
  id: string;
  payload: WalletEncryptedPayload;
  slots: [WalletPassphraseSlotRequest];
}

/** `POST /wallet/seed/password/begin` (bearer): request options of the step-up assertion. */
export type WalletSeedPasswordBeginResponse = WalletAuthenticateBeginResponse;

export interface WalletSecretSlot<S> {
  secretId: string;
  slot: S;
}

/**
 * `POST /wallet/seed/password` (bearer): one new passphrase slot for every secret of the account that has one, and no
 * other (409 `PassphraseSlotsMismatch`), with a fresh passkey assertion on the challenge of `password/begin`.
 */
export interface WalletSeedPasswordRequest {
  /** 1..41 entries, distinct secret and slot ids. */
  slots: WalletSecretSlot<WalletPassphraseSlotRequest>[];
  challengeId: string;
  /** `AuthenticationResponseJSON`, PRF results stripped. */
  response: WalletWebAuthnResponseJSON;
}

export interface WalletSeedPasswordResponse {
  slots: WalletSecretSlot<WalletEncryptedSlot>[];
}

// --- E-mail and password accounts (switch `emailPasswordLogin`, together with `passwordWallet`) ---------------
// A wallet account that signs in with an e-mail address and a login proof instead of a passkey. Its seed is the
// password wallet's seed (`GET`/`POST /wallet/seed`). The login proof is HKDF-SHA-256 of an Argon2id key of the
// password, made on the device; it cannot open the seed. The password and every key stay on the device. While either
// switch is off every route answers 403 `WalletFeatureDisabled` before any other work. Every route answers 200; an
// address wallet-api does not accept is 400 `EmailInvalid`, a malformed proof 400 `LoginProofInvalid`. While wallet-api's
// e-mail login secrets are not set, every route answers 503 `EmailLoginNotConfigured` (treat it like the switch off).
// A refusal to wait (429 `EmailLoginRateLimited`,
// `RegistrationRateLimited`, `ChallengeRateLimited`, `WalletSeedRateLimited`; 503 `ChallengeLockBusy`) carries
// `retryAfter`, whole seconds, in its body: `ApiException.retryAfter`.

/** `POST /wallet/email/prelogin` (public). */
export interface WalletEmailPreloginRequest {
  email: string;
}

/**
 * The Argon2id parameters of the account's login proof. For an unknown address wallet-api answers deterministic fake
 * parameters, so the answer does not tell whether an account exists.
 */
export interface WalletEmailPreloginResponse {
  kdf: WalletPassphraseKdf;
}

/**
 * `POST /wallet/email/register` (public): creates a `password` account; the answer is the session of
 * `register/finish`. The device then stores its seed with `POST /wallet/seed`. 409 `EmailTaken`; 400
 * `WalletNameInvalid` for a wallet name that is empty, longer than 64 characters or holds a control or format character.
 */
export interface WalletEmailRegisterRequest {
  email: string;
  /** The Argon2id parameters of the login proof, with a fresh random salt (floors as {@link WalletPassphraseKdf}). */
  kdf: WalletPassphraseKdf;
  /** 32 bytes, base64url. */
  loginProof: string;
  /**
   * The Ed25519 public key of the account's confirmation key, 32 bytes, base64url: the key that signs a transaction
   * confirmation ({@link WalletEmailTransactionConfirmation}). Its 32-byte private key is derived on the device from the
   * same Argon2id output as `loginProof` (HKDF-SHA-256, salt empty, info `dfx-wallet-email-confirm-v1`). 400
   * `ConfirmPublicKeyInvalid` when it is not 32 bytes in canonical base64url.
   */
  confirmPublicKey: string;
  walletName?: string;
}

/**
 * `POST /wallet/email/login` (public): the answer is the session of `authenticate/finish`. A wrong proof and an
 * unknown address answer the same 401 `EmailLoginFailed`; failures are throttled (429 `EmailLoginRateLimited`).
 */
export interface WalletEmailLoginRequest {
  email: string;
  /** 32 bytes, base64url. */
  loginProof: string;
  /**
   * The Ed25519 public key of the confirmation key of this password (as at register). wallet-api stores it only after
   * the proof verified and only for an account that has none yet (one created before the key); this device sends it at
   * every login, so such an account gets its key at its next login. 400 `ConfirmPublicKeyInvalid` when it is not 32
   * bytes in canonical base64url.
   */
  confirmPublicKey?: string;
}

/**
 * `POST /wallet/email/password` (bearer): the password change of an e-mail account. The step-up is the current login
 * proof (401 `EmailLoginFailed` when it is wrong); it replaces the login proof, its parameters and every passphrase
 * slot of the account at once, with the rules of `POST /wallet/seed/password` (409 `PassphraseSlotsMismatch`), and ends
 * every other session of the account. 409 `EmailAccountRequired` for an account without e-mail login.
 */
export interface WalletEmailPasswordRequest {
  /** The current login proof, 32 bytes, base64url. */
  loginProof: string;
  /** The Argon2id parameters of the new login proof, with a fresh random salt. */
  kdf: WalletPassphraseKdf;
  /** The new login proof, 32 bytes, base64url. */
  newLoginProof: string;
  /**
   * The Ed25519 public key of the new confirmation key, from the same Argon2id output as `newLoginProof`. 400
   * `ConfirmPublicKeyInvalid` when it is not 32 bytes in canonical base64url.
   */
  newConfirmPublicKey: string;
  /** 1..41 entries, distinct secret and slot ids. */
  slots: WalletSecretSlot<WalletPassphraseSlotRequest>[];
}

/** A stored passphrase slot, as the password change of an e-mail account answers it. */
export interface WalletStoredPassphraseSlot extends WalletEncryptedSlot {
  kind: 'passphrase';
  credentialId: null;
  kdf: WalletPassphraseKdf;
}

/** The new passphrase slot of every secret, as stored. */
export interface WalletEmailPasswordResponse {
  slots: WalletSecretSlot<WalletStoredPassphraseSlot>[];
}

// --- Wallet management (switch `walletManagement`) ----------------------------------------------------------

export type WalletKind = 'passkey' | 'seed' | 'private-key' | 'xpub' | 'address';

/** Script types of the fixed addresses of a wallet. */
export type WalletAddressScriptType = WalletBitcoinScriptType | 'sh' | 'wsh';

export interface WalletListDescriptor {
  descriptorId: string;
  blockchain: WalletBitcoinBlockchain;
  descriptor: string;
  scriptType: WalletBitcoinScriptType;
  scannedAt: string | null;
}

export interface WalletListAddress {
  blockchain: WalletBitcoinBlockchain;
  address: string;
  scriptType: WalletAddressScriptType;
  /** The single-key descriptor of a private-key wallet, the account descriptor of an xpub wallet. */
  descriptor: string | null;
  /** xpub wallet: receive (0) or change (1); null otherwise. */
  chain: 0 | 1 | null;
  index: number | null;
  syncing: boolean;
  /** xpub wallet: whether the address has a transaction. Absent for other kinds and from an older wallet-api. */
  used?: boolean;
}

/**
 * The next receive address of a wallet: chain 0 at the first index after the highest one with a transaction. An app
 * shows it only through `walletReceiveAddress` of `@dfx.swiss/wallet`, which derives it on the device.
 */
export interface WalletReceive {
  index: number;
  address: string;
}

/**
 * Why a wallet has no `receive`: `scanning` until its first scan has ended, `address-cap` when the account watches as
 * many addresses as it can, `sync-error` when an address of the wallet cannot be read.
 */
export type WalletReceiveMissing = 'scanning' | 'address-cap' | 'sync-error';

/**
 * One wallet of `GET /wallet/wallets`, also the answer of the create routes and of `renameWallet`. With the feature
 * `walletNames` an `address` or `xpub` wallet carries its `name`; the name of a seed or private key stays inside its
 * ciphertext on the device.
 */
export interface WalletListEntry {
  /** `passkey` for the passkey wallet, else a UUID (the `importId` of `account` and `balance-history`). */
  id: string;
  kind: WalletKind;
  createdAt: string;
  blockchains: WalletBitcoinBlockchain[];
  watchOnly: boolean;
  /** `['wpkh']` where `prepare` can spend the wallet's coins, else empty. */
  spendableScriptTypes: WalletBitcoinScriptType[];
  readOnlyReason: 'WatchOnly' | 'ScriptTypeNotSpendable' | null;
  syncState: 'none' | 'syncing' | 'synced' | 'error';
  /** The account descriptor of an xpub wallet, else null. */
  descriptor: string | null;
  descriptors: WalletListDescriptor[];
  addresses: WalletListAddress[];
  /** The ciphertext of a `seed` or `private-key` wallet, else null. */
  secret: { payload: WalletEncryptedPayload; slots: WalletEncryptedSlot[] } | null;
  /**
   * Feature `walletNames`: the name of an `address` or `xpub` wallet, null for none and for every other kind. Absent
   * while the feature is off and from an older wallet-api.
   */
  name?: string | null;
  /** xpub wallet: its next receive address, null when wallet-api can name none. Absent from an older wallet-api. */
  receive?: WalletReceive | null;
  /** Why `receive` is null, else null. A value this type does not name reads as `sync-error`. */
  receiveMissing?: WalletReceiveMissing | null;
  /**
   * Only on an xpub wallet that can be a device account (script type `wpkh`, its BIP-84 origin and a known master
   * fingerprint): `bound` once the account proved the key ({@link WalletDeviceProofRequest}). A bound wallet is not
   * `watchOnly`. Absent from every other wallet and from a wallet-api without device accounts.
   */
  device?: { bound: boolean };
}

/**
 * `POST /wallet/wallets/:id/device/challenge` (bearer, features `walletManagement` and `hardwareWallets`): what the key
 * of an xpub wallet signs to bind the wallet to the account. Single-use, at most five open ones per account (429
 * `ProofRateLimited`).
 */
export interface WalletDeviceChallenge {
  challengeId: string;
  /** `DFX Web Wallet key proof <descriptor checksum> <32 hex characters>`. */
  message: string;
  expiresAt: string;
}

/**
 * `POST /wallet/wallets/:id/device` (bearer, same features): the signed message of a {@link WalletDeviceChallenge},
 * by the P2WPKH key of the wallet's first receive address (`BitBox02Signer.signKeyProof` of `@dfx.swiss/wallet`).
 * Answers the wallet with `device: { bound: true }`; 400 `ProofInvalid` for a wrong, used or expired proof.
 */
export interface WalletDeviceProofRequest {
  challengeId: string;
  /** Bitcoin signed message, the compact 65 bytes in base64. */
  signature: string;
}

/** `GET /wallet/wallets` (bearer): the passkey wallet first, then by creation. */
export interface WalletList {
  items: WalletListEntry[];
}

/**
 * The optional filter of `GET /wallet/wallets?kind=&blockchain=`: only the wallets of that `kind`, and only those whose
 * `blockchains` hold that `blockchain`. An absent value is no filter. 400 `WalletFilterInvalid` for an unknown kind,
 * 403 `WalletFamilyDisabled` while the family of the network is off, 404 `EsploraNotConfigured` for an unknown network.
 */
export interface WalletListQuery {
  kind?: WalletKind;
  blockchain?: WalletBitcoinBlockchain;
}

/** `POST /wallet/wallets/addresses` (bearer): a watch-only wallet of 1..50 addresses of any standard type. */
export interface WalletAddressWalletRequest {
  blockchain: WalletBitcoinBlockchain;
  addresses: string[];
  /** {@link WalletNameRequest}`.name` of the new wallet; absent or null for none. */
  name?: string | null;
}

/**
 * `POST /wallet/wallets/xpub` (bearer): a watch-only account key (depth 3), xpub/ypub/zpub on Bitcoin, tpub/upub/vpub on
 * the test networks, optionally with its origin `[fingerprint/purpose'/coin'/account']`. Never a private key.
 */
export interface WalletXpubWalletRequest {
  blockchain: WalletBitcoinBlockchain;
  extendedKey: string;
  /** For a key whose origin and version do not name one; default `pkh`. Every given source must agree. */
  scriptType?: WalletBitcoinScriptType;
  /**
   * {@link WalletNameRequest}`.name` of the new wallet; absent or null for none. An xpub wallet that exists already
   * keeps its name.
   */
  name?: string | null;
}

/**
 * `POST /wallet/wallets/:id/name` (bearer, feature `walletNames`; the route also needs `walletManagement`): the name of
 * an `address` or `xpub` wallet of the account, trimmed by wallet-api, then 1 to 64 characters without control
 * characters; null clears it. In a create request the field is ignored while the feature is off. Answers the wallet as
 * the list shows it. 400 `WalletNameInvalid`, 404 `WalletNotFound`, 409 `WalletNameNotSupported` (the passkey wallet, a
 * seed, a private-key wallet).
 */
export interface WalletNameRequest {
  name: string | null;
}

/**
 * `POST /wallet/wallets/descriptor` (bearer): a watch-only wallet of a single-key account descriptor, `wpkh(…)`, `tr(…)`,
 * `sh(wpkh(…))` or `pkh(…)` over `[origin]xpub/<0;1>/*` or `xpub/0/*`, with or without its BIP-380 checksum. Never a
 * private key. 400 `DescriptorInvalid`, `DescriptorChecksumInvalid`, `DescriptorKindNotSupported` (e.g. multisig); 409
 * `TooManyWallets`, `DescriptorRegisteredInAccount`, `TooManyAddresses`; 429 `WalletsRateLimited`.
 */
export interface WalletDescriptorWalletRequest {
  blockchain: WalletBitcoinBlockchain;
  descriptor: string;
  /**
   * {@link WalletNameRequest}`.name` of the new wallet; absent or null for none. An xpub wallet that exists already
   * keeps its name.
   */
  name?: string | null;
}

/**
 * `POST /wallet/wallets/xpub/candidates` (bearer): which script types of an account extended public key whose origin and
 * version name none have been used, so the user can choose. Stores nothing. 400 `ExtendedKeyInvalid`, 409
 * `TooManyAddresses`, 429 `WalletsRateLimited`.
 */
export interface WalletXpubCandidatesRequest {
  blockchain: WalletBitcoinBlockchain;
  extendedKey: string;
}

/** One script type of {@link WalletXpubCandidates}; `syncing` while wallet-api is still reading its addresses. */
export interface WalletXpubCandidate {
  scriptType: WalletBitcoinScriptType;
  /** The account descriptor of this script type, as `POST /wallet/wallets/descriptor` takes it. */
  descriptor: string;
  state: 'used' | 'unused' | 'syncing';
  txCount: number;
  balance: WalletBitcoinBalance;
}

/** The answer of `POST /wallet/wallets/xpub/candidates`; `complete` false while a candidate is still `syncing`. */
export interface WalletXpubCandidates {
  candidates: WalletXpubCandidate[];
  complete: boolean;
}

/**
 * `POST /wallet/wallets/private-key` (bearer): a private key encrypted on the device (the format of the imported seeds,
 * purpose `private-key`) and its public key, from which wallet-api derives the addresses it watches. Passkey (PRF) and
 * passphrase slots alike; a passphrase slot answers 400 `SlotKindNotSupported` while wallet-api's `passwordWallet` is off.
 */
export interface WalletPrivateKeyWalletRequest {
  id: string;
  payload: WalletEncryptedPayload;
  slots: WalletSlotRequest[];
  blockchain: WalletBitcoinBlockchain;
  /** Hex: 33 bytes compressed, or 65 bytes uncompressed (P2PKH only). */
  publicKey: string;
}

// --- DFX account link and merged history (switch `dfxHistory`) -------------------------------------------------
// Every route needs a wallet session and answers 403 `WalletFeatureDisabled` while the switch is off, and 429
// `DfxHistoryRateLimited` (with `Retry-After`) over the account's budget. wallet-api answers from its own database; only
// its sync service reads the DFX account.

export type WalletDfxLinkState = 'none' | 'active' | 'revoking' | 'refused' | 'revoked';

/** `GET /wallet/dfx-link` (bearer), also the answer of `PUT`. */
export interface WalletDfxLink {
  state: WalletDfxLinkState;
  linkedAt: string | null;
  /** The last sync of the DFX history. */
  lastSyncAt: string | null;
  /** Short code of the last failure, e.g. `credential-refused`, `credential-unreadable`, `unreachable`. */
  lastError: string | null;
}

/**
 * `PUT /wallet/dfx-link` (bearer): the read-only history credential the DFX API issued to the signed-in user for this
 * wallet (`POST /v1/historyGrant` with the DFX login). wallet-api seals it at once to its sync service and never answers
 * it. 400 `DfxCredentialInvalid`, 409 `DfxLinkActive` (unlink first), 503 `DfxLinkNotConfigured`.
 */
export interface WalletDfxLinkRequest {
  credential: string;
}

/**
 * `deposit` is an unassigned bank deposit or a deposit to the fiat balance; `payout` is a bank payout from the fiat
 * balance of the linked DFX account (the payout of a sale stays part of its `sell`); `buy` and `sell` are also a buy
 * from and a sale into the fiat balance. `adjustment` (an EVM network) is a change of a balance without a transaction
 * that explains it: one leg, no fee and no chain transaction, nobody is known to have paid.
 */
export type WalletHistoryKind =
  | 'buy'
  | 'sell'
  | 'swap'
  | 'deposit'
  | 'send'
  | 'receive'
  | 'self'
  | 'referral'
  | 'payout'
  | 'adjustment';

export type WalletHistoryState = 'pending' | 'processing' | 'completed' | 'failed' | 'returned' | 'unassigned';

/** `in`: the wallet or the DFX account gains; `out`: it gives. */
export type WalletHistoryDirection = 'in' | 'out';

export interface WalletHistoryAssetLeg {
  /** `<network id>:<symbol>` of the asset registry, e.g. `Bitcoin:BTC`. */
  assetId: string;
  /** Positive decimal string. */
  amount: string;
  direction: WalletHistoryDirection;
  /**
   * Only on what comes in from a swap the wallet paid while DFX names no amount yet: the amount DFX estimated, to show
   * as "about" (feature `dfxSwap`). Absent otherwise.
   */
  estimated?: true;
}

export interface WalletHistoryFiatLeg {
  /** ISO code, e.g. `CHF`. */
  currency: string;
  /** Positive decimal string. */
  amount: string;
  direction: WalletHistoryDirection;
  /**
   * Only on the proceeds of a sale the wallet paid that DFX has not processed yet: the amount DFX quoted, to show as
   * "about"; DFX fixes the rate when it processes the sale. Absent otherwise.
   */
  estimated?: true;
}

export interface WalletHistoryChainTxRef {
  networkId: string;
  txId: string;
}

/**
 * One entry of the merged history: a DFX business transaction with its chain transactions, a chain transaction, or an
 * order of the fiat balance of the linked DFX account. A failed or returned entry shows what was paid and what came
 * back: for a buy, sell, swap or payout the paid leg is `out` and what came back (a released reservation, a returned
 * payout, a chargeback) is a further leg `in`; a returned deposit keeps its `in` leg and shows the amount sent back to
 * the sender as a leg `out`.
 */
export interface WalletHistoryEntry {
  /**
   * Stable: `d-<DFX uid>`, `c-<network id>-<txid>`, or `f-<hash>` for an entry of the fiat balance (an opaque hash of
   * its order or of its single movement, 43 base64url characters). While the wallet-api feature `opaqueHistoryIds` is
   * on, every entry has an opaque {@link WalletHistoryId} (`h-` and 22 base64url characters) instead, and only that id
   * names it in `historyEntry` and `historyReceipt`; read it as an opaque string, never parse it. A cursor of a page
   * with the old ids then answers 400 `HistoryCursorInvalid`: start again from the first page.
   */
  id: string;
  kind: WalletHistoryKind;
  state: WalletHistoryState;
  /** ISO 8601. */
  time: string;
  legs: WalletHistoryAssetLeg[];
  fiatLegs: WalletHistoryFiatLeg[];
  chainTxIds: WalletHistoryChainTxRef[];
  /**
   * The DFX reference: the uid of the DFX business transaction, or for an entry of the fiat balance the id of its DFX
   * order, else the uid of the DFX transaction its movement names; null for a chain transaction and for a movement of
   * the fiat balance with neither.
   */
  dfxReference: string | null;
  /** The own EVM payment the entry is or contains, in the list and in the detail. Absent on every other entry. */
  evm?: WalletHistoryEvmPayment;
}

/**
 * The own EVM payment of a history entry: with `network` and `prepareId` a screen reads the payment (`evmPayment`) and
 * opens its speed-up and cancel. All versions of a payment are one entry.
 */
export interface WalletHistoryEvmPayment {
  network: WalletEvmNetworkId;
  /** The `prepareId` of the payment itself, its first version. */
  prepareId: string;
  /** `reverted`: mined, but what was confirmed was not moved; `cancelled`: an own cancel was mined; null while open. */
  outcome: 'sent' | 'reverted' | 'cancelled' | null;
}

/** Query of `GET /wallet/history`: `limit` 1..100; `cursor` is the `nextCursor` of the previous page. */
export interface WalletHistoryQuery {
  limit?: number;
  cursor?: string;
}

/** `GET /wallet/history?limit=&cursor=` (bearer), newest first. 400 `HistoryLimitInvalid`, `HistoryCursorInvalid`. */
export interface WalletHistoryPage {
  entries: WalletHistoryEntry[];
  /** Null on the last page. */
  nextCursor: string | null;
  /** When the sync service last matched the history. */
  matchedAt: string | null;
}

export interface WalletHistoryFee {
  kind: 'network' | 'dfx' | 'payoutNetwork' | 'bank' | 'platform';
  amount: string;
  assetId?: string;
  currency?: string;
}

export interface WalletHistoryRate {
  from: string;
  to: string;
  /** Units of `from` per unit of `to`. */
  rate: string;
  /** `final` includes the fees. */
  kind: 'exchange' | 'final';
}

export interface WalletHistoryChainTransaction extends WalletHistoryChainTxRef {
  direction: 'in' | 'out' | 'self';
  assetId: string;
  amount: string | null;
  /** False when only DFX reported the transaction (a network the wallet does not sync). */
  synced: boolean;
  confirmed: boolean;
  blockTime: string | null;
}

/** `GET /wallet/history/:id` (bearer). 404 `HistoryEntryNotFound`. */
export interface WalletHistoryEntryDetail extends WalletHistoryEntry {
  fees: WalletHistoryFee[];
  rates: WalletHistoryRate[];
  paymentMethod: 'bank' | 'instant' | 'card' | 'crypto' | null;
  times: { created: string; updated: string; completed: string | null };
  chainTransactions: WalletHistoryChainTransaction[];
  /** The DFX state, e.g. `KycRequired` or `PayoutInProgress`. */
  dfx: { uid: string; state: string; reason: string | null } | null;
  /**
   * The movements of the fiat balance the entry is made of (an entry of the fiat balance) or that belong to it (a DFX
   * business transaction that moved the balance), oldest first. Absent on every other entry and while the switch
   * `fiatBalances` is off.
   */
  fiatMovements?: WalletFiatMovement[];
  /**
   * A sale the wallet paid: the payout account DFX pays to, masked to its country code and last four characters
   * (`CH…2957`), or null when the wallet did not name it. Absent on every other entry.
   */
  payoutAccount?: string | null;
  /**
   * The payment of the Spark wallet the entry is (an entry with the id `s-…`, a `receive` or `send` of `Spark:BTC`):
   * its id in `GET /wallet/spark/payments`, `lightning` or `spark`, and the invoice, the Spark address a send went to
   * and the description of the invoice, null where it names none. Absent on every other entry and while the spark
   * family is off.
   */
  spark?: WalletHistorySparkPayment;
}

/** What the history names of a payment of the Spark wallet ({@link WalletHistoryEntryDetail.spark}). */
export interface WalletHistorySparkPayment {
  paymentId: string;
  method: WalletSparkPaymentKind;
  invoice: string | null;
  address: string | null;
  description: string | null;
}

/** The movements of a fiat balance as the DFX API names them; a later type may follow. */
export type WalletFiatMovementType =
  | 'DepositCredited'
  | 'BuyReserved'
  | 'BuyReservationReleased'
  | 'BuySettled'
  | 'SaleProceedsCredited'
  | 'PayoutReserved'
  | 'PayoutSent'
  | 'PayoutReturned';

/** One movement of a fiat balance of the linked DFX account, in the detail of a history entry. */
export interface WalletFiatMovement {
  /** The DFX id of the movement. */
  id: string;
  type: WalletFiatMovementType | string;
  /** ISO code, `EUR` or `CHF`. */
  currency: string;
  /** Positive decimal string with two places. */
  amount: string;
  /** `in` adds to the available balance (deposit, sale proceeds, release, returned payout); `out` takes from it. */
  direction: WalletHistoryDirection;
  /** ISO 8601. */
  time: string;
}

// --- Business receipts and CoinTracking export (switch `businessReceipts`) -------------------------------------

/**
 * Query of `GET /wallet/history/:id/receipt` (bearer): the PDF receipt of a history entry (`application/pdf`, as a
 * download). 400 `CurrencyInvalid`, `LanguageInvalid`, 403 `WalletFeatureDisabled` (`businessReceipts` or `dfxHistory`
 * off), 404 `HistoryEntryNotFound`, 429 `ReceiptRateLimited` (shared with the chain receipt). A `send`, `receive` or
 * `self` entry is answered by the chain receipt and so also with its answers: 403 `WalletFamilyDisabled`, 404
 * `TransactionNotFound`, 409 `TransactionDropped`, 503 `PricesNotSynced`.
 */
export interface WalletHistoryReceiptQuery {
  currency: WalletFiatCurrency;
  language?: WalletReceiptLanguage;
}

/**
 * `all`: every completed entry; `withoutDfxExport`: only what the DFX account's own CoinTracking export leaves out (bank
 * deposits and payouts, chain transactions without a DFX transaction), so both exports together count nothing twice.
 */
export type WalletCoinTrackingScope = 'all' | 'withoutDfxExport';

/** Query of `GET /wallet/history/export/cointracking` (bearer): a CSV (`text/csv`, as a download). 400 `ScopeInvalid`. */
export interface WalletCoinTrackingQuery {
  scope: WalletCoinTrackingScope;
}

// --- Fiat balances of the linked DFX account (switch `fiatBalances`) -------------------------------------------

export type WalletFiatBalanceCurrency = 'EUR' | 'CHF';

/** Amounts are decimal strings with two places. */
export interface WalletFiatBalance {
  currency: WalletFiatBalanceCurrency;
  available: string;
  /** Reserved for a buy or payout that is not settled yet. */
  reserved: string;
  /** Sale proceeds not credited yet; shown, not part of `total`. */
  pending: string;
  /** `available + reserved`. */
  total: string;
  state: 'ok' | 'stale';
  syncedAt: string;
}

/**
 * `GET /wallet/fiat` (bearer), answered from wallet-api's database. `notLinked` (no or a revoked DFX link) and
 * `notSynced` (linked, never synced) come with `syncedAt` null and no balances; `stale` keeps the last synced amounts.
 */
export interface WalletFiatBalances {
  syncedAt: string | null;
  state: 'ok' | 'stale' | 'notLinked' | 'notSynced';
  /** EUR, then CHF. */
  balances: WalletFiatBalance[];
}

// --- DFX Ultra: watch-only 2-of-3 multisig account (switch `ultra`) ---------------------------------------------
// Bitcoin family routes: 403 `WalletFamilyDisabled` while the family is off, 403 `WalletFeatureDisabled` while `ultra` is
// off. Only public keys reach wallet-api; it never signs. A prepared payment is released with `bitcoinCancelPrepare`.

/**
 * `POST /wallet/ultra/:blockchain/descriptor/challenge` (bearer): what the keys of a key set sign to bind it to the
 * account. Single-use, at most five open ones per account (429 `ProofRateLimited`).
 */
export interface WalletUltraDescriptorChallengeRequest {
  /** The key set to bind, as `MultisigWallet.descriptor` of `@dfx.swiss/wallet` writes it. */
  descriptor: string;
}

export interface WalletUltraDescriptorChallenge {
  challengeId: string;
  /** `DFX Web Wallet key proof <descriptor checksum> <32 hex characters>`. */
  message: string;
  expiresAt: string;
}

/**
 * The signed message of a {@link WalletUltraDescriptorChallenge} by one key of the set, as `signMultisigKeyProof` and
 * `BitBox02MultisigSigner.signKeyProof` of `@dfx.swiss/wallet` answer it.
 */
export interface WalletUltraDescriptorProof {
  /** The master fingerprint of the key. */
  fingerprint: string;
  /** Bitcoin signed message of the P2WPKH key at `<account path>/0/0`, the compact 65 bytes in base64. */
  signature: string;
}

/**
 * `POST /wallet/ultra/:blockchain/descriptor` (bearer): `wsh(sortedmulti(2,K1,K2,K3))`, each key
 * `[fingerprint/48h/coin h/account h/2h]xpub/<0;1>/*` (coin type 0 on Bitcoin, 1 on the test networks), with an optional
 * `#checksum`; up to 5 per account and blockchain. Without `proofs` the key set is stored unbound (`bound: false`): it is
 * watched and cannot send. One proof binds a key set no account has bound, two proofs of different keys move a bound one
 * (409 `SecondProofRequired` with one; the challenge stays usable). 400 `DescriptorInvalid`, `KeyFingerprintRepeated`,
 * `ProofInvalid`, 409 `DescriptorRegisteredElsewhere` (without a proof), `TooManyDescriptors`.
 */
export interface WalletUltraDescriptorRequest {
  descriptor: string;
  /** Of the {@link WalletUltraDescriptorChallenge} the `proofs` sign; both or none. */
  challengeId?: string;
  proofs?: WalletUltraDescriptorProof[];
}

/**
 * `POST /wallet/ultra/:blockchain/descriptor/delete` (bearer): 204; removes the key set from the account, its coins stay.
 * 409 `WalletPaymentPending` while a payment of it is prepared or queued, 404 `DescriptorNotRegistered`.
 */
export interface WalletUltraDescriptorDeleteRequest {
  /** The id of the Ultra account. */
  id: string;
}

/** 201; the same key set again, in any order or spelling, answers the stored registration. */
export interface WalletUltraDescriptorResponse {
  /** The id of the Ultra account. */
  id: string;
  /** Normalized: hardened steps as `h`, fingerprints in lower case, with checksum. */
  descriptor: string;
  /** The first receive address (`/0/0`). */
  firstAddress: string;
}

/** `POST /wallet/ultra/:blockchain/account` (bearer): one Ultra account, or without `id` every one. */
export interface WalletUltraAccountRequest {
  id?: string;
  historyLimit?: number;
}

/** An address of an Ultra account. */
export interface WalletUltraAddress extends WalletBitcoinAddressSummary {
  /** Receive (0) or change (1). Absent from an older wallet-api, like `index`. */
  chain?: 0 | 1;
  index?: number;
}

/** A prepared payment of an Ultra account that can still be submitted; `bitcoinCancelPrepare` releases it. */
export interface WalletUltraPreparedPayment {
  preparedId: string;
  /** @deprecated Without meaning, as `expiresAt` of {@link WalletBitcoinPrepare}. */
  expiresAt: string;
  destination: string;
  /** Sats reaching the destination. */
  amount: number;
  fee: number;
}

/**
 * One Ultra account with the account view of the Bitcoin routes. `receive`, `receiveMissing`, `spendable`, `bound` and
 * `prepared` are absent from an older wallet-api (see `ownKeys` of {@link WalletUltraAccount}).
 */
export interface WalletUltraWallet {
  id: string;
  descriptor: string;
  /** When the sync service first scanned the gap limit. */
  scannedAt: string | null;
  blockchain: WalletBitcoinBlockchain;
  tipHeight: number;
  balance: WalletBitcoinBalance;
  /** Receive addresses first, then change, by index. */
  addresses: WalletUltraAddress[];
  utxos: WalletBitcoinAccountUtxo[];
  history: WalletBitcoinHistoryEntry[];
  historyLimit: number;
  historyComplete: boolean;
  syncedAt: string | null;
  complete: boolean;
  /** Submitted transactions of this Ultra account. */
  outgoing: WalletBitcoinOutgoing[];
  /** The next receive address, or null with `receiveMissing`; shown only through `walletReceiveAddress`. */
  receive?: WalletReceive | null;
  receiveMissing?: WalletReceiveMissing | null;
  /** Sats of the confirmed outputs that no payment spends or reserves; 0 for a key set that is not bound. */
  spendable?: number;
  /** Whether a proof by its keys bound the key set to this account: only then it can send. */
  bound?: boolean;
  prepared?: WalletUltraPreparedPayment[];
}

/**
 * Answer of `POST /wallet/ultra/:blockchain/account`. 404 `DescriptorNotRegistered` for an `id` the account does not hold
 * (an older wallet-api answers it also for an account without a key set).
 */
export interface WalletUltraAccount {
  /** In the order of registration. */
  wallets: WalletUltraWallet[];
  /**
   * The unresolved payment of the Ultra accounts on this blockchain, or null; with `historyId` like the rows of
   * `wallets`. Absent from a wallet-api that does not report it.
   */
  unresolvedPayment?: WalletBitcoinOutgoing | null;
  /** wallet-api knows key sets of the user's own keys: proofs, receive addresses, removal. Absent from an older one. */
  ownKeys?: true;
}

/**
 * `POST /wallet/ultra/:blockchain/prepare` (bearer): exactly one of `amount` (integer sats as a decimal string) and
 * `sendAll: true`; `feeRate` a choice (default `normal`) or sat/vB in steps of 0.1 from 0.1 to 1000. 409
 * `AccountSyncPending` (with `Retry-After`) until the account is scanned and synced, 409 `ProofRequired` for a key set
 * that is not bound, `TooManyInputs` with `max` when the amount needs more inputs than one payment takes; the other
 * answers are those of the Bitcoin `prepare`.
 */
export type WalletUltraPrepareRequest = {
  id: string;
  destination: string;
  feeRate?: WalletBitcoinFeeRateChoice | number;
} & ({ amount: string; sendAll?: never } | { sendAll: true; amount?: never });

/**
 * 201: an unsigned PSBT (base64) whose inputs carry `witnessUtxo`, `nonWitnessUtxo`, `witnessScript` and the BIP-32
 * derivations of all three keys, as does the change output (change chain 1).
 */
export interface WalletUltraPrepare {
  /** Pass to combine and submit. */
  preparedId: string;
  psbt: string;
  /** The txid the signed transaction will have. */
  txid: string;
  /**
   * @deprecated Without meaning, as `expiresAt` of {@link WalletBitcoinPrepare}: two signers take the time they need. An
   * older wallet-api names 60 minutes after the prepare.
   */
  expiresAt: string;
  destination: string;
  /** Sats reaching the destination. */
  amount: number;
  fee: number;
  /** sat/vB in steps of 0.1 (at least 0.1). */
  feeRate: number;
  /** 0 without a change output. */
  change: number;
  changeAddress: string | null;
  vsize: number;
  inputs: WalletBitcoinPrepareInput[];
  /** In transaction order. */
  outputs: WalletBitcoinPrepareOutput[];
}

/**
 * `POST /wallet/ultra/:blockchain/combine` (bearer): 1 to 3 partially signed PSBTs of the prepared payment. 400
 * `PsbtCountInvalid`, `TransactionInvalid`, 404 `PrepareNotFound`, 410 `PrepareExpired`, 422 `TransactionMismatch`,
 * `SignatureInvalid`, 429 `SignatureRateLimited` (shared with submit).
 */
export interface WalletUltraCombineRequest {
  preparedId: string;
  psbts: string[];
}

export interface WalletUltraCombineResponse {
  /** The prepared PSBT with every valid signature, base64. */
  psbt: string;
  /** Valid signatures per input, in input order. */
  signatures: number[];
  /** Every input has two valid signatures; submit takes it. */
  complete: boolean;
}

/**
 * `POST /wallet/ultra/:blockchain/submit` (bearer): finalizes a PSBT with two valid signatures on every input (400
 * `TransactionNotSigned` otherwise) and queues the broadcast; answered as the Bitcoin `submit`.
 */
export interface WalletUltraSubmitRequest {
  preparedId: string;
  psbt: string;
  /**
   * The confirmation of this prepared payment, as on the Bitcoin submit (`transactionPasskeyConfirmation`): a passkey
   * assertion, or the signature of an e-mail account.
   */
  confirmation?: WalletSubmitConfirmation;
}

// --- Spark --------------------------------------------------------------------------------------------------
// The Breez SDK runs in the sync service of wallet-api; the device only signs (wallet-api docs/spark-spike.md). All
// Spark routes are bearer routes and answer 403 `WalletFamilyDisabled` while the spark family is off.
//
// SDK values inside `request.args`, `answer`, `package` and `signature` are JSON with two tagged forms: a byte array
// (`Uint8Array`) is `{ "$bytes": "<lower-case hex>" }`, a `bigint` is `{ "$bigint": "<decimal>" }`. The SDK's
// `number[]` byte fields stay plain arrays.

/** What a Spark identity proof is for: storing the Spark address, or starting a device session. */
export type WalletSparkIdentityPurpose = 'address' | 'session';

/**
 * `POST /wallet/spark/identity-challenge` (bearer, 201): asks for a challenge the device signs to prove that it holds
 * the key of a Spark identity (wallet-api docs/spark-spike.md, section 9). Needed before `PUT /wallet/addresses` with
 * chain `spark` (purpose `address`) and before every `PUT /wallet/spark/session` (purpose `session`).
 */
export interface WalletSparkIdentityChallengeRequest {
  /** The compressed identity public key the device will prove (33 bytes, hex). */
  identityPublicKey: string;
  purpose: WalletSparkIdentityPurpose;
}

/**
 * Answer of `POST /wallet/spark/identity-challenge`. An account has one challenge per purpose; a new one replaces the
 * old one. A challenge is valid for 120 s and can be used once, also when the proof fails.
 */
export interface WalletSparkIdentityChallenge {
  purpose: WalletSparkIdentityPurpose | string;
  /** In lower-case hex. */
  identityPublicKey: string;
  /** 32 random bytes, hex. */
  challenge: string;
  /**
   * The text to sign: five lines joined with `\n`, without a final line end: the title `DFX wallet: prove Spark
   * identity`, `purpose: …`, `account: <wallet account id>`, `identity: …`, `challenge: …`. The device signs it only
   * after it found every value to be its own.
   */
  message: string;
  /** ISO 8601. */
  expiresAt: string;
}

/**
 * The proof of a Spark identity: the challenge and the identity key's signature of its message (ECDSA secp256k1 over
 * SHA-256 of the UTF-8 text, 64 bytes `r || s` as 128 hex characters), sent in the body of `PUT /wallet/addresses`
 * and `PUT /wallet/spark/session`.
 */
export interface WalletSparkIdentityProof {
  challenge: string;
  signature: string;
}

/**
 * `PUT /wallet/spark/session` (bearer): starts or renews the device session, with the proof of the identity for
 * purpose `session`. 400 `SparkIdentityProofRequired` without `challenge` or `signature`, 403
 * `SparkIdentityProofInvalid` for a proof that does not hold (also a challenge that expired, was replaced or was used
 * before), 409 `SparkIdentityInUse` while another account holds a live session on the identity, 409
 * `SparkAddressMissing` and `SparkIdentityMismatch` as before.
 */
export interface WalletSparkStartSessionRequest extends Partial<WalletSparkIdentityProof> {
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
  wallet: {
    status: string;
    /**
     * A short code of the last error of the wallet's sync, or `null`. Two of them say that an incoming transfer could
     * not be claimed because of its size ({@link WalletSparkStateSizeErrorCode}, `sparkStateSizeError`):
     * `claim-leaf-limit` and `claim-answer-too-large`; `claim-sign-context` says that the sync service had no leaf
     * data to hand the device ({@link WalletSparkStateSignErrorCode}, `sparkStateSignError`).
     */
    errorCode: WalletSparkStateSizeErrorCode | WalletSparkStateSignErrorCode | string | null;
    balanceSats: number | null;
    /**
     * The value of `balanceSats` at wallet-api's current prices; `null` while no balance is synced, absent on a
     * wallet-api before the field. The client converts nothing itself.
     */
    balanceFiat?: WalletSparkBalanceFiat | null;
    syncedAt: string | null;
  };
}

/**
 * `wallet.balanceFiat` of {@link WalletSparkState}: each value a decimal string with two places, or `null` when the
 * price of that currency is missing or older than 60 seconds (a balance is never valued at an old price).
 */
export interface WalletSparkBalanceFiat {
  chf: string | null;
  eur: string | null;
  usd: string | null;
  /** The oldest source time of the prices the values were computed with, ISO 8601; `null` when no currency has a value. */
  priceTime: string | null;
  /** True when at least one of the three currencies has no value. */
  stale: boolean;
}

/**
 * The job of the sync service that caused a sign request. `address` registers the wallet's own Lightning address; its
 * `jobRef` is the `id` that `GET /wallet/spark/lightning-address` answers with `pending`.
 */
export type WalletSparkJob = 'session' | 'claim' | 'receive' | 'send' | 'address';

/** `spark`: the SDK's `ExternalSparkSigner`; `breez`: its `ExternalBreezSigner`. */
export type WalletSparkSignerKind = 'spark' | 'breez';

/** One pending call of the sync service's signer proxy. */
export interface WalletSparkSignRequest {
  id: string;
  /** A string on the wire; anything but {@link WalletSparkJob} is refused by the device. */
  job: WalletSparkJob | string;
  /** Id of the receive or send request (jobs `receive`, `send`) or of the address row (`address`), else null. */
  jobRef: string | null;
  signer: WalletSparkSignerKind | string;
  /** SDK signer method in camelCase, e.g. `signAuthenticationChallenge`. */
  method: string;
  /**
   * `{ args: [...] }`, the method arguments in the JSON encoding above. A `prepareTransfer` and a `prepareClaim`
   * request carry `context` next to `args`: the `WalletSparkSignContext` of the leaves they name
   * (`decodeWalletSparkSignContext`), without which the device does not sign for them.
   */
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
export type WalletSparkRefusalCode =
  | 'policy'
  | 'unknown-method'
  | 'invalid-request'
  | 'user-declined'
  | 'locked'
  // wallet-api answered the device's answer or signature with 413 `SparkAnswerTooLarge`: the device refuses instead
  // of sending it again. wallet-api then ends a send as `failed` with the error code `answer-too-large`, and a claim
  // with the wallet error code `claim-answer-too-large`.
  | 'answer-too-large';

/**
 * `errorCode` of a send ({@link WalletSparkSend}) that ended `failed` (or `refused`) because of the size of what the
 * device would have had to sign. Neither changes when the same payment is tried again as it is:
 * - `leaf-limit`: the payment needs a signature over more leaves than wallet-api asks a device to sign at once (48);
 *   no sign request was made;
 * - `answer-too-large`: the device signed, wallet-api refused its answer as too large (413 `SparkAnswerTooLarge`), and
 *   the device refused the request with this code.
 */
export type WalletSparkSendSizeErrorCode = 'leaf-limit' | 'answer-too-large';

/** Every {@link WalletSparkSendSizeErrorCode}. */
export const WALLET_SPARK_SEND_SIZE_ERROR_CODES: readonly WalletSparkSendSizeErrorCode[] = [
  'leaf-limit',
  'answer-too-large',
];

/**
 * `wallet.errorCode` of {@link WalletSparkState} (`GET /wallet/spark/state`) while an incoming transfer could not be
 * claimed because of its size; the wallet stays `ready`, the transfer stays pending at the operators, and the next
 * sync that claims clears the code:
 * - `claim-leaf-limit`: the transfer has more leaves than wallet-api asks a device to sign at once (48);
 * - `claim-answer-too-large`: the device's answer to the claim was too large for wallet-api (413).
 */
export type WalletSparkStateSizeErrorCode = 'claim-leaf-limit' | 'claim-answer-too-large';

/** Every {@link WalletSparkStateSizeErrorCode}. */
export const WALLET_SPARK_STATE_SIZE_ERROR_CODES: readonly WalletSparkStateSizeErrorCode[] = [
  'claim-leaf-limit',
  'claim-answer-too-large',
];

/**
 * `errorCode` of a send ({@link WalletSparkSend}) that ended `failed` because wallet-api's sync service could not hand
 * the device what it signs, or because the leaf swap of the send did not go as the user confirmed it. Nothing was
 * paid; a new payment shows what holds then:
 * - `sign-context`: there was no leaf data to hand over for the package or the swap, so the device was not asked;
 * - `package-value`: the leaves of the package were not worth exactly amount plus fee;
 * - `swap-cap`: the payment needs a leaf swap that gives away more than the device allows (1,000,000 sats);
 * - `swap-not-minimal`: the swap named a leaf the payment does not need;
 * - `swap-changed`: when the confirmed swap was to run, amount, fee or the value to swap were no longer the confirmed
 *   ones, or the package after the swap had another amount or fee;
 * - `swap-incomplete`: after its one swap the leaves still did not add up; a confirmation is good for one swap;
 * - `swap-interrupted`: the outcome of the swap is unknown, and the payment was not sent: the publish of the signed
 *   swap failed (its error does not tell whether the leaves reached the service provider), or the sync service stopped
 *   during the swap. What the swap moved comes back to the wallet with a later sync, so the balance may show less
 *   until then.
 */
export type WalletSparkSendSwapErrorCode =
  | 'sign-context'
  | 'package-value'
  | 'swap-cap'
  | 'swap-not-minimal'
  | 'swap-changed'
  | 'swap-incomplete'
  | 'swap-interrupted';

/** Every {@link WalletSparkSendSwapErrorCode}. */
export const WALLET_SPARK_SEND_SWAP_ERROR_CODES: readonly WalletSparkSendSwapErrorCode[] = [
  'sign-context',
  'package-value',
  'swap-cap',
  'swap-not-minimal',
  'swap-changed',
  'swap-incomplete',
  'swap-interrupted',
];

/**
 * `wallet.errorCode` of {@link WalletSparkState} while an incoming transfer could not be claimed because the sync
 * service had no leaf data to hand the device (`claim-sign-context`); the wallet stays `ready`, the transfer stays
 * pending at the operators, and the next sync that claims clears the code.
 */
export type WalletSparkStateSignErrorCode = 'claim-sign-context';

/** Every {@link WalletSparkStateSignErrorCode}. */
export const WALLET_SPARK_STATE_SIGN_ERROR_CODES: readonly WalletSparkStateSignErrorCode[] = ['claim-sign-context'];

/** The swap or sign-context error code of a send, or `undefined` when its `errorCode` is none of them. */
export function sparkSendSwapError(send: { errorCode?: string | null }): WalletSparkSendSwapErrorCode | undefined {
  return WALLET_SPARK_SEND_SWAP_ERROR_CODES.find((code) => code === send.errorCode);
}

/** The sign-context error code of the wallet state, or `undefined` when `wallet.errorCode` is none of them. */
export function sparkStateSignError(state: {
  wallet: { errorCode?: string | null };
}): WalletSparkStateSignErrorCode | undefined {
  return WALLET_SPARK_STATE_SIGN_ERROR_CODES.find((code) => code === state.wallet.errorCode);
}

/** The size error code of a send, or `undefined` when its `errorCode` is none (no error, or another one). */
export function sparkSendSizeError(send: { errorCode?: string | null }): WalletSparkSendSizeErrorCode | undefined {
  return WALLET_SPARK_SEND_SIZE_ERROR_CODES.find((code) => code === send.errorCode);
}

/** The size error code of the wallet state, or `undefined` when `wallet.errorCode` is none (no error, or another one). */
export function sparkStateSizeError(state: {
  wallet: { errorCode?: string | null };
}): WalletSparkStateSizeErrorCode | undefined {
  return WALLET_SPARK_STATE_SIZE_ERROR_CODES.find((code) => code === state.wallet.errorCode);
}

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

/** `in`: received; `out`: sent. No other value. */
export type WalletSparkPaymentDirection = 'in' | 'out';

/** `lightning`: paid over a BOLT11 invoice; `spark`: a transfer between Spark wallets. No other value. */
export type WalletSparkPaymentKind = 'lightning' | 'spark';

/**
 * `pending`: not final yet, it may still change with a later sync; `completed`: final, the amount arrived or left;
 * `failed`: final, nothing arrived or left. No other value.
 */
export type WalletSparkPaymentStatus = 'pending' | 'completed' | 'failed';

/**
 * One payment of the wallet's history as wallet-api answers it: a stable shape of wallet-api with closed sets for
 * `direction`, `kind` and `status`. Every field is always present. A client shows it as it is and derives nothing.
 */
export interface WalletSparkPayment {
  /** Unique per account and stable; `paymentId` of a send (`GET /wallet/spark/send/:id`) names it. */
  id: string;
  direction: WalletSparkPaymentDirection;
  kind: WalletSparkPaymentKind;
  status: WalletSparkPaymentStatus;
  /** The amount in sats, without the fee; a whole number. */
  amountSats: number;
  /** The fee the wallet paid, in sats. */
  feeSats: number;
  /** The time of the payment, ISO 8601 in UTC with milliseconds. */
  time: string;
  /**
   * The BOLT11 invoice of the payment: the one the wallet reports, else the invoice of the account's send that made
   * it; `null` when neither names one.
   */
  invoice: string | null;
  /**
   * The Spark address a sent payment went to, from the account's send that made it; `null` for a received payment
   * and for a payment no send of wallet-api made.
   */
  address: string | null;
  /** The description of the invoice of a Lightning payment, as the wallet reports it; `null` when it has none. */
  description: string | null;
}

/**
 * Answer of `GET /wallet/spark/payments?offset&limit` (bearer, 200): the payments of the account, newest first, from
 * what wallet-api's sync service stored last (`wallet.syncedAt` of `GET /wallet/spark/state` says when). `payments`
 * is always present, empty when there is none. Paging: `offset` 0..10000 and `limit` 1..100 of
 * {@link WalletSparkPaymentsQuery}; a page shorter than `limit` is the last one. The payment of a published send
 * stays in this list after the send itself was removed.
 */
export interface WalletSparkPayments {
  payments: WalletSparkPayment[];
}

/** `POST /wallet/spark/receive` (bearer). */
export interface WalletSparkCreateReceiveRequest {
  method: 'bolt11' | 'sparkAddress';
  amountSats?: number;
  /**
   * For `bolt11` only, instead of `amountSats`: wallet-api converts it once with its current price, rounded up to the
   * next sat, and the invoice asks for those sats. Both at once answer 400 `SparkAmountConflict`; a malformed one, or
   * one with `sparkAddress`, 400 `SparkAmountInvalid`; without a price of the last 60 seconds 503 `PricesNotSynced`.
   */
  amountFiat?: WalletSparkAmountFiat;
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
  /**
   * For `bolt11` once `paymentRequest` is there: when the invoice expires, ISO 8601; `null` before, and for
   * `sparkAddress`. This and the three fields below are absent on a wallet-api before them.
   */
  invoiceExpiresAt?: string | null;
  /**
   * For `bolt11`: `true` once wallet-api's sync service has stored a completed incoming payment of this invoice, else
   * `false` (`status` stays `ready`). `null` for `sparkAddress`: an address is not paid once, its payments are in
   * `GET /wallet/spark/payments`.
   */
  paid?: boolean | null;
  /** The time of that payment, ISO 8601; `null` while not paid. */
  paidAt?: string | null;
  /** The id of that payment in `GET /wallet/spark/payments`; `null` while not paid. */
  paymentId?: string | null;
  /**
   * For an invoice asked for in fiat: the amount as entered (two decimal places) and the price its sats (`amountSats`)
   * were converted with; `null` for one in sats or without an amount. Absent on a wallet-api before them.
   */
  amountFiat?: WalletSparkAmountFiat | null;
  rate?: WalletSparkRate | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * An amount in fiat: `amount` a decimal string with at most nine digits before the point and at most two after it,
 * without a sign or a leading zero, above zero (`"10.50"`, `"10.5"`, `"10"`). A send answers it with two decimal
 * places.
 */
export interface WalletSparkAmountFiat {
  amount: string;
  currency: WalletFiatCurrency;
}

/** The price a fiat amount was converted with: `price` of one bitcoin in `currency`, `time` of that quote (ISO 8601). */
export interface WalletSparkRate {
  currency: WalletFiatCurrency | string;
  price: number;
  time: string;
}

/**
 * `POST /wallet/spark/send` (bearer, 201). A Spark address needs an amount (400 `SparkAmountRequired`), for an invoice
 * both amounts are optional; `amountSats` and `amountFiat` at once answer 400 `SparkAmountConflict`, a malformed
 * `amountFiat` 400 `SparkAmountInvalid`, an invoice that has expired 410 `SparkInvoiceExpired`, a fiat amount without
 * a price of the last 60 seconds 503 `PricesNotSynced`. While another send of the account holds the invoice: 409
 * `SparkInvoiceSendOpen`, whose error names that send as `sendId` (`ApiException.sendId`).
 */
export interface WalletSparkCreateSendRequest {
  /**
   * What the user pasted or scanned: a Spark address or a BOLT11 invoice (an optional `lightning:` prefix is
   * dropped), as `normalized` of `POST /wallet/destination` answers it. Anything else is refused with 400
   * `SparkDestinationUnsupported`. Required unless `lookupId` is given.
   */
  destination?: string;
  /**
   * Instead of `destination`: the id of a resolved LNURL lookup of the account ({@link WalletLnurlLookup}); the send
   * pays the invoice of its offer. 404 `LnurlLookupNotFound`, 409 `LnurlLookupNotReady` or `LnurlLookupFailed`, 400
   * `SparkLookupConflict` with a destination as well, 410 `SparkInvoiceExpired` when its quote or invoice ran out.
   */
  lookupId?: string;
  /** 1 to 2,100,000,000,000,000. */
  amountSats?: number;
  /** Instead of `amountSats`: wallet-api converts it once with its current price and rounds up to the next sat. */
  amountFiat?: WalletSparkAmountFiat;
  /**
   * A UUID the device makes once per payment intent and sends with every repetition of the request. The same id with
   * the same destination, amount and `swap` answers the same send again (201) in whatever state it is, and stores
   * nothing; with another destination, amount or `swap` it answers 409 `SparkRequestIdConflict`.
   */
  clientRequestId?: string;
  /**
   * The swap through DFX whose deposit this send pays (feature `dfxSwap`), also with `lookupId`: wallet-api stores it
   * with the send and answers it as `dfxSwap`. 400 `SwapInvalid`, 403 `WalletFeatureDisabled` while the feature is off.
   * Absent for an ordinary send.
   */
  swap?: WalletPaymentSwap;
}

export type WalletSparkSendKind = 'bolt11' | 'sparkAddress';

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

/**
 * The leaf swap a send needs before its package exists: the wallet's leaves do not add up to amount plus fee, so
 * leaves worth `sats` go to the service provider, which sends leaves of the same total back in the denominations the
 * payment needs. The swap runs only after the user confirmed the send with it (`POST /wallet/spark/send/:id/confirm`).
 */
export interface WalletSparkSendSwap {
  /** The value of the leaves the swap gives to the service provider, in sats. */
  sats: number;
  /** When the device said the user confirmed the send with this swap, ISO 8601; `null` before. */
  confirmedAt: string | null;
}

/**
 * Answer of every send route: `POST /wallet/spark/send`, `GET /wallet/spark/send/:id`, and `POST
 * /wallet/spark/send/:id/signature`, `/refusal`, `/renew` and `/confirm` (bearer). Every field is always present; one
 * without a value is `null`.
 */
export interface WalletSparkSend {
  id: string;
  /** As stored: the invoice in lower case, or the Spark address. */
  destination: string;
  kind: WalletSparkSendKind | string;
  /** For `bolt11`: when the invoice expires, ISO 8601; `null` for `sparkAddress`. */
  invoiceExpiresAt: string | null;
  /** The amount requested, in sats: the request's `amountSats`, or the conversion of `amountFiat`. */
  amountSats: number | null;
  /** As stored, `amount` with two decimal places; `null` when the amount was not entered in fiat. */
  amountFiat: WalletSparkAmountFiat | null;
  /** The price `amountFiat` was converted with; `null` without `amountFiat`. It never changes, also not on a renewal. */
  rate: WalletSparkRate | null;
  /** The request id, in lower case. */
  clientRequestId: string | null;
  status: WalletSparkSendStatus | string;
  /**
   * The SDK's `UnsignedTransferPackage` in the JSON encoding above, while `prepared`; `null` while a prepared send
   * waits for its leaf swap ({@link swap}).
   */
  package: unknown;
  /**
   * The leaf swap the send needs first, or `null` when it needs none. A send that needs one is `prepared` with
   * `package` and `signContext` `null` and `amountSat`, `feeSat` and `swap.sats` set: the user confirms amount, fee
   * and the swap, the device calls `POST /wallet/spark/send/:id/confirm`, the sync service swaps once, and the package
   * follows with `swap.confirmedAt` set. Absent on a wallet-api before the field.
   */
  swap?: WalletSparkSendSwap | null;
  /**
   * Feature `dfxSwap` (only while it is on): the swap through DFX this send pays, as its request named it in `swap`;
   * `null` for every other send. Not the leaf swap ({@link swap}).
   */
  dfxSwap?: WalletPaymentSwap | null;
  /**
   * With `package`: the `WalletSparkSignContext` (purpose `send`) of the leaves the package gives away
   * (`decodeWalletSparkSignContext`). The device signs no package without it: it rebuilds the refunds of these
   * leaves and checks that their values are the confirmed amount and fee. Absent on a wallet-api before it.
   */
  signContext?: unknown;
  amountSat: number | null;
  feeSat: number | null;
  /** The SDK's `TransferTarget`. */
  target: unknown;
  /**
   * For a send of an LNURL lookup (`lookupId`): the lookup and its offer as they were when the send was made; its
   * invoice is `destination`. `null` for every other send; absent on a wallet-api before it.
   */
  lnurl?: WalletSparkSendLnurl | null;
  paymentId: string | null;
  /**
   * Why the send ended without a payment: a short code, or `null`. For a refused send it is the device's refusal
   * code. Two codes say that the payment cannot be signed because of its size
   * ({@link WalletSparkSendSizeErrorCode}, `sparkSendSizeError`): `leaf-limit` and `answer-too-large`. Others say
   * that the device was handed nothing it signs, or that the leaf swap of the send did not go as confirmed
   * ({@link WalletSparkSendSwapErrorCode}, `sparkSendSwapError`).
   */
  errorCode: WalletSparkSendSizeErrorCode | WalletSparkSendSwapErrorCode | string | null;
  createdAt: string;
  preparedAt: string | null;
  signedAt: string | null;
  publishedAt: string | null;
  expiresAt: string | null;
  updatedAt: string;
  /**
   * Never sent by wallet-api: set by the device's session (`sends()` of `SparkDeviceSession`) on an unsigned row of a
   * payment this device already signed a package of. Such a row is listed without its `clientRequestId` (decline-only)
   * and is never signed again; the earlier payment may still complete, so it must not be paid again.
   */
  deviceSigned?: boolean;
}

// --- LNURL lookups of scan to pay (bearer; switch `walletLookups.lnurl` of wallet-api) --------------------------

export type WalletLnurlLookupStatus = 'pending' | 'invoice' | 'amountRequired' | 'failed';

/** The invoice of an offer, as the sync service of wallet-api checked it. The device decodes and checks it again. */
export interface WalletLnurlOfferInvoice {
  bolt11: string;
  amountMsat: number;
  amountSats: number;
  expiresAt: string;
  paymentHash: string;
  descriptionHash: string;
}

/**
 * What a resolved LNURL-pay target offers (wallet-api `src/lnurl/lnurl-offer.ts`): the values the app shows and the
 * device checks before it signs, and the link, host, link id, callback and quote with which a device can ask the DFX
 * API for the same invoice itself.
 */
export interface WalletLnurlOffer {
  kind: 'openCryptoPay' | 'lnurlPay' | 'lightningAddress' | string;
  address?: string;
  /** The URL of the pay request as the scanned text names it. */
  link: string;
  host: string;
  /** The DFX link or payment id of the callback (`…/lnurlp/cb/<id>`). */
  linkId?: string;
  callback: string;
  /** The metadata exactly as the pay request answered it: the input of the invoice's description hash. */
  metadata: string;
  /** Its `text/plain` entry. */
  description: string;
  merchant?: { displayName?: string; recipientName?: string };
  minSendableMsat: number;
  maxSendableMsat: number;
  quote?: { id: string; expiresAt: string; paymentId?: string };
  fiat?: { asset: string; amount: number };
  invoice?: WalletLnurlOfferInvoice;
  /** The earliest of the quote's and the invoice's expiry, ISO 8601. */
  expiresAt?: string;
}

/**
 * Answer of `POST /wallet/lnurl/lookups`, `GET /wallet/lnurl/lookups/:id` and `POST /wallet/lnurl/lookups/:id/renew`
 * (bearer). `errorCode` is one of wallet-api's failure codes (`noLightning`, `notPayRequest`, `hostNotAllowed`,
 * `expired`, `amountChanged`, `amountOutOfRange`, `nothingToPay`, ...).
 */
export interface WalletLnurlLookup {
  id: string;
  kind: 'lnurlPay' | 'lightningAddress' | string;
  target: string;
  address: string | null;
  amountSats: number | null;
  seenAmountSats: number | null;
  status: WalletLnurlLookupStatus | string;
  errorCode: string | null;
  offer: WalletLnurlOffer | null;
  requestedAt: string;
  resolvedAt: string | null;
}

/**
 * `POST /wallet/lnurl/lookups` (bearer, 201): what was scanned or pasted (an LNURL, an `lnurlp://` URI, a DFX payment
 * link or a Lightning address of a listed host), and for a pay request without a fixed amount the amount the user
 * chose. 400 `DestinationUnrecognized` or `DestinationUnsupported`, 403 `LookupDisabled` while the lookup is off, 429
 * `LnurlLookupTooMany` or `LnurlLookupRateLimited`.
 */
export interface WalletLnurlCreateLookupRequest {
  input: string;
  amountSats?: number;
  /** For a renewal by hand: the amount the user saw before; a fixed amount that differs ends `amountChanged`. */
  seenAmountSats?: number;
}

// --- Paying an OpenCryptoPay link (bearer; feature `openCryptoPay` of wallet-api) --------------------------------

/**
 * The states of a payment. `resolving` → `offered` → `selecting` → `ready` → `submitted` → `accepted` → `confirmed`;
 * ends: `failed`, `expired`, `rejected` (nothing left the wallet) and `recovered` (the coins went back to the wallet).
 */
export type WalletOpenCryptoPayStatus =
  | 'resolving'
  | 'offered'
  | 'selecting'
  | 'ready'
  | 'submitted'
  | 'accepted'
  | 'confirmed'
  | 'failed'
  | 'expired'
  | 'rejected'
  | 'recovered';

/**
 * Why a payment ended without being paid; a code this client does not know is a string as well. `amountChanged` (status
 * `failed`): the merchant asks for another amount than before. Renew the payment, show the new amount and ask for a new
 * confirmation.
 */
export type WalletOpenCryptoPayErrorCode =
  | 'unreachable'
  | 'malformedAnswer'
  | 'nothingToPay'
  | 'alreadyPaid'
  | 'noMethod'
  | 'expired'
  | 'amountMismatch'
  | 'amountChanged'
  | 'refused';

/** One way to pay the link. A client leaves out a `family` it does not know. */
export interface WalletOpenCryptoPayMethod {
  /** Opaque, for `select`: `Lightning:BTC` or `Bitcoin:BTC`, the latter also where regtest coins pay. */
  id: string;
  family: 'spark' | 'bitcoin' | string;
  /** The network that pays. wallet-api names `BitcoinRegtest` on `loc` only, and `Bitcoin` everywhere else. */
  network: 'Lightning' | 'Bitcoin' | 'BitcoinRegtest' | string;
  /** The asset of the registry that pays: `Spark:BTC`, `Bitcoin:BTC` or, on `loc`, `BitcoinRegtest:BTC`. */
  assetId: string;
  symbol: string;
  decimals: number;
  /** In base units of the asset, a decimal string. */
  amount: string;
  available: boolean;
  /**
   * Why it is not available. Lightning is `providerUnavailable` also when the offer names no payment of the provider:
   * without it wallet-api cannot tell whether an invoice pays what the user was offered.
   */
  reason: 'networkOff' | 'providerUnavailable' | string | null;
}

/** The Bitcoin on-chain part of a payment whose method is Bitcoin. */
export interface WalletOpenCryptoPayBitcoin {
  address: string;
  amountSats: number;
  /** The lowest fee rate the provider takes, in sat/vB. */
  minFeeRateSatPerVb: number;
  txid: string | null;
  /** The provider's answer to the signed transaction is not known: it may still pay. Start no other payment. */
  outcomeUnknown: boolean;
  /**
   * From when the coins can be taken back, null while they cannot: one hour after the last hand-over to the provider
   * while the outcome is unknown, 14 days after it once the provider accepted the payment (`accepted`), and only while
   * wallet-api sees the transaction neither in the mempool nor in a block. Read it, never compute it.
   */
  recoverableAt: string | null;
}

/**
 * A payment of an OpenCryptoPay link, the answer of `POST /wallet/open-crypto-pay/payments` (201), `GET …/:id`,
 * `POST …/:id/renew` (201, a new payment of the same link with a fresh quote) and `POST …/:id/select`.
 */
export interface WalletOpenCryptoPayPayment {
  id: string;
  status: WalletOpenCryptoPayStatus | string;
  errorCode: WalletOpenCryptoPayErrorCode | string | null;
  link: string;
  merchant: { displayName: string | null; recipientName: string | null } | null;
  description: string | null;
  /** What the merchant asks for in fiat; `amount` is a decimal string. */
  requested: { currency: string; amount: string } | null;
  quote: { id: string; expiresAt: string } | null;
  methods: WalletOpenCryptoPayMethod[];
  selectedMethodId: string | null;
  /** After a renewal: the merchant asks for another amount than before. Show it and ask for a new confirmation. */
  amountChanged: boolean;
  /**
   * The lookup a Spark send names (`lookupId` of `POST /wallet/spark/send`), while Lightning is chosen. Once a Spark send
   * of the payment is signed and has not come back, it is the lookup of that send, whichever method is chosen: after a
   * renewal of the lookup another one than before. Read it from each answer, never keep it.
   */
  lightning: { lookupId: string } | null;
  bitcoin: WalletOpenCryptoPayBitcoin | null;
  createdAt: string;
  updatedAt: string;
}

/** `POST /wallet/open-crypto-pay/payments` (bearer, 201): the link as it was scanned or pasted. */
export interface WalletOpenCryptoPayCreateRequest {
  input: string;
}

/** `POST /wallet/open-crypto-pay/payments/:id/select` (bearer): one of `methods`. */
export interface WalletOpenCryptoPaySelectRequest {
  methodId: string;
}

/**
 * `POST /wallet/open-crypto-pay/payments/:id/prepare` (bearer): as the prepare of a Bitcoin payment, without the
 * destination and the amount, which are the payment's own.
 */
export type WalletOpenCryptoPayPrepareRequest = {
  /** 1..50 own P2WPKH addresses whose UTXOs may be spent. */
  addresses: string[];
  changeAddress: string;
  includeUnconfirmed?: boolean;
  bip32Derivation?: boolean;
} & WalletBitcoinPrepareFeeRate;

/**
 * `POST /wallet/open-crypto-pay/payments/:id/recover/prepare` (bearer): from `recoverableAt` on, spends the coins of a
 * payment back to `changeAddress`, the one output of the transaction; 409 `OpenCryptoPayNotRecoverable` before.
 */
export type WalletOpenCryptoPayRecoverRequest = { changeAddress: string } & WalletBitcoinPrepareFeeRate;

/**
 * The prepared transaction of a payment or of its recovery. The transaction of a payment cannot be replaced: `rbf` is
 * always false and no input signals BIP 125. A recovery spends the same coins, so only one of the two can ever be in a
 * block; it is priced as a cancellation (its `feeRate` can be above the requested one) and its `rbf` is true.
 */
export interface WalletOpenCryptoPayPrepare extends WalletBitcoinPrepare {
  paymentId: string;
}

/** The answer of `POST …/:id/recover/prepare` (201): the recovery, and the payment whose coins it takes back. */
export interface WalletOpenCryptoPayRecoverPrepare extends WalletOpenCryptoPayPrepare {
  /** Satoshis; the fee of that payment (wallet-api's word; `@dfx.swiss/wallet` proves it from `originalTransaction`). */
  originalFee: number;
  /** The transaction of that payment as the device signed it, hex; its txid is `bitcoin.txid` of the payment. */
  originalTransaction: string;
}

/**
 * `POST …/:id/submit` and `…/:id/recover/submit` (bearer): the signed transaction. wallet-api hands a payment to the
 * provider, which broadcasts it; the client never does.
 */
export type WalletOpenCryptoPaySubmitRequest = { prepareId: string; confirmation?: WalletSubmitConfirmation } & (
  | { transactionHex: string; psbt?: never }
  | { psbt: string; transactionHex?: never }
);

/**
 * Answer of a submit (202): the answer of a Bitcoin submit with its `status` (`queued`, `broadcast` or `confirmed`), which
 * is the one of the transaction. {@link WalletOpenCryptoPayPayment} says how the payment ends.
 */
export interface WalletOpenCryptoPaySubmitResponse extends WalletBitcoinSubmitResponse {
  paymentId: string;
}

/**
 * The OpenCryptoPay payments of the account whose transaction, or the one that takes its coins back, is still being sent,
 * oldest first: how a client finds a payment again after a reload. Read each with `openCryptoPayPayment`, which says how
 * it stands and from when its coins can be taken back. Both fields are read: wallet-api names a payment in
 * `unresolvedPayment` only while it holds back other payments, and in `outgoing` as long as it is `queued`.
 *
 * The order is that of `createdAt`, by the oldest listed transaction of each payment, whichever field names it:
 * `unresolvedPayment` can be newer than a payment that holds back no other one any more. At the same time the later one
 * of `outgoing` (newest first) counts as the older. A payment the provider accepted is not listed; its row of `outgoing`
 * names it (`openCryptoPayId`).
 */
export function unfinishedOpenCryptoPayIds(
  account: Pick<WalletBitcoinAccount, 'unresolvedPayment' | 'outgoing'>,
): string[] {
  const queued = (account.outgoing ?? []).filter(({ status }) => status === 'queued').reverse();
  const rows = account.unresolvedPayment ? [...queued, account.unresolvedPayment] : queued;
  const ids = rows
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map(({ openCryptoPayId }) => openCryptoPayId);
  return ids.filter((id, i): id is string => typeof id === 'string' && ids.indexOf(id) === i);
}

/** The lookup of a send and its offer as they were when the send was made ({@link WalletSparkSend}). */
export interface WalletSparkSendLnurl {
  lookupId: string;
  offer: WalletLnurlOffer;
}

/**
 * `GET /wallet/spark/send/:id?waitSeconds=0..20&knownStatus=` (bearer): with both a long poll. wallet-api answers as soon
 * as the status of the send is not `knownStatus` (at once when it differs already) or the send changes under the same
 * status, otherwise after `waitSeconds` with the send unchanged. With one of them alone it answers at once; a value
 * outside its range is refused with 400. A wallet-api before the long poll ignores both and answers at once.
 */
export interface WalletSparkSendQuery {
  /** Whole seconds, 0 to 20. */
  waitSeconds?: number;
  /** The status of the send as the client last read it. */
  knownStatus?: WalletSparkSendStatus | string;
}

/** `GET /wallet/spark/sends?open=` (bearer). */
export interface WalletSparkSendsQuery {
  /** `true`: only the sends that are not final. Absent or `false`: also those that became final in the last 24 hours. */
  open?: boolean;
}

/**
 * Answer of `GET /wallet/spark/sends` (bearer, 200; read from wallet-api's database only): the sends that are not
 * final (`requested`, `prepared`, `signed`, `publishing`, `unknown`; at most 50) and, unless `open=true`, those that
 * became final within the last 24 hours (`published`, `failed`, `refused`, `expired`; at most 20), newest first, each
 * exactly as `GET /wallet/spark/send/:id` answers it. No paging. 400 `BadRequest` for another `open` value. The
 * device keeps no storage of its own for an unfinished payment: after a reload it reads this list.
 */
export interface WalletSparkSends {
  sends: WalletSparkSend[];
}

/**
 * `POST /wallet/spark/send/:id/signature` (bearer): the SDK's `TransferSignature` in the JSON encoding above. 410
 * `SparkRequestExpired` for a package that has run out by time (the client then renews the send), 409
 * `SparkRequestClosed` for a send that is not `prepared`. While wallet-api's feature `transactionPasskeyConfirmation`
 * is on, 403 `TransactionConfirmationRequired` for a package whose amount and fee were not confirmed with
 * `POST /wallet/spark/send/:id/confirm` (its `confirmation`); nothing is stored then.
 *
 * `POST /wallet/spark/send/:id/renew` (bearer, no body, 201 with the send): a prepared send the device has not signed
 * (its package valid or run out), or an expired send that was never signed, goes back to `requested` with `package`,
 * `amountSat`, `feeSat`, `target`, `preparedAt` and `expiresAt` `null`; a `requested` send is answered unchanged. A
 * confirmation of the send ends with it. 409 `SparkRequestClosed` for a send that is signed, publishing, published,
 * unknown, failed, refused, or expired after its signature; 410 `SparkInvoiceExpired`; 409 `SparkInvoiceSendOpen` with
 * `sendId`; 429 `SparkTooManyOpenRequests`; 404 `SparkRequestNotFound`.
 */
export interface WalletSparkSendSignatureRequest {
  signature: { type: 'transfer'; signed: unknown };
}

/**
 * `POST /wallet/spark/send/:id/confirm` (bearer, 201 with the send): the user confirmed a prepared send.
 *
 * - A send that waits for its leaf swap (`swap` set, no package): the sync service then swaps once and stores the
 *   package. Sent again for a confirmed send it changes nothing and answers the send as it is.
 * - While wallet-api's feature `transactionPasskeyConfirmation` is on, every prepared send is confirmed this way before
 *   the device signs anything, with `confirmation`: the answer to the challenge of
 *   `POST /wallet/spark/send/:id/confirm/begin` ({@link WalletSparkSendConfirmationBeginResponse}), which is bound to
 *   exactly this send, its amount, fee and leaf swap. 403 `TransactionConfirmationRequired` without it, 400
 *   `TransactionConfirmationInvalid` for one that is not a fresh confirmation of this account and session for exactly
 *   this send as it is prepared now (another send, another fee, a challenge used before). A send confirmed this way
 *   takes the signature of a package with exactly the confirmed amount and fee. While the feature is off,
 *   `confirmation` is ignored.
 *
 * 404 `SparkRequestNotFound`; 409 `SparkRequestClosed` for a send that is not `prepared`, or (feature off) has no swap
 * to confirm; 410 `SparkRequestExpired` when the prepared send ran out before the confirmation arrived (the client then
 * renews it, and the user confirms again).
 */
export interface WalletSparkSendConfirmRequest {
  confirmation?: WalletSubmitConfirmation;
}

/**
 * Answer of `POST /wallet/spark/send/:id/confirm/begin` (bearer, 200; feature `transactionPasskeyConfirmation`, 403
 * `WalletFeatureDisabled` while it is off): WebAuthn request options for the active passkeys of the account, for one
 * prepared Spark send, valid once, for 5 minutes, in this session. The `challenge` (base64url) is 64 bytes: 32 random
 * bytes, then SHA-256 of the UTF-8 text `dfx-wallet-spark-send-confirmation:v1` + `\n` + lower-case send `id` + `\n` +
 * lower-case `clientRequestId` (empty without one) + `\n` + `destination` as the send stores it + `\n` + `amountSat` +
 * `\n` + `feeSat` + `\n` + the sats of its leaf swap (empty without one), whole numbers in decimal, no trailing
 * newline. A device confirms only a challenge whose last 32 bytes are that digest of the send it shows
 * (`sparkSendConfirmationDigest` of `@dfx.swiss/wallet`). 404 `SparkRequestNotFound`, `PasskeyCredentialNotFound`; 409
 * `SparkRequestClosed` (not `prepared`, or without amount and fee); 410 `SparkRequestExpired`; 429
 * `ChallengeRateLimited`; 503 `ChallengeLockBusy`. For an e-mail account the same bound challenge comes with `kind`
 * `password` and `keyParameters`, as on the Bitcoin begin.
 */
export interface WalletSparkSendConfirmationBeginResponse extends WalletAuthenticateBeginResponse {
  /** The send the challenge is bound to. */
  sendId: string;
  /** `passkey` or `password`, as {@link WalletTransactionConfirmationBeginResponse.kind}. */
  kind?: 'passkey' | 'password';
  keyParameters?: WalletEmailConfirmationKeyParameters;
}

/**
 * `GET /wallet/spark/lightning-address` (bearer; spark family, then feature `lightningAddress`, both 403 before the
 * session check): the wallet's own Lightning address as the sync service of wallet-api keeps it. `pending` before the
 * sync service has a row for the identity of the account's Spark address and, with `id`, while its row waits for the
 * register (the sign request of the job `address` names that `id` as `jobRef`); `registered` with the address
 * `<name>@<domain>` once the LNURL server registered it; `failed` with a short code of the last attempt (for example
 * `sign-refused`, `sign-timeout`, `unreachable`, `server-error`, `rate-limited`, `name-taken`).
 */
export type WalletSparkLightningAddress =
  | { status: 'pending'; id?: string }
  | { status: 'registered'; address: string }
  | { status: 'failed'; errorCode: string };

// --- Proxies ------------------------------------------------------------------------------------------------

/** JSON-RPC request or batch item for `POST /wallet/evm/:chainId/rpc`, a route wallet-api no longer has. */
export interface WalletEvmRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown[];
}
