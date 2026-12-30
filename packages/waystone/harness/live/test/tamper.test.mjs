// node:test of lib/tamper.mjs against the real @dfx.swiss/waystone (dist): a signed spend by the drafts (key type
// 0x01) is valid, its tampered copy is not, and exactly one byte of the signature changed.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { before, test } from 'node:test';
import { flipSignature, tamperRawTx, tamperSubmitBody } from '../lib/tamper.mjs';

const require = createRequire(import.meta.url);
const w = require('../../../dist/index.js');
const { schnorr } = require('@noble/curves/secp256k1');

let shrincs; // the check takes the SHRINCS module, also for a key without that component
before(async () => {
  shrincs = await w.loadShrincs();
});

function signedSpend() {
  const secret = schnorr.utils.randomPrivateKey();
  const spend = w.waystoneRegtestSpend(w.wayscriptPublicKeyOf(0x01, { secp256k1: schnorr.getPublicKey(secret) }));
  const leaf = spend.tree.leaves[0];
  const signature = Uint8Array.of(...schnorr.sign(spend.sigHash, secret), w.WAYSTONE_REGTEST_HASH_TYPE);
  const tx = {
    ...spend.tx,
    inputs: [{ ...spend.tx.inputs[0], witness: [signature, leaf.script, leaf.controlBlock] }],
  };
  return { hex: w.bytesToHex(w.serializeRawTx(tx)), prevouts: spend.prevouts };
}

const differingBytes = (a, b) => a.reduce((count, byte, i) => count + (byte === b[i] ? 0 : 1), 0);

test('flipSignature changes exactly one bit of a copy and refuses an empty signature', () => {
  const signature = Uint8Array.of(1, 2, 3, 4);
  const flipped = flipSignature(signature);
  assert.deepEqual([...signature], [1, 2, 3, 4]);
  assert.deepEqual([...flipped], [1, 2, 2, 4]);
  assert.throws(() => flipSignature(new Uint8Array(0)), /empty signature/);
});

test('tamperRawTx makes a valid P2MR spend invalid by one signature byte', () => {
  const { hex, prevouts } = signedSpend();
  const original = w.parseRawTx(w.hexToBytes(hex));
  assert.equal(w.checkP2mrInput(original, 0, prevouts, shrincs).valid, true);
  const tampered = w.parseRawTx(w.hexToBytes(tamperRawTx(hex.toUpperCase(), w)));
  assert.equal(differingBytes(original.inputs[0].witness[0], tampered.inputs[0].witness[0]), 1);
  assert.deepEqual(tampered.inputs[0].witness.slice(1), original.inputs[0].witness.slice(1));
  assert.deepEqual(tampered.outputs, original.outputs);
  const verdict = w.checkP2mrInput(tampered, 0, prevouts, shrincs);
  assert.equal(verdict.valid, false);
  assert.equal(verdict.error, 'invalid-signature');
});

test('tamperRawTx tampers only the first script-path input', () => {
  const { hex, prevouts } = signedSpend();
  const one = w.parseRawTx(w.hexToBytes(hex));
  // Input 0 without a witness, input 1 the signed script-path spend.
  const two = { ...one, inputs: [{ ...one.inputs[0], vout: 1, witness: [] }, one.inputs[0]] };
  const tampered = w.parseRawTx(w.hexToBytes(tamperRawTx(w.bytesToHex(w.serializeRawTx(two)), w)));
  assert.deepEqual(tampered.inputs[0], two.inputs[0]);
  assert.equal(differingBytes(one.inputs[0].witness[0], tampered.inputs[1].witness[0]), 1);
  assert.equal(prevouts.length, 1);
});

test('tamperRawTx leaves everything else alone', () => {
  assert.equal(tamperRawTx('not hex', w), undefined);
  assert.equal(tamperRawTx('abc', w), undefined); // odd length
  assert.equal(tamperRawTx('00ff', w), undefined); // hex, but no transaction
  const { hex } = signedSpend();
  const unsigned = w.parseRawTx(w.hexToBytes(hex));
  unsigned.inputs[0].witness = [];
  assert.equal(tamperRawTx(w.bytesToHex(w.serializeRawTx(unsigned)), w), undefined); // no witness at all
  unsigned.inputs[0].witness = [Uint8Array.of(1), Uint8Array.of(2)];
  assert.equal(tamperRawTx(w.bytesToHex(w.serializeRawTx(unsigned)), w), undefined); // key path, no script path
});

test('tamperSubmitBody finds the signed transaction anywhere in the body and leaves the input untouched', () => {
  const { hex } = signedSpend();
  const body = { paymentId: 'p-1', amountSats: 1000, note: null, payment: { flags: [true], signed: { rawTx: hex } } };
  const { body: tampered, path } = tamperSubmitBody(body, w);
  assert.equal(path, 'payment.signed.rawTx');
  assert.equal(body.payment.signed.rawTx, hex);
  assert.notEqual(tampered.payment.signed.rawTx, hex);
  assert.equal(tampered.paymentId, 'p-1');
});

test('tamperSubmitBody takes the first signed transaction only', () => {
  const first = signedSpend().hex;
  const second = signedSpend().hex;
  const { body, path } = tamperSubmitBody({ txs: [first, second] }, w);
  assert.equal(path, 'txs.0');
  assert.notEqual(body.txs[0], first);
  assert.equal(body.txs[1], second);
});

test('tamperSubmitBody falls back to a witness array or a signature field', () => {
  const witness = tamperSubmitBody({ input: { witness: ['0a0b0c', 'ffff'] } }, w);
  assert.equal(witness.path, 'input.witness.0');
  assert.deepEqual(witness.body.input.witness, ['0a0a0c', 'ffff']);
  const signature = tamperSubmitBody({ inputs: [{ index: 0, signature: 'AABBCC' }] }, w);
  assert.equal(signature.path, 'inputs.0.signature');
  assert.equal(signature.body.inputs[0].signature, 'aabacc');
  assert.throws(() => tamperSubmitBody({ signature: 'xyz' }, w), /no hex/);
  assert.throws(() => tamperSubmitBody({ witness: [1, 2] }, w), /carries no signed transaction/);
});

test('tamperSubmitBody refuses a body without anything to tamper', () => {
  assert.throws(() => tamperSubmitBody({ amountSats: 5, destination: 'bcrt1z' }, w), /carries no signed transaction/);
  assert.throws(() => tamperSubmitBody([], w), /carries no signed transaction/);
});
