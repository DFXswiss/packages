import {
  bytesToHex,
  checkP2mrInput,
  checkWaystoneTripleInput,
  hexToBytes,
  isWaystoneTriplePublicKey,
  loadShrincs,
  parseRawTx,
  parseWaystoneTripleLeaf,
  signWaystoneTripleInput,
  WAYSTONE_TRIPLE_CONTROL_BLOCK_HEX,
  WAYSTONE_TRIPLE_KEY_TYPE,
  WAYSTONE_TRIPLE_KEY_TYPE_BYTE,
  WAYSTONE_TRIPLE_SIGNATURE_BYTES,
  waystoneTripleLeafScript,
  waystoneTripleOutput,
  waystoneTriplePublicKey,
  type RawTx,
  type Shrincs,
} from '../index';
import kat from './fixtures/wayscript-kat.json';

/** The wallet's output against the known-answer file: key type 0x43 and the cases of the group `wallet`. */
const ENTRY = kat.signing[6];
const PUBLIC_KEY = hexToBytes(ENTRY.publicKey);
const SCRIPT = hexToBytes(ENTRY.script);
const KEYS = {
  secp256k1SecretKey: hexToBytes(ENTRY.secretKeys.secp256k1 as string),
  secp521r1SecretKey: hexToBytes(ENTRY.secretKeys.secp521r1 as string),
  shrincsSecretKey: hexToBytes(ENTRY.secretKeys.shrincs as string),
};
const coded = (code: string) => expect.objectContaining({ code });
const change = (bytes: Uint8Array, index: number, value: number) => {
  const copy = bytes.slice();
  copy[index] = value;
  return copy;
};
const caseNamed = (group: string, name: string) => {
  const entry = kat.cases.find((item) => item.group === group && item.name === name);
  if (!entry) throw new Error(`no case ${name}`);
  return {
    tx: parseRawTx(hexToBytes(entry.tx)),
    prevouts: entry.prevouts.map((p) => ({ amount: BigInt(p.amountSats), script: hexToBytes(p.scriptPubKey) })),
  };
};

let shrincs: Shrincs;
beforeAll(async () => {
  shrincs = await loadShrincs();
});

describe('Waystone triple key', () => {
  it('has the public key, script and address of the known-answer file', () => {
    expect(WAYSTONE_TRIPLE_KEY_TYPE_BYTE).toBe(ENTRY.keyType);
    expect(WAYSTONE_TRIPLE_KEY_TYPE).toBe(ENTRY.name);
    expect(waystoneTriplePublicKey(KEYS, PUBLIC_KEY.slice(-48))).toEqual(PUBLIC_KEY);
    expect(bytesToHex(waystoneTripleLeafScript(PUBLIC_KEY))).toBe(ENTRY.script);
    expect(ENTRY.script.startsWith('4c9343') && ENTRY.script.endsWith('ac')).toBe(true);
    const output = waystoneTripleOutput(PUBLIC_KEY);
    expect(bytesToHex(output.leaf.controlBlock)).toBe(WAYSTONE_TRIPLE_CONTROL_BLOCK_HEX);
    expect(bytesToHex(output.scriptPubKey)).toBe(ENTRY.scriptPubKey);
    expect(output.address).toBe(ENTRY.address);
    expect(output.merkleRoot).toEqual(output.leaf.leafHash);
  });

  it('parses exactly its leaf script', () => {
    expect(parseWaystoneTripleLeaf(SCRIPT)).toEqual(PUBLIC_KEY);
    for (const other of [
      SCRIPT.subarray(1),
      change(SCRIPT, 0, 0x4d),
      change(SCRIPT, 1, 0x92),
      change(SCRIPT, 2, 0x03),
      change(SCRIPT, 149, 0xad),
      'script' as unknown as Uint8Array,
    ]) {
      expect(parseWaystoneTripleLeaf(other)).toBeUndefined();
    }
  });

  it('refuses other key types and a SHRINCS key without a stateless part', () => {
    const disabled = PUBLIC_KEY.slice();
    disabled.fill(0, 147 - 32, 147 - 16);
    const { publicKey: secp256k1Only } = kat.signing[0];
    for (const bad of [disabled, hexToBytes(secp256k1Only), PUBLIC_KEY.subarray(1)]) {
      expect(isWaystoneTriplePublicKey(bad)).toBe(false);
      expect(() => waystoneTripleLeafScript(bad)).toThrow(coded('waystone-triple-invalid-key'));
    }
  });
});

describe('Waystone triple spends', () => {
  const valid = () => caseNamed('wallet', 'input 0 of a payment with change');
  const withWitness = (tx: RawTx, witness: Uint8Array[]): RawTx => ({
    ...tx,
    inputs: tx.inputs.map((input, index) => (index === 0 ? { ...input, witness } : input)),
  });

  it('signs the payment of the known-answer file byte for byte', () => {
    const { tx, prevouts } = valid();
    const [expected] = tx.inputs[0].witness;
    const unsigned = { ...tx, inputs: tx.inputs.map((input) => ({ ...input, witness: [] })) };
    const { leaf } = waystoneTripleOutput(PUBLIC_KEY);
    const signing = { tx: unsigned, inputIndex: 0, prevouts, leaf, keys: KEYS, shrincs };
    expect(expected).toHaveLength(WAYSTONE_TRIPLE_SIGNATURE_BYTES);
    expect(signWaystoneTripleInput({ ...signing, auxRand: new Uint8Array(32) })).toEqual(expected);
    const fresh = withWitness(tx, [signWaystoneTripleInput(signing), leaf.script, leaf.controlBlock]);
    expect(checkWaystoneTripleInput(fresh, 0, prevouts, shrincs)).toMatchObject({ valid: true, executed: true });
    const other = { ...leaf, script: leaf.script.subarray(1) };
    expect(() => signWaystoneTripleInput({ ...signing, leaf: other })).toThrow(coded('waystone-triple-invalid-script'));
    // A serialized SHRINCS key whose root was altered signs nothing (sl_root at 48, sf_root at 66).
    for (const at of [48, 66]) {
      const altered = { ...KEYS, shrincsSecretKey: change(KEYS.shrincsSecretKey, at, KEYS.shrincsSecretKey[at] ^ 1) };
      expect(() => signWaystoneTripleInput({ ...signing, keys: altered })).toThrow(coded('shrincs-invalid-key'));
    }
  });

  it('refuses what consensus refuses', () => {
    const { tx, prevouts } = caseNamed('wallet', 'input 0 with the signature of input 1');
    expect(checkWaystoneTripleInput(tx, 0, prevouts, shrincs)).toMatchObject({ error: 'invalid-signature' });
  });

  it.each([
    ['stateful', '0x43: unbalanced depth 2, counter 1'],
    ['key-types', '0x40 shrincs: valid'],
    ['p2mr', 'a leaf version 0xc2 leaf of OP_1'],
    ['p2mr', 'leaf version 0xc0 is undefined and succeeds without execution'],
    ['annexes', '0x01: own annex 506f6e65 to be changed'],
  ])('refuses a spend consensus allows but the wallet never makes: %s, %s', (group, name) => {
    const { tx, prevouts } = caseNamed(group, name);
    expect(checkP2mrInput(tx, 0, prevouts, shrincs).valid).toBe(true);
    expect(checkWaystoneTripleInput(tx, 0, prevouts, shrincs)).toEqual({
      valid: false,
      error: 'invalid-witness-structure',
    });
  });
});
