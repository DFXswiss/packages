import type {
  WalletDestination,
  WalletPaymentSwap,
  WalletSparkAmountFiat,
  WalletSparkCreateReceiveRequest,
  WalletSparkPayments,
  WalletSparkPaymentsQuery,
  WalletSparkRate,
  WalletSparkReceive,
  WalletSparkSend,
  WalletSparkSends,
  WalletSparkSendsQuery,
  WalletSparkState,
} from './wallet-api';

// The Spark wallet of a device as a screen uses it. `SparkDeviceSession` of `@dfx.swiss/wallet` implements
// `SparkWalletSession`; `useSparkWallet` of `@dfx.swiss/react` takes any object of this shape. The types live here so
// that neither of the two packages depends on the other, and `@dfx.swiss/react` stays free of the Breez SDK.

export type SparkWalletSessionStatus = 'idle' | 'starting' | 'running' | 'paused' | 'retrying' | 'stopped';

/** Why the session stopped for good; a new `connect` is needed. */
export type SparkWalletStopReason =
  | 'disabled'
  | 'locked'
  | 'identity-mismatch'
  | 'address-missing'
  | 'family-disabled'
  | 'unauthorized'
  /** The session was given no wallet account id, so it cannot prove its identity. */
  | 'account-missing'
  /** wallet-api's challenge was not the message of this device's own account, purpose and identity. */
  | 'identity-challenge-invalid'
  /** wallet-api refused the start for want of a proof (`SparkIdentityProofRequired`). */
  | 'identity-proof-required'
  /** wallet-api refused the proof twice, or the signer gave no usable signature (`SparkIdentityProofInvalid`). */
  | 'identity-proof-invalid'
  /** Another account holds a live session on this identity (`SparkIdentityInUse`). */
  | 'identity-in-use';

export interface SparkWalletSessionState {
  status: SparkWalletSessionStatus;
  /** Failed rounds in a row while `retrying`. */
  attempt: number;
  error?: SparkWalletStopReason;
}

/** A destination as the device read it from what the user pasted or scanned. */
export type SparkWalletDestination =
  | { kind: 'spark'; address: string; identityPublicKey: string }
  | { kind: 'bolt11'; invoice: string; amountSats?: number };

/** One payment the user wants to make. */
export interface SparkWalletSendRequest {
  /** What the user pasted or scanned; the device reads it itself. Required unless `lookupId` is given. */
  destination?: string;
  /**
   * Instead of `destination`: the id of a resolved LNURL lookup (`WalletLnurlLookup`, scan to pay). The device
   * reads the lookup from wallet-api, decodes and checks its invoice itself, and pays exactly that invoice; no amount
   * is given with it (the invoice fixes it).
   */
  lookupId?: string;
  /**
   * The raw text the user scanned or pasted. With `lookupId`: read by the device's direct check of the link
   * (`lnurlDirectCheck` of `SparkDeviceSession`), which takes host and id from it, never from a server answer. With
   * `destination`: the device reads it itself and pays only what it reads there (the same invoice or Spark address,
   * the amount of a BIP-21 URI; never a text it reads as an LNURL or a Lightning address), whatever wallet-api's
   * destination answer named (`checkSparkScannedSend` of `@dfx.swiss/wallet`).
   */
  scanned?: string;
  /**
   * Set by `sparkSendRequestOfDestination` when `amountSats` is the amount wallet-api's destination answer named, not
   * one the user entered. The device then sends it only when the scanned text names that amount itself (a BIP-21
   * URI); otherwise the send is refused before it is created (`spark-destination-mismatch`).
   */
  amountFromCode?: boolean;
  /**
   * Instead of `destination` and `lookupId`: the invoice of a Lightning address or an LNURL-pay of a third-party server
   * that the device fetched itself from the callback of the scanned server's pay request, on that host or another
   * public one (owner decision D2; `fetchSparkLnurlInvoice` of
   * `@dfx.swiss/wallet`). The device checks it again (amount, description hash of `metadata`, network, expiry), hands
   * exactly `bolt11` to wallet-api, and signs only a package that pays it. No amount is given with it.
   */
  lnurlInvoice?: SparkWalletLnurlInvoice;
  /** The amount in sats. Not together with `amountFiat`; neither for an invoice that carries its own amount. */
  amountSats?: number;
  /** The amount in fiat instead: wallet-api converts it once, and the user confirms the sats it answers. */
  amountFiat?: WalletSparkAmountFiat;
  /**
   * An optional upper bound for the total (amount plus fee), in sats, checked before the user is asked. Without it
   * the total is fixed by what the user confirms once the send is prepared: the device signs only the package whose
   * amount and fee the confirmation showed. The fee is then bounded by nothing but that confirmation, so the screen
   * must show it.
   */
  maxTotalSats?: number;
  /**
   * A UUID made once per payment intent and used again for every repetition of it, so that a lost answer never creates
   * a second send. The session makes one when it is absent and reports it with the first progress.
   */
  clientRequestId?: string;
  /**
   * The swap through DFX whose deposit this send pays (wallet-api feature `dfxSwap`): wallet-api keeps it with the
   * send, so the wallet shows the payment as a swap from the first second. Every repetition of the intent names the
   * same swap.
   */
  swap?: WalletPaymentSwap;
}

