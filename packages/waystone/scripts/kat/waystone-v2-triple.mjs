// Writes src/__tests__/fixtures/waystone-v2-triple-kat.json, the shared known-answer file of the DFX test network v2
// (Waystone v2, secp256k1 + secp521r1 + SHRINCS) for this package, wallet-api and the app, and
// src/__tests__/fixtures/waystone-v2-triple-isolated-kat.json, a case per signature check that breaks only that one.
//
//   npx lerna run build --scope @dfx.swiss/waystone && node packages/waystone/scripts/kat/waystone-v2-triple.mjs
//
// Every value is deterministic: test keys from public labels (never a key of a wallet), BIP-340 and secp521r1 with
// 32 zero bytes of auxiliary randomness, SHRINCS stateless without opt_rand. `shrincs-crosscheck.py` verifies every
// SHRINCS signature and key of the file with the pinned BIP 363 reference; `harness/regtest-node/scenario.mjs` has the
// node accept the valid spends and refuse each negative case.
import { p521 } from '@noble/curves/p521';
import { schnorr } from '@noble/curves/secp256k1';
import { sha256, sha512 } from '@noble/hashes/sha2';
import { shake256 } from '@noble/hashes/sha3';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const w = createRequire(import.meta.url)(join(here, '../../dist/index.js'));
const OUT = join(here, '../../src/__tests__/fixtures/waystone-v2-triple-kat.json');

const P521_N = p521.CURVE.n;
const label = (text) => utf8ToBytes(`dfx.swiss/waystone-v2/kat/${text}`);
const toBytes = (value, length) => hexToBytes(value.toString(16).padStart(length * 2, '0'));

/** Test keys of identity `index` from public labels. */
export function katKeys(index) {
  const p521Wide = BigInt(
    `0x${bytesToHex(concatBytes(sha512(label(`p521/${index}/a`)), sha512(label(`p521/${index}/b`))))}`,
  );
  return {
    secp256k1SecretKey: sha256(label(`secp256k1/${index}`)),
    secp521r1SecretKey: toBytes((p521Wide % (P521_N - 1n)) + 1n, 66),
    shrincsSeed: shake256(label(`shrincs-seed/${index}`), { dkLen: 48 }),
  };
}

const AUX = new Uint8Array(32);
const shrincs = await w.instantiateShrincs();

function identity(index) {
  const keys = katKeys(index);
  const shrincsKeys = shrincs.keygen(keys.shrincsSeed);
  const publicKeys = w.waystoneTriplePublicKeys(keys, shrincsKeys.publicKey);
  const output = w.waystoneTripleOutput(publicKeys);
  return { keys: { ...keys, shrincsSecretKey: shrincsKeys.secretKey }, publicKeys, output };
}

/** A payment of `count` inputs of the identity, paying a destination and change back to itself. */
function spend(id, count, destination) {
  const prevouts = [];
  const inputs = [];
  for (let i = 0; i < count; i++) {
    inputs.push({
      txid: sha256(label(`prevout/${count}/${i}`)),
      vout: i % 3,
      scriptSig: new Uint8Array(0),
      sequence: 0xfffffffd,
      witness: [],
    });
    prevouts.push({ amount: 100_000n + BigInt(i), script: id.output.scriptPubKey });
  }
  const total = prevouts.reduce((sum, p) => sum + p.amount, 0n);
  const fee = 1000n;
  const amount = 10_000n;
  const tx = {
    version: 2,
    inputs,
    outputs: [
      { amount, script: destination },
      { amount: total - amount - fee, script: id.output.scriptPubKey },
    ],
    lockTime: 0,
  };
  const unsigned = w.serializeRawTx(tx, false);
  const sigHashes = [];
  for (let inputIndex = 0; inputIndex < count; inputIndex++) {
    sigHashes.push(w.waystoneTripleSigHash(tx, inputIndex, prevouts, id.output.leaf.script));
    const signature = w.signWaystoneTripleInput({
      tx,
      inputIndex,
      prevouts,
      script: id.output.leaf.script,
      keys: id.keys,
      shrincs,
      auxRand: AUX,
    });
    tx.inputs[inputIndex].witness = [signature, id.output.leaf.script, id.output.leaf.controlBlock];
  }
  const checks = tx.inputs.map((_, index) => w.checkWaystoneTripleInput(tx, index, prevouts, shrincs).valid);
  if (!checks.every(Boolean)) throw new Error(`spend of ${count} inputs does not check`);
  const signed = w.serializeRawTx(tx);
  const weight = unsigned.length * 4 + (signed.length - unsigned.length);
  return {
    tx,
    prevouts,
    vector: {
      inputs: count,
      unsignedTx: bytesToHex(unsigned),
      prevouts: prevouts.map((p) => ({ amountSats: Number(p.amount), scriptPubKey: bytesToHex(p.script) })),
      feeSats: Number(fee),
      sigHashes: sigHashes.map(bytesToHex),
      signedTxBytes: signed.length,
      weight,
      vsize: Math.ceil(weight / 4),
      signedTxSha256: bytesToHex(sha256(signed)),
      signedTx: count === 1 || count === 2 || count === 8 ? bytesToHex(signed) : undefined,
    },
  };
}

