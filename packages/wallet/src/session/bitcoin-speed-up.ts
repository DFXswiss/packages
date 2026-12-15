import type {
  WalletBitcoinBlockchain,
  WalletBitcoinChildPaysForParentPrepare,
  WalletBitcoinPackageFee,
  WalletBitcoinPrepareInput,
  WalletBitcoinSpeedUpPrepare,
} from '@dfx.swiss/core';
import { sha256 } from '@noble/hashes/sha2';
import { RawTx } from '@scure/btc-signer';
import type { OwnBitcoinKey } from '../derivation/keyring';
import { BITCOIN_ADDRESS_SCAN, findBitcoinKey, findBitcoinKeyByHash, KeyRing } from '../derivation/keyring';
import type { BitcoinPsbtSummary, ProvenBitcoinPrevout } from '../signing/bitcoin-psbt';
import { bitcoinOutputScript, bitcoinSignatureFault, describeBitcoinPsbt } from '../signing/bitcoin-psbt';
import { bytesToHex, equalBytes, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import {
  bitcoinFeeRateSteps,
  estimateBitcoinVsize,
  FEE_VSIZE_TOLERANCE,
  MAX_ANCESTOR_VSIZE,
  MAX_CHANGE_ADDED_TO_FEE,
  MAX_PREPARE_FEE_RATE,
  MAX_UNCONFIRMED_ANCESTORS,
  toSats,
} from './bitcoin-send';

/**
 * Bytes of a P2WPKH output (8 amount, 1 length, 22 script): wallet-api prices a replacement with a change output also
 * when the remainder below 294 sat went into the fee instead, so its vsize counts one.
 */
export const P2WPKH_OUTPUT_VBYTES = 31;

/**
 * At most this many versions of a payment in `versionTransactionsHex`: the payment and 24 speed-ups. Every version is
 * decoded and its signatures are verified on this device, so the list is bounded; a payment sped up more often than
 * that cannot be sped up again from this device.
 */
export const MAX_SPEED_UP_VERSIONS = 25;

/** Steps of 0.1 sat/vB per sat/vB, as in `bitcoinFeeRateSteps`. */
const STEPS_PER_SAT = 10;

/** What the device asks of a prepared speed-up; the fee rate is the one the caller requested. */
export interface BitcoinSpeedUpExpectation {
  blockchain: WalletBitcoinBlockchain;
  /** The transaction to speed up: the payment (outgoing) or the incoming parent. */
  txid: string;
  /** The requested `feeRateSatPerVb`; every fee bound is computed from it, never from a rate wallet-api reports. */
  feeRate: number;
  /** An absolute cap of this device on the fee, in satoshis (the fee the app showed). */
  maxFee?: bigint;
  /**
   * The own addresses the caller offered wallet-api (`addresses` of the request). Outgoing: the only addresses whose
   * coins the replacement may spend besides the inputs of the version it replaces; without them it spends exactly those
   * inputs. Incoming (required): the only addresses whose outputs of the parent the child may spend.
   */
  addresses?: string[];
  scan?: number;
}

/** A replace-by-fee speed-up checked on this device. */
export interface BitcoinSpeedUpCheck {
  summary: BitcoinPsbtSummary;
  /** The fee of the version it replaces, proven from that transaction and the input amounts the PSBT proves. */
  originalFee: bigint;
  /** The vsize of the version it replaces, from its signed transaction. */
  originalVsize: number;
  /**
   * The txid of the version it replaces, which carries this wallet's own signature: the payment the caller named for a
   * first speed-up, else the last of the proven chain of its versions (see {@link verifyBitcoinSpeedUpPrepare}).
   */
  originalTxid: string;
  /** The recipient: the one output of the replaced version, signed by this wallet, that is not its own. Show it. */
  destination: string;
  /** What the replaced version, signed by this wallet, pays `destination`, in satoshis; the speed-up pays the same. */
  amount: bigint;
}

/** A transaction wallet-api sent as hex, decoded on this device. */
interface DecodedTransaction {
  /** The bytes as sent, with witnesses. */
  bytes: Uint8Array;
  txid: string;
  vsize: number;
  inputs: { txid: string; vout: number }[];
  outputs: { script: string; amount: bigint }[];
}

/**
 * Checks wallet-api's prepared speed-up of the payment `expected.txid` by replace-by-fee (feature `bitcoinSpeedUp`)
 * before anything is signed, and refuses with code `speed-up-mismatch` (or the PSBT codes of `describeBitcoinPsbt`, for
 * example `foreign-input`, or `previous-output-mismatch` for an input amount its outpoint does not prove) unless:
 * - it is a speed-up (`kind`) of exactly that payment (`replacesTxid`) on this blockchain;
 * - `originalTransactionHex` decodes and hashes to `currentTxid`, the version it replaces;
 * - the replacement spends every input of that version (so the input amounts, the own keys and the fee of the version
 *   are proven by the previous transactions of the PSBT) and only outpoints wallet-api reported, each with the key of
 *   its reported own address;
 * - every other input it spends is held by an address the caller offered (`expected.addresses`); without offered
 *   addresses it spends exactly the inputs of that version (wallet-api adds coins only from `addresses`);
 * - that version is signed by this wallet: every input has an empty scriptSig and the witness `[signature, public
 *   key]` with the key of the own P2WPKH output it spends, the signature a low-S DER SIGHASH_ALL signature valid for
 *   its BIP-143 digest with the proven amount (`bitcoinSignatureFault`). So this wallet once signed exactly its outputs;
 * - recipient, amount and fee are read from that signed transaction, never from wallet-api's figures: exactly one of
 *   its outputs pays `destination`, that one pays `amount`, every other one pays this wallet (for an own destination
 *   see the payment to itself below);
 * - it pays the destination exactly once and exactly that amount, and at most one other output, with the reported
 *   change, to an own address that the replaced version already uses: one of its own outputs (its change) or the
 *   address of its first input, where wallet-api sends the change of a version without change; a remainder below 294
 *   sat only goes to the fee when there is no change output;
 * - a payment to itself: when `destination` is an own address and is also where this replacement's change may go (the
 *   address of the replaced version's first input, or the replaced version already paid it twice, its change being
 *   there), wallet-api's honest replacement pays that address twice. Then, and only then, exactly two outputs to it
 *   and no other output are accepted: one with exactly `amount`, the other the change, which must be the reported
 *   change, change address and what stays like any change (the fee is the inputs minus both, as for any replacement).
 *   A signed version may likewise pay an own destination twice, one of the two with `amount`. What a hostile wallet-api
 *   gains from this: nothing beyond the rule above. Both outputs pay this wallet at an address the replaced version
 *   already uses (no new address is linked), recipient and amount are those of the signed versions, and the fee keeps
 *   every bound below and `maxFee`; a foreign destination paid twice, a third output, an own destination that is not
 *   that change address, or neither output with `amount` stay refused;
 * - its fee is above the fee of the version it replaces and at most
 *   `max(ceil(rate × vsize), originalFee + ceil(0.1 × vsize)) + changeAddedToFee + packageFee.fee` with the requested
 *   rate and the largest vsize estimated here (with a change output, as wallet-api prices it), `packageFee` within the
 *   bounds of a payment that spends unconfirmed outputs, and at most `maxFee`;
 * - the reported figures the app shows (fee, rate, current fee, additional fee, what stays, vsize) are what the PSBT
 *   and the replaced version prove.
 *
 * - `versionTransactionsHex` is the chain of versions of the payment: 1 to {@link MAX_SPEED_UP_VERSIONS} transactions,
 *   the first with the txid the caller named, the last byte for byte `originalTransactionHex`, each another
 *   transaction; each spends every input of the one before and only inputs of the replaced version (whose amounts and
 *   keys the PSBT proves), is signed by this wallet as above, and pays the destination exactly once with the same
 *   amount (or, for an own destination, twice with that amount on one of them) and nothing else but own addresses.
 *
 * So the replaced version is the end of a chain of transactions this wallet signed that starts at the payment the
 * caller named and never changed recipient or amount (for a first speed-up the chain is that payment alone). What
 * stays wallet-api's word: that the last version is the one live in the network (a stale but genuine version changes
 * neither recipient nor amount, and the fee stays within the bounds above and `maxFee`); that a coin it adds from the
 * offered addresses is confirmed and unspent (this device sees no confirmations; an unconfirmed one makes the node
 * refuse the replacement); which of the offered coins it adds, within the fee bounds above; and the unconfirmed
 * ancestors `packageFee` reports, whose fee the replacement may carry on that claim alone (at most
 * `ceil(rate × ancestorVsize)` for 24 ancestors and 101,000 vB at most, capped by `maxFee`). The result names
 * recipient and amount (`destination`, `amount`) for the review.
 */
export function verifyBitcoinSpeedUpPrepare(
  keys: KeyRing,
  prepare: WalletBitcoinSpeedUpPrepare,
  expected: BitcoinSpeedUpExpectation,
): BitcoinSpeedUpCheck {
  const scan = expected.scan ?? BITCOIN_ADDRESS_SCAN;
  const network = keys.bitcoinNetwork;
  const fail = failWith();
  const steps = requestedSteps(expected.feeRate, fail);
  if (prepare.blockchain !== expected.blockchain)
    fail(`Prepared for ${prepare.blockchain}, not ${expected.blockchain}`);
  if (prepare.kind !== 'speedUp') fail('The prepared transaction is no speed-up of a payment');
  if (typeof prepare.replacesTxid !== 'string' || prepare.replacesTxid.toLowerCase() !== expected.txid.toLowerCase()) {
    fail('The prepared speed-up replaces another payment');
  }

  // The version it replaces, from its own bytes: what it spends, and (once its signatures are proven) what it pays.
  const original = decodeTransaction(prepare.originalTransactionHex, fail);
  if (typeof prepare.currentTxid !== 'string' || original.txid !== prepare.currentTxid.toLowerCase()) {
    fail('The replaced transaction is not the version wallet-api names');
  }
  const summary = describeBitcoinPsbt(keys, prepare.psbt, scan);
  const totalInput = checkInputs(keys, summary, prepare.inputs, scan, fail);
  if (totalInput !== toSats(prepare.totalInput, 'totalInput')) fail('The input total differs from the reported one');

  // Every input of the replaced version is spent again, each once: so their amounts and own keys are proven by the
  // previous transactions of the PSBT, and so is its fee.
  const spent = new Map(
    summary.inputs.map((input, i) => [
      `${input.txid}:${input.vout}`,
      // checkInputs proved that the reported address has the key of the proven own P2WPKH output.
      {
        amount: input.amount,
        publicKey: (findBitcoinKey(keys, prepare.inputs[i].address, scan) as OwnBitcoinKey).publicKey,
      },
    ]),
  );
  const seen = new Set<string>();
  const prevouts: ProvenBitcoinPrevout[] = [];
  for (const input of original.inputs) {
    const key = `${input.txid}:${input.vout}`;
    const prevout = spent.get(key);
    if (prevout === undefined || seen.has(key)) fail('The speed-up does not spend every input of the payment');
    seen.add(key);
    prevouts.push(prevout as ProvenBitcoinPrevout);
  }
  // Every further input is a coin of an address the caller offered: wallet-api adds coins only from `addresses`, and
  // none without them.
  const offered = offeredScripts(expected.addresses, network);
  summary.inputs.forEach((input, i) => {
    if (!seen.has(outpoint(input)) && !offered.has(addressScript(prepare.inputs[i].address, network))) {
      fail(`Input ${i} spends an address that was not offered`);
    }
  });
  const originalInput = prevouts.reduce((sum, prevout) => sum + prevout.amount, 0n);

  // The replaced version must carry this wallet's own SIGHASH_ALL signature on every input: then this wallet once
  // signed exactly its outputs, and recipient and amount below are read from a transaction it signed, never from a
  // transaction wallet-api made up.
  const fault = bitcoinSignatureFault(original.bytes, prevouts);
  if (fault !== undefined) fail(`The replaced transaction is not signed by this wallet: ${fault}`);
  const destinationScript = bytesToHex(bitcoinOutputScript(prepare.destination, network));
  // A payment to an own address may carry its change at that address as well (see `selfChange` below).
  const ownDestination = ownScript(keys, destinationScript, scan);
  const amount = toSats(prepare.amount, 'amount');
  const paidTwice =
    destinationPayments(original.outputs, destinationScript, ownDestination, amount, fail, {
      count: 'The replaced transaction does not pay the destination exactly once',
      amount: 'The amount differs from what the payment pays',
    }) === 2;
  for (const output of original.outputs) {
    if (output.script !== destinationScript && !ownScript(keys, output.script, scan)) {
      fail('The replaced transaction pays someone else besides its destination');
    }
  }
  const originalOutput = original.outputs.reduce((sum, output) => sum + output.amount, 0n);
  if (originalOutput > originalInput) fail('The replaced transaction pays out more than its inputs');
  const originalFee = originalInput - originalOutput;

  // The chain of versions from the named payment to the replaced one, so the replaced version is proven to be a version
  // of the payment the caller named, with its recipient and amount.
  checkVersionChain(keys, prepare.versionTransactionsHex, {
    named: expected.txid.toLowerCase(),
    original,
    spent,
    destinationScript,
    ownDestination,
    amount,
    scan,
    fail,
  });

  // The change goes where wallet-api sends it: the change address of the replaced version, or the address of its first
  // input when it has none. Both are addresses the replaced version uses, so the change links no further address.
  const changeScripts = new Set(
    original.outputs.filter((output) => output.script !== destinationScript).map((output) => output.script),
  );
  const first = summary.inputs.findIndex((input) => outpoint(input) === outpoint(original.inputs[0]));
  changeScripts.add(addressScript(prepare.inputs[first].address, network));
  // A payment to an own address that is also where its change goes: the address of the replaced version's first input
  // (a payment that sent everything to its own address), or the replaced version already paid the destination twice
  // (its change went there). Then wallet-api's honest replacement pays that address twice: the amount and the change.
  const selfChange = ownDestination && (paidTwice || changeScripts.has(destinationScript));
  if (selfChange) changeScripts.add(destinationScript);

  // Outputs: exactly the reported ones; the destination once with the payment's amount, at most one own change.
  if (summary.outputs.length !== prepare.outputs.length) fail('The PSBT outputs differ from the reported outputs');
  const toDestination: number[] = [];
  let change: { amount: bigint; address: string; script: string } | undefined;
  summary.outputs.forEach((output, i) => {
    const reported = prepare.outputs[i];
    if (output.script !== bytesToHex(bitcoinOutputScript(reported.address, network))) {
      fail(`Output ${i} pays another address than reported`);
    }
    if (output.amount !== toSats(reported.value, `output ${i} value`)) fail(`Output ${i} has another value`);
    if (output.script === destinationScript) {
      toDestination.push(i);
    } else if (change === undefined && findBitcoinKey(keys, reported.address, scan)) {
      change = { amount: output.amount, address: reported.address, script: output.script };
    } else {
      fail(`Output ${i} is neither the destination nor one change address of this wallet`);
    }
  });
  if (selfChange && toDestination.length === 2 && change === undefined) {
    // Exactly two outputs, both to the destination: one pays the payment's amount, the other is the change, checked
    // below like any change (the reported change, change address and what stays; the fee is the inputs minus both).
    const [a, b] = toDestination;
    const [paidAt, changeAt] = summary.outputs[a].amount === amount ? [a, b] : [b, a];
    if (summary.outputs[paidAt].amount !== amount) {
      fail('The speed-up pays the destination another amount than the payment');
    }
    const output = summary.outputs[changeAt];
    change = { amount: output.amount, address: prepare.outputs[changeAt].address, script: output.script };
  } else {
    if (toDestination.length !== 1) fail('The speed-up must pay the destination exactly once');
    if (summary.outputs[toDestination[0]].amount !== amount) {
      fail('The speed-up pays the destination another amount than the payment');
    }
  }
  if (change !== undefined && !changeScripts.has(change.script)) {
    fail('The change goes to an address the replaced version does not use');
  }
  const changeAmount = change?.amount ?? 0n;
  if (changeAmount !== toSats(prepare.change, 'change', true)) fail('The change differs from the reported change');
  if ((change?.address ?? null) !== prepare.changeAddress) fail('The change address differs from the reported one');
  if (toSats(prepare.remaining, 'remaining', true) !== changeAmount) fail('What stays differs from the change');
  const added = prepare.changeAddedToFee;
  if (!Number.isSafeInteger(added) || added < 0 || added > MAX_CHANGE_ADDED_TO_FEE || (added > 0 && change)) {
    fail(`Invalid changeAddedToFee: ${String(added)}`);
  }

  const fee = summary.fee;
  if (fee !== toSats(prepare.fee, 'fee')) fail('The fee differs from the reported fee');
  if (fee <= originalFee) fail('The speed-up does not pay more than the payment');
  if (toSats(prepare.currentFee, 'currentFee', true) !== originalFee) {
    fail(`The reported current fee differs from the proven fee of ${originalFee} sat`);
  }
  if (toSats(prepare.additionalFee, 'additionalFee') !== fee - originalFee) {
    fail('The additional fee differs from what the speed-up adds');
  }
  const ancestorFee = packageFeeOf(prepare.packageFee, steps, false, fail);

  // wallet-api prices the replacement with a change output; without one the transaction is smaller by its bytes.
  const vsize = estimateBitcoinVsize(summary);
  const priced = vsize.max + (change ? 0 : P2WPKH_OUTPUT_VBYTES);
  checkReportedVsize(prepare.vsize, vsize.min, priced, fail);
  const allowed =
    maxBigInt(feeAt(steps, priced), originalFee + feeAt(1, priced)) + BigInt(added as number) + ancestorFee;
  if (fee > allowed) {
    fail(`The fee of ${fee} sat exceeds ${allowed} sat at ${expected.feeRate} sat/vB for ${priced} vB`);
  }
  checkReportedRate(prepare.feeRate, fee, prepare.vsize, steps, fail);
  if (expected.maxFee !== undefined && fee > expected.maxFee) {
    fail(`The fee of ${fee} sat exceeds the limit of ${expected.maxFee} sat`);
  }
  return {
    summary,
    originalFee,
    originalVsize: original.vsize,
    originalTxid: original.txid,
    destination: prepare.destination,
    amount,
  };
}

/**
 * Checks wallet-api's prepared child of the unconfirmed incoming transaction `expected.txid` (child pays for parent,
 * feature `bitcoinSpeedUp`) before anything is signed, and refuses with code `speed-up-mismatch` (or the PSBT codes of
 * `describeBitcoinPsbt`) unless:
 * - it is a child (`kind`) of exactly that parent on this blockchain, and `originalTransactionHex` is that parent;
 * - `expected.addresses` names at least one offered address;
 * - it spends at least one input (`invalid-psbt` otherwise), and every input is an output of the parent at an offered
 *   address, an outpoint wallet-api reported with the amount the parent proves, each with the key of its reported own
 *   address;
 * - it has exactly one output, to the address of its first input (an offered own address, where wallet-api pays a
 *   child), which is the reported destination, amount and what stays;
 * - `packageFee` is there, pays something for the parent and keeps the bounds of a payment that spends unconfirmed
 *   outputs at the requested rate (at most `ceil(rate × ancestorVsize)`, 24 ancestors, 101,000 vB);
 * - its fee is at most `ceil(rate × vsize) + packageFee.fee` with the requested rate and the largest vsize estimated
 *   here, and at most `maxFee`; the reported rate (of child and ancestors together) is not below the requested one.
 *
 * What stays wallet-api's word: that the parent is unconfirmed and its ancestors are what `packageFee` says (within the
 * bounds above), and which of the parent's outputs at the offered addresses the child spends (wallet-api spends all
 * that are free).
 */
export function verifyBitcoinChildPaysForParentPrepare(
  keys: KeyRing,
  prepare: WalletBitcoinChildPaysForParentPrepare,
  expected: BitcoinSpeedUpExpectation,
): BitcoinPsbtSummary {
  const scan = expected.scan ?? BITCOIN_ADDRESS_SCAN;
  const network = keys.bitcoinNetwork;
  const fail = failWith();
  const steps = requestedSteps(expected.feeRate, fail);
  if (prepare.blockchain !== expected.blockchain)
    fail(`Prepared for ${prepare.blockchain}, not ${expected.blockchain}`);
  if (prepare.kind !== 'childPaysForParent') fail('The prepared transaction is no child of an incoming transaction');
  const parentTxid = expected.txid.toLowerCase();
  if (typeof prepare.parentTxid !== 'string' || prepare.parentTxid.toLowerCase() !== parentTxid) {
    fail('The prepared child pays for another transaction');
  }
  const parent = decodeTransaction(prepare.originalTransactionHex, fail);
  if (parent.txid !== parentTxid) fail('The parent transaction is not the transaction to speed up');

  const offered = offeredScripts(expected.addresses, network);
  if (offered.size === 0) fail('A child needs the offered addresses of the outputs it spends');

  const summary = describeBitcoinPsbt(keys, prepare.psbt, scan);
  const totalInput = checkInputs(keys, summary, prepare.inputs, scan, fail);
  if (totalInput !== toSats(prepare.totalInput, 'totalInput')) fail('The input total differs from the reported one');
  // Every input is an output of the parent at an offered address, as wallet-api builds a child: so the amount of each
  // is proven by the PSBT (its previous transaction hashes to the parent's txid, as `originalTransactionHex` does). A
  // PSBT without inputs is `invalid-psbt` of `describeBitcoinPsbt`.
  summary.inputs.forEach((input, i) => {
    if (input.txid !== parentTxid) fail(`Input ${i} spends no output of the parent`);
    if (!offered.has(addressScript(prepare.inputs[i].address, network))) {
      fail(`Input ${i} spends an address that was not offered`);
    }
  });

  // One output, to the address of the first input (an offered own address), as wallet-api pays a child.
  if (summary.outputs.length !== 1 || prepare.outputs.length !== 1) fail('A child has exactly one output');
  const [output] = summary.outputs;
  const [reported] = prepare.outputs;
  if (
    output.script !== addressScript(prepare.destination, network) ||
    reported.address !== prepare.destination ||
    output.script !== addressScript(prepare.inputs[0].address, network)
  ) {
    fail('The child does not pay the offered address of its first input');
  }
  if (
    output.amount !== toSats(reported.value, 'output value') ||
    output.amount !== toSats(prepare.amount, 'amount') ||
    output.amount !== toSats(prepare.remaining, 'remaining')
  ) {
    fail('The output differs from the reported amount');
  }

  const fee = summary.fee;
  if (fee !== toSats(prepare.fee, 'fee')) fail('The fee differs from the reported fee');
  if (toSats(prepare.additionalFee, 'additionalFee') !== fee) fail('The additional fee differs from the fee');
  const ancestorFee = packageFeeOf(prepare.packageFee, steps, true, fail);
  const vsize = estimateBitcoinVsize(summary);
  checkReportedVsize(prepare.vsize, vsize.min, vsize.max, fail);
  const allowed = feeAt(steps, vsize.max) + ancestorFee;
  if (fee > allowed) fail(`The fee of ${fee} sat exceeds ${allowed} sat at ${expected.feeRate} sat/vB`);
  const rate = bitcoinFeeRateSteps(prepare.feeRate);
  if (rate === undefined || rate < steps)
    fail(`The fee rate of ${String(prepare.feeRate)} sat/vB is not the requested`);
  if (expected.maxFee !== undefined && fee > expected.maxFee) {
    fail(`The fee of ${fee} sat exceeds the limit of ${expected.maxFee} sat`);
  }
  return summary;
}

/** The key of an outpoint in the maps of this module. */
function outpoint(input: { txid: string; vout: number }): string {
  return `${input.txid}:${input.vout}`;
}

/**
 * How often a signed version (`outputs`) pays the destination: exactly once, with `amount`; or, only when the
 * destination is an own address (`ownDestination`), exactly twice, one of them with `amount` and the other its change at
 * that same address. Anything else fails with `messages.count` (the count) or `messages.amount` (no output with
 * `amount`).
 */
function destinationPayments(
  outputs: { script: string; amount: bigint }[],
  destinationScript: string,
  ownDestination: boolean,
  amount: bigint,
  fail: (message: string) => never,
  messages: { count: string; amount: string },
): number {
  const paid = outputs.filter((output) => output.script === destinationScript);
  if (paid.length !== 1 && !(paid.length === 2 && ownDestination)) fail(messages.count);
  if (!paid.some((output) => output.amount === amount)) fail(messages.amount);
  return paid.length;
}

/**
 * Checks `versionTransactionsHex`: 1..{@link MAX_SPEED_UP_VERSIONS} signed transactions, in order, from the payment the
 * caller named (`named`) to the replaced version (`original`, byte for byte), each another transaction. Each version
 * spends every input of the one before (so it replaced it) and only inputs of the replaced version, whose amounts and
 * own keys the replacement PSBT proves (`spent`); each is signed by this wallet (`bitcoinSignatureFault`), pays the
 * destination exactly once with `amount` (an own destination also twice, one of them with `amount`:
 * {@link destinationPayments}) and nothing else but own addresses. The replaced version itself is checked by the caller.
 */
function checkVersionChain(
  keys: KeyRing,
  versions: unknown,
  context: {
    named: string;
    original: DecodedTransaction;
    spent: Map<string, ProvenBitcoinPrevout>;
    destinationScript: string;
    ownDestination: boolean;
    amount: bigint;
    scan: number;
    fail: (message: string) => never;
  },
): void {
  const { named, original, spent, destinationScript, ownDestination, amount, scan, fail } = context;
  if (!Array.isArray(versions) || versions.length === 0 || versions.length > MAX_SPEED_UP_VERSIONS) {
    fail(`The versions of the payment are no list of 1 to ${MAX_SPEED_UP_VERSIONS} transactions`);
  }
  const chain = (versions as unknown[]).map((hex, k) => decodeTransaction(hex, fail, `Version ${k + 1}`));
  if (chain[0].txid !== named) fail('The first version is not the payment named');
  const last = chain[chain.length - 1];
  if (last.txid !== original.txid) fail('The last version is not the replaced version');
  if (!equalBytes(last.bytes, original.bytes)) fail('The last version differs from the replaced transaction');

  const replacedInputs = new Set(original.inputs.map(outpoint));
  const txids = new Set<string>();
  chain.forEach((version, k) => {
    const label = `Version ${k + 1} of the payment`;
    if (txids.has(version.txid)) fail(`${label} repeats an earlier version`);
    txids.add(version.txid);
    if (k > 0) {
      const inputs = new Set(version.inputs.map(outpoint));
      if (!chain[k - 1].inputs.every((input) => inputs.has(outpoint(input)))) {
        fail(`${label} does not spend every input of the version before`);
      }
    }
    // The replaced version (the last) is checked by the caller.
    if (k === chain.length - 1) return;
    const prevouts = version.inputs.map((input) => {
      if (!replacedInputs.has(outpoint(input))) fail(`${label} spends an input the replaced version does not spend`);
      return spent.get(outpoint(input)) as ProvenBitcoinPrevout;
    });
    const fault = bitcoinSignatureFault(version.bytes, prevouts);
    if (fault !== undefined) fail(`${label} is not signed by this wallet: ${fault}`);
    destinationPayments(version.outputs, destinationScript, ownDestination, amount, fail, {
      count: `${label} does not pay the destination exactly once`,
      amount: `${label} pays the destination another amount`,
    });
    for (const output of version.outputs) {
      if (output.script !== destinationScript && !ownScript(keys, output.script, scan)) {
        fail(`${label} pays someone else besides the destination`);
      }
    }
  });
}

function failWith(): (message: string) => never {
  return (message: string): never => {
    throw new WalletError('speed-up-mismatch', message);
  };
}

/** The requested rate in steps of 0.1 sat/vB: 0.1..1000 sat/vB, as wallet-api takes `feeRateSatPerVb`. */
function requestedSteps(rate: number, fail: (message: string) => never): number {
  const steps = bitcoinFeeRateSteps(rate);
  if (steps === undefined || rate > MAX_PREPARE_FEE_RATE) fail(`Invalid requested fee rate: ${String(rate)}`);
  return steps as number;
}

/** `ceil(steps × vbytes / 10)`: the fee for `vbytes` at `steps` of 0.1 sat/vB, in integers. */
function feeAt(steps: number, vbytes: number): bigint {
  return (BigInt(steps) * BigInt(vbytes) + BigInt(STEPS_PER_SAT - 1)) / BigInt(STEPS_PER_SAT);
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

/** The output script of `address` (hex). */
function addressScript(address: string, network: KeyRing['bitcoinNetwork']): string {
  return bytesToHex(bitcoinOutputScript(address, network));
}

/** The output scripts (hex) of the addresses the caller offered; none when it offered none. */
function offeredScripts(addresses: string[] | undefined, network: KeyRing['bitcoinNetwork']): Set<string> {
  return new Set((addresses ?? []).map((address) => addressScript(address, network)));
}

/** Whether `script` (hex) is a P2WPKH output of an own address. */
function ownScript(keys: KeyRing, script: string, scan: number): boolean {
  return (
    script.length === 44 && script.startsWith('0014') && !!findBitcoinKeyByHash(keys, hexToBytes(script.slice(4)), scan)
  );
}

/** The PSBT inputs are the reported ones, each with the key of its reported own address; returns their total. */
function checkInputs(
  keys: KeyRing,
  summary: BitcoinPsbtSummary,
  inputs: WalletBitcoinPrepareInput[],
  scan: number,
  fail: (message: string) => never,
): bigint {
  if (!Array.isArray(inputs) || summary.inputs.length !== inputs.length) {
    fail('The PSBT inputs differ from the reported inputs');
  }
  let total = 0n;
  summary.inputs.forEach((input, i) => {
    const reported = inputs[i];
    if (input.txid !== reported.txid.toLowerCase() || input.vout !== reported.vout) {
      fail(`Input ${i} is not the reported outpoint`);
    }
    if (input.amount !== toSats(reported.value, `input ${i} value`)) fail(`Input ${i} has another value`);
    const key = findBitcoinKey(keys, reported.address, scan);
    if (!key || keys.bitcoinAddress(key.chain, key.index).path !== input.path) {
      fail(`Input ${i} is not held by the key of ${reported.address}`);
    }
    total += input.amount;
  });
  return total;
}

/**
 * The part of the fee for unconfirmed ancestors, within the bounds of a payment that spends unconfirmed outputs: whole
 * sats, at most 24 ancestors and 101,000 vB, nothing without an ancestor, and at most `ceil(rate × ancestorVsize)` at
 * the requested rate. `required`: a child must carry one, and it must pay something for its parent.
 */
function packageFeeOf(
  packageFee: WalletBitcoinPackageFee | undefined | null,
  steps: number,
  required: boolean,
  fail: (message: string) => never,
): bigint {
  if (packageFee === undefined || packageFee === null) {
    if (required) fail('The child carries no fee for its parent');
    return 0n;
  }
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
    (ancestorCount === 0 && (fee !== 0 || ancestorVsize !== 0))
  ) {
    fail(`Invalid packageFee: ${JSON.stringify(packageFee)}`);
  }
  if (required && fee === 0) fail('The child pays nothing for its parent');
  if (BigInt(fee) > feeAt(steps, ancestorVsize)) {
    fail(`The fee of ${fee} sat for unconfirmed parents exceeds the requested rate for ${ancestorVsize} vB`);
  }
  return BigInt(fee);
}

/** The reported vsize lies within the estimate of this device, with the tolerance of a payment. */
function checkReportedVsize(reported: number, min: number, max: number, fail: (message: string) => never): void {
  if (!Number.isSafeInteger(reported) || reported < min - FEE_VSIZE_TOLERANCE || reported > max + FEE_VSIZE_TOLERANCE) {
    fail(`The reported vsize of ${String(reported)} vB does not fit the PSBT (${min}..${max} vB)`);
  }
}

/**
 * The reported rate is the fee over the reported vsize rounded up to 0.1 sat/vB, and not below the requested rate:
 * `(rate − 0.1) × vsize < fee ≤ rate × vsize`, in integer steps.
 */
function checkReportedRate(
  rate: number,
  fee: bigint,
  vsize: number,
  requested: number,
  fail: (message: string) => never,
): void {
  const steps = bitcoinFeeRateSteps(rate);
  if (steps === undefined) fail(`Invalid reported fee rate: ${String(rate)}`);
  if ((steps as number) < requested) fail(`The fee rate of ${rate} sat/vB is below the requested rate`);
  const tenfold = fee * BigInt(STEPS_PER_SAT);
  if (tenfold > BigInt(steps as number) * BigInt(vsize) || tenfold <= BigInt((steps as number) - 1) * BigInt(vsize)) {
    fail('The reported fee rate does not fit the fee and the vsize');
  }
}

/**
 * Decodes a transaction wallet-api sent as hex: its txid (double SHA-256 of the serialization without witnesses, in
 * display order), its vsize, the outpoints it spends and its outputs. Anything that does not decode is refused.
 */
function decodeTransaction(
  hex: unknown,
  fail: (message: string) => never,
  label = 'The replaced transaction',
): DecodedTransaction {
  let bytes: Uint8Array | undefined;
  let tx: ReturnType<typeof RawTx.decode> | undefined;
  try {
    bytes = hexToBytes(hex as string);
    tx = RawTx.decode(bytes);
  } catch {
    fail(`${label} is no transaction`);
  }
  const decoded = tx as ReturnType<typeof RawTx.decode>;
  const stripped = RawTx.encode({ ...decoded, segwitFlag: false, witnesses: undefined });
  return {
    bytes: bytes as Uint8Array,
    txid: bytesToHex(sha256(sha256(stripped)).reverse()),
    vsize: Math.ceil((stripped.length * 3 + (bytes as Uint8Array).length) / 4),
    inputs: decoded.inputs.map((input) => ({ txid: bytesToHex(input.txid), vout: input.index })),
    outputs: decoded.outputs.map((output) => ({ script: bytesToHex(output.script), amount: output.amount })),
  };
}
