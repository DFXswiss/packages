import { CustomFile } from '../definitions/file';
import {
  WalletAddress,
  WalletAddressWalletRequest,
  WalletApiUrl,
  WalletAssetPosition,
  WalletAssetPrice,
  WalletAssetPriceHistory,
  WalletAssetRegistry,
  WalletEncryptedSecret,
  WalletEmailLoginRequest,
  WalletEmailPasswordRequest,
  WalletEmailPasswordResponse,
  WalletEmailPreloginRequest,
  WalletEmailPreloginResponse,
  WalletEmailRegisterRequest,
  WalletList,
  WalletListEntry,
  WalletListQuery,
  WalletNameRequest,
  WalletPortfolio,
  WalletPortfolioHistory,
  WalletPrivateKeyWalletRequest,
  WalletReceiptQuery,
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
  WalletAuthenticateBeginResponse,
  WalletAuthenticateFinishRequest,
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
  WalletTransactionConfirmationBeginResponse,
  WalletBtcPricePoint,
  WalletBtcValue,
  WalletConfig,
  WalletCredential,
  WalletDestination,
  WalletDestinationRequest,
  WalletDiagnostic,
  WalletDiagnosticResponse,
  WalletEncryptedSlot,
  WalletAssetValue,
  WalletEvmAccount,
  WalletEvmConfirmationBeginResponse,
  WalletEvmFees,
  WalletEvmNetworkId,
  WalletEvmPayment,
  WalletEvmPrepareRequest,
  WalletEvmRpcRequest,
  WalletEvmSpeedUpRequest,
  WalletEvmSubmitRequest,
  WalletEvmTransactionPage,
  WalletEvmTransactionsQuery,
  WalletFiatCurrency,
  WalletHistoryPeriod,
  WalletImportedSeed,
  WalletImportedSeedList,
  WalletImportedSeedRequest,
  WalletRegisterBeginResponse,
  WalletRegisterFinishRequest,
  WalletRevokeBeginResponse,
  WalletRevokeFinishRequest,
  WalletRevokeFinishResponse,
  WalletSessionReloadSecret,
  WalletSessionResponse,
  WalletSparkAnswerRequest,
  WalletSparkCreateReceiveRequest,
  WalletSparkCreateSendRequest,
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
  WalletSparkIdentityChallenge,
  WalletSparkIdentityChallengeRequest,
  WalletSparkLightningAddress,
  WalletSparkPayments,
  WalletSparkPaymentsQuery,
  WalletSparkReceive,
  WalletSparkRefusalRequest,
  WalletSparkSend,
  WalletSparkSendConfirmRequest,
  WalletSparkSendConfirmationBeginResponse,
  WalletSparkSendQuery,
  WalletSparkSendSignatureRequest,
  WalletSparkSends,
  WalletSparkSendsQuery,
  WalletSparkSignRequests,
  WalletSparkStartSessionRequest,
  WalletSparkState,
  WalletSwapAssets,
  WalletUpsertAddressRequest,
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
} from '../definitions/wallet-api';
import { Utils } from '../utils';
import { DfxHttpClient, RequestConfig, ResponseType } from './DfxHttpClient';

/**
 * Client of DFXswiss/wallet-api (`/v1/wallet/*` on the DFX API host). It keeps its own wallet session token,
 * separate from the DFX customer token of {@link DfxHttpClient}: public calls send no token at all, and
 * session calls send only the wallet token (an explicit `token` argument, else the stored one). The customer
 * token is never sent to wallet-api. No call retries; a 401 is the caller's to handle.
 */
export class WalletApi {
  // Every request method is async: a refused argument (`walletSegment`, `walletEsploraPath`) rejects the returned
  // promise instead of throwing before a promise exists.
  private sessionToken?: string;

  constructor(private readonly http: DfxHttpClient) {}

  /** Stores the wallet session token (from `registerFinish`/`authenticateFinish`); `undefined` clears it. */
  setSessionToken(token: string | undefined): void {
    this.sessionToken = token;
  }

  getSessionToken(): string | undefined {
    return this.sessionToken;
  }

  // --- Passkeys ---------------------------------------------------------------------------------------------

  async registerBegin(): Promise<WalletRegisterBeginResponse> {
    return this.publicCall({ url: WalletApiUrl.registerBegin, method: 'POST' });
  }

  async registerFinish(request: WalletRegisterFinishRequest): Promise<WalletSessionResponse> {
    return this.publicCall({ url: WalletApiUrl.registerFinish, method: 'POST', data: request });
  }

  /** Pins the ceremony to `credentialId` when given; otherwise any discoverable credential of the RP. */
  async authenticateBegin(credentialId?: string): Promise<WalletAuthenticateBeginResponse> {
    return this.publicCall({
      url: WalletApiUrl.authenticateBegin,
      method: 'POST',
      data: credentialId !== undefined ? { credentialId } : {},
    });
  }

  async authenticateFinish(request: WalletAuthenticateFinishRequest): Promise<WalletSessionResponse> {
    return this.publicCall({ url: WalletApiUrl.authenticateFinish, method: 'POST', data: request });
  }

  async revokeBegin(token?: string): Promise<WalletRevokeBeginResponse> {
    return this.sessionCall({ url: WalletApiUrl.revokeBegin, method: 'POST' }, token);
  }

  async revokeFinish(request: WalletRevokeFinishRequest, token?: string): Promise<WalletRevokeFinishResponse> {
    return this.sessionCall({ url: WalletApiUrl.revokeFinish, method: 'POST', data: request }, token);
  }

  async credentials(token?: string): Promise<WalletCredential[]> {
    return this.sessionCall({ url: WalletApiUrl.credentials, method: 'GET' }, token);
  }

  /**
   * Signs out: wallet-api ends the session of the token (204), so it is refused from then on; the account's other
   * sessions stay open. A stored token is not cleared here; call `setSessionToken(undefined)` as well.
   */
  async logout(token?: string): Promise<void> {
    return this.sessionCall({ url: WalletApiUrl.logout, method: 'POST' }, token);
  }

  /**
   * The reload secret of the session (switch `sessionReloadSecret`): the same for the whole session, handed out only
   * while it is live (401 `SessionInvalid` afterwards; 403 `WalletFeatureDisabled` while the switch is off). Keep it
   * in memory only.
   */
  async sessionReloadSecret(token?: string): Promise<WalletSessionReloadSecret> {
    return this.sessionCall({ url: WalletApiUrl.sessionReloadSecret, method: 'POST' }, token);
  }

  // --- Addresses --------------------------------------------------------------------------------------------

  async upsertAddress(request: WalletUpsertAddressRequest, token?: string): Promise<WalletAddress> {
    return this.sessionCall({ url: WalletApiUrl.addresses, method: 'PUT', data: request }, token);
  }

  async addresses(token?: string): Promise<WalletAddress[]> {
    return this.sessionCall({ url: WalletApiUrl.addresses, method: 'GET' }, token);
  }

  // --- Public data ------------------------------------------------------------------------------------------

  /** The families and feature switches the app shows; public. */
  async config(): Promise<WalletConfig> {
    return this.publicCall({ url: WalletApiUrl.config, method: 'GET' });
  }

  async chains<T = unknown>(): Promise<T> {
    return this.publicCall({ url: WalletApiUrl.chains, method: 'GET' });
  }

  async list<T = unknown>(id: string): Promise<T> {
    return this.publicCall({ url: WalletApiUrl.list(id), method: 'GET' });
  }

