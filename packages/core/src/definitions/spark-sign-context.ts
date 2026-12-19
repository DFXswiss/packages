// What wallet-api's sync service hands a device together with a request to sign for Spark leaves, so that the device
// can rebuild the transactions it signs instead of signing a hash it is given. The device trusts none of it: it
// builds each refund transaction from these bytes and from data it checked itself, and signs only the hashes it
// computed. Data that is false gives a hash no output accepts.
//
// Where the context travels:
// - `request.context` of a sign request (`WalletSparkSignRequest.request` is `{ args, context }`) for the methods
//   `prepareTransfer` (purpose `swap`) and `prepareClaim` (purpose `claim`);
// - `signContext` of a send (`WalletSparkSend.signContext`) with the package the device signs itself (purpose `send`).
// A `signFrost` request carries none: the device signs a FROST job only when its hash is one it computed from the
// context of the `prepareTransfer`, `prepareClaim` or package of the same job.

/**
 * What the leaves are for:
 * - `send`: the leaves of the package of a send (`package.prepareTransfer.leaves`), which the user confirms;
 * - `swap`: the leaves a leaf swap with the service provider gives away (`prepareTransfer` as a sign request);
 * - `claim`: the leaves a claim brings to the wallet (`prepareClaim`).
 */
export type WalletSparkSignPurpose = 'send' | 'swap' | 'claim';

export const WALLET_SPARK_SIGN_PURPOSES: readonly WalletSparkSignPurpose[] = ['send', 'swap', 'claim'];

/** One leaf of a sign context. Source: the `TreeNode` of the leaf as the SDK holds it. */
export interface WalletSparkSignLeaf {
  /**
   * The id of the leaf, `TreeNode.id`: the id its signing key is derived from. It is `signingKey.derivedFrom.id` of
   * the leaf in a `prepareTransfer` request, `nodeId.id` in a `prepareClaim` request, and `derivation.leafId.id` of
   * its FROST jobs.
   */
  leafId: string;
  /** The node transaction of the leaf, `TreeNode.node_tx`: the raw transaction as lower-case hex. */
  nodeTx: string;
  /** The direct transaction of the leaf, `TreeNode.direct_tx`, as lower-case hex; absent for a leaf without one. */
  directTx?: string;
  /**
   * The sequence of input 0 of the leaf's refund transaction as it is before this request
   * (`TreeNode.refund_tx.input[0].sequence`), an unsigned 32-bit number: the timelock the new refunds count from.
   */
  refundSequence: number;
  /** The verifying key of the leaf, `TreeNode.verifying_public_key`: 33 bytes, compressed, as lower-case hex. */
  verifyingKey: string;
}

/** The context of one request: what its leaves are for, and one entry per leaf, each leaf once. */
export interface WalletSparkSignContext {
  purpose: WalletSparkSignPurpose;
  leaves: WalletSparkSignLeaf[];
}

/** Most leaves of one context: wallet-api asks a device to sign for at most 48 leaves at once. */
export const WALLET_SPARK_SIGN_MAX_LEAVES = 48;
/** Longest transaction of a context, in hex characters (4 KiB of bytes; a Spark transaction has some 200 bytes). */
export const WALLET_SPARK_SIGN_MAX_TX_HEX = 8192;
/** Longest leaf id, in characters (a UUID has 36). */
export const WALLET_SPARK_SIGN_MAX_ID_LENGTH = 128;