const flip = (bytes, index) => {
  const copy = bytes.slice();
  copy[index] ^= 0x01;
  return copy;
};

function negatives(id, { tx, prevouts }) {
  const [signature, script, control] = tx.inputs[0].witness;
  const sigHash = w.waystoneTripleSigHash(tx, 0, prevouts, script);
  const k1 = signature.subarray(0, 64);
  const p521 = signature.subarray(64, 195);
  const shrincsWith = (message, context) =>
    shrincs.signStateless(message, utf8ToBytes(context), id.keys.shrincsSecretKey);
  const cases = [
    ['secp256k1 signature tampered', [flip(signature, 10), script, control], 'invalid-signature'],
    ['secp521r1 signature tampered', [flip(signature, 64 + 70), script, control], 'invalid-signature'],
    ['SHRINCS signature tampered', [flip(signature, 195 + 3000), script, control], 'invalid-signature'],
    ['SHRINCS indicator byte not stateless', [flip(signature, 195), script, control], 'invalid-signature'],
    [
      'hash type SIGHASH_DEFAULT (0x00)',
      [concatBytes(signature.subarray(0, -1), Uint8Array.of(0x00)), script, control],
      'invalid-hash-type',
    ],
    [
      'hash type SIGHASH_ALL|ANYONECANPAY (0x81)',
      [concatBytes(signature.subarray(0, -1), Uint8Array.of(0x81)), script, control],
      'invalid-hash-type',
    ],
    ['signature one byte short (5972)', [signature.subarray(1), script, control], 'invalid-signature'],
    [
      'signature one byte long (5974)',
      [concatBytes(Uint8Array.of(0), signature), script, control],
      'invalid-signature',
    ],
    ['secp256k1 signature only', [concatBytes(k1, Uint8Array.of(1)), script, control], 'invalid-signature'],
    [
      'secp256k1 and secp521r1 only (the demo hybrid)',
      [concatBytes(k1, p521, Uint8Array.of(1)), script, control],
      'invalid-signature',
    ],
    [
      'SHRINCS over the signature hash only (not bound to the other signatures)',
      [concatBytes(k1, p521, shrincsWith(sigHash, 'DFX/Waystone/v2'), Uint8Array.of(1)), script, control],
      'invalid-signature',
    ],
    [
      'SHRINCS with another context (DFX/Waystone/v1)',
      [
        concatBytes(k1, p521, shrincsWith(concatBytes(sigHash, k1, p521), 'DFX/Waystone/v1'), Uint8Array.of(1)),
        script,
        control,
      ],
      'invalid-signature',
    ],
    [
      'all three signatures over key_version 0xa3 instead of 0xa7',
      [
        signOverSigHash(
          id,
          w.p2mrSigHash({
            tx,
            inputIndex: 0,
            prevouts,
            hashType: 1,
            keyVersion: 0xa3,
            leafHash: id.output.leaf.leafHash,
          }),
        ),
        script,
        control,
      ],
      'invalid-signature',
    ],
    [
      'all three signatures over another transaction (other fee)',
      [
        signOverSigHash(
          id,
          w.waystoneTripleSigHash(
            { ...tx, outputs: [tx.outputs[0], { ...tx.outputs[1], amount: tx.outputs[1].amount - 1n }] },
            0,
            prevouts,
            script,
          ),
        ),
        script,
        control,
      ],
      'invalid-signature',
    ],
    ['annex appended', [signature, script, control, Uint8Array.of(0x50, 0x01)], 'invalid-witness-structure'],
    [
      'control block with an extra Merkle node',
      [signature, script, concatBytes(control, new Uint8Array(32))],
      'invalid-witness-structure',
    ],
    ['control block c2 (low bit clear)', [signature, script, Uint8Array.of(0xc2)], 'invalid-witness-structure'],
    ['empty signature', [new Uint8Array(0), script, control], 'missing-signature'],
    ['two stack elements before the script', [signature, signature, script, control], 'invalid-witness-structure'],
  ];
  return cases;
}