  async prices<T = unknown>(): Promise<T> {
    return this.publicCall({ url: WalletApiUrl.prices, method: 'GET' });
  }

  /** BTC price series of `period` in `currency` (at most 120 points); public. */
  async btcPriceHistory(currency: WalletFiatCurrency, period: WalletHistoryPeriod): Promise<WalletBtcPricePoint[]> {
    return this.publicCall({ url: WalletApiUrl.btcPriceHistory(currency, period), method: 'GET' });
  }

  /**
   * Value of `sats` (an integer, 0 to 21 million BTC) in `currency` at the stored BTC price; public. With the
   * `blockchain` of the coins, `testValue` marks a test network. wallet-api feature `fiatValues` (403
   * `WalletFeatureDisabled` while it is off).
   */
  async btcValue(
    sats: number | bigint | string,
    currency: WalletFiatCurrency,
    blockchain?: WalletBitcoinBlockchain,
  ): Promise<WalletBtcValue> {
    return this.publicCall({ url: WalletApiUrl.btcValue(String(sats), currency, blockchain), method: 'GET' });
  }

  /**
   * Value of `amount` (a whole number in the smallest unit) of any asset of the registry in `currency`; public. The value
   * of one whole coin turns a typed fiat amount into an amount. wallet-api feature `fiatValues` (403
   * `WalletFeatureDisabled` while it is off); 404 `AssetNotFound`, 422 `AssetWithoutPrice`, 503 `PricesNotSynced`.
   */
  async assetValue(assetId: string, amount: bigint | string, currency: WalletFiatCurrency): Promise<WalletAssetValue> {
    return this.publicCall({ url: WalletApiUrl.assetValue(assetId, String(amount), currency), method: 'GET' });
  }

  /** Current price of one asset in CHF, EUR and USD; public. An unknown price is null with its `reason`, never 0. */
  async assetPrice(asset: string): Promise<WalletAssetPrice> {
    return this.publicCall({ url: WalletApiUrl.assetPrice(asset), method: 'GET' });
  }

  /** Price series of one asset over `period` in `currency` (at most 120 points) with its change; public. */
  async assetPriceHistory(
    asset: string,
    currency: WalletFiatCurrency,
    period: WalletHistoryPeriod,
  ): Promise<WalletAssetPriceHistory> {
    return this.publicCall({ url: WalletApiUrl.assetPriceHistory(asset, currency, period), method: 'GET' });
  }

  /** The account's balance of one asset over all networks, its value and the change of the price over `period`. */
  async assetPosition(
    asset: string,
    currency: WalletFiatCurrency,
    period: WalletHistoryPeriod,
    token?: string,
  ): Promise<WalletAssetPosition> {
    return this.sessionCall({ url: WalletApiUrl.assetPosition(asset, currency, period), method: 'GET' }, token);
  }

  async ensAddress<T = unknown>(name: string): Promise<T> {
    return this.publicCall({ url: `${WalletApiUrl.ensAddress}${Utils.buildQuery({ name })}`, method: 'GET' });
  }

  async ensName<T = unknown>(address: string): Promise<T> {
    return this.publicCall({ url: `${WalletApiUrl.ensName}${Utils.buildQuery({ address })}`, method: 'GET' });
  }

  async lnurl<T = unknown>(url: string): Promise<T> {
    return this.publicCall({ url: `${WalletApiUrl.lnurl}${Utils.buildQuery({ url })}`, method: 'GET' });
  }

  async lightningAddress<T = unknown>(address: string): Promise<T> {
    return this.publicCall({ url: WalletApiUrl.lightningAddress(address), method: 'GET' });
  }

  /** Sends the wallet token when one is stored or given (optional session), otherwise none. */
  async diagnostics(payload: WalletDiagnostic, token?: string): Promise<WalletDiagnosticResponse> {
    return this.http.request<WalletDiagnosticResponse>({
      url: WalletApiUrl.diagnostics,
      method: 'POST',
      data: payload,
      token: token ?? this.sessionToken ?? false,
    });
  }

  /** Esplora GET passthrough, e.g. `esplora('BitcoinRegtest', 'blocks/tip/height')`; answered as text. */
  async esplora(blockchain: WalletBitcoinBlockchain, path: string): Promise<string> {
    return this.publicCall({
      url: WalletApiUrl.esplora(blockchain, path),
      method: 'GET',
      responseType: ResponseType.TEXT,
    });
  }

  /** Outdated: wallet-api has removed its JSON-RPC route and answers 404; `evmAccount` and the others take its place. */
  async evmRpc<T = unknown>(
    chainId: number | string,
    request: WalletEvmRpcRequest | WalletEvmRpcRequest[],
  ): Promise<T> {
    return this.publicCall({ url: WalletApiUrl.evmRpc(chainId), method: 'POST', data: request });
  }

  // --- Bitcoin (bearer) -------------------------------------------------------------------------------------

  async bitcoinAccount(
    blockchain: WalletBitcoinBlockchain,
    request: WalletBitcoinAccountRequest,
    token?: string,
  ): Promise<WalletBitcoinAccount> {
    return this.sessionCall({ url: WalletApiUrl.bitcoinAccount(blockchain), method: 'POST', data: request }, token);
  }

  async bitcoinFees(blockchain: WalletBitcoinBlockchain, token?: string): Promise<WalletBitcoinFees> {
    return this.sessionCall({ url: WalletApiUrl.bitcoinFees(blockchain), method: 'GET' }, token);
  }

  async bitcoinPrepare(
    blockchain: WalletBitcoinBlockchain,
    request: WalletBitcoinPrepareRequest | WalletBitcoinDevicePrepareRequest,
    token?: string,
  ): Promise<WalletBitcoinPrepare> {
    return this.sessionCall({ url: WalletApiUrl.bitcoinPrepare(blockchain), method: 'POST', data: request }, token);
  }

  /**
   * Submits a signed payment, cancellation or speed-up under its `prepareId` (`POST submit`). 410 `PrepareExpired`
   * when the prepared payment can no longer be sent, with the `reason` (`WalletPrepareExpiredReason`): it was released,
   * a newer prepare ended it, a coin of it is spent, or, on every kind of submit, an input is an unconfirmed output of a version of a payment that is out of date (a newer speed-up or cancellation of it is queued,
   * broadcast or in a block). Nothing was sent, start a new payment. Never because time passed (an older wallet-api
   * also answers it 10 minutes after the prepare). 404 `PrepareNotFound` when wallet-api does not hold the prepare any
   * more. 409 `PaymentSpedUp` (with `replacedBy`) for a payment whose speed-up is in a block instead.
   */
  async bitcoinSubmit(
    blockchain: WalletBitcoinBlockchain,
    request: WalletBitcoinSubmitRequest,
    token?: string,
  ): Promise<WalletBitcoinSubmitResponse> {
    return this.sessionCall({ url: WalletApiUrl.bitcoinSubmit(blockchain), method: 'POST', data: request }, token);
  }

  /**
   * Releases a prepared payment that will not be submitted (`POST prepare/:prepareId/cancel`, 204): a later submit
   * of it is 410 `PrepareExpired` with the `reason` `released`. Repeating it answers the same; 404
   * `PrepareNotFound`, 409 `PrepareAlreadySubmitted`, 503 `SpendLockBusy` (try again).
   */
  async bitcoinCancelPrepare(blockchain: WalletBitcoinBlockchain, prepareId: string, token?: string): Promise<void> {
    return this.sessionCall({ url: WalletApiUrl.bitcoinCancelPrepare(blockchain, prepareId), method: 'POST' }, token);
  }