/**
 * The invoice of a third-party LNURL-pay server as the device fetched it itself (owner decision D2): the pay request's
 * URL, host and `metadata` exactly as the server answered, and the BOLT11 of its callback for `amountSats`.
 */
export interface SparkWalletLnurlInvoice {
  kind: 'lnurlPay' | 'lightningAddress' | string;
  /** For a Lightning address: the address in lower case. */
  address?: string;
  /** The URL of the pay request, read from the scanned text on the device. */
  link: string;
  host: string;
  metadata: string;
  bolt11: string;
  amountSats: number;
}

/** What the user confirms before the device signs: exactly these sats, to this destination. */
export interface SparkWalletPreparedSend {
  id: string;
  clientRequestId: string;
  destination: SparkWalletDestination;
  /** The amount of the prepared package, in sats. */
  amountSat: number;
  /** Its fee, in sats. */
  feeSat: number;
  /** `amountSat + feeSat`: what leaves the wallet, and the most the device signs after this confirmation. */
  totalSat: number;
  /**
   * Set when the payment needs a leaf swap first: the value of the wallet's leaves, in sats, that go to the service
   * provider, which sends leaves of the same total back in the denominations the payment needs. Nothing enforces that
   * return, so with a yes the user trusts the service provider with up to this value in this payment; the screen must
   * say so. After the yes the swap runs (stage `swapping`), and the package that follows is signed without a second
   * question when it has exactly this amount and fee. `null` for a payment without a swap.
   */
  swapSats: number | null;
  /** The fiat amount the user entered, when the amount was entered in fiat. */
  amountFiat: WalletSparkAmountFiat | null;
  /** The price wallet-api converted it with; the device checked that `amountSat` is that conversion. */
  rate: WalletSparkRate | null;
  /** For an invoice: when it expires, ISO 8601. */
  invoiceExpiresAt: string | null;
  /** When this package expires, ISO 8601: it must be confirmed and signed before. */
  expiresAt: string;
  /** How often the send was renewed in this call; above 0 the user sees a newer package than before. */
  renewals: number;
  /** For a send of an LNURL lookup: what the device checked and the screen shows; `null` for every other send. */
  lnurl?: SparkWalletLnurlShown | null;
}

/**
 * What the device checked of the offer of an LNURL lookup and what the confirmation shows (README of
 * `@dfx.swiss/wallet`, "Scan to pay"). `description` is the `text/plain` entry of the metadata whose SHA-256 the
 * device found as the invoice's description hash: bound to the invoice. Every field is one the device verified, none
 * is wallet-api's word: `merchant` (the payee) and `fiat` are read from that bound description where it is the DFX
 * API's text of a payment link (`<payee> - <CCY> <amount>`) of a link the device reads as the DFX API's, else `null`;
 * `host` is the host of the scanned text (for a lookup: empty without one).
 */
export interface SparkWalletLnurlShown {
  /** The lookup of wallet-api; empty for an invoice the device fetched itself (`lnurlInvoice`, owner decision D2). */
  lookupId: string;
  kind: string;
  /** For a Lightning address the device fetched itself: the address in lower case. */
  address?: string;
  description: string;
  /** The payee of the DFX API's bound text; `recipientName` is never set by the device (kept for the type). */
  merchant: { displayName?: string; recipientName?: string } | null;
  fiat: { asset: string; amount: number } | null;
  host: string;
  /** The invoice's amount, decoded on the device. */
  amountSats: number;
  /** The payment hash of the invoice: the confirmation pays exactly this invoice. */
  paymentHash: string;
  /** The earliest of the invoice's expiry (decoded on the device) and the offer's, ISO 8601. */
  expiresAt: string;
}

