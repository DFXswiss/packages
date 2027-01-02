export const AuthUrl = {
  signMessage: 'auth/signMessage',
  addressStatus: 'auth/addressStatus',
  challenge: 'auth/challenge',
  auth: 'auth',
  signIn: 'auth/signIn',
  signUp: 'auth/signUp',
  signInWithMail: 'auth/mail',
  signInWithMailCode: 'auth/mail/code',
  keyPair: 'auth/keyPair',
  keyPairChallenge: 'auth/keyPair/challenge',
  inviteConfig: 'auth/invite/config',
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

/** Single-use challenge of the login with an Ed25519 key pair, bound to the public key it was requested for. */
export interface KeyPairChallenge {
  /** Random value to send back with the signature. */
  challenge: string;
  /** The exact text to sign with the private key: its UTF-8 bytes, without a line feed at the end. */
  message: string;
  /** Time after which the challenge is no longer accepted (ISO date). */
  expiry: string;
}

/** What the API offers before a sign-in: its invitation switches and the key pair login. */
export interface InviteConfig {
  /** Invitation links are on: a sign-in may name an invitation wallet. */
  invitation: boolean;
  /** Pending invites are on. */
  pendingInvite: boolean;
  /** The API offers the login with a key pair; an API without it leaves the field out. */
  keyPairLogin?: boolean;
}

export interface SignMessage {
  /** Deprecated static sign message, accepted by the API only during the transition to the challenge. */
  message: string;
  /** Single-use sign-in challenge: sign it verbatim and send it back unchanged with the signature. */
  challenge?: string;
  /** Expiry of `challenge` (ISO date); request a new one after it. */
  challengeExpiryDate?: string;
}

/** Whether the API knows a login address, told only to whoever proves the address with its signature. */
export interface AddressStatus {
  /** False: a sign-in without an account would open a new one for the address. */
  known: boolean;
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
  /** Whether a login key (key pair login) of one of the two accounts opens the merged account afterwards. */
  loginKey?: boolean;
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
  WEB_WALLET = 'WebWallet',
}
