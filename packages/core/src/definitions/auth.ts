export const AuthUrl = {
  signMessage: 'auth/signMessage',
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
  message: string;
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
  /** Present only when both accounts have to confirm; true when this code is confirmed and the other is missing. */
  waitingForOtherAccount?: boolean;
}

export interface AccountMergeConfirmation {
  /** Set once the accounts are merged. */
  kycHash?: string;
  /** Set only when the caller's session belongs to one of the two accounts. */
  accessToken?: string;
  /** True when the other account still has to confirm; nothing is merged yet. */
  waitingForOtherAccount?: boolean;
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
