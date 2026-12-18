import type { WalletSparkRefusalCode } from '@dfx.swiss/core';
import { isDfxLoginText } from '../../signing/login-text-guard';
import { bytesToHex, isBytes } from '../../util/bytes';
import type { SdkFrostJob } from '../sdk-types';
import type { SparkNetwork } from '../../config/environment';
import { DEFAULT_SPARK_NETWORK, isSparkNetwork, SPARK_NETWORKS } from '../../config/spark-network';
import type { SparkOperatorSet } from '../../config/spark-network';
import { SPARK_CLAIM_JOBS } from './spark-claim-rule';
import { checkSparkClaimRequest, checkSparkOperatorRecipients } from './spark-operators';
import type { SparkOperatorMismatch } from './spark-operators';
import {
  checkLightningAddressRegister,
  isLnurlServerMessage,
  isSparkIdentityProofText,
  LightningAddressRegisterRefusal,
} from '../lightning-address';
import { BREEZ_SIGNER_METHODS, SPARK_SIGNER_METHODS } from './spark-device-signer';
import { containsSparkIdentityProofTitle, sparkProofBytes } from './spark-identity-proof';
import { sparkLoginChallengeRefusal } from './spark-login-challenge';
import type { SparkLoginChallengeRefusal } from './spark-login-challenge';

/**
 * Policy of the device signer (wallet-api docs/spark-spike.md, section 6.2): decides per sign request, before
 * anything is signed, whether the device answers it. Every sign request names the job of the sync service that caused
 * it; a request is signed only when its method is allowed for that job, and for the jobs `receive` and `send` only
 * when the job is a receive the user started, or a send the user confirmed, on this device (a renewal of a leaf, which
 * moves nothing, also in a send of this device the user has not confirmed yet).
 * The job `address` gets exactly one signature: the register message of this device's own Lightning
 * address (wallet-api docs/lightning-address.md, section 4).
 */

export type SparkSignJob = 'session' | 'claim' | 'receive' | 'send' | 'address';

export const SPARK_SIGN_JOBS: readonly SparkSignJob[] = ['session', 'claim', 'receive', 'send', 'address'];

/**
 * Derivation paths the Breez signer may use. It derives from the identity key itself, so the empty path `m` is the
 * identity key; it is never allowed. The list starts empty (in server mode the SDK makes no Breez signer call) and
 * grows only with a feature that brings its own rule, e.g. LNURL-auth (`m/138'/…`).
 */
export const BREEZ_PATH_ALLOW_LIST: readonly string[] = [];

/**
 * A receive the user started on this device; only its own kind of signature is given for it: the preimage shares of
 * a BOLT11 receive. A Spark-address receive needs no signature and gets none.
 */
export interface StartedReceive {
  method: 'bolt11' | 'sparkAddress';
  /**
   * How often the device's signer was asked for the preimage shares of this receive (`prepareLightningReceive`),
   * counted before each call; absent counts as none. See {@link SPARK_MAX_RECEIVE_PREPARATIONS}.
   */
  preparations?: number;
}

/**
 * Most `prepareLightningReceive` calls the device makes for one receive the user started. The SDK asks once per
 * receive; the two more cover a repeat of the sync service after an answer of the device did not reach it, or after
 * the signer did not answer in time. Each call makes a new preimage on the device, so without a bound one receive the
 * user started would get any number of them. A call is counted before the signer is asked, whatever it then answers.
 */
export const SPARK_MAX_RECEIVE_PREPARATIONS = 3;

/**
 * The Lightning-address row a sign request of the job `address` may be bound to: the `id` that
 * `GET /v1/wallet/spark/lightning-address` answered with `pending`, the address domain pinned for the environment and
 * the name this device derived itself from its identity key and that domain (`lightningAddressName`).
 */
export interface LightningAddressBinding {
  id: string;
  domain: string;
  name: string;
}

/**
 * The Lightning-address row a sign request of the job `address` may be bound to: the `id` that
 * `GET /v1/wallet/spark/lightning-address` answered with `pending`, the address domain pinned for the environment and
 * the name this device derived itself from its identity key and that domain (`lightningAddressName`).
 */
export interface LightningAddressBinding {
  id: string;
  domain: string;
  name: string;
}

