import type { WalletWaystoneLiveAccount, WalletWaystoneLivePrepare, WalletWaystoneLiveSubmit } from '@dfx.swiss/core';
import {
  checkWaystoneTripleInput,
  decodeP2mrAddress,
  p2mrScriptPubKey,
  parseRawTx,
  serializeRawTx,
  signWaystoneTripleInput,
  WAYSTONE_TRIPLE_HASH_TYPE,
  WAYSTONE_TRIPLE_KEY_TYPE_BYTE,
  WAYSTONE_TRIPLE_MAX_INPUTS,
  WAYSTONE_TRIPLE_SCRIPT_BYTES,
  WAYSTONE_TRIPLE_SIGNATURE_BYTES,
  type P2mrLeaf,
  type P2mrPrevout,
  type RawTx,
  type Shrincs,
  type WaystoneTripleSecretKeys,
} from '@dfx.swiss/waystone';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

/**
 * Package-internal: what the disposable `WaystoneLiveWallet` and the stable `WaystoneTripleWallet` share - the rules
 * generation, the error mapping of wallet-api's refusals, the destination check, the check of a prepared payment against
 * what the device knows, and signing with the device's own check of every witness.
 */

/**
 * The version of the Waystone rules these wallets follow, a copy of `rulesVersion` in `harness/sources.json` of
 * waystoneinfo/waystone.info, which alone defines the standard (https://waystone.info/standard/). wallet-api names its
 * own in every answer of the live path. The rules are drafts, not active on Bitcoin.
 */
export const WAYSTONE_RULES_VERSION = 3;

/** The smallest amount `send` accepts. */
export const WAYSTONE_LIVE_MIN_AMOUNT_SATS = 1000;
/** The fee rate bound of the device's check, sat/vB of the exact signed size; wallet-api pays 1 sat/vB. */
export const WAYSTONE_TRIPLE_MAX_FEE_RATE_SAT_VB = 2;
/** A fee up to this is accepted whatever the size: wallet-api pays at least 1000 sats. */
const FEE_BOUND_FLOOR_SATS = 1000;

const API_ERRORS: ReadonlyMap<string, string> = new Map([
  ['WalletFeatureDisabled', 'waystone-feature-disabled'],
  ['WaystoneRegtestUnavailable', 'waystone-regtest-unavailable'],
  ['WaystoneNodeUnavailable', 'waystone-node-unavailable'],
  ['WaystoneFaucetLimited', 'waystone-faucet-limited'],
  ['WaystoneAddressMismatch', 'waystone-live-address-mismatch'],
  ['WaystoneAddressMissing', 'waystone-live-no-address'],
  ['WaystoneAmountInvalid', 'waystone-live-amount-invalid'],
  ['WaystonePrepareNotFound', 'waystone-live-prepare-expired'],
  ['WaystoneDestinationInvalid', 'waystone-live-destination-invalid'],
  ['WaystoneInsufficientFunds', 'waystone-live-insufficient-funds'],
  ['WaystoneUtxoLocked', 'waystone-live-utxo-locked'],
  ['WaystonePrepareExpired', 'waystone-live-prepare-expired'],
  ['WaystonePrepareStale', 'waystone-live-prepare-expired'],
  ['WaystoneTransactionMismatch', 'waystone-live-submit-refused'],
  ['WaystoneWitnessInvalid', 'waystone-live-submit-refused'],
]);

export function liveError(code: string, cause?: unknown): WalletError {
  return new WalletError(code, undefined, cause === undefined ? undefined : { cause });
}

/**
 * Calls the live path of wallet-api. A refusal becomes a `WalletError` whose `cause` is the original error (an
 * `ApiException`). An answer that does not name rules generation 3 comes from a wallet-api of an earlier generation:
 * Waystone is not available there (`waystone-node-unavailable`, as when its node does not answer).
 */
export async function call<T extends { rulesVersion?: number }>(request: () => Promise<T>): Promise<T> {
  let answer: T;
  try {
    answer = await request();
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    throw new WalletError(API_ERRORS.get(code as string) ?? 'waystone-request-failed', undefined, { cause: error });
  }
  if (answer?.rulesVersion !== WAYSTONE_RULES_VERSION) throw liveError('waystone-node-unavailable');
  return answer;
}

/**
 * The `WalletError` code of a clear refusal of a submit, undefined for every other error. Clear is only an answer of
 * wallet-api itself, told by its error code, that says nothing was queued: a 4xx, or 503 `WaystoneNodeUnavailable`,
 * which it answers before it queues. `WaystonePrepareUsed` is none: a payment of this prepare is queued already. An
 * answer without a code may come from a proxy that passed the payment on, and 408 says nothing about it. The status must
 * be a whole number, and a body that names another one than the answer has (`statusConflict`) says nothing clear either.
 */
