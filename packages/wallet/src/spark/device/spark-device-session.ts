import type {
  SparkWalletFollowReceiveOptions,
  SparkWalletPreparedSend,
  SparkWalletReceiveResult,
  SparkWalletSendDecision,
  SparkWalletSendOptions,
  SparkWalletSendOutcome,
  SparkWalletSendProgress,
  SparkWalletSendRequest,
  SparkWalletSendResult,
  SparkWalletSendStage,
  SparkWalletSession,
  SparkWalletStopReason,
  WalletApi,
  WalletPaymentApproval,
  WalletPaymentSwap,
  WalletSparkAmountFiat,
  WalletSparkCreateReceiveRequest,
  WalletSparkCreateSendRequest,
  WalletSparkLightningAddress,
  WalletSparkPayments,
  WalletSparkPaymentsQuery,
  WalletSparkReceive,
  WalletSparkRefusalCode,
  WalletSparkSend,
  WalletSparkSends,
  WalletSparkSendsQuery,
  WalletSparkSignRequest,
  WalletSparkState,
  WalletSubmitConfirmation,
  SparkWalletLnurlInvoice,
} from '@dfx.swiss/core';
import { decodeWalletSparkRenewContext, sparkSendResume, WALLET_SPARK_SIGN_MAX_LEAVES } from '@dfx.swiss/core';
import type { KeyValueStore } from '../../util/kv-store';
import type { SparkNetwork } from '../../config/environment';
import { checkSparkNetwork, SPARK_NETWORKS } from '../../config/spark-network';
import type { SparkNetworkGate } from '../../config/spark-network';
import type { KeyRing } from '../../derivation/keyring';
import { hexToBytes } from '../../util/bytes';
import { Emitter } from '../../util/emitter';
import { ParallelLane } from '../../util/parallel-lane';
import { WalletError } from '../../util/errors';
import { named, SWAP, type Names } from '../../session/bitcoin-send-input';
import { browserEnvironment, SparkEnvironment, sparkRetryDelay } from '../environment';
import type { SdkPrepareTransferRequest, SdkUnsignedTransferPackage } from '../sdk-types';
import type { WalletEnv } from '../../config/environment';
import { bytesToHex } from '../../util/bytes';
import { LIGHTNING_ADDRESS_DOMAINS, lightningAddressName, lightningAddressOf } from '../lightning-address';
import { decodeSparkJson, encodeSparkJson } from './spark-codec';
import {
  isTransactionConfirmationRequired,
  SparkConfirmationRestartError,
  SparkSendApproval,
} from './spark-send-confirmation';
import type { ConfirmableSparkSend, SparkTransactionConfirmer } from './spark-send-confirmation';
import {
  SPARK_SIGNER_CALL_TIMEOUT_MS,
  SparkDeviceSigner,
  SparkSdkLoaderLike,
  SparkSignerKind,
} from './spark-device-signer';
import { encodeSparkAddress } from '../../derivation/spark-keys';
import { decodeBolt11 } from './bolt11';
import {
  checkSparkLnurlDirect,
  checkSparkLnurlInvoice,
  checkSparkLnurlInvoiceSend,
  checkSparkLnurlOffer,
  checkSparkLnurlSend,
  checkSparkLnurlStillValid,
  SparkLnurlMismatchError,
  SparkLnurlUnreachableError,
} from './spark-lnurl-check';
import type { SparkLnurlCheck, SparkLnurlDirectCheck, SparkLnurlInvoiceCheck } from './spark-lnurl-check';
import { checkSparkScannedSend } from './spark-scanned-destination';
import type { Bolt11Info } from './bolt11';
import {
  byteArrayHex,
  checkSparkFiatQuote,
  checkSparkSend,
  checkSparkStoredDestination,
  checkSparkSwapSend,
  confirmedAmountSats,
  fiatAmountCents,
  parseSparkDestination,
  SparkDestination,
  SparkSendConfirmation,
  SparkSendMismatchError,
} from './spark-send-check';
import { isLostAnswer, SPARK_REQUEST_POLL_MS, SparkSendWait } from './spark-send-wait';
import { SPARK_CLAIM_JOBS, SparkClaimRule } from './spark-claim-rule';
import { sparkRenewalSighashes } from './spark-renewal';
import { SparkHeldLeafRule } from './spark-held-leaf-rule';
import { sparkClaimLeafIds, sparkTransferLeafIds, sparkTransferLeafKeysBound } from './spark-leaf-rule';
import { sparkHtlcScript, sparkKeyScript } from './spark-refund-tx';
import {
  checkSparkSendValue,
  checkSparkSwapValue,
  sparkExpectedSighashes,
  SparkSighashError,
  SparkSighashRule,
  SPARK_SWAP_MAX_SATS,
  SPARK_SWAP_TOO_LARGE_MESSAGE,
} from './spark-sighash-rule';
import type { SparkExpectedSighash } from './spark-sighash-rule';
import {
  proveSparkIdentity,
  signSparkIdentityProof,
  sparkProofBytes,
  withSparkIdentityProof,
} from './spark-identity-proof';
import { decideSignRequest, LightningAddressBinding, StartedReceive } from './spark-sign-policy';

/** Long poll of `GET sign-requests`; wallet-api's maximum. */
export const SPARK_POLL_WAIT_SECONDS = 25;
/** Pause before a request held back while this device is still creating its receive or send is read again. */
export const SPARK_DEFER_MS = 250;
/** How long one read of the Lightning address row may take. */
export const SPARK_ADDRESS_READ_TIMEOUT_MS = 10_000;
/** Longest pause before a request of the job `address` is tried again after its row could not be read. */
export const SPARK_ADDRESS_RETRY_MAX_MS = 8_000;
/**
 * How often a receive that waits for its payment is read. wallet-api's sync service stores an incoming payment with
 * its next sync (every 30 s while the session is live), so a shorter interval shows nothing sooner.
 */
export const SPARK_RECEIVE_FOLLOW_MS = 5_000;
/**
 * How long after the expiry of its invoice a receive is still read: a payment that arrived just before the expiry is
 * stored with the next sync.
 */
export const SPARK_RECEIVE_FOLLOW_GRACE_MS = 60_000;
/** Time kept free before a sign request expires, for its answer to reach wallet-api. */
export const SPARK_SIGN_ANSWER_MARGIN_MS = 2_000;
export { SPARK_REQUEST_POLL_MS };
/** How long `receive` waits for the payment request. */
export const SPARK_RECEIVE_TIMEOUT_MS = 60_000;
/** How long `send` waits for the prepared package. */
export const SPARK_SEND_PREPARE_TIMEOUT_MS = 120_000;
/** Receives and sends of this device the policy remembers (the oldest is dropped first). */
export const SPARK_MAX_STARTED = 50;
/**
 * Hashes of renewals the device remembers as signed, so that none is signed without end (the one signed longest ago
 * is dropped first): the 48 leaves wallet-api asks a device to sign for at once, seven transactions each, twelve times.
 */
export const SPARK_MAX_RENEWED_SIGHASHES = 4096;
/**
 * How often one signer signs the same hash of a renewal. The SDK tries a renewal the operators did not take again on
 * its next pass, with the same transactions, so the same hash is asked for again. Signing it again weakens nothing:
 * the device builds and checks the renewal anew each time, the transaction is the same one, which pays the leaf's own
 * script or the wallet's own key, and the signer draws fresh nonces for every share. The bound only keeps a sync
 * service from asking without end; it is the number of attempts the SDK makes for a claim.
 */
export const SPARK_RENEWAL_MAX_SIGNATURES = 5;
/**
 * How many public-key requests (`getPublicKeyForLeaf`) of one poll the device answers at once. A claim asks for the key
 * of every new leaf; the keys are derived on the device in milliseconds, so the time goes into the answers, one HTTP
 * request each. Four at once cuts that time to about a quarter for the five to seven keys of a claim without loading a
 * phone on a mobile connection with more requests than its browser runs to one host anyway (six in most browsers,
 * leaving room for the long poll and the app's own calls).
 */
export const SPARK_PARALLEL_KEY_ANSWERS = 4;

export type SparkDeviceStatus = 'idle' | 'starting' | 'running' | 'paused' | 'retrying' | 'stopped';

/** Why the session stopped for good; a new `connect` is needed. */
export type SparkDeviceStopReason = SparkWalletStopReason;

export interface SparkDeviceState {
  status: SparkDeviceStatus;
  /** Failed rounds in a row while `retrying`. */
  attempt: number;
  error?: SparkDeviceStopReason;
}

/** One answered sign request: signed, or refused with its code. Carries no argument and no result. */
export interface SparkSignOutcome {
  id: string;
  job: string;
  method: string;
  outcome: 'signed' | 'refused';
  /**
   * The refusal code. `answer-too-large`: the device signed, but wallet-api did not take the answer (413
   * `SparkAnswerTooLarge`); the answer was posted once and the request then refused with this code.
   */
  code?: WalletSparkRefusalCode;
}

/**
 * The wallet's own Lightning address as this device shows it (wallet-api docs/lightning-address.md, section 6):
 * - `off`: no address domain is pinned for the environment, or wallet-api answers that the feature `lightningAddress`
 *   or the spark family is off;
 * - `pending`: the address is being set up; no name is shown before wallet-api answers it `registered`;
 * - `registered`: the address, only when it equals this device's own derivation (`lightningAddressOf`);
 * - `failed`: not available right now, with wallet-api's code of the last attempt, or `address-mismatch` when the
 *   registered address is not the device's own derivation.
 */
export type SparkLightningAddressState =
  | { status: 'off' }
  | { status: 'pending' }
  | { status: 'registered'; address: string }
  | { status: 'failed'; errorCode: string };

/** The code of a registered address that is not this device's own derivation. */
export const LIGHTNING_ADDRESS_MISMATCH = 'address-mismatch';

export interface SparkDeviceSessionEvents {
  state: SparkDeviceState;
  signRequest: SparkSignOutcome;
  /** The new state; `undefined` when `disconnect` (also the one inside `connect`) forgot the address. */
  lightningAddress: SparkLightningAddressState | undefined;
}

export interface SparkDeviceSessionOptions extends SparkNetworkGate {
  /**
   * Spark network of this session; default mainnet. Pass `sparkNetworkOf(config, { env, regtestEnvs })` of
   * wallet-api's `GET /v1/wallet/config`, which names the network its sync service runs on. The session signs with the
   * SDK's signers of this network, pins its SSP, and reads only destinations of it (`spark1…`/`lnbc…` on mainnet,
   * `sparkrt1…`/`lnbcrt…` on regtest). `regtest` needs `env` of an enabled non-PRD environment (by default only LOC;
   * a DEV or STG build names itself in `regtestEnvs`), exactly as Bitcoin regtest: the constructor throws
   * `network-not-allowed` otherwise, and `invalid-network` for an unknown value.
   */
  network?: SparkNetwork;
  /**
   * The Spark switch; anything but `true` is off. Pass `families.spark` of wallet-api's `GET /v1/wallet/config`.
   * While it is off, `connect` stops at once with `disabled`: nothing is loaded, the mnemonic is not read and no
   * request is sent.
   */
  enabled?: boolean;
  api: WalletApi;
  /** Wallet session token; default the token stored on `api`. */
  token?: string;
  /**
   * The wallet account of this device: `accountId` of the answer of its own login or registration (`WalletApiAuth`).
   * Before every session start the device proves its Spark identity to wallet-api, and the message it signs names
   * this account (wallet-api docs/spark-spike.md, section 9). Without it the session stops with `account-missing`.
   */
  accountId?: string;
  /**
   * The passkey confirmation of every send (wallet-api feature `transactionPasskeyConfirmation`, its only switch), the
   * Spark counterpart of `BitcoinSend`'s `confirmTransaction`: `WalletApiAuth.sparkSendConfirmer` for the passkey of
   * the session. `send` asks it for the challenge of the send it shows before `confirm` is called; the confirming click
   * opens the prompt (`approval.approve()`), the assertion goes to wallet-api with the user's confirmation of the send
   * (`POST spark/send/:id/confirm`), and the device signs the package only after wallet-api took it. Without it no
   * passkey is asked: while wallet-api has the feature on it refuses that confirmation with 403
   * `TransactionConfirmationRequired`, before a package is signed, and the send ends refused
   * (`SparkConfirmationRestartError`).
   */
  confirmTransaction?: SparkTransactionConfirmer;
  /** Default: the shared loader of the real SDK. */
  loader?: SparkSdkLoaderLike;
  /** Default: `browserEnvironment()`. */
  environment?: SparkEnvironment;
  /**
   * The environment of the app build. Its address domain in `LIGHTNING_ADDRESS_DOMAINS` is the only domain for which
   * the device signs the register message of its Lightning address (job `address`) and shows the address; without an
   * environment, or for one without a domain, it signs none and the address is `off`.
   */
  env?: WalletEnv;
  random?: () => number;
  now?: () => number;
  /** Makes the request id of a send that is given none; default `crypto.randomUUID()`. */
  uuid?: () => string;
  /**
   * The direct check of a scanned link (README "Scan to pay", owner decision D1): a send of an LNURL lookup asks the
   * DFX API of the package's own list for `env` for the invoice of the scanned link itself (`scanned` of the send
   * request), from the confirming click on (beside the passkey step), and signs only exactly that invoice: the answer
   * is required before a leaf swap is confirmed and before the signature, and the package after a swap is asked for anew. A lookup names only a DFX API host; a third-party Lightning address or LNURL-pay is no lookup: its invoice
   * is fetched from the callback of the scanned server's pay request (that host or another public one) with
   * `fetchSparkLnurlInvoice` and sent as `lnurlInvoice` (D2), which needs no
   * direct check. This package never makes the request: `get` is the app's (its `fetch`).
   * Required for every send of a lookup: without `get` it is refused with `spark-lnurl-unreachable` before the send is
   * created.
   */
  lnurlDirectCheck?: SparkLnurlDirectCheck;
  /**
   * The device's own storage of the payments the user started here (README "Scanned destination", resume): for each
   * send the request as the device bound it to the scanned text (the scanned or typed text, the lookup or the invoice
   * the device fetched, the confirmed amount), by its `clientRequestId` and in a namespace of the wallet's Spark
   * identity. A send taken up again (`send` without a device-held input) is bound to this record, never to the row
   * wallet-api lists; without the record it is refused (`spark-send-unbound`) and `sends()` lists it as decline-only.
   * Before the device signs a package of a send, its record is marked signed (persisted before the signature is
   * posted), with the send id it signed: a signed record, and any send of that send id under whatever request id, is
   * never taken up again (`spark-send-signed`), whatever wallet-api lists later, and `sends()` lists such a send as
   * decline-only with `deviceSigned`. A record goes when its send is final or declined
   * (one of a send that another payment took up: with the next `sends()` after it is final),
   * at the latest {@link SPARK_SEND_RECORD_MAX_MS} after its last activity, and with {@link forgetSparkSendRecords}
   * (sign-out). Without this option nothing is stored and no send is taken up.
   */
  sendRecords?: KeyValueStore;
}

/** A send that names nothing this device holds (no scanned text, lookup or fetched invoice, and no stored record). */
export class SparkSendUnboundError extends WalletError {
  constructor() {
    super('spark-send-unbound', 'This payment is not bound to a code scanned on this device; scan the code again');
  }
}

/**
 * A send this device already signed a package for (its record is marked signed): it is only followed, never signed
 * again. A new payment needs a new scan, and the earlier one may still complete.
 */
export class SparkSendSignedError extends WalletError {
  constructor() {
    super(
      'spark-send-signed',
      'This device already signed this payment; it may still complete. Do not pay it again; scan the code again only for a new payment',
    );
  }
}

/** The request of a send as the device bound it, kept in `sendRecords` under its `clientRequestId`. */
interface SparkSendRecord {
  request: Omit<SparkSendRequest, 'clientRequestId'>;
  /** The last activity of the user's payment on this device: started, taken up again, or signed. */
  storedAt: number;
  /** When this device signed a package of the send; set (and persisted) before the signature is posted. */
  signedAt?: number;
  /** The send at wallet-api whose package this device signed. */
  sendId?: string;
}

/** A record no send is marked signed in: the only kind a decline removes. */
const unsigned = (record: SparkSendRecord): boolean => record.signedAt === undefined;

/**
 * The record of a request id whose send `sendId` ended: removed when it is unsigned or marked signed for that very send;
 * one marked signed for another send of its request id (taken over) stays.
 */
const ended =
  (sendId: string) =>
  (record: SparkSendRecord): boolean =>
    record.signedAt === undefined || record.sendId === sendId;

/** How long an unsigned record of a send wallet-api no longer lists is kept (a send that was never created). */
export const SPARK_SEND_RECORD_KEEP_MS = 24 * 60 * 60 * 1000;
/** The longest a record is kept on the device after its last activity (`storedAt`), whatever wallet-api lists. */
export const SPARK_SEND_RECORD_MAX_MS = 7 * 24 * 60 * 60 * 1000;

/** The namespace of the index of wallets with records on this device (key: the hex Spark identity). */
const SPARK_SEND_RECORD_INDEX = 'spark-send-records';

/**
 * Removes every record of every wallet on this device (`sendRecords` of {@link SparkDeviceSession}), for the sign-out
 * and the removal of a wallet from the device. A send signed before is then no longer marked on this device.
 */
export async function forgetSparkSendRecords(store: KeyValueStore): Promise<void> {
  for (const identity of await store.keys(SPARK_SEND_RECORD_INDEX)) {
    await store.clear(`${SPARK_SEND_RECORD_INDEX}:${identity}`);
  }
  await store.clear(SPARK_SEND_RECORD_INDEX);
}

/** How long `send` and `followSend` follow a signed payment to its end. */
export const SPARK_SEND_FOLLOW_TIMEOUT_MS = 120_000;
/** How often one `send` call renews its package (run out, or asked for by the user) before it gives up. */
export const SPARK_SEND_MAX_RENEWALS = 3;
/** How often one `send` call posts its request when the answer is lost on the way (same request id each time). */
export const SPARK_SEND_CREATE_ATTEMPTS = 3;
/**
 * How long a `send` call the user cancelled before their yes waits, from the cancel on, until wallet-api has prepared
 * its send, so it can close it: wallet-api refuses only a prepared send (`requested` answers 409 `SparkRequestClosed`).
 */
export const SPARK_SEND_CANCEL_CLOSE_MS = 300_000;

/**
 * What `send` shows the user before it signs (`SparkWalletPreparedSend` of `@dfx.swiss/core`): the sats, the fee and
 * the total of the prepared package, and for an amount entered in fiat the fiat amount and the price it was
 * converted with.
 */
export type SparkPreparedSend = SparkWalletPreparedSend;

/**
 * One payment (`SparkWalletSendRequest` of `@dfx.swiss/core`): `destination` as pasted or scanned (read on the device
 * with `parseSparkDestination`), the amount as `amountSats` or `amountFiat` (neither for an invoice with its own
 * amount), an optional upper bound `maxTotalSats` and the `clientRequestId` of the payment intent. The total is
 * fixed by what the user confirms: the device signs only the package whose amount and fee `confirm` showed.
 */
export type SparkSendRequest = SparkWalletSendRequest;
export type SparkSendDecision = SparkWalletSendDecision;
export type SparkSendStage = SparkWalletSendStage;
export type SparkSendProgress = SparkWalletSendProgress;
export type SparkSendOutcome = SparkWalletSendOutcome;
export type SparkSendResult = SparkWalletSendResult;
export type SparkSendOptions = SparkWalletSendOptions;

/**
 * The invoice has a send of this account that is already signed and on its way (`sendId`). Nothing was created,
 * renewed or signed; follow that send with `followSend(sendId)` instead of paying again.
 */
export class SparkSendOpenError extends WalletError {
  constructor(readonly sendId: string) {
    super('spark-send-open', 'A payment to this invoice is already on its way');
  }
}

