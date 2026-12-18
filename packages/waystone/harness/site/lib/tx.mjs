// The faucet's own key and transactions: one BIP-86 style P2TR key (key path only, no script tree), spent with
// SIGHASH_DEFAULT. P2TR key path spends are standard, so the patched node's mempool takes them and the producer mines
// them. The key is synthetic, created per run with a CSPRNG; nothing here prints or returns it.
import { schnorr, secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, hexToBytes, concatBytes } from '@noble/hashes/utils';
import { encodeSegwitAddress, segwitScript } from './bech32.mjs';

const N = secp256k1.CURVE.n;
const G = secp256k1.ProjectivePoint.BASE;
/** Standard dust limit of Core for the largest output type the faucet creates (P2PKH-sized, 546 sats). */
export const DUST_SATS = 546n;

export { bytesToHex, hexToBytes };

export function taggedHash(tag, ...messages) {
  const tagHash = sha256(new TextEncoder().encode(tag));
  return sha256(concatBytes(tagHash, tagHash, ...messages));
}

const sha256d = (bytes) => sha256(sha256(bytes));
const toBig = (bytes) => BigInt(`0x${bytesToHex(bytes)}`);
const to32 = (n) => hexToBytes(n.toString(16).padStart(64, '0'));

export function u32le(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

export function u64le(value) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), true);
  return out;
}

export function compactSize(n) {
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >> 8);
  return concatBytes(Uint8Array.of(0xfe), u32le(n));
}

const varBytes = (bytes) => concatBytes(compactSize(bytes.length), bytes);

/**
 * Serializes `{ version, inputs: [{ txid (hex, display order), vout, sequence, witness }], outputs: [{ amount, script
 * }], lockTime }`; with witness data only when an input has some.
 */
export function serializeTx(tx, withWitness = true) {
  const segwit = withWitness && tx.inputs.some((input) => input.witness.length > 0);
  const parts = [u32le(tx.version)];
  if (segwit) parts.push(Uint8Array.of(0x00, 0x01));
  parts.push(compactSize(tx.inputs.length));
  for (const input of tx.inputs) {
    parts.push(hexToBytes(input.txid).reverse(), u32le(input.vout), Uint8Array.of(0), u32le(input.sequence));
  }
  parts.push(compactSize(tx.outputs.length));
  for (const output of tx.outputs) parts.push(u64le(output.amount), varBytes(output.script));
  if (segwit) {
    for (const input of tx.inputs) parts.push(compactSize(input.witness.length), ...input.witness.map(varBytes));
  }
  parts.push(u32le(tx.lockTime));
  return concatBytes(...parts);
}

export function txidOf(tx) {
  return bytesToHex(sha256d(serializeTx(tx, false)).reverse());
}

/** A P2TR key (BIP-341 key path, BIP-86 tweak without a script tree) for `secret` (32 bytes). */
export function p2trKey(secret, hrp) {
  let d = toBig(secret);
  if (d <= 0n || d >= N) throw new Error('invalid secret key');
  const P = G.multiply(d);
  if (P.toAffine().y & 1n) d = N - d;
  const px = to32(P.toAffine().x);
  // t >= n has a probability below 2^-127; the node would refuse such a key's spends, the faucet would only fail.
  const t = toBig(taggedHash('TapTweak', px)) % N;
  const Q = G.multiply(d).add(G.multiply(t));
  const q = Q.toAffine();
  const tweaked = q.y & 1n ? N - ((d + t) % N) : (d + t) % N;
  const outputKey = to32(q.x);
  return {
    outputKey,
    script: segwitScript(1, outputKey),
    address: encodeSegwitAddress(hrp, 1, outputKey),
    sign: (message) => schnorr.sign(message, to32(tweaked)),
  };
}

export function randomSecret() {
  return secp256k1.utils.randomPrivateKey();
}

/** BIP-341 signature hash of a key path spend with SIGHASH_DEFAULT (no annex). */
export function keyPathSigHash(tx, inputIndex, prevouts) {
  const message = concatBytes(
    Uint8Array.of(0x00, 0x00),
    u32le(tx.version),
    u32le(tx.lockTime),
    sha256(concatBytes(...tx.inputs.map((input) => concatBytes(hexToBytes(input.txid).reverse(), u32le(input.vout))))),
    sha256(concatBytes(...prevouts.map((prevout) => u64le(prevout.amount)))),
    sha256(concatBytes(...prevouts.map((prevout) => varBytes(prevout.script)))),
    sha256(concatBytes(...tx.inputs.map((input) => u32le(input.sequence)))),
    sha256(concatBytes(...tx.outputs.map((output) => concatBytes(u64le(output.amount), varBytes(output.script))))),
    Uint8Array.of(0x00),
    u32le(inputIndex),
  );
  return taggedHash('TapSighash', message);
}

/**
 * Pays `amount` to `toScript` from one coin of `key` (`{ txid, vout, amount }`), the rest minus `fee` back to the key;
 * change below the dust limit goes to the fee. Returns the hex, the txid and the change coin (or undefined).
 */
export function buildPayment({ key, coin, toScript, amount, fee }) {
  const change = coin.amount - amount - fee;
  if (amount < DUST_SATS || change < 0n) throw new Error('insufficient funds');
  const outputs = [{ amount, script: toScript }];
  if (change >= DUST_SATS) outputs.push({ amount: change, script: key.script });
  const tx = {
    version: 2,
    inputs: [{ txid: coin.txid, vout: coin.vout, sequence: 0xfffffffd, witness: [] }],
    outputs,
    lockTime: 0,
  };
  const signature = key.sign(keyPathSigHash(tx, 0, [{ amount: coin.amount, script: key.script }]));
  tx.inputs[0].witness = [signature];
  const txid = txidOf(tx);
  return {
    hex: bytesToHex(serializeTx(tx)),
    txid,
    change: outputs[1] ? { txid, vout: 1, amount: change, height: 0, coinbase: false } : undefined,
  };
}
