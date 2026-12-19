import { schnorr } from '@noble/curves/secp256k1';
import {
  CSV_144_DROP,
  WAYSTONE_DEMO_KEY_TYPES,
  WAYSTONE_DEMO_LEAF_VERSION,
  WaystoneError,
  bytesToHex,
  checkWaystoneDemoInput,
  p2mrScriptPubKey,
  p2mrSigHash,
  p2mrTree,
  p521DemoPublicKey,
  p521DemoRandomSecretKey,
  p521DemoVerify,
  signWaystoneDemoInput,
  waystoneDemoLeafScript,
  waystoneDemoLeaves,
  waystoneDemoPublicKey,
  waystoneDemoSignature,
  type RawTx,
  type WaystoneDemoKeyType,
  type WaystoneDemoKeys,
} from '../index';

const KEY_TYPES = Object.keys(WAYSTONE_DEMO_KEY_TYPES) as WaystoneDemoKeyType[];

function keysOf(keyType: WaystoneDemoKeyType): WaystoneDemoKeys {
  return {
    keyType,
    secp256k1SecretKey: schnorr.utils.randomPrivateKey(),
    secp521r1SecretKey: p521DemoRandomSecretKey(),
  };
}

describe('demo signing of any transaction input (the live regtest path)', () => {
  it.each(KEY_TYPES)('builds the public key and both leaves of %s', (keyType) => {
    const keys = keysOf(keyType);
    const publicKey = waystoneDemoPublicKey(keys);
    const p521Public = p521DemoPublicKey(keys.secp521r1SecretKey);
    expect(publicKey).toEqual(
      keyType === 'secp521r1'
        ? p521Public
        : Uint8Array.from([...schnorr.getPublicKey(keys.secp256k1SecretKey), ...p521Public]),
    );
    const [leaf0, leaf1] = waystoneDemoLeaves(keyType, publicKey);
    expect(leaf0).toEqual({
      script: waystoneDemoLeafScript(keyType, publicKey),
      leafVersion: WAYSTONE_DEMO_LEAF_VERSION,
    });
    expect(leaf1).toEqual({
      script: Uint8Array.from([...CSV_144_DROP, ...leaf0.script]),
      leafVersion: WAYSTONE_DEMO_LEAF_VERSION,
    });
  });

  it.each(KEY_TYPES)('signs every input of a two-input spend with %s and the check accepts them', (keyType) => {
    const keys = keysOf(keyType);
    const tree = p2mrTree(waystoneDemoLeaves(keyType, waystoneDemoPublicKey(keys)));
    const script = p2mrScriptPubKey(tree.merkleRoot);
    const leaf = tree.leaves[0];
    const tx: RawTx = {
      version: 2,
      inputs: [1, 2].map((n) => ({
        txid: new Uint8Array(32).fill(n),
        vout: n,
        scriptSig: new Uint8Array(0),
        sequence: 0xfffffffd,
        witness: [],
      })),
      outputs: [{ amount: 1_000n, script }],
      lockTime: 0,
    };
    const prevouts = [
      { amount: 2_000n, script },
      { amount: 3_000n, script },
    ];
    tx.inputs.forEach((input, inputIndex) => {
      input.witness = [
        signWaystoneDemoInput({ tx, inputIndex, prevouts, script: leaf.script, keys }),
        leaf.script,
        leaf.controlBlock,
      ];
    });
    const info = WAYSTONE_DEMO_KEY_TYPES[keyType];
    tx.inputs.forEach((input, inputIndex) => {
      const signature = input.witness[0];
      expect(signature).toHaveLength(info.signatureBytes + 1);
      expect(signature[signature.length - 1]).toBe(0x01);
      expect(checkWaystoneDemoInput(tx, inputIndex, prevouts)).toEqual({
        valid: true,
        leafVersion: WAYSTONE_DEMO_LEAF_VERSION,
        merkleRoot: tree.merkleRoot,
      });
      // The message is BIP-341/342 with SIGHASH_ALL and key_version = the prefix byte.
      const sigHash = p2mrSigHash({
        tx,
        inputIndex,
        prevouts,
        hashType: 1,
        keyVersion: info.flag,
        leafHash: leaf.leafHash,
      });
      const p521Part = signature.subarray(keyType === 'secp521r1' ? 0 : 64, -1);
      expect(p521DemoVerify(p521Part, sigHash, p521DemoPublicKey(keys.secp521r1SecretKey))).toBe(true);
    });
    // A signature of one input does not verify for the other.
    const swapped = {
      ...tx,
      inputs: [{ ...tx.inputs[0], witness: [tx.inputs[1].witness[0], leaf.script, leaf.controlBlock] }, tx.inputs[1]],
    };
    expect(checkWaystoneDemoInput(swapped, 0, prevouts)).toMatchObject({ valid: false, error: 'invalid-signature' });
  });

  it('waystoneDemoSignature appends SIGHASH_ALL to the signature data', () => {
    const keys = keysOf('secp256k1+secp521r1');
    const sigHash = new Uint8Array(32).fill(7);
    const signature = waystoneDemoSignature(keys, sigHash);
    expect(schnorr.verify(signature.subarray(0, 64), sigHash, schnorr.getPublicKey(keys.secp256k1SecretKey))).toBe(
      true,
    );
    expect(bytesToHex(signature.subarray(-1))).toBe('01');
  });

  it('refuses a key type the demo does not have', () => {
    const keys = { ...keysOf('secp521r1'), keyType: 'shrincs' as WaystoneDemoKeyType };
    for (const run of [
      () => waystoneDemoPublicKey(keys),
      () => waystoneDemoLeaves(keys.keyType, new Uint8Array(66)),
      () => waystoneDemoSignature(keys, new Uint8Array(32)),
    ]) {
      expect(run).toThrow(WaystoneError);
      expect(run).toThrow('waystone-demo-invalid-key-type');
    }
  });
});