export interface SparkSignContext {
  /** Receives the user started on this device, by id. */
  receives: ReadonlyMap<string, StartedReceive>;
  /**
   * Sends this device created or took up (ids; a `Set` or the keys of a `Map`): the `send` jobs it knows. Knowing a
   * send is not a confirmation: see {@link confirmedSend}.
   */
  sends: { has(id: string): boolean };
  /**
   * Whether the user has confirmed the send `sendId` on this device (the answer `true` of `confirm`, and the passkey
   * where it is required). Before that, and after a decline, a `send` job gets public keys only: no
   * `prepareTransfer`, `prepareClaim`, `signFrost`, `signLeafRefundSpend` or `signMessage`. Without this function no
   * send counts as confirmed.
   */
  confirmedSend?: (sendId: string) => boolean;
  /**
   * Spark network of the session (default mainnet): a leaf swap is signed only to the SSP pinned for this network
   * (`SPARK_NETWORKS`), so never to the SSP of the other one. An unknown network refuses every transfer.
   */
  network?: SparkNetwork;
  /** Another pinned identity of the Spark service provider than the one of {@link network}. */
  sspIdentityPublicKey?: string;
  /**
   * Another operator set than the one pinned for {@link network}: the operators of a local Spark network, which the
   * session accepts only in a local build on regtest (`checkSparkLocalOperators`).
   */
  operators?: SparkOperatorSet;
  /**
   * The open claims of this device (`SparkClaimRule`): the signing payloads it built itself from its own
   * `prepareClaim` answers and has not signed yet, each with the job it was prepared in. `signMessage` signs exactly
   * these, in that job, and nothing else; without it `signMessage` signs nothing.
   */
  claims?: { allows(job: string, jobRef: string | null, message: Uint8Array): boolean };
  /**
   * The hashes this device computed itself for the leaves of a job (`SparkSighashRule`): of the package of a
   * confirmed send, of a leaf swap and of a claim it answered. `signFrost` signs only jobs whose leaf, hash and
   * verifying key are one of them, in that job; without it `signFrost` signs nothing.
   */
  sighashes?: { allows(job: string, jobRef: string | null, jobs: readonly unknown[]): boolean };
  /**
   * The leaves the device knows the wallet to hold (`SparkHeldLeafRule`): `prepareClaim` is refused for a request
   * that names one of them. Without it no claim is refused for its leaves.
   */
  heldLeaves?: { allows(request: unknown): boolean };
  /**
   * The identity public key of this session's signer: 33 bytes, compressed, as hex. `signAuthenticationChallenge`
   * signs only a login challenge issued to exactly this key; without it, it signs nothing.
   */
  identityPublicKey?: string;
  /** The row of the job `address`; without it every request of that job is refused. */
  lightningAddress?: LightningAddressBinding;
  /**
   * The time of the device in milliseconds, by which the timestamp of a login challenge is judged
   * (`SPARK_LOGIN_CHALLENGE_MAX_SKEW_SECONDS`); without it `signAuthenticationChallenge` signs nothing.
   */
  now?: number;
}

/** A sign request with its arguments already decoded (`decodeSparkJson`). */
export interface DecodedSignRequest {
  job: string;
  jobRef: string | null;
  signer: string;
  method: string;
  args: unknown;
  /**
   * The request is a `signFrost` with a renewal context (README "Renewal rule"): the session judges its hashes by
   * the renewal rule, against transactions it builds itself that pay the wallet's own key. Such a request moves
   * nothing, so in a send of this device it is not held to the user's confirmation: SDK 0.28.3 renews the leaves it
   * selects while it prepares the package (`select_leaves_for_package`), before the user sees it.
   */
  renewal?: boolean;
}

/**
 * Why a request was refused, for tests and reports: `unbound-job` means a receive or send job this device does not
 * know (yet), the only refusal the session may hold back while it is creating a request.
 */