  /**
   * Asks whether a prepared payment of any kind can be sent now (`POST prepare/:prepareId/check`, 204), before a device
   * signs it. It changes nothing; `bitcoinSubmit` checks the same again. 404 `PrepareNotFound`; 409
   * `PrepareAlreadySubmitted`, `PaymentUnresolved`; 410 `PrepareExpired` with `reason`; for a cancellation or a speed-up
   * also the codes their submit answers; 429 `SubmitRateLimited`. An older wallet-api has no such route: a 404 that is no
   * refusal (`walletApiRefusal`), which says nothing about the payment. `BitcoinSend` and `MultisigSend` of
   * `@dfx.swiss/wallet` ask by themselves. `signal` ends the request; one that reached wallet-api still counts there.
   */
  async bitcoinCheckPrepare(
    blockchain: WalletBitcoinBlockchain,
    prepareId: string,
    token?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const url = WalletApiUrl.bitcoinCheckPrepare(blockchain, prepareId);
    return this.sessionCall({ url, method: 'POST', ...(signal ? { signal } : {}) }, token);
  }

  /**
   * Begins the passkey confirmation of one prepared payment (`POST prepare/:prepareId/confirm/begin`, 200, feature
   * `transactionPasskeyConfirmation`, 403 `WalletFeatureDisabled` while it is off): WebAuthn request options whose
   * challenge is bound to this payment, account and session (its format: the type of the answer). A client checks the
   * challenge against the payment it signs before the ceremony (`WalletApiAuth.transactionConfirmation` of
   * `@dfx.swiss/wallet` does). The assertion goes to `bitcoinSubmit` (or `ultraSubmit`) as `confirmation`.
   */
  async bitcoinConfirmBegin(
    blockchain: WalletBitcoinBlockchain,
    prepareId: string,
    token?: string,
  ): Promise<WalletTransactionConfirmationBeginResponse> {
    return this.sessionCall({ url: WalletApiUrl.bitcoinConfirmBegin(blockchain, prepareId), method: 'POST' }, token);
  }

  /**
   * Prepares the replacement that cancels the account's unconfirmed payment `txid` (`POST outgoing/:txid/cancel`, 201,
   * feature `bitcoinCancel`, 403 `WalletFeatureDisabled` while it is off). Sign it and submit it with `bitcoinSubmit`;
   * release it with `bitcoinCancelPrepare` when the user declines. 404 `PaymentNotFound`; 409 `PaymentConfirmed`,
   * `PaymentNotBroadcast`, `PaymentNotCancellable`, `CancelPending`, `PaymentHasDescendants`, `PaymentUnresolved`; 422
   * `CancelNotAffordable`.
   */
  async bitcoinPrepareCancel(
    blockchain: WalletBitcoinBlockchain,
    txid: string,
    token?: string,
  ): Promise<WalletBitcoinCancelPrepare> {
    return this.sessionCall({ url: WalletApiUrl.bitcoinPrepareCancel(blockchain, txid), method: 'POST' }, token);
  }

  /**
   * Prepares the speed-up of the account's unconfirmed payment `txid` by replace-by-fee (`POST outgoing/:txid/speed-up`,
   * 201, feature `bitcoinSpeedUp`, 403 `WalletFeatureDisabled` while it is off). Sign it and submit it with
   * `bitcoinSubmit`; release it with `bitcoinCancelPrepare` when the user declines. 404 `PaymentNotFound`; 409
   * `SpeedUpNotPossible`, `PaymentNotBroadcast`, `PaymentAlreadyConfirmed`, `PaymentCancelled`, `CancelPending`,
   * `PaymentSpentOnward`, `PaymentNotReplaceable`; 422 `FeeRateTooLow` (with `min`), `SpeedUpSendsEverything`,
   * `InsufficientFunds`; and the answers common to both speed-up routes: 400 `BadRequest`, `FeeRateChoiceInvalid`,
   * `AddressInvalid`, `AddressesOfSeveralWallets`; 403 `WalletFeatureDisabled` (also `bip32Derivation` while
   * `hardwareWallets` is off); 409 `AccountSyncPending`, `TooManyAddresses`, `PaymentUnresolved`; 422
   * `FeeRateOutOfRange`, `TooManyUnconfirmedAncestors`, `DerivationUnknown`, `PsbtTooLarge` (outgoing: the previous
   * transaction of a coin does not fit the size budget of the PSBT; incoming: not even one copy of the parent fits);
   * 429 `PrepareRateLimited`; 503 `ChainSyncStale`, `FeeEstimatesStale`, `FeeEstimatesUnavailable`, `SpendLockBusy`.
   * An older wallet-api answers `PaymentSpentOnward` also while a payment of the account that is prepared and not
   * submitted yet spends an output of any version of the payment (its change): release that payment first. The submit of
   * the speed-up checks it again (410 `PrepareExpired`, as any submit whose input is an unconfirmed output of a version
   * that is out of date).
   */
  async bitcoinPrepareSpeedUp(
    blockchain: WalletBitcoinBlockchain,
    txid: string,
    request: WalletBitcoinSpeedUpRequest,
    token?: string,
  ): Promise<WalletBitcoinSpeedUpPrepare> {
    return this.sessionCall(
      { url: WalletApiUrl.bitcoinPrepareSpeedUp(blockchain, txid), method: 'POST', data: request },
      token,
    );
  }

  /**
   * Prepares a child that pays for the unconfirmed incoming transaction `txid` (`POST incoming/:txid/speed-up`, 201,
   * feature `bitcoinSpeedUp`). Sign it and submit it with `bitcoinSubmit`; release it with `bitcoinCancelPrepare` when
   * the user declines. 404 `ParentNotFound`; 409 `ParentConfirmed`, `ParentReplaced`, `ParentIsOutgoingPayment`,
   * `OutputNotSpendable`, `OutputAlreadySpent` (every unconfirmed output of it at `addresses` is spent; for an older
   * wallet-api also by a payment that is only prepared); 422 `OutputBelowCost`, `AncestryUnknown` (retryable),
   * `ParentFeeSufficient`; and the answers common to both speed-up routes (see {@link bitcoinPrepareSpeedUp}).
   */
  async bitcoinPrepareChildPaysForParent(
    blockchain: WalletBitcoinBlockchain,
    txid: string,
    request: WalletBitcoinChildPaysForParentRequest,
    token?: string,
  ): Promise<WalletBitcoinChildPaysForParentPrepare> {
    return this.sessionCall(
      { url: WalletApiUrl.bitcoinPrepareChildPaysForParent(blockchain, txid), method: 'POST', data: request },
      token,
    );
  }

  /** Balance of up to 50 own addresses over `period`, in sats and in `currency` (at most 120 points). */
  async bitcoinBalanceHistory(
    blockchain: WalletBitcoinBlockchain,
    request: WalletBitcoinBalanceHistoryRequest,
    token?: string,
  ): Promise<WalletBitcoinBalanceHistory> {
    return this.sessionCall(
      { url: WalletApiUrl.bitcoinBalanceHistory(blockchain), method: 'POST', data: request },
      token,
    );
  }

  /** Registers a public account descriptor; with `importId` one of an imported seed (all four script types). */
  async bitcoinRegisterDescriptor(
    blockchain: WalletBitcoinBlockchain,
    request: WalletBitcoinDescriptorRequest,
    token?: string,
  ): Promise<WalletBitcoinDescriptorResponse> {
    return this.sessionCall({ url: WalletApiUrl.bitcoinDescriptor(blockchain), method: 'POST', data: request }, token);
  }

