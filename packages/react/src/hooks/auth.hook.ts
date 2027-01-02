import { useCallback, useMemo } from 'react';
import { Utils } from '@dfx.swiss/core';
import {
  AccountMergeConfirmation,
  AccountMergePreview,
  AddressStatus,
  AuthUrl,
  AuthWalletType,
  InviteConfig,
  KeyPairChallenge,
  LnurlAuth,
  LnurlAuthStatus,
  MailLoginCode,
  SignIn,
  SignMessage,
} from '../definitions/auth';
import { TfaLevel, TfaSetup } from '../definitions/kyc';
import { CallConfig, useApi } from './api.hook';
import { ApiError } from '../definitions/error';

export interface AuthInterface {
  /** Returns only the static sign message; use `getSignInfo` for the single-use sign-in challenge. */
  getSignMessage: (address: string) => Promise<string>;
  /** Returns the static sign message and, when the API issues one, the sign-in challenge with its expiry. */
  getSignInfo: (address: string) => Promise<SignMessage>;
  /**
   * Whether the API knows the address; `signature` is the one over `message` of `getSignInfo`, not over its challenge,
   * and `key` the public key where the chain needs it. It leaves the open session out and opens none.
   */
  addressStatus: (address: string, signature: string, key?: string) => Promise<AddressStatus>;
  /**
   * Signs in with the open session, on 409 once more without it. `accountId` adds the address to exactly this account
   * or fails; `token` is the session to send instead of the open one. With either it sends exactly one request, because
   * a repeat without the session would open a separate account, and a 401 leaves the open session alone.
   * An empty string as `token` counts as given: that one request then sends no session.
   */
  authenticate: (
    address: string,
    signature: string,
    key?: string,
    specialCode?: string,
    wallet?: string,
    ref?: string,
    walletType?: AuthWalletType,
    recommendationCode?: string,
    language?: string,
    challenge?: string,
    accountId?: number,
    token?: string,
  ) => Promise<SignIn>;
  signIn: (
    address: string,
    signature: string,
    key?: string,
    specialCode?: string,
    walletType?: AuthWalletType,
    challenge?: string,
  ) => Promise<SignIn>;
  signUp: (
    address: string,
    signature: string,
    key?: string,
    specialCode?: string,
    wallet?: string,
    ref?: string,
    walletType?: AuthWalletType,
    recommendationCode?: string,
    language?: string,
    challenge?: string,
  ) => Promise<SignIn>;
  signInWithMail: (mail: string, redirectUri?: string, recommendationCode?: string, wallet?: string) => Promise<void>;
  requestMailLoginCode: (
    mail: string,
    redirectUri?: string,
    recommendationCode?: string,
    wallet?: string,
  ) => Promise<MailLoginCode>;
  signInWithMailCode: (secret: string, code: string) => Promise<SignIn>;
  /** What the API offers before a sign-in, among it the key pair login (`keyPairLogin`). */
  getInviteConfig: () => Promise<InviteConfig>;
  /** Requests a single-use challenge for an Ed25519 public key; sign its `message`. */
  requestKeyPairChallenge: (publicKey: string) => Promise<KeyPairChallenge>;
  signInWithKeyPair: (publicKey: string, challenge: string, signature: string) => Promise<SignIn>;
  check2fa: (level?: TfaLevel) => Promise<TfaSetup>;
  setup2fa: (level?: TfaLevel) => Promise<TfaSetup>;
  verify2fa: (token: string) => Promise<void>;
  createLnurlAuth: () => Promise<LnurlAuth>;
  getLnurlAuth: (k1: string) => Promise<LnurlAuthStatus>;
  getMergePreview: (code: string) => Promise<AccountMergePreview>;
  confirmMerge: (code: string) => Promise<AccountMergeConfirmation>;
  rejectMerge: (code: string) => Promise<void>;
}

interface SignUpParams {
  address: string;
  signature: string;
  key?: string;
  specialCode?: string;
  walletId?: number;
  wallet?: string;
  usedRef?: string;
  walletType?: AuthWalletType;
  recommendationCode?: string;
  language?: string;
  challenge?: string;
}

