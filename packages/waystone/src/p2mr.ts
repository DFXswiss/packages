import { schnorr } from '@noble/curves/secp256k1';
import { bech32m } from '@scure/base';
import { concatBytes, equalBytes } from './bytes';
import { WaystoneError } from './errors';

/** The Bitcoin networks a P2MR address can name. */
export type BitcoinNetwork = 'mainnet' | 'testnet4' | 'regtest';

/** The bech32m human-readable part of each network. */
export const BITCOIN_HRP: Readonly<Record<BitcoinNetwork, string>> = Object.freeze({
  mainnet: 'bc',
  testnet4: 'tb',
  regtest: 'bcrt',
});

/**
 * Pay-to-Merkle-Root (BIP-360 v0.13.0, see `sources.ts`): a SegWit version 2 output whose 32-byte witness program is
 * the BIP-341 Merkle root of a script tree, without an internal key. Leaf hash, branch hash and the leaf version byte
 * are those of BIP-341; the control block is the control byte (leaf version with the low bit set) and the Merkle path,
 * without the internal key of P2TR.
 */

/** The witness version of P2MR outputs. */
export const P2MR_WITNESS_VERSION = 2;

/** The leaf version of BIP-342 tapscript. */
export const TAPSCRIPT_LEAF_VERSION = 0xc0;

/** The deepest leaf a control block may name (BIP-360, "Script Validation"). */
export const P2MR_MAX_DEPTH = 128;

/** One leaf of a script tree: its script and its leaf version (an even byte). */
export interface P2mrLeafInput {
  script: Uint8Array;
  leafVersion: number;
}

/** A script tree: a leaf, or a branch of exactly two subtrees. */
export type P2mrTreeNode = P2mrLeafInput | readonly [P2mrTreeNode, P2mrTreeNode];

/** One leaf of a built tree, with everything a spend of it needs. */
export interface P2mrLeaf extends P2mrLeafInput {
  leafHash: Uint8Array;
  /** The control byte (`leafVersion | 1`) followed by the Merkle path, the sibling closest to the leaf first. */
  controlBlock: Uint8Array;
}

/** A built tree: its Merkle root (the witness program) and its leaves from left to right. */
export interface P2mrTree {
  merkleRoot: Uint8Array;
  leaves: P2mrLeaf[];
}

/** BIP-340 tagged hash. */
export function taggedHash(tag: string, ...messages: Uint8Array[]): Uint8Array {
  return schnorr.utils.taggedHash(tag, ...messages);
}

/** Bitcoin CompactSize of `n`. */
export function compactSize(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new WaystoneError('p2mr-invalid-length');
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >>> 8);
  if (n <= 0xffffffff) return Uint8Array.of(0xfe, n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, n >>> 24);
  throw new WaystoneError('p2mr-invalid-length');
}

/** Whether `leafVersion` is a byte with its low bit clear, as BIP-341 requires of a leaf version. */
export function isLeafVersion(leafVersion: unknown): leafVersion is number {
  return (
    Number.isInteger(leafVersion) &&
    (leafVersion as number) >= 0 &&
    (leafVersion as number) <= 0xfe &&
    ((leafVersion as number) & 1) === 0
  );
}

/** `hash_TapLeaf(leafVersion || compact_size(len(script)) || script)`. */
export function p2mrLeafHash(leafVersion: number, script: Uint8Array): Uint8Array {
  if (!isLeafVersion(leafVersion)) throw new WaystoneError('p2mr-invalid-leaf-version');
  return taggedHash('TapLeaf', Uint8Array.of(leafVersion), compactSize(script.length), script);
}