export type SparkRefusalReason =
  | 'invalid-signer'
  | 'invalid-args'
  | 'unknown-method'
  | 'unknown-job'
  | 'invalid-job-ref'
  | 'unbound-job'
  /** A request that signs, encrypts key shares or prepares a claim in a `send` job the user has not confirmed. */
  | 'unconfirmed-send'
  | 'method-not-allowed'
  | 'wrong-job'
  | 'wrong-receive'
  /** A `prepareLightningReceive` for a receive whose preimage shares were asked for as often as they may be. */
  | 'receive-prepared'
  | 'receiver-not-ssp'
  | 'breez-path'
  /** A FROST job asks for a version 2 adaptor signature; no flow of this stage makes one. */
  | 'adaptor-v2'
  /** A FROST job signs with another key than a leaf signing key (static deposit, HTLC preimage, identity, unknown). */
  | 'frost-derivation'
  /** A `signMessage` whose bytes are no claim signing payload this device built from an answer of its own. */
  | 'unknown-claim'
  /** The request names other operators than the pinned ones: another count, id, identifier or public key. */
  | 'operators'
  /** The request names another threshold than the pinned one. */
  | 'operator-threshold'
  /** A FROST job whose leaf, hash and verifying key are no hash the device computed itself in the same job. */
  | 'unexpected-sighash'
  /** A `prepareClaim` that names a leaf the device knows the wallet to hold. */
  | 'held-leaf'
  /** The bytes to sign contain the title of the identity proof. */
  | 'identity-proof'
  /** The bytes to sign are neither a `Uint8Array` nor an array of integers 0 to 255, so they cannot be checked. */
  | 'not-bytes'
  /**
   * A `signAuthenticationChallenge` whose bytes are no login challenge (`login-challenge`), one issued to another
   * identity key (`login-identity`), or one whose timestamp is not now (`login-stale`).
   */
  | SparkLoginChallengeRefusal
  | 'token-invoice'
  | 'breez-path'
  | 'unbound-address'
  | 'lnurl-message'
  | 'identity-proof'
  | 'login-text'
  | LightningAddressRegisterRefusal;

export type SparkSignDecision =
  | { allow: true }
  | { allow: false; code: WalletSparkRefusalCode; reason: SparkRefusalReason };

const ALLOW: SparkSignDecision = { allow: true };

function refuse(code: WalletSparkRefusalCode, reason: SparkRefusalReason): SparkSignDecision {
  return { allow: false, code, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isBytes(value);
}

function isByteArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => Number.isInteger(item) && item >= 0 && item <= 255);
}

function isNodeId(value: unknown): boolean {
  return isRecord(value) && typeof value.id === 'string';
}

/**
 * An `ExternalFrostJob` the SDK's signer can read: SDK 0.28.3 requires the flag `adaptorV2` and the key to sign with
 * (`derivation`, an object with a `type`) in every job and fails on a job without them, so such a job is refused
 * here before it reaches the signer.
 */
function isFrostJob(value: unknown): value is SdkFrostJob {
  return (
    isRecord(value) &&
    typeof value.adaptorV2 === 'boolean' &&
    isRecord(value.derivation) &&
    typeof value.derivation.type === 'string'
  );
}

/**
 * What a FROST job may be (deny by default; anything not needed is refused):
 *
 * - `adaptorV2` false. The proxy signer of wallet-api's sync service answers `supportsAdaptorV2()` with false, and
 *   the SDK sets the flag only for a signer that answers true (`services/swap.rs`), so no legitimate job carries it.
 * - The derivation `signingLeaf` with the id of a leaf. In the SDK source of 0.28.3 every FROST job a flow builds
 *   (deposit claim, transfer and claim, leaf swap, Lightning send and receive, renewal) signs with a leaf signing
 *   key. `staticDeposit` belongs to static deposits, which are never signed here; no flow builds a job with
 *   `htlcPreimage` or `identity`, and the SDK's own local signer refuses both. A derivation the client does not know
 *   is refused as well.
 */
function frostJobRefusal(job: SdkFrostJob): SparkRefusalReason | undefined {
  if (job.adaptorV2) return 'adaptor-v2';
  const derivation = job.derivation as Record<string, unknown>;
  if (derivation.type !== 'signingLeaf' || !isNodeId(derivation.leafId)) return 'frost-derivation';
  return undefined;
}

