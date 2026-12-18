import { schnorr } from '@noble/curves/secp256k1';
import { bech32, bech32m } from '@scure/base';
import {
  checkP2mrInput,
  decodeP2mrAddress,
  p2mrAddress,
  p2mrLeafHash,
  p2mrOutput,
  p2mrScriptPubKey,
  p2mrSigHash,
  p2mrTree,
  parseRawTx,
  serializeRawTx,
  signP2mrChecksigLeaf,
  verifyP2mrControlBlock,
  type P2mrTreeNode,
  type RawTx,
} from '../index';
import { compactSize, isLeafVersion, p2mrRootFromControlBlock, p2mrWitnessProgram } from '../waystone/p2mr';
import { checksigLeafKey, checksigLeafScript, p2mrSigMsg } from '../waystone/p2mr-spend';
import { MAX_RAW_TX_BYTES, u64le } from '../waystone/transaction';
import { bytesToHex, concatBytes, hexToBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import kat from './fixtures/waystone-regtest-kat.json';

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    return (error as WalletError).code;
  }
  return undefined;
}

const LEAF = { script: hexToBytes(kat.leaves[0].script), leafVersion: 0xc0 };
const ROOT = hexToBytes(kat.merkleRoot);
const SPK = hexToBytes(kat.scriptPubKey);
const PREVOUTS = [{ amount: 100_000n, script: SPK }];

function katTx(witness: Uint8Array[]): RawTx {
  const tx = parseRawTx(hexToBytes(kat.unsignedTx));
  tx.inputs[0].witness = witness;
  return tx;
}

function katWitness(signature = hexToBytes(kat.signatureAuxZero)): Uint8Array[] {
  return [signature, LEAF.script, hexToBytes(kat.leaves[0].controlBlock)];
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

  it('accepts only even leaf version bytes', () => {
    expect(isLeafVersion(0xc0)).toBe(true);
    expect(isLeafVersion(0xfe)).toBe(true);
    expect(isLeafVersion(0xc1)).toBe(false);
    expect(isLeafVersion(0x100)).toBe(false);
    expect(isLeafVersion(-2)).toBe(false);
    expect(isLeafVersion('192')).toBe(false);
    expect(code(() => p2mrLeafHash(0xc1, LEAF.script))).toBe('p2mr-invalid-leaf-version');
  });

  it('matches the known-answer vector of the reference implementations', () => {
    const tree = p2mrTree([LEAF, { script: hexToBytes(kat.leaves[1].script), leafVersion: 0xc0 }]);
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
    expect(code(() => p2mrTree({ script: 'ac', leafVersion: 0xc0 } as unknown as P2mrTreeNode))).toBe(
      'p2mr-invalid-tree',
    );
    expect(code(() => p2mrTree(undefined as unknown as P2mrTreeNode))).toBe('p2mr-empty-tree');
    expect(code(() => p2mrTree([null, LEAF] as unknown as P2mrTreeNode))).toBe('p2mr-invalid-tree');
    let deep: P2mrTreeNode = LEAF;
    for (let depth = 0; depth < 128; depth++) deep = [deep, LEAF];
    expect(p2mrTree(deep).leaves[0].controlBlock).toHaveLength(1 + 32 * 128);
    expect(code(() => p2mrTree([deep, LEAF]))).toBe('p2mr-tree-too-deep');
    expect(p2mrOutput({ scriptTree: LEAF, internalPubkey: null }).leaves).toHaveLength(1);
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
    expect(verifyP2mrControlBlock(ROOT, Uint8Array.of(0xc0, ...controlBlock.slice(1)), LEAF.script)).toBe(false);
    expect(verifyP2mrControlBlock(new Uint8Array(32), controlBlock, LEAF.script)).toBe(false);
    expect(verifyP2mrControlBlock(ROOT, controlBlock.slice(1), LEAF.script)).toBe(false);
    expect(p2mrRootFromControlBlock(new Uint8Array(0), LEAF.script)).toBeUndefined();
    expect(p2mrRootFromControlBlock(new Uint8Array(1 + 32 * 129).fill(0xc1), LEAF.script)).toBeUndefined();
  });
});