const HEX = /^(?:[0-9a-f]{2})+$/;
const PUBLIC_KEY = /^0[23][0-9a-f]{64}$/;
const CONTEXT_KEYS = ['leaves', 'purpose'];
const LEAF_KEYS = ['leafId', 'nodeTx', 'refundSequence', 'verifyingKey'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `value` has exactly the keys `required`, and besides them at most the keys `optional`. */
function hasKeys(value: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  const keys = Object.keys(value);
  return (
    required.every((key) => Object.prototype.hasOwnProperty.call(value, key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key))
  );
}

function isTxHex(value: unknown): value is string {
  return typeof value === 'string' && value.length <= WALLET_SPARK_SIGN_MAX_TX_HEX && HEX.test(value);
}

function decodeLeaf(value: unknown): WalletSparkSignLeaf | undefined {
  if (!isRecord(value) || !hasKeys(value, LEAF_KEYS, ['directTx'])) return undefined;
  const { leafId, nodeTx, directTx, refundSequence, verifyingKey } = value;
  if (typeof leafId !== 'string' || leafId.length === 0 || leafId.length > WALLET_SPARK_SIGN_MAX_ID_LENGTH) {
    return undefined;
  }
  if (!isTxHex(nodeTx)) return undefined;
  if (Object.prototype.hasOwnProperty.call(value, 'directTx') && !isTxHex(directTx)) return undefined;
  if (typeof refundSequence !== 'number' || !Number.isInteger(refundSequence)) return undefined;
  if (refundSequence < 0 || refundSequence > 0xffffffff) return undefined;
  if (typeof verifyingKey !== 'string' || !PUBLIC_KEY.test(verifyingKey)) return undefined;
  return { leafId, nodeTx, ...(isTxHex(directTx) ? { directTx } : {}), refundSequence, verifyingKey };
}

/**
 * Reads a sign context strictly, or answers `undefined`: an object with exactly `purpose` and `leaves`; a known
 * purpose; 1 to {@link WALLET_SPARK_SIGN_MAX_LEAVES} leaves, each an object with exactly the fields of
 * {@link WalletSparkSignLeaf} in their forms, and no leaf id twice. Nothing is corrected and nothing is ignored: an
 * unknown field, upper-case hex or a number as text make the whole context unreadable, and a device that cannot read
 * the context of a request does not sign for it. The answer is a copy that shares nothing with `value`.
 */
export function decodeWalletSparkSignContext(value: unknown): WalletSparkSignContext | undefined {
  if (!isRecord(value) || !hasKeys(value, CONTEXT_KEYS)) return undefined;
  const { purpose, leaves } = value;
  if (!(WALLET_SPARK_SIGN_PURPOSES as readonly unknown[]).includes(purpose)) return undefined;
  if (!Array.isArray(leaves) || leaves.length === 0 || leaves.length > WALLET_SPARK_SIGN_MAX_LEAVES) return undefined;
  const decoded: WalletSparkSignLeaf[] = [];
  for (const item of leaves as unknown[]) {
    const leaf = decodeLeaf(item);
    if (!leaf || decoded.some((other) => other.leafId === leaf.leafId)) return undefined;
    decoded.push(leaf);
  }
  return { purpose: purpose as WalletSparkSignPurpose, leaves: decoded };
}

// --- The renewal of a leaf ---------------------------------------------------------------------------------------
// Breez SDK Spark renews a leaf whose timelocks run low, or which came back from a failed Lightning payment
// (`crates/spark/src/services/timelock_manager.rs`, tag 0.28.3). A renewal makes no `prepareTransfer` and no
// `prepareClaim`: it is one `signFrost` call per leaf, over new node transactions and new refunds. So the context of
// a renewal travels on that `signFrost` sign request itself, as `request.context` next to `request.args`, with the
// purpose `renew`. It is the only context a `signFrost` request carries. The device rebuilds every transaction of the
// stated kind from these bytes, and signs only when each of them stays with the wallet's own key.

/**
 * The arm of the SDK's renewal (`RenewalArm::for_leaf`), by what it signs:
 * - `refund` (`RenewRefundTimelock`, the default): the node and direct node transaction again from the parent's
 *   output, one step of 100 blocks lower, and the three refunds on them at the initial timelock;
 * - `node` (`RenewNodeTimelock`; the node transaction's timelock is at most 100): a split node and its direct variant
 *   on the parent's output at timelock 0, the node and direct node transaction on the split node at the initial
 *   timelock, and the three refunds on them;
 * - `zero` (`RenewNodeZeroTimelock`; the node transaction's timelock is 0): a node and its direct variant on output 0
 *   of the leaf's own node transaction, and the cpfp and direct-from-cpfp refunds on them;
 * - `decrement` (`DecrementRefundTimelock`; a returned leaf whose refund timelock is above 300): the refunds the leaf
 *   has, on its unchanged node transactions, one step lower.
 */
export type WalletSparkRenewKind = 'refund' | 'node' | 'zero' | 'decrement';

export const WALLET_SPARK_RENEW_KINDS: readonly WalletSparkRenewKind[] = ['refund', 'node', 'zero', 'decrement'];

/** The kinds that build on the parent's node transaction (`RenewalArm::builds_on_parent`). */
export const WALLET_SPARK_RENEW_PARENT_KINDS: readonly WalletSparkRenewKind[] = ['refund', 'node'];

/**
 * One leaf of a renewal: the fields of {@link WalletSparkSignLeaf}, read from the `TreeNode` of the leaf as the SDK
 * holds it before the renewal, the kind of the renewal, and for the two kinds that build on it the parent's node
 * transaction.
 */
export interface WalletSparkRenewLeaf extends WalletSparkSignLeaf {
  /** The arm the SDK takes for this leaf (`RenewalArm::for_leaf`). */
  kind: WalletSparkRenewKind;
  /**
   * The node transaction of the leaf's parent (`TreeNode.node_tx` of the node `parent_node_id` names), raw, as
   * lower-case hex: the new node transaction spends its output 0. Present for the kinds `refund` and `node`, and for
   * no other.
   */
  parentNodeTx?: string;
}

/** The context of a `signFrost` sign request that renews leaves: one entry per leaf, each leaf once. */
export interface WalletSparkRenewContext {
  purpose: 'renew';
  leaves: WalletSparkRenewLeaf[];
}

function decodeRenewLeaf(value: unknown): WalletSparkRenewLeaf | undefined {
  if (!isRecord(value)) return undefined;
  const { kind, parentNodeTx, ...rest } = value;
  if (!Object.prototype.hasOwnProperty.call(value, 'kind')) return undefined;
  const known = WALLET_SPARK_RENEW_KINDS.find((item) => item === kind);
  if (known === undefined) return undefined;
  // The parent's node transaction comes with exactly the kinds that build on it.
  const hasParent = Object.prototype.hasOwnProperty.call(value, 'parentNodeTx');
  if (hasParent !== WALLET_SPARK_RENEW_PARENT_KINDS.includes(known)) return undefined;
  if (hasParent && !isTxHex(parentNodeTx)) return undefined;
  const leaf = decodeLeaf(rest);
  if (!leaf) return undefined;
  return { ...leaf, kind: known, ...(isTxHex(parentNodeTx) ? { parentNodeTx } : {}) };
}

/**
 * Reads the context of a renewal strictly, or answers `undefined`: an object with exactly `purpose` (`renew`) and
 * `leaves`; 1 to {@link WALLET_SPARK_SIGN_MAX_LEAVES} leaves, each an object with exactly the fields of
 * {@link WalletSparkRenewLeaf} in their forms (`parentNodeTx` for the kinds `refund` and `node` and for no other),
 * and no leaf id twice. As for {@link decodeWalletSparkSignContext}, nothing is corrected and nothing is ignored, and
 * the answer is a copy that shares nothing with `value`. A context of another purpose is no renewal context, and a
 * renewal context is no context of another purpose: each decoder answers `undefined` for the other's.
 */
export function decodeWalletSparkRenewContext(value: unknown): WalletSparkRenewContext | undefined {
  if (!isRecord(value) || !hasKeys(value, CONTEXT_KEYS)) return undefined;
  const { purpose, leaves } = value;
  if (purpose !== 'renew') return undefined;
  if (!Array.isArray(leaves) || leaves.length === 0 || leaves.length > WALLET_SPARK_SIGN_MAX_LEAVES) return undefined;
  const decoded: WalletSparkRenewLeaf[] = [];
  for (const item of leaves as unknown[]) {
    const leaf = decodeRenewLeaf(item);
    if (!leaf || decoded.some((other) => other.leafId === leaf.leafId)) return undefined;
    decoded.push(leaf);
  }
  return { purpose: 'renew', leaves: decoded };
}
