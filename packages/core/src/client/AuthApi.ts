import {
  AddressStatus,
  AuthUrl,
  AuthWalletType,
  SignMessage,
  SignIn,
  LnurlAuth,
  LnurlAuthStatus,
  MailLoginCode,
  KeyPairChallenge,
  InviteConfig,
  AccountMergePreview,
  AccountMergeConfirmation,
  CompanyChallenge,
} from '../definitions/auth';
import { ApiException } from '../definitions/error';
import { TfaLevel, TfaSetup } from '../definitions/kyc';
import { Utils } from '../utils';
import { DfxHttpClient } from './DfxHttpClient';

export interface AuthenticateParams {
  address: string;
  signature: string;
  key?: string;
  specialCode?: string;
  wallet?: string;
  usedRef?: string;
  walletType?: AuthWalletType;
  recommendationCode?: string;
  /** The signed sign-in challenge from `getSignInfo`, unchanged; sent only when given. */
  challenge?: string;
}

/** The account of a sign-in, only for `authenticate`: see there. */
export interface AuthenticateAccount {
  /** Adds the address to exactly this account, or fails. */
  accountId?: number;
  /** The session to send instead of the client's own; with `accountId` a session of that account. */
  token?: string;
}

interface SignUpRequest {
  address: string;
  signature: string;
  key?: string;
  usedRef?: string;
  specialCode?: string;
  walletType?: AuthWalletType;
  recommendationCode?: string;
  walletId?: number;
  wallet?: string;
  challenge?: string;
}

export class AuthApi {
  constructor(private readonly http: DfxHttpClient) {}

  /** Returns only the static sign message; use `getSignInfo` for the single-use sign-in challenge. */
  async getSignMessage(address: string): Promise<string> {
    const result = await this.getSignInfo(address);
    return result.message;
  }

  /**
   * Returns the static sign message and, when the API issues one, the single-use sign-in challenge with its expiry.
   * Sign `challenge` verbatim and pass it unchanged as `challenge` to `authenticate`, `signIn` or `signUp`.
   */
  async getSignInfo(address: string): Promise<SignMessage> {
    const query = Utils.buildQuery({ address });
    return this.http.request<SignMessage>({
      url: `${AuthUrl.signMessage}${query}`,
      method: 'GET',
      token: false,
    });
  }

  async getCompanyChallenge(address: string): Promise<string> {
    const query = Utils.buildQuery({ address });
    const result = await this.http.request<CompanyChallenge>({
      url: `${AuthUrl.challenge}${query}`,
      method: 'GET',
      token: false,
    });
    return result.challenge;
  }

  async signInCompany(address: string, signature: string, key?: string): Promise<SignIn> {
    const data = { address, signature, ...(key === undefined ? {} : { key }) };
    return this.http.request<SignIn>({ url: AuthUrl.signIn, method: 'POST', data, token: false });
  }

  /**
   * Whether the API knows the address; `signature` is the one over `message` of `getSignInfo`, not over its challenge,
   * and `key` the public key where the chain needs it. It leaves the session out and opens none, so a wallet can ask
   * before it signs in.
   */
  async addressStatus(address: string, signature: string, key?: string): Promise<AddressStatus> {
    return this.http.request<AddressStatus>({
      url: AuthUrl.addressStatus,
      method: 'POST',
      data: { address, signature, key },
      token: false,
    });
  }

  /**
   * Authenticate with address + signature. Tries combined auth first,
   * retries without token on 409 (account already exists on different chain).
   *
   * With `accountId` or `token` it sends exactly one request, for that account and with that session: a repeat without
   * the session would open a separate account. A refusal reaches the caller unchanged (`ApiException` with its `code`).
   * An empty string as `token` counts as given: that one request then sends no session.
   */
  async authenticate(params: AuthenticateParams & AuthenticateAccount): Promise<SignIn> {
    const { accountId, token } = params;
    const data = this.buildSignUpParams(params);

    const config = { url: AuthUrl.auth, method: 'POST' as const, data };

    if (accountId !== undefined || token !== undefined) {
      return this.http.request<SignIn>({ ...config, data: { ...data, accountId }, token });
    }

    try {
      return await this.http.request<SignIn>(config);
    } catch (error: unknown) {
      // 409: account exists on different chain — retry without auth token
      if (error instanceof ApiException && error.statusCode === 409) {
        return this.http.request<SignIn>({ ...config, token: false });
      }
      throw error;
    }
  }

  async signIn(params: Omit<AuthenticateParams, 'wallet' | 'usedRef' | 'recommendationCode'>): Promise<SignIn> {
    const data = this.buildSignUpParams(params);
    return this.http.request<SignIn>({ url: AuthUrl.signIn, method: 'POST', data, token: false });
  }

