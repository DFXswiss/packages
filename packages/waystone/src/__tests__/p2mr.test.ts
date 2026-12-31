import { bech32, bech32m } from '@scure/base';
import {
  checkP2mrInput,
  decodeP2mrAddress,
  loadShrincs,
  p2mrAddress,
  p2mrAnnex,
  p2mrScriptPubKey,
  p2mrTree,
  parseRawTx,
  serializeRawTx,
  verifyP2mrControlBlock,
  type P2mrTreeNode,
  type RawTx,
} from '../index';
import { compactSize, isLeafVersion, p2mrRootFromControlBlock, p2mrWitnessProgram } from '../p2mr';
import { MAX_RAW_TX_BYTES, u64le } from '../transaction';
import { bytesToHex, concatBytes, hexToBytes } from '../bytes';
import { WaystoneError } from '../errors';
import kat from './fixtures/waystone-regtest-kat.json';

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(WaystoneError);
    return (error as WaystoneError).code;
  }
  return undefined;
}

const LEAF = { script: hexToBytes(kat.leaves[0].script), leafVersion: 0xc2 };
const ROOT = hexToBytes(kat.merkleRoot);
const SPK = hexToBytes(kat.scriptPubKey);
const PREVOUTS = [{ amount: 100_000n, script: SPK }];
const WITNESS = [hexToBytes(kat.signatureAuxZero), LEAF.script, hexToBytes(kat.leaves[0].controlBlock)];

function katTx(witness: Uint8Array[]): RawTx {
  const tx = parseRawTx(hexToBytes(kat.unsignedTx));
  tx.inputs[0].witness = witness;
  return tx;
}

