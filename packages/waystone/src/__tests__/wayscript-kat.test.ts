import {
  bytesToHex,
  checkP2mrInput,
  hexToBytes,
  loadShrincs,
  p2mrAddress,
  p2mrScriptPubKey,
  p2mrTree,
  parseRawTx,
  serializeRawTx,
  signWayscriptInput,
  wayscriptChecksigScript,
  wayscriptKeyType,
  wayscriptPublicKeyOf,
  wayscriptSigHash,
  wayscriptSigMsg,
  type Shrincs,
} from '../index';
import kat from './fixtures/wayscript-kat.json';

/**
 * Every case of the known-answer file: transactions built and signed by `scripts/kat/wayscript.py` from the text of the
 * drafts and their Python references, without this package. README.md describes the format.
 */
interface Case {
  group: string;
  name: string;
  valid: boolean;
  error?: string;
  inputIndex: number;
  tx: string;
  prevouts: { amountSats: number; scriptPubKey: string }[];
}
const CASES = kat.cases as Case[];

let shrincs: Shrincs;
beforeAll(async () => {
  shrincs = await loadShrincs();
});

describe.each([...new Set(CASES.map(({ group }) => group))])('Wayscript vectors: %s', (group) => {
  it.each(CASES.filter((entry) => entry.group === group))('$name', (entry) => {
    const tx = parseRawTx(hexToBytes(entry.tx));
    expect(bytesToHex(serializeRawTx(tx))).toBe(entry.tx);
    const prevouts = entry.prevouts.map(({ amountSats, scriptPubKey }) => ({
      amount: BigInt(amountSats),
      script: hexToBytes(scriptPubKey),
    }));
    const check = checkP2mrInput(tx, entry.inputIndex, prevouts, shrincs);
    expect({ valid: check.valid, error: check.valid ? undefined : check.error }).toEqual({
      valid: entry.valid,
      error: entry.error,
    });
  });
});

describe('Wayscript vectors: signing', () => {
  it('has one entry for each key type', () => {
    expect(kat.signing.map(({ keyType }) => keyType)).toEqual([0x01, 0x02, 0x03, 0x40, 0x41, 0x42, 0x43]);
  });

  it.each(kat.signing)('$name: public key, output, message and signature', (entry) => {
    const secretKeys = Object.fromEntries(
      Object.entries(entry.secretKeys).map(([scheme, key]) => [scheme, hexToBytes(key as string)]),
    );
    const publicKey = hexToBytes(entry.publicKey);
    expect(wayscriptKeyType(entry.keyType)?.name).toBe(entry.name);
    const shrincsPublicKey = secretKeys.shrincs ? publicKey.slice(-48) : undefined;
    expect(bytesToHex(wayscriptPublicKeyOf(entry.keyType, secretKeys, shrincsPublicKey))).toBe(entry.publicKey);

    const script = wayscriptChecksigScript(publicKey);
    expect(bytesToHex(script)).toBe(entry.script);
    const { leaves, merkleRoot } = p2mrTree({ script, leafVersion: 0xc2 });
    expect(bytesToHex(leaves[0].leafHash)).toBe(entry.leafHash);
    expect(bytesToHex(leaves[0].controlBlock)).toBe(entry.controlBlock);
    expect(bytesToHex(p2mrScriptPubKey(merkleRoot))).toBe(entry.scriptPubKey);
    expect(p2mrAddress(merkleRoot, 'regtest')).toBe(entry.address);

    const signed = parseRawTx(hexToBytes(entry.tx));
    const tx = { ...signed, inputs: [{ ...signed.inputs[0], witness: [] }] };
    const input = {
      tx,
      inputIndex: 0,
      prevouts: [{ amount: 100_000n, script: p2mrScriptPubKey(merkleRoot) }],
      hashType: 0x01,
      leafHash: leaves[0].leafHash,
      controlBlock: leaves[0].controlBlock,
      publicKey,
    };
    expect(bytesToHex(wayscriptSigMsg(input))).toBe(entry.sigMsg);
    expect(bytesToHex(wayscriptSigHash(input))).toBe(entry.sigHash);
    const signature = signWayscriptInput({ ...input, keys: secretKeys, shrincs, auxRand: new Uint8Array(32) });
    expect(bytesToHex(signature)).toBe(entry.signature);
    expect(bytesToHex(signed.inputs[0].witness[0])).toBe(entry.signature);
  });
});
