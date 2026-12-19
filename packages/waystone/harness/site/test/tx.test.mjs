import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { schnorr, secp256k1 } from '@noble/curves/secp256k1';
import {
  DUST_SATS,
  buildPayment,
  bytesToHex,
  compactSize,
  hexToBytes,
  keyPathSigHash,
  p2trKey,
  randomSecret,
  serializeTx,
  taggedHash,
  txidOf,
  u64le,
} from '../lib/tx.mjs';

const w = createRequire(import.meta.url)('../../../dist/index.js');
const N = secp256k1.CURVE.n;
const secretOf = (n) => hexToBytes(n.toString(16).padStart(64, '0'));

test('compactSize and u64le', () => {
  assert.equal(bytesToHex(compactSize(0xfc)), 'fc');
  assert.equal(bytesToHex(compactSize(0xfd)), 'fdfd00');
  assert.equal(bytesToHex(compactSize(0x10000)), 'fe00000100');
  assert.equal(bytesToHex(u64le(5_000_000_000n)), '00f2052a01000000');
});

test('serializeTx agrees with the package serializer, with and without witness', () => {
  const txid = 'aa'.repeat(31) + 'bb';
  const tx = {
    version: 2,
    inputs: [{ txid, vout: 1, sequence: 0xfffffffd, witness: [] }],
    outputs: [{ amount: 1234n, script: hexToBytes(`0014${'11'.repeat(20)}`) }],
    lockTime: 0,
  };
  const raw = {
    ...tx,
    inputs: [
      { txid: hexToBytes(txid).reverse(), vout: 1, scriptSig: new Uint8Array(0), sequence: 0xfffffffd, witness: [] },
    ],
  };
  assert.equal(bytesToHex(serializeTx(tx)), w.bytesToHex(w.serializeRawTx(raw)));
  const signed = { ...tx, inputs: [{ ...tx.inputs[0], witness: [new Uint8Array(64).fill(3)] }] };
  const signedRaw = { ...raw, inputs: [{ ...raw.inputs[0], witness: [new Uint8Array(64).fill(3)] }] };
  assert.equal(bytesToHex(serializeTx(signed)), w.bytesToHex(w.serializeRawTx(signedRaw)));
  assert.equal(bytesToHex(serializeTx(signed, false)), w.bytesToHex(w.serializeRawTx(signedRaw, false)));
  assert.equal(txidOf(signed), txidOf(tx));
});

test('p2trKey: BIP-86 output key Q = P + H_TapTweak(P)·G, both parities, and a signature that verifies', () => {
  assert.throws(() => p2trKey(secretOf(0n), 'bcrt'), /invalid secret/);
  assert.throws(() => p2trKey(secretOf(N), 'bcrt'), /invalid secret/);
  const seen = { pOdd: false, pEven: false, qOdd: false, qEven: false };
  for (let n = 1n; n < 40n && !Object.values(seen).every(Boolean); n++) {
    const secret = secretOf(n);
    const P = secp256k1.ProjectivePoint.BASE.multiply(n).toAffine();
    seen[P.y & 1n ? 'pOdd' : 'pEven'] = true;
    const px = secretOf(P.x);
    const t = BigInt(`0x${bytesToHex(taggedHash('TapTweak', px))}`);
    const Q = secp256k1.ProjectivePoint.fromHex(`02${bytesToHex(px)}`).add(secp256k1.ProjectivePoint.BASE.multiply(t));
    seen[Q.toAffine().y & 1n ? 'qOdd' : 'qEven'] = true;
    const key = p2trKey(secret, 'bcrt');
    assert.equal(bytesToHex(key.outputKey), bytesToHex(secretOf(Q.toAffine().x)));
    assert.equal(bytesToHex(key.script), `5120${bytesToHex(key.outputKey)}`);
    assert.match(key.address, /^bcrt1p/);
    const message = taggedHash('test', secret);
    assert.ok(schnorr.verify(key.sign(message), message, key.outputKey));
  }
  assert.deepEqual(seen, { pOdd: true, pEven: true, qOdd: true, qEven: true });
  assert.equal(randomSecret().length, 32);
});

test('keyPathSigHash is the BIP-341 message of the package with the key path spend type and no extension', () => {
  const coins = [
    { txid: '01'.repeat(32), vout: 0, amount: 5_000_000_000n },
    { txid: '02'.repeat(32), vout: 3, amount: 1_000n },
  ];
  const script = hexToBytes(`5120${'22'.repeat(32)}`);
  const tx = {
    version: 2,
    inputs: coins.map((c) => ({ txid: c.txid, vout: c.vout, sequence: 0xfffffffd, witness: [] })),
    outputs: [
      { amount: 4_000_000_000n, script },
      { amount: 999_000_000n, script: hexToBytes(`5220${'33'.repeat(32)}`) },
    ],
    lockTime: 7,
  };
  const prevouts = coins.map((c) => ({ amount: c.amount, script }));
  const raw = {
    ...tx,
    inputs: coins.map((c) => ({
      txid: hexToBytes(c.txid).reverse(),
      vout: c.vout,
      scriptSig: new Uint8Array(0),
      sequence: 0xfffffffd,
      witness: [],
    })),
  };
  for (const index of [0, 1]) {
    const scriptPath = w.p2mrSigMsg({
      tx: raw,
      inputIndex: index,
      prevouts,
      hashType: 0,
      leafHash: new Uint8Array(32),
    });
    assert.equal(scriptPath[170], 0x02);
    const keyPath = Uint8Array.from([...scriptPath.slice(0, 170), 0x00, ...scriptPath.slice(171, 175)]);
    assert.equal(bytesToHex(keyPathSigHash(tx, index, prevouts)), bytesToHex(taggedHash('TapSighash', keyPath)));
  }
});

test('buildPayment: payment, change, dust change to the fee, refusals', () => {
  const key = p2trKey(secretOf(12345n), 'bcrt');
  const to = hexToBytes(`5220${'44'.repeat(32)}`);
  const coin = { txid: 'ab'.repeat(32), vout: 0, amount: 1_000_000n };
  const paid = buildPayment({ key, coin, toScript: to, amount: 100_000n, fee: 1_000n });
  assert.deepEqual(paid.change, { txid: paid.txid, vout: 1, amount: 899_000n, height: 0, coinbase: false });
  const parsed = w.parseRawTx(hexToBytes(paid.hex));
  assert.equal(parsed.outputs.length, 2);
  const message = keyPathSigHash(
    {
      version: 2,
      inputs: [{ txid: coin.txid, vout: 0, sequence: 0xfffffffd, witness: [] }],
      outputs: parsed.outputs,
      lockTime: 0,
    },
    0,
    [{ amount: coin.amount, script: key.script }],
  );
  assert.ok(schnorr.verify(parsed.inputs[0].witness[0], message, key.outputKey));
  const all = buildPayment({ key, coin, toScript: to, amount: 1_000_000n - 1_000n - DUST_SATS + 1n, fee: 1_000n });
  assert.equal(all.change, undefined);
  assert.equal(w.parseRawTx(hexToBytes(all.hex)).outputs.length, 1);
  assert.throws(() => buildPayment({ key, coin, toScript: to, amount: 1_000_000n, fee: 1_000n }), /insufficient/);
  assert.throws(() => buildPayment({ key, coin, toScript: to, amount: DUST_SATS - 1n, fee: 1_000n }), /insufficient/);
});