/**
 * The answer to a prepared send: `true` signs it, `false` declines it, `'renew'` asks for a current package and
 * confirms that one again.
 */
export type SparkWalletSendDecision = boolean | 'renew';

/**
 * `verifying`: the user confirmed, and wallet-api asks the passkey for this payment (`transactionPasskeyConfirmation`): the passkey prompt
 * is open. The device signs only after the authenticator answered.
 *
 * `swapping`: the user confirmed a payment that needs a leaf swap (`swapSats` of the prepared send), and the swap with
 * the service provider runs; the package follows and is signed without a second question.
 */
export type SparkWalletSendStage =
  | 'creating'
  | 'preparing'
  | 'confirming'
  | 'verifying'
  | 'swapping'
  | 'signing'
  | 'following';

/**
 * The user's yes to one payment, as the confirm callback of a payment gets it next to what it shows. Safari opens a
 * passkey prompt only inside the user's own gesture, so the prompt must start in the click handler itself, with
 * nothing asynchronous before it. Everything asynchronous (wallet-api's challenge for this payment, bound to it) is
 * therefore done before the confirm step is offered.
 */
export interface WalletPaymentApproval {
  /**
   * Whether this payment is confirmed with the passkey: wallet-api's feature `transactionPasskeyConfirmation` is on
   * and the confirm step holds a challenge bound to exactly what it shows.
   */
  readonly passkeyRequired: boolean;
  /**
   * Call it synchronously in the handler of the confirming click, before the callback answers yes. While
   * `passkeyRequired` it opens the passkey prompt at once: `navigator.credentials.get` has been called when
   * `approve()` returns, unless the challenge has run out: then no prompt opens and the send ends unsigned with
   * `passkey-challenge-expired`. While `passkeyRequired` is false, it opens nothing; call it all the same: for a
   * scanned payment link it also starts the device's own check of the invoice, whether or not a prompt opens. Only the
   * first call counts. A yes without the call is refused (`passkey-not-started`) while `passkeyRequired`, because
   * the prompt could no longer start inside the gesture.
   */
  approve(): void;
}

export interface SparkWalletSendProgress {
  stage: SparkWalletSendStage;
  /** The request id of this payment intent; keep it to repeat the same intent. */
  clientRequestId: string;
  /** The send at wallet-api, once it is known. */
  sendId?: string;
}

/**
 * Where a send ended, or stands:
 * - `published`: paid;
 * - `failed`, `refused`, `expired`: not paid, a new payment may be made;
 * - `unknown`: wallet-api could not tell whether the payment went out and settles it later from the wallet's
 *   payments. It must NOT be made again as a new payment; read it again later;
 * - `pending`: signed and still on its way when the wait ended; not final, follow it again;
 * - `open`: not signed yet (requested or prepared).
 */
export type SparkWalletSendOutcome = 'published' | 'failed' | 'refused' | 'expired' | 'unknown' | 'pending' | 'open';

export interface SparkWalletSendResult {
  send: WalletSparkSend;
  outcome: SparkWalletSendOutcome;
  /** True for `published`, `failed`, `refused` and `expired`: nothing more will happen to this send. */
  final: boolean;
  /** True only for `failed`, `refused` and `expired`: the payment did not go out, a new one may be made. */
  mayPayAgain: boolean;
}

export interface SparkWalletSendOptions {
  /** How long to wait for a prepared package, each time. */
  timeoutMs?: number;
  /** How long to follow the payment after the signature. */
  followTimeoutMs?: number;
  onProgress?: (progress: SparkWalletSendProgress) => void;
  /**
   * The user's cancel before their yes: asked at every step of the send until `confirm` answers `true`, and never
   * after that. Once it answers `true`, `confirm` is not asked (or is answered `false` where it is asking), nothing
   * is confirmed or signed, and the send is closed as `user-declined` as soon as wallet-api has prepared it; the
   * call ends with the code `spark-send-cancelled`. It ends with `spark-timeout` instead when the preparation runs out,
   * with `spark-session-not-running` when the session stops before the send is prepared, with the error of a read that
   * fails, and with the result of a send that turns out signed. From the user's yes on it is no longer asked, so a send
   * that is signed or may be signed is only followed.
   */
  cancelled?: () => boolean;
}

