import { useCallback, useMemo } from 'react';
import {
  WalletAddress,
  WalletApiPrices,
  WalletApiUrl,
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
  WalletEncryptedSlot,
  WalletEncryptedSlotRequest,
  WalletFiatCurrency,
  WalletHistoryPeriod,
  WalletImportedSeed,
  WalletImportedSeedList,
  WalletImportedSeedRequest,
  WalletUpsertAddressRequest,
} from '../definitions/wallet-api';
import { CallConfig, useApi } from './api.hook';

/** wallet-api (`/v1/wallet/*`) for the passkey wallet screens. */
export interface WalletApiInterface {
  /** The families the app shows (`GET wallet/config`, public). */
  getConfig: () => Promise<WalletConfig>;
  /** Current prices of the configured source (`GET wallet/prices`, public), e.g. `{ bitcoin: { chf, eur, usd } }`. */
  getPrices: () => Promise<WalletApiPrices>;
  /** BTC price series, at most 120 points (`GET wallet/prices/btc/history`, public). */
  getBtcPriceHistory: (currency: WalletFiatCurrency, period: WalletHistoryPeriod) => Promise<WalletBtcPricePoint[]>;
  getCredentials: () => Promise<WalletCredential[]>;
  /** Signs out (`POST wallet/logout`): wallet-api ends the session of the token; other sessions stay open. */
  logout: () => Promise<void>;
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
    request: WalletBitcoinPrepareRequest,
  ) => Promise<WalletBitcoinPrepare>;
  submitBitcoinSend: (
    blockchain: WalletBitcoinBlockchain,
    request: WalletBitcoinSubmitRequest,
  ) => Promise<WalletBitcoinSubmitResponse>;
  /**
   * Releases a prepared payment that will not be submitted: its coins are free for the next prepare at once. 404
   * `PrepareNotFound`, 409 `PrepareAlreadySubmitted` (never released), 503 `SpendLockBusy` (try again).
   */
  cancelBitcoinSend: (blockchain: WalletBitcoinBlockchain, prepareId: string) => Promise<void>;
  /** Registers a public account descriptor; with `importId` one of an imported seed (M-03 part B). */
  registerBitcoinDescriptor: (
    blockchain: WalletBitcoinBlockchain,
    request: WalletBitcoinDescriptorRequest,
  ) => Promise<WalletBitcoinDescriptorResponse>;
  /** The account's imported seeds: ciphertexts made on the device, opened only there. */
  getImportedSeeds: () => Promise<WalletImportedSeedList>;
  createImportedSeed: (request: WalletImportedSeedRequest) => Promise<WalletImportedSeed>;
  addImportedSeedSlot: (id: string, slot: WalletEncryptedSlotRequest) => Promise<WalletEncryptedSlot>;
  deleteImportedSeed: (id: string) => Promise<void>;
  deleteImportedSeedSlot: (id: string, slotId: string) => Promise<void>;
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

  const getCredentials = useCallback(
    () => sessionCall<WalletCredential[]>({ url: WalletApiUrl.credentials, method: 'GET' }),
    [sessionCall],
  );

  const logout = useCallback(() => sessionCall<void>({ url: WalletApiUrl.logout, method: 'POST' }), [sessionCall]);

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
    (blockchain: WalletBitcoinBlockchain, request: WalletBitcoinPrepareRequest) =>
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

  const registerBitcoinDescriptor = useCallback(
    (blockchain: WalletBitcoinBlockchain, request: WalletBitcoinDescriptorRequest) =>
      sessionCall<WalletBitcoinDescriptorResponse>({
        url: WalletApiUrl.bitcoinDescriptor(blockchain),
        method: 'POST',
        data: request,
      }),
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
    (id: string, slot: WalletEncryptedSlotRequest) =>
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

  return useMemo(
    () => ({
      getConfig,
      getPrices,
      getBtcPriceHistory,
      getCredentials,
      logout,
      getAddresses,
      upsertAddress,
      getBitcoinAccount,
      getBitcoinBalanceHistory,
      getBitcoinFees,
      prepareBitcoinSend,
      submitBitcoinSend,
      cancelBitcoinSend,
      registerBitcoinDescriptor,
      getImportedSeeds,
      createImportedSeed,
      addImportedSeedSlot,
      deleteImportedSeed,
      deleteImportedSeedSlot,
    }),
    [
      getConfig,
      getPrices,
      getBtcPriceHistory,
      getCredentials,
      logout,
      getAddresses,
      upsertAddress,
      getBitcoinAccount,
      getBitcoinBalanceHistory,
      getBitcoinFees,
      prepareBitcoinSend,
      submitBitcoinSend,
      cancelBitcoinSend,
      registerBitcoinDescriptor,
      getImportedSeeds,
      createImportedSeed,
      addImportedSeedSlot,
      deleteImportedSeed,
      deleteImportedSeedSlot,
    ],
  );
}
