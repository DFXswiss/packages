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

const w = createRequire(import.meta.url)('@dfx.swiss/waystone');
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

test('keyPathSigHash: the SIGHASH_DEFAULT input of the BIP-341 wallet test vectors (keyPathSpending, input 4)', () => {
  const raw = w.parseRawTx(
    hexToBytes(
      '02000000097de20cbff686da83a54981d2b9bab3586f4ca7e48f57f5b55963115f3b334e9c010000000000000000d7b7cab57b1393ac' +
        'e2d064f4d4a2cb8af6def61273e127517d44759b6dafdd990000000000fffffffff8e1f583384333689228c5d28eac13366be082dc' +
        '57441760d957275419a418420000000000fffffffff0689180aa63b30cb162a73c6d2a38b7eeda2a83ece74310fda0843ad604853b' +
        '0100000000feffffffaa5202bdf6d8ccd2ee0f0202afbbb7461d9264a25e5bfd3c5a52ee1239e0ba6c0000000000feffffff956149' +
        'bdc66faa968eb2be2d2faa29718acbfe3941215893a2a3446d32acd050000000000000000000e664b9773b88c09c32cb70a2a3e4da' +
        '0ced63b7ba3b22f848531bbb1d5d5f4c94010000000000000000e9aa6b8e6c9de67619e6a3924ae25696bb7b694bb677a632a74ef7' +
        'eadfd4eabf0000000000ffffffffa778eb6a263dc090464cd125c466b5a99667720b1c110468831d058aa1b82af10100000000ffff' +
        'ffff0200ca9a3b000000001976a91406afd46bcdfd22ef94ac122aa11f241244a37ecc88ac807840cb0000000020ac9a87f5594be2' +
        '08f8532db38cff670c450ed2fea8fcdefcc9a663f78bab962b0065cd1d',
    ),
  );
  const tx = {
    ...raw,
    inputs: raw.inputs.map((input) => ({ ...input, txid: bytesToHex(Uint8Array.from(input.txid).reverse()) })),
  };
  const prevouts = [
    [420000000n, '512053a1f6e454df1aa2776a2814a721372d6258050de330b3c6d10ee8f4e0dda343'],
    [462000000n, '5120147c9c57132f6e7ecddba9800bb0c4449251c92a1e60371ee77557b6620f3ea3'],
    [294000000n, '76a914751e76e8199196d454941c45d1b3a323f1433bd688ac'],
    [504000000n, '5120e4d810fd50586274face62b8a807eb9719cef49c04177cc6b76a9a4251d5450e'],
    [630000000n, '512091b64d5324723a985170e4dc5a0f84c041804f2cd12660fa5dec09fc21783605'],
    [378000000n, '00147dd65592d0ab2fe0d0257d571abf032cd9db93dc'],
    [672000000n, '512075169f4001aa68f15bbed28b218df1d0a62cbbcf1188c6665110c293c907b831'],
    [546000000n, '5120712447206d7a5238acc7ff53fbe94a3b64539ad291c7cdbc490b7577e4b17df5'],
    [588000000n, '512077e30a5522dd9f894c3f8b8bd4c4b2cf82ca7da8a3ea6a239655c39c050ab220'],
  ].map(([amount, script]) => ({ amount, script: hexToBytes(script) }));
  assert.equal(
    bytesToHex(keyPathSigHash(tx, 4, prevouts)),
    '4f900a0bae3f1446fd48490c2958b5a023228f01661cda3496a11da502a7f7ef',
  );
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