/**
 * The fee shown at the confirmation is binding (owner decision Q5 of 2026-12-14). After the user confirmed a send,
 * its package had to be prepared again (it ran out), and the new package costs more: `feeSat` instead of the
 * `confirmedFeeSat` the user said yes to. Nothing was signed for the new package and the user is not asked a second
 * time; the send is closed as refused. There is no tolerance: one sat more is refused. A new payment shows the fee
 * that holds now.
 */
export class SparkFeeIncreasedError extends WalletError {
  constructor(
    readonly sendId: string,
    readonly confirmedFeeSat: number,
    readonly feeSat: number,
  ) {
    super('spark-fee-increased', 'The fee rose after the confirmation; the send was not signed');
  }
}

/**
 * The payment needs a leaf swap that gives away more than the device allows (`SPARK_SWAP_MAX_SATS`): `swapSats`
 * instead of at most `maxSwapSats`. The user was not asked, nothing was signed, and the send is closed as refused.
 * This is the case of a wallet whose only leaves that cover the payment are worth more than the cap: it cannot make
 * this payment while the cap holds; a smaller amount may work. The message is a sentence for the user
 * (`SPARK_SWAP_TOO_LARGE_MESSAGE`); an app may map the code to a text of its own.
 */
export class SparkSwapTooLargeError extends WalletError {
  readonly maxSwapSats = Number(SPARK_SWAP_MAX_SATS);

  constructor(
    readonly sendId: string,
    readonly swapSats: number,
  ) {
    super('spark-swap-too-large', SPARK_SWAP_TOO_LARGE_MESSAGE);
  }
}

/**
 * The user confirmed a send with its leaf swap, and the package wallet-api stored after the swap is not that payment:
 * `amountSat` and `feeSat` instead of the confirmed `confirmedAmountSat` and `confirmedFeeSat`. One confirmation is
 * good for one swap and one package with exactly the confirmed amount and fee, so this package is not signed and the
 * user is not asked a second time; the send is closed as refused. A new payment shows what holds now.
 */
export class SparkSwapChangedError extends WalletError {
  constructor(
    readonly sendId: string,
    readonly confirmedAmountSat: number,
    readonly confirmedFeeSat: number,
    readonly amountSat: number,
    readonly feeSat: number,
  ) {
    super('spark-swap-changed', 'The package after the leaf swap is not the confirmed payment; it was not signed');
  }
}

/**
 * `POST send` answered 429 `DestinationRateLimited`: the account used its requests of the last minute (60, shared
 * between creating a send and the destination check). wallet-api stored nothing and nothing was signed. The same
 * payment intent can be sent again a little later, with the same `clientRequestId`; `send` does not repeat it by
 * itself. `cause` is wallet-api's refusal, `userMessage` its sentence for the user when it sends one.
 */
export class SparkSendRateLimitedError extends WalletError {
  readonly retryable = true;
  readonly userMessage?: string;

  constructor(
    readonly clientRequestId: string,
    cause: unknown,
  ) {
    super('spark-send-rate-limited', 'Too many payment requests in the last minute; try again shortly', { cause });
    const userMessage = (cause as { userMessage?: unknown } | null)?.userMessage;
    if (typeof userMessage === 'string') this.userMessage = userMessage;
  }
}

/**
 * wallet-api no longer stores this send (404 `SparkRequestNotFound`): it removes a send 30 days after it became
 * final (`published`, `failed`, `refused`, `expired`), and an id it never stored answers the same. There is nothing
 * to read, follow, renew or decline. A send that is not final is never removed, so this is never an open payment;
 * the payment of a published send stays in the history list (`payments()`). `gone` is the id that was asked for.
 */
export class SparkSendGoneError extends WalletError {
  constructor(
    readonly gone: string,
    cause: unknown,
  ) {
    super('spark-send-gone', 'This send is no longer stored; a published payment is in the history list', { cause });
  }
}

/**
 * The user cancelled the send before their yes (`cancelled` of the send options): nothing was confirmed or signed.
 * `sendId` names the send at wallet-api when one was created; `cause` is what ended the call, where it was no cancel
 * of its own.
 */
export class SparkSendCancelledError extends WalletError {
  constructor(
    readonly sendId?: string,
    cause?: unknown,
  ) {
    super('spark-send-cancelled', 'The user cancelled the send before confirming it; nothing was signed', { cause });
  }
}

/** A `send` call of this session while it runs: what another call must know of it once the user cancelled it. */
interface SendCall {
  /** The request id of its payment intent, once it is fixed. */
  clientRequestId: string;
  /** The send it works on, once wallet-api answered it. */
  sendId?: string;
  /**
   * That send was made by another payment and taken up through `SparkInvoiceSendOpen`: its request id is only
   * wallet-api's word, so the call removes no record for it (the cleanup of `sends()` does). For a send made for the
   * call, the record is the one of `clientRequestId`, which the call wrote itself.
   */
  takenUp?: boolean;
  /** The user said yes in this call: from then on a cancel is no longer asked. */
  yes: boolean;
  /**
   * The user cancelled it before their yes: from then on it only closes its send, and a new send of the same payment
   * waits for it.
   */
  cancelled: () => boolean;
  /**
   * The session stopped since the call started: it ended, was started again (for another key ring or with the same one),
   * or was stopped by wallet-api or a lock. From then on nothing is posted or refused for a call that is cancelled or
   * waits for a cancelled one, and no call removes a record. A signed send is still followed.
   */
  stopped: () => boolean;
  /** Settles once the call has ended. */
  done: Promise<void>;
  end: () => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A request id wallet-api answers (in lower case) names the request id `id` of this device, in any case. */
function sameRequestId(answered: unknown, id: string): boolean {
  return typeof answered === 'string' && answered.toLowerCase() === id.toLowerCase();
}

/** An answer of wallet-api about the send `id`: refused when it names another send. */
function answerOf(id: string, answer: WalletSparkSend | undefined): WalletSparkSend {
  if (answer?.id !== id) throw new SparkSendMismatchError('send');
  return answer;
}

/** A send the device has signed or wallet-api holds a signature of: it is never renewed, declined or signed again. */
function isSigned(send: WalletSparkSend): boolean {
  return send.signedAt !== null || ['signed', 'publishing', 'published', 'unknown'].includes(send.status);
}

const OUTCOMES: Readonly<Record<string, SparkSendOutcome>> = {
  requested: 'open',
  prepared: 'open',
  signed: 'pending',
  publishing: 'pending',
  published: 'published',
  unknown: 'unknown',
  failed: 'failed',
  refused: 'refused',
  expired: 'expired',
};

/**
 * Where a send stands (`SparkWalletSendResult`). `unknown` is not `failed`: wallet-api could not tell whether the
 * payment went out and settles it later, so it must not be paid again; only `failed`, `refused` and `expired` may. A
 * status this client does not know counts as `pending`: not final, and not to be paid again.
 */
export function sparkSendResult(send: WalletSparkSend): SparkSendResult {
  const outcome = Object.prototype.hasOwnProperty.call(OUTCOMES, send.status) ? OUTCOMES[send.status] : 'pending';
  const mayPayAgain = outcome === 'failed' || outcome === 'refused' || outcome === 'expired';
  return { send, outcome, final: mayPayAgain || outcome === 'published', mayPayAgain };
}

/**
 * What a `send` call fixed before it asked wallet-api: the amount as entered, the request id of the intent and the swap
 * through DFX the send pays, if any.
 */
interface SendIntent {
  amountSats?: number;
  amountFiat?: WalletSparkAmountFiat;
  maxTotalSats?: number;
  clientRequestId: string;
  swap?: WalletPaymentSwap;
}

/** What the session keeps of a receive the user started. */
interface BoundReceive extends StartedReceive {
  /** How often the signer was asked for the preimage shares of this receive (`SPARK_MAX_RECEIVE_PREPARATIONS`). */
  preparations: number;
  /**
   * The payment hashes the device's own signer answered for this receive (`prepareLightningReceive`), as hex: at most
   * `SPARK_MAX_RECEIVE_PREPARATIONS`.
   */
  paymentHashes: string[];
  /** The payment request the device checked and handed to the app. */
  paymentRequest?: string;
}

/** What a payment request of a receive must be and is not; see {@link SparkReceiveMismatchError}. */
export type SparkReceiveMismatch = 'payment-request' | 'payment-hash' | 'amount' | 'fiat' | 'address';

/**
 * wallet-api answered a receive with a payment request that is not this wallet's own, so it is not shown: whoever
 * pays it would pay someone else. `mismatch` names what is wrong: `payment-request` (none, no invoice of the
 * session's network, or another one than the one this session checked for the receive), `payment-hash` (a BOLT11
 * invoice whose payment hash the device's signer did not make for this receive), `amount` (not the amount the user
 * asked for), `fiat` (an invoice asked for in fiat whose answer does not carry that fiat amount, a price of its
 * currency, and sats that are the amount at that price) or `address` (not the Spark address of this wallet).
 */
export class SparkReceiveMismatchError extends WalletError {
  constructor(readonly mismatch: SparkReceiveMismatch) {
    super('spark-receive-mismatch', `The payment request of the receive is not this wallet's own (${mismatch})`);
  }
}

/**
 * The sats the invoice of a receive must ask for: those the user entered, none when the user gave no amount, and for
 * an amount entered in fiat the sats wallet-api converted it to, once its answer carries that fiat amount and a price
 * of its currency at which they are that amount (`checkSparkFiatQuote`, the check of a send); `fiat` otherwise. The
 * device cannot know the market price: it checks that amount, price and sats fit together, and the screen shows them.
 */
function askedReceiveSats(row: WalletSparkReceive, request: WalletSparkCreateReceiveRequest): number | undefined {
  if (request.amountFiat === undefined) return request.amountSats;
  try {
    return checkSparkFiatQuote(
      {
        amountSats: row.amountSats,
        amountFiat: row.amountFiat ?? null,
        rate: row.rate ?? null,
        amountSat: row.amountSats,
      },
      request.amountFiat,
    );
  } catch {
    throw new SparkReceiveMismatchError('fiat');
  }
}

/**
 * What the session keeps of a send it created or took up: whether the user said yes to it on this device. Before that
 * its job gets at most public keys and the renewal of a leaf, which moves nothing (README "Renewal rule"). Only after
 * the yes are its other signing requests answered (`prepareTransfer`, `prepareClaim`, `signMessage`, and `signFrost`
 * without a renewal context), and only then does the device sign a package of it. One yes signs one package, and a send
 * whose package the device signed is never signed again: whatever wallet-api answers to the signature, it is only
 * followed.
 */
type BoundSend =
  | { confirmed: false }
  | {
      confirmed: true;
      /** The amount and the fee the user said yes to, in sats: what a leaf swap of this send may be for. */
      totalSats: number;
      /** The device answered a leaf swap for this yes. One yes, one swap. */
      swapped: boolean;
      /**
       * The value of the leaf swap the user was shown and said yes to, in sats. Absent when the yes was for a package
       * (a send that needed no swap): then no leaf swap is answered for it.
       */
      swapSats?: number;
      /**
       * The device signed the package of this send: the yes is used up. It still covers the FROST shares of that
       * package's refunds (its job keeps its binding), but no other package, no leaf swap and no new yes.
       */
      packageSigned?: true;
    };

/** What the user said yes to in one `send` call: the amount and the fee, and whether the yes named a leaf swap. */
interface ConfirmedSend {
  amountSat: number;
  feeSat: number;
  /**
   * Set when the yes was given to a send that waited for its leaf swap. wallet-api took that confirmation (with its
   * passkey assertion, while it asks for one) for this amount and fee, so the package that follows the swap with
   * exactly them is signed without a second question.
   */
  swap?: true;
}

// The fields of a send request, complete by their types: a new field fails the build until it is named here.
const REQUEST: Names<SparkSendRequest> = {
  destination: true,
  lookupId: true,
  scanned: true,
  amountFromCode: true,
  lnurlInvoice: true,
  amountSats: true,
  amountFiat: true,
  maxTotalSats: true,
  clientRequestId: true,
  swap: true,
};
const AMOUNT_FIAT: Names<WalletSparkAmountFiat> = { amount: true, currency: true };
const LNURL_INVOICE: Names<SparkWalletLnurlInvoice> = {
  kind: true,
  address: true,
  link: true,
  host: true,
  metadata: true,
  bolt11: true,
  amountSats: true,
};

/**
 * The request of a `send` call with its own copy of everything it holds, taken before the first await: a caller that
 * changes its objects later (while the user is asked, say) changes neither what is posted nor what is stored. Every
 * field is read once and by its name, so one an object only answers through a getter of its class is held too: a
 * spread would drop it, and with it a limit or a check the caller asked for.
 */
function snapshotOf(given: SparkSendRequest): SparkSendRequest {
  const request = named(given, REQUEST);
  if (request.amountFiat) request.amountFiat = named(request.amountFiat, AMOUNT_FIAT);
  if (request.lnurlInvoice) request.lnurlInvoice = named(request.lnurlInvoice, LNURL_INVOICE);
  if (request.swap) request.swap = named(request.swap, SWAP);
  return request;
}

/** Whether two payments pay the same swap through DFX (all its fields), or both none. */
function swapsEqual(one: WalletPaymentSwap | null | undefined, other: WalletPaymentSwap | null | undefined): boolean {
  return (Object.keys(SWAP) as (keyof WalletPaymentSwap)[]).every((name) => one?.[name] === other?.[name]);
}

/**
 * What wallet-api is asked to pay for `request`, as text: its lookup, or its destination and amount. A repetition that
 * wallet-api answers with the same send gives the same text (`10.5` is `10.50`; an invoice in any case and with or
 * without `lightning:`; the amount of an invoice with its own is that one, named or not).
 */
function paymentText(request: SparkSendRecord['request'], network: SparkNetwork): string {
  if (request.lookupId !== undefined) return `lookup ${request.lookupId}`;
  const text = request.lnurlInvoice ? request.lnurlInvoice.bolt11 : (request.destination as string);
  const destination = parseSparkDestination(text, network);
  const { amountFiat } = request;
  const amount = amountFiat
    ? `${fiatAmountCents(amountFiat)} ${amountFiat.currency}`
    : confirmedAmountSats({ destination, amountSats: request.amountSats, maxTotalSats: 0 });
  return `${destinationText(destination)} ${amount}`;
}

/** Whether two requests are the same payment: one lookup, or one destination and amount, and one swap or none. */
function samePayment(
  one: SparkSendRecord['request'],
  other: SparkSendRecord['request'],
  network: SparkNetwork,
): boolean {
  return paymentText(one, network) === paymentText(other, network) && swapsEqual(one.swap, other.swap);
}

/**
 * Whether wallet-api's `row` pays the swap through DFX the user started (`swap`), or none when they started none. A
 * row without the field `dfxSwap` (the feature is off) says nothing about a swap; it counts as none here, so where the
 * row may be of another payment, the device's own record decides (`paysSwapOf`).
 */
function paysSwap(row: WalletSparkSend, swap: WalletPaymentSwap | undefined): boolean {
  return swapsEqual(row.dfxSwap, swap);
}

/** The leaf swap a send names (`swap` of the row), as far as it is an object. */
function swapOf(send: WalletSparkSend): { sats?: unknown; confirmedAt?: unknown } | undefined {
  return isRecord(send.swap) ? send.swap : undefined;
}

/** A prepared send without a package. */
function hasNoPackage(send: WalletSparkSend): boolean {
  return send.status === 'prepared' && (send.package === null || send.package === undefined);
}

/** A prepared send that waits for the user's confirmation of its leaf swap: no package, and a swap not confirmed. */
function awaitsSwapConfirmation(send: WalletSparkSend): boolean {
  const swap = swapOf(send);
  return hasNoPackage(send) && swap !== undefined && typeof swap.confirmedAt !== 'string';
}

/** A prepared send whose leaf swap is confirmed at wallet-api and whose package is not stored yet. */
function isSwapRunning(send: WalletSparkSend): boolean {
  return hasNoPackage(send) && typeof swapOf(send)?.confirmedAt === 'string';
}

const STOP_CODES: Readonly<Record<string, SparkDeviceStopReason>> = {
  'keyring-wiped': 'locked',
  'spark-identity-mismatch': 'identity-mismatch',
  SparkIdentityMismatch: 'identity-mismatch',
  SparkAddressMissing: 'address-missing',
  // The identity proof of the session start. `SparkIdentityProofInvalid` arrives here only after the one repetition
  // with a fresh challenge (`withSparkIdentityProof`).
  'spark-account-missing': 'account-missing',
  'spark-identity-challenge-invalid': 'identity-challenge-invalid',
  'spark-identity-signature-invalid': 'identity-proof-invalid',
  SparkIdentityProofRequired: 'identity-proof-required',
  SparkIdentityProofInvalid: 'identity-proof-invalid',
  SparkIdentityInUse: 'identity-in-use',
  WalletFamilyDisabled: 'family-disabled',
  SessionRequired: 'unauthorized',
  SessionInvalid: 'unauthorized',
};

/** wallet-api's answers that the Lightning address is switched off: the feature, or the spark family before it. */
const OFF_CODES = ['WalletFeatureDisabled', 'WalletFamilyDisabled'];

/** True when `answer` is one of the three answers of `WalletSparkLightningAddress`, with its field. */
function isLightningAddressRow(answer: unknown): answer is WalletSparkLightningAddress {
  const row = (answer ?? {}) as Record<string, unknown>;
  const filled = (value: unknown) => typeof value === 'string' && value !== '';
  if (row.status === 'pending') return row.id === undefined || filled(row.id);
  if (row.status === 'registered') return filled(row.address);
  return row.status === 'failed' && filled(row.errorCode);
}

/** A sign request that was closed meanwhile (answered elsewhere, expired, unknown): nothing to do. */
const CLOSED_CODES = ['SparkRequestExpired', 'SparkRequestClosed', 'SparkRequestNotFound'];

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A public-key request the loop answers beside the others (README "Parallel public keys"): the key of a leaf,
 * from the Spark signer, in any job but `address`. Deciding and answering it reads only the binding of its job and its
 * own entry of the answers that were too large; it changes no rule, claim, held leaf or binding, and its signer call
 * derives a public key without changing the signer. Everything else, also a key request of the job `address` (which
 * reads the address row and counts its failures), stays in the order of the poll, one at a time.
 */
function isParallelKeyRequest(request: WalletSparkSignRequest): boolean {
  return request.signer === 'spark' && request.method === 'getPublicKeyForLeaf' && request.job !== 'address';
}

/** What a parallel answer checks right before it is sent: the session it belongs to, and the key ring of it. */
interface SparkAnswerGuard {
  alive: () => boolean;
  keys: KeyRing;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Puts `key` into `map` as its newest entry; beyond `limit` entries the one that is there longest is dropped. */
function rememberUpTo<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value as K);
}

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  rememberUpTo(map, key, value, SPARK_MAX_STARTED);
}

function destinationText(destination: SparkDestination): string {
  return destination.kind === 'bolt11' ? destination.invoice : destination.address;
}

/**
 * wallet-api did not take the body because it is too large (413, `SparkAnswerTooLarge`; a proxy in front of it
 * answers 413 without that code). It stored nothing, and the same bytes will never fit: posting them again is
 * pointless, so an answer or a signature that gets this is never posted a second time.
 */
export function isSparkAnswerTooLarge(error: unknown): boolean {
  return (error as { statusCode?: unknown } | null)?.statusCode === 413 || codeOf(error) === 'SparkAnswerTooLarge';
}

/**
 * The device's Spark session (wallet-api docs/spark-spike.md, step S3). The Breez SDK runs in the sync service of
 * wallet-api; this device only signs, and talks only to wallet-api. The session works on one Spark network
 * (`options.network`, default mainnet) and refuses destinations, packages and SSP identities of the other one.
 * `connect` opens the device signer, announces the
 * session (`PUT session`), then long-polls the sign requests, decides each with `decideSignRequest`, signs or
 * refuses, and answers. It stops on `disconnect()`, when the key ring is wiped (lock), and pauses while the page is
 * hidden or offline; a stop or pause ends the session (`DELETE session`) and frees the signer. Errors back off from
 * 2 s to 60 s.
 */
