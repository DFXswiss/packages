export const AuthUrl = {
  signMessage: 'auth/signMessage',
  challenge: 'auth/challenge',
  auth: 'auth',
  signIn: 'auth/signIn',
  signUp: 'auth/signUp',
  signInWithMail: 'auth/mail',
  signInWithMailCode: 'auth/mail/code',
  tfa: 'auth/2fa',
  lnurl: 'lnurla',
  lnurlStatus: 'lnurla/status',
  merge: 'auth/merge',
  mergeConfirm: 'auth/merge/confirm',
  mergeReject: 'auth/merge/reject',
};

export interface MailLoginCode {
  secret: string;
}

export interface SignMessage {
  /** Deprecated static sign message, accepted by the API only during the transition to the challenge. */
  message: string;
  /** Single-use sign-in challenge: sign it verbatim and send it back unchanged with the signature. */
  challenge?: string;
  /** Expiry of `challenge` (ISO date); request a new one after it. */
  challengeExpiryDate?: string;
}

export interface CompanyChallenge {
  challenge: string;
}

export interface SignIn {
  accessToken: string;
}

export interface LnurlAuth {
  k1: string;
  lnurl: string;
}

export type LnurlAuthStatus =
  | {
      isComplete: true;
      accessToken: string;
    }
  | { isComplete: false };

export enum AccountMergeStatus {
  OPEN = 'Open',
  COMPLETED = 'Completed',
  REJECTED = 'Rejected',
  EXPIRED = 'Expired',
}

export enum AccountMergeReason {
  MAIL = 'Mail',
  IBAN = 'Iban',
  IDENT_DOCUMENT = 'IdentDocument',
}

/** Read-only view of an account merge request. Only an open request carries the details. */
export interface AccountMergePreview {
  status: AccountMergeStatus;
  reason?: AccountMergeReason;
  /** Masked addresses of the account that gets added. */
  addresses?: string[];
  /** Masked mail of the account the addresses are added to, left out when there is none. */
  accountMail?: string;
}

export interface AccountMergeConfirmation {
  kycHash: string;
  /** Set only when the caller's session belongs to one of the two accounts. */
  accessToken?: string;
}

export enum AuthWalletType {
  METAMASK = 'MetaMask',
  RABBY = 'Rabby',
  WALLET_BROWSER = 'WalletBrowser',
  TRUST = 'Trust',
  PHANTOM = 'Phantom',
  TRON_LINK = 'TronLink',
  CLI = 'CLI',
  LEDGER = 'Ledger',
  BIT_BOX = 'BitBox',
  TREZOR = 'Trezor',
  ALBY = 'Alby',
  WALLET_CONNECT = 'WalletConnect',
  DFX_TARO = 'DfxTaro',
}