  async signUp(params: AuthenticateParams): Promise<SignIn> {
    const data = this.buildSignUpParams(params);
    return this.http.request<SignIn>({ url: AuthUrl.signUp, method: 'POST', data, token: false });
  }

  async signInWithMail(
    mail: string,
    redirectUri?: string,
    recommendationCode?: string,
    wallet?: string,
  ): Promise<void> {
    return this.http.request({
      url: AuthUrl.signInWithMail,
      method: 'POST',
      data: { mail, redirectUri, recommendationCode, wallet },
      token: false,
    });
  }

  async requestMailLoginCode(
    mail: string,
    redirectUri?: string,
    recommendationCode?: string,
    wallet?: string,
  ): Promise<MailLoginCode> {
    return this.http.request({
      url: AuthUrl.signInWithMail,
      method: 'POST',
      data: { mail, redirectUri, recommendationCode, wallet, withCode: true },
      token: false,
    });
  }

  async signInWithMailCode(secret: string, code: string): Promise<SignIn> {
    return this.http.request({
      url: AuthUrl.signInWithMailCode,
      method: 'POST',
      data: { secret, code },
      token: false,
    });
  }

  /** What the API offers before a sign-in, among it the key pair login (`keyPairLogin`); needs no login. */
  async getInviteConfig(): Promise<InviteConfig> {
    return this.http.request<InviteConfig>({ url: AuthUrl.inviteConfig, method: 'GET', token: false });
  }

  /**
   * Requests a single-use challenge for an Ed25519 public key (32 bytes, base64url without padding).
   * Sign its `message` and pass its `challenge` with the signature to `signInWithKeyPair`.
   */
  async requestKeyPairChallenge(publicKey: string): Promise<KeyPairChallenge> {
    return this.http.request<KeyPairChallenge>({
      url: AuthUrl.keyPairChallenge,
      method: 'POST',
      data: { publicKey },
      token: false,
    });
  }

  /**
   * Signs in with the signature of a challenge (64 bytes, base64url without padding). The first login with a key opens
   * a new account.
   */
  async signInWithKeyPair(publicKey: string, challenge: string, signature: string): Promise<SignIn> {
    return this.http.request<SignIn>({
      url: AuthUrl.keyPair,
      method: 'POST',
      data: { publicKey, challenge, signature },
      token: false,
    });
  }

  async check2fa(level?: TfaLevel): Promise<TfaSetup> {
    const query = Utils.buildQuery({ level });
    return this.http.request<TfaSetup>({ url: `${AuthUrl.tfa}${query}`, method: 'GET' });
  }

  async setup2fa(level?: TfaLevel): Promise<TfaSetup> {
    const query = Utils.buildQuery({ level });
    return this.http.request<TfaSetup>({ url: `${AuthUrl.tfa}${query}`, method: 'POST' });
  }

  async verify2fa(token: string): Promise<void> {
    return this.http.request({ url: `${AuthUrl.tfa}/verify`, method: 'POST', data: { token } });
  }

  async createLnurlAuth(): Promise<LnurlAuth> {
    return this.http.request<LnurlAuth>({ url: AuthUrl.lnurl, method: 'POST', token: false });
  }

  async getLnurlAuth(k1: string): Promise<LnurlAuthStatus> {
    const query = Utils.buildQuery({ k1 });
    return this.http.request<LnurlAuthStatus>({
      url: `${AuthUrl.lnurlStatus}${query}`,
      method: 'GET',
      token: false,
    });
  }

  /** Read-only preview of an account merge request; needs no login. */
  async getMergePreview(code: string): Promise<AccountMergePreview> {
    const query = Utils.buildQuery({ code });
    return this.http.request<AccountMergePreview>({ url: `${AuthUrl.merge}${query}`, method: 'GET', token: false });
  }

  /** Confirms an account merge request; sends the session token when there is one. */
  async confirmMerge(code: string): Promise<AccountMergeConfirmation> {
    return this.http.request<AccountMergeConfirmation>({ url: AuthUrl.mergeConfirm, method: 'POST', data: { code } });
  }

  /** Rejects an account merge request; needs no login. */
  async rejectMerge(code: string): Promise<void> {
    return this.http.request({ url: AuthUrl.mergeReject, method: 'POST', data: { code }, token: false });
  }

  private buildSignUpParams(params: AuthenticateParams): SignUpRequest {
    const data: SignUpRequest = {
      address: params.address,
      signature: params.signature,
      key: params.key,
      usedRef: params.usedRef,
      specialCode: params.specialCode,
      walletType: params.walletType,
      recommendationCode: params.recommendationCode,
    };

    if (params.wallet) {
      const walletId = parseInt(params.wallet);
      if (!isNaN(walletId)) {
        data.walletId = walletId;
      } else {
        data.wallet = params.wallet;
      }
    }

    // the API rejects an empty challenge, so it is sent only when there is one
    if (params.challenge) data.challenge = params.challenge;

    return data;
  }
}