/**
 * What can be done with a send of `GET /wallet/spark/sends` after a reload, by its row alone:
 * - `follow`: the device signed it (`signed`, `publishing`, `unknown`, or any row with `signedAt`). It is only read to
 *   its end (`followSend`); it is never signed, renewed or declined again, and never paid again while it is not final.
 *   A status this client does not know counts as this.
 * - `takeUp`: not signed yet (`requested`, `prepared`) and the row names its `clientRequestId`: `send()` with
 *   {@link sparkSendRequestOfSend} takes the same send up, prepares, checks and confirms it again. The user may
 *   decline it instead.
 * - `declineOnly`: not signed yet, but the row has no `clientRequestId` (a send made without one): it cannot be taken
 *   up through `send()`; it is declined or left to expire. The device's session lists a send this way also when it
 *   holds no record of it, and when it signed a package of it before (`deviceSigned`: it may still complete, so it is
 *   not paid again; a new payment needs a new scan).
 * - `final`: `published`, `failed`, `refused`, `expired`.
 */
export type SparkWalletSendResume = 'follow' | 'takeUp' | 'declineOnly' | 'final';

const FINAL_SEND_STATUSES: readonly string[] = ['published', 'failed', 'refused', 'expired'];
const UNSIGNED_SEND_STATUSES: readonly string[] = ['requested', 'prepared'];

export function sparkSendResume(
  send: Pick<WalletSparkSend, 'status' | 'signedAt' | 'clientRequestId'>,
): SparkWalletSendResume {
  if (FINAL_SEND_STATUSES.includes(send.status)) return 'final';
  if (send.signedAt !== null || !UNSIGNED_SEND_STATUSES.includes(send.status)) return 'follow';
  return typeof send.clientRequestId === 'string' && send.clientRequestId ? 'takeUp' : 'declineOnly';
}

/**
 * The request that takes an unsigned send of the list up again, from its row alone: the destination as stored, the
 * amount as it was entered (`amountFiat` when the amount was entered in fiat, else `amountSats`), the swap through DFX
 * it pays (`dfxSwap`), if any, and the `clientRequestId` of the payment intent, which makes wallet-api answer the same
 * send (another or no swap under the same id is refused there). `undefined` unless the row is
 * `takeUp` ({@link sparkSendResume}). The device does not pay the row's destination and amount: it runs the send as
 * the record it stored when the user started it (`sendRecords` of `SparkDeviceSession`), and lists a send it holds no
 * record of without its request id, so it is decline-only.
 */
export function sparkSendRequestOfSend(
  send: Pick<
    WalletSparkSend,
    'status' | 'signedAt' | 'clientRequestId' | 'destination' | 'amountSats' | 'amountFiat' | 'dfxSwap'
  >,
): SparkWalletSendRequest | undefined {
  if (sparkSendResume(send) !== 'takeUp') return undefined;
  const { destination, amountFiat, amountSats, dfxSwap } = send;
  const intent = { clientRequestId: send.clientRequestId as string, ...(dfxSwap ? { swap: dfxSwap } : {}) };
  if (amountFiat) {
    return { destination, amountFiat: { amount: amountFiat.amount, currency: amountFiat.currency }, ...intent };
  }
  return { destination, ...(typeof amountSats === 'number' ? { amountSats } : {}), ...intent };
}

/**
 * The Spark send of a destination answer (`POST /wallet/destination`), or `undefined` when the Spark family does not
 * pay it (a Bitcoin address, an unknown kind). The amount follows `amountSource`:
 * - `invoice`: the invoice fixes the amount, the send goes without one (what the user entered is not used);
 * - `uri`: the destination itself fixes none and the BIP-21 URI names one: it is sent as `amountSats` (owner decision
 *   of 2026-12-11; the user sees it in the confirmation of the prepared send);
 * - no amount in the answer: the amount the user entered, in sats or in fiat.
 *
 * `scanned`, the text the answer was asked for, goes with the request: the device then pays only what it reads in
 * that text itself, so a destination or an amount of the answer that is not the scanned one is refused before
 * anything is created.
 */
