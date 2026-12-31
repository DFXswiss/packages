import { useCallback, useMemo } from 'react';
import { CustomFile } from '../definitions/file';
import {
  WalletAddress,
  WalletAddressWalletRequest,
  WalletApiPrices,
  WalletApiUrl,
  WalletAssetPosition,
  WalletAssetPrice,
  WalletAssetPriceHistory,
  WalletAssetRegistry,
  WalletEncryptedSecret,
  WalletList,
  WalletListEntry,
  WalletListQuery,
  WalletNameRequest,
  WalletPortfolio,
  WalletPortfolioHistory,
  WalletPrivateKeyWalletRequest,
  WalletReceiptQuery,
  WalletEmailPasswordRequest,
  WalletEmailPasswordResponse,
  WalletSeedPasswordBeginResponse,
  WalletSeedPasswordRequest,
  WalletSeedPasswordResponse,
  WalletSeedRequest,
  WalletSeedState,
  WalletSettings,
  WalletSettingsUpdate,
  normalizeWalletSettings,
  knownWalletSwapAssets,
  walletSettingsBody,
  WalletWaystoneLiveAccount,
  WalletWaystoneLiveAddress,
  WalletWaystoneLiveAddressRequest,
  WalletWaystoneLiveFaucet,
  WalletWaystoneLivePrepare,
  WalletWaystoneLivePrepareRequest,
  WalletWaystoneLiveSubmit,
  WalletWaystoneLiveSubmitRequest,
  WalletWaystonePrepare,
  WalletWaystonePrepareRequest,
  WalletWaystoneVerify,
  WalletWaystoneVerifyRequest,
  WalletSlotRequest,
  WalletXpubWalletRequest,
  WalletDescriptorWalletRequest,
  WalletDeviceChallenge,
  WalletDeviceProofRequest,
  WalletXpubCandidates,
  WalletXpubCandidatesRequest,
  walletReceiptQuery,
  walletQuery,
  WalletCoinTrackingQuery,
  WalletDfxLink,
  WalletDfxLinkRequest,
  WalletFiatBalances,
  WalletHistoryEntryDetail,
  WalletHistoryPage,
  WalletHistoryQuery,
  WalletHistoryReceiptQuery,
  WalletUltraAccount,
  WalletUltraAccountRequest,
  WalletUltraCombineRequest,
  WalletUltraCombineResponse,
  WalletUltraDescriptorChallenge,
  WalletUltraDescriptorChallengeRequest,
  WalletUltraDescriptorDeleteRequest,
  WalletUltraDescriptorRequest,
  WalletUltraDescriptorResponse,
  WalletUltraPrepare,
  WalletUltraPrepareRequest,
  WalletUltraSubmitRequest,
  WalletBitcoinAccount,
  WalletBitcoinAccountRequest,
  WalletBitcoinBalanceHistory,
  WalletBitcoinBalanceHistoryRequest,
  WalletBitcoinBlockchain,
  WalletBitcoinDescriptorRequest,
  WalletBitcoinDescriptorResponse,
  WalletBitcoinFees,
  WalletBitcoinCancelPrepare,
  WalletBitcoinChildPaysForParentPrepare,
  WalletBitcoinChildPaysForParentRequest,
  WalletBitcoinSpeedUpPrepare,
  WalletBitcoinSpeedUpRequest,
  WalletBitcoinPrepare,
  WalletBitcoinPrepareRequest,
  WalletBitcoinDevicePrepareRequest,
  WalletBitcoinSubmitRequest,
  WalletBitcoinSubmitResponse,
  WalletBtcPricePoint,
  WalletBtcValue,
  WalletConfig,
  WalletCredential,
  WalletEncryptedSlot,
  WalletAssetValue,
  WalletEvmAccount,
  WalletEvmConfirmationBeginResponse,
  WalletEvmFees,
  WalletEvmNetworkId,
  WalletEvmPayment,
  WalletEvmPrepareRequest,
  WalletEvmSpeedUpRequest,
  WalletEvmSubmitRequest,
  WalletEvmTransactionPage,
  WalletEvmTransactionsQuery,
  WalletFiatCurrency,
  WalletHistoryPeriod,
  WalletImportedSeed,
  WalletImportedSeedList,
  WalletImportedSeedRequest,
  WalletSessionReloadSecret,
  WalletSparkLightningAddress,
  WalletTransactionConfirmationBeginResponse,
  WalletDestination,
  WalletDestinationRequest,
  WalletSparkSend,
  WalletSwapAssets,
  WalletLnurlCreateLookupRequest,
  WalletLnurlLookup,
  WalletOpenCryptoPayCreateRequest,
  WalletOpenCryptoPayPayment,
  WalletOpenCryptoPayPrepare,
  WalletOpenCryptoPayPrepareRequest,
  WalletOpenCryptoPayRecoverPrepare,
  WalletOpenCryptoPayRecoverRequest,
  WalletOpenCryptoPaySelectRequest,
  WalletOpenCryptoPaySubmitRequest,
  WalletOpenCryptoPaySubmitResponse,
  WalletUpsertAddressRequest,
} from '../definitions/wallet-api';
import { CallConfig, ResponseType, useApi } from './api.hook';