export class SparkDeviceSession implements SparkWalletSession {
  private readonly emitter = new Emitter<SparkDeviceSessionEvents>();
  private readonly environment: SparkEnvironment;
  private readonly now: () => number;
  private current: SparkDeviceState = { status: 'idle', attempt: 0 };
  private generation = 0;
  private keys?: KeyRing;
  private signer?: SparkDeviceSigner;
  private sessionOpen = false;
  private unsubscribe?: () => void;
  private wake?: () => void;
  private creating = 0;
  private readonly receives = new Map<string, BoundReceive>();
  /**
   * The sends this device created or took up in this session ({@link BoundSend}). A send is bound at the user's
   * confirmation, not at its creation: until `confirm` answered `true` (and the passkey, where it is required), the
   * sign requests of its job get only public keys and the renewal of a leaf, which moves nothing (README "Renewal
   * rule"), and no renewal either once a cancelled call closes the send ({@link cancelledSends}).
   */
  private readonly boundSends = new Map<string, BoundSend>();
  /** The request ids of the sends this session signed a package of; never taken up again (`spark-send-signed`). */
  private readonly signedRequests = new Set<string>();
  /**
   * The send ids this session signed a package of. A send taken over from another request id (`SparkInvoiceSendOpen`)
   * keeps its own request id, so the mark also holds by send id, whichever request id or record names the send.
   */
  private readonly signedSends = new Set<string>();
  /** The end of the newest write of an unsigned record, per wallet and request id in lower case ({@link inRecordTurn}). */
  private readonly recordTurns = new Map<string, Promise<void>>();
  /**
   * The hashes the device computed for the leaves of the `prepareClaim` and `prepareTransfer` sign requests it
   * answered, per job: the only hashes `signFrost` signs besides those of {@link packageSighashes} (README "FROST
   * rule"). They end with the open claims.
   */
  private sighashes = new SparkSighashRule();
  /**
   * The hashes the device computed for the package of each send it signed after the user's yes. They come from the
   * user's confirmation, not from a sign request, and stay while the send is bound: until the signer is freed, the
   * send is unbound, or its package ran out.
   */
  private packageSighashes = new SparkSighashRule();
  /**
   * The claims this device prepared and has not signed yet: the only messages `signMessage` signs. They belong to
   * one signer and one announced session: {@link forgetClaims} replaces the rule whenever the signer is closed
   * (`release`: disconnect, a new `connect`, a pause, a stop) and whenever a round failed and the session is
   * announced again, so no claim prepared with one signer, key ring or session is ever signed with another.
   */
  private claims = new SparkClaimRule();
  /**
   * The leaves the device knows the wallet to hold, from what its own signer answered since `connect`: no other
   * `prepareClaim` is answered for them, and a leaf leaves them when the device signed it away (README "Held leaf
   * rule"). They are knowledge about one wallet, so a new
   * `connect` starts with none; a pause or a failed round keeps them.
   */
  private held = new SparkHeldLeafRule();
  /**
   * The hashes of renewals the device's signer was asked to sign, by leaf and hash, each with how often: none is
   * signed more than {@link SPARK_RENEWAL_MAX_SIGNATURES} times while it is counted here (README "Renewal rule"). Beyond
   * {@link SPARK_MAX_RENEWED_SIGHASHES} entries the one signed longest ago is dropped, and its hash counts from none
   * again. They belong to one signer: a new one starts with none.
   */
  private renewed = new Map<string, number>();
  /** Sign requests whose answer wallet-api refused as too large (413) and whose refusal has not arrived yet. */
  private readonly tooLarge = new Map<string, true>();
  /** The `send` calls that run, each from the moment its request id is fixed. */
  private readonly sendCalls = new Set<SendCall>();
  /**
   * The sends a cancelled `send` call of this session sent a refusal for (`closeCancelled`): their jobs get no renewal
   * of a leaf signed, also once that call has ended. Removed when the send turns out signed in that close, or when a
   * call that is not cancelled takes the send up again; `disconnect` clears them.
   */
  private readonly cancelledSends = new Set<string>();
  /** Ends the waits of the sends that are being prepared or swapped; called when the session stops. */
  private readonly sendWaits = new Set<() => void>();
  /**
   * Counts the stops of the session, so a send also notices one that came while none of its waits was running. It
   * changes with every change of the key ring or the run (`connect`, `disconnect`) and with every {@link stop}, so it is
   * the one answer to whether the session a `send` call started in still runs ({@link SendCall.stopped}).
   */
  private sendStops = 0;

  /** The Spark network of this session, checked against the environment of the build. */
  readonly network: SparkNetwork;
  private address?: SparkLightningAddressState;
  /** Counts the calls of `lightningAddress()`, so only the newest one stores its answer. */
  private addressRead = 0;
  /** Failed reads of the row in a row for the job `address`; sets the pause before the next one. */
  private addressFailures = 0;

  constructor(private readonly options: SparkDeviceSessionOptions) {
    this.network = checkSparkNetwork(options.network, { env: options.env, regtestEnvs: options.regtestEnvs });
    this.environment = options.environment ?? browserEnvironment();
    this.now = options.now ?? (() => Date.now());
  }

  /** State of the device session (not of the wallet; see `state()`). */
  get sessionState(): SparkDeviceState {
    return { ...this.current };
  }

  on<E extends keyof SparkDeviceSessionEvents>(
    event: E,
    listener: (payload: SparkDeviceSessionEvents[E]) => void,
  ): () => void {
    return this.emitter.on(event, listener);
  }

  /** Closes every open claim and forgets the hashes of every sign request: new, empty rules. */
  private forgetClaims(): void {
    this.claims = new SparkClaimRule();
    this.sighashes = new SparkSighashRule();
  }

  /**
   * The device knows the send `id` no longer: nothing is signed for it, also not for its package. Never for a send
   * this session marked signed, whichever call asks: its refunds still need their FROST shares, and it may complete.
   * Only the call that set the mark and then signed nothing (`ownMark`) ends the binding of its own send.
   */
  private unbind(id: string, ownMark = false): void {
    if (this.signedSends.has(id) && !ownMark) return;
    this.boundSends.delete(id);
    this.packageSighashes.forget('send', id);
  }

  /**
   * The send `id` has no yes of the user that stands (any more): it is known, and nothing is signed in its job but the
   * renewal of a leaf (README "Renewal rule"). Never for a send this session signed a package of: its binding stays as
   * it was signed.
   */
  private unconfirm(id: string): void {
    if (this.signedSends.has(id)) return;
    remember(this.boundSends, id, { confirmed: false });
    this.packageSighashes.forget('send', id);
  }

  /**
   * True when this device signed a package of the send `sendId`: in this session (also under another request id), or
   * by a stored record of this wallet. Such a send is never unbound, refused, renewed or declined from this device.
   */
  private async signedByDevice(sendId: string): Promise<boolean> {
    return this.signedSends.has(sendId) || this.signedSendIds(await this.recordIds()).has(sendId);
  }

  /** The identity key of the service provider a Lightning payment and a leaf swap go to, pinned per network. */
  private sspKey(): string {
    return SPARK_NETWORKS[this.network].sspIdentityPublicKey.toLowerCase();
  }

  /** Starts the session for `keys`; the newest `connect`/`disconnect` call wins. Returns once the loop runs. */
  async connect(keys: KeyRing): Promise<void> {
    // Ends what ran before, also its open claims (`release`): another key ring may follow on the same object.
    await this.disconnect();
    this.held = new SparkHeldLeafRule();
    const generation = ++this.generation;
    // Another `connect` may have started a session while this one waited for the end of the session before: the sends
    // of that session end with it.
    this.endSendWaits();
    if (this.options.enabled !== true) {
      this.setState({ status: 'stopped', attempt: 0, error: 'disabled' });
      return;
    }
    this.keys = keys;
    this.unsubscribe = this.environment.subscribe(() => this.wakeUp());
    void this.run(generation);
  }

  /** Stops the loop, ends the session at wallet-api and frees the signer. */
  async disconnect(): Promise<void> {
    this.generation++;
    this.cancelledSends.clear();
    this.wakeUp();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.keys = undefined;
    this.endSendWaits();
    // The address belongs to the identity of these keys; the next `connect` reads it again.
    this.addressFailures = 0;
    if (this.address) {
      this.address = undefined;
      this.emitter.emit('lightningAddress', undefined);
    }
    await this.release();
    this.setState({ status: 'idle', attempt: 0 });
  }

  // --- Helpers of the app ---------------------------------------------------------------------------------

  /** Balance and sync state of the Spark wallet, as the sync service keeps it in wallet-api's database. */
  state(): Promise<WalletSparkState> {
    return this.options.api.sparkState(this.options.token);
  }

  payments(query: WalletSparkPaymentsQuery = {}): Promise<WalletSparkPayments> {
    return this.options.api.sparkPayments(query, this.options.token);
  }

  /** The Lightning address last read by `lightningAddress()`; `undefined` before the first read. */
  get lightningAddressState(): SparkLightningAddressState | undefined {
    return this.address && { ...this.address };
  }

  /**
   * Reads the wallet's own Lightning address from wallet-api and checks it against this device's derivation from its
   * identity key and the environment's pinned domain (wallet-api docs/lightning-address.md, sections 5 and 6). Never
   * answers a name the device computed itself before wallet-api answers it `registered`, and never a registered
   * address that differs from that derivation. Keeps the result (`lightningAddressState`) and emits
   * `lightningAddress` when it changed. Throws `spark-timeout` when wallet-api does not answer in time and
   * `spark-answer-invalid` when its answer cannot be read. Needs the key ring of `connect`; the same for a PRF and a
   * password session.
   */
  async lightningAddress(): Promise<SparkLightningAddressState> {
    const keys = this.keys;
    const notRunning = () => new WalletError('spark-session-not-running', 'The Spark session is not running');
    if (!keys) throw notRunning();
    const read = ++this.addressRead;
    const domain = this.lightningAddressDomain();
    if (!domain) return this.setAddress({ status: 'off' });
    const generation = this.generation;
    let row: WalletSparkLightningAddress | undefined;
    try {
      row = await this.readAddressRow();
    } catch (error) {
      // A `disconnect` or `connect` while the answer was on its way: it belongs to the keys of before.
      if (generation !== this.generation) throw notRunning();
      throw error;
    }
    // The same for an answer: it belongs to the keys of before, never kept.
    if (generation !== this.generation) throw notRunning();
    // Only the newest read keeps its answer: an older one that arrives later is answered but never stored.
    const keep = (next: SparkLightningAddressState) => (read === this.addressRead ? this.setAddress(next) : next);
    if (!row) return keep({ status: 'off' });
    if (row.status === 'registered') {
      const own = lightningAddressOf(domain, bytesToHex(keys.sparkIdentity().publicKey));
      return keep(
        row.address === own
          ? { status: 'registered', address: own }
          : { status: 'failed', errorCode: LIGHTNING_ADDRESS_MISMATCH },
      );
    }
    if (row.status === 'failed') return keep({ status: 'failed', errorCode: row.errorCode });
    return keep({ status: 'pending' });
  }

  private lightningAddressDomain(): string | null {
    const env = this.options.env;
    return env === undefined ? null : LIGHTNING_ADDRESS_DOMAINS[env];
  }

  private setAddress(next: SparkLightningAddressState): SparkLightningAddressState {
    const previous = this.address;
    this.address = next;
    if (JSON.stringify(previous) !== JSON.stringify(next)) this.emitter.emit('lightningAddress', { ...next });
    return { ...next };
  }