const id0 = identity(0);
const id1 = identity(1);
const spends = [];
let one;
for (let count = 1; count <= 8; count++) {
  const s = spend(id0, count, id1.output.scriptPubKey);
  if (count === 1) one = s;
  spends.push(s.vector);
}

const negativeCases = negatives(id0, one).map(([name, witness, error]) => {
  const tx = { ...one.tx, inputs: [{ ...one.tx.inputs[0], witness }] };
  const check = w.checkWaystoneTripleInput(tx, 0, one.prevouts, shrincs);
  if (check.valid || check.error !== error) throw new Error(`negative "${name}": ${JSON.stringify(check)}`);
  // The witness replaces the one of input 0 of spends[0] (the unsigned transaction and prevouts there).
  return { name, witness: witness.map(bytesToHex), error };
});

/** The full triple signature of an arbitrary 32-byte hash (for the negative cases of a wrong signature hash). */
function signOverSigHash(id, hash) {
  const k1 = schnorr.sign(hash, id.keys.secp256k1SecretKey, AUX);
  const p521 = w.p521DemoSign(hash, id.keys.secp521r1SecretKey, AUX);
  const s = shrincs.signStateless(
    concatBytes(hash, k1, p521),
    utf8ToBytes('DFX/Waystone/v2'),
    id.keys.shrincsSecretKey,
  );
  return concatBytes(k1, p521, s, Uint8Array.of(1));
}

const describeIdentity = (index, id) => ({
  index,
  secp256k1SecretKey: bytesToHex(id.keys.secp256k1SecretKey),
  secp521r1SecretKey: bytesToHex(id.keys.secp521r1SecretKey),
  shrincsSeed: bytesToHex(id.keys.shrincsSeed),
  shrincsSecretKey: bytesToHex(id.keys.shrincsSecretKey),
  publicKey: {
    secp256k1: bytesToHex(id.publicKeys.secp256k1),
    secp521r1: bytesToHex(id.publicKeys.secp521r1),
    shrincs: bytesToHex(id.publicKeys.shrincs),
    registration: bytesToHex(concatBytes(id.publicKeys.secp256k1, id.publicKeys.secp521r1, id.publicKeys.shrincs)),
  },
  leafScript: bytesToHex(id.output.leaf.script),
  leafHash: bytesToHex(id.output.leaf.leafHash),
  controlBlock: bytesToHex(id.output.leaf.controlBlock),
  merkleRoot: bytesToHex(id.output.merkleRoot),
  scriptPubKey: bytesToHex(id.output.scriptPubKey),
  address: id.output.address,
});

const kat = {
  comment:
    'DFX test network v2 (Waystone v2), experimental encoding, not Bitcoin consensus. Test keys of public labels only. ' +
    'Generated by packages/waystone/scripts/kat/waystone-v2-triple.mjs; SHRINCS values cross-checked with the pinned ' +
    'BIP 363 reference (shrincs-crosscheck.py), spends and negatives checked by the patched Core 31.3 node (scenario.mjs).',
  contract: {
    keyType: w.WAYSTONE_TRIPLE_KEY_TYPE,
    flag: '0xa7',
    keyVersion: '0xa7',
    leafVersion: '0xc2',
    controlBlock: 'c3',
    hashType: '0x01',
    shrincsContext: w.WAYSTONE_TRIPLE_SHRINCS_CONTEXT,
    scriptBytes: w.WAYSTONE_TRIPLE_SCRIPT_BYTES,
    signatureBytes: w.WAYSTONE_TRIPLE_SIGNATURE_BYTES,
    signatureLayout: 'BIP340(64) || secp521r1 Schnorr(131) || SHRINCS stateless(5777) || 01',
    shrincsMessage: 'sighash(32) || BIP340 signature(64) || secp521r1 signature(131)',
    witness: '[signature(5973), script(150), c3], no annex',
    maxInputs: w.WAYSTONE_TRIPLE_MAX_INPUTS,
    shrincs: w.SHRINCS_SPEC,
    shrincsStructure: '0001',
  },
  identities: [describeIdentity(0, id0), describeIdentity(1, id1)],
  spends,
  negatives: negativeCases,
};
writeFileSync(OUT, `${JSON.stringify(kat, (_, value) => (value === undefined ? undefined : value), 1)}\n`);
console.log(`wrote ${OUT}`);

