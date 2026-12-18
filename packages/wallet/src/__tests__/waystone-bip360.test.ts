import { readFileSync } from 'fs';
import { join } from 'path';
import { sha256 } from '@noble/hashes/sha2';
import {
  checkP2mrInput,
  decodeP2mrAddress,
  p2mrAddress,
  p2mrLeafHash,
  p2mrOutput,
  p2mrScriptPubKey,
  p2mrSigHash,
  parseRawTx,
  serializeRawTx,
  signP2mrChecksigLeaf,
  verifyP2mrControlBlock,
  type P2mrPrevout,
  type P2mrTreeNode,
} from '../index';
import { p2mrSigMsg } from '../waystone/p2mr-spend';
import { bytesToHex, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

// The BIP-360 vectors, unchanged (fixtures/bip360/README.md). Through the package root, as a consumer uses it.
const FIXTURES = join(__dirname, 'fixtures', 'bip360');
const PINNED: Record<string, string> = {
  'p2mr_construction.json': '6d14251b5812b8c1c990f473db8014aeda892bbbd7fa91659fab116e0e05cdf5',
  'p2mr_pqc_construction.json': 'a576c784a52dcd0cf93437c2783dffd34a622cff2c4dfbc61d319eeccc16f758',
  'p2mr_spending.json': '99f1e3eaf672f1b19370503ac037edd191a54d95692a3aa67e0dc552794ed49e',
};

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as T;
}

interface VectorLeaf {
  id: number;
  script: string;
  leafVersion: number;
}
type VectorTree = VectorLeaf | VectorTree[];

interface ConstructionVector {
  id: string;
  given: { internalPubkey?: string; scriptTree: VectorTree | null };
  intermediary: { leafHashes?: string[]; merkleRoot?: string | null };
  expected: { scriptPubKey?: string; bip350Address?: string; scriptPathControlBlocks?: string[]; error?: string };
}

interface SpendingInput {
  given: {
    txinIndex: number;
    scriptTree: VectorTree;
    leafId: number;
    privkey: string | null;
    hashType: number | null;
    annex: string | null;
  };
  intermediary: {
    leafHash: string;
    merkleRoot: string;
    controlBlock: string;
    sigMsg: string | null;
    sigHash: string | null;
  };
  expected: { witness: string[] };
  comment: string;
}

interface SpendingVectors {
  scriptPathSpending: {
    given: { rawUnsignedTx: string; utxosSpent: { scriptPubKey: string; amountSats: number }[] };
    inputSpending: SpendingInput[];
    auxiliary: { fullySignedTx: string };
  }[];
  invalidSpending: {
    id: string;
    given: { rawTx: string; utxoSpent: { scriptPubKey: string; amountSats: number } };
    expected: { error: string };
  }[];
}

function tree(node: VectorTree): P2mrTreeNode {
  if (Array.isArray(node)) return [tree(node[0]), tree(node[1])];
  return { script: hexToBytes(node.script), leafVersion: node.leafVersion };
}

function leavesInOrder(node: VectorTree): VectorLeaf[] {
  return Array.isArray(node) ? node.flatMap(leavesInOrder) : [node];
}

function prevouts(utxos: { scriptPubKey: string; amountSats: number }[]): P2mrPrevout[] {
  return utxos.map((utxo) => ({ amount: BigInt(utxo.amountSats), script: hexToBytes(utxo.scriptPubKey) }));
}

function errorCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return (error as WalletError).code;
  }
  return undefined;
}

describe('BIP-360 vector files', () => {
  it.each(Object.entries(PINNED))('%s is the pinned file', (name, hash) => {
    expect(bytesToHex(sha256(new Uint8Array(readFileSync(join(FIXTURES, name)))))).toBe(hash);
  });
});

describe.each(['p2mr_construction.json', 'p2mr_pqc_construction.json'])('BIP-360 construction vectors (%s)', (file) => {
  const vectors = fixture<{ test_vectors: ConstructionVector[] }>(file).test_vectors;

  it.each(vectors.map((vector) => [vector.id, vector] as const))('%s', (_id, vector) => {
    const scriptTree = vector.given.scriptTree === null ? null : tree(vector.given.scriptTree);
    if (vector.expected.error) {
      const code = errorCode(() => p2mrOutput({ scriptTree, internalPubkey: vector.given.internalPubkey }));
      const expected = vector.given.internalPubkey ? 'p2mr-internal-key' : 'p2mr-empty-tree';
      expect(code).toBe(expected);
      return;
    }
    const built = p2mrOutput({ scriptTree });
    expect(bytesToHex(built.merkleRoot)).toBe(vector.intermediary.merkleRoot);
    expect(built.leaves.map((leaf) => bytesToHex(leaf.leafHash))).toEqual(vector.intermediary.leafHashes);
    expect(built.leaves.map((leaf) => bytesToHex(leaf.controlBlock))).toEqual(vector.expected.scriptPathControlBlocks);
    expect(bytesToHex(p2mrScriptPubKey(built.merkleRoot))).toBe(vector.expected.scriptPubKey);
    expect(p2mrAddress(built.merkleRoot, 'mainnet')).toBe(vector.expected.bip350Address);
    expect(decodeP2mrAddress(vector.expected.bip350Address as string)).toEqual({
      network: 'mainnet',
      merkleRoot: built.merkleRoot,
    });
    for (const leaf of built.leaves) {
      expect(verifyP2mrControlBlock(built.merkleRoot, leaf.controlBlock, leaf.script)).toBe(true);
    }
  });
});

