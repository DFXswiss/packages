import { schnorr } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import {
  MAX_RAW_TX_BYTES,
  WAYSTONE_TRIPLE_CONTROL_BLOCK_HEX,
  WAYSTONE_TRIPLE_FLAG,
  WAYSTONE_TRIPLE_HASH_TYPE,
  WAYSTONE_TRIPLE_KEY_TYPE,
  WAYSTONE_TRIPLE_LEAF_VERSION,
  WAYSTONE_TRIPLE_MAX_INPUTS,
  WAYSTONE_TRIPLE_PUSH_BYTES,
  WAYSTONE_TRIPLE_SCRIPT_BYTES,
  WAYSTONE_TRIPLE_SECP256K1_SIGNATURE_BYTES,
  WAYSTONE_TRIPLE_SECP521R1_SIGNATURE_BYTES,
  WAYSTONE_TRIPLE_SHRINCS_CONTEXT,
  WAYSTONE_TRIPLE_SIGNATURE_BYTES,
  bytesToHex,
  checkWaystoneTripleInput,
  hexToBytes,
  loadShrincs,
  p2mrLeafHash,
  p521DemoVerify,
  parseRawTx,
  parseWaystoneTripleLeaf,
  serializeRawTx,
  signWaystoneTripleInput,
  waystoneTripleLeafExecutor,
  waystoneTripleLeafScript,
  waystoneTripleOutput,
  waystoneTriplePublicKeys,
  waystoneTripleShrincsMessage,
  waystoneTripleSigHash,
  type RawTx,
  type Shrincs,
  type WaystoneTriplePublicKeys,
} from '../index';
import isolatedKat from './fixtures/waystone-v2-triple-isolated-kat.json';
import kat from './fixtures/waystone-v2-triple-kat.json';

/**
 * Waystone v2 against the shared known-answer file (`scripts/kat/waystone-v2-triple.mjs`; its SHRINCS values are
 * checked with the pinned BIP 363 reference by `shrincs-crosscheck.py`, and the patched node mines its spends and
 * refuses its negative cases in `harness/regtest-node/scenario.mjs`).
 */
const AUX = new Uint8Array(32);
/** The submit body limit of the Waystone site's queue (`harness/site/lib/submit.mjs`, MAX_BODY_BYTES). */
const SITE_MAX_BODY_BYTES = 102_400;

let shrincs: Shrincs;
beforeAll(async () => {
  shrincs = await loadShrincs();
});

const [ID0, ID1] = kat.identities;
const publicKeysOf = (id: typeof ID0): WaystoneTriplePublicKeys => ({
  secp256k1: hexToBytes(id.publicKey.secp256k1),
  secp521r1: hexToBytes(id.publicKey.secp521r1),
  shrincs: hexToBytes(id.publicKey.shrincs),
});
const secretKeysOf = (id: typeof ID0) => ({
  secp256k1SecretKey: hexToBytes(id.secp256k1SecretKey),
  secp521r1SecretKey: hexToBytes(id.secp521r1SecretKey),
  shrincsSecretKey: hexToBytes(id.shrincsSecretKey),
});
const prevoutsOf = (spend: (typeof kat.spends)[number]) =>
  spend.prevouts.map((p) => ({ amount: BigInt(p.amountSats), script: hexToBytes(p.scriptPubKey) }));
const withWitness = (tx: RawTx, witness: Uint8Array[]): RawTx => ({
  ...tx,
  inputs: tx.inputs.map((input, index) => (index === 0 ? { ...input, witness } : input)),
});

