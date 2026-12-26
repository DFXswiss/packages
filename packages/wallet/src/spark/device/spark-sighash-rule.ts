import { decodeWalletSparkSignContext } from '@dfx.swiss/core';
import type { WalletSparkSignLeaf, WalletSparkSignPurpose } from '@dfx.swiss/core';
import { bytesToHex, hexToBytes, isBytes } from '../../util/bytes';
import { WalletError } from '../../util/errors';
import {
  buildSparkRefunds,
  parseSparkTx,
  sparkClaimSequences,
  sparkDirectValue,
  sparkKeyScript,
  sparkPrevout,
  sparkTransferSequences,
} from './spark-refund-tx';

/**
 * The rule for `signFrost` (deny by default): **the device gives a FROST share only for a hash it computed itself in
 * the same job.** The rule is described in the section "FROST rule" of `packages/wallet/README.md`; its tests are
 * `src/__tests__/spark/spark-sighash-rule.test.ts`.
 *
 * A FROST job carries 32 bytes to sign and no transaction. The device does not sign them because a request names
 * them. For every leaf a job is about, it builds the refund transactions itself (`spark-refund-tx.ts`), from the
 * bytes of the leaf's node transaction and from data it checked itself, and keeps their hashes as the expected set
 * of that job ({@link sparkExpectedSighashes}, {@link SparkSighashRule}):
 *
 * - the package of a send the user confirmed: refunds that pay the identity key inside the confirmed Spark address,
 *   or, for a Lightning payment, the HTLC of the payment hash decoded on the device from the confirmed invoice;
 * - a leaf swap inside a confirmed send: refunds that pay the pinned service provider;
 * - a claim: refunds that pay the wallet's own key of each leaf.
 *
 * `signFrost` answers a job only when its leaf, its hash and its verifying key are one entry of that set, and uses
 * the entry up: each hash is signed once.
 */

/** One hash the device may sign in a job: built by the device for the leaf `leafId`. */
export interface SparkExpectedSighash {
  /** The leaf whose key signs: `derivation.leafId.id` of the FROST job. */
  leafId: string;
  /** The hash of the refund the device built, 32 bytes as lower-case hex. */
  sighash: string;
  /** The verifying key of the leaf, whose script the refund spends: 33 bytes as lower-case hex. */
  verifyingKey: string;
  /** Whether the share may be one with an adaptor: only the cpfp refund of a leaf swap. */
  adaptor: boolean;
}

/** What is wrong with the leaves of a request; see {@link SparkSighashError}. */
export type SparkSighashMismatch =
  /** The request has no sign context the device can read. */
  | 'context'
  /** The context is one for another purpose than the request. */
  | 'purpose'
  /** The context does not name exactly the leaves of the request, each once. */
  | 'leaves'
  /**
   * A leaf of a transfer is not held under the key derived from its own node id (`nodeId` and
   * `signingKey.derivedFrom` differ): the key tweak would give away another leaf than the one the device checked.
   */
  | 'leaf-key'
  /** A node or direct transaction is no transaction of a leaf: unreadable, or not exactly one input. */
  | 'transaction'
  /** A node or direct transaction does not pay the script of the leaf's verifying key. */
  | 'leaf-script'
  /**
   * The direct transaction is not the twin of the node transaction: it spends another outpoint, or pays another value
   * than the node transaction's less the fee ({@link checkSparkDirectTx}).
   */
  | 'direct-tx'
  /** The timelock of a leaf's refund leaves no room for the next refund. */
  | 'sequence'
  /** The values of the leaves are not the amount and fee the user confirmed. */
  | 'value'
  /** A leaf swap gives away a leaf it does not need: without it the leaves still reach the confirmed total. */
  | 'swap-not-minimal'
  /** A leaf swap gives away more than {@link SPARK_SWAP_MAX_SATS}. */
  | 'swap-cap'
  /** A second leaf swap for one confirmation of the user. */
  | 'swap-used'
  /** A leaf swap in a send whose confirmation named none: the user confirmed a package, not a swap. */
  | 'swap-unconfirmed'
  /** A leaf swap gives away another value than the one the user was shown and confirmed. */
  | 'swap-value'
  /** A renewal in a job that renews no leaf: only a sync (`claim`) and a send of this device do. */
  | 'renew-job'
  /** The device's signer answered no public key for the leaf of a renewal: there is no own key its refunds could pay. */
  | 'renew-own-key'
  /** The leaf's node transaction does not spend output 0 of the parent node transaction the renewal builds on. */
  | 'renew-parent'
  /** The parent's output is not worth what the leaf's node transaction pays: the renewed leaf would change its value. */
  | 'renew-value'
  /** The kind of the renewal is not the one the SDK takes for the timelocks of this leaf. */
  | 'renew-kind'
  /** A FROST job of a renewal is no hash of a transaction the device built for that renewal. */
  | 'renew-hash'
  /** A hash of a renewal the device's signer has signed as often as it may (`SPARK_RENEWAL_MAX_SIGNATURES`). */
  | 'renew-replay';

