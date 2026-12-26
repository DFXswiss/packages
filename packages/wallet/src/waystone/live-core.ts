import type { WalletWaystoneLiveAccount, WalletWaystoneLivePrepare } from '@dfx.swiss/core';
import {
  checkWaystoneDemoInput,
  decodeP2mrAddress,
  p2mrScriptPubKey,
  parseRawTx,
  serializeRawTx,
  signWaystoneDemoInput,
  WAYSTONE_DEMO_HASH_TYPE,
  type P2mrLeaf,
  type P2mrPrevout,
  type RawTx,
  type WaystoneDemoKeys,
} from '@dfx.swiss/waystone';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

/**
 * Package-internal: what the ephemeral `WaystoneLiveWallet` and the stable `WaystoneSharedWallet` share - the error
 * mapping of wallet-api's refusals, the destination check, the check of a prepared payment against what the device
 * knows, and signing with the device's own check of every witness. Not exported from the package index.
 */

/** The most a prepared payment may pay as fee. */
export const WAYSTONE_LIVE_MAX_FEE_SATS = 1000;
/** The smallest amount `send` accepts. */
export const WAYSTONE_LIVE_MIN_AMOUNT_SATS = 1000;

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
  ['WaystonePrepareUsed', 'waystone-live-prepare-used'],
  ['WaystoneTransactionMismatch', 'waystone-live-submit-refused'],
  ['WaystoneWitnessInvalid', 'waystone-live-submit-refused'],
]);

export function liveError(code: string, cause?: unknown): WalletError {
  return new WalletError(code, undefined, cause === undefined ? undefined : { cause });
}

/** Calls wallet-api; a refusal becomes a `WalletError` whose `cause` is the original error (an `ApiException`). */
export async function call<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    throw new WalletError(API_ERRORS.get(code as string) ?? 'waystone-request-failed', undefined, { cause: error });
  }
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

/** The own output of the device: its regtest P2MR address, its scriptPubKey, leaf 0 and the key type's prefix byte. */
export interface WaystoneOwnOutput {
  address: string;
  scriptPubKey: Uint8Array;
  leaf: P2mrLeaf;
  flag: number;
}

export interface CheckedPrepare {
  tx: RawTx;
  prevouts: P2mrPrevout[];
}

const outputKey = (script: string, amount: bigint) => `${script}:${amount}`;

/** What a prepared payment may spend: the most inputs and the most fee (sats) for the unsigned transaction. */
export interface PrepareLimits {
  maxInputs: number;
  maxFeeSats(tx: RawTx): bigint;
}

/** The limits of the demo keys: any number of inputs, at most `WAYSTONE_LIVE_MAX_FEE_SATS`. */
export const LIVE_PREPARE_LIMITS: PrepareLimits = Object.freeze({
  maxInputs: Number.MAX_SAFE_INTEGER,
  maxFeeSats: () => BigInt(WAYSTONE_LIVE_MAX_FEE_SATS),
});

/**
 * The prepared transaction and its prevouts when it is exactly the payment asked for: it spends only coins of the own
 * address that the account lists, each once and at most `limits.maxInputs` of them, pays exactly the destination and
 * the change to the own address, the fee is at most `limits.maxFeeSats(tx)` (by default `LIVE_PREPARE_LIMITS`: any
 * number of inputs and at most `WAYSTONE_LIVE_MAX_FEE_SATS`), and every input reveals the own leaf with its control
 * block under the own key version and SIGHASH_ALL. Anything else is `waystone-live-prepare-mismatch`.
 */
export function checkPrepare(
  own: WaystoneOwnOutput,
  prepared: WalletWaystoneLivePrepare,
  account: WalletWaystoneLiveAccount,
  destinationHex: string,
  amountSats: number,
  limits: PrepareLimits = LIVE_PREPARE_LIMITS,
): CheckedPrepare {
  let checked: CheckedPrepare | undefined;
  try {
    checked = matchPrepare(own, prepared, account, destinationHex, amountSats, limits);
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
  limits: PrepareLimits,
): CheckedPrepare | undefined {
  const ownScript = bytesToHex(own.scriptPubKey);
  const leafScript = bytesToHex(own.leaf.script);
  const controlBlock = bytesToHex(own.leaf.controlBlock);
  if (account.address !== own.address) return undefined;
  if (prepared.hashType !== WAYSTONE_DEMO_HASH_TYPE || prepared.keyVersion !== own.flag) return undefined;
  const tx = parseRawTx(hexToBytes(prepared.unsignedTx));
  const count = tx.inputs.length;
  if (count > limits.maxInputs) return undefined;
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
  if (fee !== BigInt(prepared.feeSats) || fee < 0n || fee > limits.maxFeeSats(tx)) return undefined;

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
 * Signs every input of a checked prepare with leaf 0 of the own output, checks every witness on the device
 * (`checkWaystoneDemoInput`) and answers the signed transaction (hex); a witness the check refuses is
 * `waystone-live-prepare-mismatch` and nothing is answered. Synchronous, so the caller can wipe `keys` right after.
 */
export function signChecked({ tx, prevouts }: CheckedPrepare, leaf: P2mrLeaf, keys: WaystoneDemoKeys): string {
  const { script, controlBlock } = leaf;
  tx.inputs.forEach((input, inputIndex) => {
    const signature = signWaystoneDemoInput({ tx, inputIndex, prevouts, script, keys });
    input.witness = [signature, script, controlBlock];
  });
  // The device's own check of every witness; a refusal means nothing is submitted.
  if (!tx.inputs.every((_, index) => checkWaystoneDemoInput(tx, index, prevouts).valid)) {
    throw liveError('waystone-live-prepare-mismatch');
  }
  return bytesToHex(serializeRawTx(tx));
}