describe('Waystone v2: contract', () => {
  it('pins the contract of the DFX test network v2', () => {
    expect(WAYSTONE_TRIPLE_KEY_TYPE).toBe('secp256k1+secp521r1+shrincs');
    expect(WAYSTONE_TRIPLE_FLAG).toBe(0xa7);
    expect(WAYSTONE_TRIPLE_LEAF_VERSION).toBe(0xc2);
    expect(WAYSTONE_TRIPLE_CONTROL_BLOCK_HEX).toBe('c3');
    expect(WAYSTONE_TRIPLE_HASH_TYPE).toBe(0x01);
    expect(WAYSTONE_TRIPLE_SHRINCS_CONTEXT).toBe('DFX/Waystone/v2');
    expect(WAYSTONE_TRIPLE_PUSH_BYTES).toBe(0x93);
    expect(WAYSTONE_TRIPLE_SCRIPT_BYTES).toBe(150);
    expect(WAYSTONE_TRIPLE_SECP256K1_SIGNATURE_BYTES + WAYSTONE_TRIPLE_SECP521R1_SIGNATURE_BYTES).toBe(195);
    expect(WAYSTONE_TRIPLE_SIGNATURE_BYTES).toBe(64 + 131 + 5777 + 1);
    expect(WAYSTONE_TRIPLE_MAX_INPUTS).toBe(8);
    expect(kat.contract.keyType).toBe(WAYSTONE_TRIPLE_KEY_TYPE);
  });
});

describe('Waystone v2: identities of the known-answer file', () => {
  it.each(kat.identities)('reproduces identity $index from its secret keys', (id) => {
    const shrincsKeys = shrincs.keygen(hexToBytes(id.shrincsSeed));
    expect(bytesToHex(shrincsKeys.secretKey)).toBe(id.shrincsSecretKey);
    const publicKeys = waystoneTriplePublicKeys(secretKeysOf(id), shrincsKeys.publicKey);
    expect(publicKeys).toEqual(publicKeysOf(id));
    const output = waystoneTripleOutput(publicKeys);
    expect(bytesToHex(output.leaf.script)).toBe(id.leafScript);
    expect(id.leafScript.startsWith('4c93a7') && id.leafScript.endsWith('ac')).toBe(true);
    expect(bytesToHex(output.leaf.leafHash)).toBe(id.leafHash);
    expect(bytesToHex(output.leaf.controlBlock)).toBe('c3');
    // A single leaf: the root is the leaf hash.
    expect(bytesToHex(output.merkleRoot)).toBe(id.leafHash);
    expect(bytesToHex(output.scriptPubKey)).toBe(id.scriptPubKey);
    expect(output.address).toBe(id.address);
    expect(output.address.startsWith('bcrt1z')).toBe(true);
    expect(id.publicKey.registration).toBe(id.publicKey.secp256k1 + id.publicKey.secp521r1 + id.publicKey.shrincs);
  });

  it('parses exactly the leaf script and nothing else', () => {
    const script = hexToBytes(ID0.leafScript);
    expect(parseWaystoneTripleLeaf(script)).toEqual(publicKeysOf(ID0));
    const changed = (index: number, value: number) => {
      const copy = script.slice();
      copy[index] = value;
      return copy;
    };
    for (const other of [
      script.subarray(1),
      Uint8Array.of(...script, 0xac),
      changed(0, 0x4d),
      changed(1, 0x92),
      changed(2, 0xa3),
      changed(149, 0xad),
      'script' as unknown as Uint8Array,
    ]) {
      expect(parseWaystoneTripleLeaf(other)).toBeUndefined();
    }
  });

  it('refuses keys of the wrong size', () => {
    const keys = publicKeysOf(ID0);
    for (const bad of [
      { ...keys, secp256k1: keys.secp256k1.subarray(1) },
      { ...keys, secp521r1: keys.secp256k1 },
      { ...keys, shrincs: undefined as unknown as Uint8Array },
      undefined as unknown as WaystoneTriplePublicKeys,
    ]) {
      expect(() => waystoneTripleLeafScript(bad)).toThrow(
        expect.objectContaining({ code: 'waystone-triple-invalid-key' }),
      );
    }
    expect(() => waystoneTriplePublicKeys(secretKeysOf(ID0), new Uint8Array(47))).toThrow(
      expect.objectContaining({ code: 'waystone-triple-invalid-key' }),
    );
  });
});