/** wallet-api (`/v1/wallet/*`) for the passkey wallet screens. */
export interface WalletApiInterface {
  /** The families and feature switches the app shows (`GET wallet/config`, public); see `isWalletFeatureEnabled`. */
  getConfig: () => Promise<WalletConfig>;
  /** Current prices of the configured source (`GET wallet/prices`, public), e.g. `{ bitcoin: { chf, eur, usd } }`. */
  getPrices: () => Promise<WalletApiPrices>;
  /** BTC price series, at most 120 points (`GET wallet/prices/btc/history`, public). */
  getBtcPriceHistory: (currency: WalletFiatCurrency, period: WalletHistoryPeriod) => Promise<WalletBtcPricePoint[]>;
  /**
   * Value of `sats` in `currency` at the stored BTC price (`GET wallet/prices/btc/value`, public, switch `fiatValues`;
   * rejects with code `WalletFeatureDisabled` while it is off). With the `blockchain` of the coins, `testValue` marks a
   * test network.
   */
  getBtcValue: (
    sats: number | bigint | string,
    currency: WalletFiatCurrency,
    blockchain?: WalletBitcoinBlockchain,
  ) => Promise<WalletBtcValue>;
  /**
   * Value of `amount` (smallest unit) of any asset of the registry (`GET wallet/prices/value`, public, switch
   * `fiatValues`); rejects with `AssetWithoutPrice` for an asset without a price source.
   */
  getAssetValue: (assetId: string, amount: bigint | string, currency: WalletFiatCurrency) => Promise<WalletAssetValue>;
  /**
   * Current price of one asset in CHF, EUR and USD (`GET wallet/assets/:asset/price`, public). An unknown price is null
   * with its `reason`, never 0.
   */
  getAssetPrice: (asset: string) => Promise<WalletAssetPrice>;
  /** Price series of one asset and its change, at most 120 points (`GET …/:asset/price/history`, public). */
  getAssetPriceHistory: (
    asset: string,
    currency: WalletFiatCurrency,
    period: WalletHistoryPeriod,
  ) => Promise<WalletAssetPriceHistory>;
  /** The account's balance of one asset over all networks, with its value (`GET wallet/assets/:asset/position`). */
  getAssetPosition: (
    asset: string,
    currency: WalletFiatCurrency,
    period: WalletHistoryPeriod,
  ) => Promise<WalletAssetPosition>;
  getCredentials: () => Promise<WalletCredential[]>;
  /** Signs out (`POST wallet/logout`): wallet-api ends the session of the token; other sessions stay open. */
  logout: () => Promise<void>;
  /**
   * The reload secret of the session (`POST wallet/session/reload-secret`, switch `sessionReloadSecret`), handed out
   * only while the session is live. Keep it in memory only.
   */
  getSessionReloadSecret: () => Promise<WalletSessionReloadSecret>;
  getAddresses: () => Promise<WalletAddress[]>;
  upsertAddress: (request: WalletUpsertAddressRequest) => Promise<WalletAddress>;
  /** Balance, UTXOs and capped history of up to 50 own addresses. */
  getBitcoinAccount: (
    blockchain: WalletBitcoinBlockchain,
    request: WalletBitcoinAccountRequest,
  ) => Promise<WalletBitcoinAccount>;
  /** Balance of up to 50 own addresses over a period, in sats and fiat, at most 120 points. */
  getBitcoinBalanceHistory: (
    blockchain: WalletBitcoinBlockchain,
    request: WalletBitcoinBalanceHistoryRequest,
  ) => Promise<WalletBitcoinBalanceHistory>;
  getBitcoinFees: (blockchain: WalletBitcoinBlockchain) => Promise<WalletBitcoinFees>;
  /** Server-side coin selection; verify and sign the PSBT on the device (`@dfx.swiss/wallet` `BitcoinSend`). */
  prepareBitcoinSend: (
    blockchain: WalletBitcoinBlockchain,
    request: WalletBitcoinPrepareRequest | WalletBitcoinDevicePrepareRequest,
  ) => Promise<WalletBitcoinPrepare>;
  submitBitcoinSend: (
    blockchain: WalletBitcoinBlockchain,
    request: WalletBitcoinSubmitRequest,
  ) => Promise<WalletBitcoinSubmitResponse>;
  /**
   * Releases a prepared payment that will not be submitted; a later submit of it is refused. 404 `PrepareNotFound`, 409 `PrepareAlreadySubmitted` (never released), 503 `SpendLockBusy` (try again).
   */
  cancelBitcoinSend: (blockchain: WalletBitcoinBlockchain, prepareId: string) => Promise<void>;
  /**
   * Asks whether a prepared payment can be sent now (`POST prepare/:prepareId/check`), before it is signed. 410
   * `PrepareExpired` with `reason` and 404 `PrepareNotFound`: prepare again. A 404 that is no `walletApiRefusal` comes from
   * an older wallet-api without the route and says nothing about the payment.
   */
  checkBitcoinSend: (blockchain: WalletBitcoinBlockchain, prepareId: string) => Promise<void>;
  /**
   * Begins the passkey confirmation of one prepared payment (`POST prepare/:prepareId/confirm/begin`, feature
   * `transactionPasskeyConfirmation`; 403 `WalletFeatureDisabled` while it is off). Check the answer and run the
   * ceremony with `@dfx.swiss/wallet` (`WalletApiAuth.transactionConfirmation` does both); its answer goes to the submit
   * as `confirmation`.
   */
  beginBitcoinConfirmation: (
    blockchain: WalletBitcoinBlockchain,
    prepareId: string,
  ) => Promise<WalletTransactionConfirmationBeginResponse>;
  /**
   * Prepares the replacement that cancels an unconfirmed payment of the account (`POST outgoing/:txid/cancel`, feature
   * `bitcoinCancel`); verify and sign it with `@dfx.swiss/wallet` (`BitcoinSend.prepareCancel` does both), then submit.
   */
  prepareBitcoinCancel: (blockchain: WalletBitcoinBlockchain, txid: string) => Promise<WalletBitcoinCancelPrepare>;
  /**
   * Prepares the speed-up of an unconfirmed payment of the account by replace-by-fee (`POST outgoing/:txid/speed-up`,
   * feature `bitcoinSpeedUp`); verify and sign it with `@dfx.swiss/wallet` (`BitcoinSend.prepareSpeedUp` does both),
   * then submit.
   */
  prepareBitcoinSpeedUp: (
    blockchain: WalletBitcoinBlockchain,
    txid: string,
    request: WalletBitcoinSpeedUpRequest,
  ) => Promise<WalletBitcoinSpeedUpPrepare>;
  /**
   * Prepares a child that pays for an unconfirmed incoming transaction (`POST incoming/:txid/speed-up`, feature
   * `bitcoinSpeedUp`); verify and sign it with `@dfx.swiss/wallet` (`BitcoinSend.prepareSpeedUp`), then submit.
   */
  prepareBitcoinChildPaysForParent: (
    blockchain: WalletBitcoinBlockchain,
    txid: string,
    request: WalletBitcoinChildPaysForParentRequest,
  ) => Promise<WalletBitcoinChildPaysForParentPrepare>;
  /** Registers a public account descriptor; with `importId` one of an imported seed (M-03 part B). */
  registerBitcoinDescriptor: (
    blockchain: WalletBitcoinBlockchain,
    request: WalletBitcoinDescriptorRequest,
  ) => Promise<WalletBitcoinDescriptorResponse>;
  /**
   * The EVM networks (family `evm`; 403 `WalletFamilyDisabled` or `WalletNetworkDisabled` while off): address, balances
   * and payments of the account (`GET wallet/evm/:network/account`). 409 `AddressNotRegistered`.
   */
  getEvmAccount: (network: WalletEvmNetworkId) => Promise<WalletEvmAccount>;
  /** The movements of the address, newest first (`GET …/transactions`); the next page with `cursor`. */
  getEvmTransactions: (
    network: WalletEvmNetworkId,
    query?: WalletEvmTransactionsQuery,
  ) => Promise<WalletEvmTransactionPage>;
  getEvmFees: (network: WalletEvmNetworkId) => Promise<WalletEvmFees>;
  /**
   * Prepares a payment (`POST …/prepare`): read it with `getEvmPayment` until it is no longer `estimating`, then check
   * and sign it on the device with `@dfx.swiss/wallet`.
   */
  prepareEvmSend: (network: WalletEvmNetworkId, request: WalletEvmPrepareRequest) => Promise<WalletEvmPayment>;
  /** One version of a payment, at any time (`GET …/payments/:prepareId`). */
  getEvmPayment: (network: WalletEvmNetworkId, prepareId: string) => Promise<WalletEvmPayment>;
  /** Releases a prepared payment that will not be submitted. 409 `PrepareAlreadySubmitted` (never released). */
  cancelEvmSend: (network: WalletEvmNetworkId, prepareId: string) => Promise<void>;
  /** Begins the confirmation of one prepared payment (feature `transactionPasskeyConfirmation`). */
  beginEvmConfirmation: (network: WalletEvmNetworkId, prepareId: string) => Promise<WalletEvmConfirmationBeginResponse>;
  submitEvmSend: (network: WalletEvmNetworkId, request: WalletEvmSubmitRequest) => Promise<WalletEvmPayment>;
  /** Prepares a version of a sent payment with higher fees; sign and submit it like any other. */
  prepareEvmSpeedUp: (
    network: WalletEvmNetworkId,
    prepareId: string,
    request: WalletEvmSpeedUpRequest,
  ) => Promise<WalletEvmPayment>;
  /** Prepares the replacement that cancels a sent payment; sign and submit it like any other. */
  prepareEvmCancel: (network: WalletEvmNetworkId, prepareId: string) => Promise<WalletEvmPayment>;
  /** The account's imported seeds: ciphertexts made on the device, opened only there. */
  getImportedSeeds: () => Promise<WalletImportedSeedList>;
  createImportedSeed: (request: WalletImportedSeedRequest) => Promise<WalletImportedSeed>;
  addImportedSeedSlot: (id: string, slot: WalletSlotRequest) => Promise<WalletEncryptedSlot>;
  deleteImportedSeed: (id: string) => Promise<void>;
  deleteImportedSeedSlot: (id: string, slotId: string) => Promise<void>;
  /**
   * The supported networks and assets (`GET wallet/assets`, public). Like every call of a feature that is switched off,
   * it rejects with code `WalletFeatureDisabled` (`isWalletFeatureDisabled`) while `assetList` is off.
   */
  getAssets: () => Promise<WalletAssetRegistry>;
  /**
   * What can be swapped through DFX (`GET wallet/swap/assets`, public, switch `dfxSwap`), as far as this client knows
   * how to pay and to receive it (`knownWalletSwapAssets`).
   */
  getSwapAssets: () => Promise<WalletSwapAssets>;
  /** Balances and values of every wallet of the account (`GET wallet/portfolio`, switch `portfolioHistory`). */
  getPortfolio: (currency: WalletFiatCurrency) => Promise<WalletPortfolio>;
  /** The pre-computed value history, at most 120 points (`GET wallet/portfolio/history`). */
  getPortfolioHistory: (currency: WalletFiatCurrency, period: WalletHistoryPeriod) => Promise<WalletPortfolioHistory>;
  /** The PDF receipt of an own Bitcoin transaction (switch `chainReceipts`); `data` is the PDF. */
  getBitcoinTransactionReceipt: (
    blockchain: WalletBitcoinBlockchain,
    txid: string,
    query: WalletReceiptQuery,
  ) => Promise<CustomFile>;
  /** Seed protection and the device-encrypted seed of a password account (switch `passwordWallet`). */
  getWalletSeed: () => Promise<WalletSeedState>;
  storeWalletSeed: (request: WalletSeedRequest) => Promise<WalletEncryptedSecret>;
  beginSeedPasswordChange: () => Promise<WalletSeedPasswordBeginResponse>;
  changeSeedPassword: (request: WalletSeedPasswordRequest) => Promise<WalletSeedPasswordResponse>;
  /**
   * The password change of an e-mail account (switch `emailPasswordLogin`), with the wallet session: the current login
   * proof as step-up, the new proof and confirmation public key, and every passphrase slot re-wrapped on the device
   * (`EmailPasswordWallet.changePassword` of `@dfx.swiss/wallet` builds it). The public sign-in calls (prelogin,
   * register, login) are not in this hook, like the passkey sign-in: use `WalletApi` or `@dfx.swiss/wallet`.
   */
  emailChangePassword: (request: WalletEmailPasswordRequest) => Promise<WalletEmailPasswordResponse>;
  /**
   * The wallets of the account (switch `walletManagement`): without a query every wallet; with `kind` or `blockchain`
   * only those (wallet-api filters).
   */
  getWallets: (query?: WalletListQuery) => Promise<WalletList>;
  createAddressWallet: (request: WalletAddressWalletRequest) => Promise<WalletListEntry>;
  createXpubWallet: (request: WalletXpubWalletRequest) => Promise<WalletListEntry>;
  /** A watch-only wallet of a single-key account descriptor; same answer as `createXpubWallet`. */
  createDescriptorWallet: (request: WalletDescriptorWalletRequest) => Promise<WalletListEntry>;
  /** Which script types of an account key without a fixed type hold coins; stores nothing. */
  xpubCandidates: (request: WalletXpubCandidatesRequest) => Promise<WalletXpubCandidates>;
  /** Built on the device by `@dfx.swiss/wallet` (`buildPrivateKeyWalletRequest`): the key only leaves it encrypted. */
  createPrivateKeyWallet: (request: WalletPrivateKeyWalletRequest) => Promise<WalletListEntry>;
  addWalletSlot: (id: string, slot: WalletSlotRequest) => Promise<WalletEncryptedSlot>;
  deleteWalletSlot: (id: string, slotId: string) => Promise<void>;
  deleteWallet: (id: string) => Promise<void>;
  /**
   * Sets or clears (`name: null`) the name of an `address` or `xpub` wallet (`POST wallet/wallets/:id/name`, switch
   * `walletNames`) and answers the wallet. 400 `WalletNameInvalid`, 404 `WalletNotFound`, 409 `WalletNameNotSupported`.
   */
  renameWallet: (id: string, request: WalletNameRequest) => Promise<WalletListEntry>;
  /** The message the key of an xpub wallet signs to bind the wallet to the account; 429 `ProofRateLimited`. */
  getWalletDeviceChallenge: (id: string) => Promise<WalletDeviceChallenge>;
  /** Binds an xpub wallet with the signed message; the account can then send from it. 400 `ProofInvalid`. */
  bindWalletDevice: (id: string, request: WalletDeviceProofRequest) => Promise<WalletListEntry>;
  /**
   * The settings of the account: display currency, expert mode and network mode (`GET wallet/settings`, switch
   * `walletSettings`; an older wallet-api's answer gets the defaults of `normalizeWalletSettings`).
   */
  getWalletSettings: () => Promise<WalletSettings>;
  /**
   * Changes the settings `update` names, at least one (`POST wallet/settings` with exactly those; `SettingsEmpty`
   * before anything is sent for none), and answers the settings after the change.
   */
  saveWalletSettings: (update: WalletSettingsUpdate) => Promise<WalletSettings>;
  /** The P2MR output and unsigned synthetic spend of the regtest Waystone experiment (switch `waystoneRegtest`). */
  waystoneRegtestPrepare: (request: WalletWaystonePrepareRequest) => Promise<WalletWaystonePrepare>;
  /** wallet-api's own check, by the Waystone drafts, of one P2MR witness of the regtest Waystone experiment. */
  waystoneRegtestVerify: (request: WalletWaystoneVerifyRequest) => Promise<WalletWaystoneVerify>;
  /** Registers the device's P2MR address on the live Waystone regtest path. */
  waystoneLiveAddress: (request: WalletWaystoneLiveAddressRequest) => Promise<WalletWaystoneLiveAddress>;
  /** Asks wallet-api's regtest faucet for coins to the registered address; answers the queued request. */
  waystoneLiveFaucet: () => Promise<WalletWaystoneLiveFaucet>;
  /** The live Waystone regtest account: address, coins, faucet budget, payments, node state. */
  waystoneLiveAccount: () => Promise<WalletWaystoneLiveAccount>;
  /** Prepares a live Waystone regtest payment; the device checks and signs it. */
  waystoneLivePrepare: (request: WalletWaystoneLivePrepareRequest) => Promise<WalletWaystoneLivePrepare>;
  /** Submits the signed transaction of a live Waystone regtest prepare. */
  waystoneLiveSubmit: (request: WalletWaystoneLiveSubmitRequest) => Promise<WalletWaystoneLiveSubmit>;
  /** The link of the DFX account for the merged history (switch `dfxHistory`). */
  getDfxLink: () => Promise<WalletDfxLink>;
  /** Hands over the read-only history credential the DFX login obtained; wallet-api seals it for its sync service. */
  saveDfxLink: (request: WalletDfxLinkRequest) => Promise<WalletDfxLink>;
  deleteDfxLink: () => Promise<void>;
  /** The merged DFX and chain history, newest first (`GET wallet/history`). */
  getHistory: (query?: WalletHistoryQuery) => Promise<WalletHistoryPage>;
  getHistoryEntry: (id: string) => Promise<WalletHistoryEntryDetail>;
  /** The PDF receipt of a history entry (switch `businessReceipts`); `data` is the PDF. */
  getHistoryReceipt: (id: string, query: WalletHistoryReceiptQuery) => Promise<CustomFile>;
  /** The CoinTracking CSV of the merged history (switch `businessReceipts`); `data` is the CSV. */
  getCoinTrackingExport: (query: WalletCoinTrackingQuery) => Promise<CustomFile>;
  /** EUR and CHF balances of the linked DFX account (`GET wallet/fiat`, switch `fiatBalances`). */
  getFiatBalances: () => Promise<WalletFiatBalances>;
  /** DFX Ultra (switch `ultra`): registers the public 2-of-3 descriptor. */
  registerUltraDescriptor: (
    blockchain: WalletBitcoinBlockchain,
    request: WalletUltraDescriptorRequest,
  ) => Promise<WalletUltraDescriptorResponse>;
  /** The message the keys of a key set sign to bind it to the account; 429 `ProofRateLimited`. */
  getUltraDescriptorChallenge: (
    blockchain: WalletBitcoinBlockchain,
    request: WalletUltraDescriptorChallengeRequest,
  ) => Promise<WalletUltraDescriptorChallenge>;
  /** Removes a key set from the account; 409 `WalletPaymentPending` while a payment of it is prepared or queued. */
  deleteUltraDescriptor: (
    blockchain: WalletBitcoinBlockchain,
    request: WalletUltraDescriptorDeleteRequest,
  ) => Promise<void>;
  getUltraAccount: (
    blockchain: WalletBitcoinBlockchain,
    request?: WalletUltraAccountRequest,
  ) => Promise<WalletUltraAccount>;
  /** An unsigned PSBT with the derivations of all three keys; the hardware devices sign it. */
  prepareUltraSend: (
    blockchain: WalletBitcoinBlockchain,
    request: WalletUltraPrepareRequest,
  ) => Promise<WalletUltraPrepare>;
  combineUltraSignatures: (
    blockchain: WalletBitcoinBlockchain,
    request: WalletUltraCombineRequest,
  ) => Promise<WalletUltraCombineResponse>;
  submitUltraSend: (
    blockchain: WalletBitcoinBlockchain,
    request: WalletUltraSubmitRequest,
  ) => Promise<WalletBitcoinSubmitResponse>;
  /**
   * The wallet's own Lightning address as wallet-api keeps it (`GET wallet/spark/lightning-address`, switch
   * `lightningAddress`). Show a `registered` address only when it equals the device's own derivation:
   * `SparkDeviceSession.lightningAddress` of `@dfx.swiss/wallet` reads and checks it.
   */
  getSparkLightningAddress: () => Promise<WalletSparkLightningAddress>;
  /**
   * What the text of a QR code, a paste or a manual entry is and which family pays it (`POST wallet/destination`,
   * switch `destinationCheck`). The app sends the text as it is; `normalized` of the answer is what the send routes
   * take. Refusals such as `DestinationUnrecognized` carry `userMessage` and `retryable` (`walletApiRefusal`).
   */
  checkDestination: (request: WalletDestinationRequest) => Promise<WalletDestination>;
  /**
   * Sends a Spark send the device has not signed back to be prepared again (`POST wallet/spark/send/:id/renew`). A
   * screen normally renews through `useSparkWallet`, which also checks and confirms the new package.
   */
  renewSparkSend: (id: string) => Promise<WalletSparkSend>;
  /**
   * The LNURL lookups of scan to pay (`POST wallet/lnurl/lookups`, `GET …/:id`, `POST …/:id/renew`; switch
   * `walletLookups.lnurl` of wallet-api, 403 `LookupDisabled` while it is off). A screen pays a resolved lookup through
   * `useSparkWallet` with `lookupId`; the device checks its invoice itself before it signs.
   */
  createLnurlLookup: (request: WalletLnurlCreateLookupRequest) => Promise<WalletLnurlLookup>;
  getLnurlLookup: (id: string, waitSeconds?: number) => Promise<WalletLnurlLookup>;
  renewLnurlLookup: (id: string) => Promise<WalletLnurlLookup>;
  /**
   * The payments of an OpenCryptoPay link (`/wallet/open-crypto-pay/payments`, switch `openCryptoPay`): starts one of a
   * scanned link, reads it (`waitSeconds` waits for a change), renews its quote, chooses its method.
   */
  createOpenCryptoPayPayment: (request: WalletOpenCryptoPayCreateRequest) => Promise<WalletOpenCryptoPayPayment>;
  getOpenCryptoPayPayment: (id: string, waitSeconds?: number) => Promise<WalletOpenCryptoPayPayment>;
  renewOpenCryptoPayPayment: (id: string) => Promise<WalletOpenCryptoPayPayment>;
  selectOpenCryptoPayMethod: (
    id: string,
    request: WalletOpenCryptoPaySelectRequest,
  ) => Promise<WalletOpenCryptoPayPayment>;
  /**
   * The Bitcoin transaction of such a payment and the one that takes its coins back. Verify and sign them with
   * `@dfx.swiss/wallet` (`BitcoinSend` over `openCryptoPaySendApi` or `openCryptoPayRecoveryApi` does both and submits).
   */
  prepareOpenCryptoPayPayment: (
    id: string,
    request: WalletOpenCryptoPayPrepareRequest,
  ) => Promise<WalletOpenCryptoPayPrepare>;
  submitOpenCryptoPayPayment: (
    id: string,
    request: WalletOpenCryptoPaySubmitRequest,
  ) => Promise<WalletOpenCryptoPaySubmitResponse>;
  prepareOpenCryptoPayRecovery: (
    id: string,
    request: WalletOpenCryptoPayRecoverRequest,
  ) => Promise<WalletOpenCryptoPayRecoverPrepare>;
  submitOpenCryptoPayRecovery: (
    id: string,
    request: WalletOpenCryptoPaySubmitRequest,
  ) => Promise<WalletOpenCryptoPaySubmitResponse>;
}