function submitRefusal(error: unknown): string | undefined {
  const { code, statusCode, httpStatus, statusConflict } = (error ?? {}) as {
    code?: unknown;
    statusCode?: unknown;
    httpStatus?: unknown;
    statusConflict?: unknown;
  };
  if (typeof code !== 'string' || code === '' || code === 'WaystonePrepareUsed') return undefined;
  const status = (httpStatus ?? statusCode) as number;
  if (!Number.isInteger(status) || statusConflict) return undefined;
  const refused = status >= 400 && status < 500 && status !== 408;
  if (!refused && !(status === 503 && code === 'WaystoneNodeUnavailable')) return undefined;
  return API_ERRORS.get(code) ?? 'waystone-request-failed';
}

/**
 * Submits a signed payment and answers only when wallet-api says that exactly this one is queued: rules generation 3, a
 * payment id, `status` `queued` and the txid the device signed. From the submit on, only a clear refusal
 * (`submitRefusal`) says that nothing was sent. Everything else leaves the outcome open, so it is
 * `waystone-live-submit-unknown` (the cause attached): the payment may be queued, and the payments of the account show
 * it. It is never sent again from here.
 */
export async function submitPayment(
  txid: string,
  request: () => Promise<WalletWaystoneLiveSubmit>,
): Promise<WalletWaystoneLiveSubmit> {
  let answer: WalletWaystoneLiveSubmit;
  try {
    answer = await request();
  } catch (error) {
    throw liveError(submitRefusal(error) ?? 'waystone-live-submit-unknown', error);
  }
  const queued =
    answer?.rulesVersion === WAYSTONE_RULES_VERSION &&
    typeof answer.paymentId === 'string' &&
    answer.paymentId !== '' &&
    answer.status === 'queued' &&
    answer.txid === txid;
  if (!queued) throw liveError('waystone-live-submit-unknown');
  return answer;
}

/** The scriptPubKey of a regtest P2MR address; `waystone-live-destination-invalid` for anything else. */
export function destinationScript(destination: string): Uint8Array {
  let decoded: ReturnType<typeof decodeP2mrAddress>;
  try {
    decoded = decodeP2mrAddress(destination);
  } catch (cause) {
    throw liveError('waystone-live-destination-invalid', cause);
  }
  if (decoded.network !== 'regtest') throw liveError('waystone-live-destination-invalid');
  return p2mrScriptPubKey(decoded.merkleRoot);
}

/** `waystone-live-amount-invalid` unless `amountSats` is a whole number of at least the minimum. */
export function checkAmount(amountSats: number): void {
  if (!Number.isSafeInteger(amountSats) || amountSats < WAYSTONE_LIVE_MIN_AMOUNT_SATS) {
    throw liveError('waystone-live-amount-invalid');
  }
}

/** The own output of the device: its regtest P2MR address, its scriptPubKey and its single leaf (key type 0x43). */
export interface WaystoneOwnOutput {
  address: string;
  scriptPubKey: Uint8Array;
  leaf: P2mrLeaf;
}

export interface CheckedPrepare {
  tx: RawTx;
  prevouts: P2mrPrevout[];
}

/** An amount as wallet-api must name it: a number, whole, not negative and exact. */
const isSats = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

const outputKey = (script: string, amount: bigint) => `${script}:${amount}`;

/** The serialized witness of one input: count, signature, script and control block with their lengths. */
const WITNESS_BYTES_PER_INPUT = 1 + 3 + WAYSTONE_TRIPLE_SIGNATURE_BYTES + 1 + WAYSTONE_TRIPLE_SCRIPT_BYTES + 1 + 1;

/** The exact virtual size of `tx` once every input carries its triple witness. */
export function waystoneTripleSignedVsize(tx: RawTx): number {
  const base = serializeRawTx({ ...tx, inputs: tx.inputs.map((input) => ({ ...input, witness: [] })) }, false).length;
  const weight = base * 4 + 2 + tx.inputs.length * WITNESS_BYTES_PER_INPUT;
  return Math.ceil(weight / 4);
}

const maxFeeSats = (tx: RawTx) =>
  BigInt(Math.max(FEE_BOUND_FLOOR_SATS, WAYSTONE_TRIPLE_MAX_FEE_RATE_SAT_VB * waystoneTripleSignedVsize(tx)));

/**
 * The prepared transaction and its prevouts when it is exactly the payment asked for: it spends only coins of the own
 * address that the account lists, each once and at most `WAYSTONE_TRIPLE_MAX_INPUTS` of them, pays exactly the
 * destination and the change to the own address, the fee is at most max(1000 sats, 2 sat/vB of the exact signed size),
 * and every input reveals the own leaf with its control block under key type 0x43 and SIGHASH_ALL. Every amount of the
 * prepare and of the account's coins is a whole, exact, not negative number of sats, and the inputs are exactly the
 * payment, the change and the fee. Anything else is `waystone-live-prepare-mismatch`.
 *
 * An account whose node is not named `ok` lists coins nobody confirmed just now, and its node could not take the
 * payment: `waystone-node-unavailable`, before anything is confirmed or signed.
 */