describe('BIP-360 script path spending vectors', () => {
  const vectors = fixture<SpendingVectors>('p2mr_spending.json');
  const cases = vectors.scriptPathSpending.flatMap((group) =>
    group.inputSpending.map((input) => [input.comment, group, input] as const),
  );

  it.each(cases)('%s', (_comment, group, input) => {
    const { txinIndex, scriptTree, leafId, privkey, hashType, annex } = input.given;
    const built = p2mrOutput({ scriptTree: tree(scriptTree) });
    const position = leavesInOrder(scriptTree).findIndex((leaf) => leaf.id === leafId);
    const leaf = built.leaves[position];
    expect(bytesToHex(leaf.leafHash)).toBe(input.intermediary.leafHash);
    expect(bytesToHex(built.merkleRoot)).toBe(input.intermediary.merkleRoot);
    expect(bytesToHex(leaf.controlBlock)).toBe(input.intermediary.controlBlock);

    const unsigned = parseRawTx(hexToBytes(group.given.rawUnsignedTx));
    expect(bytesToHex(serializeRawTx(unsigned))).toBe(group.given.rawUnsignedTx);
    const spent = prevouts(group.given.utxosSpent);
    if (privkey !== null && hashType !== null) {
      const sigInput = {
        tx: unsigned,
        inputIndex: txinIndex,
        prevouts: spent,
        hashType,
        leafHash: p2mrLeafHash(leaf.leafVersion, leaf.script),
        annex: annex === null ? undefined : hexToBytes(annex),
      };
      expect(bytesToHex(p2mrSigMsg(sigInput))).toBe(input.intermediary.sigMsg);
      expect(bytesToHex(p2mrSigHash(sigInput))).toBe(input.intermediary.sigHash);
      const signature = signP2mrChecksigLeaf(sigInput, hexToBytes(privkey), new Uint8Array(32));
      expect(bytesToHex(signature)).toBe(input.expected.witness[0]);
    }

    const signed = parseRawTx(hexToBytes(group.auxiliary.fullySignedTx));
    expect(bytesToHex(serializeRawTx(signed))).toBe(group.auxiliary.fullySignedTx);
    expect(signed.inputs[txinIndex].witness.map(bytesToHex)).toEqual(input.expected.witness);
    const check = checkP2mrInput(signed, txinIndex, spent);
    if (leaf.leafVersion === 0xc0) {
      expect(check).toEqual({ valid: true, leafVersion: 0xc0, merkleRoot: built.merkleRoot });
    } else {
      // BIP-360 leaves an unknown leaf version unencumbered; the experiment refuses to judge it (fail closed).
      expect(check).toMatchObject({ valid: false, error: 'unsupported-leaf-version', leafVersion: leaf.leafVersion });
    }
  });
});

describe('BIP-360 invalid spending vectors', () => {
  const ERRORS: Record<string, string> = {
    'invalid signature': 'invalid-signature',
    'witness program mismatch': 'witness-program-mismatch',
    'invalid control byte': 'invalid-control-byte',
    'fewer than two witness elements': 'fewer-than-two-witness-elements',
    'annex with fewer than two remaining witness elements': 'annex-with-fewer-than-two-remaining-elements',
    'invalid control block size': 'invalid-control-block-size',
    'empty witness': 'empty-witness',
    'invalid hash type': 'invalid-hash-type',
    'missing signature': 'missing-signature',
  };
  const vectors = fixture<SpendingVectors>('p2mr_spending.json').invalidSpending;

  it('maps every expected error of the vectors', () => {
    for (const vector of vectors) expect(ERRORS[vector.expected.error]).toBeDefined();
  });

  it.each(vectors.map((vector) => [vector.id, vector] as const))('%s', (_id, vector) => {
    const tx = parseRawTx(hexToBytes(vector.given.rawTx));
    const check = checkP2mrInput(tx, 0, prevouts([vector.given.utxoSpent]));
    expect(check.valid).toBe(false);
    expect(check).toMatchObject({ error: ERRORS[vector.expected.error] });
  });
});
