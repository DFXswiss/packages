// P2MR outputs of one leaf and secp256k1 signatures of Wayscript (key type 0x01) for smoke.mjs and queue-proof.mjs,
// written from the drafts of ../../sources.json and independent of the version of @dfx.swiss/waystone. Spends with the
// triple key 0x43 are proven by ../../regtest-node/scenario.mjs. The keys are synthetic.
import { schnorr } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import { concatBytes } from '@noble/hashes/utils';
import { encodeSegwitAddress, segwitScript } from '../lib/bech32.mjs';
import { HRP } from '../lib/network.mjs';
import { compactSize, hexToBytes, taggedHash, u32le, u64le } from '../lib/tx.mjs';

export const WAYSCRIPT_LEAF = 0xc2;
const SIGHASH_ALL = 0x01;
const varBytes = (bytes) => concatBytes(compactSize(bytes.length), bytes);

/** The P2MR output whose tree is the single leaf `script`: the root is the leaf hash, the control block one byte. */
export function p2mrOutput(script, leafVersion = WAYSCRIPT_LEAF) {
  const leafHash = taggedHash('TapLeaf', Uint8Array.of(leafVersion), varBytes(script));
  return {
    leafScript: script,
    leafHash,
    controlBlock: Uint8Array.of(leafVersion),
    script: segwitScript(2, leafHash),
    address: encodeSegwitAddress(HRP, 2, leafHash),
  };
}

/** The leaf `<publicKey> OP_CHECKSIG` for a key of at most 75 bytes. */
export const checksigScript = (publicKey) =>
  concatBytes(Uint8Array.of(publicKey.length), publicKey, Uint8Array.of(0xac));

/** The message m of a Wayscript signature: SIGHASH_ALL, a single-leaf tree, no input with an annex. */
export function wayscriptSigHash({ tx, inputIndex, prevouts, leafHash, publicKey }) {
  const all = (items, bytes) => sha256(concatBytes(...items.map(bytes)));
  return taggedHash(
    'TapSighash',
    Uint8Array.of(0x01, SIGHASH_ALL),
    u32le(tx.version),
    u32le(tx.lockTime),
    all(tx.inputs, (input) => concatBytes(hexToBytes(input.txid).reverse(), u32le(input.vout))),
    all(prevouts, (prevout) => u64le(prevout.amount)),
    all(prevouts, (prevout) => varBytes(prevout.script)),
    all(tx.inputs, (input) => u32le(input.sequence)),
    all(tx.inputs, () => Uint8Array.of(0x00)),
    all(tx.outputs, (output) => concatBytes(u64le(output.amount), varBytes(output.script))),
    Uint8Array.of(0x02),
    u32le(inputIndex),
    taggedHash('TapLeafPath', leafHash),
    publicKey,
    u32le(0xffffffff),
  );
}

/** A synthetic key of type 0x01 and its P2MR output; `sign` answers the witness of input `inputIndex`. */
export function secp256k1Output() {
  const secret = schnorr.utils.randomPrivateKey();
  const publicKey = concatBytes(Uint8Array.of(0x01), schnorr.getPublicKey(secret));
  const output = p2mrOutput(checksigScript(publicKey));
  return {
    ...output,
    sign(tx, inputIndex, prevouts) {
      const message = wayscriptSigHash({ tx, inputIndex, prevouts, leafHash: output.leafHash, publicKey });
      const signature = concatBytes(schnorr.sign(message, secret), Uint8Array.of(SIGHASH_ALL));
      return [signature, output.leafScript, output.controlBlock];
    },
  };
}
