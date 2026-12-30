import type {
  WalletApi,
  WalletApiRefusal,
  WalletBitcoinAccount,
  WalletBitcoinBlockchain,
  WalletBitcoinCancelPrepare,
  WalletBitcoinChildPaysForParentPrepare,
  WalletBitcoinDevicePrepareRequest,
  WalletBitcoinFeeRateChoice,
  WalletBitcoinSpeedUpPrepare,
  WalletBitcoinFees,
  WalletBitcoinPrepare,
  WalletBitcoinPrepareRequest,
  WalletBitcoinSale,
  WalletBitcoinSubmitResponse,
  WalletListEntry,
  WalletSubmitConfirmation,
  WalletTransactionConfirmation,
} from '@dfx.swiss/core';
import { ApiException, walletApiRefusal } from '@dfx.swiss/core';
import { WALLET_API_BITCOIN_BLOCKCHAINS } from '../config/wallet-api';
import type { BitcoinChain } from '../derivation/bitcoin-keys';
import type { BitcoinAccountKeys } from '../derivation/keyring';
import { BITCOIN_ADDRESS_SCAN, findBitcoinKey, KeyRing } from '../derivation/keyring';
import { BitcoinWatchAccount } from '../derivation/watch-account';
import type { BitcoinPsbtSummary, ReplacedBitcoinPayment, SignedBitcoinTransaction } from '../signing/bitcoin-psbt';
import {
  bitcoinOutputScript,
  bitcoinPsbtTxid,
  describeBitcoinPsbt,
  finalizeSignedBitcoinPsbt,
  proveReplacedBitcoinPayment,
  rawTransactionTxid,
  signBitcoinPsbt,
  signedBitcoinPsbtFault,
  signerBitcoinPsbt,
} from '../signing/bitcoin-psbt';
import type { BitcoinPsbtSigner } from '../signing/psbt-signer';
import { bytesToHex } from '../util/bytes';
import { WalletError } from '../util/errors';
import { checkWalletOfAccount, unusedChangeIndexes } from '../wallet-management/xpub-wallet';
import {
  addressList,
  detached,
  ownPayment,
  prepareAnswer,
  sendOptions,
  sendParams,
  sentConfirmation,
  signedPayment,
  submitAnswer,
} from './bitcoin-send-input';
import { verifyBitcoinChildPaysForParentPrepare, verifyBitcoinSpeedUpPrepare } from './bitcoin-speed-up';

/** What every payment names, whoever signs it; amounts in integer satoshis. */
export interface BitcoinPaymentParams {
  destination: string;
  /** Satoshis, or `max` to send everything spendable without change. */
  amount: number | bigint | 'max';
  /**
   * `fast`, `normal` or `slow` (default `normal`, always sent explicitly); ignored when `feeRateSatPerVb` is set.
   * The fee is bounded on this device by the rate `fees()` reports for the choice.
   */
  feeRate?: WalletBitcoinFeeRateChoice;
  /**
   * Explicit fee rate, 0.1..1000 sat/vB in steps of 0.1 ({@link MIN_FEE_RATE}, {@link FEE_RATE_STEP}); the prepared
   * transaction must use exactly this rate.
   */
  feeRateSatPerVb?: number;
  rbf?: boolean;
  includeUnconfirmed?: boolean;
  allowOwnDestination?: boolean;
  /** Refuses a prepared transaction whose fee is higher, in satoshis. */
  maxFee?: number | bigint;
  /**
   * The DFX sale this payment pays (the Sell page of an app): wallet-api keeps it with the payment, so the wallet shows
   * the payment as a sale from the first second, never as a payment to the deposit address. The payout account is
   * masked on the device (`CH…2957`); the full IBAN never goes to wallet-api.
   */
  sale?: WalletBitcoinSale;
}

/** A payment the user asked for, signed by the `keys` of this device; amounts in integer satoshis. */
export interface BitcoinSendParams extends BitcoinPaymentParams {
  /** Own P2WPKH addresses whose UTXOs may be spent (1..50). */
  addresses: string[];
  /** Own address that receives the change. */
  changeAddress: string;
}

/** A payment of a device account (`account` and `signer`); amounts in integer satoshis. */
export interface BitcoinAccountSendParams extends BitcoinPaymentParams {
  /**
   * The account's wallet as the wallet list answers it: wallet-api spends the coins of this wallet and chooses the
   * change, which this device accepts only at a change address `addresses` lists as unused.
   */
  wallet: Pick<WalletListEntry, 'id' | 'descriptor' | 'blockchains' | 'addresses'>;
}

/** What the server prepared, checked against the request and the PSBT itself. */
export interface PreparedBitcoinSend {
  blockchain: WalletBitcoinBlockchain;
  request: WalletBitcoinPrepareRequest;
  prepare: WalletBitcoinPrepare;
  /** Decoded from the PSBT on this device; this is what the confirmation screen shows. */
  summary: BitcoinPsbtSummary;
  /** The fee rate bound the fee was checked against: the requested rate (`exact`) or the `fees()` rate. */
  feeRate: BitcoinFeeRateBound;
  /** Virtual size of the signed transaction, estimated on this device from the PSBT. */
  vsize: BitcoinVsizeEstimate;
}

/** {@link PreparedBitcoinSend} of a device account: prepared by the id of its wallet, checked in the same way. */
export interface PreparedBitcoinAccountSend extends Omit<PreparedBitcoinSend, 'request'> {
  request: WalletBitcoinDevicePrepareRequest;
}

export interface BitcoinFeeRateBound {
  /** sat/vB */
  satPerVb: number;
  /** `true`: the prepared rate must equal `satPerVb`; `false`: it must not exceed it. */
  exact: boolean;
}

/** vsize range of a transaction whose inputs are all P2WPKH: `max` with 72-byte, `min` with 71-byte signatures. */
export interface BitcoinVsizeEstimate {
  min: number;
  max: number;
}

/** Remainder that wallet-api may add to the fee instead of creating change (below the 294 sat P2WPKH dust limit). */
export const MAX_CHANGE_ADDED_TO_FEE = 293;

/**
 * vB by which the lower fee bound may undercut the vsize (estimated here, or reported): the fee must be at least
 * `floor(rate × (vsize − 1)) + changeAddedToFee`. 1 vB is the deviation the reported vsize is allowed as well.
 */
export const FEE_VSIZE_TOLERANCE = 1;

/**
 * Highest explicit `feeRateSatPerVb` wallet-api accepts in a prepare request, in sat/vB. Only the request
 * parameter is limited: the `fees()` class rates and a prepared rate derived from them may be higher.
 */
export const MAX_PREPARE_FEE_RATE = 1000;

/**
 * Lowest fee rate wallet-api uses and accepts, in sat/vB: the minimum relay fee of Bitcoin Core since 29.1 (100
 * sat/kvB). Every fee rate of wallet-api is a multiple of {@link FEE_RATE_STEP} from it.
 */
export const MIN_FEE_RATE = 0.1;

/** wallet-api's fee rates are multiples of this, in sat/vB (0.1, the step of the relay fees of Bitcoin Core 29.1). */
export const FEE_RATE_STEP = 0.1;

/**
 * The incremental relay fee of Bitcoin Core since 29.1, in sat/vB (100 sat/kvB): what a replacement pays for its own
 * size on top of the fee of the transaction it replaces (wallet-api's `INCREMENTAL_RELAY_SAT_PER_VB`).
 */
export const INCREMENTAL_RELAY_FEE_RATE = 0.1;

/** Steps of {@link FEE_RATE_STEP} per sat/vB. */
const FEE_RATE_STEPS_PER_SAT = 10;

/**
 * The rate in steps of {@link FEE_RATE_STEP} (0.2 sat/vB is 2) when it is a finite number that is a whole multiple of
 * the step and at least {@link MIN_FEE_RATE}; undefined otherwise (0, 0.05, 0.15, a string). Fee bounds are computed in
 * these integer steps, so no floating-point error moves them.
 */
export function bitcoinFeeRateSteps(rate: unknown): number | undefined {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return undefined;
  const steps = Math.round(rate * FEE_RATE_STEPS_PER_SAT);
  if (Math.abs(rate * FEE_RATE_STEPS_PER_SAT - steps) >= 1e-6 || !Number.isSafeInteger(steps)) return undefined;
  return steps >= MIN_FEE_RATE * FEE_RATE_STEPS_PER_SAT ? steps : undefined;
}

/**
 * Submitting failed after the transaction was signed. `prepared` and `signed` are kept so the app can call
 * `BitcoinSend.submit(error.prepared, error.signed)` again (same `prepareId`, idempotent on wallet-api); it must
 * never start a new `send()` or `prepare()` for the same payment, which would spend other UTXOs and pay twice.
 *
 * For an answer without `retryable` (a code outside wallet-api's catalog such as 401 `SessionInvalid`, a wallet-api
 * that does not send it, or a proxy):
 * - `submit-unknown`: the outcome is unknown (network error, 5xx, or the server answered with another txid);
 *   the transaction may have been broadcast. Resubmit, or look for `signed.txid` on chain. When its `refusal` is a
 *   refusal of the passkey confirmation (below), do not resubmit: ask `outcome(prepareId)` first.
 * - `submit-refused`: wallet-api refused with a 4xx, and no earlier attempt for this `prepareId` (in this
 *   `BitcoinSend`, or marked with `{ outcomeUnknown: true }`) had an unknown outcome; nothing was broadcast.
 *   After any lost answer for the same `prepareId`, such a 4xx (e.g. 410 `PrepareExpired`, 404 `PrepareNotFound`)
 *   is reported as `submit-unknown`, because the earlier attempt may have broadcast the transaction. The same holds
 *   after a submit this instance saw accepted, and while another submit of the `prepareId` has no answer.
 *
 * `submit-unknown` also ends a call that sent nothing itself, when wallet-api may have the payment from another one:
 * a second confirmation that was declined, a review, a check, `end()` or `cancel()` in such a payment, and
 * `confirmAndSubmit` while another call submits it. The message says which. Such an error has no `confirmation`. A call
 * that never had the signed transaction (it was not signed yet, or a gate the caller asked for by itself) has none to
 * give: its `submit-unknown` is a plain `WalletError`.
 *
 * A wallet-api that owns the payment life cycle answers every code its payment routes raise themselves (its catalog)
 * with `retryable` (`refusal`):
 * - A final refusal (`retryable` false) is the stored outcome of this `prepareId`: `submit-refused`, also after a lost
 *   answer, and also for a final 5xx such as 502 `BroadcastFailed`, which is not retried. The one exception is the
 *   refusal of the passkey confirmation (`TransactionConfirmationRequired`, `TransactionConfirmationInvalid`) after a
 *   lost answer: the earlier attempt may have been queued, so it stays `submit-unknown` (with `refusal`, whose
 *   `userMessage` says that nothing was sent and is not shown; the error's message is the package's own). Ask
 *   `outcome(prepareId)` then instead of submitting again: it answers the queued payment, or 409 `PaymentNotSubmitted`
 *   when nothing was sent.
 * - A retryable refusal on a status the loop retries (408, 429, 5xx, for example 503 `SpendLockBusy`) is retried; one
 *   that outlasts the attempts stays `submit-unknown`.
 * - Any other retryable refusal (for example 409 `PaymentUnresolved`: another payment of the wallet is still being
 *   sent) says nothing about an earlier attempt of this `prepareId`: `submit-refused` when no attempt had an unknown
 *   outcome, else `submit-unknown`, each with `refusal`.
 *
 * A network error or a 5xx without `retryable` stays `submit-unknown`. Show `refusal.userMessage` when there is one,
 * except for a refusal of the passkey confirmation on `submit-unknown` (above); offer to submit again only on
 * `submit-unknown` without such a refusal, or when `refusal.retryable` is true.
 */
export class BitcoinSubmitError<
  P extends SubmittableBitcoinPayment = PreparedBitcoinSend,
  C extends WalletSubmitConfirmation = WalletTransactionConfirmation,