  /**
   * wallet-api's answer about the address, `undefined` when it is switched off there. Every other error is thrown,
   * `spark-timeout` when no answer came within `SPARK_ADDRESS_READ_TIMEOUT_MS` (a later answer is ignored), and
   * `spark-answer-invalid` for an answer that is none of the known ones, as the `undefined` of a body that is no JSON.
   */
  private async readAddressRow(): Promise<WalletSparkLightningAddress | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new WalletError('spark-timeout', 'The Lightning address was not answered in time')),
        SPARK_ADDRESS_READ_TIMEOUT_MS,
      );
    });
    let answer: unknown;
    try {
      answer = await Promise.race([this.options.api.sparkLightningAddress(this.options.token), late]);
    } catch (error) {
      if (OFF_CODES.includes(codeOf(error) as string)) return undefined;
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (!isLightningAddressRow(answer)) {
      throw new WalletError('spark-answer-invalid', 'The answer about the Lightning address cannot be read');
    }
    return answer;
  }

  /**
   * The row a sign request of the job `address` may be bound to: the one wallet-api answers `pending` with its `id`,
   * with the environment's domain and the name this device derives from its own identity. `undefined` (every request
   * of the job is refused) without a domain, without such a row, or while the address is switched off at wallet-api.
   * Throws when the row could not be read: that says nothing about the row, so the request is not refused for it.
   */
  private async addressBinding(signer: SparkDeviceSigner): Promise<LightningAddressBinding | undefined> {
    const domain = this.lightningAddressDomain();
    if (!domain) return undefined;
    const row = await this.readAddressRow();
    if (row?.status !== 'pending' || row.id === undefined) return undefined;
    return { id: row.id, domain, name: lightningAddressName(domain, signer.identityPublicKey) };
  }

  /**
   * Starts a receive the user asked for on this device and waits for its payment request. Only a BOLT11 receive
   * started here gets the preimage shares it needs (`prepareLightningReceive`); a Spark-address receive needs no
   * signature.
   */
  async receive(
    request: WalletSparkCreateReceiveRequest,
    options: { timeoutMs?: number } = {},
  ): Promise<WalletSparkReceive> {
    this.requireRunning();
    if (request.amountFiat !== undefined) {
      // An invoice is asked for in sats or in fiat; a Spark address is no request for one amount.
      if (request.method !== 'bolt11' || request.amountSats !== undefined) {
        throw new WalletError('spark-amount-invalid', 'Only an invoice takes an amount in fiat, and then none in sats');
      }
      fiatAmountCents(request.amountFiat);
    }
    const keys = this.keys as KeyRing;
    const deadline = this.now() + (options.timeoutMs ?? SPARK_RECEIVE_TIMEOUT_MS);
    const started: BoundReceive = { method: request.method, preparations: 0, paymentHashes: [] };
    let row = await this.creatingRequest(async () => {
      const created = await this.options.api.sparkCreateReceive(request, this.options.token);
      this.requireSameKeys(keys);
      remember(this.receives, created.id, started);
      return created;
    });
    while (row.status === 'requested') {
      if (this.now() >= deadline) throw new WalletError('spark-timeout', 'The receive did not become ready in time');
      await wait(SPARK_REQUEST_POLL_MS);
      row = await this.options.api.sparkReceive(row.id, this.options.token);
    }
    if (row.status !== 'ready') throw new WalletError('spark-receive-failed', 'The receive could not be created');
    // The payment request is what the payer pays: it is shown only when it is this wallet's own.
    try {
      started.paymentRequest = this.ownPaymentRequest(row, request, started, keys);
    } catch (error) {
      // Nothing more is signed for a receive whose payment request is not shown.
      this.receives.delete(row.id);
      throw error;
    }
    return row;
  }

  /**
   * Checks the payment request of a receive before the app shows it, and answers it. wallet-api hands it over, and
   * whoever pays it pays the wallet it names, so a request the device cannot tie to this wallet is refused
   * ({@link SparkReceiveMismatchError}):
   *
   * - `bolt11`: an invoice of the session's network whose payment hash is one the device's own signer answered for
   *   this receive (`prepareLightningReceive`: the preimage is made on the device, and only the wallet can claim a
   *   payment to its hash), with exactly the amount the user asked for, or none when the user gave none;
   * - `sparkAddress`: the Spark address of this wallet's identity key on the session's network.
   */
  private ownPaymentRequest(
    row: WalletSparkReceive,
    request: WalletSparkCreateReceiveRequest,
    started: BoundReceive,
    keys: KeyRing,
  ): string {
    const text = row.paymentRequest;
    if (typeof text !== 'string') throw new SparkReceiveMismatchError('payment-request');
    if (request.method === 'bolt11') {
      let invoice: Bolt11Info;
      try {
        invoice = decodeBolt11(text, this.network);
      } catch {
        throw new SparkReceiveMismatchError('payment-request');
      }
      if (invoice.paymentHash === undefined || !started.paymentHashes.includes(invoice.paymentHash)) {
        throw new SparkReceiveMismatchError('payment-hash');
      }
      const asked = askedReceiveSats(row, request);
      if (invoice.amountMsat !== (asked === undefined ? undefined : BigInt(asked) * BigInt(1000))) {
        throw new SparkReceiveMismatchError('amount');
      }
    } else if (text !== encodeSparkAddress(keys.sparkIdentity().publicKey, this.network)) {
      throw new SparkReceiveMismatchError('address');
    }
    return text;
  }

  /**
   * Follows a BOLT11 receive until it is paid: reads `GET receive/:id` every `intervalMs` (default
   * {@link SPARK_RECEIVE_FOLLOW_MS}) and answers `paid` once wallet-api reports the payment, `expired` once the
   * invoice has run out and a read after {@link SPARK_RECEIVE_FOLLOW_GRACE_MS} still shows it unpaid, `stopped` when
   * `options.stopped()` says so, and `none` at once for what cannot be followed (a Spark address, a receive that is
   * not ready, a wallet-api that does not answer `paid`). Like the session it reads nothing while the page is hidden
   * or offline. It only reads; a read that did not arrive is asked again.
   */
  async followReceive(id: string, options: SparkWalletFollowReceiveOptions = {}): Promise<SparkWalletReceiveResult> {
    const { api, token } = this.options;
    const interval = options.intervalMs ?? SPARK_RECEIVE_FOLLOW_MS;
    // A receive this session checked keeps its payment request: a row that shows another one is not handed on.
    const checked = this.receives.get(id)?.paymentRequest;
    const read = async (): Promise<WalletSparkReceive> => {
      const row = await api.sparkReceive(id, token);
      if (checked !== undefined && row.paymentRequest !== checked) {
        throw new SparkReceiveMismatchError('payment-request');
      }
      return row;
    };
    let receive = await read();
    let readAt = this.now();
    options.onUpdate?.(receive);
    for (;;) {
      if (receive.paid === true) return { receive, outcome: 'paid' };
      const expiry = Date.parse(receive.invoiceExpiresAt ?? '');
      if (receive.status !== 'ready' || receive.paid !== false || !Number.isFinite(expiry)) {
        return { receive, outcome: 'none' };
      }
      if (readAt >= expiry + SPARK_RECEIVE_FOLLOW_GRACE_MS) return { receive, outcome: 'expired' };
      await wait(interval);
      if (options.stopped?.()) return { receive, outcome: 'stopped' };
      if (!this.environment.visible() || !this.environment.online()) continue;
      try {
        receive = await read();
      } catch (error) {
        if (!isLostAnswer(error)) throw error;
        continue;
      }
      readAt = this.now();
      options.onUpdate?.(receive);
    }
  }

  /**
   * The sends wallet-api lists for the account (`GET sends`): those that are not final and, unless `open` is true,
   * those that became final in the last 24 hours. This list says which payments are unfinished after a reload, and
   * `sparkSendResume(row)` of `@dfx.swiss/core` names what to do with each; an unsigned send this device holds no
   * record of (`sendRecords`) is listed without its request id, so it is decline-only.
   */
  async sends(query: WalletSparkSendsQuery = {}): Promise<WalletSparkSends> {
    const answer = await this.options.api.sparkSends(query, this.options.token);
    const records = await this.recordIds();
    const listed = new Set<string>();
    for (const row of answer.sends) {
      if (typeof row.clientRequestId !== 'string') continue;
      listed.add(row.clientRequestId);
      if (sparkSendResume(row) === 'final' && (await this.dropRecordIf(row.clientRequestId, ended(row.id)))) {
        records.delete(row.clientRequestId);
      }
    }
    // An unsigned record of a send wallet-api no longer lists (never created, or long final) goes after a day; every
    // record goes at the latest a week after its last activity, whatever wallet-api lists. Judged on the record as it
    // is right before the delete, not on the read above: a call may have taken it up or signed it meanwhile.
    const now = this.now();
    for (const id of [...records.keys()]) {
      const due = (record: SparkSendRecord) =>
        (!listed.has(id) && record.signedAt === undefined && now - record.storedAt > SPARK_SEND_RECORD_KEEP_MS) ||
        now - record.storedAt > SPARK_SEND_RECORD_MAX_MS;
      if (due(records.get(id) as SparkSendRecord) && (await this.dropRecordIf(id, due))) records.delete(id);
    }
    // An unsigned send this device holds no record of cannot be bound to a scanned code: it is listed without its
    // request id, so it can only be declined (`sparkSendResume` answers `declineOnly`) or paid again by a new scan.
    // One whose record is marked signed, or whose send id this device signed a package of under any request id (a send
    // taken over through `SparkInvoiceSendOpen` keeps its own request id), is listed the same way and with
    // `deviceSigned`: this device signed a package of this payment before, so it is never signed again; it may still
    // complete.
    const signedSends = this.signedSendIds(records);
    return {
      ...answer,
      sends: answer.sends.map((row) => {
        if (sparkSendResume(row) !== 'takeUp') return row;
        const id = row.clientRequestId as string;
        const signed =
          this.signedRequests.has(id) || records.get(id)?.signedAt !== undefined || signedSends.has(row.id);
        if (records.has(id) && !signed) return row;
        return { ...row, clientRequestId: null, ...(signed ? { deviceSigned: true } : {}) };
      }),
    };
  }

  /** The namespace of this wallet's records: the Spark identity of the running key ring. */
  private recordNamespace(): string | undefined {
    const keys = this.keys;
    return keys ? `spark-send-records:${bytesToHex(keys.sparkIdentity().publicKey)}` : undefined;
  }

  private async recordIds(): Promise<Map<string, SparkSendRecord>> {
    const store = this.options.sendRecords;
    const namespace = this.recordNamespace();
    const records = new Map<string, SparkSendRecord>();
    if (!store || !namespace) return records;
    for (const id of await store.keys(namespace)) {
      const record = await store.get<SparkSendRecord>(namespace, id);
      if (record) records.set(id, record);
    }
    return records;
  }

  private async keepRecord(
    clientRequestId: string,
    request: SparkSendRequest,
    signed?: { signedAt: number; sendId: string },
  ): Promise<void> {
    const store = this.options.sendRecords;
    const namespace = this.recordNamespace();
    if (!store || !namespace) return;
    const { clientRequestId: _id, ...bound } = request;
    // `storedAt` is the last time the user acted on the payment here (started, taken up, signed).
    const record: SparkSendRecord = { request: bound, storedAt: this.now(), ...signed };
    const other = (stored: SparkSendRecord | undefined) =>
      stored !== undefined && !samePayment(stored.request, bound, this.network);
    const write = async () => {
      // A request id stays with the payment it was started for: its destination, amount and swap through DFX, or none.
      // A request that names another one is refused here, before anything is posted or its record replaced: wallet-api
      // refuses it too (409 `SparkRequestIdConflict`; the swap only while its feature `dfxSwap` is on), but only after
      // the record of the first payment was gone. wallet-api reads a request id in any case, so a record under the same
      // id in another case counts too.
      for (const id of await store.keys(namespace)) {
        if (id === clientRequestId || !sameRequestId(id, clientRequestId)) continue;
        if (other(await store.get<SparkSendRecord>(namespace, id))) throw new SparkSendMismatchError('send');
      }
      await store.set(SPARK_SEND_RECORD_INDEX, namespace.slice(SPARK_SEND_RECORD_INDEX.length + 1), true);
      // A record marked signed is never replaced or downgraded: read right before the write, after every await of the
      // caller (another call of the same request id may have signed meanwhile). This call ends as signed instead.
      const stored = await store.get<SparkSendRecord>(namespace, clientRequestId);
      if (stored?.signedAt !== undefined) throw new SparkSendSignedError();
      if (other(stored)) throw new SparkSendMismatchError('send');
      // A signed record is written without a turn (below), so one of this session may be written after the read above.
      // Its call marks the request signed (`markSignedNow`) before it writes, so the mark is checked here,
      // synchronously and with no await before the write starts (`signingHere`, the same check as before every delete
      // of a record): an unsigned record never replaces the signed one of this session.
      if (signed === undefined && this.signingHere(clientRequestId, stored)) throw new SparkSendSignedError();
      await store.set(namespace, clientRequestId, record);
    };
    // The first record of a call binds the request id, so its check and its write are one step. The signed one binds
    // nothing new (the call was bound before it was created) and waits for no other call of the payment.
    await (signed ? write() : this.inRecordTurn(`${namespace} ${clientRequestId.toLowerCase()}`, write));
  }

  /**
   * Runs `write` after every earlier one of the same `key` (a request id, in any case) has ended: of two calls that
   * start at once with one request id the second reads the record the first wrote. It holds within this session; another
   * tab has a session of its own.
   */
  private async inRecordTurn(key: string, write: () => Promise<void>): Promise<void> {
    const turn = (this.recordTurns.get(key) ?? Promise.resolve()).then(write);
    // A refused or failed write ends its turn as well.
    const ended = turn.catch(() => undefined);
    this.recordTurns.set(key, ended);
    try {
      await turn;
    } finally {
      if (this.recordTurns.get(key) === ended) this.recordTurns.delete(key);
    }
  }

  /**
   * Refuses, synchronously, a send this session marked as signed already, by its request id or its send id
   * ({@link SparkSendSignedError}: the send keeps its binding, so the package that is signed may still complete).
   */
  private refuseSignedHere(clientRequestId: string, sendId: string): void {
    if (this.signedRequests.has(clientRequestId) || this.signedSends.has(sendId)) throw new SparkSendSignedError();
  }

  /**
   * Marks the send of `clientRequestId` as signed by this device in this session, before the package is signed, and
   * uses the yes of the send up: synchronous, so no other call of this send passes its checks in between. From then on
   * it is never taken up again as a send (`spark-send-signed`); the caller persists the mark in its record
   * (`keepRecord` with `signedAt`) before the signature.
   */
  private markSignedNow(clientRequestId: string, sendId: string): void {
    this.signedRequests.add(clientRequestId);
    this.signedSends.add(sendId);
    // The yes of this send is used up by this package: nothing else of the send is signed on it.
    const bound = this.boundSends.get(sendId);
    if (bound?.confirmed) bound.packageSigned = true;
  }

  /** Refuses the send `sendId` when a stored record names it as signed, under any request id. */
  private async refuseSignedRecord(sendId: string): Promise<void> {
    for (const record of (await this.recordIds()).values()) {
      if (record.signedAt !== undefined && record.sendId === sendId) throw new SparkSendSignedError();
    }
  }

  /** The send ids this device signed a package of: in this session, and in every record marked signed. */
  private signedSendIds(records: Map<string, SparkSendRecord>): Set<string> {
    const ids = new Set(this.signedSends);
    for (const record of records.values()) {
      if (record.signedAt !== undefined && typeof record.sendId === 'string') ids.add(record.sendId);
    }
    return ids;
  }

  /**
   * Refuses the send `sendId` when this device signed a package of it before, under any request id (in this session
   * or in any record): checked as soon as the send is known, before it is renewed, asked or signed.
   */
  private async refuseSignedSend(sendId: string): Promise<void> {
    if (this.signedSends.has(sendId) || this.signedSendIds(await this.recordIds()).has(sendId)) {
      throw new SparkSendSignedError();
    }
  }

  /**
   * Whether the open send `row` of another payment pays the swap through DFX `swap`, or none like it. While
   * wallet-api's feature `dfxSwap` is off a row has no field for its swap: then only the device's own record of that
   * send can say that it pays none, and without one it counts as another payment. An earlier version may have left
   * several records of one request id in different cases: then every one of them must say so.
   */
  private async paysSwapOf(row: WalletSparkSend, swap: WalletPaymentSwap | undefined): Promise<boolean> {
    if (row.dfxSwap !== undefined || swap) return paysSwap(row, swap);
    const own = [...(await this.recordIds())].filter(([id]) => sameRequestId(row.clientRequestId, id));
    return own.length > 0 && own.every(([, record]) => !record.request.swap);
  }

  /** Refuses a send this device signed a package of before (in this session or in its record). */
  private async refuseSigned(clientRequestId: string | undefined): Promise<void> {
    if (clientRequestId === undefined) return;
    if (this.signedRequests.has(clientRequestId)) throw new SparkSendSignedError();
    const record = await this.options.sendRecords?.get<SparkSendRecord>(
      this.recordNamespace() as string,
      clientRequestId,
    );
    if (record?.signedAt !== undefined) throw new SparkSendSignedError();
  }

  /**
   * Whether this session marked the request signed while `record` (read from the store) is not: a call of this session
   * is signing it and writes its signed record after the read. Checked synchronously, with no await between it and the
   * write or delete it guards.
   */
  private signingHere(clientRequestId: string, record: SparkSendRecord | undefined): boolean {
    return record?.signedAt === undefined && this.signedRequests.has(clientRequestId);
  }

  /**
   * Every delete of a record goes through here (only `forgetSparkSendRecords` clears all of them, at the sign-out):
   * the record is read right before the delete, after every await of the caller, and deleted only when `due` holds for
   * it as it is now and no call of this session is signing it (`signingHere`, checked in the same tick as the delete
   * starts). So a record that became signed meanwhile is never deleted on the strength of an older read. Answers
   * whether it deleted.
   */
  private async dropRecordIf(
    clientRequestId: string | null | undefined,
    due: (record: SparkSendRecord) => boolean,
  ): Promise<boolean> {
    const store = this.options.sendRecords;
    const namespace = this.recordNamespace();
    if (!store || !namespace || typeof clientRequestId !== 'string') return false;
    const record = await store.get<SparkSendRecord>(namespace, clientRequestId);
    if (record === undefined || !due(record) || this.signingHere(clientRequestId, record)) return false;
    await store.delete(namespace, clientRequestId);
    return true;
  }

  /**
   * The request a send runs with. One that names what this device holds (the scanned or typed text, a lookup with its
   * scanned text, or an invoice the device fetched itself) runs as it is. Any other (a send taken up again from
   * wallet-api's list, whose destination and amount are wallet-api's word) runs as the record this device stored when
   * the user started it, with nothing of the row; without a record it is refused before anything is created.
   */
  private async boundRequest(request: SparkSendRequest): Promise<SparkSendRequest> {
    if (request.lnurlInvoice !== undefined || request.scanned !== undefined) return request;
    const id = request.clientRequestId;
    const namespace = this.recordNamespace();
    const record =
      id === undefined || !namespace ? undefined : await this.options.sendRecords?.get<SparkSendRecord>(namespace, id);
    if (!record) throw new SparkSendUnboundError();
    return snapshotOf({ ...record.request, clientRequestId: id });
  }

  /**
   * The user declines a prepared send that is not signed, for example one of {@link sends} after a reload: it is
   * closed as refused with `user-declined` (`POST send/:id/refusal`) and nothing more is signed for it here.
   * wallet-api refuses this for a send that is not `prepared` (409 `SparkRequestClosed`). A send this device signed a
   * package of (in this session, also in a call still running, or by its stored record) is never declined: it ends
   * with {@link SparkSendSignedError} before anything is changed, keeps its binding and its record, and may complete.
   */
  async declineSend(id: string): Promise<WalletSparkSend> {
    // Checked and unbound in one synchronous step, before any await: a decline that comes while a call of the send is
    // about to sign it ends that call's yes (`spark-send-unconfirmed`), and one that comes after the mark is refused.
    if (this.signedSends.has(id)) throw new SparkSendSignedError();
    this.unbind(id);
    if (await this.signedByDevice(id)) throw new SparkSendSignedError();
    const row = await this.stored(id, () =>
      this.options.api.sparkRefuseSend(id, { code: 'user-declined' }, this.options.token),
    );
    // A record marked signed stays, whatever wallet-api answered: it keeps the payment from being signed again.
    await this.dropRecordIf(row.clientRequestId, unsigned);
    return row;
  }

  /**
   * A call on a send by its id. wallet-api removes a send 30 days after it became final; from then on its routes
   * answer 404 `SparkRequestNotFound`, which ends here with {@link SparkSendGoneError}.
   */
  private async stored<T>(id: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (codeOf(error) === 'SparkRequestNotFound') throw new SparkSendGoneError(id, error);
      throw error;
    }
  }

  /**
   * Sends to a destination the user confirmed on this device: creates the send (or takes up the send of this
   * `clientRequestId`), waits until the sync service has prepared it, checks the package (`checkSparkSend`, and for an
   * amount in fiat `checkSparkFiatQuote`), lets the user confirm amount and fee, signs the transfer, posts the
   * signature and follows the payment to its end. `confirm` is the only confirmation; it gets the sats, the fee and,
   * for an amount in fiat, the fiat amount and the price, and the device signs exactly the amount and fee it showed.
   *
   * A package that has run out before the signature, also while the user decided or on the way to wallet-api (410
   * `SparkRequestExpired`), is renewed (`POST send/:id/renew`) and prepared, checked and confirmed again, at most
   * `SPARK_SEND_MAX_RENEWALS` times (`spark-send-expired` then); `confirm` may ask for that itself with `'renew'`.
   * Rule for a package renewed after the user's yes and before any signature: with exactly the confirmed amount and
   * fee it is signed without a second question (confirmed again while the passkey is required, for its own prompt);
   * with a higher fee the send is rejected (`SparkFeeIncreasedError`: the confirmed fee is binding, nothing is
   * signed); with a lower fee or another amount it is shown and confirmed again. One yes signs one package, and one
   * send gets at most one signed package from this device: once the device signed a package, whatever wallet-api
   * answers to it (a lost answer, a 410 or any other refusal), the send is never renewed or signed again, only
   * followed.
   *
   * The result names where the payment ended (`sparkSendResult`): `unknown` and `pending` must not be paid again.
   * No package is signed when a check fails or the user declines; a prepared send that is not signed is refused at
   * wallet-api (`POST send/:id/refusal`), so it is closed at once. Not when the call notices that the session
   * stopped (while it waits for the preparation or the leaf swap, before it posts a renewal or a confirmation, and
   * after a create, renewal or confirmation that succeeded): the call ends with `spark-session-not-running`, and the
   * send stays open for the next session.
   *
   * Every send is bound to an input this device holds: the scanned or typed text (`scanned`), a lookup with its
   * scanned text, or an invoice the device fetched itself; a send taken up again runs as the record the device stored
   * when it started (`sendRecords`). Anything else ends with {@link SparkSendUnboundError} before it is created.
   * A send this device signed a package of before (in this page load, or after a reload by its record) is never
   * taken up again, also not with a scanned text: it ends with {@link SparkSendSignedError} before anything is asked.
   * The mark holds by request id and by send id, so a send taken over from another request id
   * (`SparkInvoiceSendOpen`) is refused as well, whichever request id or record names it.
   *
   * Cancel before the yes (`options.cancelled`, README "Cancel before the yes"): once it answers `true`, `confirm` is
   * not asked, nothing is confirmed or signed, and the call only closes its send: refused as `user-declined` as soon as
   * wallet-api has prepared it (waited for up to {@link SPARK_SEND_CANCEL_CLOSE_MS}, never prepared again), its record
   * removed as for a declined send (not for a send taken up from another payment); it ends with
   * {@link SparkSendCancelledError} (other ends: README "Cancel before the yes", "The races"). A `send` of the
   * same payment (the same request id, or the same invoice) that starts meanwhile takes nothing over: it waits until
   * that close has ended (refused, failed, the session stopped or the deadline run out), then posts again and goes on
   * with what wallet-api answers. It can be cancelled itself while it waits. A send of another payment starts at once.
   */
  async send(
    given: SparkSendRequest,
    confirm: (
      prepared: SparkPreparedSend,
      approval: WalletPaymentApproval,
    ) => SparkSendDecision | Promise<SparkSendDecision>,
    options: SparkSendOptions = {},
  ): Promise<SparkSendResult> {
    this.requireRunning();
    const request = snapshotOf(given);
    // The key ring of this call, taken before any await: waiting for a cancelled call below can take as long as its
    // close, and a session started for another wallet meanwhile ends this call instead of lending it its ring.
    const keys = this.keys;
    const id = request.clientRequestId;
    // The same request id in any case (wallet-api answers it in lower case, a caller may give it in upper case).
    const sameId = (other: SendCall) => sameRequestId(id, other.clientRequestId);
    // Once the cancel answered `true` it holds for this call, whatever it answers later.
    let cancelledOnce = false;
    // Made before any await: a session that stops from here on, also one started again with the same key ring, ends it.
    const call = this.sendCall(() => (cancelledOnce ||= options.cancelled?.() === true));
    // A cancelled call of the same request id removes the record once it has closed its send, and a request taken up
    // again runs as that record: it is bound before that call is waited for.
    const cancelledSame = [...this.sendCalls].some((other) => sameId(other) && other.cancelled());
    const early = cancelledSame ? await this.boundRequest(request) : undefined;
    // A call cancelled while it waits stops waiting; `sendBound` ends it before anything is stored or created.
    if (id !== undefined) await this.waitForClosing(sameId, call);
    // Checked after the wait, so the signed records of another run are not read for this call, and again after that
    // read: the call runs in the session it started in.
    this.requireNotStopped(call);
    await this.refuseSigned(request.clientRequestId);
    this.requireNotStopped(call);
    try {
      const result = await this.sendBound(early ?? (await this.boundRequest(request)), confirm, options, call, keys);
      // A signed send is followed beyond a stop of the session: the records read now may be those of another wallet.
      // Only the record of the call's own request id goes, never one a send taken up names.
      if (result.final && !call.takenUp && !call.stopped()) {
        await this.dropRecordIf(call.clientRequestId, ended(result.send.id));
      }
      return result;
    } finally {
      this.sendCalls.delete(call);
      call.end();
    }
  }

  private sendCall(cancelled: () => boolean): SendCall {
    const stops = this.sendStops;
    let end!: () => void;
    const done = new Promise<void>((resolve) => (end = resolve));
    const call: SendCall = {
      clientRequestId: '',
      yes: false,
      cancelled: () => !call.yes && cancelled(),
      stopped: () => this.sendStops !== stops,
      done,
      end: () => end(),
    };
    return call;
  }

  /**
   * Before the call `self` works on a send of a payment (`match`) that a call of this session the user cancelled is
   * still closing: waits until every such call has ended (its send refused, the close failed, the session stopped or
   * the deadline ran out). Nothing is taken over from it. Stops waiting as soon as `self` is cancelled or its session
   * stopped (asked every {@link SPARK_REQUEST_POLL_MS}); the caller checks both. Answers whether it waited.
   */
  private async waitForClosing(match: (call: SendCall) => boolean, self: SendCall): Promise<boolean> {
    let waited = false;
    for (;;) {
      if (self.stopped() || self.cancelled()) return waited;
      const closing = [...this.sendCalls].find((call) => call !== self && match(call) && call.cancelled());
      if (!closing) return waited;
      waited = true;
      await Promise.race([closing.done, wait(SPARK_REQUEST_POLL_MS)]);
    }
  }

  /**
   * After a wait of `call`: ends it with `spark-session-not-running` once its session stopped, so nothing is posted,
   * bound, unbound or removed for it in another run.
   */
  private requireNotStopped(call: SendCall): void {
    if (call.stopped()) {
      throw new WalletError('spark-session-not-running', 'The Spark session was ended or started again meanwhile');
    }
  }

  /**
   * `call` works on the send `sendId`, made for it or taken up ({@link SendCall.takenUp}). Set before the send is made
   * known to the policy of the sign requests (`know`), so a cancel of the call holds back its renewals at once.
   */
  private worksOn(call: SendCall, sendId: string, takenUp: boolean): void {
    call.sendId = sendId;
    call.takenUp = takenUp;
  }

  /**
   * Another call of this session that is not cancelled runs with the request id of `call` (in any case): the record of
   * that request id stays for it when `call` is cancelled. A cancelled one removes the record itself when it ends.
   */
  private sharedRequest(call: SendCall): boolean {
    return [...this.sendCalls].some(
      (other) => other !== call && !other.cancelled() && sameRequestId(other.clientRequestId, call.clientRequestId),
    );
  }

  /**
   * A cancelled call of this session closes the send `sendId`, or closed it (`cancelledSends`): the job of that send
   * gets no renewal of a leaf signed any more. Asked right before the signer is called.
   */
  private closingSend(job: string, sendId: unknown): boolean {
    return (
      job === 'send' &&
      (this.cancelledSends.has(sendId as string) ||
        [...this.sendCalls].some((call) => call.sendId === sendId && call.cancelled()))
    );
  }

  /**
   * The create of a send the user cancelled meanwhile ended without an answer. A lost answer may have stored the send
   * all the same: it is looked up in wallet-api's list by its request id and what was posted (`posted`: destination,
   * amount, lookup), so it can be closed. Otherwise the call ends cancelled and removes no record: one of a send that
   * was never created goes with the cleanup of `sends()` after {@link SPARK_SEND_RECORD_KEEP_MS}, and one stored for a
   * send that is still open stays for it. Nothing is looked up or bound once the session stopped since the call began
   * (`spark-session-not-running` after a wait).
   */
  private async cancelledCreate(
    call: SendCall,
    error: unknown,
    posted: (row: WalletSparkSend) => boolean,
  ): Promise<WalletSparkSend> {
    if (isLostAnswer(error)) {
      for (let attempt = 1; attempt <= SPARK_SEND_CREATE_ATTEMPTS; attempt++) {
        await wait(SPARK_REQUEST_POLL_MS);
        this.requireNotStopped(call);
        const listed = await this.options.api.sparkSends({}, this.options.token).catch(() => undefined);
        this.requireNotStopped(call);
        const row = listed?.sends.find(
          (send) => sameRequestId(send.clientRequestId, call.clientRequestId) && posted(send),
        );
        if (row) {
          await this.refuseSignedSend(row.id);
          this.requireNotStopped(call);
          this.worksOn(call, row.id, false);
          this.know(row.id);
          return row;
        }
      }
    }
    throw error instanceof SparkSendCancelledError ? error : new SparkSendCancelledError(undefined, error);
  }

  /**
   * Closes the send of a call the user cancelled before their yes, which signed nothing: refused as `user-declined`
   * while it is prepared (a lost answer is asked again), and its record removed as for a declined send, unless the send
   * was taken up ({@link SendCall.takenUp}). Nothing is closed once the session stopped since the call began
   * ({@link SendCall.stopped}): a stop is no decision about the send, which the next session lists as open,
   * and in a session of another key ring or none the device cannot read the records of this wallet,
   * which would name a package it signed. A refusal already sent is not withdrawn.
   * Its caller never gives it a send wallet-api answers as signed: that one is only followed.
   */
  private async closeCancelled(row: WalletSparkSend, call: SendCall): Promise<void> {
    if (call.stopped()) return;
    if (row.status === 'prepared') {
      for (let attempt = 1; ; attempt++) {
        // Checked again before every attempt, after the wait for a lost answer: a session that stopped meanwhile
        // refuses nothing and keeps the record. Nor is a send refused that this device
        // signed a package of meanwhile (another call of the send, or a stored record; unreadable records count as
        // signed): the mark of this session is read again in the same synchronous step as the refusal starts.
        const signed = attempt > 1 && (await this.signedByDevice(row.id).catch(() => true));
        if (call.stopped()) return;
        if (signed || this.signedSends.has(row.id)) {
          // A signed send is only followed: its job gets its renewals again (this run only, checked just above).
          this.cancelledSends.delete(row.id);
          return;
        }
        // From the first refusal on, the job of the send gets no renewal of a leaf signed, also once this call has
        // ended (`closingSend`); until then this running call holds them back itself.
        this.cancelledSends.add(row.id);
        try {
          await this.options.api.sparkRefuseSend(row.id, { code: 'user-declined' }, this.options.token);
          break;
        } catch (error) {
          if (!isLostAnswer(error) || attempt >= SPARK_SEND_CREATE_ATTEMPTS) break;
          await wait(SPARK_REQUEST_POLL_MS);
        }
      }
    }
    if (call.stopped()) return;
    // Only the record of the call's own request id goes, as for a declined send. For a send taken up no record goes
    // here: neither the one wallet-api names nor the call's own, which names no created send (both go with the cleanup
    // of `sends()`). The record stays while another call goes on under its request id, and when it cannot be read or
    // removed (the key ring was wiped meanwhile): the call ends cancelled all the same.
    if (!call.takenUp && !this.sharedRequest(call)) {
      await this.dropRecordIf(call.clientRequestId, unsigned).catch(() => false);
    }
  }

  private async sendBound(
    request: SparkSendRequest,
    confirm: (
      prepared: SparkPreparedSend,
      approval: WalletPaymentApproval,
    ) => SparkSendDecision | Promise<SparkSendDecision>,
    options: SparkSendOptions,
    call: SendCall,
    keys: KeyRing | undefined,
  ): Promise<SparkSendResult> {
    this.requireRunning();
    this.requireNotStopped(call);
    // A send of a scanned link: the device reads the lookup and checks its invoice itself before anything is created.
    // A send of an invoice the device fetched itself from a third-party server (D2): checked again here, before anything
    // is created, and handed to wallet-api as exactly that invoice.
    const fetched = request.lnurlInvoice === undefined ? undefined : this.lnurlInvoiceCheck(request);
    const lookup = request.lookupId === undefined ? undefined : await this.lnurlCheck(request);
    // The direct check (D1) is required for every send of a lookup, whatever wallet-api names as its id: without the
    // app's `get` the device cannot ask the DFX API, and nothing is created, asked or signed.
    const directCheck = this.options.lnurlDirectCheck;
    if (lookup && !directCheck) {
      throw new SparkLnurlUnreachableError();
    }
    const { scanned } = request;
    /** One request of the direct check, for exactly this lookup, its invoice and the scanned text of this call. */
    const askDirect =
      lookup && directCheck
        ? () => checkSparkLnurlDirect(lookup, scanned, directCheck, this.options.env ?? 'prd')
        : undefined;
    const lnurl = fetched ?? lookup;
    const destination = lnurl ? lnurl.destination : parseSparkDestination(request.destination as string, this.network);
    // A send of a scanned destination pays only what the device reads in the scanned text itself, whatever wallet-api's
    // destination answer named (README "Scanned destination"): nothing is created otherwise.
    const intent = this.sendIntent(request, destination);
    if (!lnurl)
      checkSparkScannedSend(request.scanned as string, destination, request, { env: this.options.env ?? 'prd' });
    const { api, token } = this.options;
    const progress = (stage: SparkSendStage, sendId?: string) =>
      options.onProgress?.({ stage, clientRequestId: intent.clientRequestId, ...(sendId ? { sendId } : {}) });
    const check = { network: this.network };
    call.clientRequestId = intent.clientRequestId;
    this.sendCalls.add(call);
    // Cancelled before anything is stored or created: there is nothing to close.
    if (call.cancelled()) throw new SparkSendCancelledError();

    // What the user started is kept on this device, so a send taken up again is bound to it, not to wallet-api's row.
    await this.keepRecord(intent.clientRequestId, request);
    // The same request id in any case (wallet-api answers it in lower case, a caller may give it in upper case).
    const sameRequest = (other: SendCall) => sameRequestId(other.clientRequestId, intent.clientRequestId);
    // A call of the same request id cancelled meanwhile closes its send first.
    await this.waitForClosing(sameRequest, call);
    this.requireNotStopped(call);
    progress('creating');
    // Cancelled while the record was written or a close was waited for, or on the progress just reported: nothing is
    // created and no record is removed (an unsigned one of a send never created goes with the cleanup of `sends()`
    // after `SPARK_SEND_RECORD_KEEP_MS`).
    if (call.cancelled()) throw new SparkSendCancelledError();
    const lookupId = lookup && request.lookupId;
    const posted = (send: WalletSparkSend) => this.postedAs(send, destination, intent, lookupId);
    let row: WalletSparkSend;
    /** The send answered is read once more before anything else is done with it (a cancel during a wait below). */
    let readAgain = false;
    for (;;) {
      try {
        row = await this.creatingRequest(() => this.createSend(destination, intent, lookupId, call));
      } catch (error) {
        // A session that stopped ends the call as such, also once it is cancelled, and so does an answer that names
        // another send (to the create, or to the renewal of a send taken up).
        const ended =
          error instanceof SparkSendMismatchError ||
          (error instanceof WalletError && error.code === 'spark-session-not-running');
        if (!call.cancelled() || ended) throw error;
        row = await this.cancelledCreate(call, error, posted);
      }
      // A cancelled call of the same request id, or one closing the send answered (a take-up of it under another
      // request id), cancelled during the create: nothing is taken over from it. Its close is waited for, and the
      // request posted again, so wallet-api answers the send as it is then. (A send taken up through
      // `SparkInvoiceSendOpen` waits for such a close in `createSend`.)
      const answered = row.id;
      const ofSend = (other: SendCall) => sameRequest(other) || other.sendId === answered;
      const closing = (other: SendCall) => other !== call && ofSend(other) && other.cancelled();
      if (call.cancelled() || ![...this.sendCalls].some(closing)) break;
      await this.waitForClosing(ofSend, call);
      this.requireNotStopped(call);
      // Cancelled while it waited: the send answered goes the normal way of a cancel, with one read before it is
      // closed (the other call may have closed it meanwhile). When that read does not return, the send is closed as
      // answered: refused when `prepared`. A send answered as signed is only followed.
      if (call.cancelled()) {
        readAgain = !isSigned(row);
        break;
      }
    }
    /** The send this call works on: every later answer of wallet-api must name exactly it. */
    const sendId = row.id;
    call.sendId = sendId;
    // Taken up by a call that is not cancelled: an earlier cancel of the send no longer holds back its signatures.
    if (!call.cancelled()) this.cancelledSends.delete(sendId);
    /** `by`: the time until which a cancelled call waits for the preparation of its send, so it can close it. */
    const closing: { by?: number } = {};
    /** The user cancelled before their yes: from now on this call only closes its send. */
    const cancelling = (): boolean => {
      if (closing.by === undefined && call.cancelled()) closing.by = this.now() + SPARK_SEND_CANCEL_CLOSE_MS;
      return closing.by !== undefined;
    };
    /**
     * An answer of wallet-api for this send (a renewal, a read, a confirmation): refused when it names another send, so
     * no other send is ever confirmed or signed on this yes, also not one this device signed before.
     */
    const same = (next: WalletSparkSend): WalletSparkSend => answerOf(sendId, next);
    /**
     * For a send of a scanned link: the send wallet-api prepared pays exactly the checked invoice (of the lookup, or
     * the one the device fetched itself), and neither the invoice nor the offer's quote has run out. Checked before the
     * user is asked and again before the signature.
     */
    const lnurlStillHolds = () => {
      if (fetched) checkSparkLnurlInvoiceSend(fetched, row);
      if (lookup) checkSparkLnurlSend(lookup, row);
      if (lnurl) checkSparkLnurlStillValid(lnurl, this.now());
    };
    /**
     * The direct check (D1) that runs beside the confirmation of what is shown now, until {@link passDirect} takes it or
     * a renewal drops it: it counts once, and never for another preparation.
     */
    let direct: Promise<void> | undefined;
    /** Starts the direct check in the confirming click; nothing is relied on before {@link passDirect}. Never throws. */
    const startDirect = () => {
      if (!askDirect || direct) return;
      direct = askDirect();
      // The outcome is read in `passDirect`; a payment that ends before leaves no unhandled rejection.
      direct.catch(() => undefined);
    };
    /**
     * Requires the direct check (D1), directly before a leaf swap is confirmed or the package is signed: the DFX API
     * itself answered exactly this invoice, and the invoice and the quote have not run out since. Takes the check the
     * click started, or asks now when none runs (the package that follows a leaf swap).
     */
    const passDirect = async () => {
      if (!lookup || !askDirect) return;
      const asked = direct ?? askDirect();
      direct = undefined;
      await asked;
      checkSparkLnurlStillValid(lookup, this.now());
    };
    let signedTransfer = false;
    /** This call set the signed mark of the send (it alone can: `refuseSignedHere`), whether or not it then signed. */
    let markedHere = false;
    /** This call noticed that the session stopped: the send is left as it stands. */
    let stoppedWaiting = false;
    /**
     * Ends the call, and refuses nothing, when the session stopped since it started. Called directly before anything
     * is bound or posted for the send, which may be taken up and confirmed in the next session by then.
     */
    const endIfStopped = () => {
      if (!call.stopped()) return;
      stoppedWaiting = true;
      throw new WalletError('spark-session-not-running', 'The Spark session stopped while the send was prepared');
    };
    let renewals = 0;
    /** The amount and fee the user said yes to; only a package with exactly these is signed. */
    let confirmed: ConfirmedSend | undefined;
    const renew = async (): Promise<WalletSparkSend> => {
      // What is prepared next gets a direct check of its own.
      direct = undefined;
      // A send this device signed a package of (another call of the same request id, or a stored record) is never
      // renewed: it is only followed. This call ends as signed, and the send keeps its binding.
      if (await this.signedByDevice(row.id)) throw new SparkSendSignedError();
      // Nor is a send renewed for a call the user cancelled during that read: it is only closed.
      if (cancelling()) throw new SparkSendCancelledError(row.id);
      endIfStopped();
      if (renewals >= SPARK_SEND_MAX_RENEWALS) {
        throw new WalletError('spark-send-expired', 'The send ran out before it was confirmed and signed');
      }
      renewals++;
      // A yes that named a leaf swap holds for the send as it was prepared then. A renewal prepares it anew (wallet-api
      // clears swap and confirmation), so the yes ends here: what is prepared next is shown and confirmed again.
      if (confirmed?.swap) {
        confirmed = undefined;
        this.unconfirm(row.id);
      }
      let renewed: WalletSparkSend;
      try {
        renewed = await api.sparkRenewSend(row.id, token);
      } catch (error) {
        // Cancelled while the renewal was on its way: the call still closes the send. After a lost answer the renewal
        // may have taken effect, so the send is read again in the wait for its preparation; any other refusal changed
        // nothing, and the send is closed as it was read.
        if (!cancelling()) throw error;
        if (isLostAnswer(error)) return { ...row, status: 'requested' };
        throw new SparkSendCancelledError(row.id, error);
      }
      return same(renewed);
    };
    type Shown = { amountSat: number; feeSat: number; swapSats: number | null };
    /**
     * The passkey step of what the user is shown: the challenge wallet-api binds to exactly this send, its amount, fee
     * and leaf swap, fetched and checked now (none without `confirmTransaction` or while the feature is off). A send
     * whose stored destination is not the destination the user is shown is refused before anything is asked, so the
     * confirmation is bound to exactly what the device shows.
     */
    const approvalOf = async (shown: Shown): Promise<SparkSendApproval> => {
      const sendId = row.id;
      const send: ConfirmableSparkSend = {
        id: sendId,
        clientRequestId: row.clientRequestId ?? null,
        destination: checkSparkStoredDestination(destination, row.destination),
        ...shown,
      };
      return SparkSendApproval.open(this.options.confirmTransaction, send, {
        onPrompt: (state) => {
          if (state === 'open') progress('verifying', sendId);
        },
        // After the attempt to open the prompt, in the same click: the direct check overlaps with the passkey step.
        onApprove: startDirect,
      });
    };
    /**
     * Asks the user. Everything asynchronous of the passkey runs before the confirm step is offered: the challenge
     * for this send is fetched now, so the confirming click opens the prompt with nothing in between.
     */
    const ask = async (shown: Shown, opened?: SparkSendApproval) => {
      const sendId = row.id;
      let approval: SparkSendApproval;
      try {
        approval = opened ?? (await approvalOf(shown));
      } catch (error) {
        // The passkey step failed while the user cancelled: the cancel ends the call, which closes its send as declined.
        if (cancelling()) throw new SparkSendCancelledError(sendId, error);
        throw error;
      }
      try {
        // Cancelled while the confirm step was made ready: the user is not asked.
        if (cancelling()) throw new SparkSendCancelledError(sendId);
        progress('confirming', sendId);
        // Cancelled on the progress just reported: the user is not asked either.
        if (cancelling()) throw new SparkSendCancelledError(sendId);
        let decision: SparkSendDecision;
        try {
          decision = await confirm(
            {
              id: sendId,
              clientRequestId: intent.clientRequestId,
              destination,
              amountSat: shown.amountSat,
              feeSat: shown.feeSat,
              totalSat: shown.amountSat + shown.feeSat,
              swapSats: shown.swapSats,
              amountFiat: intent.amountFiat ? row.amountFiat : null,
              rate: intent.amountFiat ? row.rate : null,
              invoiceExpiresAt: row.invoiceExpiresAt ?? null,
              expiresAt: row.expiresAt as string,
              renewals,
              lnurl: lnurl ? lnurl.shown : null,
            },
            approval,
          );
        } catch (error) {
          // The confirm step failed after the cancel: the cancel ends the call, which closes its send as declined.
          if (cancelling()) throw new SparkSendCancelledError(sendId, error);
          throw error;
        }
        // A cancel that stands when the answer arrives closes the call as cancelled, whatever the answer (the caller
        // answers `false` then; the order of the two cannot be told apart, and signing nothing is the safe side).
        // From the yes on a cancel is no longer asked.
        if (cancelling()) throw new SparkSendCancelledError(sendId);
        if (decision === true) call.yes = true;
        return { decision, approval };
      } finally {
        approval.close();
      }
    };

    try {
      for (;;) {
        if (!isSwapRunning(row)) progress('preparing', row.id);
        const deadline = this.now() + (options.timeoutMs ?? SPARK_SEND_PREPARE_TIMEOUT_MS);
        let swapping = false;
        // While the swap runs, or while a cancelled send waits to be closed, a read that did not arrive is asked again:
        // the swap goes on either way, and the send must be closed once it is prepared.
        const waitUntil = (until: number) =>
          this.sendWait(
            sendId,
            until,
            () => swapping || cancelling(),
            (stop) => {
              this.sendWaits.add(stop);
              return () => this.sendWaits.delete(stop);
            },
          );
        let until = deadline;
        let waiting = waitUntil(until);
        // Waits while the sync service prepares the send, and while it carries out the leaf swap the user confirmed
        // and stores the package that follows it.
        while (readAgain || row.status === 'requested' || isSwapRunning(row)) {
          if (!swapping && isSwapRunning(row)) {
            swapping = true;
            progress('swapping', row.id);
          }
          // Nothing is read once the session stopped, also not when it stopped while the send was being created, renewed
          // or confirmed. Checked before the deadline, whose end refuses a prepared send.
          endIfStopped();
          // A cancelled call waits for the preparation until its own time to close the send, not until the deadline of
          // the call.
          if (cancelling() && until !== closing.by) {
            until = closing.by as number;
            waiting = waitUntil(until);
          }
          if (this.now() >= until) throw new WalletError('spark-timeout', 'The send was not prepared in time');
          // The one read after a cancel during a wait answers at once: wallet-api holds a long poll on an unchanged send
          // for the whole wait, which would delay the refusal of a prepared send.
          const next = await waiting.next(row, readAgain).catch((error: unknown) => {
            // A cancel that came during a read that failed still ends the call cancelled: its send is closed.
            cancelling();
            throw error;
          });
          // One read only: when it does not return, the row keeps the status it was answered with.
          readAgain = false;
          endIfStopped();
          if (next) row = same(next.answer);
        }
        if (row.status !== 'prepared') {
          // Signed before (this request id was taken up again): never signed twice, only followed.
          if (isSigned(row))
            return await this.follow(row, options.followTimeoutMs, () => progress('following', row.id));
          // Cancelled, and expired, failed or refused before any signature: closed already, never prepared again.
          if (cancelling()) throw new SparkSendCancelledError(row.id);
          // Expired before any signature: wallet-api prepares it again.
          if (row.status === 'expired') {
            endIfStopped();
            row = await renew();
            continue;
          }
          // Failed or refused before any signature: closed; a new payment needs a new request id.
          this.unbind(row.id);
          return sparkSendResult(row);
        }
        // Cancelled before the user's yes: the prepared send is closed (below), nothing is shown, confirmed or signed.
        // A prepared send wallet-api answers as signed (`signedAt`) is never declined: the catch below only follows it.
        if (cancelling()) throw new SparkSendCancelledError(row.id);
        // Created, renewed or confirmed as prepared at once, without a wait above: the user of a stopped session is not
        // asked.
        endIfStopped();

        if (awaitsSwapConfirmation(row)) {
          // The send needs a leaf swap first and has no package yet: the user confirms amount, fee and the swap, and
          // only then the sync service swaps, once. A swap to confirm is never covered by an earlier yes: one
          // confirmation is good for one swap, so whatever was confirmed for this send before ends here.
          confirmed = undefined;
          this.unconfirm(row.id);
          lnurlStillHolds();
          let offered: { amountSat: number; feeSat: number; swapSats: number };
          try {
            offered = checkSparkSwapSend(row, this.confirmationOf(intent, destination, row)(), { now: this.now() });
          } catch (error) {
            // Only the time of the prepared send has run out: it is prepared again.
            if ((error as { mismatch?: unknown }).mismatch !== 'expired') throw error;
            row = await renew();
            continue;
          }
          // Refused before the user is asked: a swap beyond the cap is never confirmed and never signed.
          if (BigInt(offered.swapSats) > SPARK_SWAP_MAX_SATS) {
            throw new SparkSwapTooLargeError(row.id, offered.swapSats);
          }
          const { decision, approval } = await ask(offered);
          if (decision === 'renew') {
            row = await renew();
            continue;
          }
          if (decision !== true) throw new WalletError('spark-send-declined', 'The user declined the send');
          // The passkey confirmation (while wallet-api asks for it) applies to this confirmation, once: wallet-api takes
          // the assertion of this click with the confirmation of the swap, for exactly this amount and fee.
          const assertion = await approval.confirmation();
          this.requireSameKeys(keys);
          // The direct check (D1) before the swap, not only before the package's signature: a leaf swap is confirmed,
          // and its sign requests answered, only for an invoice the DFX API itself answers. Otherwise a dishonest
          // wallet-api gets the wallet's leaves swapped for a payment the device then refuses. It runs since the click.
          await passDirect();
          const { amountSat, feeSat, swapSats } = offered;
          // A send this device signed a package of before is never confirmed again, whichever payment says yes.
          await this.refuseSignedSend(row.id);
          confirmed = { amountSat, feeSat, swap: true };
          // Checked again directly before the binding, after every await above: a session started for another key ring
          // meanwhile never gets this yes, so no sign request of the swap is answered with its signer.
          this.requireSameKeys(keys);
          endIfStopped();
          // Bound from the yes on, for one swap of exactly the value shown and one package of exactly this total.
          remember(this.boundSends, row.id, {
            confirmed: true,
            totalSats: amountSat + feeSat,
            swapped: false,
            swapSats,
          });
          try {
            row = same(await this.confirmSend(row.id, assertion, endIfStopped));
          } catch (error) {
            // The prepared send ran out before the confirmation arrived: it is prepared again, and what is prepared
            // then needs a new confirmation.
            if (codeOf(error) !== 'SparkRequestExpired') throw error;
            row = await renew();
          }
          continue;
        }

        const prepared = { ...row, package: decodeSparkJson(row.package) };
        const confirmation = this.confirmationOf(intent, destination, prepared);
        const pkg = prepared.package as Extract<SdkUnsignedTransferPackage, { type: 'transfer' }>;
        /**
         * The transfer to sign and the hashes of its refunds, which the device builds itself from the sign context
         * of the send; or `undefined` when only the time of the package has run out.
         */
        const checked = (): { transfer: SdkPrepareTransferRequest; expected: SparkExpectedSighash[] } | undefined => {
          lnurlStillHolds();
          try {
            const transfer = checkSparkSend(prepared, confirmation(), { now: this.now(), ...check });
            const totalSats = pkg.amountSat + pkg.feeSat;
            return { transfer, expected: this.packageRefunds(row.signContext, transfer, destination, totalSats, keys) };
          } catch (error) {
            if (error instanceof SparkSendMismatchError && error.mismatch === 'expired') return undefined;
            throw error;
          }
        };
        if (!checked()) {
          row = await renew();
          continue;
        }

        // A yes that named a leaf swap is good for one package with exactly the confirmed amount and fee. Any other
        // package after the swap is not signed and not offered for a second yes: the send ends here, refused.
        if (confirmed?.swap && (confirmed.amountSat !== pkg.amountSat || confirmed.feeSat !== pkg.feeSat)) {
          throw new SparkSwapChangedError(row.id, confirmed.amountSat, confirmed.feeSat, pkg.amountSat, pkg.feeSat);
        }

        // The fee the user confirmed is binding (owner decision Q5): a package that costs more after the confirmation
        // is never signed and never offered for a second yes. The send ends here; it is refused at wallet-api.
        if (confirmed && pkg.feeSat > confirmed.feeSat) {
          throw new SparkFeeIncreasedError(row.id, confirmed.feeSat, pkg.feeSat);
        }

        // One signed package per confirmation: a yes the device has signed a package with is used up. (A package that
        // left the device is never followed by another one in the same send, see the signature below.)
        const stands = this.boundSends.get(row.id)?.confirmed === true;
        // The package that follows the leaf swap the user confirmed, with exactly the confirmed amount and fee (checked
        // above), is signed without a second question: wallet-api took that confirmation, with its passkey assertion
        // where it asks for one, for exactly this amount and fee. Every other package is confirmed at wallet-api first.
        if (!(stands && confirmed?.swap)) {
          const shown: Shown = { amountSat: pkg.amountSat, feeSat: pkg.feeSat, swapSats: null };
          // A package is shown when its amount or fee differs from what the user confirmed, and, while wallet-api asks
          // for the passkey, every package: each confirmation needs its own assertion (wallet-api uses one up), and a
          // passkey prompt opens only inside a click. So a renewed package is confirmed again then, with a fresh
          // challenge, even with the same amount and fee.
          let opened: SparkSendApproval | undefined;
          let showAgain = !stands || confirmed?.amountSat !== pkg.amountSat || confirmed.feeSat !== pkg.feeSat;
          if (!showAgain) {
            opened = await approvalOf(shown);
            showAgain = opened.passkeyRequired;
            if (!showAgain) opened.close();
          }
          let assertion: WalletSubmitConfirmation | undefined;
          if (showAgain) {
            const { decision, approval } = await ask(shown, opened);
            if (decision === 'renew') {
              // The user asked for a current package instead of confirming: nothing is confirmed any more, and the
              // new package is shown with whatever it costs.
              endIfStopped();
              confirmed = undefined;
              this.unconfirm(row.id);
              row = await renew();
              continue;
            }
            if (decision !== true) throw new WalletError('spark-send-declined', 'The user declined the send');
            confirmed = { amountSat: pkg.amountSat, feeSat: pkg.feeSat };
            // The order is binding: the package is signed only after the authenticator answered and wallet-api took the
            // confirmation. A prompt that gives nothing (`passkey-declined`), or one that was not started in the click
            // (`passkey-not-started`), ends the send unsigned; it is refused at wallet-api.
            assertion = await approval.confirmation();
            // Only now is the send bound: from the user's yes on, the sign requests of its job are answered (before it
            // only public keys and the renewal of a leaf, README "Renewal rule"). The yes binds it for the wallet it was
            // given for: not when the session was started for another one meanwhile.
            this.requireSameKeys(keys);
            // A send this device signed a package of before is never confirmed again, whichever payment says yes.
            await this.refuseSignedSend(row.id);
            const totalSats = pkg.amountSat + pkg.feeSat;
            // Checked again directly before the binding, after the awaits above.
            this.requireSameKeys(keys);
            endIfStopped();
            remember(this.boundSends, row.id, { confirmed: true, totalSats, swapped: false });
          }
          // wallet-api takes the user's confirmation of this package before it is signed: with the assertion
          // while it asks for the passkey (403 `TransactionConfirmationRequired` without one, 400
          // `TransactionConfirmationInvalid` for one that is not bound to exactly this send as it is prepared now).
          // The direct check runs beside this request where no click started it: an app that answered yes without
          // `approve()` while no passkey is asked, and a renewed package that needs no second question.
          startDirect();
          try {
            // The send is signed as the device checked it above; the answer of the confirmation changes nothing of it.
            // (An answer that names another send ends it, refused.)
            const answered: WalletSparkSend | undefined = await this.confirmSend(row.id, assertion, endIfStopped);
            if (answered) same(answered);
          } catch (error) {
            if (codeOf(error) !== 'SparkRequestExpired') throw error;
            // The package ran out before the confirmation arrived: it is prepared again and confirmed again.
            endIfStopped();
            this.unconfirm(row.id);
            confirmed = undefined;
            row = await renew();
            continue;
          }
          endIfStopped();
        }

        // Checked again: the user may have taken long enough for the package to run out.
        const signable = checked();
        if (!signable) {
          row = await renew();
          continue;
        }
        const { transfer, expected } = signable;
        // The direct check (D1): the DFX API itself must answer exactly this invoice of the lookup. (A lookup without the
        // app's `get` was refused before the user was asked.) An invoice the device fetched itself needs none. The check
        // of the click is taken here; the package that follows a confirmed leaf swap gets a new one.
        await passDirect();
        progress('signing', row.id);
        this.requireRunning();
        // A send this session marked as signed meanwhile (another call of the same request id) is only refused here:
        // the package of the other call keeps its binding.
        this.refuseSignedHere(intent.clientRequestId, row.id);
        // No package is signed without a yes of the user that stands: not for a send declined meanwhile, and not for
        // one whose yes went into a signature before.
        this.requireConfirmed(row.id);
        // The yes is used up here, in the same synchronous step as its check and before any await: a second call of
        // this send (the same request id sent twice at once) finds it used and signs nothing.
        this.markSignedNow(intent.clientRequestId, row.id);
        markedHere = true;
        await this.refuseSignedRecord(row.id);
        // The record of the key ring the user confirmed the send for, not of one started meanwhile.
        this.requireSameKeys(keys);
        // Persisted before the package is signed: whatever wallet-api answers or lists later, this payment is never
        // signed again as a new send, only followed. A store that fails here ends the send unsigned.
        await this.keepRecord(intent.clientRequestId, request, { signedAt: this.now(), sendId: row.id });
        // Checked again directly before the signature, after every await above: a package is signed only with the
        // signer of the key ring the user confirmed it for.
        this.requireSameKeys(keys);
        const signer = this.requireRunning();
        const signature = {
          type: 'transfer' as const,
          signed: encodeSparkJson(await signer.prepareTransfer(transfer)),
        };
        signedTransfer = true;
        // The device signed this package: the hashes of its refunds, which the device built itself, are the ones it
        // gives FROST shares for in the job of this send.
        this.packageSighashes.expect('send', row.id, expected);
        try {
          // An answer that names another send is not followed: this send is.
          const answered = await api.sparkSignSend(row.id, { signature }, token);
          if (answered?.id === sendId) row = answered;
        } catch {
          // Once the signed package has left the device, no answer of wallet-api is trusted to say it stored nothing:
          // a lost answer, a 410, a 403 `TransactionConfirmationRequired`, a 413 `SparkAnswerTooLarge` and every other
          // refusal are handled alike. wallet-api may hold the package (and may have collected the shares of its
          // refunds meanwhile), so the send is never renewed, refused or started again as a new intent, nothing is
          // signed again in this send, and the signed mark of the payment holds; the send is only followed. The
          // confirmation of the package, with its passkey assertion, happened at wallet-api before it was signed
          // (`confirmSend` above), so a 403 can only be legitimate there, never after the package was posted.
        }
        // The signed package went out (or may have): its leaves are no longer the wallet's (README "Held leaf rule"),
        // so a leaf of it that comes back is claimed in this session.
        this.held.givenAway(transfer);
        return await this.follow(row, options.followTimeoutMs, () => progress('following', row.id), true);
      }
    } catch (error) {
      // A stop is no decision about the payment: the send is not refused, and the next session lists it as open. The
      // stop already forgot the binding of this call; one that is there now belongs to a call of the next session.
      if (stoppedWaiting) throw error;
      // Nothing more is signed for a send that failed its check, was declined or could not be signed. A send whose
      // transfer is signed stays bound even if posting the signature failed: wallet-api may have stored it.
      // A send this device signed a package of (in another payment) keeps its binding and is not refused: its refunds
      // still need their FROST shares, and it may complete.
      // Whatever this call ran into, a send this device signed a package of in another call (the same request id sent
      // twice at once), or by a stored record, is neither unbound nor refused here (`unbind` checks the mark of this
      // session too): read again now, after every await of this call. When the records cannot be read it counts as
      // signed.
      // Only the call that set the mark and signed nothing (the mark could not be stored, the signer failed) closes its
      // own send; no other call can have signed it then.
      // A send wallet-api answers as signed (also a `prepared` row with `signedAt`, for example one the user cancelled
      // while asked) is never refused or unbound after a cancel: it keeps its binding and records and is only followed.
      if (closing.by !== undefined && isSigned(row)) {
        // Signed: a row that still reads `prepared` is on its way, not open.
        return await this.follow(row, options.followTimeoutMs, () => progress('following', row.id), true);
      }
      const signedElsewhere = !markedHere && (await this.signedByDevice(row.id).catch(() => true));
      if (!signedTransfer && !(error instanceof SparkSendSignedError) && !signedElsewhere) {
        this.unbind(row.id, markedHere);
        // A send whose call the user's cancel ended is closed as declined, with its record.
        if (closing.by !== undefined) await this.closeCancelled(row, call);
        // A prepared send this device will not sign is closed at once, so it does not count as open until it expires.
        else if (row.status === 'prepared') await this.refuseSend(row.id, error);
      }
      throw error;
    }
  }

  /** Reads a send by its id, for example after a reload; signs and changes nothing. */
  async readSend(id: string): Promise<SparkSendResult> {
    return this.settled(
      sparkSendResult(await this.stored(id, () => this.options.api.sparkSend(id, this.options.token))),
    );
  }

  /**
   * A send that ended needs no record on this device any more, unless the record names another send of its request id
   * as signed (or a call of this session is signing under it): that record stays. A `send` call removes only the record
   * of its own request id, itself.
   */
  private async settled(result: SparkSendResult): Promise<SparkSendResult> {
    if (result.final) await this.dropRecordIf(result.send.clientRequestId, ended(result.send.id));
    return result;
  }

  /**
   * Follows a send by its id until it ends (`published`, `failed`, `refused`, `expired`), its outcome is `unknown`,
   * or the wait is over (`pending`); a send that is not signed yet answers `open` at once. It only reads: a send of
   * an earlier page load is not bound to this session, so sign requests of it stay refused.
   */
  async followSend(id: string, options: { timeoutMs?: number } = {}): Promise<SparkSendResult> {
    const first = await this.stored(id, () => this.options.api.sparkSend(id, this.options.token));
    return this.settled(await this.stored(id, () => this.follow(first, options.timeoutMs)));
  }

  /**
   * Sends an unsigned send back to be prepared again (`POST send/:id/renew`) and answers it. Take it up again with
   * `send` and the request id of its payment intent; the new package is checked and confirmed there.
   */
  async renewSend(id: string): Promise<WalletSparkSend> {
    // A send this device signed a package of is never renewed: it is only followed.
    if (await this.signedByDevice(id)) throw new SparkSendSignedError();
    return this.stored(id, () => this.options.api.sparkRenewSend(id, this.options.token));
  }

  /**
   * The check of a send of an LNURL lookup before anything is created (README "Scan to pay"): the request names the
   * lookup and nothing else of the payment (the invoice fixes the amount), and the offer of the lookup, read from
   * wallet-api, passes `checkSparkLnurlOffer` for the session's network.
   */
  private async lnurlCheck(request: SparkSendRequest): Promise<SparkLnurlCheck> {
    if (request.destination !== undefined) {
      throw new WalletError('spark-destination-unsupported', 'A send of a payment request names no destination');
    }
    if (request.amountSats !== undefined || request.amountFiat !== undefined) {
      throw new WalletError('spark-amount-invalid', 'The invoice of a payment request fixes its amount');
    }
    if (typeof request.lookupId !== 'string' || request.lookupId === '') {
      throw new WalletError('spark-destination-unsupported', 'A send of a payment request names its lookup by its id');
    }
    const lookup = await this.options.api.lnurlLookup(request.lookupId, {}, this.options.token);
    // The answer names the lookup that was asked for; any other id (or none) is refused before it is shown.
    if (lookup.id !== request.lookupId) throw new SparkLnurlMismatchError('lnurl-offer');
    return checkSparkLnurlOffer(lookup, {
      network: this.network,
      now: this.now(),
      // A lookup always comes with its scanned text here (`boundRequest`).
      scanned: request.scanned as string,
      env: this.options.env ?? 'prd',
    });
  }

  /**
   * The check of a send of an invoice the device fetched itself (owner decision D2) before anything is created: the
   * request names that invoice and nothing else of the payment (no lookup, destination or amount; the invoice fixes the
   * amount), and the invoice passes `checkSparkLnurlInvoice` again for the session's environment and network, so an
   * invoice, amount or metadata changed after the fetch is refused here.
   */
  private lnurlInvoiceCheck(request: SparkSendRequest): SparkLnurlInvoiceCheck {
    if (request.lookupId !== undefined || request.destination !== undefined) {
      throw new WalletError('spark-destination-unsupported', 'A send of a fetched invoice names no other destination');
    }
    if (request.amountSats !== undefined || request.amountFiat !== undefined) {
      throw new WalletError('spark-amount-invalid', 'The invoice of a payment request fixes its amount');
    }
    return checkSparkLnurlInvoice(request.lnurlInvoice as SparkWalletLnurlInvoice, {
      env: this.options.env ?? 'prd',
      network: this.network,
      now: this.now(),
    });
  }

  /** Reads what the user asked for and fixes the request id of this payment intent. Throws before anything is sent. */
  private sendIntent(request: SparkSendRequest, destination: SparkDestination): SendIntent {
    const invalid = (message: string) => new WalletError('spark-amount-invalid', message);
    const clientRequestId = request.clientRequestId ?? (this.options.uuid ?? (() => globalThis.crypto.randomUUID()))();
    if (typeof clientRequestId !== 'string' || !UUID.test(clientRequestId)) {
      throw new WalletError('spark-request-id-invalid', 'The request id of a send must be a UUID');
    }
    // The swap as given (`snapshotOf`): wallet-api checks it (400 `SwapInvalid`).
    const { maxTotalSats, swap } = request;
    if (request.amountFiat !== undefined) {
      if (request.amountSats !== undefined) throw invalid('Give the amount in sats or in fiat, not both');
      if (destination.kind === 'bolt11' && destination.amountSats !== undefined) {
        throw invalid('The invoice fixes its amount');
      }
      fiatAmountCents(request.amountFiat);
      if (maxTotalSats !== undefined && (!Number.isSafeInteger(maxTotalSats) || maxTotalSats <= 0)) {
        throw invalid('The maximum must be whole sats');
      }
      const { amount, currency } = request.amountFiat;
      return { amountFiat: { amount, currency }, maxTotalSats, clientRequestId, swap };
    }
    const amountSats = confirmedAmountSats({ destination, amountSats: request.amountSats, maxTotalSats: 0 });
    if (
      amountSats === undefined ||
      !Number.isSafeInteger(amountSats) ||
      amountSats <= 0 ||
      (maxTotalSats !== undefined && (!Number.isSafeInteger(maxTotalSats) || maxTotalSats < amountSats))
    ) {
      throw invalid('Amount and maximum must be whole sats, the maximum not below');
    }
    return { amountSats, maxTotalSats, clientRequestId, swap };
  }

  /**
   * Whether wallet-api's `row` is the send {@link createSend} posts for this intent: its destination, its swap through
   * DFX or none, its lookup, and the amount the request names (sats, or fiat; an invoice or a lookup fixes its own,
   * through the destination).
   */
  private postedAs(
    row: WalletSparkSend,
    destination: SparkDestination,
    intent: SendIntent,
    lookupId: string | undefined,
  ): boolean {
    if (row.destination !== destinationText(destination) || !paysSwap(row, intent.swap)) return false;
    if (lookupId !== undefined) return row.lnurl?.lookupId === lookupId;
    // A direct post names no lookup: a send of a lookup is not it, also with the same request id and invoice.
    if (row.lnurl?.lookupId != null) return false;
    if (intent.amountFiat) {
      const { amount, currency } = intent.amountFiat;
      return row.amountFiat?.currency === currency && Number(row.amountFiat.amount) === Number(amount);
    }
    // A post without a fiat amount: a send entered in fiat is not it, also when its converted sats (`amountSats`) match.
    if (row.amountFiat != null) return false;
    const ownAmount = destination.kind === 'bolt11' && destination.amountSats !== undefined;
    return ownAmount || row.amountSats === intent.amountSats;
  }

  /**
   * Posts the send with the request id of the intent. A lost answer is asked again with the same id, which answers the
   * same send and never stores a second one. An answer that names another request id or, unsigned, another payment than
   * the one posted ends with `spark-send-mismatch`. When another send of the account holds the invoice
   * (`SparkInvoiceSendOpen` with `sendId`), that send is taken up instead: renewed when it is not signed yet, so it
   * is prepared, checked and confirmed like a new one; refused with {@link SparkSendOpenError} when it is signed. One
   * that reads refused or failed by then no longer holds the invoice: the request is posted again, which counts as one
   * of the {@link SPARK_SEND_CREATE_ATTEMPTS}. One that pays another swap through DFX, or a swap where this intent pays
   * none or the other way round ({@link paysSwapOf}), is not taken up (the refusal of wallet-api with its `sendId`):
   * the deposit would keep the wrong order. Once it reads expired it no longer holds the invoice either, so the
   * request is posted again as for a refused one.
   * For a `call` the user cancelled meanwhile a lost answer is not asked again and another send is not taken up; a
   * send of the invoice that a cancelled call of this session still closes is not taken over: its close is waited for,
   * and the request posted again.
   * Once the session of the `call` stopped, a send wallet-api created is only answered, not known to the session that
   * follows, and one that holds the invoice is neither taken up nor renewed (`spark-session-not-running`).
   */
  private async createSend(
    destination: SparkDestination,
    intent: SendIntent,
    lookupId: string | undefined,
    call: SendCall,
  ): Promise<WalletSparkSend> {
    const { api, token } = this.options;
    const text = destinationText(destination);
    const ownAmount = destination.kind === 'bolt11' && destination.amountSats !== undefined;
    // The swap through DFX is part of the intent: a repetition without it is another send to wallet-api.
    const swap = intent.swap === undefined ? {} : { swap: intent.swap };
    // A send of a lookup names only the lookup: wallet-api takes its invoice, whose amount the device checked.
    const body: WalletSparkCreateSendRequest = lookupId
      ? { lookupId, clientRequestId: intent.clientRequestId, ...swap }
      : {
          destination: text,
          ...(intent.amountFiat
            ? { amountFiat: intent.amountFiat }
            : ownAmount
              ? {}
              : { amountSats: intent.amountSats }),
          clientRequestId: intent.clientRequestId,
          ...swap,
        };
    for (let attempt = 1; ; attempt++) {
      try {
        const created = await api.sparkCreateSend(body, token);
        // A send this device signed a package of before, under any request id, is never signed again.
        await this.refuseSignedSend(created.id);
        // Any other send than the one posted is not worked on: not bound, not refused, and no record is removed. One
        // answered as signed under the call's own request id is only followed, so it never ends as unsigned here.
        const own = sameRequestId(created.clientRequestId, intent.clientRequestId);
        if (!own || !(isSigned(created) || this.postedAs(created, destination, intent, lookupId))) {
          throw new SparkSendMismatchError('send');
        }
        this.worksOn(call, created.id, false);
        if (!call.stopped()) this.know(created.id);
        return created;
      } catch (error) {
        const sendId = (error as { sendId?: unknown } | null)?.sendId;
        if (codeOf(error) === 'SparkInvoiceSendOpen' && typeof sendId === 'string') {
          // Nothing is taken up for a payment the user cancelled.
          if (call.cancelled()) throw new SparkSendCancelledError(undefined, error);
          const open = await api.sparkSend(sendId, token);
          // Another destination cannot hold this invoice; such an answer is not taken up.
          if (open.destination !== text) throw error;
          if (isSigned(open)) throw new SparkSendOpenError(open.id);
          // Nor is one this device signed a package of before, whatever wallet-api lists for it now: it is not renewed.
          await this.refuseSignedSend(open.id);
          // Read before the wait below: a cancelled call removes its record when it ends.
          const sameSwap = await this.paysSwapOf(open, intent.swap);
          // A send a cancelled call of this session still closes is not taken over: its close is waited for, and the
          // request posted again, so wallet-api answers the invoice as it is then (no repetition of a lost answer, so
          // it does not count as an attempt).
          const closing = (other: SendCall) =>
            other.sendId === open.id || sameRequestId(open.clientRequestId, other.clientRequestId);
          const waited = await this.waitForClosing(closing, call);
          // Nothing is posted again, nor taken up, once the session stopped during the read or that wait.
          this.requireNotStopped(call);
          // Nor for a payment the user cancelled during the read or the wait.
          if (call.cancelled()) throw new SparkSendCancelledError(undefined, error);
          if (waited) {
            attempt--;
            continue;
          }
          // Closed unsigned since the 409 (a cancelled call ended before this read): it is never prepared again, and the
          // invoice is free, so the request is posted again. (An expired one frees it too; one of the same swap, or of
          // none like this payment, is renewed instead.)
          const free = ['refused', 'failed'].includes(open.status) || (open.status === 'expired' && !sameSwap);
          if (free && attempt < SPARK_SEND_CREATE_ATTEMPTS) continue;
          // The send of another swap, or of none, stays as it is: taken up, the deposit would keep the wrong order.
          if (!sameSwap) throw error;
          // A cancel during the renewal finds the send by `sendId`, so no leaf renewal of it is signed.
          this.worksOn(call, open.id, true);
          // Taken up by a call that is not cancelled: an earlier cancel of the send no longer holds back its signatures.
          this.cancelledSends.delete(open.id);
          this.know(open.id);
          if (open.status === 'requested') return open;
          let renewed: WalletSparkSend;
          try {
            renewed = await api.sparkRenewSend(open.id, token);
          } catch (renewError) {
            if (!call.cancelled()) throw renewError;
            // After a cancel the call still closes the send. After a lost answer whether the renewal took effect is
            // unknown (it may be `requested` again): it is read again in the wait for its preparation. Any other
            // refusal changed nothing: the send keeps the status it was read with, so a prepared one is refused.
            return isLostAnswer(renewError) ? { ...open, status: 'requested' } : open;
          }
          // An answer that names another send is not worked on: the call ends, and the send taken up stays as it is.
          return answerOf(open.id, renewed);
        }
        // 429: the account used the requests of this minute (the budget `POST send` shares with the destination
        // check). wallet-api stored nothing; the request is not repeated here.
        if (codeOf(error) === 'DestinationRateLimited') {
          throw new SparkSendRateLimitedError(intent.clientRequestId, error);
        }
        // A cancelled call does not post again: what the lost answer may have stored is looked up and closed.
        if (!isLostAnswer(error) || attempt >= SPARK_SEND_CREATE_ATTEMPTS || call.cancelled()) throw error;
        await wait(SPARK_REQUEST_POLL_MS);
        if (call.cancelled()) throw error;
      }
    }
  }

  /**
   * Tells wallet-api that the user confirmed the send `id` as it is prepared now (`POST send/:id/confirm`), with the
   * passkey assertion of that confirmation while wallet-api asks for one: before a package of the send is signed. For a
   * send that waits for its leaf swap the sync service then swaps once. Repeating it for a confirmed send changes
   * nothing there, so a lost answer is asked again. 403 `TransactionConfirmationRequired` (wallet-api asks for the
   * passkey and none came) ends the send with {@link SparkConfirmationRestartError}; every other refusal, as 400
   * `TransactionConfirmationInvalid`, is wallet-api's error. Nothing is signed after either.
   * `endIfStopped` throws directly before each request, the first included, once the session stopped.
   */
  private async confirmSend(
    id: string,
    confirmation: WalletSubmitConfirmation | undefined,
    endIfStopped: () => void,
  ): Promise<WalletSparkSend> {
    for (let attempt = 1; ; attempt++) {
      endIfStopped();
      try {
        return await this.options.api.sparkConfirmSend(id, confirmation ? { confirmation } : {}, this.options.token);
      } catch (error) {
        if (isTransactionConfirmationRequired(error)) throw new SparkConfirmationRestartError(error);
        if (!isLostAnswer(error) || attempt >= SPARK_SEND_CREATE_ATTEMPTS) throw error;
        await wait(SPARK_REQUEST_POLL_MS);
      }
    }
  }

  /**
   * The hashes of the refunds of the package `transfer`, built on the device from the sign context of the send
   * (`signContext`, untrusted). The refunds pay what the user confirmed: the identity key inside the confirmed Spark
   * address, or, for a Lightning payment, the HTLC of the payment hash the device decodes from the confirmed invoice,
   * which the pinned service provider takes with the preimage and the wallet gets back otherwise. The leaves are
   * worth exactly the confirmed amount and fee. Throws when the device cannot build them; nothing is signed then.
   */
  private packageRefunds(
    context: unknown,
    transfer: SdkPrepareTransferRequest,
    destination: SparkDestination,
    totalSats: number,
    keys: KeyRing | undefined,
  ): SparkExpectedSighash[] {
    const htlc = destination.kind === 'bolt11';
    let script: Uint8Array;
    if (destination.kind === 'bolt11') {
      const { paymentHash } = decodeBolt11(destination.invoice, this.network);
      // An invoice whose payment hash the device cannot read beyond doubt is not paid.
      if (paymentHash === undefined) throw new SparkSendMismatchError('payment-hash');
      const identity = (keys as KeyRing).sparkIdentity().publicKey;
      script = sparkHtlcScript(hexToBytes(paymentHash), hexToBytes(this.sspKey()), identity);
    } else {
      script = sparkKeyScript(hexToBytes(destination.identityPublicKey));
    }
    const leafIds = sparkTransferLeafIds(transfer);
    // A leaf of the package that names no key is no leaf the device can sign for.
    if (leafIds.length !== transfer.leaves.length) throw new SparkSighashError('leaves');
    // The key tweak goes to the leaf `nodeId`, the checks below to the leaf its key is derived from: one leaf.
    if (!sparkTransferLeafKeysBound(transfer)) throw new SparkSighashError('leaf-key');
    const refunds = sparkExpectedSighashes({ context, purpose: 'send', leafIds, script: () => script, htlc });
    checkSparkSendValue(refunds.values, totalSats);
    return refunds.expected;
  }

  /**
   * The hashes of the refunds of the leaves a sign request names, built on the device from the sign context of the
   * request (`request.context`, untrusted). Only `prepareTransfer` and `prepareClaim` name leaves; other methods
   * expect nothing.
   *
   * - `prepareTransfer` is a leaf swap inside a send the user confirmed (the policy allowed nothing else): once per
   *   yes, its refunds pay the pinned service provider, and its leaves are worth no more than the swap may give
   *   away and include none the confirmed total does not need.
   * - `prepareClaim`: the refunds pay the wallet's own key of each leaf, which the signer derives from the leaf id.
   *
   * Throws when the device cannot build them; the request is refused then.
   */
  private async requestRefunds(
    request: WalletSparkSignRequest,
    args: unknown[],
    context: unknown,
    signer: SparkDeviceSigner,
    budget: number,
  ): Promise<SparkExpectedSighash[]> {
    if (request.method === 'prepareTransfer') {
      const bound = this.boundSends.get(request.jobRef as string) as Extract<BoundSend, { confirmed: true }>;
      // Only a yes that named a leaf swap allows one: a send the user confirmed as a package needs none any more.
      if (bound.swapSats === undefined) throw new SparkSighashError('swap-unconfirmed');
      const shownSats = bound.swapSats;
      if (bound.swapped || bound.packageSigned) throw new SparkSighashError('swap-used');
      const transfer = args[0] as SdkPrepareTransferRequest;
      const leafIds = sparkTransferLeafIds(transfer);
      if (!Array.isArray(transfer.leaves) || leafIds.length !== transfer.leaves.length) {
        throw new SparkSighashError('leaves');
      }
      if (!sparkTransferLeafKeysBound(transfer)) throw new SparkSighashError('leaf-key');
      const script = sparkKeyScript(hexToBytes(this.sspKey()));
      const refunds = sparkExpectedSighashes({ context, purpose: 'swap', leafIds, script: () => script });
      checkSparkSwapValue(refunds.values, bound.totalSats, shownSats);
      bound.swapped = true;
      return refunds.expected;
    }
    if (request.method !== 'prepareClaim') return [];
    const leafIds = sparkClaimLeafIds(args[0]);
    if (leafIds.length > WALLET_SPARK_SIGN_MAX_LEAVES) throw new SparkSighashError('leaves');
    const scripts = new Map<string, Uint8Array>();
    for (const id of leafIds) {
      const key = (await signer.call('spark', 'getPublicKeyForLeaf', [{ id }], budget)) as { bytes?: unknown } | null;
      // An answer that is no public key gives no script: the claim is refused.
      scripts.set(id, sparkKeyScript(hexToBytes(byteArrayHex(key?.bytes) ?? '')));
    }
    const script = (leaf: { leafId: string }) => scripts.get(leaf.leafId) as Uint8Array;
    return sparkExpectedSighashes({ context, purpose: 'claim', leafIds, script }).expected;
  }

  /**
   * The renewal rule (README "Renewal rule"): checks a `signFrost` request that carries a context as the renewal of
   * leaves, and answers the entries it signs, by leaf and hash. The device builds every transaction of the renewal
   * itself, from the context of the request (`request.context`, untrusted) and from the wallet's own key of each
   * leaf, which it asks its own signer for, and signs only when every FROST job of the request is the hash of one of
   * these transactions, for the leaf id its key is derived from and for the leaf's verifying key, without an
   * adaptor, each once in the request and none counted as signed five times already ({@link renewed}). A renewal comes
   * only in a sync (`claim`) or in a send of this device, also one the user has not confirmed yet: the SDK renews the
   * leaves of a package while it prepares it. Throws when anything of this does not hold; the request is refused then.
   */
  private async renewalHashes(
    request: WalletSparkSignRequest,
    args: unknown[],
    context: unknown,
    signer: SparkDeviceSigner,
    budget: number,
  ): Promise<string[]> {
    if (!SPARK_CLAIM_JOBS.includes(request.job)) throw new SparkSighashError('renew-job');
    const leaves = decodeWalletSparkRenewContext(context)?.leaves;
    if (!leaves) throw new SparkSighashError('context');
    const keys = new Map<string, Uint8Array>();
    for (const { leafId } of leaves) {
      const key = (await signer.call('spark', 'getPublicKeyForLeaf', [{ id: leafId }], budget)) as {
        bytes?: unknown;
      } | null;
      // An answer that is no public key gives no script a refund could pay: the renewal is refused.
      keys.set(leafId, hexToBytes(byteArrayHex(key?.bytes) ?? ''));
    }
    const built = new SparkSighashRule();
    built.expect(
      request.job,
      request.jobRef,
      sparkRenewalSighashes({ context, ownKey: (leaf) => keys.get(leaf.leafId) as Uint8Array }),
    );
    const signed = built.matches(request.job, request.jobRef, args[0] as unknown[]);
    if (!signed) throw new SparkSighashError('renew-hash');
    if (signed.some((entry) => (this.renewed.get(entry) ?? 0) >= SPARK_RENEWAL_MAX_SIGNATURES)) {
      throw new SparkSighashError('renew-replay');
    }
    return signed;
  }

  /**
   * The device knows the send `id` from now on: a send it created or took up. That is no confirmation; a send it
   * knows already keeps what the user decided about it.
   */
  private know(id: string): void {
    remember(this.boundSends, id, this.boundSends.get(id) ?? { confirmed: false });
  }

  /**
   * Throws `spark-send-unconfirmed` unless the user's yes for the send `id` stands: the send was declined
   * meanwhile, or the session forgot it.
   */
  private requireConfirmed(id: string): void {
    const bound = this.boundSends.get(id);
    if (bound?.confirmed !== true || bound.packageSigned) {
      throw new WalletError('spark-send-unconfirmed', 'The send has no confirmation of the user that stands');
    }
  }

  /**
   * What the device binds the prepared package to. The amount: the sats the user entered or the invoice carries; for
   * an amount in fiat the sats exist only now, and the quote of the send is checked (`checkSparkFiatQuote`). The
   * total: exactly the amount plus the fee of this package, which is what the user is shown and confirms, never more,
   * and not more than a maximum the caller gave. Without such a maximum nothing bounds the fee before the user sees
   * it: the fee is whatever wallet-api prepared, and the user's confirmation of the shown sats is its only guard.
   */
  private confirmationOf(
    intent: SendIntent,
    destination: SparkDestination,
    prepared: WalletSparkSend,
  ): () => SparkSendConfirmation {
    const { amountFiat, maxTotalSats } = intent;
    return () => {
      const amountSats = amountFiat ? checkSparkFiatQuote(prepared, amountFiat) : (intent.amountSats as number);
      const shown = amountSats + (prepared.feeSat as number);
      return { destination, amountSats, maxTotalSats: Math.min(shown, maxTotalSats ?? shown) };
    };
  }

  /**
   * Reads a send until it ends, its outcome is unknown, or `timeoutMs` is over. `signedHere`: this call just signed
   * it, so a row that still reads `prepared` (the answer of the signature was lost) is on its way, not open. An
   * answer that names another send says nothing about this one: it is ignored, and the send is read again until the
   * deadline (`pending` then). So no error that says nothing was signed ends a call after its signature.
   */
  private async follow(
    first: WalletSparkSend,
    timeoutMs = SPARK_SEND_FOLLOW_TIMEOUT_MS,
    started?: () => void,
    signedHere = false,
  ): Promise<SparkSendResult> {
    started?.();
    const deadline = this.now() + timeoutMs;
    let row = first;
    // A read that did not arrive is asked again; any other error ends the follow. Following only reads and needs no
    // session, so a stop of the session does not end it.
    const waiting = this.sendWait(first.id, deadline, () => true);
    for (;;) {
      const result = sparkSendResult(row);
      const onItsWay = result.outcome === 'pending' || (signedHere && result.outcome === 'open');
      if (!onItsWay) return result;
      if (this.now() >= deadline) return { ...result, outcome: 'pending' };
      const next = await waiting.next(row);
      if (next?.answer?.id === first.id) row = next.answer;
    }
  }

  /**
   * Closes a prepared send as refused (best effort: wallet-api expires it anyway). Its one caller, the end of a send
   * call, asks it only for a send no other call and no stored record marked signed (checked there right before).
   */
  private async refuseSend(id: string, error: unknown): Promise<void> {
    const code: WalletSparkRefusalCode =
      error instanceof SparkSendMismatchError ||
      error instanceof SparkFeeIncreasedError ||
      error instanceof SparkSwapTooLargeError ||
      error instanceof SparkSwapChangedError ||
      error instanceof SparkSighashError
        ? 'policy'
        : codeOf(error) === 'spark-send-declined' || codeOf(error) === 'passkey-declined'
          ? 'user-declined'
          : 'invalid-request';
    await this.options.api.sparkRefuseSend(id, { code }, this.options.token).catch(() => undefined);
  }

  // --- Loop -----------------------------------------------------------------------------------------------

  private async run(generation: number): Promise<void> {
    const alive = () => generation === this.generation;
    const keys = this.keys as KeyRing;
    let attempt = 0;
    while (alive()) {
      if (keys.wiped) return this.stop(generation, 'locked');
      if (!this.environment.visible() || !this.environment.online()) {
        await this.release();
        if (!alive()) return;
        this.setState({ status: 'paused', attempt: 0 });
        await this.sleep();
        continue;
      }
      try {
        let signer = this.signer;
        if (!signer) {
          this.setState({ status: attempt ? 'retrying' : 'starting', attempt });
          const opened = await SparkDeviceSigner.open({
            enabled: true,
            keys,
            loader: this.options.loader,
            network: this.network,
            env: this.options.env,
            regtestEnvs: this.options.regtestEnvs,
          });
          if (!alive()) {
            opened.close();
            return;
          }
          this.signer = signer = opened;
        }
        if (!this.sessionOpen) {
          await this.startSession(signer, keys);
          if (!alive()) {
            // `disconnect` ran while the session was being announced: end it again.
            await this.options.api.sparkEndSession(this.options.token).catch(() => undefined);
            return;
          }
          this.sessionOpen = true;
        }
        this.setState({ status: 'running', attempt: 0 });
        const { requests } = await this.options.api.sparkSignRequests(SPARK_POLL_WAIT_SECONDS, this.options.token);
        let pause = 0;
        // Public keys are answered beside the other requests, at most `SPARK_PARALLEL_KEY_ANSWERS` at once; everything
        // else keeps the order of the poll and waits for no key answer.
        const keyAnswers = new ParallelLane(SPARK_PARALLEL_KEY_ANSWERS);
        let failed: unknown[];
        try {
          for (const request of requests) {
            // A failed key answer ends the round as a failed answer in the loop does: nothing more is signed in it.
            if (!alive() || keyAnswers.failed) break;
            if (keys.wiped) {
              await this.answer(request, { refuse: 'locked' });
              continue;
            }
            if (isParallelKeyRequest(request)) {
              keyAnswers.add(async () => {
                // Read `pause` only after the await: another request may have raised it meanwhile.
                const held = await this.handleKey(request, signer, { alive, keys });
                pause = Math.max(pause, held);
              });
              continue;
            }
            const held = await this.handle(request, signer);
            pause = Math.max(pause, held);
          }
        } finally {
          // The round ends only with its key answers, also when it failed: none is sent once the session is
          // announced again, and none of them is lost because another failed.
          failed = await keyAnswers.settled();
        }
        // Ended during the last request: a sleep now would overlap the one of the next loop and take its wake-up.
        if (!alive()) return;
        // The first failed key answer fails the round like any failed answer: the session is announced again, and
        // what was not answered is read again with the next poll.
        if (failed.length > 0) throw failed[0];
        attempt = 0;
        if (pause) await this.sleep(pause);
      } catch (error) {
        if (!alive()) return;
        const stop = STOP_CODES[codeOf(error) as string];
        if (stop) return this.stop(generation, stop);
        attempt++;
        this.sessionOpen = false;
        // The round failed and the session is announced again, with the signer kept: the jobs of the session
        // before are gone at wallet-api, and so are the claims that were open for them.
        this.forgetClaims();
        // An ended session (e.g. not seen for a minute) is announced again at once, the first time.
        if (attempt === 1 && codeOf(error) === 'SparkSessionRequired') continue;
        this.setState({ status: 'retrying', attempt });
        await this.sleep(sparkRetryDelay(attempt, this.options.random));
      }
    }
  }

  /**
   * Announces the session with the proof that this device holds its identity key: a challenge of wallet-api for this
   * account and the purpose `session`, signed with the identity key of the key ring (`signSparkIdentityProof`, the
   * function the login signs with) here, in the device's own flow. A
   * sign request never gets such a signature (`decideSignRequest`). A proof wallet-api refuses as invalid (the
   * challenge expired, or another tab replaced it) is repeated once with a fresh challenge.
   */
  private async startSession(signer: SparkDeviceSigner, keys: KeyRing): Promise<void> {
    const { api, token, accountId } = this.options;
    const identityPublicKey = signer.identityPublicKey;
    await withSparkIdentityProof(
      () =>
        proveSparkIdentity({
          api,
          token,
          accountId,
          identityPublicKey,
          purpose: 'session',
          sign: (message) => signSparkIdentityProof(keys, message),
        }),
      (proof) => api.sparkStartSession({ identityPublicKey, ...proof }, token),
    );
  }

  /**
   * Answers a public-key request beside the others ({@link isParallelKeyRequest}). It may start after the loop went on,
   * so it makes the loop's own checks first (the session still runs, the key ring is not wiped), and `handle` checks
   * its answer once more right before it is sent (`guard`).
   */
  private async handleKey(
    request: WalletSparkSignRequest,
    signer: SparkDeviceSigner,
    guard: SparkAnswerGuard,
  ): Promise<number> {
    if (!guard.alive()) return 0;
    if (guard.keys.wiped) {
      await this.answer(request, { refuse: 'locked' }, guard);
      return 0;
    }
    return this.handle(request, signer, guard);
  }

  /**
   * Decides, signs or refuses one request. Returns 0, or the pause in ms before the requests are read again when it was
   * held back: for a receive or send being created, or because the row of the job `address` could not be read.
   * `guard`: the request is answered beside the loop ({@link handleKey}); its answer is checked against it.
   */
  private async handle(
    request: WalletSparkSignRequest,
    signer: SparkDeviceSigner,
    guard?: SparkAnswerGuard,
  ): Promise<number> {
    const expired = () => Date.parse(request.expiresAt) <= this.now();
    if (expired()) return 0; // wallet-api refuses a late answer anyway
    // Its answer was too large before and the refusal did not arrive: only the refusal is sent again, never a second
    // signature or answer.
    if (this.tooLarge.has(request.id)) {
      await this.answer(request, { refuse: 'answer-too-large' }, guard);
      return 0;
    }
    const envelope = request.request;
    let args: unknown;
    try {
      if (!isRecord(envelope) || !Array.isArray(envelope.args)) throw new Error('no args');
      args = decodeSparkJson(envelope.args);
    } catch {
      await this.answer(request, { refuse: 'invalid-request' }, guard);
      return 0;
    }
    let lightningAddress: LightningAddressBinding | undefined;
    if (request.job === 'address') {
      const generation = this.generation;
      let unread = false;
      try {
        lightningAddress = await this.addressBinding(signer);
      } catch {
        unread = true;
      }
      // `disconnect` or a new `connect` while the row was read: nothing is answered after it, as in the loop.
      if (generation !== this.generation) return 0;
      // A lock while the row was read wipes the key ring, not the signer: refused as in the loop, nothing signed.
      if ((this.keys as KeyRing).wiped) {
        await this.answer(request, { refuse: 'locked' });
        return 0;
      }
      if (expired()) return 0;
      this.addressFailures = unread ? this.addressFailures + 1 : 0;
      // Held back until the row can be read or the request expires; the cap keeps the other jobs going meanwhile.
      if (unread) {
        return Math.min(sparkRetryDelay(this.addressFailures, this.options.random), SPARK_ADDRESS_RETRY_MAX_MS);
      }
    }
    // A `signFrost` request that carries a context is the renewal of leaves (README "Renewal rule"), and nothing
    // else: its hashes are judged below, against the transactions the device builds from that context, and against
    // no hash of a payment or a claim. The policy decides everything else about it first.
    const renewal = request.method === 'signFrost' && envelope.context !== undefined;
    const decision = decideSignRequest(
      { job: request.job, jobRef: request.jobRef, signer: request.signer, method: request.method, args, renewal },
      {
        receives: this.receives,
        sends: this.boundSends,
        confirmedSend: (sendId) => this.boundSends.get(sendId)?.confirmed === true,
        claims: this.claims,
        sighashes: {
          allows: (job, jobRef, jobs) =>
            renewal || this.sighashes.allows(job, jobRef, jobs) || this.packageSighashes.allows(job, jobRef, jobs),
        },
        heldLeaves: this.held,
        network: this.network,
        // A login challenge is signed only for the identity of this signer, at the time of this device.
        identityPublicKey: signer.identityPublicKey,
        now: this.now(),
        lightningAddress,
      },
    );
    // Held back while this device is still creating the request the job names: not decided yet.
    if (!decision.allow && decision.reason === 'unbound-job' && this.creating > 0) return SPARK_DEFER_MS;
    // Claim signature rule, one open claim per transfer: a `prepareClaim` for a transfer closes the claim that was
    // open for it as soon as the request is decided, whatever the decision and whatever the signer then answers. The
    // older message belongs to an attempt the sync service has given up; it is never signed after a newer request.
    if (request.method === 'prepareClaim') this.claims.withdraw((args as unknown[])[0]);
    if (!decision.allow) {
      await this.answer(request, { refuse: decision.code }, guard);
      return 0;
    }
    // The signer gets at most the time that is left to answer this request, less a margin for the answer to travel:
    // the device answers or refuses before wallet-api gives the request up. A request without that time (or without
    // a readable expiry) is refused unsigned.
    const budget = Math.min(
      SPARK_SIGNER_CALL_TIMEOUT_MS,
      Date.parse(request.expiresAt) - this.now() - SPARK_SIGN_ANSWER_MARGIN_MS,
    );
    if (!(budget > 0)) {
      await this.answer(request, { refuse: 'invalid-request' }, guard);
      return 0;
    }
    // A preparation of a receive counts from here, before the signer is asked, whatever it then answers: the policy
    // allowed it, so the receive is one the user started and this session still knows.
    if (request.method === 'prepareLightningReceive') {
      (this.receives.get(request.jobRef as string) as BoundReceive).preparations++;
    }
    // The hashes `signFrost` may sign for the leaves of this request: the device builds them now, from the sign
    // context of the request, and refuses a request it cannot build them for.
    let expected: SparkExpectedSighash[] = [];
    /** The hashes of a renewal this request signs: built and compared here, and counted. */
    let renewed: string[] = [];
    try {
      if (renewal) renewed = await this.renewalHashes(request, args as unknown[], envelope.context, signer, budget);
      else expected = await this.requestRefunds(request, args as unknown[], envelope.context, signer, budget);
    } catch (error) {
      if (codeOf(error) === 'spark-signer-closed') throw error;
      await this.answer(request, { refuse: 'policy' }, guard);
      return 0;
    }
    // A send the user cancelled before their yes gets nothing signed: not even the renewal of a leaf its job may have
    // otherwise. Checked here, after the last await before the signer is called.
    if (renewal && this.closingSend(request.job, request.jobRef)) {
      await this.answer(request, { refuse: 'policy' }, guard);
      return 0;
    }
    let answer: unknown;
    let result: unknown;
    try {
      // Claim signature rule: the policy allowed this `signMessage` because it is an open claim of this job. The
      // claim is used up before the signer is called, so it is signed at most once, whatever happens next.
      if (request.method === 'signMessage') {
        this.claims.use(request.job, request.jobRef, sparkProofBytes((args as unknown[])[0]) as Uint8Array);
      }
      // FROST rule: the hashes of these jobs are used up before the signer is called. Each is signed once.
      if (request.method === 'signFrost' && !renewal) {
        const jobs = (args as unknown[])[0] as unknown[];
        this.sighashes.use(request.job, request.jobRef, jobs);
        this.packageSighashes.use(request.job, request.jobRef, jobs);
      }
      // Renewal rule: the hashes of a renewal are counted before the signer is called, whatever it then answers.
      for (const hash of renewed) {
        rememberUpTo(this.renewed, hash, (this.renewed.get(hash) ?? 0) + 1, SPARK_MAX_RENEWED_SIGHASHES);
      }
      result = await signer.call(request.signer as SparkSignerKind, request.method, args as unknown[], budget);
      if (signer.closed) throw new WalletError('spark-signer-closed', 'The Spark signer was closed meanwhile');
      // A `prepareClaim` this device answered opens one claim: the payload built from the request and this answer.
      if (request.method === 'prepareClaim') {
        this.claims.prepared(request.job, request.jobRef, (args as unknown[])[0], result);
      }
      // A `prepareClaim` or `prepareTransfer` this device answered names the leaves of its job: the hashes the device
      // built for them are the only ones it signs FROST jobs for, in that job.
      this.sighashes.expect(request.job, request.jobRef, expected);
      // And it tells the device which leaves the wallet holds: those a claim brought, less those of a transfer of a
      // confirmed send (a leaf swap) it signed.
      // The payment hash of a Lightning receive is made here, by this signer: the invoice of that receive is shown
      // only with one of these hashes.
      if (request.method === 'prepareLightningReceive') {
        const paymentHash = byteArrayHex((result as { paymentHash?: unknown } | null)?.paymentHash);
        if (paymentHash !== undefined) this.receives.get(request.jobRef as string)?.paymentHashes.push(paymentHash);
      }
      if (request.method === 'prepareClaim') this.held.claimed((args as unknown[])[0]);
      if (request.method === 'prepareTransfer') this.held.givenAway((args as unknown[])[0]);
      answer = encodeSparkJson(result);
    } catch (error) {
      // Closed by `disconnect` or a pause meanwhile: the loop ends or pauses, nothing is answered.
      if (codeOf(error) === 'spark-signer-closed') throw error;
      // The signer failed or did not answer in time (`spark-signer-timeout`): refused. A result that still arrives
      // after the timeout is dropped by the signer and never sent.
      await this.answer(request, { refuse: 'invalid-request' }, guard);
      return 0;
    }
    try {
      await this.answer(request, { answer }, guard);
    } catch (error) {
      if (!isSparkAnswerTooLarge(error)) throw error;
      // 413: wallet-api took nothing and the same answer will never fit. It is posted exactly once: the request is
      // refused instead, with the code wallet-api reads (`answer-too-large`: it ends a send as failed with that code
      // and reports a claim as `claim-answer-too-large` in the wallet state), so the job that waits for it ends now
      // and not at its expiry, and what the answer would have allowed (the signature of a claim) is taken back.
      remember(this.tooLarge, request.id, true);
      if (request.method === 'prepareClaim') this.claims.withdraw((args as unknown[])[0]);
      this.sighashes.withdraw(request.job, request.jobRef, expected);
      await this.answer(request, { refuse: 'answer-too-large' }, guard);
    }
    return 0;
  }

  /**
   * Posts the answer or the refusal of `request`. With `guard` (an answer beside the loop) it first checks what the loop
   * checks before each request: after `disconnect`, a new `connect` or a stop nothing is sent, since the request
   * belongs to the session of before; once the key ring is wiped (lock) the request is refused `locked` instead.
   */
  private async answer(
    request: WalletSparkSignRequest,
    answered: { answer: unknown } | { refuse: WalletSparkRefusalCode },
    guard?: SparkAnswerGuard,
  ): Promise<void> {
    if (guard && !guard.alive()) return;
    const result: typeof answered = guard?.keys.wiped ? { refuse: 'locked' } : answered;
    const { api, token } = this.options;
    try {
      if ('refuse' in result) await api.sparkRefuseSignRequest(request.id, { code: result.refuse }, token);
      else await api.sparkAnswerSignRequest(request.id, { answer: result.answer }, token);
    } catch (error) {
      if (!CLOSED_CODES.includes(codeOf(error) as string)) throw error;
    }
    if ('refuse' in result) this.tooLarge.delete(request.id);
    this.emitter.emit('signRequest', {
      id: request.id,
      job: request.job,
      method: request.method,
      ...('refuse' in result ? { outcome: 'refused', code: result.refuse } : { outcome: 'signed' }),
    } as SparkSignOutcome);
  }

  private async creatingRequest<T>(create: () => Promise<T>): Promise<T> {
    this.creating++;
    try {
      return await create();
    } finally {
      this.creating--;
    }
  }

  private requireRunning(): SparkDeviceSigner {
    if (this.current.status !== 'running' || !this.signer || this.signer.closed) {
      throw new WalletError('spark-session-not-running', 'The Spark session is not running');
    }
    return this.signer;
  }

  private async stop(generation: number, error: SparkDeviceStopReason): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.endSendWaits();
    await this.release();
    if (generation !== this.generation) return;
    this.setState({ status: 'stopped', attempt: 0, error });
  }

  /**
   * Throws `spark-session-not-running` unless the session still belongs to the key ring `keys` a call started with:
   * `disconnect` ran, or `connect` started it for another wallet. What the user started or confirmed for one wallet
   * is never bound to another.
   */
  private requireSameKeys(keys: KeyRing | undefined): void {
    if (this.keys !== keys) {
      throw new WalletError('spark-session-not-running', 'The Spark session was ended or started again meanwhile');
    }
  }

  /**
   * The session stopped, or another run starts: nothing more is prepared for a yes given in it, so no send waits for
   * it, and every running `send` call has lost its session ({@link SendCall.stopped}).
   */
  private endSendWaits(): void {
    this.sendStops++;
    for (const end of [...this.sendWaits]) end();
  }

  /**
   * Waits for the next status of a send with the long poll of `GET send/:id` (README "Waiting for the next status").
   * Its reads run beside the loop of the sign requests and hold nothing of it up.
   */
  private sendWait(
    id: string,
    deadline: number,
    retryLost: () => boolean,
    onStop?: (stop: () => void) => () => void,
  ): SparkSendWait {
    const { api, token } = this.options;
    return new SparkSendWait({
      read: async (query, signal) => api.sparkSend(id, token, query, signal),
      deadline,
      now: this.now,
      environment: this.environment,
      retryLost,
      onStop,
    });
  }

  /** Frees the signer and ends the session at wallet-api (best effort); also used when pausing. */
  private async release(): Promise<void> {
    const signer = this.signer;
    this.signer = undefined;
    signer?.close();
    // The claims prepared with this signer end with it, and so does everything the user started or confirmed with
    // it: the receives and the sends of this session. Nothing of them is bound to the signer that follows, which may
    // be the one of another key ring.
    this.forgetClaims();
    this.receives.clear();
    this.boundSends.clear();
    this.packageSighashes = new SparkSighashRule();
    this.renewed = new Map();
    if (this.sessionOpen) {
      this.sessionOpen = false;
      await this.options.api.sparkEndSession(this.options.token).catch(() => undefined);
    }
  }

  private sleep(ms = Infinity): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Only one sleep runs at a time: the loop sleeps in turn, and a new loop starts after `disconnect` woke the old.
      const done = () => {
        if (timer !== undefined) clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
      if (Number.isFinite(ms)) timer = setTimeout(done, ms);
      this.wake = done;
    });
  }

  private wakeUp(): void {
    this.wake?.();
  }

  private setState(next: SparkDeviceState): void {
    const same =
      next.status === this.current.status && next.attempt === this.current.attempt && next.error === this.current.error;
    if (same) return;
    this.current = next;
    this.emitter.emit('state', { ...next });
  }
}
