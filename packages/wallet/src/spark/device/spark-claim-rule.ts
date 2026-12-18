import { bytesToHex } from '../../util/bytes';
import { sparkClaimSigningPayload } from './spark-claim-payload';

/**
 * The rule for `signMessage` (owner decision of 2026-12-14): **the device signs only the claim message it built
 * itself, and rejects everything else.** The rule is described in the section "Claim signature rule" of
 * `packages/wallet/README.md`; its tests are `src/__tests__/spark/spark-claim-rule.test.ts` (the rule end to end) and
 * `src/__tests__/spark/spark-claim-payload.test.ts` (which requests and answers give a message at all).
 *
 * How it holds:
 *
 * 1. The device never signs a message because a sign request carries it. When it has answered a `prepareClaim`
 *    (whose operators and threshold the policy checked against the pinned ones, `checkSparkClaimRequest`), it builds
 *    the signing payload of that claim package itself (`sparkClaimSigningPayload`: from the request it answered and
 *    its own answer) and keeps it here as the open claim of that transfer, together with the job it was prepared in.
 * 2. A `signMessage` is signed only when its bytes are, byte for byte and in full length, the open claim of a
 *    transfer, and the request comes in the same job: `claim`, or the same `send` of this device.
 * 3. One open claim per transfer: a new `prepareClaim` for the same transfer replaces the open message, so the older
 *    one can no longer be signed. An open claim is used up before the signer is called, so it is signed at most once.
 * 4. Open claims live as long as the signer they were prepared with: the session starts with a new, empty
 *    `SparkClaimRule` whenever it opens or closes its signer or announces a session.
 */

/** The jobs in which a transfer to this wallet is claimed: `claim`, and a `send` (the end of its leaf swap). */
export const SPARK_CLAIM_JOBS: readonly string[] = ['claim', 'send'];

/**
 * Transfers with an open claim kept at a time; the one prepared longest ago is dropped first, and a dropped claim is
 * never signed. The proxy signer of wallet-api's sync service keeps the same number of prepared claims.
 */
export const SPARK_MAX_OPEN_CLAIMS = 16;

/** One job of the sync service: its kind and, for a send, the id of the send. */
function jobKey(job: string, jobRef: string | null): string {
  return JSON.stringify([job, jobRef]);
}

interface OpenClaim {
  /** The signing payload the device built, as lower-case hex. */
  message: string;
  /** The job it was prepared in. */
  job: string;
}

export class SparkClaimRule {
  /** The open claim of each transfer, by transfer id, in the order the claims were prepared last. */
  private readonly open = new Map<string, OpenClaim>();

  /**
   * The device answered a `prepareClaim` in `job`: `request` is the first argument of the call, `answer` what its
   * signer answered. Opens the claim of that transfer: the payload built from the two. A claim that was open for the
   * same transfer is replaced and can no longer be signed, whatever job it was prepared in. Nothing is opened in
   * another job than a claim job, or when request and answer are not a claim package the device can build the
   * payload of; an open claim of the transfer is closed then as well.
   */
  prepared(job: string, jobRef: string | null, request: unknown, answer: unknown): void {
    const transferId = (request as { transferId?: unknown } | null)?.transferId;
    if (typeof transferId === 'string') this.open.delete(transferId);
    if (!SPARK_CLAIM_JOBS.includes(job)) return;
    const payload = sparkClaimSigningPayload(request, answer);
    if (!payload) return;
    // The transfer id is a string here: the payload has none otherwise.
    this.open.set(transferId as string, { message: bytesToHex(payload), job: jobKey(job, jobRef) });
    if (this.open.size > SPARK_MAX_OPEN_CLAIMS) this.open.delete(this.open.keys().next().value as string);
  }

  /** The transfer whose open claim is exactly `message`, prepared in `job`; `undefined` when there is none. */
  private find(job: string, jobRef: string | null, message: Uint8Array): string | undefined {
    const hex = bytesToHex(message);
    const key = jobKey(job, jobRef);
    for (const [transferId, claim] of this.open) {
      if (claim.message === hex && claim.job === key) return transferId;
    }
    return undefined;
  }

  /**
   * Whether `message` may be signed in `job`: only when it is exactly the open claim of a transfer (every byte,
   * nothing more and nothing less) and `job` is the job that claim was prepared in.
   */
  allows(job: string, jobRef: string | null, message: Uint8Array): boolean {
    return this.find(job, jobRef, message) !== undefined;
  }

  /**
   * Uses the open claim of `message` in `job` up. The session calls it before the signer signs, so a claim is signed
   * at most once, also when the signer fails or its answer is lost: a new signature needs a new `prepareClaim`
   * answered by the device (which is what the SDK does when it tries a claim again).
   */
  use(job: string, jobRef: string | null, message: Uint8Array): void {
    const transferId = this.find(job, jobRef, message);
    if (transferId !== undefined) this.open.delete(transferId);
  }

  /** Takes back the open claim of a `prepareClaim` whose answer never reached wallet-api (it was too large). */
  withdraw(request: unknown): void {
    const transferId = (request as { transferId?: unknown } | null)?.transferId;
    if (typeof transferId === 'string') this.open.delete(transferId);
  }

  /** How many transfers have an open claim. */
  get size(): number {
    return this.open.size;
  }
}