export function sparkSendRequestOfDestination(
  destination: Pick<WalletDestination, 'kind' | 'family' | 'normalized' | 'amountSats' | 'amountSource'>,
  entered: { amountSats?: number; amountFiat?: WalletSparkAmountFiat } = {},
  scanned?: string,
): SparkWalletSendRequest | undefined {
  if (destination.family !== 'spark' || !['bolt11', 'sparkAddress'].includes(destination.kind)) return undefined;
  const request: SparkWalletSendRequest = {
    destination: destination.normalized,
    ...(scanned === undefined ? {} : { scanned }),
  };
  if (destination.amountSource === 'invoice') return request;
  if (destination.amountSats !== undefined) {
    return { ...request, amountSats: destination.amountSats, amountFromCode: true };
  }
  if (entered.amountFiat) return { ...request, amountFiat: entered.amountFiat };
  return { ...request, ...(entered.amountSats === undefined ? {} : { amountSats: entered.amountSats }) };
}

/**
 * How following a receive ended: `paid`; `expired` (the invoice ran out unpaid); `stopped` (the caller stopped it);
 * `none` (nothing to follow: a Spark address, a receive that failed or is not ready, or a wallet-api that does not
 * answer `paid` yet).
 */
export type SparkWalletReceiveOutcome = 'paid' | 'expired' | 'stopped' | 'none';

export interface SparkWalletReceiveResult {
  receive: WalletSparkReceive;
  outcome: SparkWalletReceiveOutcome;
}

export interface SparkWalletFollowReceiveOptions {
  /** How often the receive is read. */
  intervalMs?: number;
  /** Asked before every read: `true` ends the follow (`stopped`), for example when the screen is gone. */
  stopped?: () => boolean;
  /** Called with every answer, the first included. */
  onUpdate?: (receive: WalletSparkReceive) => void;
}

/** The session of a Spark wallet on this device, as far as a screen uses it. */
export interface SparkWalletSession {
  readonly sessionState: SparkWalletSessionState;
  on(event: 'state', listener: (state: SparkWalletSessionState) => void): () => void;
  /** Balance and sync state of the wallet, as wallet-api holds them. */
  state(): Promise<WalletSparkState>;
  payments(query?: WalletSparkPaymentsQuery): Promise<WalletSparkPayments>;
  receive(request: WalletSparkCreateReceiveRequest, options?: { timeoutMs?: number }): Promise<WalletSparkReceive>;
  /**
   * Reads a BOLT11 receive (`GET /wallet/spark/receive/:id`) again and again until it is paid, its invoice has
   * expired, or the caller stops it; it reads nothing while the page is hidden or offline.
   */
  followReceive(id: string, options?: SparkWalletFollowReceiveOptions): Promise<SparkWalletReceiveResult>;
  /**
   * The sends wallet-api lists for the account (`GET /wallet/spark/sends`): the open ones and those that ended in the
   * last 24 hours. The source of truth for an unfinished payment; see {@link sparkSendResume}.
   */
  sends(query?: WalletSparkSendsQuery): Promise<WalletSparkSends>;
  /**
   * Creates (or, for a known `clientRequestId`, takes up) the send, lets the user confirm the prepared package,
   * signs and follows the payment to its end. `confirm` gets what to show and the approval of this payment: call
   * `approval.approve()` in the confirming click itself, then answer `true`.
   */
  send(
    request: SparkWalletSendRequest,
    confirm: (
      prepared: SparkWalletPreparedSend,
      approval: WalletPaymentApproval,
    ) => SparkWalletSendDecision | Promise<SparkWalletSendDecision>,
    options?: SparkWalletSendOptions,
  ): Promise<SparkWalletSendResult>;
  /** Reads a send by its id, for example after a reload. */
  readSend(id: string): Promise<SparkWalletSendResult>;
  /** Follows a signed send by its id until it ends or the wait is over. */
  followSend(id: string, options?: { timeoutMs?: number }): Promise<SparkWalletSendResult>;
  /** Sends an unsigned send back to be prepared again. */
  renewSend(id: string): Promise<WalletSparkSend>;
  /** The user declines a prepared send that is not signed: it is closed as refused (`user-declined`). */
  declineSend(id: string): Promise<WalletSparkSend>;
}