describe('Waystone v2: spends of the known-answer file', () => {
  const script = hexToBytes(ID0.leafScript);

  it('lists 1 to 8 inputs with their exact sizes, all within the transaction and site limits', () => {
    expect(kat.spends.map((spend) => spend.inputs)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const spend of kat.spends) {
      // Base transaction plus 6130 bytes of witness per input and 2 bytes of segwit marker.
      const base = spend.unsignedTx.length / 2;
      expect(spend.signedTxBytes).toBe(base + 2 + spend.inputs * 6130);
      expect(spend.weight).toBe(base * 4 + 2 + spend.inputs * 6130);
      expect(spend.vsize).toBe(Math.ceil(spend.weight / 4));
      expect(spend.signedTxBytes).toBeLessThanOrEqual(MAX_RAW_TX_BYTES);
      // The site's submit body: {"hex":"..."} with the signed transaction as hex.
      expect(spend.signedTxBytes * 2 + 12).toBeLessThan(SITE_MAX_BODY_BYTES);
    }
  });

  it.each(kat.spends.filter((spend) => spend.signedTx))(
    'signs the spend of $inputs input(s) byte for byte and checks every input',
    (spend) => {
      const tx = parseRawTx(hexToBytes(spend.unsignedTx));
      const prevouts = prevoutsOf(spend);
      tx.inputs.forEach((_, inputIndex) => {
        expect(bytesToHex(waystoneTripleSigHash(tx, inputIndex, prevouts, script))).toBe(spend.sigHashes[inputIndex]);
        const signature = signWaystoneTripleInput({
          tx,
          inputIndex,
          prevouts,
          script,
          keys: secretKeysOf(ID0),
          shrincs,
          auxRand: AUX,
        });
        expect(signature).toHaveLength(WAYSTONE_TRIPLE_SIGNATURE_BYTES);
        tx.inputs[inputIndex].witness = [signature, script, hexToBytes('c3')];
      });
      const signed = serializeRawTx(tx);
      expect(bytesToHex(signed)).toBe(spend.signedTx);
      expect(bytesToHex(sha256(signed))).toBe(spend.signedTxSha256);
      tx.inputs.forEach((_, index) => expect(checkWaystoneTripleInput(tx, index, prevouts, shrincs).valid).toBe(true));
    },
  );

  it('binds SHRINCS to the signature hash and both other signatures', () => {
    const spend = kat.spends[0];
    const tx = parseRawTx(hexToBytes(spend.signedTx as string));
    const [signature] = tx.inputs[0].witness;
    const message = waystoneTripleShrincsMessage(
      hexToBytes(spend.sigHashes[0]),
      signature.subarray(0, 64),
      signature.subarray(64, 195),
    );
    expect(message).toHaveLength(227);
    const context = new TextEncoder().encode(WAYSTONE_TRIPLE_SHRINCS_CONTEXT);
    expect(shrincs.verify(message, signature.subarray(195, -1), context, publicKeysOf(ID0).shrincs)).toBe(true);
    expect(
      shrincs.verify(message.subarray(0, 32), signature.subarray(195, -1), context, publicKeysOf(ID0).shrincs),
    ).toBe(false);
  });

  it.each(kat.negatives)('refuses the negative case "$name" ($error)', (negative) => {
    const spend = kat.spends[0];
    const tx = withWitness(parseRawTx(hexToBytes(spend.unsignedTx)), negative.witness.map(hexToBytes));
    expect(checkWaystoneTripleInput(tx, 0, prevoutsOf(spend), shrincs)).toMatchObject({
      valid: false,
      error: negative.error,
    });
  });

  describe('each signature check on its own (waystone-v2-triple-isolated-kat.json)', () => {
    const spend = kat.spends[0];
    const context = new TextEncoder().encode(WAYSTONE_TRIPLE_SHRINCS_CONTEXT);
    const keys = publicKeysOf(ID0);
    const sigHash = hexToBytes(spend.sigHashes[0]);
    const signed = parseRawTx(hexToBytes(spend.signedTx as string)).inputs[0].witness[0];
    /** Each check alone, as the leaf executor runs them. */
    const components = (sig: Uint8Array) => ({
      secp256k1: schnorr.verify(sig.subarray(0, 64), sigHash, keys.secp256k1),
      secp521r1: p521DemoVerify(sig.subarray(64, 195), sigHash, keys.secp521r1),
      shrincs:
        sig[195] === 0xff &&
        shrincs.verify(
          waystoneTripleShrincsMessage(sigHash, sig.subarray(0, 64), sig.subarray(64, 195)),
          sig.subarray(195, -1),
          context,
          keys.shrincs,
        ),
    });
    const region = { secp256k1: [0, 64], secp521r1: [64, 195], shrincs: [195, 5972] } as const;

    it('belongs to spends[0] and covers each of the three checks and a valid control', () => {
      expect(isolatedKat.spend).toEqual({ inputs: 1, unsignedTx: spend.unsignedTx, sigHash: spend.sigHashes[0] });
      expect(isolatedKat.isolated.map((c) => c.isolates)).toEqual([
        null,
        'secp256k1',
        'secp256k1',
        'secp521r1',
        'secp521r1',
        'shrincs',
        'shrincs',
      ]);
      expect(isolatedKat.isolated[0].witness[0]).toBe(bytesToHex(signed));
    });

    it.each(isolatedKat.isolated)('"$name": only the named check fails (none for the control)', (vector) => {
      const witness = vector.witness.map(hexToBytes);
      const [sig] = witness;
      expect(sig).toHaveLength(WAYSTONE_TRIPLE_SIGNATURE_BYTES);
      expect(sig[sig.length - 1]).toBe(WAYSTONE_TRIPLE_HASH_TYPE);
      expect(bytesToHex(witness[1])).toBe(ID0.leafScript);
      expect(bytesToHex(witness[2])).toBe('c3');
      const expected = { secp256k1: true, secp521r1: true, shrincs: true };
      if (vector.isolates) expected[vector.isolates as keyof typeof expected] = false;
      expect(components(sig)).toEqual(expected);
      expect(vector.checks).toEqual(expected);
      if (vector.isolates) {
        // The isolated component differs from the valid signature; the other signature(s) it does not re-sign stay.
        const [from, to] = region[vector.isolates as keyof typeof region];
        expect(bytesToHex(sig.subarray(from, to))).not.toBe(bytesToHex(signed.subarray(from, to)));
        if (vector.isolates === 'shrincs')
          expect(bytesToHex(sig.subarray(0, 195))).toBe(bytesToHex(signed.subarray(0, 195)));
        else {
          const other = vector.isolates === 'secp256k1' ? region.secp521r1 : region.secp256k1;
          expect(bytesToHex(sig.subarray(...other))).toBe(bytesToHex(signed.subarray(...other)));
        }
      }
      const tx = withWitness(parseRawTx(hexToBytes(spend.unsignedTx)), witness);
      const check = checkWaystoneTripleInput(tx, 0, prevoutsOf(spend), shrincs);
      expect(check.valid).toBe(vector.valid);
      expect(check.valid ? null : check.error).toBe(vector.error);
    });

    it('rebuilds every case byte for byte from the test keys', () => {
      const secrets = secretKeysOf(ID0);
      const k1 = signed.slice(0, 64);
      const p521 = signed.slice(64, 195);
      const rebind = (a: Uint8Array, b: Uint8Array) =>
        Uint8Array.from([
          ...a,
          ...b,
          ...shrincs.signStateless(waystoneTripleShrincsMessage(sigHash, a, b), context, secrets.shrincsSecretKey),
          WAYSTONE_TRIPLE_HASH_TYPE,
        ]);
      const flip = (bytes: Uint8Array, at: number) => {
        const copy = bytes.slice();
        copy[at] ^= 0x01;
        return copy;
      };
      const shrincsSig = signed.slice(195, -1);
      const other = shrincs.signStateless(
        waystoneTripleShrincsMessage(sigHash, k1, p521),
        context,
        hexToBytes(ID1.shrincsSecretKey),
      );
      const rebuilt = [
        signed,
        rebind(flip(k1, 10), p521),
        rebind(new Uint8Array(64), p521),
        rebind(k1, flip(p521, 70)),
        rebind(k1, new Uint8Array(131)),
        Uint8Array.from([...k1, ...p521, ...flip(shrincsSig, 3000), WAYSTONE_TRIPLE_HASH_TYPE]),
        Uint8Array.from([...k1, ...p521, ...other, WAYSTONE_TRIPLE_HASH_TYPE]),
      ];
      expect(rebuilt.map(bytesToHex)).toEqual(isolatedKat.isolated.map((c) => c.witness[0]));
    });
  });

  it('refuses a spend under the key of another identity', () => {
    const spend = kat.spends[0];
    const signed = parseRawTx(hexToBytes(spend.signedTx as string));
    const [signature] = signed.inputs[0].witness;
    const other = waystoneTripleOutput(publicKeysOf(ID1));
    const prevouts = [{ amount: BigInt(spend.prevouts[0].amountSats), script: other.scriptPubKey }];
    const tx = withWitness(signed, [signature, other.leaf.script, other.leaf.controlBlock]);
    expect(checkWaystoneTripleInput(tx, 0, prevouts, shrincs)).toMatchObject({
      valid: false,
      error: 'invalid-signature',
    });
  });
});

