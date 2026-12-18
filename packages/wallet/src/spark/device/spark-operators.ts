import type { SparkOperatorSet } from '../../config/spark-network';
import { bytesToHex, isBytes } from '../../util/bytes';

/**
 * The operators a device lets its signer encrypt key shares to.
 *
 * Three calls of the SDK's signer take `operatorRecipients` (`{ id, identifier, publicKey }` per operator) and a
 * `threshold` from their request: `prepareClaim`, `prepareTransfer` and `prepareLightningReceive`. The signer of
 * Breez SDK Spark 0.28.3 splits a secret with that threshold (the key tweak of each leaf, or the preimage of a
 * Lightning receive) and encrypts one share to each `publicKey` it is given (ECIES). It checks none of it: any keys,
 * any number of recipients and any threshold are answered (`spark-real-sdk.test.ts` shows it with the real signer: a
 * key the test made up decrypts the package). In the SDK these values come from its own configuration; on the device
 * they arrive in a sign request, from the server. A request with other keys would hand the shares to whoever holds
 * those keys, and a threshold of 1 would make a single share enough.
 *
 * So the device answers such a call only when its recipients and its threshold are exactly the pinned operator set
 * of the session's network ({@link SPARK_NETWORKS}), or, in a local build on regtest only, the set wallet-api names
 * for its local network (`checkSparkLocalOperators`).
 */

/** Why a request does not name the pinned operators; `undefined` from the checks below means it does. */
export type SparkOperatorMismatch =
  /** Not the shape of the SDK's request: no recipient list, a recipient without identifier or key, no bytes. */
  | 'malformed'
  /** A threshold other than the pinned one. */
  | 'threshold'
  /** Another number of recipients, an unknown, missing or repeated operator, another id or another public key. */
  | 'operators';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isBytes(value);
}

/** Lower-case hex of an SDK byte field (a `Uint8Array` or an array of integers 0 to 255); `undefined` otherwise. */
function hexOf(value: unknown): string | undefined {
  if (isBytes(value)) return bytesToHex(value);
  if (Array.isArray(value) && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    return bytesToHex(Uint8Array.from(value as number[]));
  }
  return undefined;
}

/**
 * Checks `operatorRecipients` and `threshold` of a signer request against `pinned`: the threshold is the pinned one,
 * and the recipients are exactly the pinned operators, each once, each with its pinned id, identifier and public
 * key, in any order. Returns what differs, or `undefined` when nothing does.
 */
export function checkSparkOperatorRecipients(
  request: unknown,
  pinned: SparkOperatorSet,
): SparkOperatorMismatch | undefined {
  if (!isRecord(request) || !Array.isArray(request.operatorRecipients)) return 'malformed';
  const recipients: { id: unknown; identifier: string; publicKey: string }[] = [];
  for (const recipient of request.operatorRecipients as unknown[]) {
    if (!isRecord(recipient) || !isRecord(recipient.identifier)) return 'malformed';
    const identifier = hexOf(recipient.identifier.bytes);
    const publicKey = hexOf(recipient.publicKey);
    if (identifier === undefined || publicKey === undefined) return 'malformed';
    recipients.push({ id: recipient.id, identifier, publicKey });
  }
  if (request.threshold !== pinned.threshold) return 'threshold';
  if (recipients.length !== pinned.operators.length) return 'operators';
  // The pinned identifiers differ from each other, so with the pinned number of recipients "every pinned operator is
  // named" means that each is named exactly once and that no other recipient is.
  for (const operator of pinned.operators) {
    const named = recipients.find((recipient) => recipient.identifier === operator.identifier);
    if (named?.id !== operator.id || named.publicKey !== operator.identityPublicKey) return 'operators';
  }
  return undefined;
}

const TRANSFER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Checks the first argument of a `prepareClaim` call (`ExternalPrepareClaimRequest` of SDK 0.28.3) before the signer
 * sees it: its shape (a transfer id in the form of a lower-case UUID, the sender's identity key as bytes, at least
 * one leaf with its node id, sender signature and key ciphertext as bytes) and its operators
 * ({@link checkSparkOperatorRecipients}).
 *
 * What it does not and cannot check is the transfer id and the leaves themselves: which transfer is claimed is the
 * server's word. The device knows no transfer before it is asked to claim it (it talks to no operator), so it cannot
 * tell a real transfer id from another one. What a wrong id can do is bounded by the rest: a leaf key is usable only
 * if its ciphertext was encrypted to this wallet's identity key, and the shares of its tweak go to the pinned
 * operators only.
 */
export function checkSparkClaimRequest(request: unknown, pinned: SparkOperatorSet): SparkOperatorMismatch | undefined {
  if (!isRecord(request)) return 'malformed';
  if (typeof request.transferId !== 'string' || !TRANSFER_ID.test(request.transferId)) return 'malformed';
  if (hexOf(request.senderIdentityPublicKey) === undefined) return 'malformed';
  if (!Array.isArray(request.leaves) || request.leaves.length === 0) return 'malformed';
  for (const leaf of request.leaves as unknown[]) {
    if (!isRecord(leaf) || !isRecord(leaf.nodeId) || typeof leaf.nodeId.id !== 'string') return 'malformed';
    if (hexOf(leaf.senderSignature) === undefined || hexOf(leaf.leafKeyCiphertext) === undefined) return 'malformed';
  }
  return checkSparkOperatorRecipients(request, pinned);
}