describe('P2MR construction', () => {
  it('encodes CompactSize at every width and refuses what it cannot encode', () => {
    expect(bytesToHex(compactSize(0xfc))).toBe('fc');
    expect(bytesToHex(compactSize(0xfd))).toBe('fdfd00');
    expect(bytesToHex(compactSize(0xffff))).toBe('fdffff');
    expect(bytesToHex(compactSize(0x10000))).toBe('fe00000100');
    expect(bytesToHex(compactSize(0xffffffff))).toBe('feffffffff');
    expect(code(() => compactSize(0x100000000))).toBe('p2mr-invalid-length');
    expect(code(() => compactSize(-1))).toBe('p2mr-invalid-length');
    expect(code(() => compactSize(1.5))).toBe('p2mr-invalid-length');
  });

  it('takes every byte but the annex tag as a leaf version, odd ones too', () => {
    for (const valid of [0x00, 0xc0, 0xc1, 0xc2, 0xff]) expect(isLeafVersion(valid)).toBe(true);
    for (const invalid of [0x50, 0x100, -2, 0.5, '194']) expect(isLeafVersion(invalid)).toBe(false);
  });

  it('builds no leaf that anyone could spend unless a vector asks for it', () => {
    for (const leafVersion of [0xc0, 0xc1, 0xc3]) {
      const leaf = { script: LEAF.script, leafVersion };
      expect(code(() => p2mrTree(leaf))).toBe('p2mr-undefined-leaf-version');
      expect(code(() => p2mrTree([LEAF, leaf]))).toBe('p2mr-undefined-leaf-version');
      expect(p2mrTree(leaf, { allowUndefinedLeafVersions: true }).leaves[0].controlBlock[0]).toBe(leafVersion);
    }
    for (const leafVersion of [0x50, 0x100]) {
      const leaf = { script: LEAF.script, leafVersion };
      expect(code(() => p2mrTree(leaf, { allowUndefinedLeafVersions: true }))).toBe('p2mr-invalid-leaf-version');
    }
  });

  it('matches the known-answer vector', () => {
    const tree = p2mrTree([LEAF, { script: hexToBytes(kat.leaves[1].script), leafVersion: 0xc2 }]);
    expect(bytesToHex(tree.merkleRoot)).toBe(kat.merkleRoot);
    expect(tree.leaves.map((leaf) => bytesToHex(leaf.controlBlock))).toEqual(
      kat.leaves.map((leaf) => leaf.controlBlock),
    );
    expect(p2mrAddress(tree.merkleRoot, 'regtest')).toBe(kat.address);
    expect(p2mrAddress(tree.merkleRoot, 'testnet4')).toMatch(/^tb1z/);
    expect(decodeP2mrAddress(kat.address)).toEqual({ network: 'regtest', merkleRoot: tree.merkleRoot });
  });

  it('refuses malformed trees', () => {
    expect(code(() => p2mrTree(null as unknown as P2mrTreeNode))).toBe('p2mr-empty-tree');
    expect(code(() => p2mrTree([LEAF, LEAF, LEAF] as unknown as P2mrTreeNode))).toBe('p2mr-invalid-tree');
    expect(code(() => p2mrTree({ script: 'ac', leafVersion: 0xc2 } as unknown as P2mrTreeNode))).toBe(
      'p2mr-invalid-tree',
    );
    expect(code(() => p2mrTree(undefined as unknown as P2mrTreeNode))).toBe('p2mr-empty-tree');
    expect(code(() => p2mrTree([null, LEAF] as unknown as P2mrTreeNode))).toBe('p2mr-invalid-tree');
    let deep: P2mrTreeNode = LEAF;
    for (let depth = 0; depth < 128; depth++) deep = [deep, LEAF];
    expect(p2mrTree(deep).leaves[0].controlBlock).toHaveLength(1 + 32 * 128);
    expect(code(() => p2mrTree([deep, LEAF]))).toBe('p2mr-tree-too-deep');
  });

  it('builds and reads only P2MR scripts and addresses', () => {
    expect(code(() => p2mrScriptPubKey(new Uint8Array(31)))).toBe('p2mr-invalid-root');
    expect(code(() => p2mrAddress(new Uint8Array(33), 'regtest'))).toBe('p2mr-invalid-root');
    expect(p2mrWitnessProgram(SPK)).toEqual(ROOT);
    expect(p2mrWitnessProgram(SPK.slice(1))).toBeUndefined();
    expect(p2mrWitnessProgram(concatBytes(Uint8Array.of(0x51, 0x20), ROOT))).toBeUndefined();
    expect(p2mrWitnessProgram(concatBytes(Uint8Array.of(0x52, 0x21), ROOT))).toBeUndefined();

    const words = bech32m.toWords(ROOT);
    const badPadding = [...words];
    badPadding[badPadding.length - 1] |= 1;
    for (const address of [
      'not an address',
      bech32.encode('bcrt', [2, ...words]),
      bech32m.encode('ltc', [2, ...words]),
      bech32m.encode('bcrt', [1, ...words]),
      bech32m.encode('bcrt', [2, ...bech32m.toWords(new Uint8Array(20))]),
      bech32m.encode('bcrt', [2, ...badPadding]),
    ]) {
      expect(code(() => decodeP2mrAddress(address))).toBe('p2mr-invalid-address');
    }
  });

  it('checks control blocks', () => {
    const controlBlock = hexToBytes(kat.leaves[0].controlBlock);
    expect(verifyP2mrControlBlock(ROOT, controlBlock, LEAF.script)).toBe(true);
    expect(verifyP2mrControlBlock(ROOT, Uint8Array.of(0xc3, ...controlBlock.slice(1)), LEAF.script)).toBe(false);
    expect(verifyP2mrControlBlock(new Uint8Array(32), controlBlock, LEAF.script)).toBe(false);
    expect(verifyP2mrControlBlock(ROOT, controlBlock.slice(1), LEAF.script)).toBe(false);
    expect(p2mrRootFromControlBlock(new Uint8Array(0), LEAF.script)).toBeUndefined();
    expect(p2mrRootFromControlBlock(new Uint8Array(1 + 32 * 129).fill(0xc2), LEAF.script)).toBeUndefined();
  });

  it('finds an annex only in a P2MR input with at least two witness elements', () => {
    const annex = Uint8Array.of(0x50);
    expect(p2mrAnnex(SPK, [LEAF.script, annex])).toBe(annex);
    expect(p2mrAnnex(SPK, [annex])).toBeUndefined();
    expect(p2mrAnnex(SPK, [annex, LEAF.script])).toBeUndefined();
    expect(p2mrAnnex(SPK, [annex, new Uint8Array(0)])).toBeUndefined();
    expect(p2mrAnnex(SPK, [])).toBeUndefined();
    expect(p2mrAnnex(Uint8Array.of(0x51, ...SPK.slice(1)), [LEAF.script, annex])).toBeUndefined();
  });
});