/**
 * wallet-api calls with the wallet session `sessionToken` (from the passkey login), never with the DFX customer
 * session: without a wallet token the session routes go out without one and answer 401 `SessionRequired`. A 401
 * neither clears the customer session nor retries.
 */
export function useWalletApi(sessionToken?: string): WalletApiInterface {
  const { call } = useApi();

  const publicCall = useCallback(
    <T>(config: Omit<CallConfig, 'token' | 'skipAuthHandling'>) =>
      call<T>({ ...config, token: false, skipAuthHandling: true }),
    [call],
  );

  const sessionCall = useCallback(
    <T>(config: Omit<CallConfig, 'token' | 'skipAuthHandling'>) =>
      call<T>({ ...config, token: sessionToken || false, skipAuthHandling: true }),
    [call, sessionToken],
  );

  const getConfig = useCallback(
    () => publicCall<WalletConfig>({ url: WalletApiUrl.config, method: 'GET' }),
    [publicCall],
  );

  const getPrices = useCallback(
    () => publicCall<WalletApiPrices>({ url: WalletApiUrl.prices, method: 'GET' }),
    [publicCall],
  );

  const getBtcPriceHistory = useCallback(
    (currency: WalletFiatCurrency, period: WalletHistoryPeriod) =>
      publicCall<WalletBtcPricePoint[]>({ url: WalletApiUrl.btcPriceHistory(currency, period), method: 'GET' }),
    [publicCall],
  );

  const getBtcValue = useCallback(
    (sats: number | bigint | string, currency: WalletFiatCurrency, blockchain?: WalletBitcoinBlockchain) =>
      publicCall<WalletBtcValue>({ url: WalletApiUrl.btcValue(String(sats), currency, blockchain), method: 'GET' }),
    [publicCall],
  );

  // Async, so that a refused asset key (`walletSegment`) rejects instead of throwing while a screen renders.
  const getAssetPrice = useCallback(
    async (asset: string) => publicCall<WalletAssetPrice>({ url: WalletApiUrl.assetPrice(asset), method: 'GET' }),
    [publicCall],
  );

  const getAssetPriceHistory = useCallback(
    async (asset: string, currency: WalletFiatCurrency, period: WalletHistoryPeriod) =>
      publicCall<WalletAssetPriceHistory>({
        url: WalletApiUrl.assetPriceHistory(asset, currency, period),
        method: 'GET',
      }),
    [publicCall],
  );

  const getAssetPosition = useCallback(
    async (asset: string, currency: WalletFiatCurrency, period: WalletHistoryPeriod) =>
      sessionCall<WalletAssetPosition>({ url: WalletApiUrl.assetPosition(asset, currency, period), method: 'GET' }),
    [sessionCall],
  );

  const getCredentials = useCallback(
    () => sessionCall<WalletCredential[]>({ url: WalletApiUrl.credentials, method: 'GET' }),
    [sessionCall],
  );

  const logout = useCallback(() => sessionCall<void>({ url: WalletApiUrl.logout, method: 'POST' }), [sessionCall]);

  const getSessionReloadSecret = useCallback(
    () => sessionCall<WalletSessionReloadSecret>({ url: WalletApiUrl.sessionReloadSecret, method: 'POST' }),
    [sessionCall],
  );

  const getAddresses = useCallback(
    () => sessionCall<WalletAddress[]>({ url: WalletApiUrl.addresses, method: 'GET' }),
    [sessionCall],
  );

  const upsertAddress = useCallback(
    (request: WalletUpsertAddressRequest) =>
      sessionCall<WalletAddress>({ url: WalletApiUrl.addresses, method: 'PUT', data: request }),
    [sessionCall],
  );

  const getBitcoinAccount = useCallback(
    (blockchain: WalletBitcoinBlockchain, request: WalletBitcoinAccountRequest) =>
      sessionCall<WalletBitcoinAccount>({
        url: WalletApiUrl.bitcoinAccount(blockchain),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const getBitcoinBalanceHistory = useCallback(
    (blockchain: WalletBitcoinBlockchain, request: WalletBitcoinBalanceHistoryRequest) =>
      sessionCall<WalletBitcoinBalanceHistory>({
        url: WalletApiUrl.bitcoinBalanceHistory(blockchain),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const getBitcoinFees = useCallback(
    (blockchain: WalletBitcoinBlockchain) =>
      sessionCall<WalletBitcoinFees>({ url: WalletApiUrl.bitcoinFees(blockchain), method: 'GET' }),
    [sessionCall],
  );

  const prepareBitcoinSend = useCallback(
    (blockchain: WalletBitcoinBlockchain, request: WalletBitcoinPrepareRequest | WalletBitcoinDevicePrepareRequest) =>
      sessionCall<WalletBitcoinPrepare>({
        url: WalletApiUrl.bitcoinPrepare(blockchain),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const submitBitcoinSend = useCallback(
    (blockchain: WalletBitcoinBlockchain, request: WalletBitcoinSubmitRequest) =>
      sessionCall<WalletBitcoinSubmitResponse>({
        url: WalletApiUrl.bitcoinSubmit(blockchain),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const cancelBitcoinSend = useCallback(
    (blockchain: WalletBitcoinBlockchain, prepareId: string) =>
      sessionCall<void>({ url: WalletApiUrl.bitcoinCancelPrepare(blockchain, prepareId), method: 'POST' }),
    [sessionCall],
  );

  const checkBitcoinSend = useCallback(
    (blockchain: WalletBitcoinBlockchain, prepareId: string) =>
      sessionCall<void>({ url: WalletApiUrl.bitcoinCheckPrepare(blockchain, prepareId), method: 'POST' }),
    [sessionCall],
  );

  const beginBitcoinConfirmation = useCallback(
    (blockchain: WalletBitcoinBlockchain, prepareId: string) =>
      sessionCall<WalletTransactionConfirmationBeginResponse>({
        url: WalletApiUrl.bitcoinConfirmBegin(blockchain, prepareId),
        method: 'POST',
      }),
    [sessionCall],
  );

  const prepareBitcoinCancel = useCallback(
    (blockchain: WalletBitcoinBlockchain, txid: string) =>
      sessionCall<WalletBitcoinCancelPrepare>({
        url: WalletApiUrl.bitcoinPrepareCancel(blockchain, txid),
        method: 'POST',
      }),
    [sessionCall],
  );

  const prepareBitcoinSpeedUp = useCallback(
    (blockchain: WalletBitcoinBlockchain, txid: string, request: WalletBitcoinSpeedUpRequest) =>
      sessionCall<WalletBitcoinSpeedUpPrepare>({
        url: WalletApiUrl.bitcoinPrepareSpeedUp(blockchain, txid),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const prepareBitcoinChildPaysForParent = useCallback(
    (blockchain: WalletBitcoinBlockchain, txid: string, request: WalletBitcoinChildPaysForParentRequest) =>
      sessionCall<WalletBitcoinChildPaysForParentPrepare>({
        url: WalletApiUrl.bitcoinPrepareChildPaysForParent(blockchain, txid),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const registerBitcoinDescriptor = useCallback(
    (blockchain: WalletBitcoinBlockchain, request: WalletBitcoinDescriptorRequest) =>
      sessionCall<WalletBitcoinDescriptorResponse>({
        url: WalletApiUrl.bitcoinDescriptor(blockchain),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  // Async, like every EVM function below: whatever building the URL throws (a refused path segment of
  // `walletSegment`, an amount whose conversion to text throws) rejects instead of throwing while a screen renders,
  // as the methods of `WalletApi` do.
  const getAssetValue = useCallback(
    async (assetId: string, amount: bigint | string, currency: WalletFiatCurrency) =>
      publicCall<WalletAssetValue>({ url: WalletApiUrl.assetValue(assetId, String(amount), currency), method: 'GET' }),
    [publicCall],
  );

  const getEvmAccount = useCallback(
    async (network: WalletEvmNetworkId) =>
      sessionCall<WalletEvmAccount>({ url: WalletApiUrl.evmAccount(network), method: 'GET' }),
    [sessionCall],
  );

  const getEvmTransactions = useCallback(
    async (network: WalletEvmNetworkId, query?: WalletEvmTransactionsQuery) =>
      sessionCall<WalletEvmTransactionPage>({ url: WalletApiUrl.evmTransactions(network, query), method: 'GET' }),
    [sessionCall],
  );

  const getEvmFees = useCallback(
    async (network: WalletEvmNetworkId) =>
      sessionCall<WalletEvmFees>({ url: WalletApiUrl.evmFees(network), method: 'GET' }),
    [sessionCall],
  );

  const prepareEvmSend = useCallback(
    async (network: WalletEvmNetworkId, request: WalletEvmPrepareRequest) =>
      sessionCall<WalletEvmPayment>({ url: WalletApiUrl.evmPrepare(network), method: 'POST', data: request }),
    [sessionCall],
  );

  const getEvmPayment = useCallback(
    async (network: WalletEvmNetworkId, prepareId: string) =>
      sessionCall<WalletEvmPayment>({ url: WalletApiUrl.evmPayment(network, prepareId), method: 'GET' }),
    [sessionCall],
  );

  const cancelEvmSend = useCallback(
    async (network: WalletEvmNetworkId, prepareId: string) =>
      sessionCall<void>({ url: WalletApiUrl.evmCancelPrepare(network, prepareId), method: 'POST' }),
    [sessionCall],
  );

  const beginEvmConfirmation = useCallback(
    async (network: WalletEvmNetworkId, prepareId: string) =>
      sessionCall<WalletEvmConfirmationBeginResponse>({
        url: WalletApiUrl.evmConfirmBegin(network, prepareId),
        method: 'POST',
      }),
    [sessionCall],
  );

  const submitEvmSend = useCallback(
    async (network: WalletEvmNetworkId, request: WalletEvmSubmitRequest) =>
      sessionCall<WalletEvmPayment>({ url: WalletApiUrl.evmSubmit(network), method: 'POST', data: request }),
    [sessionCall],
  );

  const prepareEvmSpeedUp = useCallback(
    async (network: WalletEvmNetworkId, prepareId: string, request: WalletEvmSpeedUpRequest) =>
      sessionCall<WalletEvmPayment>({
        url: WalletApiUrl.evmPrepareSpeedUp(network, prepareId),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const prepareEvmCancel = useCallback(
    async (network: WalletEvmNetworkId, prepareId: string) =>
      sessionCall<WalletEvmPayment>({ url: WalletApiUrl.evmPrepareCancel(network, prepareId), method: 'POST' }),
    [sessionCall],
  );

  const getImportedSeeds = useCallback(
    () => sessionCall<WalletImportedSeedList>({ url: WalletApiUrl.importedSeeds, method: 'GET' }),
    [sessionCall],
  );

  const createImportedSeed = useCallback(
    (request: WalletImportedSeedRequest) =>
      sessionCall<WalletImportedSeed>({ url: WalletApiUrl.importedSeeds, method: 'POST', data: request }),
    [sessionCall],
  );

  const addImportedSeedSlot = useCallback(
    (id: string, slot: WalletSlotRequest) =>
      sessionCall<WalletEncryptedSlot>({ url: WalletApiUrl.importedSeedSlots(id), method: 'POST', data: slot }),
    [sessionCall],
  );

  const deleteImportedSeed = useCallback(
    (id: string) => sessionCall<void>({ url: WalletApiUrl.importedSeedDelete(id), method: 'POST' }),
    [sessionCall],
  );

  const deleteImportedSeedSlot = useCallback(
    (id: string, slotId: string) =>
      sessionCall<void>({ url: WalletApiUrl.importedSeedSlotDelete(id, slotId), method: 'POST' }),
    [sessionCall],
  );

  const getAssets = useCallback(
    () => publicCall<WalletAssetRegistry>({ url: WalletApiUrl.assets, method: 'GET' }),
    [publicCall],
  );

  const getSwapAssets = useCallback(
    async () =>
      knownWalletSwapAssets(await publicCall<WalletSwapAssets>({ url: WalletApiUrl.swapAssets, method: 'GET' })),
    [publicCall],
  );

  const getPortfolio = useCallback(
    (currency: WalletFiatCurrency) =>
      sessionCall<WalletPortfolio>({
        url: `${WalletApiUrl.portfolio}?currency=${encodeURIComponent(currency)}`,
        method: 'GET',
      }),
    [sessionCall],
  );

  const getPortfolioHistory = useCallback(
    (currency: WalletFiatCurrency, period: WalletHistoryPeriod) =>
      sessionCall<WalletPortfolioHistory>({
        url: `${WalletApiUrl.portfolioHistory}?currency=${encodeURIComponent(currency)}&period=${encodeURIComponent(period)}`,
        method: 'GET',
      }),
    [sessionCall],
  );

  const getBitcoinTransactionReceipt = useCallback(
    (blockchain: WalletBitcoinBlockchain, txid: string, query: WalletReceiptQuery) =>
      sessionCall<CustomFile>({
        url: `${WalletApiUrl.bitcoinTransactionReceipt(blockchain, txid)}${walletReceiptQuery(query)}`,
        method: 'GET',
        responseType: ResponseType.BLOB,
      }),
    [sessionCall],
  );

  const getWalletSeed = useCallback(
    () => sessionCall<WalletSeedState>({ url: WalletApiUrl.seed, method: 'GET' }),
    [sessionCall],
  );

  const storeWalletSeed = useCallback(
    (request: WalletSeedRequest) =>
      sessionCall<WalletEncryptedSecret>({ url: WalletApiUrl.seed, method: 'POST', data: request }),
    [sessionCall],
  );

  const beginSeedPasswordChange = useCallback(
    () => sessionCall<WalletSeedPasswordBeginResponse>({ url: WalletApiUrl.seedPasswordBegin, method: 'POST' }),
    [sessionCall],
  );

  const changeSeedPassword = useCallback(
    (request: WalletSeedPasswordRequest) =>
      sessionCall<WalletSeedPasswordResponse>({ url: WalletApiUrl.seedPassword, method: 'POST', data: request }),
    [sessionCall],
  );

  const emailChangePassword = useCallback(
    (request: WalletEmailPasswordRequest) =>
      sessionCall<WalletEmailPasswordResponse>({ url: WalletApiUrl.emailPassword, method: 'POST', data: request }),
    [sessionCall],
  );

  const getWallets = useCallback(
    (query: WalletListQuery = {}) =>
      sessionCall<WalletList>({
        url: `${WalletApiUrl.wallets}${walletQuery({ kind: query.kind, blockchain: query.blockchain })}`,
        method: 'GET',
      }),
    [sessionCall],
  );

  const createAddressWallet = useCallback(
    (request: WalletAddressWalletRequest) =>
      sessionCall<WalletListEntry>({ url: WalletApiUrl.walletsAddresses, method: 'POST', data: request }),
    [sessionCall],
  );

  const createXpubWallet = useCallback(
    (request: WalletXpubWalletRequest) =>
      sessionCall<WalletListEntry>({ url: WalletApiUrl.walletsXpub, method: 'POST', data: request }),
    [sessionCall],
  );

  const createDescriptorWallet = useCallback(
    (request: WalletDescriptorWalletRequest) =>
      sessionCall<WalletListEntry>({ url: WalletApiUrl.walletsDescriptor, method: 'POST', data: request }),
    [sessionCall],
  );

  const xpubCandidates = useCallback(
    (request: WalletXpubCandidatesRequest) =>
      sessionCall<WalletXpubCandidates>({ url: WalletApiUrl.walletsXpubCandidates, method: 'POST', data: request }),
    [sessionCall],
  );

  const createPrivateKeyWallet = useCallback(
    (request: WalletPrivateKeyWalletRequest) =>
      sessionCall<WalletListEntry>({ url: WalletApiUrl.walletsPrivateKey, method: 'POST', data: request }),
    [sessionCall],
  );

  const addWalletSlot = useCallback(
    (id: string, slot: WalletSlotRequest) =>
      sessionCall<WalletEncryptedSlot>({ url: WalletApiUrl.walletSlots(id), method: 'POST', data: slot }),
    [sessionCall],
  );

  const deleteWalletSlot = useCallback(
    (id: string, slotId: string) =>
      sessionCall<void>({ url: WalletApiUrl.walletSlotDelete(id, slotId), method: 'POST' }),
    [sessionCall],
  );

  const deleteWallet = useCallback(
    (id: string) => sessionCall<void>({ url: WalletApiUrl.walletDelete(id), method: 'POST' }),
    [sessionCall],
  );

  const renameWallet = useCallback(
    (id: string, request: WalletNameRequest) =>
      sessionCall<WalletListEntry>({ url: WalletApiUrl.walletName(id), method: 'POST', data: request }),
    [sessionCall],
  );

  const getWalletDeviceChallenge = useCallback(
    (id: string) => sessionCall<WalletDeviceChallenge>({ url: WalletApiUrl.walletDeviceChallenge(id), method: 'POST' }),
    [sessionCall],
  );

  const bindWalletDevice = useCallback(
    (id: string, request: WalletDeviceProofRequest) =>
      sessionCall<WalletListEntry>({ url: WalletApiUrl.walletDevice(id), method: 'POST', data: request }),
    [sessionCall],
  );

  const getWalletSettings = useCallback(
    async () =>
      normalizeWalletSettings(await sessionCall<WalletSettings>({ url: WalletApiUrl.settings, method: 'GET' })),
    [sessionCall],
  );

  const saveWalletSettings = useCallback(
    async (update: WalletSettingsUpdate) => {
      const data = walletSettingsBody(update);
      return normalizeWalletSettings(
        await sessionCall<WalletSettings>({ url: WalletApiUrl.settings, method: 'POST', data }),
      );
    },
    [sessionCall],
  );

  const waystoneRegtestPrepare = useCallback(
    (request: WalletWaystonePrepareRequest) =>
      sessionCall<WalletWaystonePrepare>({ url: WalletApiUrl.waystoneRegtestPrepare, method: 'POST', data: request }),
    [sessionCall],
  );

  const waystoneRegtestVerify = useCallback(
    (request: WalletWaystoneVerifyRequest) =>
      sessionCall<WalletWaystoneVerify>({ url: WalletApiUrl.waystoneRegtestVerify, method: 'POST', data: request }),
    [sessionCall],
  );

  const waystoneLiveAddress = useCallback(
    (request: WalletWaystoneLiveAddressRequest) =>
      sessionCall<WalletWaystoneLiveAddress>({ url: WalletApiUrl.waystoneLiveAddress, method: 'POST', data: request }),
    [sessionCall],
  );

  const waystoneLiveFaucet = useCallback(
    () => sessionCall<WalletWaystoneLiveFaucet>({ url: WalletApiUrl.waystoneLiveFaucet, method: 'POST' }),
    [sessionCall],
  );

  const waystoneLiveAccount = useCallback(
    () => sessionCall<WalletWaystoneLiveAccount>({ url: WalletApiUrl.waystoneLiveAccount, method: 'GET' }),
    [sessionCall],
  );

  const waystoneLivePrepare = useCallback(
    (request: WalletWaystoneLivePrepareRequest) =>
      sessionCall<WalletWaystoneLivePrepare>({ url: WalletApiUrl.waystoneLivePrepare, method: 'POST', data: request }),
    [sessionCall],
  );

  const waystoneLiveSubmit = useCallback(
    (request: WalletWaystoneLiveSubmitRequest) =>
      sessionCall<WalletWaystoneLiveSubmit>({ url: WalletApiUrl.waystoneLiveSubmit, method: 'POST', data: request }),
    [sessionCall],
  );

  const getDfxLink = useCallback(
    () => sessionCall<WalletDfxLink>({ url: WalletApiUrl.dfxLink, method: 'GET' }),
    [sessionCall],
  );

  const saveDfxLink = useCallback(
    (request: WalletDfxLinkRequest) =>
      sessionCall<WalletDfxLink>({ url: WalletApiUrl.dfxLink, method: 'PUT', data: request }),
    [sessionCall],
  );

  const deleteDfxLink = useCallback(
    () => sessionCall<void>({ url: WalletApiUrl.dfxLinkDelete, method: 'POST' }),
    [sessionCall],
  );

  const getHistory = useCallback(
    (query: WalletHistoryQuery = {}) =>
      sessionCall<WalletHistoryPage>({
        url: `${WalletApiUrl.history}${walletQuery({ limit: query.limit, cursor: query.cursor })}`,
        method: 'GET',
      }),
    [sessionCall],
  );

  const getHistoryEntry = useCallback(
    (id: string) => sessionCall<WalletHistoryEntryDetail>({ url: WalletApiUrl.historyEntry(id), method: 'GET' }),
    [sessionCall],
  );

  const getHistoryReceipt = useCallback(
    (id: string, query: WalletHistoryReceiptQuery) =>
      sessionCall<CustomFile>({
        url: `${WalletApiUrl.historyReceipt(id)}${walletQuery({ currency: query.currency, language: query.language })}`,
        method: 'GET',
        responseType: ResponseType.BLOB,
      }),
    [sessionCall],
  );

  const getCoinTrackingExport = useCallback(
    (query: WalletCoinTrackingQuery) =>
      sessionCall<CustomFile>({
        url: `${WalletApiUrl.historyCoinTracking}${walletQuery({ scope: query.scope })}`,
        method: 'GET',
        responseType: ResponseType.BLOB,
      }),
    [sessionCall],
  );

  const getFiatBalances = useCallback(
    () => sessionCall<WalletFiatBalances>({ url: WalletApiUrl.fiat, method: 'GET' }),
    [sessionCall],
  );

  const registerUltraDescriptor = useCallback(
    (blockchain: WalletBitcoinBlockchain, request: WalletUltraDescriptorRequest) =>
      sessionCall<WalletUltraDescriptorResponse>({
        url: WalletApiUrl.ultraDescriptor(blockchain),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const getUltraDescriptorChallenge = useCallback(
    (blockchain: WalletBitcoinBlockchain, request: WalletUltraDescriptorChallengeRequest) =>
      sessionCall<WalletUltraDescriptorChallenge>({
        url: WalletApiUrl.ultraDescriptorChallenge(blockchain),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const deleteUltraDescriptor = useCallback(
    (blockchain: WalletBitcoinBlockchain, request: WalletUltraDescriptorDeleteRequest) =>
      sessionCall<void>({ url: WalletApiUrl.ultraDescriptorDelete(blockchain), method: 'POST', data: request }),
    [sessionCall],
  );

  const getUltraAccount = useCallback(
    (blockchain: WalletBitcoinBlockchain, request: WalletUltraAccountRequest = {}) =>
      sessionCall<WalletUltraAccount>({ url: WalletApiUrl.ultraAccount(blockchain), method: 'POST', data: request }),
    [sessionCall],
  );

  const prepareUltraSend = useCallback(
    (blockchain: WalletBitcoinBlockchain, request: WalletUltraPrepareRequest) =>
      sessionCall<WalletUltraPrepare>({ url: WalletApiUrl.ultraPrepare(blockchain), method: 'POST', data: request }),
    [sessionCall],
  );

  const combineUltraSignatures = useCallback(
    (blockchain: WalletBitcoinBlockchain, request: WalletUltraCombineRequest) =>
      sessionCall<WalletUltraCombineResponse>({
        url: WalletApiUrl.ultraCombine(blockchain),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const submitUltraSend = useCallback(
    (blockchain: WalletBitcoinBlockchain, request: WalletUltraSubmitRequest) =>
      sessionCall<WalletBitcoinSubmitResponse>({
        url: WalletApiUrl.ultraSubmit(blockchain),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const checkDestination = useCallback(
    (request: WalletDestinationRequest) =>
      sessionCall<WalletDestination>({ url: WalletApiUrl.destination, method: 'POST', data: request }),
    [sessionCall],
  );

  const renewSparkSend = useCallback(
    (id: string) => sessionCall<WalletSparkSend>({ url: WalletApiUrl.sparkSendRenew(id), method: 'POST' }),
    [sessionCall],
  );

  const createLnurlLookup = useCallback(
    (request: WalletLnurlCreateLookupRequest) =>
      sessionCall<WalletLnurlLookup>({ url: WalletApiUrl.lnurlLookups, method: 'POST', data: request }),
    [sessionCall],
  );

  const getLnurlLookup = useCallback(
    (id: string, waitSeconds?: number) =>
      sessionCall<WalletLnurlLookup>({ url: WalletApiUrl.lnurlLookup(id, waitSeconds), method: 'GET' }),
    [sessionCall],
  );

  const renewLnurlLookup = useCallback(
    (id: string) => sessionCall<WalletLnurlLookup>({ url: WalletApiUrl.lnurlLookupRenew(id), method: 'POST' }),
    [sessionCall],
  );

  const createOpenCryptoPayPayment = useCallback(
    (request: WalletOpenCryptoPayCreateRequest) =>
      sessionCall<WalletOpenCryptoPayPayment>({
        url: WalletApiUrl.openCryptoPayPayments,
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const getOpenCryptoPayPayment = useCallback(
    (id: string, waitSeconds?: number) =>
      sessionCall<WalletOpenCryptoPayPayment>({
        url: WalletApiUrl.openCryptoPayPayment(id, waitSeconds),
        method: 'GET',
      }),
    [sessionCall],
  );

  const renewOpenCryptoPayPayment = useCallback(
    (id: string) =>
      sessionCall<WalletOpenCryptoPayPayment>({ url: WalletApiUrl.openCryptoPayRenew(id), method: 'POST' }),
    [sessionCall],
  );

  const selectOpenCryptoPayMethod = useCallback(
    (id: string, request: WalletOpenCryptoPaySelectRequest) =>
      sessionCall<WalletOpenCryptoPayPayment>({
        url: WalletApiUrl.openCryptoPaySelect(id),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const prepareOpenCryptoPayPayment = useCallback(
    (id: string, request: WalletOpenCryptoPayPrepareRequest) =>
      sessionCall<WalletOpenCryptoPayPrepare>({
        url: WalletApiUrl.openCryptoPayPrepare(id),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const submitOpenCryptoPayPayment = useCallback(
    (id: string, request: WalletOpenCryptoPaySubmitRequest) =>
      sessionCall<WalletOpenCryptoPaySubmitResponse>({
        url: WalletApiUrl.openCryptoPaySubmit(id),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const prepareOpenCryptoPayRecovery = useCallback(
    (id: string, request: WalletOpenCryptoPayRecoverRequest) =>
      sessionCall<WalletOpenCryptoPayRecoverPrepare>({
        url: WalletApiUrl.openCryptoPayRecoverPrepare(id),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const submitOpenCryptoPayRecovery = useCallback(
    (id: string, request: WalletOpenCryptoPaySubmitRequest) =>
      sessionCall<WalletOpenCryptoPaySubmitResponse>({
        url: WalletApiUrl.openCryptoPayRecoverSubmit(id),
        method: 'POST',
        data: request,
      }),
    [sessionCall],
  );

  const getSparkLightningAddress = useCallback(
    () => sessionCall<WalletSparkLightningAddress>({ url: WalletApiUrl.sparkLightningAddress, method: 'GET' }),
    [sessionCall],
  );

  return useMemo(
    () => ({
      renameWallet,
      getWalletDeviceChallenge,
      bindWalletDevice,
      getWalletSettings,
      saveWalletSettings,
      waystoneRegtestPrepare,
      waystoneRegtestVerify,
      waystoneLiveAddress,
      waystoneLiveFaucet,
      waystoneLiveAccount,
      waystoneLivePrepare,
      waystoneLiveSubmit,
      checkDestination,
      renewSparkSend,
      createLnurlLookup,
      getLnurlLookup,
      renewLnurlLookup,
      createOpenCryptoPayPayment,
      getOpenCryptoPayPayment,
      renewOpenCryptoPayPayment,
      selectOpenCryptoPayMethod,
      prepareOpenCryptoPayPayment,
      submitOpenCryptoPayPayment,
      prepareOpenCryptoPayRecovery,
      submitOpenCryptoPayRecovery,
      getDfxLink,
      saveDfxLink,
      deleteDfxLink,
      getHistory,
      getHistoryEntry,
      getHistoryReceipt,
      getCoinTrackingExport,
      getFiatBalances,
      registerUltraDescriptor,
      getUltraDescriptorChallenge,
      deleteUltraDescriptor,
      getUltraAccount,
      prepareUltraSend,
      combineUltraSignatures,
      submitUltraSend,
      getSparkLightningAddress,
      getAssets,
      getSwapAssets,
      getPortfolio,
      getPortfolioHistory,
      getBitcoinTransactionReceipt,
      getWalletSeed,
      storeWalletSeed,
      beginSeedPasswordChange,
      changeSeedPassword,
      emailChangePassword,
      getWallets,
      createAddressWallet,
      createXpubWallet,
      createDescriptorWallet,
      xpubCandidates,
      createPrivateKeyWallet,
      addWalletSlot,
      deleteWalletSlot,
      deleteWallet,
      getConfig,
      getPrices,
      getBtcPriceHistory,
      getBtcValue,
      getAssetPrice,
      getAssetPriceHistory,
      getAssetPosition,
      getCredentials,
      logout,
      getSessionReloadSecret,
      getAddresses,
      upsertAddress,
      getBitcoinAccount,
      getBitcoinBalanceHistory,
      getBitcoinFees,
      prepareBitcoinSend,
      submitBitcoinSend,
      cancelBitcoinSend,
      checkBitcoinSend,
      beginBitcoinConfirmation,
      prepareBitcoinCancel,
      prepareBitcoinSpeedUp,
      prepareBitcoinChildPaysForParent,
      registerBitcoinDescriptor,
      getAssetValue,
      getEvmAccount,
      getEvmTransactions,
      getEvmFees,
      prepareEvmSend,
      getEvmPayment,
      cancelEvmSend,
      beginEvmConfirmation,
      submitEvmSend,
      prepareEvmSpeedUp,
      prepareEvmCancel,
      getImportedSeeds,
      createImportedSeed,
      addImportedSeedSlot,
      deleteImportedSeed,
      deleteImportedSeedSlot,
    }),
    [
      renameWallet,
      getWalletDeviceChallenge,
      bindWalletDevice,
      getWalletSettings,
      saveWalletSettings,
      waystoneRegtestPrepare,
      waystoneRegtestVerify,
      waystoneLiveAddress,
      waystoneLiveFaucet,
      waystoneLiveAccount,
      waystoneLivePrepare,
      waystoneLiveSubmit,
      checkDestination,
      renewSparkSend,
      createLnurlLookup,
      getLnurlLookup,
      renewLnurlLookup,
      createOpenCryptoPayPayment,
      getOpenCryptoPayPayment,
      renewOpenCryptoPayPayment,
      selectOpenCryptoPayMethod,
      prepareOpenCryptoPayPayment,
      submitOpenCryptoPayPayment,
      prepareOpenCryptoPayRecovery,
      submitOpenCryptoPayRecovery,
      getDfxLink,
      saveDfxLink,
      deleteDfxLink,
      getHistory,
      getHistoryEntry,
      getHistoryReceipt,
      getCoinTrackingExport,
      getFiatBalances,
      registerUltraDescriptor,
      getUltraDescriptorChallenge,
      deleteUltraDescriptor,
      getUltraAccount,
      prepareUltraSend,
      combineUltraSignatures,
      submitUltraSend,
      getSparkLightningAddress,
      getAssets,
      getSwapAssets,
      getPortfolio,
      getPortfolioHistory,
      getBitcoinTransactionReceipt,
      getWalletSeed,
      storeWalletSeed,
      beginSeedPasswordChange,
      changeSeedPassword,
      emailChangePassword,
      getWallets,
      createAddressWallet,
      createXpubWallet,
      createDescriptorWallet,
      xpubCandidates,
      createPrivateKeyWallet,
      addWalletSlot,
      deleteWalletSlot,
      deleteWallet,
      getConfig,
      getPrices,
      getBtcPriceHistory,
      getBtcValue,
      getAssetPrice,
      getAssetPriceHistory,
      getAssetPosition,
      getCredentials,
      logout,
      getSessionReloadSecret,
      getAddresses,
      upsertAddress,
      getBitcoinAccount,
      getBitcoinBalanceHistory,
      getBitcoinFees,
      prepareBitcoinSend,
      submitBitcoinSend,
      cancelBitcoinSend,
      checkBitcoinSend,
      beginBitcoinConfirmation,
      prepareBitcoinCancel,
      prepareBitcoinSpeedUp,
      prepareBitcoinChildPaysForParent,
      registerBitcoinDescriptor,
      getAssetValue,
      getEvmAccount,
      getEvmTransactions,
      getEvmFees,
      prepareEvmSend,
      getEvmPayment,
      cancelEvmSend,
      beginEvmConfirmation,
      submitEvmSend,
      prepareEvmSpeedUp,
      prepareEvmCancel,
      getImportedSeeds,
      createImportedSeed,
      addImportedSeedSlot,
      deleteImportedSeed,
      deleteImportedSeedSlot,
    ],
  );
}