/** The device cannot rebuild what it is asked to sign for; nothing was signed. */
export class SparkSighashError extends WalletError {
  constructor(readonly mismatch: SparkSighashMismatch) {
    super('spark-sighash-mismatch', `The device cannot rebuild what it is asked to sign (${mismatch})`);
  }
}

/**
 * Most a leaf swap with the service provider may give away per confirmed send, in sats. A swap moves whole leaves to
 * the service provider, which returns leaves of the same total; nothing lets the device or the operators enforce
 * that return. So what a dishonest sync service and a dishonest service provider can take together inside a
 * confirmed send is what the swap gives away, and this number bounds it. A send that would need a larger swap is
 * refused: a wallet whose only leaf that covers a payment is worth more cannot make that payment while this cap
 * holds (owner decision: the cap stays, with the minimal-set rule).
 */
export const SPARK_SWAP_MAX_SATS = BigInt(1_000_000);

/**
 * The sentence for the user when a payment is refused because its leaf swap would exceed {@link SPARK_SWAP_MAX_SATS}
 * (`SparkSwapTooLargeError`, code `spark-swap-too-large`; the same end as a send that failed with wallet-api's error
 * code `swap-cap`). An app shows it, or maps the code to a text of its own.
 */
export const SPARK_SWAP_TOO_LARGE_MESSAGE =
  'This payment cannot be made right now: the wallet would have to exchange more than 1,000,000 sats with the ' +
  'service provider in one step. Try a smaller amount.';

function sum(values: readonly bigint[]): bigint {
  return values.reduce((total, value) => total + value, BigInt(0));
}

/**
 * The value rule of a send: the leaves the package gives away are worth exactly the amount and the fee the user
 * confirmed. The values are those of the node transactions whose hashes the device signs, so a value that is not the
 * leaf's moves nothing; a direct transaction is bound to them ({@link checkSparkDirectTx}).
 */
export function checkSparkSendValue(values: readonly bigint[], totalSats: number): void {
  if (sum(values) !== BigInt(totalSats)) throw new SparkSighashError('value');
}

/**
 * The value rule of a leaf swap inside a confirmed send of `totalSats` (amount and fee): the swap gives away exactly
 * the `shownSats` the user was shown and confirmed, at most {@link SPARK_SWAP_MAX_SATS}, and no leaf it does not
 * need: without its smallest leaf the others do not reach the total. (A set from which a leaf can be left out and
 * which still covers the total is larger than the payment needs.) The values are those of the node transactions
 * whose hashes the device signs.
 */
export function checkSparkSwapValue(values: readonly bigint[], totalSats: number, shownSats: number): void {
  const total = sum(values);
  if (total !== BigInt(shownSats)) throw new SparkSighashError('swap-value');
  if (total > SPARK_SWAP_MAX_SATS) throw new SparkSighashError('swap-cap');
  const smallest = values.reduce((least, value) => (value < least ? value : least));
  if (total - smallest >= BigInt(totalSats)) throw new SparkSighashError('swap-not-minimal');
}

/**
 * The direct transaction of a leaf is the twin of its node transaction, as the SDK builds both (`create_node_txs`):
 * it spends the same outpoint, and its output 0 pays the value of the node transaction's output 0 less the fee
 * ({@link sparkDirectValue}). Only then is the value the rules read, that of the node transaction, also the value a
 * direct refund moves: both spend one output, so only one of them can ever confirm, and the direct one is worth no
 * more. Without this a sync service could name a made-up node transaction worth what the user confirmed next to the
 * real direct transaction of a larger leaf, and the device would sign the direct refund of that leaf.
 *
 * `nodeTx` and `directTx` are the bytes of transactions with exactly one input and at least one output (the caller
 * read them before). Throws {@link SparkSighashError} `direct-tx`.
 */