/** Methods that are never signed on the device (spike sections 3 and 6.2). */
const NEVER: readonly string[] = [
  'getStaticDepositPublicKey',
  'prepareStaticDeposit',
  'prepareStaticDepositClaim',
  'startStaticDepositRefund',
  'signStaticDepositRefund',
  'startWatchtowerExitRecovery',
  'signWatchtowerExitRecovery',
  'prepareTokenTransaction',
  // A BIP340 signature of the identity key over 32 bytes the request brings (`invoiceHash`): the operation of
  // `prepareTokenTransaction`. The device cannot tell the hash of a Spark invoice from the hash of a token
  // transaction or of a token allowance, and operators take such a signature as the owner's authorization of those.
  // No flow of this product needs it: a Spark-address receive answers the plain address, which is derived from the
  // identity public key without a signature (`receive_payment`, `ReceivePaymentMethod::SparkAddress`, SDK 0.28.3);
  // only a Spark invoice (`ReceivePaymentMethod::SparkInvoice`) is signed, and wallet-api creates none.
  'signSparkInvoice',
  // A full signature of a leaf key over 32 bytes the request brings. SDK 0.28.3 asks for it only for the fee ladder
  // of a refund (`sign_refund_ladder`), which it treats as optional; the device builds no ladder and signs none.
  'signLeafRefundSpend',
];

/** The methods that answer public keys: nothing is signed, encrypted or prepared by them. */
const PUBLIC_DATA: readonly string[] = ['getIdentityPublicKey', 'getPublicKeyForLeaf'];

/** The `userStatement` of a request object (the first argument). */
function userStatement(args: unknown[]): unknown {
  return isRecord(args[0]) ? args[0].userStatement : undefined;
}

/**
 * The Spark signer calls that sign bytes chosen by the caller with the identity key, ECDSA over SHA-256 of the bytes,
 * which is the scheme of the identity proof (SDK 0.28.3; the same list as the proxy signer of wallet-api's sync
 * service): the bytes of each, by its arguments.
 */
const IDENTITY_ECDSA_BYTES: Readonly<Partial<Record<string, (args: unknown[]) => unknown>>> = {
  signMessage: (args) => args[0],
  signAuthenticationChallenge: (args) => args[0],
  prepareStaticDepositClaim: userStatement,
  startStaticDepositRefund: userStatement,
  startWatchtowerExitRecovery: userStatement,
};

/** Argument shapes of the methods the policy can allow; anything else is `invalid-request`. */
const ARGS: Readonly<Record<string, (args: unknown[]) => boolean>> = {
  getIdentityPublicKey: (args) => args.length === 0,
  getPublicKeyForLeaf: (args) => args.length === 1 && isNodeId(args[0]),
  signAuthenticationChallenge: (args) => args.length === 1 && isBytes(args[0]),
  signFrost: (args) => args.length === 1 && Array.isArray(args[0]) && args[0].every(isFrostJob),
  prepareTransfer: (args) => args.length === 1 && isRecord(args[0]) && isByteArray(args[0].receiverPublicKey),
  prepareClaim: (args) => args.length === 1 && isRecord(args[0]),
  prepareLightningReceive: (args) => args.length === 1 && isRecord(args[0]),
};

/**
 * Checks the job and its reference: `receive`/`send` must name a request of this device, `address` the row answered
 * `pending` with its `id`, the others none.
 */
function bindJob(request: DecodedSignRequest, context: SparkSignContext): SparkSignDecision {
  if (!(SPARK_SIGN_JOBS as readonly string[]).includes(request.job)) return refuse('policy', 'unknown-job');
  const job = request.job as SparkSignJob;
  if (job === 'session' || job === 'claim') {
    return request.jobRef === null ? ALLOW : refuse('invalid-request', 'invalid-job-ref');
  }
  if (typeof request.jobRef !== 'string') return refuse('invalid-request', 'invalid-job-ref');
  if (job === 'address') {
    // Its own reason: the session holds back only `unbound-job`, for a receive or send it is still creating.
    return context.lightningAddress?.id === request.jobRef ? ALLOW : refuse('policy', 'unbound-address');
  }
  const bound = job === 'receive' ? context.receives.has(request.jobRef) : context.sends.has(request.jobRef);
  if (!bound) return refuse('policy', 'unbound-job');
  // A send is bound at the user's confirmation, not at its creation: until the user said yes, its job gets public
  // keys and the renewal of a leaf (which pays the wallet's own key only), and nothing else.
  const renewal = request.renewal === true && request.method === 'signFrost';
  if (
    job === 'send' &&
    !PUBLIC_DATA.includes(request.method) &&
    !renewal &&
    context.confirmedSend?.(request.jobRef) !== true
  ) {
    return refuse('policy', 'unconfirmed-send');
  }
  return ALLOW;
}