describe('raw transactions', () => {
  it('round-trips with and without witness', () => {
    const tx = katTx(WITNESS);
    const signed = serializeRawTx(tx);
    expect(bytesToHex(serializeRawTx(parseRawTx(signed)))).toBe(bytesToHex(signed));
    expect(bytesToHex(serializeRawTx(tx, false))).toBe(kat.unsignedTx);
    expect(bytesToHex(u64le(0x0102030405060708n))).toBe('0807060504030201');
  });

  it('reads CompactSize prefixes of 3 and 5 bytes and refuses non-minimal ones', () => {
    const tx = katTx([]);
    tx.inputs[0].scriptSig = new Uint8Array(0xfd);
    expect(parseRawTx(serializeRawTx(tx)).inputs[0].scriptSig).toHaveLength(0xfd);
    tx.inputs[0].scriptSig = new Uint8Array(0x10000);
    expect(parseRawTx(serializeRawTx(tx)).inputs[0].scriptSig).toHaveLength(0x10000);

    const unsigned = kat.unsignedTx;
    // The input count (01) written as fd0100, fe01000000 and ff0100000000000000.
    // fe00001000 is minimal but larger than any transaction the codec reads.
    for (const prefix of ['fd0100', 'fe01000000', 'ff0100000000000000', 'fe00001000']) {
      const bytes = hexToBytes(unsigned.slice(0, 8) + prefix + unsigned.slice(10));
      expect(code(() => parseRawTx(bytes))).toBe('p2mr-invalid-transaction');
    }
  });

  it('refuses malformed transactions', () => {
    const unsigned = kat.unsignedTx;
    const cases = [
      '02000000', // ends before the input count
      '020000000002', // marker without flag 01
      '0200000000', // marker without flag
      '02000000000100', // input count 0
      unsigned.slice(0, -2), // truncated
      unsigned + '00', // trailing byte
      unsigned.slice(0, 8) + '0001' + unsigned.slice(8, -8) + '00' + '00000000', // marker but no witness
    ];
    for (const hex of cases) expect(code(() => parseRawTx(hexToBytes(hex)))).toBe('p2mr-invalid-transaction');
    expect(code(() => parseRawTx(new Uint8Array(MAX_RAW_TX_BYTES + 1)))).toBe('p2mr-invalid-transaction');
  });
});

// Every rule of a spend is covered by the known-answer file (wayscript-kat.test.ts).
describe('P2MR spend', () => {
  it('accepts the known-answer witness and reports what was checked', async () => {
    const shrincs = await loadShrincs();
    expect(checkP2mrInput(katTx(WITNESS), 0, PREVOUTS, shrincs)).toEqual({
      valid: true,
      leafVersion: 0xc2,
      merkleRoot: ROOT,
      executed: true,
    });
    const undefinedLeaf = p2mrTree(
      { script: Uint8Array.of(0x6a), leafVersion: 0xc0 },
      { allowUndefinedLeafVersions: true },
    );
    const prevouts = [{ amount: 1n, script: p2mrScriptPubKey(undefinedLeaf.merkleRoot) }];
    expect(checkP2mrInput(katTx([Uint8Array.of(0x6a), Uint8Array.of(0xc0)]), 0, prevouts, shrincs)).toMatchObject({
      valid: true,
      executed: false,
    });
    const other = [{ amount: 1n, script: Uint8Array.of(0x51) }];
    expect(checkP2mrInput(katTx(WITNESS), 0, other, shrincs)).toEqual({ valid: false, error: 'not-p2mr-output' });
  });

  it('throws for calls that name no input of the transaction', async () => {
    const shrincs = await loadShrincs();
    expect(code(() => checkP2mrInput(katTx(WITNESS), 0, [], shrincs))).toBe('p2mr-invalid-prevouts');
    for (const index of [1, -1, 0.5]) {
      expect(code(() => checkP2mrInput(katTx(WITNESS), index, PREVOUTS, shrincs))).toBe('p2mr-invalid-input-index');
    }
  });
});