export function checkSparkDirectTx(nodeTx: Uint8Array, directTx: Uint8Array): void {
  const node = parseSparkTx(nodeTx);
  const direct = parseSparkTx(directTx);
  const spent = node.inputs[0];
  const twin = direct.inputs[0];
  if (bytesToHex(twin.txid) !== bytesToHex(spent.txid) || twin.vout !== spent.vout) {
    throw new SparkSighashError('direct-tx');
  }
  if (direct.outputs[0].value !== sparkDirectValue(node.outputs[0].value)) throw new SparkSighashError('direct-tx');
}

/**
 * Builds the refunds of the leaves a request names and answers their hashes and the values of the leaves.
 *
 * - `context` is what the request carries (`request.context`, or `signContext` of a send), untrusted and read
 *   strictly; it must be one for `purpose` and name exactly the leaves `leafIds` of the request, each once.
 * - Every node transaction (and direct transaction) must have one input and pay the script of the leaf's verifying
 *   key: only then is the verifying key of a FROST job the key of the output its hash spends.
 * - A direct transaction is the twin of the node transaction ({@link checkSparkDirectTx}): so the value of the node
 *   transaction, which the value rules read, binds every refund the device builds, the direct one too.
 * - `script` is what the refunds of a leaf pay. The caller builds it from data it checked: the confirmed receiver,
 *   the HTLC of the confirmed invoice, the pinned service provider, or the wallet's own key of the leaf.
 * - The sequences are those of a claim for the purpose `claim`, else those of a transfer (`htlc`: of a Lightning
 *   payment).
 *
 * Throws {@link SparkSighashError}; nothing is expected then.
 */
export function sparkExpectedSighashes(request: {
  context: unknown;
  purpose: WalletSparkSignPurpose;
  leafIds: readonly string[];
  script: (leaf: WalletSparkSignLeaf) => Uint8Array;
  htlc?: boolean;
}): { expected: SparkExpectedSighash[]; values: bigint[] } {
  const context = decodeWalletSparkSignContext(request.context);
  if (!context) throw new SparkSighashError('context');
  if (context.purpose !== request.purpose) throw new SparkSighashError('purpose');
  const named = new Set(request.leafIds);
  if (
    named.size !== request.leafIds.length ||
    named.size !== context.leaves.length ||
    !context.leaves.every((leaf) => named.has(leaf.leafId))
  ) {
    throw new SparkSighashError('leaves');
  }
  const expected: SparkExpectedSighash[] = [];
  const values: bigint[] = [];
  for (const leaf of context.leaves) {
    const nodeTx = hexToBytes(leaf.nodeTx);
    const directTx = leaf.directTx === undefined ? undefined : hexToBytes(leaf.directTx);
    let spent: { value: bigint; script: Uint8Array }[];
    let leafScript: Uint8Array;
    try {
      spent = [nodeTx, ...(directTx ? [directTx] : [])].map(sparkPrevout);
      leafScript = sparkKeyScript(hexToBytes(leaf.verifyingKey));
    } catch {
      throw new SparkSighashError('transaction');
    }
    if (!spent.every((output) => bytesToHex(output.script) === bytesToHex(leafScript))) {
      throw new SparkSighashError('leaf-script');
    }
    if (directTx) checkSparkDirectTx(nodeTx, directTx);
    const sequences =
      request.purpose === 'claim'
        ? sparkClaimSequences(leaf.refundSequence)
        : sparkTransferSequences(leaf.refundSequence, request.htlc === true);
    if (!sequences) throw new SparkSighashError('sequence');
    for (const refund of buildSparkRefunds({ nodeTx, directTx, sequences, script: request.script(leaf) })) {
      expected.push({
        leafId: leaf.leafId,
        sighash: bytesToHex(refund.sighash),
        verifyingKey: leaf.verifyingKey,
        adaptor: request.purpose === 'swap' && refund.variant === 'cpfp',
      });
    }
    values.push(spent[0].value);
  }
  return { expected, values };
}

/** Jobs whose hashes are kept at a time; the one that got hashes longest ago is dropped first. */
export const SPARK_MAX_SIGHASH_JOBS = 64;
/**
 * Hashes kept per job; the one expected longest ago is dropped first. wallet-api asks a device to sign for at most
 * 48 leaves at once, three refunds each.
 */