/**
 * Isolated cases, one file of their own so the shared file above stays as published: in each case exactly one of the
 * three checks fails and the other two stay valid. A changed secp256k1 or secp521r1 signature gets a SHRINCS signature
 * over it (SHRINCS binds both), so the refusal can only come from that check. The SHRINCS cases keep both other
 * signatures. The control is the valid witness. Every witness replaces the one of input 0 of spends[0].
 */
function isolated(id, other, { tx, prevouts }) {
  const [signature, script, control] = tx.inputs[0].witness;
  const sigHash = w.waystoneTripleSigHash(tx, 0, prevouts, script);
  const context = utf8ToBytes(w.WAYSTONE_TRIPLE_SHRINCS_CONTEXT);
  const k1 = signature.slice(0, 64);
  const p521 = signature.slice(64, 195);
  const shrincsSig = signature.slice(195, -1);
  const rebind = (a, b) =>
    concatBytes(a, b, shrincs.signStateless(concatBytes(sigHash, a, b), context, id.keys.shrincsSecretKey), Uint8Array.of(1));
  const otherShrincs = shrincs.signStateless(concatBytes(sigHash, k1, p521), context, other.keys.shrincsSecretKey);
  const components = (sig) => {
    const a = sig.subarray(0, 64);
    const b = sig.subarray(64, 195);
    const s = sig.subarray(195, -1);
    return {
      secp256k1: schnorr.verify(a, sigHash, id.publicKeys.secp256k1),
      secp521r1: w.p521DemoVerify(b, sigHash, id.publicKeys.secp521r1),
      shrincs: s[0] === 0xff && shrincs.verify(concatBytes(sigHash, a, b), s, context, id.publicKeys.shrincs),
    };
  };
  const cases = [
    ['valid control', signature, undefined],
    ['secp256k1 signature one bit changed', rebind(flip(k1, 10), p521), 'secp256k1'],
    ['secp256k1 signature all zero', rebind(new Uint8Array(64), p521), 'secp256k1'],
    ['secp521r1 signature one bit changed', rebind(k1, flip(p521, 70)), 'secp521r1'],
    ['secp521r1 signature all zero', rebind(k1, new Uint8Array(131)), 'secp521r1'],
    ['SHRINCS signature one bit changed', concatBytes(k1, p521, flip(shrincsSig, 3000), Uint8Array.of(1)), 'shrincs'],
    ['SHRINCS signature of another SHRINCS key (identity 1)', concatBytes(k1, p521, otherShrincs, Uint8Array.of(1)), 'shrincs'],
  ];
  return cases.map(([name, sig, isolates]) => {
    const checks = components(sig);
    const expected = { secp256k1: true, secp521r1: true, shrincs: true, ...(isolates ? { [isolates]: false } : {}) };
    if (JSON.stringify(checks) !== JSON.stringify(expected)) throw new Error(`isolated "${name}": ${JSON.stringify(checks)}`);
    const witness = [sig, script, control];
    const check = w.checkWaystoneTripleInput({ ...tx, inputs: [{ ...tx.inputs[0], witness }] }, 0, prevouts, shrincs);
    const error = isolates ? 'invalid-signature' : undefined;
    if (check.valid !== !isolates || check.error !== error) throw new Error(`isolated "${name}": ${JSON.stringify(check)}`);
    return { name, isolates: isolates ?? null, checks, valid: !isolates, error: error ?? null, witness: witness.map(bytesToHex) };
  });
}

const ISOLATED_OUT = join(here, '../../src/__tests__/fixtures/waystone-v2-triple-isolated-kat.json');
const isolatedKat = {
  comment:
    'DFX test network v2 (Waystone v2), experimental encoding, not Bitcoin consensus. Test keys of public labels only ' +
    '(identities 0 and 1 of waystone-v2-triple-kat.json). Each case breaks exactly one of the three signature checks ' +
    'and keeps the other two valid; every witness replaces the one of input 0 of spends[0] of that file. Generated by ' +
    'packages/waystone/scripts/kat/waystone-v2-triple.mjs; harness/regtest-node/scenario.mjs has the node refuse the ' +
    'same constructions on real coins.',
  spend: { inputs: 1, unsignedTx: spends[0].unsignedTx, sigHash: spends[0].sigHashes[0] },
  isolated: isolated(id0, id1, one),
};
writeFileSync(ISOLATED_OUT, `${JSON.stringify(isolatedKat, null, 1)}\n`);
console.log(`wrote ${ISOLATED_OUT}`);