/** The bytes of `value` when it is a `Uint8Array` or an array of integers 0 to 255, else `undefined`. */
function bytesOf(value: unknown): Uint8Array | undefined {
  if (isBytes(value)) return value;
  return isByteArray(value) ? Uint8Array.from(value) : undefined;
}

/**
 * The calls that sign bytes the caller chooses with the identity key, ECDSA over SHA-256, the scheme of the LNURL
 * server and of wallet-api's identity proof (wallet-api docs/lightning-address.md, section 4): the bytes of each.
 */
const CALLER_BYTES: Readonly<Record<string, (args: unknown[]) => unknown>> = {
  signMessage: (args) => args[0],
  signAuthenticationChallenge: (args) => args[0],
  prepareStaticDepositClaim: userStatement,
  startStaticDepositRefund: userStatement,
  startWatchtowerExitRecovery: userStatement,
};

/**
 * Refuses, under every job, caller-chosen bytes that carry the identity proof's title or are a DFX login text, and,
 * on every such call but `signMessage`, bytes that are an LNURL server message in any form, the register included: a
 * compromised sync service could otherwise pass a `transfer-from` as a session challenge and get it signed.
 */
function refuseCallerBytes(method: string, args: unknown[]): SparkSignDecision {
  const bytes = bytesOf(CALLER_BYTES[method]?.(args));
  if (bytes === undefined) return ALLOW; // no caller bytes; the shape checks below refuse what is malformed
  /* istanbul ignore if -- `IDENTITY_ECDSA_BYTES` refuses the proof title before; kept for the job `address` */
  if (isSparkIdentityProofText(bytes)) return refuse('policy', 'identity-proof');
  if (isDfxLoginText(bytes)) return refuse('policy', 'login-text');
  if (method !== 'signMessage' && isLnurlServerMessage(bytes)) return refuse('policy', 'lnurl-message');
  return ALLOW;
}

/**
 * `signMessage` (section 4): signed only in the job `address`, bound to its row, and only for the exact register
 * message of the device's own name, domain and description with a fresh timestamp. Every other message is refused:
 * the other LNURL messages, their forms from before `v2`, a DFX login text, the proof title and any free text.
 */
function decideMessage(request: DecodedSignRequest, args: unknown[], context: SparkSignContext): SparkSignDecision {
  /* istanbul ignore if -- called only for the job `address`; every other `signMessage` meets the claim rule */
  if (request.job !== 'address') return refuse('policy', 'method-not-allowed');
  const bound = bindJob(request, context);
  if (!bound.allow) return bound;
  if (args.length !== 1 || bytesOf(args[0]) === undefined) return refuse('invalid-request', 'invalid-args');
  const binding = context.lightningAddress as LightningAddressBinding;
  const failed = checkLightningAddressRegister(bytesOf(args[0]) as Uint8Array, binding, context.now ?? Date.now());
  return failed ? refuse('policy', failed) : ALLOW;
}

function decideBreez(request: DecodedSignRequest, args: unknown[], context: SparkSignContext): SparkSignDecision {
  if (!(BREEZ_SIGNER_METHODS as readonly string[]).includes(request.method)) {
    return refuse('unknown-method', 'unknown-method');
  }
  const path = args[args.length - 1];
  if (typeof path !== 'string') return refuse('invalid-request', 'invalid-args');
  // `m` is the identity key; it stays refused even if the list ever named it.
  if (path === 'm' || !BREEZ_PATH_ALLOW_LIST.includes(path)) return refuse('policy', 'breez-path');
  return bindJob(request, context);
}

/**
 * Decides one sign request. A refusal never signs; the caller answers it with `POST sign-requests/:id/refusal` and
 * the returned code (`policy`, `unknown-method` or `invalid-request`).
 */