export function checkPrepare(
  own: WaystoneOwnOutput,
  prepared: WalletWaystoneLivePrepare,
  account: WalletWaystoneLiveAccount,
  destinationHex: string,
  amountSats: number,
): CheckedPrepare {
  if (account.node?.status !== 'ok') throw liveError('waystone-node-unavailable');
  let checked: CheckedPrepare | undefined;
  try {
    checked = matchPrepare(own, prepared, account, destinationHex, amountSats);
  } catch (cause) {
    throw liveError('waystone-live-prepare-mismatch', cause);
  }
  if (!checked) throw liveError('waystone-live-prepare-mismatch');
  return checked;
}

function matchPrepare(
  own: WaystoneOwnOutput,
  prepared: WalletWaystoneLivePrepare,
  account: WalletWaystoneLiveAccount,
  destinationHex: string,
  amountSats: number,
): CheckedPrepare | undefined {
  const ownScript = bytesToHex(own.scriptPubKey);
  const leafScript = bytesToHex(own.leaf.script);
  const controlBlock = bytesToHex(own.leaf.controlBlock);
  if (account.address !== own.address) return undefined;
  if (prepared.hashType !== WAYSTONE_TRIPLE_HASH_TYPE) return undefined;
  if (prepared.keyVersion !== WAYSTONE_TRIPLE_KEY_TYPE_BYTE) return undefined;
  if (typeof prepared.prepareId !== 'string' || prepared.prepareId === '') return undefined;
  const amounts = [prepared.feeSats, prepared.changeSats, ...prepared.prevouts.map((prevout) => prevout.amountSats)];
  if (![...amounts, ...account.utxos.map((utxo) => utxo.amountSats)].every(isSats)) return undefined;
  const tx = parseRawTx(hexToBytes(prepared.unsignedTx));
  const count = tx.inputs.length;
  if (count > WAYSTONE_TRIPLE_MAX_INPUTS) return undefined;
  if (prepared.prevouts.length !== count || prepared.inputs.length !== count) return undefined;

  const spent = new Set<string>();
  let inputSum = 0n;
  for (let index = 0; index < count; index++) {
    const input = tx.inputs[index];
    const txid = bytesToHex(input.txid.slice().reverse());
    const outpoint = `${txid}:${input.vout}`;
    const utxo = account.utxos.find((entry) => entry.txid === txid && entry.vout === input.vout);
    const prevout = prepared.prevouts[index];
    const control = prepared.inputs[index];
    if (!utxo || spent.has(outpoint) || input.scriptSig.length > 0) return undefined;
    if (prevout.amountSats !== utxo.amountSats || prevout.scriptPubKey !== ownScript) return undefined;
    if (control.index !== index || control.leafScript !== leafScript || control.controlBlock !== controlBlock) {
      return undefined;
    }
    spent.add(outpoint);
    inputSum += BigInt(utxo.amountSats);
  }

  const wanted = [outputKey(destinationHex, BigInt(amountSats))];
  if (prepared.changeSats > 0) wanted.push(outputKey(ownScript, BigInt(prepared.changeSats)));
  const outputs = tx.outputs.map((output) => outputKey(bytesToHex(output.script), output.amount));
  if (outputs.sort().join() !== wanted.sort().join()) return undefined;
  const fee = inputSum - tx.outputs.reduce((sum, output) => sum + output.amount, 0n);
  if (fee !== BigInt(prepared.feeSats) || fee > maxFeeSats(tx)) return undefined;

  const prevouts = prepared.prevouts.map((entry) => ({
    amount: BigInt(entry.amountSats),
    script: hexToBytes(entry.scriptPubKey),
  }));
  return { tx, prevouts };
}

/** The txid (lower-case hex, display order) of a transaction: double SHA-256 of its serialization without witnesses. */
export function rawTxid(tx: RawTx): string {
  return bytesToHex(sha256(sha256(serializeRawTx(tx, false))).reverse());
}

/**
 * Signs every input of a checked prepare with all three keys, checks every witness on the device
 * (`checkWaystoneTripleInput`: the rules of the drafts and the wallet's own form) and that the txid is unchanged, and
 * answers the signed transaction (hex). Otherwise it is `waystone-live-prepare-mismatch` and nothing is answered.
 * Synchronous, so the caller can wipe `keys` right after.
 */
export function signChecked(
  { tx, prevouts }: CheckedPrepare,
  leaf: P2mrLeaf,
  keys: WaystoneTripleSecretKeys,
  shrincs: Shrincs,
): string {
  const txid = rawTxid(tx);
  tx.inputs.forEach((input, inputIndex) => {
    const signature = signWaystoneTripleInput({ tx, inputIndex, prevouts, leaf, keys, shrincs });
    input.witness = [signature, leaf.script, leaf.controlBlock];
  });
  const valid = tx.inputs.every((_, index) => checkWaystoneTripleInput(tx, index, prevouts, shrincs).valid);
  if (!valid || rawTxid(tx) !== txid) throw liveError('waystone-live-prepare-mismatch');
  return bytesToHex(serializeRawTx(tx));
}