  // --- EVM networks (bearer; family `evm`) ------------------------------------------------------------------

  /** Address, balances and payments of the account on `network`. 409 `AddressNotRegistered`. */
  async evmAccount(network: WalletEvmNetworkId, token?: string): Promise<WalletEvmAccount> {
    return this.sessionCall({ url: WalletApiUrl.evmAccount(network), method: 'GET' }, token);
  }

  /** The movements of the address, newest first; the next page with `cursor` (`nextCursor`). */
  async evmTransactions(
    network: WalletEvmNetworkId,
    query?: WalletEvmTransactionsQuery,
    token?: string,
  ): Promise<WalletEvmTransactionPage> {
    return this.sessionCall({ url: WalletApiUrl.evmTransactions(network, query), method: 'GET' }, token);
  }

  /** The gas prices of the three fee choices. 503 `FeeEstimatesUnavailable`. */
  async evmFees(network: WalletEvmNetworkId, token?: string): Promise<WalletEvmFees> {
    return this.sessionCall({ url: WalletApiUrl.evmFees(network), method: 'GET' }, token);
  }

  /**
   * Prepares a payment (202, `estimating`): read it with `evmPayment` until it is `prepared` or `refused`. 400
   * `AssetUnsupported`, `DestinationInvalid`, `AmountInvalid`; 409 `PaymentUnresolved`, `AccountSyncPending`; 422
   * `InsufficientFunds`, `DestinationIsOwnAddress`; 429 `PrepareRateLimited`; 503 `ChainSyncStale`,
   * `FeeEstimatesStale`, `SpendLockBusy`.
   */
  async evmPrepare(
    network: WalletEvmNetworkId,
    request: WalletEvmPrepareRequest,
    token?: string,
  ): Promise<WalletEvmPayment> {
    return this.sessionCall({ url: WalletApiUrl.evmPrepare(network), method: 'POST', data: request }, token);
  }

  /** One version of a payment. 404 `PrepareNotFound`; 503 `ChainSyncStale` when its estimate does not come in time. */
  async evmPayment(network: WalletEvmNetworkId, prepareId: string, token?: string): Promise<WalletEvmPayment> {
    return this.sessionCall({ url: WalletApiUrl.evmPayment(network, prepareId), method: 'GET' }, token);
  }

  /** Releases a prepared payment that will not be submitted (204). 404 `PrepareNotFound`, 409 `PrepareAlreadySubmitted`. */
  async evmCancelPrepare(network: WalletEvmNetworkId, prepareId: string, token?: string): Promise<void> {
    return this.sessionCall({ url: WalletApiUrl.evmCancelPrepare(network, prepareId), method: 'POST' }, token);
  }

  /**
   * Begins the confirmation of one prepared payment (feature `transactionPasskeyConfirmation`, 403
   * `WalletFeatureDisabled` while it is off), with the errors of `bitcoinConfirmBegin`. The confirmation goes to
   * `evmSubmit`.
   */
  async evmConfirmBegin(
    network: WalletEvmNetworkId,
    prepareId: string,
    token?: string,
  ): Promise<WalletEvmConfirmationBeginResponse> {
    return this.sessionCall({ url: WalletApiUrl.evmConfirmBegin(network, prepareId), method: 'POST' }, token);
  }

  /**
   * Submits a signed payment, speed-up or cancel (202 while `queued`, else 200), or asks for the outcome with the
   * `prepareId` alone. 403 `TransactionConfirmationRequired`; 409 `NonceTaken`, `PaymentNotSubmitted`; 410
   * `PrepareExpired`; 422 `TransactionMismatch`, `SignatureInvalid`, `BroadcastRejected`; 429 `SubmitRateLimited`.
   */
  async evmSubmit(
    network: WalletEvmNetworkId,
    request: WalletEvmSubmitRequest,
    token?: string,
  ): Promise<WalletEvmPayment> {
    return this.sessionCall({ url: WalletApiUrl.evmSubmit(network), method: 'POST', data: request }, token);
  }

  /**
   * Prepares a version of a sent payment with higher fees (202, `estimating`), signed and submitted like any other.
   * `prepareId` is that of any version of the payment. 404 `PaymentNotFound`; 409 with the code of `speedUp.reason`.
   */
  async evmPrepareSpeedUp(
    network: WalletEvmNetworkId,
    prepareId: string,
    request: WalletEvmSpeedUpRequest,
    token?: string,
  ): Promise<WalletEvmPayment> {
    return this.sessionCall(
      { url: WalletApiUrl.evmPrepareSpeedUp(network, prepareId), method: 'POST', data: request },
      token,
    );
  }

  /**
   * Prepares the replacement that cancels a sent payment (202, `estimating`), signed and submitted like any other. It is
   * no release of a prepared payment (`evmCancelPrepare`). 404 `PaymentNotFound`; 409 with the code of `cancel.reason`.
   */
  async evmPrepareCancel(network: WalletEvmNetworkId, prepareId: string, token?: string): Promise<WalletEvmPayment> {
    return this.sessionCall({ url: WalletApiUrl.evmPrepareCancel(network, prepareId), method: 'POST' }, token);
  }

  // --- Imported seeds (bearer; ciphertext made on the device, M-03 part B) ----------------------------------

  async importedSeeds(token?: string): Promise<WalletImportedSeedList> {
    return this.sessionCall({ url: WalletApiUrl.importedSeeds, method: 'GET' }, token);
  }

  async createImportedSeed(request: WalletImportedSeedRequest, token?: string): Promise<WalletImportedSeed> {
    return this.sessionCall({ url: WalletApiUrl.importedSeeds, method: 'POST', data: request }, token);
  }

  /** A `passphrase` slot needs the switch `passwordWallet` (at most one per import). */
  async addImportedSeedSlot(id: string, slot: WalletSlotRequest, token?: string): Promise<WalletEncryptedSlot> {
    return this.sessionCall({ url: WalletApiUrl.importedSeedSlots(id), method: 'POST', data: slot }, token);
  }

  async deleteImportedSeed(id: string, token?: string): Promise<void> {
    return this.sessionCall({ url: WalletApiUrl.importedSeedDelete(id), method: 'POST' }, token);
  }

  async deleteImportedSeedSlot(id: string, slotId: string, token?: string): Promise<void> {
    return this.sessionCall({ url: WalletApiUrl.importedSeedSlotDelete(id, slotId), method: 'POST' }, token);
  }

  // --- Asset registry, portfolio, receipts -----------------------------------------------------------------

  /** The supported networks and assets (`GET wallet/assets`, public; switch `assetList`). */
  async assets(): Promise<WalletAssetRegistry> {
    return this.publicCall({ url: WalletApiUrl.assets, method: 'GET' });
  }

  /**
   * What can be swapped through DFX (`GET wallet/swap/assets`, public; switch `dfxSwap`), as far as this client knows
   * how to pay and to receive it (`knownWalletSwapAssets`).
   */
  async swapAssets(): Promise<WalletSwapAssets> {
    return knownWalletSwapAssets(await this.publicCall({ url: WalletApiUrl.swapAssets, method: 'GET' }));
  }

  /** Balances and values of every wallet of the account in `currency` (switch `portfolioHistory`). */
  async portfolio(currency: WalletFiatCurrency, token?: string): Promise<WalletPortfolio> {
    return this.sessionCall(
      { url: `${WalletApiUrl.portfolio}${Utils.buildQuery({ currency })}`, method: 'GET' },
      token,
    );
  }