export function decideSignRequest(request: DecodedSignRequest, context: SparkSignContext): SparkSignDecision {
  if (!Array.isArray(request.args)) return refuse('invalid-request', 'invalid-args');
  const args = request.args as unknown[];
  const { method } = request;

  if (request.signer === 'breez') return decideBreez(request, args, context);
  if (request.signer !== 'spark') return refuse('invalid-request', 'invalid-signer');
  if (!(SPARK_SIGNER_METHODS as readonly string[]).includes(method)) {
    return refuse('unknown-method', 'unknown-method');
  }
  // Domain separation (spike 6.2 and 9): the five methods that sign given bytes with the identity key in the scheme of
  // the identity proof. Whatever else is decided about them, here or later, none ever signs bytes that contain the
  // proof title or that cannot be checked for it. The proof is signed only in the device's own flow
  // (`proveSparkIdentity`), which does not come through here.
  const signedBytes = IDENTITY_ECDSA_BYTES[method];
  if (signedBytes) {
    const bytes = sparkProofBytes(signedBytes(args));
    if (!bytes) return refuse('policy', 'not-bytes');
    if (containsSparkIdentityProofTitle(bytes)) return refuse('policy', 'identity-proof');
  }
  // The LNURL server messages, a DFX login text and the proof title on every call that signs bytes the
  // caller chose (wallet-api docs/lightning-address.md, section 4).
  const callerBytes = refuseCallerBytes(method, args);
  if (!callerBytes.allow) return callerBytes;
  if (NEVER.includes(method)) return refuse('policy', 'method-not-allowed');
  // The job `address` signs exactly the register message of the device's own Lightning address.
  if (method === 'signMessage' && request.job === 'address') return decideMessage(request, args, context);
  if (method === 'signMessage') {
    // The claim signature rule (README "Claim signature rule"): the device signs only the claim message it built
    // itself and rejects everything else. SDK 0.28.3 ends every claim with a signature over the signing payload of
    // the claim package. The device does not sign a message because it is given: it compares it, in full, with a
    // payload it built itself from a `prepareClaim` it answered (`context.claims`, a `SparkClaimRule`) and signs
    // only on equality, and only in the job that claim was prepared in: `claim`, or the same `send` of this device.
    // Every other message, and so every DFX login text, is refused. Refusal codes: `invalid-request` for a job
    // reference that does not fit the job or for more than one argument, `policy` for everything else.
    const claimJob = bindJob(request, context);
    if (!claimJob.allow) return claimJob;
    if (args.length !== 1) return refuse('invalid-request', 'invalid-args');
    if (!SPARK_CLAIM_JOBS.includes(request.job)) return refuse('policy', 'wrong-job');
    const message = sparkProofBytes(args[0]) as Uint8Array;
    return context.claims?.allows(request.job, request.jobRef, message) === true
      ? ALLOW
      : refuse('policy', 'unknown-claim');
  }

  const bound = bindJob(request, context);
  if (!bound.allow) return bound;
  if (!ARGS[method](args)) return refuse('invalid-request', 'invalid-args');
  const job = request.job as SparkSignJob;

  if (method === 'getIdentityPublicKey' || method === 'getPublicKeyForLeaf') return ALLOW; // public data
  // The job `address` signs nothing but its register message.
  if (job === 'address') return refuse('policy', 'wrong-job');

  switch (method) {
    case 'signAuthenticationChallenge': {
      // The login challenge rule (README "Login challenge rule"): the call signs the bytes it is given with the
      // identity key, so the device signs only a login challenge of an operator or of the SSP in its one encoding,
      // issued to the identity key of this session, with a timestamp of now. Every other byte string is refused.
      if (job !== 'session') return refuse('policy', 'wrong-job');
      const reason = sparkLoginChallengeRefusal(args[0] as Uint8Array, context.identityPublicKey, context.now);
      return reason ? refuse('policy', reason) : ALLOW;
    }
    case 'prepareClaim': {
      // `claim`, and a `send` of this device, whose leaf swap with the SSP ends with the claim of the leaves that
      // come back (wallet-api, sync service, `transferPackage`). A claim only ever brings leaves under the wallet's
      // own keys. The request must have the shape of the SDK's and name exactly the pinned operators and threshold:
      // the signer encrypts the key shares to the keys the request names (`checkSparkClaimRequest`).
      if (!SPARK_CLAIM_JOBS.includes(job)) return refuse('policy', 'wrong-job');
      const pinned = pinnedOperators(context, (operators) => checkSparkClaimRequest(args[0], operators));
      if (!pinned.allow) return pinned;
      // The held leaf rule (README "Held leaf rule"): no claim for a leaf the device knows the wallet to hold. The
      // signer would hand out shares of "the key in the request minus the key the leaf is held under".
      return context.heldLeaves?.allows(args[0]) === false ? refuse('policy', 'held-leaf') : ALLOW;
    }
    case 'prepareLightningReceive': {
      const decision = receiveOf(request, context, 'bolt11');
      if (!decision.allow) return decision;
      // A bounded number of preimages per receive the user started.
      const receive = context.receives.get(request.jobRef as string) as StartedReceive;
      if ((receive.preparations ?? 0) >= SPARK_MAX_RECEIVE_PREPARATIONS) return refuse('policy', 'receive-prepared');
      // The shares of the preimage go to the pinned operators only.
      return pinnedOperators(context, (pinned) => checkSparkOperatorRecipients(args[0], pinned));
    }
    case 'prepareTransfer': {
      // Only a leaf swap with the pinned SSP, and only inside a send the user confirmed (`bindJob`); a transfer to
      // anyone else is signed only as a confirmed package (6.1). No other job moves leaves away.
      if (job !== 'send') return refuse('policy', 'wrong-job');
      const receiver = bytesToHex(Uint8Array.from((args[0] as { receiverPublicKey: number[] }).receiverPublicKey));
      const network = context.network ?? DEFAULT_SPARK_NETWORK;
      const pinned = isSparkNetwork(network) ? SPARK_NETWORKS[network].sspIdentityPublicKey : undefined;
      const ssp = (context.sspIdentityPublicKey ?? pinned)?.toLowerCase();
      if (receiver !== ssp) return refuse('policy', 'receiver-not-ssp');
      // The shares of the leaf key tweaks go to the pinned operators only.
      return pinnedOperators(context, (pinned) => checkSparkOperatorRecipients(args[0], pinned));
    }
    default: {
      // signFrost. The FROST rule (README "FROST rule"): never in the job `session`, only what a flow of this stage
      // needs, and only for a hash the device computed itself in this very job.
      if (job === 'session') return refuse('policy', 'wrong-job');
      const jobs = args[0] as SdkFrostJob[];
      const reason = jobs.map(frostJobRefusal).find((found) => found !== undefined);
      if (reason) return refuse('policy', reason);
      return context.sighashes?.allows(request.job, request.jobRef, jobs) === true
        ? ALLOW
        : refuse('policy', 'unexpected-sighash');
    }
  }
}

