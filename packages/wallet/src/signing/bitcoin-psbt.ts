import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { Address, OutScript, RawTx, selectUTXO, SigHash, Transaction, bip32Path } from '@scure/btc-signer';
import type { BTC_NETWORK } from '@scure/btc-signer/utils';
import { base64 } from '@scure/base';
import type { BitcoinNetwork } from '../config/environment';
import { BITCOIN_BASE58_VERSIONS, BITCOIN_HRP, hash160, p2wpkhScript } from '../derivation/bitcoin-keys';
import type { BitcoinAccountKeys, OwnBitcoinKey } from '../derivation/keyring';
import { findBitcoinKey, findBitcoinKeyByHash, KeyRing, withPrivateKey } from '../derivation/keyring';
import { BitcoinWatchAccount } from '../derivation/watch-account';
import { bytesToHex, concatBytes, equalBytes, hexToBytes, isBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

/**
 * Bitcoin send transactions of the wallet's BIP-84 account as PSBT (BIP-174, version 0; version 2 is refused),
 * on mainnet, testnet4, Mutinynet and regtest. Every input must be a P2WPKH output of the ring's own receive or change chain;
 * inputs are signed with SIGHASH_ALL only. The app shows {@link describeBitcoinPsbt} to the user before it signs.
 *
 * Every input must carry its full previous transaction (`nonWitnessUtxo`) besides the `witnessUtxo`: its hash must
 * be the input's txid, and its output `vout` must equal the `witnessUtxo` in script and amount. Input amounts, and
 * with them the fee, therefore come from a transaction the outpoint commits to, not from a claim of whoever built
 * the PSBT. A segwit v0 signature (BIP-143) commits only to the amount of its own input; without this binding, two
 * PSBTs of the same transaction that each understate another input would yield signatures that combine into a
 * valid transaction whose real fee is far above the confirmed one.
 */

/** An unspent output of one of the wallet's own addresses (Esplora `address/:address/utxo` plus the address). */
export interface BitcoinSpendableUtxo {
  /** Transaction id in the usual display (big-endian) hex form. */
  txid: string;
  vout: number;
  /** Value in satoshis. */
  value: number | bigint;
  /** The wallet's own P2WPKH address that holds the output. */
  address: string;
  /**
   * The full transaction that created the output, raw hex (with or without witness data, e.g. Esplora
   * `tx/:txid/hex`). It goes into the PSBT as `nonWitnessUtxo`; its hash must be `txid` and its output `vout`
   * must pay `value` to `address`; otherwise {@link buildBitcoinSendPsbt} refuses the UTXO when the coin selection
   * spends it, as {@link signBitcoinPsbt} refuses the PSBT. Of a candidate the coin selection does not spend, only
   * the hex format is checked.
   */
  rawTransaction: string;
}

export interface BitcoinSendRequest {
  /** Destination address of the ring's network (P2WPKH, P2WSH, P2TR, P2PKH or P2SH). */
  to: string;
  /** Amount for the destination in satoshis. */
  amount: number | bigint;
  /** Fee rate in sat/vB; fractions are rounded up. */
  feeRate: number;
  /** Candidate outputs to spend; coin selection picks from them. */
  utxos: BitcoinSpendableUtxo[];
  /** Index on the change chain (1) that receives the change. */
  changeIndex: number;
  /** How many receive and change indexes are searched for own addresses (default 100). */
  scan?: number;
}

export interface BitcoinPsbtOutput {
  /** Address of the output on the ring's network, if the script has one. */
  address?: string;
  script: string;
  amount: bigint;
  /** True for an output to the ring's own change chain. */
  change: boolean;
}

export interface BitcoinPsbtSummary {
  network: BitcoinNetwork;
  /** `script`: the lowercase hex P2WPKH script of the spent output, proven by its previous transaction. */
  inputs: { txid: string; vout: number; amount: bigint; path: string; script: string }[];
  outputs: BitcoinPsbtOutput[];
  /** Sum of the inputs minus the sum of the outputs, in satoshis. */
  fee: bigint;
}

export interface BitcoinSendPsbt extends BitcoinPsbtSummary {
  /** The unsigned PSBT, base64. */
  psbt: string;
}

export interface SignedBitcoinTransaction extends BitcoinPsbtSummary {
  /** The signed and finalized PSBT, base64. */
  psbt: string;
  /** The raw transaction for broadcasting, lowercase hex. */
  hex: string;
  txid: string;
}

/** Highest fee rate the builder accepts, in sat/vB; anything above is treated as an input error. */
export const MAX_FEE_RATE = 10_000;

/** Sequence of every input: final for locktime purposes, signals replace-by-fee (BIP-125). */
const RBF_SEQUENCE = 0xfffffffd;

/** The `@scure/btc-signer` network parameters of a wallet network. */
export function btcSignerNetwork(network: BitcoinNetwork): BTC_NETWORK {
  const base58 = BITCOIN_BASE58_VERSIONS[network];
  if (!base58) throw new WalletError('invalid-network', `Unknown Bitcoin network: ${network}`);
  return { bech32: BITCOIN_HRP[network], ...base58 };
}

/**
 * The output script of `address` on `network`. Throws `invalid-address` for an address of another network
 * or a malformed one, so a mainnet address can never be paid from a regtest ring and the other way round.
 */
export function bitcoinOutputScript(address: string, network: BitcoinNetwork): Uint8Array {
  try {
    return OutScript.encode(Address(btcSignerNetwork(network)).decode(address));
  } catch (error) {
    throw new WalletError('invalid-address', `Not a ${network} Bitcoin address: ${address}`, { cause: error });
  }
}

/**
 * Builds the unsigned PSBT of a payment: coin selection over `utxos`, one output to `to`, the change (if it is
 * above the dust limit) to change index `changeIndex`. Inputs and the change output carry their BIP-32
 * derivation, so hardware signers and {@link signBitcoinPsbt} find the keys without searching. A UTXO whose raw
 * previous transaction is not hex is `invalid-utxo`. Of the UTXOs the coin selection spends, one whose previous
 * transaction cannot be decoded is `invalid-utxo` as well, one whose previous transaction does not hash to its txid
 * is `previous-transaction-mismatch`, and one whose output `vout` there does not pay `value` to `address` is
 * `previous-output-mismatch` (the checks of {@link describeBitcoinPsbt}); the other candidates never reach the PSBT.
 */
export function buildBitcoinSendPsbt(keys: KeyRing, request: BitcoinSendRequest): BitcoinSendPsbt {
  const network = keys.bitcoinNetwork;
  const btcNetwork = btcSignerNetwork(network);
  const amount = satoshis(request?.amount, 'amount');
  const destination = bitcoinOutputScript(request.to, network);
  if (amount < dustThreshold(destination)) {
    throw new WalletError(
      'amount-below-dust',
      `The amount is below the dust limit of ${dustThreshold(destination)} sat`,
    );
  }
  const feePerByte = feeRate(request.feeRate);
  if (!Array.isArray(request.utxos) || request.utxos.length === 0) {
    throw new WalletError('insufficient-funds', 'No outputs to spend');
  }

  const fingerprint = masterFingerprint(keys);
  const change = keys.bitcoinAddress(1, request.changeIndex);

  // A payment to the own change chain would be indistinguishable from change on the confirmation screen: refuse
  // this build's change address whatever its index, and every other change address inside the scan window.
  const isP2wpkh = destination.length === 22 && destination[0] === 0x00 && destination[1] === 0x14;
  if (
    equalBytes(destination, p2wpkhScript(hash160(change.publicKey))) ||
    (isP2wpkh && findBitcoinKeyByHash(keys, destination.subarray(2), request.scan)?.chain === 1)
  ) {
    throw new WalletError('invalid-address', 'The destination is a change address of this wallet');
  }
  const previousTransactions = new Map<string, Uint8Array>();
  const inputs = request.utxos.map((utxo) => {
    const key = findBitcoinKey(keys, utxo?.address, request.scan);
    if (!key) throw new WalletError('unknown-address', `${utxo?.address} is not a Bitcoin address of this wallet`);
    if (typeof utxo.txid !== 'string' || !/^[0-9a-fA-F]{64}$/.test(utxo.txid)) {
      throw new WalletError('invalid-utxo', `Invalid transaction id: ${utxo.txid}`);
    }
    if (!Number.isSafeInteger(utxo.vout) || utxo.vout < 0 || utxo.vout > 0xffffffff) {
      throw new WalletError('invalid-utxo', `Invalid output index: ${utxo.vout}`);
    }
    const outpoint = `${utxo.txid.toLowerCase()}:${utxo.vout}`;
    if (previousTransactions.has(outpoint)) {
      throw new WalletError('invalid-utxo', `Output ${outpoint} is listed twice`);
    }
    if (typeof utxo.rawTransaction !== 'string' || !/^(?:[0-9a-fA-F]{2})+$/.test(utxo.rawTransaction)) {
      throw new WalletError('invalid-utxo', `Output ${outpoint} has no raw previous transaction`);
    }
    previousTransactions.set(outpoint, hexToBytes(utxo.rawTransaction));
    return {
      txid: utxo.txid.toLowerCase(),
      index: utxo.vout,
      sequence: RBF_SEQUENCE,
      witnessUtxo: { script: p2wpkhScript(hash160(key.publicKey)), amount: satoshis(utxo.value, 'utxo value') },
      bip32Derivation: [derivation(keys, key, fingerprint)],
    };
  });

  let selection: ReturnType<typeof selectUTXO>;
  try {
    selection = selectUTXO(inputs, [{ script: destination, amount }], 'default', {
      feePerByte,
      changeAddress: change.address,
      network: btcNetwork,
      createTx: true,
      bip69: false,
    });
  } catch (error) {
    throw new WalletError('invalid-utxo', 'Coin selection failed', { cause: error });
  }
  if (!selection || !selection.tx) {
    throw new WalletError('insufficient-funds', 'The outputs do not cover the amount and the fee');
  }

  const tx = selection.tx;
  // The previous transactions are added after the coin selection, which only needs the witness UTXOs. Whether they
  // prove the outpoints and amounts is checked below by summarize(), as for every PSBT that is signed.
  for (let i = 0; i < tx.inputsLength; i++) {
    const input = tx.getInput(i);
    const outpoint = `${bytesToHex(input.txid as Uint8Array)}:${input.index as number}`;
    try {
      tx.updateInput(i, { nonWitnessUtxo: previousTransactions.get(outpoint) as Uint8Array });
    } catch (error) {
      throw new WalletError('invalid-utxo', `The raw previous transaction of ${outpoint} is invalid`, {
        cause: error,
      });
    }
  }
  const changeScript = p2wpkhScript(hash160(change.publicKey));
  for (let i = 0; i < tx.outputsLength; i++) {
    const script = tx.getOutput(i).script;
    if (script && equalBytes(script, changeScript)) {
      tx.updateOutput(i, {
        bip32Derivation: [
          derivation(keys, { chain: 1, index: request.changeIndex, publicKey: change.publicKey }, fingerprint),
        ],
      });
    }
  }

  return { ...summarize(keys, tx, request.scan), psbt: base64.encode(tx.toPSBT(0)) };
}

/**
 * What a PSBT spends and pays, for the confirmation screen. Throws for a PSBT this wallet would not sign:
 * an input that is not an own P2WPKH output with a witness UTXO (`foreign-input`), a sighash type other than ALL
 * (`unsupported-sighash`), an input without its previous transaction (`missing-previous-transaction`), a previous
 * transaction whose hash is not the input's txid (`previous-transaction-mismatch`), or a witness UTXO that differs
 * from output `vout` of the previous transaction in script or amount, or a `vout` the previous transaction does not
 * have (`previous-output-mismatch`). Both checks run on the PSBT as `@scure/btc-signer` decodes it, for every
 * previous transaction. The library refuses some of these PSBTs itself, but only as undecodable: a witness UTXO that
 * differs from its previous transaction, a `vout` the previous transaction does not have, and a previous transaction
 * of another txid if it is final (every input has a scriptSig or a witness, as in every confirmed transaction; it
 * accepts one that is not). Such a refusal is checked again on the raw PSBT, so that it keeps its code. Any other PSBT
 * that cannot be decoded, a PSBT of version 2, one without inputs or outputs, one with two inputs that spend the same
 * output (txid and `vout`), one with an input that already carries signature data (`partialSig`, `finalScriptSig` or
 * `finalScriptWitness`), or one that pays out more than its inputs is `invalid-psbt`. The input amounts, and so the
 * fee, are those of the previous transactions.
 */
export function describeBitcoinPsbt(
  keys: BitcoinAccountKeys,
  psbt: string | Uint8Array,
  scan?: number,
): BitcoinPsbtSummary {
  return summarize(keys, parsePsbt(psbt), scan);
}

/**
 * Where an account's PSBT names its keys: for every input, and for every output that pays the account (its change),
 * the BIP-32 path and public key of the derivation entry with the account's fingerprint that derives to the script.
 * Only accounts that are no `KeyRing` (watch-only accounts) are strict: every input and every output to the account's
 * change chain must carry such an entry (`missing-derivation` otherwise); an output to an own receive address without
 * one is a payment to that address. A `KeyRing` falls back to searching its addresses.
 */
export interface BitcoinPsbtKeys {
  inputs: { path: string; publicKey: Uint8Array }[];
  /**
   * `undefined` for an output that does not pay the account, and for a strict account's output to an own receive
   * address without a derivation.
   */
  outputs: ({ path: string; publicKey: Uint8Array } | undefined)[];
}

/**
 * The summary of a PSBT (as {@link describeBitcoinPsbt} checks it) and the keys its inputs and own outputs name.
 */
export function describeBitcoinPsbtKeys(
  keys: BitcoinAccountKeys,
  psbt: string | Uint8Array,
  scan?: number,
): { summary: BitcoinPsbtSummary; keys: BitcoinPsbtKeys } {
  const tx = parsePsbt(psbt);
  const owned = ownInputs(keys, tx, scan);
  const summary = summarize(keys, tx, scan, owned);
  const named = (key: OwnBitcoinKey) => ({
    path: keys.bitcoinAddress(key.chain, key.index).path,
    publicKey: key.publicKey,
  });
  return {
    summary,
    keys: {
      inputs: owned.map(({ key }) => named(key)),
      outputs: ownOutputs(keys, tx, scan).map((key) => (key ? named(key) : undefined)),
    },
  };
}

/**
 * The PSBT an external signer gets, with its summary and keys: built anew from what the checks of
 * {@link describeBitcoinPsbt} proved, never the given bytes. A device library takes the first derivation with the
 * device's fingerprint, not the one that was checked, and a device shows no screen for an output it takes for its own.
 * So every input carries its two UTXO fields and the one derivation that was proven, the change its proven
 * derivation, and every other output (the recipient) its script and amount alone. Whatever else the PSBT carried,
 * further, foreign or repeated derivations among it, never reaches the signer. The transaction is the same.
 *
 * `account` is always checked strictly, also when it is a `KeyRing`: a derivation is only ever taken from the PSBT,
 * never found by searching the account's addresses, so an output the PSBT does not name as own is never made one.
 */
export function signerBitcoinPsbt(
  account: BitcoinAccountKeys,
  psbt: string | Uint8Array,
  scan?: number,
): { psbt: string; summary: BitcoinPsbtSummary; keys: BitcoinPsbtKeys } {
  const keys = BitcoinWatchAccount.fromKeyRing(account);
  const tx = parsePsbt(psbt);
  const owned = ownInputs(keys, tx, scan);
  const outputs = ownOutputs(keys, tx, scan);
  const fingerprint = masterFingerprint(keys);
  const clean = new Transaction({
    version: tx.version,
    lockTime: tx.lockTime,
    allowUnknownOutputs: true,
    disableScriptCheck: true,
  });
  owned.forEach(({ key }, i) => {
    const { txid, index, sequence, witnessUtxo, nonWitnessUtxo } = tx.getInput(i);
    const bip32Derivation = [derivation(keys, key, fingerprint)];
    clean.addInput({ txid, index, sequence, witnessUtxo, nonWitnessUtxo, bip32Derivation });
  });
  outputs.forEach((key, i) => {
    const { script, amount } = tx.getOutput(i);
    const change = key?.chain === 1 ? { bip32Derivation: [derivation(keys, key, fingerprint)] } : {};
    clean.addOutput({ script, amount, ...change });
  });
  const request = base64.encode(clean.toPSBT(0));
  return { psbt: request, ...describeBitcoinPsbtKeys(keys, request, scan) };
}

/**
 * Combines the signatures an external signer (a hardware wallet) returned with the PSBT this device checked, and
 * finalizes it. `unsignedPsbt` is the checked PSBT; of `signedPsbt` only one signature per input is taken: the
 * `partialSig` (or the P2WPKH `finalScriptWitness`) of the public key the input's derivation names. The signed PSBT
 * must describe the same transaction (`signed-psbt-mismatch`), every input needs that signature (`signature-missing`),
 * and every signature must be a low-S DER signature with SIGHASH_ALL that verifies against the input's BIP-143 digest
 * with the proven amount (`invalid-signature`). Nothing else of the signed PSBT is used, so a signer cannot change
 * outputs, amounts or scripts. Returns the finalized PSBT, the raw transaction and its txid.
 */
export function finalizeSignedBitcoinPsbt(
  keys: BitcoinAccountKeys,
  unsignedPsbt: string | Uint8Array,
  signedPsbt: string | Uint8Array,
  scan?: number,
): SignedBitcoinTransaction {
  const tx = parsePsbt(unsignedPsbt);
  const owned = ownInputs(keys, tx, scan);
  const summary = summarize(keys, tx, scan, owned);
  let signed: Transaction;
  try {
    signed = Transaction.fromPSBT(isBytes(signedPsbt) ? signedPsbt : base64.decode(signedPsbt));
  } catch (error) {
    throw new WalletError('signed-psbt-mismatch', 'The signed PSBT could not be parsed', { cause: error });
  }
  // The unsigned transaction: version, every outpoint and sequence, every output and the locktime.
  if (!equalBytes(signed.unsignedTx, tx.unsignedTx)) {
    throw new WalletError('signed-psbt-mismatch', 'The signed PSBT is not the prepared transaction');
  }

  owned.forEach(({ key, amount }, i) => {
    const signature = signatureOf(signed.getInput(i), key.publicKey);
    if (!signature) throw new WalletError('signature-missing', `Input ${i} was not signed by its key`);
    const scriptCode = OutScript.encode({ type: 'pkh', hash: hash160(key.publicKey) });
    const digest = tx.preimageWitnessV0(i, scriptCode, SigHash.ALL, amount);
    if (!validSignature(signature, digest, key.publicKey)) {
      throw new WalletError('invalid-signature', `The signature of input ${i} is not valid`);
    }
    tx.updateInput(i, { partialSig: [[key.publicKey, signature]] });
  });
  tx.finalize();
  return { ...summary, psbt: base64.encode(tx.toPSBT(0)), hex: bytesToHex(tx.extract()), txid: tx.id };
}

/** The signature of `publicKey` in a signed input: its `partialSig`, or the two-item P2WPKH final witness. */
function signatureOf(input: ReturnType<Transaction['getInput']>, publicKey: Uint8Array): Uint8Array | undefined {
  const partial = (input.partialSig ?? []).find(([key]) => equalBytes(key, publicKey));
  if (partial) return partial[1];
  const witness = input.finalScriptWitness;
  if (witness?.length === 2 && equalBytes(witness[1], publicKey)) return witness[0];
  return undefined;
}

/** The own key and the amount of the output an input of a signed transaction spends, proven by the caller. */
export interface ProvenBitcoinPrevout {
  publicKey: Uint8Array;
  amount: bigint;
}

/**
 * Why the raw transaction `raw` (with witnesses) is not a transaction this package signed, or `undefined` when it is.
 * `prevouts[i]` is the own key and the proven amount of the output input `i` spends (the caller proves both, for
 * example from a PSBT's previous transaction, and only for a P2WPKH output of the account, the one script type
 * {@link signBitcoinPsbt} signs). A transaction without inputs is refused. Every input must carry exactly what
 * {@link signBitcoinPsbt} writes: an empty
 * scriptSig and the witness `[signature, publicKey]` with the key of its prevout, the signature a low-S DER signature
 * with SIGHASH_ALL that is valid for the input's BIP-143 digest with the proven amount. A SIGHASH_ALL signature commits
 * to every outpoint and every output, so such a transaction pays exactly what this account once signed.
 */
export function bitcoinSignatureFault(raw: Uint8Array, prevouts: ProvenBitcoinPrevout[]): string | undefined {
  let tx: Transaction;
  try {
    tx = Transaction.fromRaw(raw, { allowUnknownOutputs: true, disableScriptCheck: true });
  } catch {
    return 'it does not decode as a signed transaction';
  }
  // A transaction without inputs carries no signature at all, so it is never one this package signed. The decoder
  // refuses such raw bytes today (the BIP 144 marker); this keeps "no signature" from reading as "signed" otherwise.
  if (tx.inputsLength === 0) return 'it spends nothing';
  if (tx.inputsLength !== prevouts.length) return 'its inputs are not the proven ones';
  // One proven prevout per input, in input order.
  for (let i = 0; i < tx.inputsLength; i++) {
    const input = tx.getInput(i);
    const { publicKey, amount } = prevouts[i];
    if (nonEmpty(input.finalScriptSig)) return `input ${i} has a scriptSig`;
    const witness = input.finalScriptWitness;
    if (witness?.length !== 2) return `input ${i} has no witness [signature, public key]`;
    if (!equalBytes(witness[1], publicKey)) return `input ${i} is not signed with the key of the output it spends`;
    const scriptCode = OutScript.encode({ type: 'pkh', hash: hash160(publicKey) });
    if (!validSignature(witness[0], tx.preimageWitnessV0(i, scriptCode, SigHash.ALL, amount), publicKey)) {
      return `the signature of input ${i} is no valid SIGHASH_ALL signature of its key`;
    }
  }
  return undefined;
}

/**
 * {@link bitcoinSignatureFault} of the raw transaction `hex` of the prepared `psbt`, with the keys and amounts the PSBT
 * proves. A txid says nothing about the signatures: the witnesses are not part of it.
 */
export function signedBitcoinPsbtFault(
  keys: BitcoinAccountKeys,
  psbt: string | Uint8Array,
  hex: string,
  scan?: number,
): string | undefined {
  const prevouts = ownInputs(keys, parsePsbt(psbt), scan).map(({ key, amount }) => ({
    publicKey: key.publicKey,
    amount,
  }));
  return bitcoinSignatureFault(hexToBytes(hex), prevouts);
}

/** A DER signature with the SIGHASH_ALL byte, low S, valid for `digest` and `publicKey`. */
export function validSignature(signature: Uint8Array, digest: Uint8Array, publicKey: Uint8Array): boolean {
  if (signature.length < 9 || signature[signature.length - 1] !== SigHash.ALL) return false;
  try {
    const compact = secp256k1.Signature.fromDER(signature.subarray(0, -1)).toCompactRawBytes();
    return secp256k1.verify(compact, digest, publicKey, { lowS: true, prehash: false });
  } catch {
    return false;
  }
}

/**
 * Signs every input of the PSBT with the ring's keys (SIGHASH_ALL), finalizes it and returns the raw
 * transaction. Every input must belong to this ring, see {@link describeBitcoinPsbt}.
 */
export function signBitcoinPsbt(keys: KeyRing, psbt: string | Uint8Array, scan?: number): SignedBitcoinTransaction {
  const tx = parsePsbt(psbt);
  const owned = ownInputs(keys, tx, scan);
  const summary = summarize(keys, tx, scan, owned);

  owned.forEach(({ key }, idx) => {
    withPrivateKey(keys, { family: 'bitcoin', chain: key.chain, index: key.index }, (privateKey) => {
      if (!tx.signIdx(privateKey, idx, [SigHash.ALL])) {
        throw new WalletError('signing-failed', `Input ${idx} could not be signed`);
      }
    });
  });
  tx.finalize();

  return { ...summary, psbt: base64.encode(tx.toPSBT(0)), hex: bytesToHex(tx.extract()), txid: tx.id };
}

/**
 * The txid (lower-case hex, display order) of the transaction a PSBT describes, computed on this device: double
 * SHA-256 of its unsigned serialization without script signatures and witnesses. For the segwit inputs this wallet
 * signs (P2WPKH, and the P2WSH of a DFX Ultra account) the script signature stays empty, so this is the txid of the
 * signed transaction as well. A PSBT that cannot be read is `invalid-psbt`.
 */
export function bitcoinPsbtTxid(psbt: string | Uint8Array): string {
  return bytesToHex(sha256(sha256(parsePsbt(psbt).unsignedTx)).reverse());
}

/** The txid (lower-case hex, display order) of a raw transaction in hex; `undefined` when it does not decode. */
export function rawTransactionTxid(hex: string): string | undefined {
  try {
    return bytesToHex(previousTxid(RawTx.decode(hexToBytes(hex)) as unknown as PreviousTransaction));
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------------

/**
 * Decodes the PSBT (version 0) with `@scure/btc-signer`. `Transaction.fromPSBT` refuses an input whose `witnessUtxo`
 * differs from output `vout` of its `nonWitnessUtxo`, or whose final `nonWitnessUtxo` does not hash to its txid, like
 * any malformed PSBT; when it refuses, {@link checkPreviousOutputs} looks for these mismatches on the raw bytes, so
 * that they are not reported as `invalid-psbt`.
 *
 * Version 2 (BIP-370) is refused: `@scure/btc-signer` reads PSBT_IN_PREVIOUS_TXID in display order instead of the
 * internal byte order BIP-370 specifies, so it would sign another outpoint than a conforming builder names, and it
 * cannot write a signed version 2 transaction as version 0.
 */
export function parsePsbt(psbt: string | Uint8Array): Transaction {
  let bytes: Uint8Array;
  let tx: Transaction;
  try {
    bytes = isBytes(psbt) ? psbt : base64.decode(psbt);
  } catch (error) {
    throw new WalletError('invalid-psbt', 'The PSBT could not be parsed', { cause: error });
  }
  try {
    tx = Transaction.fromPSBT(bytes);
  } catch (error) {
    checkPreviousOutputs(bytes);
    throw new WalletError('invalid-psbt', 'The PSBT could not be parsed', { cause: error });
  }
  if (tx.opts.PSBTVersion !== 0) {
    throw new WalletError('invalid-psbt', `PSBT version ${tx.opts.PSBTVersion} is not supported, only version 0`);
  }
  return tx;
}

/** The fields of a previous transaction (`nonWitnessUtxo`) the checks use; `@scure/btc-signer`'s decoding has them. */
interface PreviousTransaction {
  version: number;
  /** `txid` in display (big-endian) order. */
  inputs: { txid: Uint8Array; index: number; finalScriptSig: Uint8Array; sequence: number }[];
  outputs: { amount: bigint; script: Uint8Array }[];
  lockTime: number;
}

/** A transaction as `RawTx` decodes it, with its witnesses (one item list per input; absent without the segwit flag). */
interface SignedTransaction extends PreviousTransaction {
  witnesses?: Uint8Array[][];
}

/** An input as read from the raw PSBT by {@link readPsbtInputs}. */
interface RawPsbtInput {
  /** Display (big-endian) order. */
  txid: Uint8Array;
  index: number;
  witnessUtxo?: { script: Uint8Array; amount: bigint };
  previous?: PreviousTransaction;
}

const PSBT_MAGIC = Uint8Array.of(0x70, 0x73, 0x62, 0x74, 0xff);

/**
 * Runs the previous-transaction checks of {@link provenAmount} on every input of a raw PSBT that `@scure/btc-signer`
 * refused, if it carries both a witness UTXO and a previous transaction, so that a previous transaction of another
 * txid is refused with `previous-transaction-mismatch` and a witness UTXO that differs from the spent output with
 * `previous-output-mismatch` instead of `invalid-psbt`. A PSBT this reader cannot read passes without a refusal and
 * stays `invalid-psbt`.
 */
function checkPreviousOutputs(psbt: Uint8Array): void {
  readPsbtInputs(psbt).forEach((input, i) => {
    if (input.witnessUtxo && input.previous) {
      provenAmount(i, input.txid, input.index, input.witnessUtxo, input.previous);
    }
  });
}

/**
 * The outpoints, witness UTXOs and previous transactions of the inputs of a version 0 PSBT (BIP-174), read without
 * any validation beyond the encoding. Returns no inputs for bytes it cannot read, and for a PSBT without an unsigned
 * transaction (such as version 2).
 */
function readPsbtInputs(psbt: Uint8Array): RawPsbtInput[] {
  try {
    const reader = new ByteReader(psbt);
    if (!equalBytes(reader.bytes(PSBT_MAGIC.length), PSBT_MAGIC)) return [];
    let outpoints: { txid: Uint8Array; index: number }[] = [];
    for (const [key, value] of reader.map()) {
      // PSBT_GLOBAL_UNSIGNED_TX
      if (key === '00') outpoints = decodeTransaction(value).inputs;
    }
    const inputs: RawPsbtInput[] = [];
    for (const { txid, index } of outpoints) {
      const input: RawPsbtInput = { txid, index };
      for (const [key, value] of reader.map()) {
        switch (key) {
          case '00': // PSBT_IN_NON_WITNESS_UTXO
            input.previous = decodeTransaction(value);
            break;
          case '01': {
            // PSBT_IN_WITNESS_UTXO: amount, then the script with its length
            const utxo = new ByteReader(value);
            input.witnessUtxo = { amount: utxo.u64(), script: utxo.varBytes() };
            break;
          }
        }
      }
      inputs.push(input);
    }
    return inputs;
  } catch {
    return [];
  }
}

/** A raw transaction, with or without witness data (BIP-144); the witnesses are skipped. Trailing bytes are ignored. */
function decodeTransaction(raw: Uint8Array): PreviousTransaction {
  const reader = new ByteReader(raw);
  const version = reader.uint(4);
  let inputCount = reader.compactSize();
  // BIP-144: an input count of zero is the segwit marker, followed by the flag byte and the real input count.
  const segwit = inputCount === 0;
  if (segwit) {
    reader.bytes(1);
    inputCount = reader.compactSize();
  }
  const inputs: PreviousTransaction['inputs'] = [];
  for (let i = 0; i < inputCount; i++) {
    inputs.push({
      txid: Uint8Array.from(reader.bytes(32)).reverse(),
      index: reader.uint(4),
      finalScriptSig: reader.varBytes(),
      sequence: reader.uint(4),
    });
  }
  const outputs: PreviousTransaction['outputs'] = [];
  const outputCount = reader.compactSize();
  for (let i = 0; i < outputCount; i++) outputs.push({ amount: reader.u64(), script: reader.varBytes() });
  if (segwit) {
    for (let i = 0; i < inputCount; i++) {
      const items = reader.compactSize();
      for (let j = 0; j < items; j++) reader.varBytes();
    }
  }
  return { version, inputs, outputs, lockTime: reader.uint(4) };
}

/**
 * Sequential little-endian reads that throw at the end of the data. `compactSize()`, `varBytes()` and `map()` consume
 * at least one byte each, so every loop over the data that starts with one of them ends.
 */
class ByteReader {
  private readonly data: Uint8Array;
  private offset = 0;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  bytes(length: number): Uint8Array {
    const end = this.offset + length;
    if (end > this.data.length) throw new Error('Unexpected end of data');
    const bytes = this.data.subarray(this.offset, end);
    this.offset = end;
    return bytes;
  }

  uint(width: number): number {
    const bytes = this.bytes(width);
    let value = 0;
    for (let i = width - 1; i >= 0; i--) value = value * 256 + bytes[i];
    return value;
  }

  u64(): bigint {
    const bytes = this.bytes(8);
    return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true);
  }

  /** Bitcoin's CompactSize: one byte below 0xfd, else 0xfd/0xfe/0xff followed by 2/4/8 bytes. */
  compactSize(): number {
    const first = this.uint(1);
    return first < 0xfd ? first : this.uint(2 ** (first - 0xfc));
  }

  varBytes(): Uint8Array {
    return this.bytes(this.compactSize());
  }

  /** A PSBT key-value map up to its 0x00 separator; keys as lowercase hex (one-byte key types are two digits). */
  map(): [string, Uint8Array][] {
    const entries: [string, Uint8Array][] = [];
    for (let key = this.varBytes(); key.length > 0; key = this.varBytes()) {
      entries.push([bytesToHex(key), this.varBytes()]);
    }
    return entries;
  }
}

/** An input of the PSBT: the own key that signs it and the amount proven by its previous transaction. */
interface OwnInput {
  key: OwnBitcoinKey;
  amount: bigint;
}

/**
 * Whether the PSBT must name every own key by its BIP-32 derivation: for every account but a `KeyRing`, whose own
 * addresses may also be found by searching them (wallet-api's passkey PSBTs carry no derivation).
 */
function strict(keys: BitcoinAccountKeys): boolean {
  return !(keys instanceof KeyRing);
}

/** The own key and the proven amount of every input, in input order. */
function ownInputs(keys: BitcoinAccountKeys, tx: Transaction, scan?: number): OwnInput[] {
  if (tx.inputsLength === 0) throw new WalletError('invalid-psbt', 'The PSBT has no inputs');
  if (tx.outputsLength === 0) throw new WalletError('invalid-psbt', 'The PSBT has no outputs');
  const fingerprint = masterFingerprint(keys);
  const owned: OwnInput[] = [];
  // Input index by outpoint: an output spent twice would be counted twice in the inputs and so in the fee.
  const outpoints = new Map<string, number>();
  for (let i = 0; i < tx.inputsLength; i++) {
    const input = tx.getInput(i);
    const outpoint = `${bytesToHex(input.txid as Uint8Array)}:${input.index as number}`;
    const first = outpoints.get(outpoint);
    if (first !== undefined) {
      throw new WalletError('invalid-psbt', `Input ${i} spends output ${outpoint} like input ${first}`);
    }
    outpoints.set(outpoint, i);
    if (input.sighashType !== undefined && input.sighashType !== SigHash.ALL) {
      throw new WalletError('unsupported-sighash', `Input ${i} asks for sighash type ${input.sighashType}`);
    }
    // Signature data of someone else would end up in the witness instead of the wallet's own signature. A version 0
    // PSBT decodes the empty scriptSig of the unsigned transaction as an empty `finalScriptSig`.
    if (nonEmpty(input.partialSig) || nonEmpty(input.finalScriptSig) || nonEmpty(input.finalScriptWitness)) {
      throw new WalletError('invalid-psbt', `Input ${i} already carries signature data`);
    }
    const witnessUtxo = input.witnessUtxo;
    if (!witnessUtxo || !isP2wpkhScript(witnessUtxo.script)) {
      throw new WalletError('foreign-input', `Input ${i} is not a P2WPKH output with a witness UTXO`);
    }
    const amount = provenAmount(i, input.txid as Uint8Array, input.index as number, witnessUtxo, input.nonWitnessUtxo);
    const keyHash = witnessUtxo.script.subarray(2);
    const named = fromDerivation(keys, input.bip32Derivation, keyHash, fingerprint);
    if (!named && strict(keys)) {
      // A watch-only account's signer finds its key only through the derivation; a search would hide its absence.
      if (findBitcoinKeyByHash(keys, keyHash, scan)) {
        throw new WalletError('missing-derivation', `Input ${i} carries no BIP-32 derivation of this account`);
      }
      throw new WalletError('foreign-input', `Input ${i} does not belong to this wallet`);
    }
    const key = named ?? findBitcoinKeyByHash(keys, keyHash, scan);
    if (!key) throw new WalletError('foreign-input', `Input ${i} does not belong to this wallet`);
    owned.push({ key, amount });
  }
  return owned;
}

/**
 * The own key of every output (`undefined` for a foreign one): named by its derivation, or found by searching the
 * account's addresses. For a strict account an output to the change chain without a derivation is
 * `missing-derivation`: its signer could not tell the change from a payment to someone else. An output to the receive
 * chain without one is a payment to an own address (wallet-api never names the destination): it stays `undefined`, so
 * the signer shows it as a payment like any other destination.
 */
function ownOutputs(keys: BitcoinAccountKeys, tx: Transaction, scan?: number): (OwnBitcoinKey | undefined)[] {
  const fingerprint = masterFingerprint(keys);
  const result: (OwnBitcoinKey | undefined)[] = [];
  for (let i = 0; i < tx.outputsLength; i++) {
    const output = tx.getOutput(i);
    const script = output.script as Uint8Array;
    if (!isP2wpkhScript(script)) {
      result.push(undefined);
      continue;
    }
    const keyHash = script.subarray(2);
    const named = fromDerivation(keys, output.bip32Derivation, keyHash, fingerprint);
    if (named || !strict(keys)) {
      result.push(named ?? findBitcoinKeyByHash(keys, keyHash, scan));
      continue;
    }
    const found = findBitcoinKeyByHash(keys, keyHash, scan);
    if (found?.chain === 1) {
      throw new WalletError('missing-derivation', `Output ${i} pays this account's change chain without a derivation`);
    }
    result.push(undefined);
  }
  return result;
}

/**
 * The amount of input `i`, proven by its previous transaction (`nonWitnessUtxo`): the transaction must hash to the
 * input's txid, and its output `vout` must equal the witness UTXO in script and amount. The witness UTXO alone is a
 * claim of whoever built the PSBT, and a segwit v0 signature commits to nothing but the amount of its own input.
 * `txid` is in display (big-endian) order. Used on the raw PSBT by {@link checkPreviousOutputs} and on the decoded one
 * by {@link ownInputs}.
 */
export function provenAmount(
  i: number,
  txid: Uint8Array,
  vout: number,
  witnessUtxo: { script: Uint8Array; amount: bigint },
  previous: PreviousTransaction | undefined,
): bigint {
  if (!previous) {
    throw new WalletError(
      'missing-previous-transaction',
      `Input ${i} carries no previous transaction (nonWitnessUtxo); its amount cannot be verified`,
    );
  }
  if (!equalBytes(previousTxid(previous), txid)) {
    throw new WalletError(
      'previous-transaction-mismatch',
      `The previous transaction of input ${i} is not transaction ${bytesToHex(txid)}`,
    );
  }
  const output = previous.outputs[vout];
  if (!output || !equalBytes(output.script, witnessUtxo.script) || output.amount !== witnessUtxo.amount) {
    throw new WalletError(
      'previous-output-mismatch',
      `The witness UTXO of input ${i} differs from output ${vout} of its previous transaction`,
    );
  }
  return output.amount;
}

/**
 * The txid of a previous transaction in display order: double SHA-256 of its serialization without witness data
 * (version, inputs, outputs, locktime), whether or not the PSBT carried it with witnesses.
 */
function previousTxid(tx: PreviousTransaction): Uint8Array {
  return sha256(sha256(withoutWitness(tx))).reverse();
}

/** The serialization of a transaction without witness data: version, inputs, outputs and locktime. */
function withoutWitness(tx: PreviousTransaction): Uint8Array {
  const parts: Uint8Array[] = [uint32(tx.version), compactSize(tx.inputs.length)];
  for (const input of tx.inputs) {
    // The decoded txid is in display order; the serialization is little-endian.
    parts.push(Uint8Array.from(input.txid).reverse(), uint32(input.index));
    parts.push(compactSize(input.finalScriptSig.length), input.finalScriptSig, uint32(input.sequence));
  }
  parts.push(compactSize(tx.outputs.length));
  for (const output of tx.outputs) {
    parts.push(uint64(output.amount), compactSize(output.script.length), output.script);
  }
  parts.push(uint32(tx.lockTime));
  return concatBytes(...parts);
}

/**
 * The shortest signature (DER and sighash byte) counted for an input of the payment a cancellation replaces: 68 bytes.
 * This package signs with 71 or 72 bytes; 68 or fewer needs r and s together to start with 24 zero bits, about 1 in 16
 * million per input. Counting it shorter makes {@link ReplacedBitcoinPayment.vsize} a lower bound.
 */
export const REPLACED_MIN_SIGNATURE_LENGTH = 68;
/** The longest low-S signature with its sighash byte: 72 bytes, as `estimateBitcoinVsize` counts it. */
export const REPLACED_MAX_SIGNATURE_LENGTH = 72;

/**
 * The payment a cancellation replaces, as this device proved it from its signed transaction. Its size is counted from
 * its serialization without witnesses, which its txid commits to, and one P2WPKH witness `[signature, public key]` per
 * input (every input is an own P2WPKH output the replacement's PSBT proves), never from the witnesses the transaction
 * wallet-api sent carries: those are not covered by the txid, so they could make it look larger or smaller.
 */
export interface ReplacedBitcoinPayment {
  /** Its inputs minus its outputs, in satoshis. */
  fee: bigint;
  /**
   * Lower bound of its virtual size, with signatures of {@link REPLACED_MIN_SIGNATURE_LENGTH} bytes: so `fee / vsize`
   * is an upper bound of the fee rate it paid (what a limit of the replacement's fee may use).
   */
  vsize: number;
  /** Upper bound of its virtual size, with signatures of {@link REPLACED_MAX_SIGNATURE_LENGTH} bytes. */
  maxVsize: number;
}

/** vsize of a transaction with `stripped` witness-free bytes and one P2WPKH witness per input, signatures of `sig`. */
function p2wpkhVsize(stripped: number, inputs: number, sig: number): number {
  // Marker and flag (2 weight units), and per input: item count, signature length, signature, key length, key.
  const witness = 2 + inputs * (1 + 1 + sig + 1 + 33);
  return Math.ceil((stripped * 4 + witness) / 4);
}

/**
 * Proves the payment `txid` that a cancellation replaces from its signed transaction (`originalTransaction` of
 * wallet-api's prepared cancellation), with code `cancel-mismatch` for every refusal:
 * - the transaction must decode and hash to `txid` (double SHA-256 of its serialization without witnesses), so it is
 *   the payment the user chose to cancel and nothing else;
 * - its inputs must be exactly `spent`, the inputs of the replacement, each once: the replacement conflicts with the
 *   payment (it spends every input of it, which also makes it a valid replacement) and the amount of every input of
 *   the payment is one the replacement's PSBT proves by the input's previous transaction;
 * - its fee is the sum of those amounts minus its outputs, and may not be negative;
 * - the wallet signed it: every input has an empty scriptSig and a P2WPKH witness `[signature, public key]` whose
 *   key is the one of the output it spends (`script` of `spent`, which the replacement's PSBT proves), and whose
 *   signature is a low-S DER signature with SIGHASH_ALL, valid for the BIP-143 digest of the payment with the proven
 *   amount. Otherwise wallet-api could name the txid of a transaction it made up that spends the wallet's outputs with
 *   any fee;
 * - its vsize is bounded from its witness-free serialization ({@link ReplacedBitcoinPayment}).
 */
export function proveReplacedBitcoinPayment(
  raw: string,
  txid: string,
  spent: readonly { txid: string; vout: number; amount: bigint; script: string }[],
): ReplacedBitcoinPayment {
  const fail = (message: string): never => {
    throw new WalletError('cancel-mismatch', message);
  };
  let tx: SignedTransaction | undefined;
  try {
    tx = RawTx.decode(hexToBytes(raw)) as unknown as SignedTransaction;
  } catch {
    fail('The replaced payment is no transaction');
  }
  const payment = tx as SignedTransaction;
  const stripped = withoutWitness(payment);
  if (bytesToHex(sha256(sha256(stripped)).reverse()) !== txid.toLowerCase()) {
    fail(`The replaced payment is not transaction ${txid}`);
  }
  const outputs = new Map(
    spent.map((input) => [
      `${input.txid.toLowerCase()}:${input.vout}`,
      { amount: input.amount, script: hexToBytes(input.script) },
    ]),
  );
  if (outputs.size !== spent.length || payment.inputs.length !== spent.length) {
    fail('The cancellation does not spend exactly the inputs of the payment');
  }
  let inputs = 0n;
  const seen = new Set<string>();
  const previous = payment.inputs.map((input, i) => {
    const key = `${bytesToHex(input.txid)}:${input.index}`;
    const output = outputs.get(key);
    if (output === undefined || seen.has(key)) {
      fail(`Input ${i} of the payment is not an input of the cancellation; its amount cannot be verified`);
    }
    seen.add(key);
    inputs += (output as { amount: bigint }).amount;
    return output as { amount: bigint; script: Uint8Array };
  });
  const paid = payment.outputs.reduce((sum, output) => sum + output.amount, 0n);
  if (paid > inputs) fail('The payment pays out more than its inputs');
  // The wallet signed it. Without this, wallet-api could name the txid of a transaction it made up that spends the
  // same outputs with any fee, and the cancellation would have to outbid that fee.
  let unsigned: Transaction | undefined;
  try {
    // Its scripts may be of any kind; `@scure/btc-signer` refuses only a version other than -1 to 3 (its option
    // `allowUnknownVersion` refuses every version), which no payment of this wallet has.
    unsigned = Transaction.fromRaw(stripped, {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
      disableScriptCheck: true,
    });
  } catch {
    fail(`The replaced payment has version ${payment.version}`);
  }
  payment.inputs.forEach((input, i) => {
    const { amount, script } = previous[i];
    if (input.finalScriptSig.length > 0) fail(`Input ${i} of the payment carries a scriptSig`);
    const witness = payment.witnesses?.[i];
    if (witness?.length !== 2) fail(`Input ${i} of the payment is not signed with a P2WPKH witness`);
    const [signature, publicKey] = witness as Uint8Array[];
    const keyHash = script.subarray(2);
    if (!isP2wpkhScript(script) || publicKey.length !== 33 || !equalBytes(hash160(publicKey), keyHash)) {
      fail(`Input ${i} of the payment is not signed by the key of the output it spends`);
    }
    const scriptCode = OutScript.encode({ type: 'pkh', hash: keyHash });
    const digest = (unsigned as Transaction).preimageWitnessV0(i, scriptCode, SigHash.ALL, amount);
    if (!validSignature(signature, digest, publicKey)) fail(`The signature of input ${i} of the payment is not valid`);
  });
  return {
    fee: inputs - paid,
    vsize: p2wpkhVsize(stripped.length, payment.inputs.length, REPLACED_MIN_SIGNATURE_LENGTH),
    maxVsize: p2wpkhVsize(stripped.length, payment.inputs.length, REPLACED_MAX_SIGNATURE_LENGTH),
  };
}

export function nonEmpty(value: { length: number } | undefined): boolean {
  return (value?.length ?? 0) > 0;
}

function isP2wpkhScript(script: Uint8Array): boolean {
  return script.length === 22 && script[0] === 0x00 && script[1] === 0x14;
}

function uint32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  // setUint32 takes the value modulo 2^32, so a version decoded as a signed integer is serialized unchanged.
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function uint64(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}

/** Bitcoin's CompactSize; lengths in a PSBT never reach 2^32, so the 9-byte form is not needed. */
function compactSize(value: number): Uint8Array {
  if (value < 0xfd) return Uint8Array.of(value);
  if (value <= 0xffff) return Uint8Array.of(0xfd, value & 0xff, value >>> 8);
  return concatBytes(Uint8Array.of(0xfe), uint32(value));
}

function summarize(
  keys: BitcoinAccountKeys,
  tx: Transaction,
  scan?: number,
  owned = ownInputs(keys, tx, scan),
): BitcoinPsbtSummary {
  const network = keys.bitcoinNetwork;
  const btcNetwork = btcSignerNetwork(network);

  // Amounts as proven by the previous transactions (ownInputs), never the bare witness UTXO claim. A decoded version 0
  // PSBT always names each input's txid and index and each output's script and amount: `Transaction.fromPSBT` takes
  // them from the unsigned transaction.
  const inputs = owned.map(({ key, amount }, i) => {
    const input = tx.getInput(i);
    return {
      txid: bytesToHex(input.txid as Uint8Array),
      vout: input.index as number,
      amount,
      path: keys.bitcoinAddress(key.chain, key.index).path,
      // The P2WPKH script of the output it spends, proven by the previous transaction like the amount.
      script: bytesToHex((input.witnessUtxo as { script: Uint8Array }).script),
    };
  });

  const own = ownOutputs(keys, tx, scan);
  const outputs: BitcoinPsbtOutput[] = [];
  for (let i = 0; i < tx.outputsLength; i++) {
    const output = tx.getOutput(i);
    outputs.push({
      address: outputAddress(tx, i, btcNetwork),
      script: bytesToHex(output.script as Uint8Array),
      amount: output.amount as bigint,
      change: own[i]?.chain === 1,
    });
  }

  const totalIn = inputs.reduce((sum, input) => sum + input.amount, 0n);
  const totalOut = outputs.reduce((sum, output) => sum + output.amount, 0n);
  if (totalOut > totalIn) throw new WalletError('invalid-psbt', 'The outputs exceed the inputs');
  return { network, inputs, outputs, fee: totalIn - totalOut };
}

/**
 * The address of output `i`, or `undefined` if its script has none. `getOutputAddress` throws for a script of a known
 * type with an invalid content (e.g. a taproot key that is not on the curve), which has no address either.
 */
export function outputAddress(tx: Transaction, i: number, network: BTC_NETWORK): string | undefined {
  try {
    return tx.getOutputAddress(i, network);
  } catch {
    return undefined;
  }
}

/** The key named by a BIP-32 derivation entry of this account's master and BIP-84 account, verified by derivation. */
function fromDerivation(
  keys: BitcoinAccountKeys,
  entries: [Uint8Array, { fingerprint: number; path: number[] }][] | undefined,
  keyHash: Uint8Array,
  fingerprint: number,
): OwnBitcoinKey | undefined {
  const account = bip32Path(keys.bitcoinAccount().path);
  for (const [publicKey, { fingerprint: fp, path }] of entries ?? []) {
    if (fp !== fingerprint || path.length !== 5 || !account.every((step, i) => path[i] === step)) continue;
    const [chain, index] = [path[3], path[4]];
    if ((chain !== 0 && chain !== 1) || index >= 0x80000000) continue;
    const derived = keys.bitcoinAddress(chain, index).publicKey;
    if (equalBytes(derived, publicKey) && equalBytes(hash160(derived), keyHash))
      return { chain, index, publicKey: derived };
  }
  return undefined;
}

function derivation(
  keys: BitcoinAccountKeys,
  key: OwnBitcoinKey,
  fingerprint: number,
): [Uint8Array, { fingerprint: number; path: number[] }] {
  return [key.publicKey, { fingerprint, path: bip32Path(keys.bitcoinAddress(key.chain, key.index).path) }];
}

function masterFingerprint(keys: BitcoinAccountKeys): number {
  return parseInt(keys.bitcoinAccount().fingerprint, 16);
}

function satoshis(value: unknown, label: string): bigint {
  const amount = typeof value === 'bigint' ? value : Number.isSafeInteger(value) ? BigInt(value as number) : undefined;
  if (amount === undefined || amount <= 0n || amount > 2_100_000_000_000_000n) {
    throw new WalletError('invalid-amount', `Invalid ${label}: ${String(value)}`);
  }
  return amount;
}

function feeRate(value: unknown): bigint {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_FEE_RATE) {
    throw new WalletError('invalid-fee-rate', `Invalid fee rate: ${String(value)}`);
  }
  return BigInt(Math.ceil(value));
}

/** Bitcoin Core's dust limit at 3 sat/vB: segwit outputs 67 vB spend size, all others 148 vB. */
function dustThreshold(script: Uint8Array): bigint {
  const witness =
    script.length >= 4 &&
    script.length <= 42 &&
    (script[0] === 0x00 || (script[0] >= 0x51 && script[0] <= 0x60)) &&
    script[1] === script.length - 2;
  const outputSize = 8 + 1 + script.length;
  return BigInt((outputSize + (witness ? 67 : 148)) * 3);
}