  /** The pre-computed value history of the account (at most 120 points; switch `portfolioHistory`). */
  async portfolioHistory(
    currency: WalletFiatCurrency,
    period: WalletHistoryPeriod,
    token?: string,
  ): Promise<WalletPortfolioHistory> {
    return this.sessionCall(
      { url: `${WalletApiUrl.portfolioHistory}${Utils.buildQuery({ currency, period })}`, method: 'GET' },
      token,
    );
  }

  /** The PDF receipt of an own Bitcoin transaction (switch `chainReceipts`); `data` is the PDF. */
  async bitcoinTransactionReceipt(
    blockchain: WalletBitcoinBlockchain,
    txid: string,
    query: WalletReceiptQuery,
    token?: string,
  ): Promise<CustomFile> {
    return this.sessionCall(
      {
        url: `${WalletApiUrl.bitcoinTransactionReceipt(blockchain, txid)}${walletReceiptQuery(query)}`,
        method: 'GET',
        responseType: ResponseType.BLOB,
      },
      token,
    );
  }

  // --- Password wallet (bearer; switch `passwordWallet`) ----------------------------------------------------

  /** The seed protection of the account and its stored, device-encrypted seed (null for `prf`). */
  async walletSeed(token?: string): Promise<WalletSeedState> {
    return this.sessionCall({ url: WalletApiUrl.seed, method: 'GET' }, token);
  }

  /** Stores the wallet seed of a `password` account, once; the ciphertext is made on the device. */
  async storeWalletSeed(request: WalletSeedRequest, token?: string): Promise<WalletEncryptedSecret> {
    return this.sessionCall({ url: WalletApiUrl.seed, method: 'POST', data: request }, token);
  }

  /** Request options of the passkey assertion a password change needs (step-up). */
  async seedPasswordBegin(token?: string): Promise<WalletSeedPasswordBeginResponse> {
    return this.sessionCall({ url: WalletApiUrl.seedPasswordBegin, method: 'POST' }, token);
  }

  /** Replaces every passphrase slot of the account at once (re-wrapped on the device under the new password). */
  async changeSeedPassword(request: WalletSeedPasswordRequest, token?: string): Promise<WalletSeedPasswordResponse> {
    return this.sessionCall({ url: WalletApiUrl.seedPassword, method: 'POST', data: request }, token);
  }

  // --- E-mail and password accounts (switch `emailPasswordLogin`) -------------------------------------------

  /** The Argon2id parameters of the login proof of `email` (fake ones for an unknown address). */
  async emailPrelogin(request: WalletEmailPreloginRequest): Promise<WalletEmailPreloginResponse> {
    return this.publicCall({ url: WalletApiUrl.emailPrelogin, method: 'POST', data: request });
  }

  /** Creates an e-mail account (`seedProtection: 'password'`); answers its wallet session. */
  async emailRegister(request: WalletEmailRegisterRequest): Promise<WalletSessionResponse> {
    return this.publicCall({ url: WalletApiUrl.emailRegister, method: 'POST', data: request });
  }

  /** Signs in to an e-mail account with its login proof; answers a wallet session. */
  async emailLogin(request: WalletEmailLoginRequest): Promise<WalletSessionResponse> {
    return this.publicCall({ url: WalletApiUrl.emailLogin, method: 'POST', data: request });
  }

  /** Changes the password of an e-mail account: new login proof and every passphrase slot at once. */
  async emailChangePassword(request: WalletEmailPasswordRequest, token?: string): Promise<WalletEmailPasswordResponse> {
    return this.sessionCall({ url: WalletApiUrl.emailPassword, method: 'POST', data: request }, token);
  }

  // --- Wallet management (bearer; switch `walletManagement`) ------------------------------------------------

  async wallets(token?: string, query?: WalletListQuery): Promise<WalletList> {
    const filter = walletQuery({ kind: query?.kind, blockchain: query?.blockchain });
    return this.sessionCall({ url: `${WalletApiUrl.wallets}${filter}`, method: 'GET' }, token);
  }

  async createAddressWallet(request: WalletAddressWalletRequest, token?: string): Promise<WalletListEntry> {
    return this.sessionCall({ url: WalletApiUrl.walletsAddresses, method: 'POST', data: request }, token);
  }

  async createXpubWallet(request: WalletXpubWalletRequest, token?: string): Promise<WalletListEntry> {
    return this.sessionCall({ url: WalletApiUrl.walletsXpub, method: 'POST', data: request }, token);
  }

  /** A watch-only wallet of a single-key account descriptor (`wpkh`, `tr`, `sh(wpkh)`, `pkh`); same answer as the xpub. */
  async createDescriptorWallet(request: WalletDescriptorWalletRequest, token?: string): Promise<WalletListEntry> {
    return this.sessionCall({ url: WalletApiUrl.walletsDescriptor, method: 'POST', data: request }, token);
  }

  /** Which script types of an account key without a fixed type hold coins; stores nothing (poll while `!complete`). */
  async xpubCandidates(request: WalletXpubCandidatesRequest, token?: string): Promise<WalletXpubCandidates> {
    return this.sessionCall({ url: WalletApiUrl.walletsXpubCandidates, method: 'POST', data: request }, token);
  }

  /** A private-key wallet; the key only ever leaves the device encrypted (`@dfx.swiss/wallet`). */
  async createPrivateKeyWallet(request: WalletPrivateKeyWalletRequest, token?: string): Promise<WalletListEntry> {
    return this.sessionCall({ url: WalletApiUrl.walletsPrivateKey, method: 'POST', data: request }, token);
  }

  async addWalletSlot(id: string, slot: WalletSlotRequest, token?: string): Promise<WalletEncryptedSlot> {
    return this.sessionCall({ url: WalletApiUrl.walletSlots(id), method: 'POST', data: slot }, token);
  }

  async deleteWalletSlot(id: string, slotId: string, token?: string): Promise<void> {
    return this.sessionCall({ url: WalletApiUrl.walletSlotDelete(id, slotId), method: 'POST' }, token);
  }

  /** 409 `WalletPaymentPending` while a payment of the wallet is prepared or queued. */
  async deleteWallet(id: string, token?: string): Promise<void> {
    return this.sessionCall({ url: WalletApiUrl.walletDelete(id), method: 'POST' }, token);
  }

  /**
   * Sets or clears (`name: null`) the name of an `address` or `xpub` wallet (switch `walletNames`) and answers the
   * wallet as the list shows it. 400 `WalletNameInvalid`, 404 `WalletNotFound`, 409 `WalletNameNotSupported`.
   */
  async renameWallet(id: string, request: WalletNameRequest, token?: string): Promise<WalletListEntry> {
    return this.sessionCall({ url: WalletApiUrl.walletName(id), method: 'POST', data: request }, token);
  }

  /** The message the key of an xpub wallet signs to bind the wallet to the account; 429 `ProofRateLimited`. */
  async walletDeviceChallenge(id: string, token?: string): Promise<WalletDeviceChallenge> {
    return this.sessionCall({ url: WalletApiUrl.walletDeviceChallenge(id), method: 'POST' }, token);
  }

  /**
   * Binds an xpub wallet to the account with the signed message of {@link walletDeviceChallenge}: from then on the
   * account can send from it. 400 `ProofInvalid`.
   */
  async bindWalletDevice(id: string, request: WalletDeviceProofRequest, token?: string): Promise<WalletListEntry> {
    return this.sessionCall({ url: WalletApiUrl.walletDevice(id), method: 'POST', data: request }, token);
  }

