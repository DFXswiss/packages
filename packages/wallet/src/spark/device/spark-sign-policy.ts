import type { WalletSparkRefusalCode } from '@dfx.swiss/core';
import { isDfxLoginText } from '../../signing/login-text-guard';
import { bytesToHex, isBytes } from '../../util/bytes';
import {
  checkLightningAddressRegister,
  isLnurlServerMessage,
  isSparkIdentityProofText,
  LightningAddressRegisterRefusal,
} from '../lightning-address';
import { BREEZ_SIGNER_METHODS, SPARK_SIGNER_METHODS } from './spark-device-signer';
import { SPARK_SSP_IDENTITY_PUBLIC_KEY } from './spark-ssp';

/**
 * Policy of the device signer (wallet-api docs/spark-spike.md, section 6.2): decides per sign request, before
 * anything is signed, whether the device answers it. Every sign request names the job of the sync service that caused
 * it; a request is signed only when its method is allowed for that job, and for the jobs `receive` and `send` only
 * when the job is a receive the user started, or a send the user confirmed, on this device. The job `address` gets
 * exactly one signature: the register message of this device's own Lightning address (wallet-api
 * docs/lightning-address.md, section 4).
 */

export type SparkSignJob = 'session' | 'claim' | 'receive' | 'send' | 'address';

export const SPARK_SIGN_JOBS: readonly SparkSignJob[] = ['session', 'claim', 'receive', 'send', 'address'];

/**
 * Derivation paths the Breez signer may use. It derives from the identity key itself, so the empty path `m` is the
 * identity key; it is never allowed. The list starts empty (in server mode the SDK makes no Breez signer call) and
 * grows only with a feature that brings its own rule, e.g. LNURL-auth (`m/138'/…`).
 */
export const BREEZ_PATH_ALLOW_LIST: readonly string[] = [];

/** A receive the user started on this device; only its own kind of signature is given for it. */
export interface StartedReceive {
  method: 'bolt11' | 'sparkAddress';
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
  /** Sends the user confirmed on this device (ids; a `Set` or the keys of a `Map`). */
  sends: { has(id: string): boolean };
  /** Pinned identity of the Spark service provider; default {@link SPARK_SSP_IDENTITY_PUBLIC_KEY}. */
  sspIdentityPublicKey?: string;
  /** The row of the job `address`; without it every request of that job is refused. */
  lightningAddress?: LightningAddressBinding;
  /** The device clock in milliseconds, for the timestamp of a register message; default `Date.now()`. */
  now?: number;
}

/** A sign request with its arguments already decoded (`decodeSparkJson`). */
export interface DecodedSignRequest {
  job: string;
  jobRef: string | null;
  signer: string;
  method: string;
  args: unknown;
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
  | 'method-not-allowed'
  | 'wrong-job'
  | 'wrong-receive'
  | 'receiver-not-ssp'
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
];

/** Argument shapes of the methods the policy can allow; anything else is `invalid-request`. */
const ARGS: Readonly<Record<string, (args: unknown[]) => boolean>> = {
  getIdentityPublicKey: (args) => args.length === 0,
  getPublicKeyForLeaf: (args) => args.length === 1 && isNodeId(args[0]),
  signAuthenticationChallenge: (args) => args.length === 1 && isBytes(args[0]),
  signLeafRefundSpend: (args) => args.length === 2 && isNodeId(args[0]) && isBytes(args[1]),
  signFrost: (args) => args.length === 1 && Array.isArray(args[0]) && args[0].every(isRecord),
  prepareTransfer: (args) => args.length === 1 && isRecord(args[0]) && isByteArray(args[0].receiverPublicKey),
  prepareClaim: (args) => args.length === 1 && isRecord(args[0]),
  prepareLightningReceive: (args) => args.length === 1 && isRecord(args[0]),
  signSparkInvoice: (args) => args.length === 1 && isRecord(args[0]) && typeof args[0].kind === 'string',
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
  return bound ? ALLOW : refuse('policy', 'unbound-job');
}

/** The bytes of `value` when it is a `Uint8Array` or an array of integers 0 to 255, else `undefined`. */
function bytesOf(value: unknown): Uint8Array | undefined {
  if (isBytes(value)) return value;
  return isByteArray(value) ? Uint8Array.from(value) : undefined;
}

/** The `userStatement` of a request object (the first argument). */
const userStatement = (args: unknown[]) => (isRecord(args[0]) ? args[0].userStatement : undefined);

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
  const callerBytes = refuseCallerBytes(method, args);
  if (!callerBytes.allow) return callerBytes;
  if (NEVER.includes(method)) return refuse('policy', 'method-not-allowed');
  // Only one known message format may be signed (spike 6.2): the register message of the job `address`.
  if (method === 'signMessage') return decideMessage(request, args, context);

  const bound = bindJob(request, context);
  if (!bound.allow) return bound;
  if (!ARGS[method](args)) return refuse('invalid-request', 'invalid-args');
  const job = request.job as SparkSignJob;

  if (method === 'getIdentityPublicKey' || method === 'getPublicKeyForLeaf') return ALLOW; // public data
  // The job `address` signs nothing but its register message.
  if (job === 'address') return refuse('policy', 'wrong-job');

  switch (method) {
    case 'signAuthenticationChallenge':
      return job === 'session' ? ALLOW : refuse('policy', 'wrong-job');
    case 'prepareClaim':
      return job === 'claim' ? ALLOW : refuse('policy', 'wrong-job');
    case 'prepareLightningReceive':
      return receiveOf(request, context, 'bolt11');
    case 'signSparkInvoice': {
      const decision = receiveOf(request, context, 'sparkAddress');
      if (!decision.allow) return decision;
      return (args[0] as { kind: string }).kind === 'sats' ? ALLOW : refuse('policy', 'token-invoice');
    }
    case 'prepareTransfer': {
      // Only a leaf swap with the pinned SSP; a transfer to anyone else is signed only as a confirmed package (6.1).
      const receiver = bytesToHex(Uint8Array.from((args[0] as { receiverPublicKey: number[] }).receiverPublicKey));
      const ssp = (context.sspIdentityPublicKey ?? SPARK_SSP_IDENTITY_PUBLIC_KEY).toLowerCase();
      return receiver === ssp ? ALLOW : refuse('policy', 'receiver-not-ssp');
    }
    default:
      // signFrost and signLeafRefundSpend: inside one of the bound jobs above (spike 6.2).
      return ALLOW;
  }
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