describe('raw transactions', () => {
  it('round-trips with and without witness', () => {
    const tx = katTx(katWitness());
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

describe('P2MR spend', () => {
  const sigInput = (tx: RawTx, hashType = 0) => ({
    tx,
    inputIndex: 0,
    prevouts: PREVOUTS,
    hashType,
    leafHash: hexToBytes(kat.leaves[0].leafHash),
  });

  it('computes the signature message of the known-answer vector', () => {
    expect(bytesToHex(p2mrSigMsg(sigInput(katTx([]))))).toBe(kat.sigMsg);
    expect(bytesToHex(p2mrSigHash(sigInput(katTx([]))))).toBe(kat.sigHash);
  });

  it('refuses signature messages BIP-341 does not define', () => {
    const tx = katTx([]);
    expect(code(() => p2mrSigMsg(sigInput(tx, 0x80)))).toBe('p2mr-invalid-hash-type');
    expect(code(() => p2mrSigMsg({ ...sigInput(tx), prevouts: [] }))).toBe('p2mr-invalid-prevouts');
    for (const inputIndex of [-1, 1, 0.5]) {
      expect(code(() => p2mrSigMsg({ ...sigInput(tx), inputIndex }))).toBe('p2mr-invalid-input-index');
    }
    expect(code(() => p2mrSigMsg(sigInput({ ...tx, outputs: [] }, 0x03)))).toBe('p2mr-invalid-hash-type');
  });

  it('signs with the hash type byte unless SIGHASH_DEFAULT, and with fresh randomness by default', () => {
    const privateKey = hexToBytes(kat.privateKey);
    expect(bytesToHex(signP2mrChecksigLeaf(sigInput(katTx([])), privateKey, new Uint8Array(32)))).toBe(
      kat.signatureAuxZero,
    );
    const all = signP2mrChecksigLeaf(sigInput(katTx([]), 0x01), privateKey);
    expect(all).toHaveLength(65);
    expect(all[64]).toBe(0x01);
    expect(checkP2mrInput(katTx(katWitness(all)), 0, PREVOUTS)).toMatchObject({ valid: true });
    const single = signP2mrChecksigLeaf(sigInput(katTx([]), 0x83), privateKey);
    expect(checkP2mrInput(katTx(katWitness(single)), 0, PREVOUTS)).toMatchObject({ valid: true });
  });

  it('accepts the known-answer witness and refuses a tampered one', () => {
    expect(checkP2mrInput(katTx(katWitness()), 0, PREVOUTS)).toEqual({
      valid: true,
      leafVersion: 0xc0,
      merkleRoot: ROOT,
    });
    const tampered = hexToBytes(kat.signatureAuxZero);
    tampered[0] ^= 1;
    expect(checkP2mrInput(katTx(katWitness(tampered)), 0, PREVOUTS)).toMatchObject({
      valid: false,
      error: 'invalid-signature',
    });
    const otherKey = schnorr.sign(hexToBytes(kat.sigHash), hexToBytes('11'.repeat(32)), new Uint8Array(32));
    expect(checkP2mrInput(katTx(katWitness(otherKey)), 0, PREVOUTS)).toMatchObject({ error: 'invalid-signature' });
  });

  it('answers the first rule a witness breaks', () => {
    const witness = katWitness();
    const signature = witness[0];
    const cases: [Uint8Array[], string][] = [
      [[concatBytes(signature, Uint8Array.of(0x00)), witness[1], witness[2]], 'invalid-hash-type'],
      [[concatBytes(signature, Uint8Array.of(0x04)), witness[1], witness[2]], 'invalid-hash-type'],
      [[signature.slice(1), witness[1], witness[2]], 'invalid-signature'],
      [[new Uint8Array(0), witness[1], witness[2]], 'missing-signature'],
      [[signature, signature, witness[1], witness[2]], 'unsupported-script'],
    ];
    for (const [stack, error] of cases) {
      expect(checkP2mrInput(katTx(stack), 0, PREVOUTS)).toMatchObject({ valid: false, error });
    }

    // A tree whose spent leaf is no `<key> OP_CHECKSIG` script.
    const other = p2mrTree([{ script: Uint8Array.of(0x51), leafVersion: 0xc0 }, LEAF]);
    const otherSpk = p2mrScriptPubKey(other.merkleRoot);
    const tx = katTx([Uint8Array.of(0x51), other.leaves[0].controlBlock]);
    expect(checkP2mrInput(tx, 0, [{ amount: 1n, script: otherSpk }])).toMatchObject({ error: 'unsupported-script' });

    expect(checkP2mrInput(katTx(witness), 0, [{ amount: 1n, script: Uint8Array.of(0x51) }])).toEqual({
      valid: false,
      error: 'not-p2mr-output',
    });
  });

  it('refuses SIGHASH_SINGLE without an output at the input index', () => {
    const privateKey = hexToBytes(kat.privateKey);
    const tx = katTx([]);
    const signature = concatBytes(schnorr.sign(hexToBytes(kat.sigHash), privateKey), Uint8Array.of(0x03));
    const noOutputs: RawTx = { ...tx, outputs: [], inputs: [{ ...tx.inputs[0], witness: katWitness(signature) }] };
    expect(checkP2mrInput(noOutputs, 0, PREVOUTS)).toMatchObject({ valid: false, error: 'invalid-hash-type' });
  });

  it('throws for calls that name no input of the transaction', () => {
    expect(code(() => checkP2mrInput(katTx(katWitness()), 0, []))).toBe('p2mr-invalid-prevouts');
    expect(code(() => checkP2mrInput(katTx(katWitness()), 1, PREVOUTS))).toBe('p2mr-invalid-input-index');
    expect(code(() => checkP2mrInput(katTx(katWitness()), -1, PREVOUTS))).toBe('p2mr-invalid-input-index');
    expect(code(() => checkP2mrInput(katTx(katWitness()), 0.5, PREVOUTS))).toBe('p2mr-invalid-input-index');
  });

  it('recognizes only the exact CHECKSIG leaf', () => {
    expect(checksigLeafKey(LEAF.script)).toEqual(hexToBytes(kat.publicKey));
    expect(checksigLeafKey(LEAF.script.slice(1))).toBeUndefined();
    expect(checksigLeafKey(Uint8Array.of(0x21, ...LEAF.script.slice(1)))).toBeUndefined();
    expect(checksigLeafKey(Uint8Array.of(...LEAF.script.slice(0, -1), 0xad))).toBeUndefined();
    expect(code(() => checksigLeafScript(new Uint8Array(33)))).toBe('p2mr-invalid-key');
  });
});
