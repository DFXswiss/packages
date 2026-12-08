import {
  WalletAddress,
  WalletApiUrl,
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
  WalletBitcoinPrepare,
  WalletBitcoinPrepareRequest,
  WalletBitcoinSubmitRequest,
  WalletBitcoinSubmitResponse,
  WalletBtcPricePoint,
  WalletConfig,
  WalletCredential,
  WalletDiagnostic,
  WalletDiagnosticResponse,
  WalletEncryptedSlot,
  WalletEncryptedSlotRequest,
  WalletEvmRpcRequest,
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
  WalletSessionResponse,
  WalletSparkAnswerRequest,
  WalletSparkCreateReceiveRequest,
  WalletSparkCreateSendRequest,
  WalletSparkPayments,
  WalletSparkPaymentsQuery,
  WalletSparkReceive,
  WalletSparkRefusalRequest,
  WalletSparkSend,
  WalletSparkSendSignatureRequest,
  WalletSparkSignRequests,
  WalletSparkStartSessionRequest,
  WalletSparkState,
  WalletUpsertAddressRequest,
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

  // --- Addresses --------------------------------------------------------------------------------------------

  async upsertAddress(request: WalletUpsertAddressRequest, token?: string): Promise<WalletAddress> {
    return this.sessionCall({ url: WalletApiUrl.addresses, method: 'PUT', data: request }, token);
  }

  async addresses(token?: string): Promise<WalletAddress[]> {
    return this.sessionCall({ url: WalletApiUrl.addresses, method: 'GET' }, token);
  }

  // --- Public data ------------------------------------------------------------------------------------------

  /** The families the app shows; public. */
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
    request: WalletBitcoinPrepareRequest,
    token?: string,
  ): Promise<WalletBitcoinPrepare> {
    return this.sessionCall({ url: WalletApiUrl.bitcoinPrepare(blockchain), method: 'POST', data: request }, token);
  }

  async bitcoinSubmit(
    blockchain: WalletBitcoinBlockchain,
    request: WalletBitcoinSubmitRequest,
    token?: string,
  ): Promise<WalletBitcoinSubmitResponse> {
    return this.sessionCall({ url: WalletApiUrl.bitcoinSubmit(blockchain), method: 'POST', data: request }, token);
  }

  /**
   * Releases a prepared payment that will not be submitted (`POST prepare/:prepareId/cancel`, 204): its coins are free
   * for the next prepare at once. Repeating it answers the same; 404 `PrepareNotFound`, 409 `PrepareAlreadySubmitted`,
   * 503 `SpendLockBusy` (try again).
   */
  async bitcoinCancelPrepare(blockchain: WalletBitcoinBlockchain, prepareId: string, token?: string): Promise<void> {
    return this.sessionCall({ url: WalletApiUrl.bitcoinCancelPrepare(blockchain, prepareId), method: 'POST' }, token);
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

  // --- Imported seeds (bearer; ciphertext made on the device, M-03 part B) ----------------------------------

  async importedSeeds(token?: string): Promise<WalletImportedSeedList> {
    return this.sessionCall({ url: WalletApiUrl.importedSeeds, method: 'GET' }, token);
  }

  async createImportedSeed(request: WalletImportedSeedRequest, token?: string): Promise<WalletImportedSeed> {
    return this.sessionCall({ url: WalletApiUrl.importedSeeds, method: 'POST', data: request }, token);
  }

  async addImportedSeedSlot(
    id: string,
    slot: WalletEncryptedSlotRequest,
    token?: string,
  ): Promise<WalletEncryptedSlot> {
    return this.sessionCall({ url: WalletApiUrl.importedSeedSlots(id), method: 'POST', data: slot }, token);
  }

  async deleteImportedSeed(id: string, token?: string): Promise<void> {
    return this.sessionCall({ url: WalletApiUrl.importedSeedDelete(id), method: 'POST' }, token);
  }

  async deleteImportedSeedSlot(id: string, slotId: string, token?: string): Promise<void> {
    return this.sessionCall({ url: WalletApiUrl.importedSeedSlotDelete(id, slotId), method: 'POST' }, token);
  }

  // --- Spark (bearer; the SDK runs in the sync service, the device signs) ----------------------------------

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

  async sparkCreateSend(request: WalletSparkCreateSendRequest, token?: string): Promise<WalletSparkSend> {
    return this.sessionCall({ url: WalletApiUrl.sparkSends, method: 'POST', data: request }, token);
  }

  async sparkSend(id: string, token?: string): Promise<WalletSparkSend> {
    return this.sessionCall({ url: WalletApiUrl.sparkSend(id), method: 'GET' }, token);
  }

  async sparkSignSend(id: string, request: WalletSparkSendSignatureRequest, token?: string): Promise<WalletSparkSend> {
    return this.sessionCall({ url: WalletApiUrl.sparkSendSignature(id), method: 'POST', data: request }, token);
  }

  /** Closes a prepared send this device will not sign (the user declined, or the package failed the check). */
  async sparkRefuseSend(id: string, request: WalletSparkRefusalRequest, token?: string): Promise<WalletSparkSend> {
    return this.sessionCall({ url: WalletApiUrl.sparkSendRefusal(id), method: 'POST', data: request }, token);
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