  // --- Wallet settings (bearer; switch `walletSettings`) --------------------------------------------------------

  /**
   * The settings of the account: display currency, expert mode and network mode (`CHF`, false and `mainnet` until they
   * are changed; an older wallet-api's answer without `expertMode` and `networkMode` gets these defaults).
   */
  async walletSettings(token?: string): Promise<WalletSettings> {
    return normalizeWalletSettings(await this.sessionCall({ url: WalletApiUrl.settings, method: 'GET' }, token));
  }

  /**
   * Changes the settings `update` names (at least one; it posts exactly those, the others stay) and answers the
   * settings after the change. An update that names none is refused with `SettingsEmpty` before anything is sent. 400
   * `CurrencyInvalid`, `ExpertModeInvalid`, `NetworkModeInvalid`, `NetworkModeRequiresExpertMode`, `SettingsEmpty`; 429
   * `WalletSettingsRateLimited`.
   */
  async saveWalletSettings(update: WalletSettingsUpdate, token?: string): Promise<WalletSettings> {
    const data = walletSettingsBody(update);
    return normalizeWalletSettings(await this.sessionCall({ url: WalletApiUrl.settings, method: 'POST', data }, token));
  }

  // --- Waystone regtest experiment (bearer; switch `waystoneRegtest`) ------------------------------------------

  /** The P2MR output and the unsigned synthetic spend for a disposable key of the device. Regtest only, no broadcast. */
  async waystoneRegtestPrepare(request: WalletWaystonePrepareRequest, token?: string): Promise<WalletWaystonePrepare> {
    return this.sessionCall({ url: WalletApiUrl.waystoneRegtestPrepare, method: 'POST', data: request }, token);
  }

  /** wallet-api's own check of one P2MR witness by the Waystone drafts; it stores and sends nothing. */
  async waystoneRegtestVerify(request: WalletWaystoneVerifyRequest, token?: string): Promise<WalletWaystoneVerify> {
    return this.sessionCall({ url: WalletApiUrl.waystoneRegtestVerify, method: 'POST', data: request }, token);
  }

  /**
   * Registers the device's P2MR address on the live regtest path: of a disposable key, or with `stableAddress: true` the
   * wallet's stable address of the shared test network; the answer may carry the account's `welcomeGrant`.
   */
  async waystoneLiveAddress(
    request: WalletWaystoneLiveAddressRequest,
    token?: string,
  ): Promise<WalletWaystoneLiveAddress> {
    return this.sessionCall({ url: WalletApiUrl.waystoneLiveAddress, method: 'POST', data: request }, token);
  }

  /** Asks wallet-api's regtest faucet for coins to the registered address (budgeted); answers the queued request. */
  async waystoneLiveFaucet(token?: string): Promise<WalletWaystoneLiveFaucet> {
    return this.sessionCall({ url: WalletApiUrl.waystoneLiveFaucet, method: 'POST' }, token);
  }

  /** The registered address, its coins on the regtest node, the faucet budget and the payments. */
  async waystoneLiveAccount(token?: string): Promise<WalletWaystoneLiveAccount> {
    return this.sessionCall({ url: WalletApiUrl.waystoneLiveAccount, method: 'GET' }, token);
  }

  /** Prepares a payment from the registered address; the device checks and signs it. */
  async waystoneLivePrepare(
    request: WalletWaystoneLivePrepareRequest,
    token?: string,
  ): Promise<WalletWaystoneLivePrepare> {
    return this.sessionCall({ url: WalletApiUrl.waystoneLivePrepare, method: 'POST', data: request }, token);
  }

  /** Submits the signed transaction of a prepare to wallet-api's regtest node. */
  async waystoneLiveSubmit(
    request: WalletWaystoneLiveSubmitRequest,
    token?: string,
  ): Promise<WalletWaystoneLiveSubmit> {
    return this.sessionCall({ url: WalletApiUrl.waystoneLiveSubmit, method: 'POST', data: request }, token);
  }

  // --- DFX account link and merged history (bearer; switch `dfxHistory`) ----------------------------------------

  async dfxLink(token?: string): Promise<WalletDfxLink> {
    return this.sessionCall({ url: WalletApiUrl.dfxLink, method: 'GET' }, token);
  }

  /** Hands the read-only history credential of the DFX login to wallet-api, which seals it for its sync service. */
  async saveDfxLink(request: WalletDfxLinkRequest, token?: string): Promise<WalletDfxLink> {
    return this.sessionCall({ url: WalletApiUrl.dfxLink, method: 'PUT', data: request }, token);
  }

  async deleteDfxLink(token?: string): Promise<void> {
    return this.sessionCall({ url: WalletApiUrl.dfxLinkDelete, method: 'POST' }, token);
  }

  async history(query: WalletHistoryQuery = {}, token?: string): Promise<WalletHistoryPage> {
    const { limit, cursor } = query;
    return this.sessionCall({ url: `${WalletApiUrl.history}${walletQuery({ limit, cursor })}`, method: 'GET' }, token);
  }

  async historyEntry(id: string, token?: string): Promise<WalletHistoryEntryDetail> {
    return this.sessionCall({ url: WalletApiUrl.historyEntry(id), method: 'GET' }, token);
  }

  /** The PDF receipt of a history entry (switch `businessReceipts`); `data` is the PDF. */
  async historyReceipt(id: string, query: WalletHistoryReceiptQuery, token?: string): Promise<CustomFile> {
    const { currency, language } = query;
    return this.sessionCall(
      {
        url: `${WalletApiUrl.historyReceipt(id)}${walletQuery({ currency, language })}`,
        method: 'GET',
        responseType: ResponseType.BLOB,
      },
      token,
    );
  }

  /** The CoinTracking CSV of the merged history (switch `businessReceipts`); `data` is the CSV. */
  async coinTrackingExport(query: WalletCoinTrackingQuery, token?: string): Promise<CustomFile> {
    const { scope } = query;
    return this.sessionCall(
      {
        url: `${WalletApiUrl.historyCoinTracking}${walletQuery({ scope })}`,
        method: 'GET',
        responseType: ResponseType.BLOB,
      },
      token,
    );
  }

  // --- Fiat balances (bearer; switch `fiatBalances`) ------------------------------------------------------------

  async fiatBalances(token?: string): Promise<WalletFiatBalances> {
    return this.sessionCall({ url: WalletApiUrl.fiat, method: 'GET' }, token);
  }

  // --- DFX Ultra (bearer; switch `ultra`): public keys only, the hardware devices sign ----------------------------

  async ultraRegisterDescriptor(
    blockchain: WalletBitcoinBlockchain,
    request: WalletUltraDescriptorRequest,
    token?: string,
  ): Promise<WalletUltraDescriptorResponse> {
    return this.sessionCall({ url: WalletApiUrl.ultraDescriptor(blockchain), method: 'POST', data: request }, token);
  }

  /** The message the keys of a key set sign to bind it to the account; 429 `ProofRateLimited`. */
  async ultraDescriptorChallenge(
    blockchain: WalletBitcoinBlockchain,
    request: WalletUltraDescriptorChallengeRequest,
    token?: string,
  ): Promise<WalletUltraDescriptorChallenge> {
    return this.sessionCall(
      { url: WalletApiUrl.ultraDescriptorChallenge(blockchain), method: 'POST', data: request },
      token,
    );
  }