/** `hash_TapBranch` of two child hashes in lexicographic order. */
export function p2mrBranchHash(a: Uint8Array, b: Uint8Array): Uint8Array {
  return compareBytes(a, b) < 0 ? taggedHash('TapBranch', a, b) : taggedHash('TapBranch', b, a);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

interface BuiltNode {
  hash: Uint8Array;
  leaves: { leaf: P2mrLeafInput; leafHash: Uint8Array; path: Uint8Array[] }[];
}

function buildNode(node: P2mrTreeNode, depth: number): BuiltNode {
  if (depth > P2MR_MAX_DEPTH) throw new WaystoneError('p2mr-tree-too-deep');
  if (Array.isArray(node)) {
    if (node.length !== 2) throw new WaystoneError('p2mr-invalid-tree');
    const left = buildNode(node[0], depth + 1);
    const right = buildNode(node[1], depth + 1);
    return {
      hash: p2mrBranchHash(left.hash, right.hash),
      leaves: [
        ...left.leaves.map((entry) => ({ ...entry, path: [...entry.path, right.hash] })),
        ...right.leaves.map((entry) => ({ ...entry, path: [...entry.path, left.hash] })),
      ],
    };
  }
  const leaf = node as P2mrLeafInput;
  if (!(leaf?.script instanceof Uint8Array)) throw new WaystoneError('p2mr-invalid-tree');
  const leafHash = p2mrLeafHash(leaf.leafVersion, leaf.script);
  return { hash: leafHash, leaves: [{ leaf, leafHash, path: [] }] };
}

/** Builds a script tree: its Merkle root and every leaf with its control block. */
export function p2mrTree(tree: P2mrTreeNode): P2mrTree {
  if (tree === null || tree === undefined) throw new WaystoneError('p2mr-empty-tree');
  const built = buildNode(tree, 0);
  return {
    merkleRoot: built.hash,
    leaves: built.leaves.map(({ leaf, leafHash, path }) => ({
      script: leaf.script,
      leafVersion: leaf.leafVersion,
      leafHash,
      controlBlock: concatBytes(Uint8Array.of(leaf.leafVersion | 1), ...path),
    })),
  };
}

/**
 * The output of a tree as BIP-360 defines it. A P2MR output has no internal key, so a construction that names one is
 * refused (`p2mr-internal-key`), and so is one without a tree (`p2mr-empty-tree`).
 */
export function p2mrOutput(input: { scriptTree: P2mrTreeNode | null; internalPubkey?: unknown }): P2mrTree {
  if (input.internalPubkey !== undefined && input.internalPubkey !== null) throw new WaystoneError('p2mr-internal-key');
  return p2mrTree(input.scriptTree as P2mrTreeNode);
}

/** `OP_2 OP_PUSHBYTES_32 <merkleRoot>`. */
export function p2mrScriptPubKey(merkleRoot: Uint8Array): Uint8Array {
  if (merkleRoot.length !== 32) throw new WaystoneError('p2mr-invalid-root');
  return concatBytes(Uint8Array.of(0x52, 0x20), merkleRoot);
}

/** The Merkle root of a P2MR scriptPubKey, or undefined for any other script. */
export function p2mrWitnessProgram(scriptPubKey: Uint8Array): Uint8Array | undefined {
  if (scriptPubKey.length !== 34 || scriptPubKey[0] !== 0x52 || scriptPubKey[1] !== 0x20) return undefined;
  return scriptPubKey.slice(2);
}

/** The bech32m address of a P2MR output (`bc1z`, `tb1z`, `bcrt1z`). */
export function p2mrAddress(merkleRoot: Uint8Array, network: BitcoinNetwork): string {
  if (merkleRoot.length !== 32) throw new WaystoneError('p2mr-invalid-root');
  return bech32m.encode(BITCOIN_HRP[network], [P2MR_WITNESS_VERSION, ...bech32m.toWords(merkleRoot)]);
}

/** The network and Merkle root of a P2MR address; `p2mr-invalid-address` for anything else. */
export function decodeP2mrAddress(address: string): { network: BitcoinNetwork; merkleRoot: Uint8Array } {
  let decoded: { prefix: string; words: number[] };
  try {
    decoded = bech32m.decode(address as `${string}1${string}`);
  } catch (cause) {
    throw new WaystoneError('p2mr-invalid-address', undefined, { cause });
  }
  const network = (Object.keys(BITCOIN_HRP) as BitcoinNetwork[]).find((key) => BITCOIN_HRP[key] === decoded.prefix);
  if (!network || decoded.words[0] !== P2MR_WITNESS_VERSION) throw new WaystoneError('p2mr-invalid-address');
  let merkleRoot: Uint8Array;
  try {
    merkleRoot = bech32m.fromWords(decoded.words.slice(1));
  } catch (cause) {
    throw new WaystoneError('p2mr-invalid-address', undefined, { cause });
  }
  if (merkleRoot.length !== 32) throw new WaystoneError('p2mr-invalid-address');
  return { network, merkleRoot };
}

/**
 * The Merkle root a control block and a leaf commit to (BIP-360, "Script Validation"), or undefined when the control
 * block is not `1 + 32 * m` bytes with `m` at most 128.
 */
export function p2mrRootFromControlBlock(controlBlock: Uint8Array, script: Uint8Array): Uint8Array | undefined {
  const m = (controlBlock.length - 1) / 32;
  if (controlBlock.length < 1 || !Number.isInteger(m) || m > P2MR_MAX_DEPTH) return undefined;
  let k = p2mrLeafHash(controlBlock[0] & 0xfe, script);
  for (let j = 0; j < m; j++) k = p2mrBranchHash(k, controlBlock.subarray(1 + 32 * j, 33 + 32 * j));
  return k;
}

/** Whether a leaf and its control block commit to `merkleRoot`. */
export function verifyP2mrControlBlock(merkleRoot: Uint8Array, controlBlock: Uint8Array, script: Uint8Array): boolean {
  const root = p2mrRootFromControlBlock(controlBlock, script);
  return root !== undefined && (controlBlock[0] & 1) === 1 && equalBytes(root, merkleRoot);
}