describe('Waystone v2: the leaf executor', () => {
  const script = hexToBytes(ID0.leafScript);
  const execute = () => waystoneTripleLeafExecutor(shrincs);
  const sigHash = () => new Uint8Array(32);

  it('runs only leaf version 0xc2 and the exact template of the flag 0xa7', () => {
    const signature = new Uint8Array(WAYSTONE_TRIPLE_SIGNATURE_BYTES);
    expect(execute()({ leafVersion: 0xc0, script, stack: [signature], sigHash })).toBe('unsupported-leaf-version');
    const otherFlag = script.slice();
    otherFlag[2] = 0xa3;
    expect(execute()({ leafVersion: 0xc2, script: otherFlag, stack: [signature], sigHash })).toBe('unknown-key-flag');
    const otherPush = script.slice();
    otherPush[1] = 0x92;
    expect(execute()({ leafVersion: 0xc2, script: otherPush, stack: [signature], sigHash })).toBe('unsupported-script');
    const otherOpcode = script.slice();
    otherOpcode[0] = 0x4d;
    expect(execute()({ leafVersion: 0xc2, script: otherOpcode, stack: [signature], sigHash })).toBe(
      'unsupported-script',
    );
    expect(execute()({ leafVersion: 0xc2, script: script.subarray(1), stack: [signature], sigHash })).toBe(
      'unsupported-script',
    );
    expect(execute()({ leafVersion: 0xc2, script, stack: [], sigHash })).toBe('unsupported-script');
  });

  it('refuses to sign with another script or a SHRINCS key of the wrong size', () => {
    const spend = kat.spends[0];
    const tx = parseRawTx(hexToBytes(spend.unsignedTx));
    const base = { tx, inputIndex: 0, prevouts: prevoutsOf(spend), keys: secretKeysOf(ID0), shrincs };
    expect(() => signWaystoneTripleInput({ ...base, script: script.subarray(1) })).toThrow(
      expect.objectContaining({ code: 'waystone-triple-invalid-script' }),
    );
    expect(() =>
      signWaystoneTripleInput({ ...base, script, keys: { ...base.keys, shrincsSecretKey: new Uint8Array(81) } }),
    ).toThrow(expect.objectContaining({ code: 'waystone-triple-invalid-key' }));
  });

  it('signs over key_version 0xa7 of the revealed leaf', () => {
    const spend = kat.spends[0];
    const tx = parseRawTx(hexToBytes(spend.unsignedTx));
    expect(bytesToHex(p2mrLeafHash(0xc2, script))).toBe(ID0.leafHash);
    expect(bytesToHex(waystoneTripleSigHash(tx, 0, prevoutsOf(spend), script))).toBe(spend.sigHashes[0]);
  });
});
