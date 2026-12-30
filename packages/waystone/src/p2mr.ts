import { bech32m } from '@scure/base';
import { concatBytes, equalBytes } from './bytes';
import { WaystoneError } from './errors';
import { taggedHash } from './tagged-hash';

/** The Bitcoin networks a P2MR address can name. */
export type BitcoinNetwork = 'mainnet' | 'testnet4' | 'regtest';

/** The bech32m human-readable part of each network. */
export const BITCOIN_HRP: Readonly<Record<BitcoinNetwork, string>> = Object.freeze({
  mainnet: 'bc',
  testnet4: 'tb',
  regtest: 'bcrt',
});

/**
 * Pay-to-Merkle-Root as the Waystone draft defines it (`WAYSTONE_SPECS.waystone`): a SegWit version 2 output whose
 * 32-byte witness program is the Merkle root of a script tree. Leaf and branch hashes are those of BIP 341. The control
 * block is the leaf version, the whole byte, followed by the Merkle path: no internal key and no parity bit.
 */

/** The witness version of P2MR outputs. */
export const P2MR_WITNESS_VERSION = 2;

/** The one leaf version with rules: Wayscript. A leaf of any other version, 0xc0 included, is spent without them. */
export const WAYSCRIPT_LEAF_VERSION = 0xc2;

/** The first byte of an annex. */
export const ANNEX_TAG = 0x50;

/** The deepest leaf a control block may name (the Merkle path has at most 128 hashes). */
export const P2MR_MAX_DEPTH = 128;

/** One leaf of a script tree: its script and its leaf version (any byte but 0x50). */
export interface P2mrLeafInput {
  script: Uint8Array;
  leafVersion: number;
}

/** A script tree: a leaf, or a branch of exactly two subtrees. */
export type P2mrTreeNode = P2mrLeafInput | readonly [P2mrTreeNode, P2mrTreeNode];

/** One leaf of a built tree, with everything a spend of it needs. */
export interface P2mrLeaf extends P2mrLeafInput {
  leafHash: Uint8Array;
  /** The leaf version followed by the Merkle path, the sibling closest to the leaf first. */
  controlBlock: Uint8Array;
}

/** A built tree: its Merkle root (the witness program) and its leaves from left to right. */
export interface P2mrTree {
  merkleRoot: Uint8Array;
  leaves: P2mrLeaf[];
}

/** One spent output: its value and scriptPubKey. */
export interface P2mrPrevout {
  amount: bigint;
  script: Uint8Array;
}

/** Bitcoin CompactSize of `n`. */
export function compactSize(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new WaystoneError('p2mr-invalid-length');
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >>> 8);
  if (n <= 0xffffffff) return Uint8Array.of(0xfe, n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, n >>> 24);
  throw new WaystoneError('p2mr-invalid-length');
}

/**
 * Whether an output may be built with `leafVersion`. Odd values are leaf versions too. 0x50 is refused: a control block
 * that starts with it is read as the annex unless the witness carries another annex after it.
 */
export function isLeafVersion(leafVersion: unknown): leafVersion is number {
  return (
    Number.isInteger(leafVersion) &&
    (leafVersion as number) >= 0 &&
    (leafVersion as number) <= 0xff &&
    leafVersion !== ANNEX_TAG
  );
}

/** `hash_TapLeaf(leafVersion || compact_size(len(script)) || script)`. */
export function p2mrLeafHash(leafVersion: number, script: Uint8Array): Uint8Array {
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

/** Options of a tree. */
export interface P2mrTreeOptions {
  /**
   * Accept leaf versions without rules. Anyone who knows such a leaf and its Merkle path can spend the output, so this
   * is for test vectors only.
   */
  allowUndefinedLeafVersions?: boolean;
}

function buildNode(node: P2mrTreeNode, depth: number, options: P2mrTreeOptions): BuiltNode {
  if (depth > P2MR_MAX_DEPTH) throw new WaystoneError('p2mr-tree-too-deep');
  if (Array.isArray(node)) {
    if (node.length !== 2) throw new WaystoneError('p2mr-invalid-tree');
    const left = buildNode(node[0], depth + 1, options);
    const right = buildNode(node[1], depth + 1, options);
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
  if (!isLeafVersion(leaf.leafVersion)) throw new WaystoneError('p2mr-invalid-leaf-version');
  if (leaf.leafVersion !== WAYSCRIPT_LEAF_VERSION && !options.allowUndefinedLeafVersions) {
    throw new WaystoneError('p2mr-undefined-leaf-version');
  }
  const leafHash = p2mrLeafHash(leaf.leafVersion, leaf.script);
  return { hash: leafHash, leaves: [{ leaf, leafHash, path: [] }] };
}

/**
 * Builds a script tree: its Merkle root and every leaf with its control block. A leaf version other than 0xc2 is refused
 * (`p2mr-undefined-leaf-version`) unless the options accept it, and a leaf deeper than 128 is too (`p2mr-tree-too-deep`).
 */
export function p2mrTree(tree: P2mrTreeNode, options: P2mrTreeOptions = {}): P2mrTree {
  if (tree === null || tree === undefined) throw new WaystoneError('p2mr-empty-tree');
  const built = buildNode(tree, 0, options);
  return {
    merkleRoot: built.hash,
    leaves: built.leaves.map(({ leaf, leafHash, path }) => ({
      script: leaf.script,
      leafVersion: leaf.leafVersion,
      leafHash,
      controlBlock: concatBytes(Uint8Array.of(leaf.leafVersion), ...path),
    })),
  };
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

/** The annex of an input: the last of at least two witness elements of a P2MR spend, when it starts with 0x50. */
export function p2mrAnnex(scriptPubKey: Uint8Array, witness: readonly Uint8Array[]): Uint8Array | undefined {
  const last = witness[witness.length - 1];
  const hasAnnex = witness.length >= 2 && last[0] === ANNEX_TAG && p2mrWitnessProgram(scriptPubKey) !== undefined;
  return hasAnnex ? last : undefined;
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
 * The Merkle root a control block and a leaf script commit to, or undefined when the control block is not `1 + 32 * m`
 * bytes with `m` at most 128.
 */
export function p2mrRootFromControlBlock(controlBlock: Uint8Array, script: Uint8Array): Uint8Array | undefined {
  const m = (controlBlock.length - 1) / 32;
  if (controlBlock.length < 1 || !Number.isInteger(m) || m > P2MR_MAX_DEPTH) return undefined;
  let k = p2mrLeafHash(controlBlock[0], script);
  for (let j = 0; j < m; j++) k = p2mrBranchHash(k, controlBlock.subarray(1 + 32 * j, 33 + 32 * j));
  return k;
}

/** Whether a leaf and its control block commit to `merkleRoot`. */
export function verifyP2mrControlBlock(merkleRoot: Uint8Array, controlBlock: Uint8Array, script: Uint8Array): boolean {
  const root = p2mrRootFromControlBlock(controlBlock, script);
  return root !== undefined && equalBytes(root, merkleRoot);
}