export function useAuth(): AuthInterface {
  const { call } = useApi();

  const getParams = useCallback(
    (
      address: string,
      signature: string,
      key?: string,
      specialCode?: string,
      wallet?: string,
      usedRef?: string,
      walletType?: AuthWalletType,
      recommendationCode?: string,
      language?: string,
      challenge?: string,
    ): SignUpParams => {
      const params: SignUpParams = {
        address,
        signature,
        key,
        usedRef,
        specialCode,
        walletType,
        recommendationCode,
        language,
      };

      if (wallet) {
        const walletId = parseInt(wallet);
        if (!isNaN(walletId)) {
          params.walletId = walletId;
        } else {
          params.wallet = wallet;
        }
      }

      // the API rejects an empty challenge, so it is sent only when there is one
      if (challenge) params.challenge = challenge;

      return params;
    },
    [],
  );

  const getSignInfo = useCallback(
    async (address: string): Promise<SignMessage> => {
      return call<SignMessage>({ url: `${AuthUrl.signMessage}?address=${address}`, method: 'GET' });
    },
    [call],
  );

  const getSignMessage = useCallback(
    async (address: string): Promise<string> => {
      return getSignInfo(address).then((result) => result.message);
    },
    [getSignInfo],
  );

  const addressStatus = useCallback(
    async (address: string, signature: string, key?: string): Promise<AddressStatus> => {
      return call({ url: AuthUrl.addressStatus, method: 'POST', data: { address, signature, key }, token: false });
    },
    [call],
  );

  const authenticate = useCallback(
    async (
      address: string,
      signature: string,
      key?: string,
      specialCode?: string,
      wallet?: string,
      usedRef?: string,
      walletType?: AuthWalletType,
      recommendationCode?: string,
      language?: string,
      challenge?: string,
      accountId?: number,
      token?: string,
    ): Promise<SignIn> => {
      const data = getParams(
        address,
        signature,
        key,
        specialCode,
        wallet,
        usedRef,
        walletType,
        recommendationCode,
        language,
        challenge,
      );
      const config: CallConfig = { url: AuthUrl.auth, method: 'POST', data };

      if (accountId !== undefined || token !== undefined) {
        return call<SignIn>({ ...config, data: { ...data, accountId }, token, skipAuthHandling: true });
      }

      return call<SignIn>(config).catch((e: ApiError) => {
        if (e.statusCode === 409) return call<SignIn>({ ...config, token: false });

        throw e;
      });
    },
    [call, getParams],
  );

  const signIn = useCallback(
    async (
      address: string,
      signature: string,
      key?: string,
      specialCode?: string,
      walletType?: AuthWalletType,
      challenge?: string,
    ): Promise<SignIn> => {
      const data = getParams(
        address,
        signature,
        key,
        specialCode,
        undefined,
        undefined,
        walletType,
        undefined,
        undefined,
        challenge,
      );
      return call({ url: AuthUrl.signIn, method: 'POST', data });
    },
    [call, getParams],
  );

  const signUp = useCallback(
    async (
      address: string,
      signature: string,
      key?: string,
      specialCode?: string,
      wallet?: string,
      usedRef?: string,
      walletType?: AuthWalletType,
      recommendationCode?: string,
      language?: string,
      challenge?: string,
    ): Promise<SignIn> => {
      const data = getParams(
        address,
        signature,
        key,
        specialCode,
        wallet,
        usedRef,
        walletType,
        recommendationCode,
        language,
        challenge,
      );
      return call({ url: AuthUrl.signUp, method: 'POST', data });
    },
    [call, getParams],
  );

  const signInWithMail = useCallback(
    async (mail: string, redirectUri?: string, recommendationCode?: string, wallet?: string): Promise<void> => {
      return call({
        url: AuthUrl.signInWithMail,
        method: 'POST',
        data: { mail, redirectUri, recommendationCode, wallet },
      });
    },
    [call],
  );

  const requestMailLoginCode = useCallback(
    async (
      mail: string,
      redirectUri?: string,
      recommendationCode?: string,
      wallet?: string,
    ): Promise<MailLoginCode> => {
      return call({
        url: AuthUrl.signInWithMail,
        method: 'POST',
        data: { mail, redirectUri, recommendationCode, wallet, withCode: true },
        token: false,
      });
    },
    [call],
  );

  const signInWithMailCode = useCallback(
    async (secret: string, code: string): Promise<SignIn> => {
      return call({
        url: AuthUrl.signInWithMailCode,
        method: 'POST',
        data: { secret, code },
        token: false,
      });
    },
    [call],
  );

  const getInviteConfig = useCallback(async (): Promise<InviteConfig> => {
    return call({ url: AuthUrl.inviteConfig, method: 'GET', token: false });
  }, [call]);

  const requestKeyPairChallenge = useCallback(
    async (publicKey: string): Promise<KeyPairChallenge> => {
      return call({ url: AuthUrl.keyPairChallenge, method: 'POST', data: { publicKey }, token: false });
    },
    [call],
  );

  const signInWithKeyPair = useCallback(
    async (publicKey: string, challenge: string, signature: string): Promise<SignIn> => {
      return call({
        url: AuthUrl.keyPair,
        method: 'POST',
        data: { publicKey, challenge, signature },
        token: false,
      });
    },
    [call],
  );

  const check2fa = useCallback(
    async (level?: TfaLevel): Promise<TfaSetup> => {
      const url = level ? `${AuthUrl.tfa}?level=${level}` : AuthUrl.tfa;
      return call({ url, method: 'GET' });
    },
    [call],
  );

  const setup2fa = useCallback(
    async (level?: TfaLevel): Promise<TfaSetup> => {
      const url = level ? `${AuthUrl.tfa}?level=${level}` : AuthUrl.tfa;
      return call({ url, method: 'POST' });
    },
    [call],
  );

  const verify2fa = useCallback(
    async (token: string): Promise<void> => {
      return call({ url: `${AuthUrl.tfa}/verify`, method: 'POST', data: { token } });
    },
    [call],
  );

  const createLnurlAuth = useCallback(async (): Promise<LnurlAuth> => {
    return call({ url: AuthUrl.lnurl, method: 'POST' });
  }, [call]);

  const getLnurlAuth = useCallback(
    async (k1: string): Promise<LnurlAuthStatus> => {
      return call({ url: `${AuthUrl.lnurlStatus}?k1=${k1}`, method: 'GET' });
    },
    [call],
  );

  const getMergePreview = useCallback(
    async (code: string): Promise<AccountMergePreview> => {
      return call({ url: `${AuthUrl.merge}${Utils.buildQuery({ code })}`, method: 'GET', token: false });
    },
    [call],
  );

  const confirmMerge = useCallback(
    async (code: string): Promise<AccountMergeConfirmation> => {
      return call({ url: AuthUrl.mergeConfirm, method: 'POST', data: { code } });
    },
    [call],
  );

  const rejectMerge = useCallback(
    async (code: string): Promise<void> => {
      return call({ url: AuthUrl.mergeReject, method: 'POST', data: { code }, token: false });
    },
    [call],
  );

  return useMemo(
    () => ({
      getSignMessage,
      getSignInfo,
      addressStatus,
      authenticate,
      signIn,
      signUp,
      signInWithMail,
      requestMailLoginCode,
      signInWithMailCode,
      getInviteConfig,
      requestKeyPairChallenge,
      signInWithKeyPair,
      check2fa,
      setup2fa,
      verify2fa,
      createLnurlAuth,
      getLnurlAuth,
      getMergePreview,
      confirmMerge,
      rejectMerge,
    }),
    [
      getSignMessage,
      getSignInfo,
      addressStatus,
      authenticate,
      signIn,
      signUp,
      signInWithMail,
      requestMailLoginCode,
      signInWithMailCode,
      getInviteConfig,
      requestKeyPairChallenge,
      signInWithKeyPair,
      check2fa,
      setup2fa,
      verify2fa,
      createLnurlAuth,
      getLnurlAuth,
      getMergePreview,
      confirmMerge,
      rejectMerge,
    ],
  );
}