  /** Removes a key set from the account; 409 `WalletPaymentPending` while a payment of it is prepared or queued. */
  async ultraDeleteDescriptor(
    blockchain: WalletBitcoinBlockchain,
    request: WalletUltraDescriptorDeleteRequest,
    token?: string,
  ): Promise<void> {
    return this.sessionCall(
      { url: WalletApiUrl.ultraDescriptorDelete(blockchain), method: 'POST', data: request },
      token,
    );
  }

  async ultraAccount(
    blockchain: WalletBitcoinBlockchain,
    request: WalletUltraAccountRequest = {},
    token?: string,
  ): Promise<WalletUltraAccount> {
    return this.sessionCall({ url: WalletApiUrl.ultraAccount(blockchain), method: 'POST', data: request }, token);
  }

  async ultraPrepare(
    blockchain: WalletBitcoinBlockchain,
    request: WalletUltraPrepareRequest,
    token?: string,
  ): Promise<WalletUltraPrepare> {
    return this.sessionCall({ url: WalletApiUrl.ultraPrepare(blockchain), method: 'POST', data: request }, token);
  }

  async ultraCombine(
    blockchain: WalletBitcoinBlockchain,
    request: WalletUltraCombineRequest,
    token?: string,
  ): Promise<WalletUltraCombineResponse> {
    return this.sessionCall({ url: WalletApiUrl.ultraCombine(blockchain), method: 'POST', data: request }, token);
  }

  async ultraSubmit(
    blockchain: WalletBitcoinBlockchain,
    request: WalletUltraSubmitRequest,
    token?: string,
  ): Promise<WalletBitcoinSubmitResponse> {
    return this.sessionCall({ url: WalletApiUrl.ultraSubmit(blockchain), method: 'POST', data: request }, token);
  }

  // --- Spark (bearer; the SDK runs in the sync service, the device signs) ----------------------------------

  /**
   * A challenge for the proof that the device holds the key of a Spark identity; its signature goes with
   * `upsertAddress` (purpose `address`) or `sparkStartSession` (purpose `session`).
   */
  async sparkIdentityChallenge(
    request: WalletSparkIdentityChallengeRequest,
    token?: string,
  ): Promise<WalletSparkIdentityChallenge> {
    return this.sessionCall({ url: WalletApiUrl.sparkIdentityChallenge, method: 'POST', data: request }, token);
  }

  async sparkStartSession(request: WalletSparkStartSessionRequest, token?: string): Promise<WalletSparkState> {
    return this.sessionCall({ url: WalletApiUrl.sparkSession, method: 'PUT', data: request }, token);
  }

  async sparkEndSession(token?: string): Promise<void> {
    return this.sessionCall({ url: WalletApiUrl.sparkSession, method: 'DELETE' }, token);
  }

  async sparkState(token?: string): Promise<WalletSparkState> {
    return this.sessionCall({ url: WalletApiUrl.sparkState, method: 'GET' }, token);
  }

  /** Long poll: waits up to `waitSeconds` (0..25) for a pending sign request; also the session's heartbeat. */
  async sparkSignRequests(waitSeconds?: number, token?: string): Promise<WalletSparkSignRequests> {
    return this.sessionCall(
      { url: `${WalletApiUrl.sparkSignRequests}${Utils.buildQuery({ waitSeconds })}`, method: 'GET' },
      token,
    );
  }

  async sparkAnswerSignRequest(id: string, request: WalletSparkAnswerRequest, token?: string): Promise<void> {
    return this.sessionCall({ url: WalletApiUrl.sparkSignRequestAnswer(id), method: 'POST', data: request }, token);
  }

  async sparkRefuseSignRequest(id: string, request: WalletSparkRefusalRequest, token?: string): Promise<void> {
    return this.sessionCall({ url: WalletApiUrl.sparkSignRequestRefusal(id), method: 'POST', data: request }, token);
  }

  async sparkPayments(query: WalletSparkPaymentsQuery = {}, token?: string): Promise<WalletSparkPayments> {
    const { offset, limit } = query;
    return this.sessionCall(
      { url: `${WalletApiUrl.sparkPayments}${Utils.buildQuery({ offset, limit })}`, method: 'GET' },
      token,
    );
  }

  async sparkCreateReceive(request: WalletSparkCreateReceiveRequest, token?: string): Promise<WalletSparkReceive> {
    return this.sessionCall({ url: WalletApiUrl.sparkReceives, method: 'POST', data: request }, token);
  }

  async sparkReceive(id: string, token?: string): Promise<WalletSparkReceive> {
    return this.sessionCall({ url: WalletApiUrl.sparkReceive(id), method: 'GET' }, token);
  }

  // --- LNURL lookups of scan to pay (bearer; 403 `LookupDisabled` while the lookup is off) ---------------------

  /** Writes a lookup of what was scanned; the sync service of wallet-api resolves it at a listed host. */
  async lnurlCreateLookup(request: WalletLnurlCreateLookupRequest, token?: string): Promise<WalletLnurlLookup> {
    return this.sessionCall({ url: WalletApiUrl.lnurlLookups, method: 'POST', data: request }, token);
  }

  /** The lookup `id`; with `waitSeconds` (0 to 20) wallet-api waits while it is pending. */
  async lnurlLookup(id: string, query: { waitSeconds?: number } = {}, token?: string): Promise<WalletLnurlLookup> {
    return this.sessionCall({ url: WalletApiUrl.lnurlLookup(id, query.waitSeconds), method: 'GET' }, token);
  }

  /** Looks the target of the lookup `id` up again with the amount the user saw (its quote or invoice ran out). */
  async lnurlRenewLookup(id: string, token?: string): Promise<WalletLnurlLookup> {
    return this.sessionCall({ url: WalletApiUrl.lnurlLookupRenew(id), method: 'POST' }, token);
  }

  // --- Paying an OpenCryptoPay link (bearer; 403 `WalletFeatureDisabled` while `openCryptoPay` is off) -----------

  /** Starts a payment of a scanned link; the sync service of wallet-api asks for its offer (`resolving`). */
  async openCryptoPayCreate(
    request: WalletOpenCryptoPayCreateRequest,
    token?: string,
  ): Promise<WalletOpenCryptoPayPayment> {
    return this.sessionCall({ url: WalletApiUrl.openCryptoPayPayments, method: 'POST', data: request }, token);
  }

  /** The payment `id`; with `waitSeconds` (0 to 20) wallet-api waits for a change of a payment that is under way. */
  async openCryptoPayPayment(
    id: string,
    query: { waitSeconds?: number } = {},
    token?: string,
  ): Promise<WalletOpenCryptoPayPayment> {
    return this.sessionCall({ url: WalletApiUrl.openCryptoPayPayment(id, query.waitSeconds), method: 'GET' }, token);
  }

  /** A new payment of the link of the payment `id` with a fresh quote; `amountChanged` when it asks for another amount. */
  async openCryptoPayRenew(id: string, token?: string): Promise<WalletOpenCryptoPayPayment> {
    return this.sessionCall({ url: WalletApiUrl.openCryptoPayRenew(id), method: 'POST' }, token);
  }

  /** Chooses the method of the payment (`selecting`, then `ready`). */
  async openCryptoPaySelect(
    id: string,
    request: WalletOpenCryptoPaySelectRequest,
    token?: string,
  ): Promise<WalletOpenCryptoPayPayment> {
    return this.sessionCall({ url: WalletApiUrl.openCryptoPaySelect(id), method: 'POST', data: request }, token);
  }

