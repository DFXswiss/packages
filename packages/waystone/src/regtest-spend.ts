import { sha256 } from '@noble/hashes/sha2';
import { concatBytes, utf8ToBytes } from './bytes';
import {
  p2mrAddress,
  p2mrScriptPubKey,
  p2mrTree,
  TAPSCRIPT_LEAF_VERSION,
  type P2mrLeafInput,
  type P2mrTree,
} from './p2mr';
import { checksigLeafScript, p2mrSigHash, type P2mrPrevout } from './p2mr-spend';
import type { RawTx } from './transaction';

/**
 * The synthetic regtest spend of the Waystone experiment: a P2MR output of a two-leaf tree and an unsigned spend of a
 * prevout that is on no chain (txid `SHA256("dfx.swiss/waystone-regtest/synthetic-prevout/v1" || root)`, 100000 sats)
 * through leaf 0, paying 99000 sats back to the same output plus an OP_RETURN marker. wallet-api builds the same spend
 * from the same rules; nothing of it is ever broadcast.
 */

export const WAYSTONE_REGTEST_PREVOUT_SATS = 100_000n;
export const WAYSTONE_REGTEST_OUTPUT_SATS = 99_000n;
const PREVOUT_TAG = 'dfx.swiss/waystone-regtest/synthetic-prevout/v1';
const MARKER = 'dfx-waystone-regtest-experiment';

/** `144 OP_CHECKSEQUENCEVERIFY OP_DROP`, the prefix of the second leaf. */
export const CSV_144_DROP = Uint8Array.of(0x02, 0x90, 0x00, 0xb2, 0x75);

export interface WaystoneRegtestSpend {
  tree: P2mrTree;
  scriptPubKey: Uint8Array;
  address: string;
  tx: RawTx;
  prevouts: P2mrPrevout[];
  /** The signature hash of leaf 0 for the spend's hash type and key version. */
  sigHash: Uint8Array;
}

/**
 * The output of two leaves and the synthetic spend of leaf 0, with its signature hash for `hashType` and `keyVersion`
 * (`key_version` of the BIP-342 extension).
 */
export function syntheticRegtestSpend(
  leaves: readonly [P2mrLeafInput, P2mrLeafInput],
  hashType: number,
  keyVersion: number,
): WaystoneRegtestSpend {
  const tree = p2mrTree(leaves);
  const scriptPubKey = p2mrScriptPubKey(tree.merkleRoot);
  const marker = utf8ToBytes(MARKER);
  const tx: RawTx = {
    version: 2,
    inputs: [
      {
        txid: sha256(concatBytes(utf8ToBytes(PREVOUT_TAG), tree.merkleRoot)),
        vout: 0,
        scriptSig: new Uint8Array(0),
        sequence: 0xfffffffd,
        witness: [],
      },
    ],
    outputs: [
      { amount: WAYSTONE_REGTEST_OUTPUT_SATS, script: scriptPubKey },
      { amount: 0n, script: concatBytes(Uint8Array.of(0x6a, marker.length), marker) },
    ],
    lockTime: 0,
  };
  const prevouts = [{ amount: WAYSTONE_REGTEST_PREVOUT_SATS, script: scriptPubKey }];
  const sigHash = p2mrSigHash({ tx, inputIndex: 0, prevouts, hashType, keyVersion, leafHash: tree.leaves[0].leafHash });
  return { tree, scriptPubKey, address: p2mrAddress(tree.merkleRoot, 'regtest'), tx, prevouts, sigHash };
}

/**
 * The BIP-360 regtest spend for an x-only key: leaf 0 `<key> OP_CHECKSIG`, leaf 1 `144 OP_CHECKSEQUENCEVERIFY OP_DROP
 * <key> OP_CHECKSIG`, both leaf version 0xc0, SIGHASH_DEFAULT.
 */
export function waystoneRegtestSpend(xOnlyKey: Uint8Array): WaystoneRegtestSpend {
  const checksig = checksigLeafScript(xOnlyKey);
  return syntheticRegtestSpend(
    [
      { script: checksig, leafVersion: TAPSCRIPT_LEAF_VERSION },
      { script: concatBytes(CSV_144_DROP, checksig), leafVersion: TAPSCRIPT_LEAF_VERSION },
    ],
    0x00,
    0x00,
  );
}