/**
 * Decides a request that names operators (`prepareClaim`, `prepareTransfer`, `prepareLightningReceive`) by `check`
 * against the operators it must name: those wallet-api named for a local network (`context.operators`, accepted by
 * the session only in a local build on regtest), else the pinned ones of the session's network. An unknown network
 * has none, and every such request is refused.
 */
function pinnedOperators(
  context: SparkSignContext,
  check: (pinned: SparkOperatorSet) => SparkOperatorMismatch | undefined,
): SparkSignDecision {
  const network = context.network ?? DEFAULT_SPARK_NETWORK;
  const pinned = context.operators ?? (isSparkNetwork(network) ? SPARK_NETWORKS[network].operators : undefined);
  if (!pinned) return refuse('policy', 'operators');
  const mismatch = check(pinned);
  if (mismatch === undefined) return ALLOW;
  if (mismatch === 'malformed') return refuse('invalid-request', 'invalid-args');
  return refuse('policy', mismatch === 'threshold' ? 'operator-threshold' : 'operators');
}

function receiveOf(
  request: DecodedSignRequest,
  context: SparkSignContext,
  method: StartedReceive['method'],
): SparkSignDecision {
  if (request.job !== 'receive') return refuse('policy', 'wrong-job');
  const receive = context.receives.get(request.jobRef as string) as StartedReceive;
  return receive.method === method ? ALLOW : refuse('policy', 'wrong-receive');
}