  /** The unsigned Bitcoin transaction of the payment. `bitcoinConfirmBegin` and `bitcoinCancelPrepare` take its `prepareId`. */
  async openCryptoPayPrepare(
    id: string,
    request: WalletOpenCryptoPayPrepareRequest,
    token?: string,
  ): Promise<WalletOpenCryptoPayPrepare> {
    return this.sessionCall({ url: WalletApiUrl.openCryptoPayPrepare(id), method: 'POST', data: request }, token);
  }

  /** Hands the signed Bitcoin transaction in (202); the provider broadcasts it. A repeat answers `alreadySubmitted`. */
  async openCryptoPaySubmit(
    id: string,
    request: WalletOpenCryptoPaySubmitRequest,
    token?: string,
  ): Promise<WalletOpenCryptoPaySubmitResponse> {
    return this.sessionCall({ url: WalletApiUrl.openCryptoPaySubmit(id), method: 'POST', data: request }, token);
  }

  /** The unsigned transaction that takes the coins of a payment back, from its `recoverableAt` on. */
  async openCryptoPayRecoverPrepare(
    id: string,
    request: WalletOpenCryptoPayRecoverRequest,
    token?: string,
  ): Promise<WalletOpenCryptoPayRecoverPrepare> {
    return this.sessionCall(
      { url: WalletApiUrl.openCryptoPayRecoverPrepare(id), method: 'POST', data: request },
      token,
    );
  }

  async openCryptoPayRecoverSubmit(
    id: string,
    request: WalletOpenCryptoPaySubmitRequest,
    token?: string,
  ): Promise<WalletOpenCryptoPaySubmitResponse> {
    return this.sessionCall({ url: WalletApiUrl.openCryptoPayRecoverSubmit(id), method: 'POST', data: request }, token);
  }

  async sparkCreateSend(request: WalletSparkCreateSendRequest, token?: string): Promise<WalletSparkSend> {
    return this.sessionCall({ url: WalletApiUrl.sparkSends, method: 'POST', data: request }, token);
  }

  /**
   * The sends of the account that are not final and, unless `open` is true, those that became final in the last 24
   * hours, newest first. What a reloaded app resumes from: it stores no unfinished payment itself.
   */
  async sparkSends(query: WalletSparkSendsQuery = {}, token?: string): Promise<WalletSparkSends> {
    const { open } = query;
    return this.sessionCall(
      { url: `${WalletApiUrl.sparkSendList}${Utils.buildQuery({ open })}`, method: 'GET' },
      token,
    );
  }

  /**
   * The send `id`. With both `waitSeconds` and `knownStatus` a long poll ({@link WalletSparkSendQuery}): wallet-api
   * answers as soon as the send changes, otherwise after `waitSeconds` with the send unchanged; one without this support
   * answers at once. `signal` ends the request.
   */
  async sparkSend(
    id: string,
    token?: string,
    query: WalletSparkSendQuery = {},
    signal?: AbortSignal,
  ): Promise<WalletSparkSend> {
    const { waitSeconds, knownStatus } = query;
    const url = `${WalletApiUrl.sparkSend(id)}${Utils.buildQuery({ waitSeconds, knownStatus })}`;
    return this.sessionCall({ url, method: 'GET', ...(signal ? { signal } : {}) }, token);
  }

  async sparkSignSend(id: string, request: WalletSparkSendSignatureRequest, token?: string): Promise<WalletSparkSend> {
    return this.sessionCall({ url: WalletApiUrl.sparkSendSignature(id), method: 'POST', data: request }, token);
  }

  /** Closes a prepared send this device will not sign (the user declined, or the package failed the check). */
  async sparkRefuseSend(id: string, request: WalletSparkRefusalRequest, token?: string): Promise<WalletSparkSend> {
    return this.sessionCall({ url: WalletApiUrl.sparkSendRefusal(id), method: 'POST', data: request }, token);
  }

  /**
   * Sends a prepared send the device has not signed (or an expired one that was never signed) back to be prepared
   * again; it is `requested` then and gets a new package. A signed send is never renewed (409 `SparkRequestClosed`).
   */
  async sparkRenewSend(id: string, token?: string): Promise<WalletSparkSend> {
    return this.sessionCall({ url: WalletApiUrl.sparkSendRenew(id), method: 'POST' }, token);
  }

  /**
   * The user confirmed a prepared send: a send that waits for its leaf swap (`swap` of the send, no package yet) is
   * swapped once by the sync service, which then stores the package the device signs; while wallet-api's feature
   * `transactionPasskeyConfirmation` is on, every prepared send is confirmed this way with `confirmation` before the
   * device signs anything ({@link WalletSparkSendConfirmRequest}). Repeating it for a confirmed send changes nothing.
   * 409 `SparkRequestClosed` for a send with nothing to confirm, 410 `SparkRequestExpired` for one that ran out before.
   */
  async sparkConfirmSend(
    id: string,
    request: WalletSparkSendConfirmRequest = {},
    token?: string,
  ): Promise<WalletSparkSend> {
    return this.sessionCall({ url: WalletApiUrl.sparkSendConfirm(id), method: 'POST', data: request }, token);
  }

  /**
   * Begins the passkey confirmation of one prepared Spark send (`POST spark/send/:id/confirm/begin`, 200, feature
   * `transactionPasskeyConfirmation`, 403 `WalletFeatureDisabled` while it is off): WebAuthn request options whose
   * challenge is bound to this send, its amount, fee and leaf swap, the account and the session (its format: the type
   * of the answer). A client checks the challenge against the send it shows before the ceremony
   * (`WalletApiAuth.sparkSendConfirmer` of `@dfx.swiss/wallet` does). The assertion goes to `sparkConfirmSend`.
   */
  async sparkConfirmSendBegin(id: string, token?: string): Promise<WalletSparkSendConfirmationBeginResponse> {
    return this.sessionCall({ url: WalletApiUrl.sparkSendConfirmBegin(id), method: 'POST' }, token);
  }

  // --- Destination (bearer; switch `destinationCheck`) ------------------------------------------------------

  /**
   * What the text of a QR code, a paste or a manual entry is and which family pays it. wallet-api decodes the text
   * and reaches no other service; the answer's `normalized` is what the send routes take.
   */
  async destination(request: WalletDestinationRequest, token?: string): Promise<WalletDestination> {
    return this.sessionCall({ url: WalletApiUrl.destination, method: 'POST', data: request }, token);
  }

  /**
   * The wallet's own Lightning address as wallet-api keeps it (403 `WalletFamilyDisabled` while the spark family is off,
   * `WalletFeatureDisabled` while the feature `lightningAddress` is off). Show a `registered` address only when it equals
   * the device's own derivation (`SparkDeviceSession.lightningAddress` of `@dfx.swiss/wallet` does that).
   */
  async sparkLightningAddress(token?: string): Promise<WalletSparkLightningAddress> {
    return this.sessionCall({ url: WalletApiUrl.sparkLightningAddress, method: 'GET' }, token);
  }

  // ----------------------------------------------------------------------------------------------------------

  private publicCall<T>(config: Omit<RequestConfig, 'token'>): Promise<T> {
    return this.http.request<T>({ ...config, token: false });
  }

  /** Without a wallet token the request goes out without one (401 `SessionRequired`), never with the customer token. */
  private sessionCall<T>(config: Omit<RequestConfig, 'token'>, token?: string): Promise<T> {
    return this.http.request<T>({ ...config, token: token ?? this.sessionToken ?? false });
  }
}