> extends WalletError {
  /** The submit answer, when the server answered with another txid. */
  readonly response?: WalletBitcoinSubmitResponse;
  /** wallet-api's refusal with its user message and retry hint, when wallet-api sent one. */
  readonly refusal?: WalletApiRefusal;
  /**
   * The passkey confirmation the payment was signed after ({@link BitcoinSendCommonOptions.confirmTransaction}), when it
   * had one: `submit(error.prepared, error.signed, { confirmation: error.confirmation })` sends it again, so the same
   * signed payment needs no second ceremony. Its type is the confirmation type `C` of the `BitcoinSend` that threw it
   * (by default the passkey shape `WalletTransactionConfirmation`).
   */
  readonly confirmation?: C;

  constructor(
    code: 'submit-unknown' | 'submit-refused',
    message: string,
    /** A payment (`PreparedBitcoinSend`), a cancellation (`PreparedBitcoinCancel`) or a speed-up (`PreparedBitcoinSpeedUp`). */
    readonly prepared: P,
    readonly signed: SignedBitcoinTransaction,
    options?: {
      cause?: unknown;
      response?: WalletBitcoinSubmitResponse;
      refusal?: WalletApiRefusal;
      confirmation?: C;
    },
  ) {
    super(code, message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.response = options?.response;
    this.refusal = options?.refusal;
    this.confirmation = options?.confirmation;
  }
}

/**
 * The passkey confirmation of one prepared payment (wallet-api feature `transactionPasskeyConfirmation`, the only switch
 * of this confirmation): runs after the user confirmed the final review and before anything is signed. It answers the
 * `confirmation` wallet-api checks at submit (`WalletApiAuth.transactionConfirmation`), or `undefined` when wallet-api
 * has the feature off (`features` of `GET /v1/wallet/config`, an absent switch counts as off): then nothing is sent
 * with the submit and the payment goes as without a gate. No ceremony replaces wallet-api's: there is no confirmation
 * of the device alone. A rejection stops the payment: nothing is signed and the prepared payment is released; a gate
 * that cannot tell the feature's state (the config cannot be read) rejects. When wallet-api switched the feature off
 * after the gate read it as on, its begin answers 403 and `WalletApiAuth.transactionConfirmation` fails closed with
 * `confirmation-unavailable`. The opposite case is not caught here: when the gate reads the feature as off (a stale,
 * forged or faulty config; an absent switch counts as off) while wallet-api has it on, this device signs without a
 * ceremony and submits, and only wallet-api's submit check stops it (403 `TransactionConfirmationRequired`,
 * `submit-refused`, the payment is released). The caller's reading of the config decides whether a ceremony is asked;
 * wallet-api's check at submit is the only enforcement.
 *
 * `payment.txid` is the id of the transaction this device is about to sign, computed on this device from the PSBT it
 * checked ({@link bitcoinPsbtTxid}), never taken from wallet-api's word; the gate passes it on to
 * `WalletApiAuth.transactionConfirmation`, which refuses a challenge that is not bound to exactly this payment.
 *
 * `C` is the shape of the confirmation: by default the passkey assertion (`WalletTransactionConfirmation`, what
 * `WalletApiAuth.transactionConfirmation` answers); the gate of an e-mail session (`emailPasswordConfirmer`) is a
 * `TransactionConfirmer<WalletEmailTransactionConfirmation>`. wallet-api takes either (`WalletSubmitConfirmation`).
 */
export type TransactionConfirmer<C extends WalletSubmitConfirmation = WalletTransactionConfirmation> = (
  payment: ConfirmableBitcoinPayment,
) => Promise<C | undefined>;

/** The prepared payment a passkey confirmation is bound to: its blockchain, `prepareId` and the txid of what is signed. */
export interface ConfirmableBitcoinPayment {
  blockchain: WalletBitcoinBlockchain;
  prepareId: string;
  /** Lower-case hex txid of the transaction this device signs, computed from the checked PSBT. */
  txid: string;
}

/**
 * The caller's check of one prepared transaction between its passkey confirmation and its signature
 * ({@link BitcoinSendKeyOptions.beforeSign}): it gets the prepared payment, cancellation or speed-up the customer
 * confirmed (tell them apart by `direction`, as {@link PreparedBitcoinSpeedUp} has it, or by the flow that runs the
 * instance) and answers `true` while it may still be signed. Anything else refuses: `false` when the transaction has
 * ended (confirmed, replaced or cancelled meanwhile, the offer withdrawn, the wallet-api feature switched off), any
 * other answer, and a throw (fail closed). The check gives the device no new authority: it can only refuse.
 */
export type BeforeSignCheck = (
  prepared: PreparedBitcoinSend | PreparedBitcoinCancel | PreparedBitcoinSpeedUp,
) => boolean | Promise<boolean>;

/** {@link BeforeSignCheck} of an instance with a `signer`, which signs only payments of its account. */
export type BeforeSignAccountCheck = (prepared: PreparedBitcoinAccountSend) => boolean | Promise<boolean>;

/** What `sign` and `submit` need of a prepared payment, cancellation or speed-up. */
export interface SubmittableBitcoinPayment {
  blockchain: WalletBitcoinBlockchain;
  prepare: Pick<WalletBitcoinPrepare, 'prepareId' | 'expiresAt' | 'psbt' | 'txid'>;
}

/** wallet-api's refusals of a submit for its passkey confirmation; it answers them only for a payment it did not queue. */
const CONFIRMATION_REFUSALS: ReadonlySet<string> = new Set([
  'TransactionConfirmationRequired',
  'TransactionConfirmationInvalid',
]);

/** wallet-api's limit of addresses per account request: the receive addresses `receiveAccount` sends. */
export const RECEIVE_ADDRESS_COUNT = 50;

export interface BitcoinSendResult<
  P extends SubmittableBitcoinPayment = PreparedBitcoinSend,
> extends WalletBitcoinSubmitResponse {
  prepared: P;
  signed: SignedBitcoinTransaction;
}

/**
 * The second confirmation of a payment a `signer` signed was declined or failed (`cause`), code `confirmation-failed`:
 * the first one expired while the device was used, or wallet-api refused it. Nothing of the payment is on its way: it was
 * never submitted, or (`message`) wallet-api refused its submit. Nothing is released. A payment that may have been
 * submitted is never this error but a {@link BitcoinSubmitError} `submit-unknown`.
 * `BitcoinSend.confirmAndSubmit(error.prepared, error.signed)` asks again and needs no new signature;
 * `BitcoinSend.cancel(error.prepared.prepare.prepareId)` gives the payment up.
 */
export class BitcoinConfirmationError<
  P extends SubmittableBitcoinPayment = PreparedBitcoinAccountSend,
> extends WalletError {
  constructor(
    readonly prepared: P,
    readonly signed: SignedBitcoinTransaction,
    /** `message`: what became of the payment, as `BitcoinSend` knows it. */
    options: { cause: unknown; message: string },
  ) {
    super('confirmation-failed', options.message, { cause: options.cause });
  }
}

/**
 * What an instance knows of the submits of one prepared payment; there is none until the first one is handed off. Only
 * what the statements about the payment need: the signed transaction itself lives in the run of a call and goes with it.
 */
interface BitcoinSubmitRecord {
  /** The submits that have no answer yet. */
  open: number;
  /**
   * What the answers proved: wallet-api has the payment (which no later answer takes back), refused it, or nothing
   * (`unknown`: a lost answer, another txid, or the caller said so).
   */
  outcome?: 'accepted' | 'refused' | 'unknown';
}

/** Whether wallet-api may have the payment, also from a submit other than the `own` open ones. */
function mayBeSent(record: BitcoinSubmitRecord | undefined, own = 0): boolean {
  return !!record && (record.open > own || record.outcome === 'accepted' || record.outcome === 'unknown');
}

/** Notes what an answer proved; that wallet-api has the payment is never taken back. */
function proved(record: BitcoinSubmitRecord, outcome: BitcoinSubmitRecord['outcome']): void {
  if (record.outcome !== 'accepted') record.outcome = outcome;
}

/** All this class reads of a payment, each value once and before the payment goes to any code of the caller. */
interface BitcoinPaymentFacts {
  readonly blockchain: WalletBitcoinBlockchain;
  readonly prepareId: string;
  readonly expiresAt: string;
  readonly psbt: string;
  readonly txid: string;
}

/**
 * One call of a public method, from before it reads its arguments until the last of its work is done. `end()` and
 * `cancel()` find it here, and it holds what the call knows of its payment.
 */
interface BitcoinSendRun {
  facts?: BitcoinPaymentFacts;
  /** The payment as results and errors carry it; never read, `facts` are. */
  payment?: SubmittableBitcoinPayment;
  /** The signed transaction (`given` as results and errors carry it), until the run is over, ended or given up. */
  signed?: { readonly given: SignedBitcoinTransaction; readonly hex: string; readonly txid: string };
  /** It still reads what the caller handed it, in one tick: an end waits until it is known which payment that is. */
  reading: boolean;
  /** The payments given up while it was not known yet which one this run has. */
  cancelled: Set<string>;
  /** `end()` was called. */
  ended: boolean;
  /** Why it has its payment no more: given up by `cancel()`, or taken over by a later call. */
  lost?: 'cancelled' | 'taken';
  /** Its payment is signed and can still be submitted by the caller, so the run does not give it up by itself. */
  kept: boolean;
  /** Its submit started, so only the answer of the submit says how the payment ended. */
  submitting: boolean;
  /** Its payment was shown for review, so it is signed only before it expires. */
  reviewed: boolean;
  /** It handed a submit off, also one that was refused since: no later confirmation takes the payment from it. */
  handedOff: boolean;
  /** Rejects `stopped`. */
  stop: (error: WalletError) => void;
  stopped: Promise<never>;
}

/**
 * What a run does to the outside, each behind `BitcoinSend.may`: `step` asks for something (a prepare, the review, the
 * gate, the check, the signature), `submit` sends the signed payment, `give up` releases a payment that will not be
 * submitted, and `refused` one whose submit wallet-api refused before it queued anything.
 */
type BitcoinSendEffect = 'step' | 'submit' | 'give up' | 'refused';

/** The public methods a run asks for a step with its payment, so that one the caller replaced on the instance is called. */
type BitcoinSendPaymentStep = 'transactionConfirmation' | 'sign' | 'signAsync' | 'submit';

/** A public method a run asked for a step with its payment, until that method answers ({@link BitcoinSend.hand}). */
interface BitcoinSendHandedStep {
  run: BitcoinSendRun;
  method: BitcoinSendPaymentStep;
  /** The method is the caller's: it may call the package's own one at any time, with the payment it got or a copy. */
  replaced: boolean;
}

function checkUnexpired({ expiresAt }: BitcoinPaymentFacts, now: number): void {
  if (!(now < Date.parse(expiresAt))) {
    throw new WalletError('prepare-expired', 'The prepared transaction expired before its signature');
  }
}

interface BitcoinSendCommonOptions<C extends WalletSubmitConfirmation = WalletTransactionConfirmation> {
  /** `DfxApiClient.wallet`, or a `WalletApi` of its own. */
  api: WalletApi;
  /** Wallet session token; default the token stored on `api`. */
  token?: string;
  /** How many receive and change indexes are searched for own addresses (default 100). */
  scan?: number;
  /** Submit attempts on network errors, 408, 429 and 5xx, within the prepare lifetime (default 6). */
  submitAttempts?: number;
  /** Wait before retry `attempt + 1` of a submit (default 500 ms doubling, at most 8 s). */
  submitBackoffMs?: (attempt: number) => number;
  /** Clock for the prepare expiry (default `Date.now`). */
  now?: () => number;
  /**
   * The gate of every payment this instance signs ({@link TransactionConfirmer}): `send()`, `cancelPayment()` and
   * `speedUp()` run it after `confirm` said yes and before they sign; a rejection releases the prepared payment and signs nothing, and its
   * answer goes to wallet-api with the signed payment. Without it, nothing changes.
   */
  confirmTransaction?: TransactionConfirmer<C>;
}

/** The passkey wallet (and an opened imported seed): the key ring of this device signs. */
export interface BitcoinSendKeyOptions<
  C extends WalletSubmitConfirmation = WalletTransactionConfirmation,
> extends BitcoinSendCommonOptions<C> {
  /** The unlocked ring; its Bitcoin network selects the wallet-api blockchain. */
  keys: KeyRing;
  account?: never;
  signer?: never;
  /**
   * The caller's check between the passkey confirmation and the signature ({@link BeforeSignCheck}): `send()`,
   * `cancelPayment()` and `speedUp()` await it after `confirm` and the passkey gate and before they sign. A refusal (the
   * check said no or threw, the throw as `cause`) signs nothing, releases the confirmed prepare and throws
   * `sign-check-refused`. The device's own re-check of the prepare (`prepare-changed`, `prepare-expired`, see
   * `confirmSignSubmit`) runs with and without it. `submit()` of a signed transaction runs no check.
   */
  beforeSign?: BeforeSignCheck;
}

/** A public-only account (e.g. a hardware wallet): `signer` signs, the device here only checks. */
export interface BitcoinSendSignerOptions<
  C extends WalletSubmitConfirmation = WalletTransactionConfirmation,
> extends BitcoinSendCommonOptions<C> {
  keys?: never;
  /**
   * The account's public keys; its Bitcoin network selects the wallet-api blockchain. A `KeyRing` counts as its public
   * account here: what a signer signs is checked strictly, whatever kind of account this is.
   */
  account: BitcoinAccountKeys;
  signer: BitcoinPsbtSigner;
  /** The caller's check before the signer is asked, as {@link BitcoinSendKeyOptions.beforeSign}. */
  beforeSign?: BeforeSignAccountCheck;
}

export type BitcoinSendOptions<C extends WalletSubmitConfirmation = WalletTransactionConfirmation> =
  | BitcoinSendKeyOptions<C>
  | BitcoinSendSignerOptions<C>;

/**
 * Bitcoin on-chain send over wallet-api: `prepare` on the server, verify and describe the PSBT on this device,
 * sign input `i` with the key of `inputs[i].address`, then `submit`. The server never sees a key; the device
 * never signs a PSBT whose inputs, outputs or txid differ from what the server reported and the user asked, or
 * whose fee is above the requested rate (or the `fees()` rate of the chosen `fast`/`normal`/`slow`) times the
 * vsize estimated on this device, plus a reported dust remainder below 294 sat. Input amounts (and so the fee) are
 * never taken from wallet-api's word: every PSBT input must carry its previous transaction, which must hash to the
 * input's txid and whose output must equal the witness UTXO (see `describeBitcoinPsbt`).
 *
 * A failed submit is never answered with a new prepare: `submit` retries the same `prepareId`, and when the
 * outcome stays unknown it throws {@link BitcoinSubmitError} with `prepared` and `signed`, so the app calls
 * `submit()` again instead of `send()`.
 *
 * With `keys` the ring of this device signs (`sign`). With `account` and `signer` (a public-only account such as a
 * hardware wallet) the same checks run against the account's public keys, and in addition every input and the change
 * output must carry a BIP-32 derivation of the account; `signAsync` hands the checked PSBT to the signer, takes only
 * the verified signature of each input's own key from its answer, finalizes the checked PSBT and requires the
 * prepared txid. Such a payment is prepared from a wallet of the list, by its id ({@link BitcoinAccountSendParams}).
 */
export class BitcoinSend<C extends WalletSubmitConfirmation = WalletTransactionConfirmation> {
  readonly blockchain: WalletBitcoinBlockchain;
  /**
   * The submits this instance handed off, by `prepareId`: the one source of every statement about whether a payment was
   * sent ({@link notSent}). After a lost answer a later 4xx proves nothing.
   */
  private readonly submits = new Map<string, BitcoinSubmitRecord>();
  /** The payments wallet-api confirmed as released: only of these is it said ({@link stopped}). */
  private readonly released = new Set<string>();
  /**
   * With a passkey gate (`confirmTransaction`): the prepared payments the gate confirmed and that are not signed yet,
   * `prepareId` → `txid`. `sign` and `signAsync` sign only such a payment, once.
   */
  private readonly confirmedPayments = new Map<string, string>();
  /** The calls that are not over, for {@link end} and {@link cancel}. */
  private readonly runs = new Set<BitcoinSendRun>();
  /**
   * The one owner of each payment, `prepareId` → run, also of a gate the caller asks for by itself. Only the owner
   * submits and releases ({@link may}). A call that takes a payment over replaces the owner ({@link claim}), and
   * {@link cancel} leaves none.
   */
  private readonly owners = new Map<string, BitcoinSendRun>();
  /** How many calls read their arguments right now ({@link quietly}). */
  private quiet = 0;
  /** The steps that wait for a public method, by the objects it was handed: the payment and the signed transaction. */
  private readonly handed = new Map<object, BitcoinSendHandedStep>();
  /** The ring of `keys`, or with a `signer` the watch-only view of its account, which every check treats strictly. */
  private readonly accountKeys: BitcoinAccountKeys;

  private readonly options: BitcoinSendOptions<C>;

  constructor(given: BitcoinSendOptions<C>) {
    // Read once: what the caller does with its object later changes no payment on its way.
    const options = sendOptions(given);
    this.options = options;
    const account = options.keys ?? options.account;
    if (!account || (!options.keys && typeof options.signer?.signPsbt !== 'function')) {
      throw new WalletError('invalid-options', 'BitcoinSend needs `keys`, or `account` and `signer`');
    }
    this.accountKeys = options.keys ? account : BitcoinWatchAccount.fromKeyRing(account);
    this.blockchain = WALLET_API_BITCOIN_BLOCKCHAINS[this.accountKeys.bitcoinNetwork];
  }

  /** Balance, UTXOs and history of up to 50 own addresses. */
  account(addresses: string[], historyLimit?: number): Promise<WalletBitcoinAccount> {
    return this.options.api.bitcoinAccount(
      this.blockchain,
      historyLimit !== undefined ? { addresses, historyLimit } : { addresses },
      this.options.token,
    );
  }

  /**
   * The account of the wallet's receive addresses with wallet-api's receive scan: this device derives the first
   * {@link RECEIVE_ADDRESS_COUNT} BIP-84 receive addresses (the key material stays here), wallet-api watches only the
   * ones the gap limit needs and answers `receiveIndex`, `receiveAddress` and `receiveAddressReused`, its
   * `unresolvedPayment` and `outgoing`. While `complete` is false, ask again.
   */
  receiveAccount(historyLimit?: number): Promise<WalletBitcoinAccount> {
    const receiveAddresses = Array.from(
      { length: RECEIVE_ADDRESS_COUNT },
      (_, index) => this.accountKeys.bitcoinAddress(0, index).address,
    );
    return this.options.api.bitcoinAccount(
      this.blockchain,
      historyLimit !== undefined ? { receiveAddresses, historyLimit } : { receiveAddresses },
      this.options.token,
    );
  }

  /**
   * The stored outcome of a submitted payment by its `prepareId` alone, without the signed transaction (after a
   * reload, a new login, or a lost answer): `status` `queued`, `broadcast` or `confirmed`. A refusal is wallet-api's
   * `ApiException`; read it with `walletApiRefusal`. 409 `PaymentNotSubmitted`: never received, nothing was sent, and
   * wallet-api ends the prepared payment with this answer (a later submit of it answers 410), so start a new payment.
   * Do not use it as a status check for a payment this device still holds signed: submit that one instead.
   */
  outcome(prepareId: string): Promise<WalletBitcoinSubmitResponse> {
    return this.options.api.bitcoinSubmit(this.blockchain, { prepareId }, this.options.token);
  }

  fees(): Promise<WalletBitcoinFees> {
    return this.options.api.bitcoinFees(this.blockchain, this.options.token);
  }

  /**
   * Prepares the payment on the server and verifies the answer on this device. For `fast`/`normal`/`slow` the
   * current `fees()` rate of that choice is fetched alongside and bounds the fee. When the rate is missing or the
   * device refuses the answer, the prepare is released on wallet-api ({@link cancel}) before the error is thrown.
   *
   * With `keys` the caller names the addresses and the change address ({@link BitcoinSendParams}). With `account` and
   * `signer` it names the wallet of the list ({@link BitcoinAccountSendParams}), which must be this account
   * (`account-mismatch`); wallet-api chooses the coins and the change of that wallet. The other form is
   * `invalid-options` before anything is sent.
   */
  prepare(params: BitcoinAccountSendParams): Promise<PreparedBitcoinAccountSend>;
  prepare(params: BitcoinSendParams): Promise<PreparedBitcoinSend>;
  prepare(
    given: BitcoinSendParams | BitcoinAccountSendParams,
  ): Promise<PreparedBitcoinSend | PreparedBitcoinAccountSend> {
    return this.endable((run) => this.preparePayment(run, given));
  }

  private async preparePayment(
    run: BitcoinSendRun,
    given: BitcoinSendParams | BitcoinAccountSendParams,
  ): Promise<PreparedBitcoinSend | PreparedBitcoinAccountSend> {
    // The payment as asked for now: everything below reads this copy, and nothing of the caller's objects after a wait.
    const params = sendParams(given);
    const { wallet, addresses, changeAddress } = params;
    const ofAccount = !!wallet;
    // By who signs, as everywhere in this class: `keys: null` is a payment of the signer.
    if (ofAccount === !!this.options.keys) {
      throw new WalletError('invalid-options', 'A signer pays from its `wallet`, `keys` pay from their `addresses`');
    }
    if (ofAccount) checkWalletOfAccount(wallet, this.accountKeys);
    const source = ofAccount ? { changeIndexes: unusedChangeIndexes(wallet) } : { addresses, changeAddress };
    // The request goes to the caller with the prepared payment, so it gets a list of its own.
    const request: WalletBitcoinPrepareRequest | WalletBitcoinDevicePrepareRequest = ofAccount
      ? prepareRequest(params, { importId: wallet.id, bip32Derivation: true as const })
      : prepareRequest(params, { addresses: addressList(addresses), changeAddress });
    const includeUnconfirmed = request.includeUnconfirmed === true;
    const rate = request.feeRateSatPerVb;
    const choice = rate === undefined ? request.feeRate : undefined;
    const { api, token } = this.options;
    const { bitcoinPrepare } = api;
    this.start(run, 'step');
    const fees = Promise.allSettled([choice !== undefined ? this.fees() : undefined]);
    // Asked for the fees, the caller's `api` may have ended the run.
    this.start(run, 'step');
    // Both are awaited to the end: a prepare wallet-api made is released when anything else fails.
    const [prepareResult] = await Promise.allSettled([
      bitcoinPrepare.call(api, this.blockchain, detached(request), token),
    ]);
    const [feesResult] = await fees;
    if (prepareResult.status === 'rejected') throw prepareResult.reason;
    // Without a fee bound, or with a PSBT this device refuses, it is never signed: the run releases its coins.
    const prepare = this.made(run, prepareResult.value);
    if (feesResult.status === 'rejected') throw feesResult.reason;
    const feeRate: BitcoinFeeRateBound =
      choice !== undefined
        ? { satPerVb: feeRateOfChoice(feesResult.value, choice), exact: false }
        : { satPerVb: rate as number, exact: true };
    const summary = verifyBitcoinPrepare(this.accountKeys, prepare, {
      blockchain: this.blockchain,
      ...source,
      destination: params.destination,
      amount: params.amount === 'max' ? 'max' : toSats(params.amount, 'amount'),
      feeRate,
      maxFee: params.maxFee === undefined ? undefined : toSats(params.maxFee, 'maxFee'),
      scan: this.options.scan,
      includeUnconfirmed,
    });
    const vsize = estimateBitcoinVsize(summary);
    return { blockchain: this.blockchain, request, prepare, summary, feeRate, vsize } as
      | PreparedBitcoinSend
      | PreparedBitcoinAccountSend;
  }

  /** wallet-api's answer to a prepare of `run`, read once: from now on the run owns the payment, and releases it. */
  private made<T extends SubmittableBitcoinPayment['prepare'] & Parameters<typeof prepareAnswer>[0]>(
    run: BitcoinSendRun,
    answer: T,
  ): T {
    const prepare = prepareAnswer(answer);
    this.know(run, { blockchain: this.blockchain, prepare });
    // Prepared anew: an earlier cancel() of this id was about the payment before.
    if (!run.lost) for (const other of this.runs) other.cancelled.delete(prepare.prepareId);
    this.take(run);
    return prepare;
  }

  /**
   * Releases a prepared payment that will not be submitted (the user declined its review): wallet-api frees its coins
   * for the next prepare at once instead of keeping them reserved for the prepare's lifetime, and a later submit of it
   * is refused (410 `PrepareExpired`). A repeat answers the same. A refusal is wallet-api's `ApiException`: 404
   * `PrepareNotFound`, 409 `PrepareAlreadySubmitted` (a submitted payment is never released). `send()` and `prepare()`
   * call it by themselves, best-effort, for every payment they will not submit: the `fees()` rate of the chosen class
   * is missing or cannot be read, this device refuses the server's PSBT, the user declines or `confirm` throws, or
   * signing fails. 503 `SpendLockBusy` (try again) is passed on like any refusal.
   *
   * Every call of this instance that has the payment ends at its next step, whatever wallet-api answers here
   * (`send-cancelled`), unless its submit started. Its error says "released" only when wallet-api confirmed it.
   */
  async cancel(prepareId: string): Promise<void> {
    // A payment given up is never signed: an unused success of its passkey gate goes with it, and nobody owns it any
    // more, so a gate still running for it records nothing, a signature its signer still has is dropped, and a refused
    // submit asks for no new confirmation.
    this.confirmedPayments.delete(prepareId);
    this.owners.delete(prepareId);
    for (const run of this.runs) {
      if (!run.facts) run.cancelled.add(prepareId);
      else if (run.facts.prepareId === prepareId) {
        run.lost ??= 'cancelled';
        // It only waits for a new confirmation of a signed payment, which nobody needs now.
        if (run.kept) this.halt(run);
      }
    }
    await this.options.api.bitcoinCancelPrepare(this.blockchain, prepareId, this.options.token);
    this.released.add(prepareId);
  }

  /**
   * What `run` is about: read once, before anything else is done with it. `lostBefore`: the caller says that an earlier
   * submit may have arrived; it is recorded with the facts, before anything is said about the payment.
   */
  private know(
    run: BitcoinSendRun,
    payment: SubmittableBitcoinPayment,
    signed?: SignedBitcoinTransaction,
    lostBefore = false,
  ): void {
    const { blockchain, prepare } = payment;
    const { prepareId, expiresAt, psbt, txid } = prepare;
    run.facts = Object.freeze({ blockchain, prepareId, expiresAt, psbt, txid });
    run.payment = payment;
    if (lostBefore) proved(this.recordOf(prepareId), 'unknown');
    if (signed) run.signed = { given: signed, hex: signed.hex, txid: signed.txid };
    if (run.cancelled.has(prepareId)) run.lost = 'cancelled';
    run.reading = false;
  }

  /** The record of the submits of a payment, from now on. */
  private recordOf(prepareId: string): BitcoinSubmitRecord {
    const record: BitcoinSubmitRecord = this.submits.get(prepareId) ?? { open: 0 };
    this.submits.set(prepareId, record);
    return record;
  }

  /** Makes `run` the owner of its payment; whoever had it takes no further step and releases nothing. */
  private claim(run: BitcoinSendRun): void {
    const { prepareId } = run.facts as BitcoinPaymentFacts;
    const owner = this.owners.get(prepareId);
    if (run.lost || owner === run) return;
    if (owner) owner.lost = 'taken';
    this.owners.set(prepareId, run);
    this.released.delete(prepareId);
  }

  /**
   * {@link claim}, but never of a payment whose submit another call handed off, while that submit has no answer or its
   * run still goes on with the payment: the result of that call says how the payment ended.
   */
  private take(run: BitcoinSendRun): void {
    const { prepareId } = run.facts as BitcoinPaymentFacts;
    const owner = this.owners.get(prepareId);
    if (owner !== run && (this.submits.get(prepareId)?.open || (owner?.handedOff && !owner.ended))) {
      throw this.unknown(run, 'Another call submits this payment: wait for its result, do not prepare a new one');
    }
    this.claim(run);
  }

  /** `submit-unknown` of a call without a submit of its own, with the signed payment when the call has it. */
  private unknown(run: BitcoinSendRun, message: string, options?: { cause: unknown }): WalletError {
    if (!run.signed) return new WalletError('submit-unknown', message, options);
    const payment = run.payment as SubmittableBitcoinPayment;
    return new BitcoinSubmitError('submit-unknown', message, payment, run.signed.given, options);
  }

  /**
   * The error of a call that ends without a submit of its own, and the only place that says so. `said` follows `what`
   * only while this instance never handed a submit of the payment off. After a refused submit the text names the
   * refusal; when wallet-api may have the payment, the error is `submit-unknown`, whatever `code` was.
   */
  private notSent(
    run: BitcoinSendRun,
    code: string,
    what: string,
    said: string,
    options?: { cause: unknown },
  ): WalletError {
    const record = run.facts && this.submits.get(run.facts.prepareId);
    if (!record) return new WalletError(code, what + said, options);
    if (!mayBeSent(record)) return new WalletError(code, `${what}: wallet-api refused its submit`, options);
    const submitted = record.outcome === 'accepted' ? 'was submitted' : 'may have been submitted';
    const message = `${what}, but it ${submitted}; ask for its outcome or submit it again, do not prepare a new one`;
    return this.unknown(run, message, options);
  }

  /** Why a run that was ended, given up or taken over goes no further. */
  private stopped(run: BitcoinSendRun, options?: { cause: unknown }): WalletError {
    if (run.ended) {
      return this.notSent(run, 'sign-check-refused', 'The payment was ended', ': nothing was sent', options);
    }
    // The later call may still send it, so nothing is said about that here.
    if (run.lost === 'taken') return this.notSent(run, 'send-cancelled', 'A later call has the payment', '', options);
    if (this.released.has((run.facts as BitcoinPaymentFacts).prepareId)) {
      return this.notSent(run, 'send-cancelled', 'The payment was released', ': nothing was sent', options);
    }
    const said =
      ' here: nothing was sent. wallet-api has not confirmed its release: its coins come free with another cancel() or when the prepared payment expires';
    return this.notSent(run, 'send-cancelled', 'The payment was cancelled', said, options);
  }

  /** Tells the caller of `run` at once that it was stopped, and drops its signed payment; a started submit goes on. */
  private halt(run: BitcoinSendRun): void {
    if (this.quiet || run.submitting || run.reading) return;
    run.stop(this.stopped(run));
    run.signed = undefined;
  }

  /**
   * Reads what arguments say about an earlier submit and records it, in one tick. An end or a cancel out of them waits
   * until then with its statement, for every call: any of them may turn out to be about this payment.
   */
  private quietly(read: () => void): void {
    this.quiet++;
    try {
      read();
    } finally {
      this.quiet--;
      for (const run of this.runs) if (run.ended || (run.lost === 'cancelled' && run.kept)) this.halt(run);
    }
  }

  /**
   * The one guard of everything a run does to the outside ({@link BitcoinSendEffect}). It is asked immediately before
   * the effect, in the same tick: what a callback, a clock, a getter of the caller or an answer gives is read before, so
   * nothing can end the run or take its payment in between. From the moment it allows the submit, {@link end} leaves the
   * payment to the answer of the submit.
   */
  private may(run: BitcoinSendRun, effect: BitcoinSendEffect): boolean {
    if (effect === 'step' || effect === 'submit') {
      if (run.ended || run.lost) return false;
      if (effect === 'submit') {
        // Whoever submits the payment owns it.
        this.claim(run);
        Object.assign(run, { submitting: true, handedOff: true });
      }
      return true;
    }
    // Only the owner releases, and it does not give up a payment wallet-api may have.
    const prepareId = run.facts?.prepareId as string;
    if (this.owners.get(prepareId) !== run) return false;
    return effect === 'refused' || (!run.submitting && !run.kept && !mayBeSent(this.submits.get(prepareId)));
  }

  /** {@link may} for a step or the submit; says why when it is refused. */
  private start(run: BitcoinSendRun, effect: 'step' | 'submit'): void {
    if (!this.may(run, effect)) throw this.stopped(run);
  }

  /** {@link cancel} for the owner of a payment, without its failures: the coins come free at the prepare's expiry anyway. */
  private async release(run: BitcoinSendRun, effect: 'give up' | 'refused'): Promise<void> {
    if (!this.may(run, effect)) return;
    try {
      await this.cancel((run.facts as BitcoinPaymentFacts).prepareId);
    } catch {
      // Nothing to do: the prepare expires by itself.
    }
  }

  /**
   * Registers a call, as the first act of its method: before it reads an argument, {@link end} and {@link cancel} reach
   * it. `reading`: its payment comes with the arguments.
   */
  private open(reading: boolean): BitcoinSendRun {
    let stop!: (error: WalletError) => void;
    const stopped = new Promise<never>((_, reject) => {
      stop = reject;
    });
    // Whoever waits for it hears it; a call that is over needs nobody to.
    stopped.catch(() => undefined);
    const state = { ended: false, kept: false, submitting: false, reviewed: false, handedOff: false };
    const run: BitcoinSendRun = { ...state, reading, cancelled: new Set(), stop, stopped };
    this.runs.add(run);
    return run;
  }

  /** The call is over: it owns nothing, and nothing of it stays, its signed payment least of all. */
  private close(run: BitcoinSendRun): void {
    this.runs.delete(run);
    for (const [prepareId, owner] of this.owners) {
      if (owner === run) this.owners.delete(prepareId);
    }
    run.signed = undefined;
  }

  /**
   * One call as a run: when it is stopped its caller is told at once, and `work` goes on to its next effect, which `may`
   * refuses. The run counts until then, so it still releases a payment it owns, here and only once.
   */
  private async endable<T>(work: (run: BitcoinSendRun) => Promise<T>, reading = false): Promise<T> {
    const run = this.open(reading);
    const working = async () => {
      try {
        const value = await work(run);
        // Stopped in the tick its work was done: nothing was sent yet, so it ends as if it had been stopped before.
        if (!run.handedOff) this.start(run, 'step');
        return value;
      } catch (error) {
        // Not submitted (declined, refused, not signed, ended): its coins are free again at once. `may` knows what is
        // somebody else's, kept or submitted already.
        await this.release(run, 'give up');
        throw error;
      } finally {
        this.close(run);
      }
    };
    return await Promise.race([run.stopped, working()]);
  }

  /**
   * Asks the public `method` for a step of `run` with `payment`, an object of its own. The method may be the caller's,
   * replaced on the instance: whenever it calls the package's one before it answers, that is this step of `run`, under
   * its guard and with what `run` knows of the payment, whatever became of `payment` ({@link stepOf}). A submit is known
   * by the `signed` transaction as well.
   */
  private hand<T>(
    run: BitcoinSendRun,
    method: BitcoinSendPaymentStep,
    payment: SubmittableBitcoinPayment,
    step: () => T | Promise<T>,
    signed?: SignedBitcoinTransaction,
  ): Promise<T> {
    const replaced = this[method] !== BitcoinSend.prototype[method];
    const given = signed ? [payment, signed] : [payment];
    return this.during(run, async () => {
      for (const one of given) this.handed.set(one, { run, method, replaced });
      try {
        return await step();
      } finally {
        for (const one of given) this.handed.delete(one);
      }
    });
  }

  /** The run that handed `given` to `method`, known by the object without reading it; undefined for any other call. */
  private stepOf(method: BitcoinSendPaymentStep, given: object | undefined): BitcoinSendRun | undefined {
    const step = given && this.handed.get(given);
    return step?.method === method ? step.run : undefined;
  }

  /**
   * The run `method` is a step of when a replaced method called it with copies: the newest one that waits for it with the
   * payment of `own`.
   */
  private stepOfCopy(method: BitcoinSendPaymentStep, own: BitcoinSendRun): BitcoinSendRun | undefined {
    const { prepareId } = own.facts as BitcoinPaymentFacts;
    const steps = [...this.handed.values()].filter(
      (step) =>
        step.replaced && step.method === method && (step.run.facts as BitcoinPaymentFacts).prepareId === prepareId,
    );
    return steps.pop()?.run;
  }

  /** A public method with a prepared payment: a step of the run that asked for it, or a run of its `own`. */
  private withPayment<T>(
    method: BitcoinSendPaymentStep,
    prepared: SubmittableBitcoinPayment,
    work: (run: BitcoinSendRun, own: boolean) => Promise<T>,
    submitted?: { signed: SignedBitcoinTransaction; lostBefore: () => boolean },
  ): Promise<T> {
    const asking = this.stepOf(method, prepared) ?? this.stepOf(method, submitted?.signed);
    if (asking) return work(asking, false);
    return this.endable((run) => {
      this.quietly(() => this.know(run, prepared, submitted?.signed, submitted?.lostBefore()));
      const step = this.stepOfCopy(method, run);
      if (!step) return work(run, true);
      // The run that asked is the one that is ended or given up.
      this.runs.delete(run);
      return work(step, false);
    }, true);
  }

  /**
   * The passkey gate of one prepared payment ({@link BitcoinSendCommonOptions.confirmTransaction}), as `send()`,
   * `cancelPayment()` and `speedUp()` run it after the review and before they sign; another flow that signs a prepared
   * payment of wallet-api calls it the same way:
   * `const confirmation = await send.transactionConfirmation(prepared)`, then signs and passes
   * `{ confirmation }` to {@link submit}. `undefined` without a gate. The gate gets the txid this device computes from
   * the PSBT it checked ({@link bitcoinPsbtTxid}); a PSBT whose txid is not the prepared one is `txid-mismatch` before
   * the gate runs. When the gate rejects, the prepared payment is released on wallet-api and the error is thrown:
   * nothing may be signed then. A gate that answers `undefined` (wallet-api has the feature off) is a success without a
   * confirmation to send. With a gate, {@link sign} and
   * {@link signAsync} sign only a payment whose gate succeeded on this instance (same `prepareId`, and both the prepared
   * `txid` and the txid of the PSBT handed to them are the confirmed one), once: every other signature is
   * `confirmation-required`.
   * Releasing the payment ({@link cancel}) drops an unused success. A gate that is still open when its payment is
   * given up (the app cancels while the passkey dialog is open), or when a later call takes the payment over (another
   * gate, {@link confirmAndSubmit}, {@link submit}), counts for nothing any more: it records no success
   * (`send-cancelled`), and when it rejects it releases nothing. While another call submits the payment, no gate is
   * asked: `submit-unknown`. {@link end} ends it like a payment that was declined.
   */
  transactionConfirmation(prepared: SubmittableBitcoinPayment): Promise<C | undefined> {
    const gate = this.options.confirmTransaction;
    if (!gate) return Promise.resolve(undefined);
    return this.withPayment('transactionConfirmation', prepared, async (run, own) => {
      // Taken before it is asked whether the call was ended: then it releases the payment, like any other end.
      if (own) this.take(run);
      try {
        this.start(run, 'step');
        const { blockchain, prepareId, psbt, txid: reported } = run.facts as BitcoinPaymentFacts;
        // A new gate voids an earlier success of the same payment: only a success of this one may be signed.
        this.confirmedPayments.delete(prepareId);
        const txid = preparedTxid(reported, psbt);
        const confirmation = await this.during(run, () => gate({ blockchain, prepareId, txid }));
        // Given up, or taken over by a later call, while the gate was open: its success is never recorded.
        this.start(run, 'step');
        this.confirmedPayments.set(prepareId, txid);
        return confirmation;
      } catch (error) {
        // Before the error, also as a step of a flow: whoever catches it cannot go on with this payment.
        await this.release(run, 'give up');
        throw error;
      }
    });
  }

  /**
   * With a passkey gate, takes the gate's success for exactly this prepared payment (one signature per success): the
   * recorded txid must be the prepared `txid` and the txid of these PSBT bytes, so a `prepared` object whose PSBT
   * changed after the gate is `confirmation-required` before any key or signer sees it. A PSBT that is no string (bytes
   * a caller could still change) is `confirmation-required` as well. Without a gate nothing is checked. The caller signs
   * exactly the returned bytes.
   */
  private takeConfirmation({ prepareId, txid, psbt }: BitcoinPaymentFacts): string {
    if (!this.options.confirmTransaction) return psbt;
    const recorded = this.confirmedPayments.get(prepareId);
    // Only an immutable string: bytes (which the PSBT helpers also take) could be changed by a caller while a hardware
    // signer waits, after this check.
    if (typeof psbt !== 'string' || recorded !== txid.toLowerCase() || recorded !== psbtTxidOrUndefined(psbt)) {
      throw new WalletError(
        'confirmation-required',
        'This payment was not confirmed with the passkey: run transactionConfirmation() first',
      );
    }
    this.confirmedPayments.delete(prepareId);
    return psbt;
  }

  /**
   * What `run` signs: the PSBT the gate confirmed, and its prepared txid. A payment that was shown for review must not
   * have expired by now, also when a replaced method waited before it asked for the signature.
   */
  private toSign(run: BitcoinSendRun): { psbt: string; txid: string } {
    const facts = run.facts as BitcoinPaymentFacts;
    const now = run.reviewed ? this.now() : undefined;
    this.start(run, 'step');
    if (now !== undefined) checkUnexpired(facts, now);
    return { psbt: this.takeConfirmation(facts), txid: facts.txid };
  }

  /**
   * Signs the verified PSBT locally with `keys`; the signed transaction must have the prepared txid. With a `signer`
   * it throws `async-signer`: use {@link signAsync}. With a passkey gate only after its success for this payment and
   * this PSBT ({@link transactionConfirmation}), else `confirmation-required`.
   */
  sign(prepared: SubmittableBitcoinPayment): SignedBitcoinTransaction {
    const asking = this.stepOf('sign', prepared);
    const run = asking ?? this.open(true);
    try {
      const { keys, scan } = this.options;
      if (!keys) throw new WalletError('async-signer', 'This send signs through its signer: use signAsync()');
      if (!asking) this.know(run, prepared);
      const { psbt, txid } = this.toSign(asking ?? this.stepOfCopy('sign', run) ?? run);
      return checkTxid(txid, signBitcoinPsbt(keys, psbt, scan));
    } finally {
      if (!asking) this.close(run);
    }
  }

  /**
   * Signs the verified PSBT: with `keys` as {@link sign}; with a `signer` it passes a PSBT of the same transaction with
   * the proven derivations alone (`signerBitcoinPsbt`) and its checked context to the signer and takes only the verified
   * signature of each input's own key from the answer (`finalizeSignedBitcoinPsbt`). A PSBT whose txid is not the
   * prepared one is `txid-mismatch` before the signer is asked, with and without a gate. With a passkey gate the signer
   * is asked only after the gate's success for this payment and this PSBT, else `confirmation-required`. A signature that
   * comes after {@link end} or {@link cancel} is dropped. Called by itself it releases nothing.
   */
  signAsync(prepared: SubmittableBitcoinPayment): Promise<SignedBitcoinTransaction> {
    return this.withPayment('signAsync', prepared, async (run) => {
      const { keys, scan } = this.options;
      if (keys) return this.hand(run, 'sign', prepared, () => this.sign(prepared));
      const { psbt: confirmed, txid } = this.toSign(run);
      const { psbt, ...checked } = signerBitcoinPsbt(this.accountKeys, confirmed, scan);
      // Before the device is asked: the user confirms on it only what can be submitted.
      preparedTxid(txid, psbt);
      const signer = this.options.signer as BitcoinPsbtSigner;
      const { signPsbt } = signer;
      const network = this.accountKeys.bitcoinNetwork;
      const account = this.accountKeys.bitcoinAccount();
      this.start(run, 'step');
      let signedPsbt: string;
      try {
        signedPsbt = await this.during(run, () => signPsbt.call(signer, psbt, { network, account, ...checked }));
      } catch (cause) {
        // Given up while the signer had it, which may be why the signer failed.
        if (run.lost) throw this.stopped(run, { cause });
        throw cause;
      }
      this.start(run, 'step');
      return checkTxid(txid, finalizeSignedBitcoinPsbt(this.accountKeys, psbt, signedPsbt, scan));
    });
  }

  /**
   * Submits the signed transaction (raw hex) under the same `prepareId`; wallet-api answers a repeat with
   * `alreadySubmitted: true` and broadcasts at most once. Retries network errors (status 0), 408, 429 and 5xx with
   * backoff, at most `submitAttempts` times and only while the prepare is valid; a refusal with `retryable` false is
   * never retried. Throws {@link BitcoinSubmitError}: `submit-refused` with `refusal` for a final refusal (wallet-api's
   * stored outcome, also after a lost answer); a retryable refusal on a status this loop retries (408, 429, 5xx) is
   * retried; any other retryable refusal (409 `PaymentUnresolved`) and any 4xx without `retryable` are
   * `submit-refused` when no attempt for this `prepareId` had an unknown outcome before, else `submit-unknown`;
   * `submit-unknown` also when the outcome stays unknown or the server answers with another txid. Never call `send()` again for the same payment; submit
   * the same payment again only on `submit-unknown` or when `refusal.retryable` is true.
   *
   * Every kind of submit (a payment, a cancellation, a speed-up) can be refused with 410 `PrepareExpired` (final:
   * `submit-refused`) also when one of its inputs is an unconfirmed output of a version of a payment that is out of
   * date, because a newer speed-up or cancellation of that payment is queued, broadcast or in a block: nothing was
   * sent, so the app starts a new payment (or speed-up) from a fresh account answer.
   *
   * Unknown outcomes are remembered per `prepareId` in this instance, and an accepted submit and one without an answer
   * yet count like them: a later refusal then does not prove that nothing was sent. When resuming with a new instance
   * (e.g. after a reload), pass `{ outcomeUnknown: true }` if an earlier attempt ended in `submit-unknown`.
   *
   * `confirmation`: the passkey confirmation the payment was signed after ({@link transactionConfirmation}); every
   * attempt sends the same one, and a {@link BitcoinSubmitError} keeps it for the next `submit()` of the same payment,
   * which needs no second ceremony (wallet-api answers a payment it queued already without one). wallet-api's refusal of
   * the confirmation (`TransactionConfirmationRequired`, `TransactionConfirmationInvalid`) is `submit-refused` and
   * releases the payment only while no attempt for this `prepareId` had an unknown outcome; after one it is
   * `submit-unknown` with `refusal` and releases nothing, because the earlier attempt may have been queued: ask
   * {@link outcome} (409 `PaymentNotSubmitted`: nothing was sent) instead of submitting the same payment again. Its
   * message is the package's unknown-outcome message, and the `userMessage` of its `refusal` (which says that nothing
   * was sent) must not be shown. With a `signer` and a gate, `TransactionConfirmationInvalid` releases nothing: the same
   * signed payment goes with a new confirmation ({@link confirmAndSubmit}). `expiresAt` of a confirmation stays on the
   * device.
   *
   * `send()`, `cancelPayment()`, `speedUp()` and `confirmAndSubmit()` submit through this method of the instance: a
   * caller that replaces it (`send.submit = …`) sees their submits too, and what it answers or throws is what they go on
   * with.
   */
  submit<P extends SubmittableBitcoinPayment = PreparedBitcoinSend>(
    prepared: P,
    signed: SignedBitcoinTransaction,
    submitOptions?: { outcomeUnknown?: boolean; confirmation?: C },
  ): Promise<WalletBitcoinSubmitResponse> {
    let unknown: boolean | undefined;
    // Read once and first, whoever this call turns out to be a step of.
    const lostBefore = () => (unknown ??= submitOptions?.outcomeUnknown === true);
    const work = async (run: BitcoinSendRun, own: boolean) => {
      // The run that asked for this submit says itself whether it still keeps its payment.
      if (own) run.kept = true;
      else {
        this.quietly(() => {
          if (lostBefore()) proved(this.recordOf((run.facts as BitcoinPaymentFacts).prepareId), 'unknown');
        });
      }
      const confirmation = submitOptions?.confirmation;
      this.start(run, 'step');
      return this.submitSigned(run, confirmation);
    };
    return this.withPayment('submit', prepared, work, { signed, lostBefore });
  }

  /**
   * Submits the signed payment of `run`, which takes it over from any other call. Every submit that was handed off
   * records its own answer, also when the payment has another owner by then: what wallet-api answered is a fact about the
   * payment, and the record would say something false without it.
   */
  private async submitSigned(run: BitcoinSendRun, confirmation: C | undefined): Promise<WalletBitcoinSubmitResponse> {
    // Read once: every attempt sends the same, whatever the caller does with its objects in between.
    const { blockchain, prepareId, expiresAt: expiry } = run.facts as BitcoinPaymentFacts;
    const { given: signed, hex, txid } = run.signed as NonNullable<BitcoinSendRun['signed']>;
    const prepared = run.payment as SubmittableBitcoinPayment;
    const attempts = Math.max(1, Math.floor(this.options.submitAttempts ?? 6));
    const backoff = this.options.submitBackoffMs ?? ((attempt: number) => Math.min(500 * 2 ** attempt, 8000));
    const now = this.options.now ?? Date.now;
    const expiresAt = Date.parse(expiry);
    const kept: { confirmation?: C } = confirmation ? { confirmation } : {};
    const sent = confirmation ? { confirmation: detached(sentConfirmation(confirmation)) } : {};
    const { api, token } = this.options;
    const { bitcoinSubmit } = api;

    // Once for all attempts: the first one may be queued although its answer was lost, so nothing stops the next ones.
    this.start(run, 'submit');
    const record = this.recordOf(prepareId);
    record.open++;
    // Whether wallet-api may have the payment already, so that a refusal of this attempt does not prove the contrary.
    const maybeSent = () => mayBeSent(record, 1);
    try {
      for (let attempt = 0; ; attempt++) {
        let result: WalletBitcoinSubmitResponse;
        try {
          const request = { prepareId, transactionHex: hex, ...detached(sent) };
          result = submitAnswer(await bitcoinSubmit.call(api, blockchain, request, token));
        } catch (error) {
          const status = error instanceof ApiException ? error.statusCode : undefined;
          const retryable = status !== undefined && (status === 0 || status === 408 || status === 429 || status >= 500);
          const refusal = walletApiRefusal(error);
          // A final refusal is wallet-api's stored outcome of this prepareId, also after a lost answer.
          if (refusal && !refusal.retryable) {
            const confirmationRefused = CONFIRMATION_REFUSALS.has(refusal.code);
            // After a lost answer for this prepareId, or while another submit of it is open, a refused confirmation
            // proves nothing: the other attempt may still be on its way to wallet-api's queue (it used the confirmation
            // up, so this attempt finds it used). The outcome stays unknown and nothing is released;
            // `outcome(prepareId)` tells what wallet-api holds. wallet-api's sentence ("… Nothing was sent.") does not
            // hold then, so the message is the package's own.
            if (confirmationRefused && maybeSent()) {
              throw new BitcoinSubmitError(
                'submit-unknown',
                'The transaction may have been broadcast; ask for its outcome, do not prepare a new one',
                prepared,
                signed,
                { cause: error, refusal, ...kept },
              );
            }
            proved(record, 'refused');
            // wallet-api refused the passkey confirmation (feature `transactionPasskeyConfirmation`) of a payment with
            // no earlier lost answer: it checks it only for a payment it has not queued, so nothing was sent, and the
            // prepared payment is released at once. Only an instance with a gate, or a submit that carried a
            // confirmation, does so: without either, a refused submit keeps the prepared payment as every other final
            // refusal does. A payment a signer signed is kept as well while a new confirmation can still submit it.
            const released = confirmationRefused && !this.keepsRefusedConfirmation(refusal);
            if (released && (this.options.confirmTransaction || confirmation)) {
              await this.release(run, 'refused');
            }
            throw new BitcoinSubmitError('submit-refused', refusal.userMessage, prepared, signed, {
              cause: error,
              refusal,
              ...kept,
            });
          }
          // A refusal that is not final (409 `PaymentUnresolved`, or a 4xx without `retryable`), on a status this loop
          // does not retry. After a lost answer, an accepted submit, or with another one open, it does not prove that
          // nothing was broadcast.
          if (!retryable && (refusal || status !== undefined)) {
            if (!maybeSent()) {
              proved(record, 'refused');
              const message = refusal?.userMessage ?? 'wallet-api refused the transaction';
              throw new BitcoinSubmitError('submit-refused', message, prepared, signed, {
                cause: error,
                refusal,
                ...kept,
              });
            }
            throw new BitcoinSubmitError(
              'submit-unknown',
              'The transaction may have been broadcast; submit it again, do not prepare a new one',
              prepared,
              signed,
              { cause: error, refusal, ...kept },
            );
          }
          // Network error, 5xx or anything that is not an API answer: the server may have broadcast it.
          proved(record, 'unknown');
          const wait = Math.max(0, backoff(attempt));
          const expired = !Number.isFinite(expiresAt) || now() + wait >= expiresAt;
          if (!retryable || attempt + 1 >= attempts || expired) {
            throw new BitcoinSubmitError(
              'submit-unknown',
              'The transaction may have been broadcast; submit it again, do not prepare a new one',
              prepared,
              signed,
              { cause: error, ...kept },
            );
          }
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
          continue;
        }
        if (typeof result?.txid !== 'string' || result.txid.toLowerCase() !== txid) {
          proved(record, 'unknown');
          throw new BitcoinSubmitError(
            'submit-unknown',
            `wallet-api accepted the submit but reported another transaction id; look for ${txid} on chain`,
            prepared,
            signed,
            { response: result, ...kept },
          );
        }
        proved(record, 'accepted');
        return result;
      }
    } finally {
      record.open--;
    }
  }

  /**
   * prepare → verify → `confirm` (the app shows `prepared.summary`, including the fee; `false` cancels) → sign →
   * submit. `confirm` is required: nothing is signed without the user seeing the fee. Throws
   * `WalletError('send-cancelled')` when the user declines; then, when `confirm` throws, and when signing fails, the
   * prepared payment is released on wallet-api ({@link cancel}) so its coins are free for the next payment at once.
   * Once signed, a failure is a {@link BitcoinSubmitError}
   * carrying `prepared` and `signed`: the app must then call `submit()` with them and must not repeat `send()`,
   * because a new prepare spends other UTXOs and can pay a second time.
   */
  send(
    params: BitcoinAccountSendParams,
    confirm: (prepared: PreparedBitcoinAccountSend) => boolean | Promise<boolean>,
  ): Promise<BitcoinSendResult<PreparedBitcoinAccountSend>>;
  send(
    params: BitcoinSendParams,
    confirm: (prepared: PreparedBitcoinSend) => boolean | Promise<boolean>,
  ): Promise<BitcoinSendResult>;
  async send<P extends PreparedBitcoinSend | PreparedBitcoinAccountSend>(
    params: BitcoinSendParams | BitcoinAccountSendParams,
    confirm: (prepared: P) => boolean | Promise<boolean>,
  ): Promise<BitcoinSendResult<P>> {
    if (typeof confirm !== 'function') {
      throw new WalletError('confirm-required', 'send() needs a confirm callback that shows the payment');
    }
    return this.confirmSignSubmit(
      () => this.prepare(params as BitcoinSendParams) as Promise<unknown> as Promise<P>,
      confirm,
      this.options.keys ? 'sign' : 'signAsync',
      'The payment was not confirmed',
    );
  }

  /**
   * Ends every call that prepares, confirms, signs or submits a payment on this instance and has not started its submit,
   * from the moment it was called: `send()`, `cancelPayment()`, `speedUp()`, `confirmAndSubmit()`, and each step the app
   * calls by itself. An app calls it when its session ends and when the browser goes offline. Each of them rejects at
   * once with `sign-check-refused`, also while the prepare, the review, the gate, the check or the signer is still
   * waiting; whatever these answer or throw later is dropped. The prepared payment is released without waiting for them,
   * except while a second gate asks for a signed payment again ({@link confirmAndSubmit}): then the signed payment is
   * dropped and nothing is released, the next prepare of the wallet replaces it. `signAsync()` and `submit()` called by
   * themselves release nothing either. A payment whose submit has started is
   * left to the submit's answer. A signer keeps the request on its screen until its own `disconnect`. Payments started
   * later run as usual. A payment an earlier call may have submitted already (its answer was lost, then
   * {@link confirmAndSubmit}) rejects with `submit-unknown` instead, because nobody can say that nothing was sent.
   */
  end(): void {
    for (const run of this.runs) {
      run.ended = true;
      this.halt(run);
    }
  }

  /**
   * Runs the gate of a payment that is signed already and submits it: the way on after a
   * {@link BitcoinConfirmationError}, with its `prepared` and `signed`. A gate that declines or fails is that error
   * again, and nothing is released; to give the payment up instead, {@link cancel} it. The submit is {@link submit}'s.
   * The prepared PSBT and the raw transaction `signed.hex` must be the prepared transaction (`txid-mismatch`), and every
   * input must carry a valid signature of its own key (`invalid-signature`; the txid does not cover the signatures), both
   * before the gate is asked. Payment and transaction are copied first, so a change of the caller's objects while the
   * gate is open submits nothing else than what is confirmed.
   *
   * While another call submits the payment (or goes on with it after a refused submit), this one opens no gate, sends
   * nothing and is `submit-unknown`: the result of that call counts. When an earlier submit of the payment may have
   * arrived (its answer was lost) or was accepted, a gate that declines or fails is `submit-unknown` as well, never
   * {@link BitcoinConfirmationError}: ask {@link outcome}, or {@link submit} the same payment again.
   */
  confirmAndSubmit<P extends SubmittableBitcoinPayment>(
    prepared: P,
    signed: SignedBitcoinTransaction,
  ): Promise<BitcoinSendResult<P>> {
    return this.endable((run) => {
      const { payment, transaction } = signedPayment(prepared, signed);
      this.know(run, payment, transaction);
      run.kept = true;
      this.start(run, 'step');
      const { txid, psbt } = run.facts as BitcoinPaymentFacts;
      const { hex } = checkTxid(txid, transaction);
      if (rawTransactionTxid(hex) !== preparedTxid(txid, psbt)) {
        throw new WalletError('txid-mismatch', 'The signed transaction differs from the prepared one');
      }
      const fault = signedBitcoinPsbtFault(this.accountKeys, psbt, hex, this.options.scan);
      if (fault) throw new WalletError('invalid-signature', `The signed transaction cannot be submitted: ${fault}`);
      this.take(run);
      return this.confirmSigned<P>(run);
    }, true);
  }

  /** One step of a run: rejects as soon as the run is stopped, and starts nothing for a run that was. */
  private async during<T>(run: BitcoinSendRun, step: () => T | Promise<T>): Promise<T> {
    this.start(run, 'step');
    return await Promise.race([run.stopped, step()]);
  }

  /**
   * The gate once more, for a payment that is signed, and its submit. It releases nothing, whatever happens: a decline
   * or a failure is a {@link BitcoinConfirmationError} with the signed payment, or `submit-unknown` when wallet-api may
   * have the payment from an earlier submit.
   */
  private async confirmSigned<P extends SubmittableBitcoinPayment>(run: BitcoinSendRun): Promise<BitcoinSendResult<P>> {
    this.start(run, 'step');
    const gate = this.options.confirmTransaction;
    const { blockchain, prepareId } = run.facts as BitcoinPaymentFacts;
    const { given, txid } = run.signed as NonNullable<BitcoinSendRun['signed']>;
    run.kept = true;
    let confirmation: C | undefined;
    try {
      confirmation = await this.during(run, () => gate?.({ blockchain, prepareId, txid }));
    } catch (cause) {
      // Ended, given up or taken over before the gate or while it was open: the signed payment is dropped.
      this.start(run, 'step');
      const what = 'The signed payment was not confirmed again';
      const error = this.notSent(run, 'confirmation-failed', what, ': nothing was sent', { cause });
      if (error instanceof BitcoinSubmitError) throw error;
      throw new BitcoinConfirmationError(run.payment as P, given, { cause, message: error.message });
    }
    return this.sentPayment(run, confirmation);
  }

  /**
   * The submit of the signed payment of `run`, through the public {@link submit} of the instance, with the payment in its
   * result. A `submit` the caller replaced may call the package's one at once, later, more than once or never, and
   * answers or throws what it likes: the run goes on with that. What wallet-api has is only ever taken from the submits
   * this instance handed off; a replaced one that says it sent the payment by itself leaves the outcome open.
   */
  private async sentPayment<P extends SubmittableBitcoinPayment>(
    run: BitcoinSendRun,
    confirmation: C | undefined,
  ): Promise<BitcoinSendResult<P>> {
    this.start(run, 'step');
    const { given: signed } = run.signed as NonNullable<BitcoinSendRun['signed']>;
    const { prepareId } = run.facts as BitcoinPaymentFacts;
    const payment = ownPayment(run.payment as P);
    const transaction = detached({ ...signed });
    const { kept } = run;
    // A failed submit gives no payment up by itself.
    run.kept = true;
    const sentOtherwise = () => proved(this.recordOf(prepareId), 'unknown');
    // Noted as soon as `submit` answers, so an end or a cancel right after it counts it, and so does a later call when the
    // answer comes after an end.
    const submitting = async () => {
      const given = payment as unknown as PreparedBitcoinSend;
      try {
        const answer = await (confirmation
          ? this.submit(given, transaction, { confirmation })
          : this.submit(given, transaction));
        // Said to be sent: a later call does not say the contrary, whatever the package's own submits were answered.
        sentOtherwise();
        return answer;
      } catch (error) {
        const own = run.submitting || run.ended || run.lost;
        if (!own && error instanceof WalletError && error.code === 'submit-unknown') sentOtherwise();
        throw error;
      }
    };
    let result: WalletBitcoinSubmitResponse;
    try {
      result = await this.hand(run, 'submit', payment, submitting, transaction);
    } catch (error) {
      // Ended before anything was handed off: given up as before the submit.
      if (run.ended && !run.submitting) run.kept = kept;
      throw error;
    }
    Object.assign(run, { submitting: true, handedOff: true });
    return { ...result, prepared: run.payment as P, signed };
  }

  /**
   * The submit of a payment this run just signed. A device can take longer than a confirmation lives, so with a `signer`
   * the gate runs once more when `expiresAt` of the confirmation has passed, and once when wallet-api refuses the
   * confirmation (`TransactionConfirmationInvalid`) before it queued anything. With `keys` nothing is asked again.
   */
  private async submitConfirmed<P extends SubmittableBitcoinPayment>(
    run: BitcoinSendRun,
    confirmation: C | undefined,
  ): Promise<BitcoinSendResult<P>> {
    let expired = false;
    if (!this.options.keys) {
      const expiresAt = Date.parse((confirmation as WalletTransactionConfirmation | undefined)?.expiresAt ?? '');
      expired = this.now() >= expiresAt;
    }
    try {
      return await (expired ? this.confirmSigned<P>(run) : this.sentPayment<P>(run, confirmation));
    } catch (error) {
      const again =
        error instanceof BitcoinSubmitError &&
        error.code === 'submit-refused' &&
        this.keepsRefusedConfirmation(error.refusal) &&
        // A replaced `submit` may have sent it once more before it answered with the refusal.
        !mayBeSent(this.submits.get((run.facts as BitcoinPaymentFacts).prepareId)) &&
        // Ended, given up or taken over during the submit: its answer stands, and no prompt opens.
        this.may(run, 'step');
      if (!again) throw error;
      // wallet-api queued nothing: the payment waits for its submit again.
      run.submitting = false;
      return this.confirmSigned<P>(run);
    }
  }

  /** A signed payment of a `signer` whose confirmation wallet-api refused: kept for a new confirmation, not released. */
  private keepsRefusedConfirmation(refusal: WalletApiRefusal | undefined): boolean {
    return (
      refusal?.code === 'TransactionConfirmationInvalid' && !this.options.keys && !!this.options.confirmTransaction
    );
  }

  /**
   * The one confirmation point of every transaction this class signs (`send`, `cancelPayment`, `speedUp`): `prepare`,
   * then {@link confirmPrepared} with its answer. The prepare is a call of its own, which releases what it refuses before
   * it throws; the run takes over what it answers. Ended ({@link end}) while wallet-api still prepares, the late answer is
   * released.
   */
  private confirmSignSubmit<P extends SubmittableBitcoinPayment>(
    prepare: () => Promise<P>,
    confirm: (prepared: P) => boolean | Promise<boolean>,
    sign: 'sign' | 'signAsync',
    declined: string,
  ): Promise<BitcoinSendResult<P>> {
    return this.endable(async (run) => {
      // Awaited to its end also for a run that is ended: only its answer names what is to be released.
      const prepared = await prepare();
      return this.confirmPrepared(run, prepared, confirm, sign, declined);
    });
  }

  /**
   * `confirm` with the verified `prepared` (the app shows it; `true` signs, anything else declines) → the passkey gate
   * ({@link transactionConfirmation}, with `confirmTransaction` only) → the caller's check (`beforeSign`, when given) →
   * `sign` → `submit`. After the review and again right before the signature the device re-checks the prepare
   * ({@link checkShown}, always): given up meanwhile (`send-cancelled`, nothing released twice), changed
   * (`prepare-changed`) or expired (`prepare-expired`) refuses and signs nothing. Given up while it is signed
   * (`send-cancelled`), the signature is dropped before any further confirmation. Gate, check, signature and submit use
   * a private copy of what `confirm` was shown, so nothing can change what is signed after it was checked. A
   * decline throws `WalletError('send-cancelled', declined)`; a decline, a throwing `confirm` and a failed signature
   * release the prepare on wallet-api first, so its coins are free at once and nothing can be submitted. Once signed, a
   * failure of the submit is a {@link BitcoinSubmitError} with `prepared` and `signed`, to be submitted again with
   * `submit()`. A check that must hold for every signature of this wallet belongs here, so each of them gets it.
   * Ended ({@link end}) at any of these steps before the submit, the prepare is released like after a failed signature.
   * Every one of these effects, and the release, asks `may` right before it.
   */
  private async confirmPrepared<P extends SubmittableBitcoinPayment>(
    run: BitcoinSendRun,
    prepared: P,
    confirm: (prepared: P) => boolean | Promise<boolean>,
    sign: 'sign' | 'signAsync',
    declined: string,
  ): Promise<BitcoinSendResult<P>> {
    // The transaction as the customer is shown it. The gate, the check, the signature and the submit use what is known of
    // this copy; the caller's object is only compared with it. `prepared` is this class's own object around wallet-api's
    // answer, so the copy keeps every field of it, also one this package does not know.
    const payment = ownPayment(prepared);
    this.know(run, payment);
    this.take(run);
    if ((await this.during(run, () => confirm(prepared))) !== true) {
      throw this.notSent(run, 'send-cancelled', declined, '');
    }
    run.reviewed = true;
    // Given up, changed or expired during the review: no ceremony for it.
    this.checkShown(run, prepared);
    // The passkey gate, after the review and before the signature, for a payment, a cancellation and a speed-up alike
    // (each is a transaction of its own and needs its own confirmation): when it rejects, nothing is signed.
    const toConfirm = ownPayment(payment);
    const confirmation = await this.hand(run, 'transactionConfirmation', toConfirm, () =>
      this.transactionConfirmation(toConfirm),
    );
    // The ceremony can take long (the customer looks for the passkey): the transaction may have ended meanwhile.
    const check = this.options.beforeSign;
    if (check) {
      let refused: string | undefined;
      let options: { cause: unknown } | undefined;
      try {
        // An object of its own: the check may keep it, and what it does to it reaches no later step.
        const asked = ownPayment(payment) as never;
        if ((await this.during(run, () => check(asked))) !== true) refused = 'The transaction is no longer valid';
      } catch (cause) {
        // Fail closed: a check that cannot tell refuses.
        refused = 'The transaction could not be checked';
        options = { cause };
      }
      // Ended or given up while the check ran: that is the reason, whatever the check answered.
      this.start(run, 'step');
      if (refused) throw this.notSent(run, 'sign-check-refused', refused, ': nothing was signed', options);
    }
    const toSign = ownPayment(payment);
    // In the same tick as the signature starts.
    this.checkShown(run, prepared);
    const signed = await this.hand<SignedBitcoinTransaction>(run, sign, toSign, () => this[sign](toSign));
    const { hex, txid } = signed;
    this.start(run, 'step');
    run.signed = { given: signed, hex, txid };
    return await this.submitConfirmed<P>(run, confirmation);
  }

  /**
   * Refuses the payment of `run` (the copy shown for review) when it may not be signed now: ended or given up since its
   * run began ({@link start}), the caller's `prepared.prepare` no longer the one shown (same `prepareId`, `txid`,
   * `expiresAt` and PSBT text; a PSBT that is no string counts as changed: `prepare-changed`), or `now` not before its
   * `expiresAt` (`prepare-expired`). The caller's object and clock are read first, because either may end or give up the
   * payment. This is the one reading of an object the caller had before: it can only refuse, and no value of it is used.
   */
  private checkShown(run: BitcoinSendRun, prepared: SubmittableBitcoinPayment): void {
    const shown = run.facts as BitcoinPaymentFacts;
    const { psbt, prepareId, txid, expiresAt } = prepared.prepare;
    const now = this.now();
    this.start(run, 'step');
    if (
      typeof psbt !== 'string' ||
      psbt !== shown.psbt ||
      prepareId !== shown.prepareId ||
      txid !== shown.txid ||
      expiresAt !== shown.expiresAt
    ) {
      throw new WalletError('prepare-changed', 'The prepared transaction changed after its review');
    }
    checkUnexpired(shown, now);
  }

  /** The clock of the caller. */
  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /**
   * Prepares the cancellation of the wallet's unconfirmed payment `txid` on wallet-api (feature `bitcoinCancel`) and
   * verifies it on this device ({@link verifyBitcoinCancelPrepare}): wallet-api decides whether the payment can be
   * cancelled, builds the replacement and its fee; this device checks that it spends the wallet's own coins and pays
   * them back to the wallet, and, once wallet-api sends the signed payment, proves that payment's fee and size
   * (`replaced`) and the replacement rules against it. When the device refuses it, it is released on wallet-api before
   * the error is thrown.
   * Only with `keys`: a public-only account throws `async-signer` (wallet-api names no derivation for a cancellation).
   * A refusal of wallet-api is its `ApiException` (read it with `walletApiRefusal`).
   */
  prepareCancel(txid: string, options?: { maxFee?: number | bigint }): Promise<PreparedBitcoinCancel> {
    return this.endable(async (run) => {
      const keys = this.options.keys;
      if (!keys) throw new WalletError('async-signer', 'A cancellation is signed with the keys of this device');
      const limit = options?.maxFee;
      const maxFee = limit === undefined ? undefined : toSats(limit, 'maxFee');
      const { api, token } = this.options;
      const { bitcoinPrepareCancel } = api;
      this.start(run, 'step');
      const prepare = this.made(run, await bitcoinPrepareCancel.call(api, this.blockchain, txid, token));
      const summary = verifyBitcoinCancelPrepare(keys, prepare, {
        blockchain: this.blockchain,
        txid,
        scan: this.options.scan,
        maxFee,
      });
      // Proven by verifyBitcoinCancelPrepare already, so this cannot throw any more.
      const replaced = replacedBitcoinPayment(prepare, summary);
      return { blockchain: this.blockchain, prepare, summary, ...(replaced ? { replaced } : {}) };
    });
  }

  /**
   * prepareCancel → `confirm` (the app shows the fee and the refund of `prepared.prepare`; `false` declines) → sign →
   * submit, like {@link send}: declined (`send-cancelled`), a throwing `confirm` and a failed signature release the
   * prepared cancellation; once signed, a failure is a {@link BitcoinSubmitError} with `prepared` and `signed`, to be
   * submitted again with `submit()`. wallet-api then follows the replacement in the account answer (`cancellation`).
   */
  async cancelPayment(
    txid: string,
    confirm: (prepared: PreparedBitcoinCancel) => boolean | Promise<boolean>,
    options?: { maxFee?: number | bigint },
  ): Promise<WalletBitcoinSubmitResponse & { prepared: PreparedBitcoinCancel; signed: SignedBitcoinTransaction }> {
    if (typeof confirm !== 'function') {
      throw new WalletError('confirm-required', 'cancelPayment() needs a confirm callback that shows the fee');
    }
    return this.confirmSignSubmit(
      () => this.prepareCancel(txid, options),
      confirm,
      'sign',
      'The cancellation was not confirmed',
    );
  }

  /**
   * Prepares the speed-up of an unconfirmed transaction on wallet-api (feature `bitcoinSpeedUp`) and verifies it on this
   * device: an outgoing payment of the account by replace-by-fee ({@link verifyBitcoinSpeedUpPrepare}), an incoming
   * transaction by a child that pays for it ({@link verifyBitcoinChildPaysForParentPrepare}). Every fee bound uses the
   * requested `feeRateSatPerVb`; `maxFee` (the fee the app shows) caps it. When the device refuses the answer, it is
   * released on wallet-api before the error is thrown. Only with `keys` (a PRF or a password session alike, both hold
   * the ring): a public-only account throws `async-signer`. A refusal of wallet-api is its `ApiException` (read it with
   * `walletApiRefusal`).
   */
  prepareSpeedUp(target: BitcoinSpeedUpTarget, options: BitcoinSpeedUpOptions): Promise<PreparedBitcoinSpeedUp> {
    return this.endable((run) => this.prepareReplacement(run, target, options));
  }

  private async prepareReplacement(
    run: BitcoinSendRun,
    target: BitcoinSpeedUpTarget,
    options: BitcoinSpeedUpOptions,
  ): Promise<PreparedBitcoinSpeedUp> {
    const keys = this.options.keys;
    if (!keys) throw new WalletError('async-signer', 'A speed-up is signed with the keys of this device');
    const rate = options?.feeRateSatPerVb;
    if (bitcoinFeeRateSteps(rate) === undefined || rate > MAX_PREPARE_FEE_RATE) {
      throw new WalletError('invalid-fee-rate', `Invalid fee rate: ${String(rate)}`);
    }
    // The rate is checked above, so `options` is there.
    const { maxFee: limit, addresses: offered } = options;
    const maxFee = limit === undefined ? undefined : toSats(limit, 'maxFee');
    if (offered !== undefined && (!Array.isArray(offered) || offered.length === 0)) {
      throw new WalletError('invalid-addresses', 'The addresses of a speed-up must be a list of own addresses');
    }
    // A copy, because the answer is checked against it after a wait.
    const addresses = offered && addressList(offered);
    const { direction, txid } = target;
    // The device binds the answer to the offered addresses: coins wallet-api adds (outgoing), the parent's outputs the
    // child spends and its destination (incoming).
    const expected = {
      blockchain: this.blockchain,
      txid,
      feeRate: rate,
      maxFee,
      addresses,
      scan: this.options.scan,
    };
    const { api, token } = this.options;
    if (direction === 'outgoing') {
      const { bitcoinPrepareSpeedUp } = api;
      const request = { feeRateSatPerVb: rate, ...(addresses ? { addresses: addressList(addresses) } : {}) };
      this.start(run, 'step');
      const prepare = this.made(run, await bitcoinPrepareSpeedUp.call(api, this.blockchain, txid, request, token));
      const checked = verifyBitcoinSpeedUpPrepare(keys, prepare, expected);
      return { direction: 'outgoing', blockchain: this.blockchain, prepare, feeRate: rate, ...checked };
    }
    if (direction !== 'incoming') {
      throw new WalletError('invalid-options', `Unknown direction of a speed-up: ${String(direction)}`);
    }
    if (!addresses) {
      throw new WalletError('invalid-addresses', 'A child needs the own addresses the incoming transaction pays');
    }
    const { bitcoinPrepareChildPaysForParent } = api;
    const request = { addresses: addressList(addresses), feeRateSatPerVb: rate };
    this.start(run, 'step');
    const prepare = this.made(
      run,
      await bitcoinPrepareChildPaysForParent.call(api, this.blockchain, txid, request, token),
    );
    const summary = verifyBitcoinChildPaysForParentPrepare(keys, prepare, expected);
    return { direction: 'incoming', blockchain: this.blockchain, prepare, feeRate: rate, summary };
  }

  /**
   * prepareSpeedUp → `confirm` (the app shows the new fee, what it adds and what stays, and for `outgoing` the recipient
   * and amount the replaced version signed by this wallet pays, `destination` and `amount`; `false` declines) → sign →
   * submit, like {@link cancelPayment}, through the same confirmation point: declined (`send-cancelled`), a throwing
   * `confirm` and a failed signature release the prepared speed-up; once signed, a failure is a
   * {@link BitcoinSubmitError} with `prepared` and `signed`, to be submitted again with `submit()`, never a new speed-up.
   * wallet-api then follows it in the account answer (`speedUp`, `replacementKind`, `currentTxid`, `parentTxid`).
   */
  async speedUp(
    target: BitcoinSpeedUpTarget,
    confirm: (prepared: PreparedBitcoinSpeedUp) => boolean | Promise<boolean>,
    options: BitcoinSpeedUpOptions,
  ): Promise<WalletBitcoinSubmitResponse & { prepared: PreparedBitcoinSpeedUp; signed: SignedBitcoinTransaction }> {
    if (typeof confirm !== 'function') {
      throw new WalletError('confirm-required', 'speedUp() needs a confirm callback that shows the fee');
    }
    return this.confirmSignSubmit(
      () => this.prepareSpeedUp(target, options),
      confirm,
      'sign',
      'The speed-up was not confirmed',
    );
  }
}

/** The transaction to speed up: a payment of the account (`outgoing`) or a transaction that pays it (`incoming`). */
export interface BitcoinSpeedUpTarget {
  direction: 'outgoing' | 'incoming';
  txid: string;
}

export interface BitcoinSpeedUpOptions {
  /** The new rate, 0.1..1000 sat/vB in steps of 0.1; for a child the rate of child and parent together. */
  feeRateSatPerVb: number;
  /**
   * Own P2WPKH addresses, sent to wallet-api and bound on this device. Outgoing (optional): the only addresses whose
   * confirmed coins may be added when the change does not cover the higher fee; without them the device accepts only
   * a replacement that spends exactly the inputs of the version it replaces. Incoming (required): the only addresses
   * whose outputs of the transaction the child may spend; the child pays the address of its first input.
   */
  addresses?: string[];
  /** Refuses a prepared speed-up whose fee is higher, in satoshis: the fee the app shows. */
  maxFee?: number | bigint;
}

/** A replace-by-fee speed-up of a payment, checked on this device: what the review shows and what is signed. */
export interface PreparedBitcoinReplaceByFee {
  direction: 'outgoing';
  blockchain: WalletBitcoinBlockchain;
  prepare: WalletBitcoinSpeedUpPrepare;
  /** Decoded from the PSBT on this device. */
  summary: BitcoinPsbtSummary;
  /** The requested rate in sat/vB, which bounded the fee. */
  feeRate: number;
  /** The fee of the version it replaces, proven on this device. */
  originalFee: bigint;
  /** The vsize of the version it replaces. */
  originalVsize: number;
  /** The txid of the version it replaces, signed by this wallet (see `BitcoinSpeedUpCheck.originalTxid`). */
  originalTxid: string;
  /** The recipient, as the replaced version this wallet signed pays it: what the review shows. */
  destination: string;
  /** The amount for `destination` in satoshis, as the replaced version this wallet signed pays it. */
  amount: bigint;
}

/** A child that pays for an incoming transaction, checked on this device. */
export interface PreparedBitcoinChildPaysForParent {
  direction: 'incoming';
  blockchain: WalletBitcoinBlockchain;
  prepare: WalletBitcoinChildPaysForParentPrepare;
  summary: BitcoinPsbtSummary;
  feeRate: number;
}

export type PreparedBitcoinSpeedUp = PreparedBitcoinReplaceByFee | PreparedBitcoinChildPaysForParent;

export interface BitcoinPrepareExpectation {
  blockchain: WalletBitcoinBlockchain;
  addresses: string[];
  changeAddress: string;
  destination: string;
  amount: bigint | 'max';
  /** The requested rate (`exact`), or the `fees()` rate of the chosen `fast`/`normal`/`slow`. */
  feeRate: BitcoinFeeRateBound;
  maxFee?: bigint;
  scan?: number;
  /** The request asked for unconfirmed outputs: only then may the fee carry a `packageFee`. */
  includeUnconfirmed?: boolean;
}

/** The expectation of a payment prepared by `importId`: wallet-api chose the coins and the change address. */
export interface BitcoinAccountPrepareExpectation extends Omit<
  BitcoinPrepareExpectation,
  'addresses' | 'changeAddress'
> {
  /** The change indexes the change may take: the unused chain 1 addresses the wallet lists. */
  changeIndexes: number[];
}

/** Mempool policy: at most 25 transactions in an ancestor set (24 ancestors) and 101 kvB with them. */
export const MAX_UNCONFIRMED_ANCESTORS = 24;
export const MAX_ANCESTOR_VSIZE = 101_000;

/**
 * Checks a wallet-api prepare answer before anything is signed and returns the PSBT summary. Refuses (code
 * `prepare-mismatch`, or the PSBT codes of `describeBitcoinPsbt`, e.g. `missing-previous-transaction`,
 * `previous-transaction-mismatch` or `previous-output-mismatch` for an input amount its outpoint does not prove)
 * when the PSBT spends anything but the listed own outputs, pays anything but the destination and the own change
 * address, when its amounts or fee differ from the reported ones or from the request, when the reported `feeRate`,
 * `vsize` or `changeAddedToFee` do not fit the PSBT and the request (the reported rate must be a multiple of 0.1
 * sat/vB, at least 0.1), when the fee exceeds `ceil(rate × vsize) + changeAddedToFee` with the largest vsize estimated
 * on this device or `ceil(rate × (reported vsize + 1)) + changeAddedToFee`, or when it is below
 * `floor(rate × (vsize − 1)) + changeAddedToFee` with the smallest estimated and with the reported vsize (tolerance
 * `FEE_VSIZE_TOLERANCE` = 1 vB, the same on both sides of the reported vsize), so that an underpaid fee or a
 * remainder that is not in the fee is refused.
 *
 * A request with `includeUnconfirmed` may get a `packageFee` (child pays for parent): its `fee` is added to every bound
 * above, and it may be at most `ceil(rate × ancestorVsize)` with at most 24 ancestors and 101,000 vB; with 0 ancestors
 * its `fee` and `ancestorVsize` must be 0. A `packageFee`
 * without `includeUnconfirmed`, or outside these bounds, is refused.
 *
 * `account` may be public-only (`BitcoinWatchAccount`): then every input and every output to the account's
 * change chain must carry a BIP-32 derivation with the account's fingerprint and a path below its account path that
 * derives to the script (`missing-derivation` otherwise), and the change output must be named on the change chain. A
 * destination on the own receive chain carries none (wallet-api never names the destination).
 *
 * With `changeIndexes` ({@link BitcoinAccountPrepareExpectation}, a payment prepared by `importId`) the caller names no
 * addresses: each input must be the account's own at the chain (0 or 1) and index its derivation names, whatever the
 * index, and the change must be the change address of one of these indexes. Every other check is the same. Such a payment
 * is a signer's, so a `KeyRing` counts as its public-only account here.
 */
export function verifyBitcoinPrepare(
  account: BitcoinAccountKeys,
  prepare: WalletBitcoinPrepare,
  expected: BitcoinPrepareExpectation | BitcoinAccountPrepareExpectation,
): BitcoinPsbtSummary {
  const keys = 'changeIndexes' in expected ? BitcoinWatchAccount.fromKeyRing(account) : account;
  const scan = expected.scan ?? BITCOIN_ADDRESS_SCAN;
  const network = keys.bitcoinNetwork;
  const fail = (message: string): never => {
    throw new WalletError('prepare-mismatch', message);
  };

  if (prepare.blockchain !== expected.blockchain) {
    fail(`Prepared for ${prepare.blockchain}, not ${expected.blockchain}`);
  }
  const destinationScript = bytesToHex(bitcoinOutputScript(expected.destination, network));
  const changeAddresses =
    'changeIndexes' in expected
      ? expected.changeIndexes.map((index) => keys.bitcoinAddress(1, index).address)
      : [expected.changeAddress];
  const changeScripts = new Set(changeAddresses.map((address) => bytesToHex(bitcoinOutputScript(address, network))));
  if (!('changeIndexes' in expected) && !findBitcoinKey(keys, expected.changeAddress, scan)) {
    fail('The change address is not an address of this wallet');
  }
  if (bytesToHex(bitcoinOutputScript(prepare.destination, network)) !== destinationScript) {
    fail('The prepared destination is not the requested one');
  }

  // Every input amount of the summary is proven by the input's previous transaction (nonWitnessUtxo hashed to the
  // txid, output equal to the witness UTXO); describeBitcoinPsbt refuses a PSBT where that does not hold. The value
  // and fee checks below therefore compare wallet-api's report against amounts the outpoints commit to.
  const summary = describeBitcoinPsbt(keys, prepare.psbt, scan);

  // Inputs: same outpoints and values as reported, each signed with the key of its reported own address.
  if (summary.inputs.length !== prepare.inputs.length || summary.inputs.length === 0) {
    fail('The PSBT inputs differ from the reported inputs');
  }
  const allowed =
    'changeIndexes' in expected
      ? undefined
      : new Set(expected.addresses.map((address) => bytesToHex(bitcoinOutputScript(address, network))));
  let totalInput = 0n;
  summary.inputs.forEach((input, i) => {
    const reported = prepare.inputs[i];
    if (input.txid !== reported.txid.toLowerCase() || input.vout !== reported.vout) {
      fail(`Input ${i} is not the reported outpoint`);
    }
    if (input.amount !== toSats(reported.value, `input ${i} value`)) fail(`Input ${i} has another value`);
    const reportedScript = bytesToHex(bitcoinOutputScript(reported.address, network));
    if (allowed) {
      if (!allowed.has(reportedScript)) fail(`Input ${i} spends an address that was not offered`);
      const key = findBitcoinKey(keys, reported.address, scan);
      if (!key || keys.bitcoinAddress(key.chain, key.index).path !== input.path) {
        fail(`Input ${i} is not held by the key of ${reported.address}`);
      }
    } else {
      // A device account: `describeBitcoinPsbt` proved the input's script at the chain (0 or 1) and index its derivation
      // names, whatever the index; the reported address must be that one.
      const [chain, index] = input.path.split('/').slice(-2).map(Number);
      const { address } = keys.bitcoinAddress(chain as BitcoinChain, index);
      if (reportedScript !== bytesToHex(bitcoinOutputScript(address, network))) {
        fail(`Input ${i} is not held by the key of ${reported.address}`);
      }
    }
    totalInput += input.amount;
  });
  if (totalInput !== toSats(prepare.totalInput, 'totalInput')) {
    fail('The input total differs from the reported one');
  }

  // Outputs: exactly the reported ones; one to the destination, at most one to the own change address.
  if (summary.outputs.length !== prepare.outputs.length) fail('The PSBT outputs differ from the reported outputs');
  let destinationCount = 0;
  let destinationAmount = 0n;
  let changeCount = 0;
  let changeAmount = 0n;
  summary.outputs.forEach((output, i) => {
    const reported = prepare.outputs[i];
    if (output.script !== bytesToHex(bitcoinOutputScript(reported.address, network))) {
      fail(`Output ${i} pays another address than reported`);
    }
    if (output.amount !== toSats(reported.value, `output ${i} value`)) fail(`Output ${i} has another value`);
    if (reported.kind === 'destination' && output.script === destinationScript) {
      // A public-only account's signer shows no screen for its own change address: such a payment would go unseen.
      if (!(keys instanceof KeyRing) && output.change) fail('The destination is a change address of this account');
      destinationCount++;
      destinationAmount += output.amount;
    } else if (reported.kind === 'change' && changeScripts.has(output.script)) {
      // A public-only account's signer recognizes change only by its derivation on the change chain.
      if (!(keys instanceof KeyRing) && !output.change) fail(`Output ${i} is not named as change of this account`);
      changeCount++;
      changeAmount += output.amount;
    } else {
      fail(`Output ${i} is neither the destination nor the change address`);
    }
  });
  if (destinationCount !== 1) fail('The PSBT must pay the destination exactly once');
  if (changeCount > 1) fail('The PSBT has more than one change output');
  if (destinationAmount !== toSats(prepare.amount, 'amount')) {
    fail('The destination amount differs from the reported one');
  }
  if (expected.amount !== 'max' && destinationAmount !== expected.amount) {
    fail('The destination amount differs from the requested amount');
  }
  if (expected.amount === 'max' && changeCount > 0) fail('A max payment must not have change');
  if (changeAmount !== toSats(prepare.change, 'change', true)) {
    fail('The change amount differs from the reported');
  }

  // summary.fee = proven input amounts − outputs, so every fee bound below holds for the real fee.
  if (summary.fee !== toSats(prepare.fee, 'fee', true)) fail('The fee differs from the reported fee');

  // Fee rate: the reported rate must be the requested one, or at most the fees() rate of the chosen class.
  const bound = expected.feeRate;
  if (!bound || !Number.isFinite(bound.satPerVb) || bound.satPerVb <= 0) {
    fail('No fee rate to check the fee against');
  }
  // wallet-api rates are multiples of 0.1 sat/vB from 0.1 (the relay minimum): anything else is refused, so a low
  // reported rate cannot shrink the lower fee bound below the claimed remainder. There is no upper cap here: only the
  // request's `feeRateSatPerVb` is limited to 0.1..1000, a fees() class rate (and the prepared rate) may be higher and
  // is bounded by the fees() value below. The bounds are computed in integer steps of 0.1 sat/vB.
  const rate = prepare.feeRate;
  const steps = bitcoinFeeRateSteps(rate);
  if (steps === undefined) {
    fail(`Invalid reported fee rate: ${String(rate)}`);
  }
  const boundSteps = bitcoinFeeRateSteps(bound.satPerVb);
  if (boundSteps === undefined || (bound.exact ? steps !== boundSteps : (steps as number) > boundSteps)) {
    fail(`The fee rate of ${rate} sat/vB is not the requested ${bound.satPerVb} sat/vB`);
  }
  const feeAtRate = (vbytes: number, round: (value: number) => number): bigint =>
    BigInt(round(((steps as number) * vbytes) / FEE_RATE_STEPS_PER_SAT));

  // Dust remainder: only when the change was dropped, never for max, never 294 sat or more.
  const added = prepare.changeAddedToFee;
  if (!Number.isSafeInteger(added) || added < 0 || added > MAX_CHANGE_ADDED_TO_FEE) {
    fail(`Invalid changeAddedToFee: ${String(added)}`);
  }
  if (added > 0 && (changeCount > 0 || expected.amount === 'max')) {
    fail('A remainder went into the fee although there is no dropped change');
  }

  // Child pays for parent: only for a request that allowed unconfirmed outputs, and never more than the rate for the
  // reported vsize of the unconfirmed ancestors, which the mempool policy bounds. It is added to both fee bounds below.
  const packageFee = prepare.packageFee;
  let ancestorFee = 0n;
  if (packageFee !== undefined && packageFee !== null) {
    if (expected.includeUnconfirmed !== true) fail('A fee for unconfirmed parents without unconfirmed outputs');
    const { fee, ancestorCount, ancestorVsize } = packageFee;
    if (
      !Number.isSafeInteger(fee) ||
      fee < 0 ||
      !Number.isSafeInteger(ancestorCount) ||
      ancestorCount < 0 ||
      ancestorCount > MAX_UNCONFIRMED_ANCESTORS ||
      !Number.isSafeInteger(ancestorVsize) ||
      ancestorVsize < 0 ||
      ancestorVsize > MAX_ANCESTOR_VSIZE ||
      // No unconfirmed ancestor found (the parent confirmed meanwhile): nothing to pay for.
      (ancestorCount === 0 && (fee !== 0 || ancestorVsize !== 0))
    ) {
      fail(`Invalid packageFee: ${JSON.stringify(packageFee)}`);
    }
    // In integer steps of 0.1 sat/vB, as the bounds below (the rate may be fractional).
    if (BigInt(fee) > feeAtRate(ancestorVsize, Math.ceil)) {
      fail(`The fee of ${fee} sat for unconfirmed parents exceeds ${rate} sat/vB × ${ancestorVsize} vB`);
    }
    ancestorFee = BigInt(fee);
  }

  // vsize: estimated here from the PSBT; the reported one must fit, and the fee must fit the rate.
  const vsize = estimateBitcoinVsize(summary);
  if (
    !Number.isSafeInteger(prepare.vsize) ||
    prepare.vsize < vsize.min - FEE_VSIZE_TOLERANCE ||
    prepare.vsize > vsize.max + FEE_VSIZE_TOLERANCE
  ) {
    fail(`The reported vsize of ${String(prepare.vsize)} vB does not fit the PSBT (${vsize.min}..${vsize.max} vB)`);
  }
  // Upper bound: never above the rate for the largest vsize estimated here, and never above the reported rate for
  // the reported vsize plus FEE_VSIZE_TOLERANCE (the same tolerance as the lower bound below, symmetric around the
  // reported vsize). The effective upper vsize is therefore min(reported + tolerance, estimated max).
  const allowedFee = feeAtRate(vsize.max, Math.ceil) + BigInt(added) + ancestorFee;
  if (summary.fee > allowedFee) {
    fail(
      `The fee of ${summary.fee} sat exceeds ${allowedFee} sat (${rate} sat/vB × ${vsize.max} vB + ${added} sat remainder + ${ancestorFee} sat for unconfirmed parents)`,
    );
  }
  const reportedFee = feeAtRate(prepare.vsize + FEE_VSIZE_TOLERANCE, Math.ceil) + BigInt(added) + ancestorFee;
  if (summary.fee > reportedFee) fail('The fee does not fit the reported fee rate and vsize');
  // Lower bound, with a tolerance of FEE_VSIZE_TOLERANCE vB (the same 1 vB the reported vsize may deviate by):
  // the fee must pay the rate for the vsize and must contain the reported dust remainder and parent fee.
  const minimumFee = feeAtRate(Math.max(0, vsize.min - FEE_VSIZE_TOLERANCE), Math.floor) + BigInt(added) + ancestorFee;
  if (summary.fee < minimumFee) {
    fail(
      `The fee of ${summary.fee} sat is below ${minimumFee} sat (${rate} sat/vB × ${vsize.min - FEE_VSIZE_TOLERANCE} vB + ${added} sat remainder + ${ancestorFee} sat for unconfirmed parents)`,
    );
  }
  const reportedMinimumFee =
    feeAtRate(Math.max(0, prepare.vsize - FEE_VSIZE_TOLERANCE), Math.floor) + BigInt(added) + ancestorFee;
  if (summary.fee < reportedMinimumFee) fail('The fee does not pay the reported fee rate, vsize and remainder');

  if (expected.maxFee !== undefined && summary.fee > expected.maxFee) {
    fail(`The fee of ${summary.fee} sat exceeds the limit of ${expected.maxFee} sat`);
  }
  return summary;
}

/**
 * Checks wallet-api's prepared cancellation of the payment `txid` (feature `bitcoinCancel`) before anything is signed
 * and returns the PSBT summary. Refuses (code `cancel-mismatch`, or the PSBT codes of `describeBitcoinPsbt`, e.g.
 * `foreign-input` for an input this wallet holds no key of, or `previous-output-mismatch` for an input amount its
 * outpoint does not prove) when it cancels another payment, spends anything but the reported inputs, each with the key
 * of its reported own address, has another output than exactly one to the reported own `refundAddress`, or when its
 * refund, fee, total, fee rate or vsize differ from what the PSBT proves. Money can only go back to this wallet; the
 * fee is wallet-api's (the replacement rules decide it) and is shown to the user before signing; `maxFee` adds an
 * absolute cap of this device, as for a payment.
 *
 * When wallet-api sends the signed payment (`originalTransaction`), the payment is proven ({@link
 * replacedBitcoinPayment}) and the cancellation must also keep the replacement rules against it: `originalFee` is the
 * proven fee, the fee is at least that fee plus {@link INCREMENTAL_RELAY_FEE_RATE} for the cancellation's largest
 * vsize, and its fee rate is above the payment's. An upper limit of the fee from the proven payment is the caller's
 * (it needs the current fast rate; `PreparedBitcoinCancel.replaced` gives what it needs, `maxFee` applies it).
 */
export function verifyBitcoinCancelPrepare(
  keys: KeyRing,
  prepare: WalletBitcoinCancelPrepare,
  expected: { blockchain: WalletBitcoinBlockchain; txid: string; scan?: number; maxFee?: bigint },
): BitcoinPsbtSummary {
  const scan = expected.scan ?? BITCOIN_ADDRESS_SCAN;
  const network = keys.bitcoinNetwork;
  const fail = (message: string): never => {
    throw new WalletError('cancel-mismatch', message);
  };
  if (prepare.blockchain !== expected.blockchain)
    fail(`Prepared for ${prepare.blockchain}, not ${expected.blockchain}`);
  if (prepare.replacesTxid?.toLowerCase() !== expected.txid.toLowerCase()) {
    fail('The prepared cancellation replaces another payment');
  }
  if (!findBitcoinKey(keys, prepare.refundAddress, scan)) fail('The refund address is not an address of this wallet');

  const summary = describeBitcoinPsbt(keys, prepare.psbt, scan);
  if (summary.inputs.length !== prepare.inputs.length) fail('The PSBT inputs differ from the reported inputs');
  let totalInput = 0n;
  summary.inputs.forEach((input, i) => {
    const reported = prepare.inputs[i];
    if (input.txid !== reported.txid.toLowerCase() || input.vout !== reported.vout) {
      fail(`Input ${i} is not the reported outpoint`);
    }
    if (input.amount !== toSats(reported.value, `input ${i} value`)) fail(`Input ${i} has another value`);
    const key = findBitcoinKey(keys, reported.address, scan);
    if (!key || keys.bitcoinAddress(key.chain, key.index).path !== input.path) {
      fail(`Input ${i} is not held by the key of ${reported.address}`);
    }
    totalInput += input.amount;
  });
  if (totalInput !== toSats(prepare.totalInput, 'totalInput')) fail('The input total differs from the reported one');

  // Exactly one output, to the own refund address, with the reported refund.
  const refundScript = bytesToHex(bitcoinOutputScript(prepare.refundAddress, network));
  if (summary.outputs.length !== 1 || prepare.outputs.length !== 1) fail('A cancellation has exactly one output');
  const [output] = summary.outputs;
  if (output.script !== refundScript || prepare.outputs[0].address !== prepare.refundAddress) {
    fail('The output does not pay the refund address');
  }
  if (output.amount !== toSats(prepare.refund, 'refund') || prepare.outputs[0].value !== prepare.refund) {
    fail('The refund differs from the reported one');
  }
  if (summary.fee !== toSats(prepare.fee, 'fee')) fail('The fee differs from the reported fee');

  // The reported rate and size must fit what the PSBT is: the fee pays at most the rate for the largest vsize.
  const rate = prepare.feeRate;
  const steps = bitcoinFeeRateSteps(rate);
  if (steps === undefined) {
    fail(`Invalid reported fee rate: ${String(rate)}`);
  }
  const vsize = estimateBitcoinVsize(summary);
  if (
    !Number.isSafeInteger(prepare.vsize) ||
    prepare.vsize < vsize.min - FEE_VSIZE_TOLERANCE ||
    prepare.vsize > vsize.max + FEE_VSIZE_TOLERANCE
  ) {
    fail(`The reported vsize of ${String(prepare.vsize)} vB does not fit the PSBT (${vsize.min}..${vsize.max} vB)`);
  }
  // wallet-api reports the rate rounded up to 0.1 sat/vB from the fee over the reported vsize:
  // rate - 0.1 < fee / vsize <= rate. In integer steps of 0.1 sat/vB: (steps - 1) × vsize < fee × 10 <= steps × vsize.
  const tenfoldFee = summary.fee * BigInt(FEE_RATE_STEPS_PER_SAT);
  const stepCount = BigInt(steps as number);
  if (tenfoldFee > stepCount * BigInt(vsize.max) || tenfoldFee > stepCount * BigInt(prepare.vsize)) {
    fail('The fee does not fit the reported fee rate');
  }
  if (tenfoldFee <= (stepCount - 1n) * BigInt(prepare.vsize)) fail('The reported fee rate is higher than the fee pays');
  // The payment it replaces, when wallet-api sent its signed transaction: proven here (replacedBitcoinPayment), and the
  // reported `originalFee` must be the proven one.
  const replaced = replacedBitcoinPayment(prepare, summary);
  if (replaced !== undefined) {
    if (replaced.fee !== toSats(prepare.originalFee, 'originalFee')) {
      fail(`The reported fee of the payment differs from its proven fee of ${replaced.fee} sat`);
    }
    // The replacement rules (BIP 125 rules 3 and 4, as Bitcoin Core applies them) for the largest size the
    // cancellation can have: at least the payment's fee plus the incremental relay fee for its own size.
    const incremental = BigInt(Math.round(INCREMENTAL_RELAY_FEE_RATE * FEE_RATE_STEPS_PER_SAT));
    const perSat = BigInt(FEE_RATE_STEPS_PER_SAT);
    const required = replaced.fee + (incremental * BigInt(vsize.max) + perSat - 1n) / perSat;
    if (summary.fee < required) {
      fail(
        `The fee of ${summary.fee} sat is below ${required} sat: the payment's ${replaced.fee} sat plus ${INCREMENTAL_RELAY_FEE_RATE} sat/vB for ${vsize.max} vB`,
      );
    }
    // And a higher fee rate than the payment's (Bitcoin Core's feerate rule), for the largest sizes of both: never
    // stricter than what wallet-api prices from the payment's real size.
    if (summary.fee * BigInt(replaced.maxVsize) <= replaced.fee * BigInt(vsize.max)) {
      fail('The fee rate is not above the fee rate of the payment');
    }
  }
  if (expected.maxFee !== undefined && summary.fee > expected.maxFee) {
    fail(`The fee of ${summary.fee} sat exceeds the limit of ${expected.maxFee} sat`);
  }
  return summary;
}

/**
 * The payment a cancellation replaces, proven on this device from `originalTransaction` of wallet-api's answer and the
 * input amounts the replacement's PSBT proves ({@link proveReplacedBitcoinPayment}): its fee and its vsize. Undefined
 * when wallet-api sent no `originalTransaction`; then nothing about the payment is proven and `originalFee` is
 * wallet-api's word only. Throws `cancel-mismatch` for a transaction that is not the payment, does not spend exactly
 * the inputs of the replacement, or that the wallet did not sign (a P2WPKH witness of each input's own key with a valid
 * SIGHASH_ALL signature).
 */
export function replacedBitcoinPayment(
  prepare: Pick<WalletBitcoinCancelPrepare, 'originalTransaction' | 'replacesTxid'>,
  summary: Pick<BitcoinPsbtSummary, 'inputs'>,
): ReplacedBitcoinPayment | undefined {
  if (prepare.originalTransaction === undefined || prepare.originalTransaction === null) return undefined;
  if (typeof prepare.originalTransaction !== 'string') {
    throw new WalletError('cancel-mismatch', 'The replaced payment is no transaction');
  }
  return proveReplacedBitcoinPayment(prepare.originalTransaction, prepare.replacesTxid, summary.inputs);
}

/** A cancellation checked on this device: what the review shows and what is signed. */
export interface PreparedBitcoinCancel {
  blockchain: WalletBitcoinBlockchain;
  prepare: WalletBitcoinCancelPrepare;
  /** Decoded from the PSBT on this device. */
  summary: BitcoinPsbtSummary;
  /**
   * The payment it replaces, proven on this device ({@link replacedBitcoinPayment}): its fee and vsize. Absent while
   * wallet-api sends no `originalTransaction`.
   */
  replaced?: ReplacedBitcoinPayment;
}

/**
 * vsize of the signed transaction of a PSBT whose inputs are all P2WPKH (which `describeBitcoinPsbt` enforces):
 * 41 bytes plus a 108 (or 107) weight-unit witness per input, every output from its script, version, locktime,
 * counts and the segwit marker. `max` assumes 72-byte signatures, `min` 71-byte ones.
 */
export function estimateBitcoinVsize(summary: Pick<BitcoinPsbtSummary, 'inputs' | 'outputs'>): BitcoinVsizeEstimate {
  const inputs = summary.inputs.length;
  const outputBytes = summary.outputs.reduce((sum, output) => {
    const length = output.script.length / 2;
    return sum + 8 + varIntSize(length) + length;
  }, 0);
  const baseBytes = 4 + varIntSize(inputs) + 41 * inputs + varIntSize(summary.outputs.length) + outputBytes + 4;
  // Witness per input: item count, signature (length + DER + sighash byte), public key (length + 33).
  const witness = (signature: number) => 2 + inputs * (1 + 1 + signature + 1 + 33);
  return {
    // vsize is always ceil(weight / 4), for the smallest weight as well.
    min: Math.ceil((baseBytes * 4 + witness(71)) / 4),
    max: Math.ceil((baseBytes * 4 + witness(72)) / 4),
  };
}

/** The txid of a PSBT, or undefined when it cannot be read (then it is no confirmed transaction). */
function psbtTxidOrUndefined(psbt: string): string | undefined {
  try {
    return bitcoinPsbtTxid(psbt);
  } catch {
    return undefined;
  }
}

/** The txid this device computes from the PSBT of a prepared payment; it must be the `prepared` one (`txid-mismatch`). */
function preparedTxid(prepared: string, psbt: string): string {
  const txid = bitcoinPsbtTxid(psbt);
  if (txid !== prepared.toLowerCase()) {
    throw new WalletError('txid-mismatch', 'The prepared PSBT is not the transaction wallet-api reported');
  }
  return txid;
}

/** `txid`: the prepared one, read before the signature was awaited. */
function checkTxid(txid: string, signed: SignedBitcoinTransaction): SignedBitcoinTransaction {
  if (signed.txid !== txid.toLowerCase()) {
    throw new WalletError('txid-mismatch', 'The signed transaction differs from the prepared one');
  }
  return signed;
}

function varIntSize(n: number): number {
  return n < 0xfd ? 1 : n <= 0xffff ? 3 : 5;
}

function feeRateOfChoice(fees: WalletBitcoinFees | undefined, choice: WalletBitcoinFeeRateChoice): number {
  const rate = fees?.rates?.[choice];
  // A multiple of 0.1 sat/vB of at least 0.1, as wallet-api reports rates; not capped at 1000 (that limit is the
  // request's `feeRateSatPerVb` only), so a high fees() class is the bound the prepared rate is checked against.
  if (typeof rate !== 'number' || bitcoinFeeRateSteps(rate) === undefined) {
    throw new WalletError('invalid-fee-rate', `wallet-api reported no valid ${choice} fee rate: ${String(rate)}`);
  }
  return rate;
}

/** The request of a payment from `source`: own addresses with a change address, or the wallet of a device account. */
function prepareRequest<S extends object>(params: BitcoinPaymentParams, source: S) {
  const base = {
    ...source,
    destination: params.destination,
    // 0 goes to wallet-api, which refuses it with `AmountInvalid` and its user message (the amount rule is the
    // service's); a prepare it answered for 0 would still be refused by the verification on this device.
    amount: params.amount === 'max' ? 'max' : toSats(params.amount, 'amount', true).toString(),
    ...(params.rbf !== undefined ? { rbf: params.rbf } : {}),
    ...(params.includeUnconfirmed !== undefined ? { includeUnconfirmed: params.includeUnconfirmed } : {}),
    ...(params.allowOwnDestination !== undefined ? { allowOwnDestination: params.allowOwnDestination } : {}),
    // The DFX sale this payment pays, as given: wallet-api checks it (400 `SaleInvalid`) and answers the payment as a sale.
    ...(params.sale !== undefined ? { sale: params.sale } : {}),
  };
  if (params.feeRateSatPerVb !== undefined) {
    const rate = params.feeRateSatPerVb;
    if (bitcoinFeeRateSteps(rate) === undefined || rate > MAX_PREPARE_FEE_RATE) {
      throw new WalletError('invalid-fee-rate', `Invalid fee rate: ${String(rate)}`);
    }
    return { ...base, feeRateSatPerVb: rate };
  }
  // Always explicit, so the device bounds the fee by the same class the server uses.
  const choice = params.feeRate ?? 'normal';
  if (choice !== 'fast' && choice !== 'normal' && choice !== 'slow') {
    throw new WalletError('invalid-fee-rate', `Invalid fee rate choice: ${String(choice)}`);
  }
  return { ...base, feeRate: choice };
}

/** Whole satoshis from a number, bigint or decimal string, at most 21 million BTC; `invalid-amount` otherwise. */
export function toSats(value: unknown, label: string, allowZero = false): bigint {
  let amount: bigint | undefined;
  if (typeof value === 'bigint') amount = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) amount = BigInt(value);
  else if (typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value)) amount = BigInt(value);
  if (amount === undefined || amount < (allowZero ? 0n : 1n) || amount > 2_100_000_000_000_000n) {
    throw new WalletError('invalid-amount', `Invalid ${label}: ${String(value)}`);
  }
  return amount;
}

// Compile-time check, types only (the build type-checks this file; the tests only transpile): without a type argument
// the confirmation of `BitcoinSend`, `TransactionConfirmer` and `BitcoinSubmitError` is the passkey shape
// `WalletTransactionConfirmation`, so code written against the published types reads `.response` without narrowing.
// Widening a default to `WalletSubmitConfirmation` fails the build here.
type _PasskeyShape<T extends { response: unknown }> = T;
type _DefaultSendConfirmation = _PasskeyShape<NonNullable<Awaited<ReturnType<BitcoinSend['transactionConfirmation']>>>>;
type _DefaultGateConfirmation = _PasskeyShape<NonNullable<Awaited<ReturnType<TransactionConfirmer>>>>;
type _DefaultErrorConfirmation = _PasskeyShape<NonNullable<BitcoinSubmitError['confirmation']>>;
type _DefaultSubmitConfirmation = _PasskeyShape<
  NonNullable<NonNullable<Parameters<BitcoinSend['submit']>[2]>['confirmation']>
>;
