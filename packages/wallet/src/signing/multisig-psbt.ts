import { base64 } from '@scure/base';
import { bip32Path, SigHash, Transaction } from '@scure/btc-signer';
import type { BitcoinNetwork } from '../config/environment';
import type { BitcoinChain } from '../derivation/bitcoin-keys';
import type { KeyRing } from '../derivation/keyring';
import { withPrivateKey } from '../derivation/keyring';
import type { MultisigAddress, MultisigKey, MultisigWallet } from '../multisig/multisig-wallet';
import { MULTISIG_THRESHOLD } from '../multisig/multisig-wallet';
import { bytesToHex, equalBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import type { BitcoinPsbtOutput } from './bitcoin-psbt';
import { btcSignerNetwork, nonEmpty, outputAddress, parsePsbt, provenAmount, validSignature } from './bitcoin-psbt';

/**
 * The payments of a multisig wallet (`MultisigWallet`) as PSBT (BIP-174, version 0), the counterpart of
 * `bitcoin-psbt.ts` for `wsh(sortedmulti(2,…))`: what one spends and pays is proven here before any key signs, every
 * signer gets a PSBT built anew from that, and only verified signatures are taken from its answer.
 */

/** A spent output of the wallet: its amount is the one of the previous transaction, its script the wallet's own. */
export interface MultisigPsbtInput {
  txid: string;
  vout: number;
  amount: bigint;
  chain: BitcoinChain;
  index: number;
  /** The P2WSH script of the wallet at `chain` and `index`, lower-case hex. */
  script: string;
}

export interface MultisigPsbtOutput extends BitcoinPsbtOutput {
  /** The index on the change chain, for an output the PSBT names as the wallet's change (`change`). */
  changeIndex?: number;
}

export interface MultisigPsbtSummary {
  network: BitcoinNetwork;
  inputs: MultisigPsbtInput[];
  outputs: MultisigPsbtOutput[];
  /** Sum of the inputs minus the sum of the outputs, in satoshis. */
  fee: bigint;
}

/**
 * Throws once the send a request belongs to was ended or its payment given up, with the reason. A signer that waits for
 * anything during a request asks it right before each further thing it does (a request to its device, a signature).
 */
export type RequireLive = () => void;

/** What a signer of a multisig payment gets besides the PSBT; all of it was checked on this device before. */
export interface MultisigSignContext {
  wallet: MultisigWallet;
  /** The key of the wallet that is to sign, as the signer named it. */
  key: MultisigKey;
  /** What the PSBT spends and pays. The signers of this package refuse a PSBT that is another payment. */
  summary: MultisigPsbtSummary;
  /** Given by `MultisigSend`; without it nobody ends the request but the signer itself. */
  requireLive?: RequireLive;
}

/** The signatures of one key of the wallet, one per input in input order; each was verified. */
export interface MultisigSignatures {
  key: MultisigKey;
  signatures: Uint8Array[];
}

type Derivations = [Uint8Array, { fingerprint: number; path: number[] }][];

/** The PSBT derivations of an address: its three keys. */
function derivations({ keys }: MultisigAddress): Derivations {
  return keys.map(({ fingerprint, path, publicKey }) => [
    publicKey,
    { fingerprint: parseInt(fingerprint, 16), path: bip32Path(path) },
  ]);
}

/** The address of `wallet` that a derivation of a PSBT names and that has exactly `script`; undefined without one. */
function namedAddress(
  wallet: MultisigWallet,
  entries: Derivations | undefined,
  script: Uint8Array,
): MultisigAddress | undefined {
  for (const [publicKey, { fingerprint, path }] of entries ?? []) {
    const [chain, index] = path.slice(-2);
    if (path.length !== 6 || (chain !== 0 && chain !== 1) || index >= 0x80000000) continue;
    const address = wallet.address(chain, index);
    const own = derivations(address).some(
      ([key, origin]) =>
        equalBytes(key, publicKey) &&
        origin.fingerprint === fingerprint &&
        origin.path.every((step, i) => step === path[i]),
    );
    if (own && equalBytes(address.script, script)) return address;
  }
  return undefined;
}

/** The own address and the proven amount of every input, in input order. */
function ownInputs(wallet: MultisigWallet, tx: Transaction): { address: MultisigAddress; amount: bigint }[] {
  if (tx.inputsLength === 0) throw new WalletError('invalid-psbt', 'The PSBT has no inputs');
  if (tx.outputsLength === 0) throw new WalletError('invalid-psbt', 'The PSBT has no outputs');
  const outpoints = new Set<string>();
  return Array.from({ length: tx.inputsLength }, (_, i) => {
    const input = tx.getInput(i);
    const outpoint = `${bytesToHex(input.txid as Uint8Array)}:${input.index as number}`;
    // Counted twice in the inputs, it would be counted twice in the fee.
    if (outpoints.has(outpoint)) throw new WalletError('invalid-psbt', `Input ${i} spends output ${outpoint} again`);
    outpoints.add(outpoint);
    if (input.sighashType !== undefined && input.sighashType !== SigHash.ALL) {
      throw new WalletError('unsupported-sighash', `Input ${i} asks for sighash type ${input.sighashType}`);
    }
    if (nonEmpty(input.partialSig) || nonEmpty(input.finalScriptSig) || nonEmpty(input.finalScriptWitness)) {
      throw new WalletError('invalid-psbt', `Input ${i} already carries signature data`);
    }
    const { witnessUtxo } = input;
    const address = witnessUtxo && namedAddress(wallet, input.bip32Derivation, witnessUtxo.script);
    if (!witnessUtxo || !address) {
      throw new WalletError('foreign-input', `Input ${i} is not the wallet's own at the path its derivation names`);
    }
    const amount = provenAmount(i, input.txid as Uint8Array, input.index as number, witnessUtxo, input.nonWitnessUtxo);
    return { address, amount };
  });
}

/** The change address each output is named as; undefined for every other output, also one to an own receive address. */
function ownChange(wallet: MultisigWallet, tx: Transaction): (MultisigAddress | undefined)[] {
  return Array.from({ length: tx.outputsLength }, (_, i) => {
    const { script, bip32Derivation } = tx.getOutput(i);
    const address = namedAddress(wallet, bip32Derivation, script as Uint8Array);
    return address?.chain === 1 ? address : undefined;
  });
}

function summarize(wallet: MultisigWallet, tx: Transaction): MultisigPsbtSummary {
  const network = btcSignerNetwork(wallet.network);
  const inputs = ownInputs(wallet, tx).map(({ address, amount }, i): MultisigPsbtInput => {
    const { txid, index: vout } = tx.getInput(i) as { txid: Uint8Array; index: number };
    const { chain, index, script } = address;
    return { txid: bytesToHex(txid), vout, amount, chain, index, script: bytesToHex(script) };
  });
  const outputs = ownChange(wallet, tx).map((change, i): MultisigPsbtOutput => {
    const { script, amount } = tx.getOutput(i) as { script: Uint8Array; amount: bigint };
    const output = { address: outputAddress(tx, i, network), script: bytesToHex(script), amount, change: !!change };
    return change ? { ...output, changeIndex: change.index } : output;
  });
  const sum = (entries: { amount: bigint }[]) => entries.reduce((total, { amount }) => total + amount, 0n);
  const fee = sum(inputs) - sum(outputs);
  if (fee < 0n) throw new WalletError('invalid-psbt', 'The outputs exceed the inputs');
  return { network: wallet.network, inputs, outputs, fee };
}

/**
 * What a PSBT of `wallet` spends and pays. Throws for one its keys would not sign: an input that is not the wallet's own
 * at the chain and index its derivation names (`foreign-input`), an input without its previous transaction, with another
 * one, or with an amount or script that one does not have (`missing-previous-transaction`,
 * `previous-transaction-mismatch`, `previous-output-mismatch`), a sighash type other than ALL (`unsupported-sighash`),
 * and `invalid-psbt` for one that cannot be read, spends an output twice, pays out more than it spends or carries a
 * signature already. An output is `change` only when its derivation names a change address of the wallet that has its
 * script.
 */
export function describeMultisigPsbt(wallet: MultisigWallet, psbt: string | Uint8Array): MultisigPsbtSummary {
  return summarize(wallet, parsePsbt(psbt));
}

/**
 * The PSBT a signer gets, with its summary: built anew from what {@link describeMultisigPsbt} proved, never the given
 * bytes. A device takes the first derivation with its fingerprint and shows no screen for an output it takes for its own.
 * So every input carries its two UTXO fields, the witness script and the three derivations of its address, the change its
 * witness script and derivations, and every other output (the recipient, also an own receive address) its script and amount
 * alone. The transaction is the same.
 */
export function signerMultisigPsbt(
  wallet: MultisigWallet,
  psbt: string | Uint8Array,
): { psbt: string; summary: MultisigPsbtSummary } {
  const request = base64.encode(rebuilt(wallet, parsePsbt(psbt)).toPSBT(0));
  return { psbt: request, summary: describeMultisigPsbt(wallet, request) };
}

/** The values of a summary in one text. */
function paymentText({ network, inputs, outputs, fee }: MultisigPsbtSummary): string {
  return JSON.stringify([
    network,
    inputs.map(({ txid, vout, amount, chain, index, script }) => [txid, vout, `${amount}`, chain, index, script]),
    outputs.map(({ address, script, amount, change, changeIndex }) => [
      address,
      script,
      `${amount}`,
      change,
      changeIndex,
    ]),
    `${fee}`,
  ]);
}

/**
 * {@link signerMultisigPsbt} for a signer that was told what it signs: a PSBT that is another payment than the `summary`
 * of its context is `prepare-mismatch`, and so is a context without one.
 */
export function requestedMultisigPsbt(
  psbt: string | Uint8Array,
  { wallet, summary }: Pick<MultisigSignContext, 'wallet' | 'summary'>,
): string {
  const request = signerMultisigPsbt(wallet, psbt);
  if (!summary || paymentText(summary) !== paymentText(request.summary)) {
    throw new WalletError('prepare-mismatch', 'The PSBT is another payment than the one to sign');
  }
  return request.psbt;
}

/** `signatures`: written into the inputs. `slim`: without the previous transactions, which no signature needs any more. */
function rebuilt(
  wallet: MultisigWallet,
  tx: Transaction,
  options: { signatures?: readonly MultisigSignatures[]; slim?: boolean } = {},
): Transaction {
  const { signatures = [], slim = false } = options;
  const clean = new Transaction({
    version: tx.version,
    lockTime: tx.lockTime,
    allowUnknownOutputs: true,
    disableScriptCheck: true,
  });
  const owned = ownInputs(wallet, tx);
  owned.forEach(({ address }, i) => {
    const { txid, index, sequence, witnessUtxo, nonWitnessUtxo } = tx.getInput(i);
    clean.addInput({
      txid,
      index,
      sequence,
      witnessUtxo,
      ...(slim ? {} : { nonWitnessUtxo }),
      witnessScript: address.witnessScript,
      bip32Derivation: derivations(address),
    });
  });
  ownChange(wallet, tx).forEach((address, i) => {
    const { script, amount } = tx.getOutput(i);
    const own = address ? { witnessScript: address.witnessScript, bip32Derivation: derivations(address) } : {};
    clean.addOutput({ script, amount, ...own });
  });
  // Last: the library adds nothing to a transaction with a signature.
  owned.forEach(({ address }, i) => {
    for (const { key, signatures: ofKey } of signatures) {
      clean.updateInput(i, { partialSig: [[publicKeyOf(address, key), ofKey[i]]] });
    }
  });
  return clean;
}

/** The public key of `key`, one of the wallet's, in one of its addresses. */
function publicKeyOf({ keys }: MultisigAddress, { fingerprint }: MultisigKey): Uint8Array {
  // Its fingerprint is that of no other key of the wallet.
  return (keys.find((own) => own.fingerprint === fingerprint) as MultisigAddress['keys'][number]).publicKey;
}

/** The decoded `signed`, which must be the same unsigned transaction as `tx` (`signed-psbt-mismatch`). */
function sameTransaction(tx: Transaction, signed: string): Transaction {
  let decoded: Transaction;
  try {
    decoded = Transaction.fromPSBT(base64.decode(signed));
  } catch (cause) {
    throw new WalletError('signed-psbt-mismatch', 'The signed PSBT could not be parsed', { cause });
  }
  if (!equalBytes(decoded.unsignedTx, tx.unsignedTx)) {
    throw new WalletError('signed-psbt-mismatch', 'The signed PSBT is not the prepared transaction');
  }
  return decoded;
}

/** The BIP-143 digest input `i` signs with SIGHASH_ALL: it commits to every input, every output and the amount. */
function digest(tx: Transaction, i: number, { address, amount }: { address: MultisigAddress; amount: bigint }) {
  return tx.preimageWitnessV0(i, address.witnessScript, SigHash.ALL, amount);
}

/**
 * The signatures of `key` in `signedPsbt`, the answer of its signer to the checked `psbt`. The answer must describe the
 * same transaction (`signed-psbt-mismatch`), every input needs a `partialSig` of exactly the key's public key at that
 * input (`signature-missing`), and each must be a low-S DER signature with SIGHASH_ALL that is valid for the input with
 * its proven amount (`invalid-signature`). Nothing else of the answer is used, a signature of another key among it.
 */
export function multisigSignatures(
  wallet: MultisigWallet,
  key: MultisigKey,
  psbt: string | Uint8Array,
  signedPsbt: string,
): MultisigSignatures {
  const tx = parsePsbt(psbt);
  const owned = ownInputs(wallet, tx);
  const signed = sameTransaction(tx, signedPsbt);
  const signatures = owned.map((input, i) => {
    const publicKey = publicKeyOf(input.address, key);
    const signature = signed.getInput(i).partialSig?.find(([signer]) => equalBytes(signer, publicKey))?.[1];
    if (!signature) throw new WalletError('signature-missing', `Input ${i} was not signed by its key`);
    if (!validSignature(signature, digest(tx, i, input), publicKey)) {
      throw new WalletError('invalid-signature', `The signature of input ${i} is not valid`);
    }
    return signature;
  });
  return { key, signatures };
}

/**
 * The checked `psbt` with verified signatures, as wallet-api's `combine` and `submit` take it: built anew, with nothing a
 * signer answered but `signatures`, and without the previous transactions, which wallet-api does not need.
 */
export function signedMultisigPsbt(
  wallet: MultisigWallet,
  psbt: string | Uint8Array,
  signatures: readonly MultisigSignatures[],
): string {
  return base64.encode(rebuilt(wallet, parsePsbt(psbt), { signatures, slim: true }).toPSBT(0));
}

/**
 * Why `signedPsbt` cannot be submitted for the prepared `psbt`, or undefined when it can: the same transaction, and on
 * every input exactly two signatures, both valid and of two different keys of the wallet.
 */
export function signedMultisigPsbtFault(
  wallet: MultisigWallet,
  psbt: string | Uint8Array,
  signedPsbt: string,
): string | undefined {
  const tx = parsePsbt(psbt);
  const owned = ownInputs(wallet, tx);
  let signed: Transaction;
  try {
    signed = sameTransaction(tx, signedPsbt);
  } catch {
    return 'it is not the prepared transaction';
  }
  for (const [i, input] of owned.entries()) {
    const given = signed.getInput(i).partialSig ?? [];
    // PSBT keys are unique, so two entries are two keys.
    if (given.length !== MULTISIG_THRESHOLD) return `input ${i} has ${given.length} signatures`;
    const hash = digest(tx, i, input);
    const valid = given.every(
      ([publicKey, signature]) =>
        input.address.keys.some((own) => equalBytes(own.publicKey, publicKey)) &&
        validSignature(signature, hash, publicKey),
    );
    if (!valid) return `a signature of input ${i} is not a valid one of the wallet`;
  }
  return undefined;
}

/** The key of `keys` in `wallet`; `multisig-wallet-key-missing` for a wallet that does not hold it. */
export function walletKeyOf(keys: KeyRing, wallet: MultisigWallet): MultisigKey {
  const key = keys.bitcoinMultisigAccount();
  if (wallet.network !== keys.bitcoinNetwork || wallet.position(key) < 0) {
    throw new WalletError('multisig-wallet-key-missing', 'The key of this wallet is not one of the three keys');
  }
  return key;
}

/**
 * Signs every input of a PSBT of `wallet` with the key of the open wallet (SIGHASH_ALL), after the checks of
 * {@link describeMultisigPsbt}. Answers the PSBT with the ring's partial signatures. A wallet that does not hold the key
 * of the ring is `multisig-wallet-key-missing`. It signs whatever the PSBT pays: the caller has checked before that this
 * is the payment the user confirmed (`verifyMultisigPrepare`; `KeyRingMultisigSigner` compares it with the summary).
 */
export function signMultisigPsbt(keys: KeyRing, wallet: MultisigWallet, psbt: string | Uint8Array): string {
  walletKeyOf(keys, wallet);
  const tx = rebuilt(wallet, parsePsbt(psbt));
  summarize(wallet, tx).inputs.forEach(({ chain, index }, i) => {
    withPrivateKey(keys, { family: 'multisig', chain, index }, (key) => tx.signIdx(key, i, [SigHash.ALL]));
  });
  return base64.encode(tx.toPSBT(0));
}