export const SPARK_MAX_JOB_SIGHASHES = 4096;

/** One job of the sync service: its kind and, for a send, the id of the send. */
function jobKey(job: string, jobRef: string | null): string {
  return JSON.stringify([job, jobRef]);
}

function entryKey(leafId: string, sighash: string): string {
  return JSON.stringify([leafId, sighash]);
}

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

/** What a FROST job of SDK 0.28.3 (`ExternalFrostJob`) asks for, as far as the rule reads it. */
function readFrostJob(job: unknown): { key: string; verifyingKey?: string; adaptor: boolean } | undefined {
  if (!isRecord(job) || !isRecord(job.derivation) || !isRecord(job.derivation.leafId)) return undefined;
  const leafId = job.derivation.leafId.id;
  const sighash = hexOf(job.sighash);
  if (typeof leafId !== 'string' || sighash === undefined) return undefined;
  return {
    key: entryKey(leafId, sighash),
    verifyingKey: hexOf(job.verifyingKey),
    adaptor: job.adaptorPublicKey != null,
  };
}

export class SparkSighashRule {
  /** Per job, the hashes the device expects, by leaf and hash. */
  private readonly jobs = new Map<string, Map<string, SparkExpectedSighash>>();

  /** The device built `expected` for `job`: these hashes may be signed in it from now on, each once. */
  expect(job: string, jobRef: string | null, expected: readonly SparkExpectedSighash[]): void {
    if (expected.length === 0) return;
    const key = jobKey(job, jobRef);
    const entries = this.jobs.get(key) ?? new Map<string, SparkExpectedSighash>();
    // The job that got hashes last is the newest.
    this.jobs.delete(key);
    this.jobs.set(key, entries);
    for (const entry of expected) {
      const id = entryKey(entry.leafId, entry.sighash);
      entries.delete(id);
      entries.set(id, entry);
      if (entries.size > SPARK_MAX_JOB_SIGHASHES) entries.delete(entries.keys().next().value as string);
    }
    if (this.jobs.size > SPARK_MAX_SIGHASH_JOBS) this.jobs.delete(this.jobs.keys().next().value as string);
  }

  /**
   * The entries the FROST jobs `jobs` of one `signFrost` call would use up (one key per job, of its leaf and hash), or
   * `undefined` when one of them is not expected in `job`: another leaf or hash, another verifying key than the
   * leaf's, an adaptor where none belongs, or the same entry twice in the call.
   */
  matches(job: string, jobRef: string | null, jobs: readonly unknown[]): string[] | undefined {
    const entries = this.jobs.get(jobKey(job, jobRef));
    const used = new Set<string>();
    for (const item of jobs) {
      const frost = readFrostJob(item);
      const entry = frost && entries?.get(frost.key);
      if (!frost || !entry || used.has(frost.key)) return undefined;
      if (frost.verifyingKey !== entry.verifyingKey || (frost.adaptor && !entry.adaptor)) return undefined;
      used.add(frost.key);
    }
    return [...used];
  }

  /** Whether the device signs the FROST jobs `jobs` in `job`: only when every one of them is an expected hash. */
  allows(job: string, jobRef: string | null, jobs: readonly unknown[]): boolean {
    return this.matches(job, jobRef, jobs) !== undefined;
  }

  /** Uses up the entries of `jobs`, before the signer is called: no hash is signed a second time. */
  use(job: string, jobRef: string | null, jobs: readonly unknown[]): void {
    // Entries that match exist only in a job that has some.
    const entries = this.jobs.get(jobKey(job, jobRef)) as Map<string, SparkExpectedSighash>;
    for (const key of this.matches(job, jobRef, jobs) ?? []) entries.delete(key);
  }

  /** Takes back `expected`: the request they were built for did not reach the sync service. */
  withdraw(job: string, jobRef: string | null, expected: readonly SparkExpectedSighash[]): void {
    const entries = this.jobs.get(jobKey(job, jobRef));
    for (const entry of expected) entries?.delete(entryKey(entry.leafId, entry.sighash));
  }

  /** Forgets every hash of `job`. */
  forget(job: string, jobRef: string | null): void {
    this.jobs.delete(jobKey(job, jobRef));
  }

  /** How many hashes are expected in `job`. */
  count(job: string, jobRef: string | null): number {
    return this.jobs.get(jobKey(job, jobRef))?.size ?? 0;
  }
}
