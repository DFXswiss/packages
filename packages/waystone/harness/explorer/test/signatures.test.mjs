// The signature column of the explorer for Waystone v2 inputs, on the patched upstream source (test/run.sh builds the
// bundle WAYSTONE_EXPLORER_UTILS of frontend/src/app/shared/transaction.utils.ts and names the patched checkout
// WAYSTONE_EXPLORER_SRC). Fixtures: public waystone.info transactions (GET /api/tx/<txid>, read only) and the Waystone v2
// known-answer file of @dfx.swiss/waystone. No key is used; nothing is signed or sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const UTILS = process.env.WAYSTONE_EXPLORER_UTILS;
const SRC = process.env.WAYSTONE_EXPLORER_SRC;
if (!UTILS || !SRC) throw new Error('run through test/run.sh (WAYSTONE_EXPLORER_UTILS, WAYSTONE_EXPLORER_SRC)');
const {
  processInputSignatures,
  parseWaystoneV2Input,
  isUnrecognizedInputSignature,
  allInputsUnsigned,
  computeLeafHash,
  WAYSTONE_V2_SIGNATURE_LABEL,
  SighashFlag,
} = await import(UTILS);

const file = (path) => fileURLToPath(new URL(path, import.meta.url));
const fixture = (txid) => JSON.parse(readFileSync(file(`fixtures/${txid}.json`), 'utf8'));
const KAT = JSON.parse(readFileSync(file('../../../src/__tests__/fixtures/waystone-v2-triple-kat.json'), 'utf8'));

const ONE_INPUT = [
  'fceddd544f9237fad3476d07bce9b2b7ad777ad69a9d5ac4dbf8ce62923c4781',
  '00a7654215f5eea23f34e52798e6f45b99861f8ac929661b22f997016dc87a4b',
];
const TWO_INPUTS = 'd781c6136808bd55ce965a0cb55fc31ec0b5ad503a9f15d58685b6bbb9ca5dea';
const GRANT = '2f3761a67e01f094532365d5c329116380722720d731cdf38d7837696eab17f8';

/** An esplora input that spends `scriptpubkey` with `witness` (the fields processInputSignatures reads). */
const input = (scriptpubkey, witness, type = 'unknown') => ({
  txid: '00'.repeat(32),
  vout: 0,
  is_coinbase: false,
  scriptsig: '',
  scriptsig_asm: '',
  sequence: 0xfffffffd,
  ...(witness === undefined ? {} : { witness }),
  prevout: { scriptpubkey, scriptpubkey_type: type, scriptpubkey_asm: '', value: 1000 },
});

/** The witnesses of a serialized segwit transaction, one array of hex items per input. */
function witnessesOf(hex) {
  const b = Buffer.from(hex, 'hex');
  let at = 4;
  const varint = () => {
    const first = b[at++];
    if (first < 0xfd) return first;
    const size = first === 0xfd ? 2 : first === 0xfe ? 4 : 8;
    const value = Number(b.readUIntLE(at, Math.min(size, 6)));
    at += size;
    return value;
  };
  assert.equal(b[at], 0, 'segwit marker');
  at += 2;
  // `at += varint()` would add to the offset read before varint moved it.
  const skip = (fixed) => {
    at += fixed;
    const length = varint();
    at += length;
  };
  const inputs = varint();
  for (let i = 0; i < inputs; i++) {
    skip(36);
    at += 4;
  }
  const outputs = varint();
  for (let i = 0; i < outputs; i++) skip(8);
  const witnesses = [];
  for (let i = 0; i < inputs; i++) {
    const items = [];
    for (let n = varint(), k = 0; k < n; k++) {
      const length = varint();
      items.push(b.subarray(at, at + length).toString('hex'));
      at += length;
    }
    witnesses.push(items);
  }
  assert.equal(at, b.length - 4, 'locktime is all that follows the witnesses');
  return witnesses;
}

/** The independent leaf hash of the contract (DFXswiss/app e2e-stack/specs/fixtures/waystone-triple-witness.ts). */
function tripleProgram(scriptHex) {
  const tag = createHash('sha256').update('TapLeaf').digest();
  const script = Buffer.from(scriptHex, 'hex');
  return createHash('sha256')
    .update(tag)
    .update(tag)
    .update(Buffer.concat([Buffer.from([0xc2, script.length]), script]))
    .digest('hex');
}

function assertSigned(vin, where) {
  const sigs = processInputSignatures(vin);
  assert.equal(sigs.length, 1, `${where}: one signature`);
  assert.equal(sigs[0].signature, vin.witness[0], `${where}: the witness signature`);
  assert.equal(sigs[0].sighash, SighashFlag.ALL, `${where}: SIGHASH_ALL`);
  assert.equal(sigs[0].label, WAYSTONE_V2_SIGNATURE_LABEL, `${where}: label`);
  assert.equal(isUnrecognizedInputSignature(vin), false, `${where}: recognized`);
  assert.equal(parseWaystoneV2Input(vin).kind, 'signed', where);
}

test('the label names SIGHASH_ALL and claims no verification', () => {
  assert.match(WAYSTONE_V2_SIGNATURE_LABEL, /^SIGHASH_ALL /);
  assert.match(WAYSTONE_V2_SIGNATURE_LABEL, /not verified by the explorer/);
});

test('real one-input Waystone v2 transfers of waystone.info read as signed (block 7127: A to B)', () => {
  for (const txid of ONE_INPUT) {
    const tx = fixture(txid);
    assert.equal(tx.txid, txid);
    assert.equal(tx.vin.length, 1);
    assertSigned(tx.vin[0], txid);
  }
  assert.equal(fixture(ONE_INPUT[0]).status.block_height, 7127);
});

test('a real two-input Waystone v2 transfer reads both inputs as signed', () => {
  const tx = fixture(TWO_INPUTS);
  assert.equal(tx.vin.length, 2);
  tx.vin.forEach((vin, index) => assertSigned(vin, `${TWO_INPUTS}:${index}`));
  assert.notEqual(tx.vin[0].witness[0], tx.vin[1].witness[0]);
});

test('the commitment uses upstream computeLeafHash and agrees with the independent contract hash', () => {
  for (const txid of [...ONE_INPUT, TWO_INPUTS]) {
    for (const vin of fixture(txid).vin) {
      assert.equal(computeLeafHash(vin.witness[1], 0xc2), vin.prevout.scriptpubkey.slice(4));
      assert.equal(tripleProgram(vin.witness[1]), vin.prevout.scriptpubkey.slice(4));
    }
  }
});

test('the signed known-answer spends of one, two and eight inputs read as signed on every input', () => {
  const signed = KAT.spends.filter((spend) => spend.signedTx);
  assert.deepEqual(
    signed.map((spend) => spend.inputs),
    [1, 2, 8],
  );
  for (const spend of signed) {
    assert.equal(createHash('sha256').update(Buffer.from(spend.signedTx, 'hex')).digest('hex'), spend.signedTxSha256);
    const witnesses = witnessesOf(spend.signedTx);
    assert.equal(witnesses.length, spend.inputs);
    witnesses.forEach((witness, index) =>
      assertSigned(input(spend.prevouts[index].scriptPubKey, witness), `${spend.inputs} inputs, #${index}`),
    );
  }
});

test('the known-answer negatives: what the encoding shows is read, what only the node can check is not claimed', () => {
  const spk = KAT.spends[0].prevouts[0].scriptPubKey;
  // The explorer verifies no signature: a negative that only cryptography refuses keeps the encoding of a signature,
  // shown with the label that says so. Every other negative is "unrecognized"; an empty signature is "unsigned".
  const expected = {
    'secp256k1 signature tampered': 'signed',
    'secp521r1 signature tampered': 'signed',
    'SHRINCS signature tampered': 'signed',
    'SHRINCS indicator byte not stateless': 'unrecognized',
    'hash type SIGHASH_DEFAULT (0x00)': 'unrecognized',
    'hash type SIGHASH_ALL|ANYONECANPAY (0x81)': 'unrecognized',
    'signature one byte short (5972)': 'unrecognized',
    'signature one byte long (5974)': 'unrecognized',
    'secp256k1 signature only': 'unrecognized',
    'secp256k1 and secp521r1 only (the demo hybrid)': 'unrecognized',
    'SHRINCS over the signature hash only (not bound to the other signatures)': 'signed',
    'SHRINCS with another context (DFX/Waystone/v1)': 'signed',
    'all three signatures over key_version 0xa3 instead of 0xa7': 'signed',
    'all three signatures over another transaction (other fee)': 'signed',
    'annex appended': 'unrecognized',
    'control block with an extra Merkle node': 'unrecognized',
    'control block c2 (low bit clear)': 'unrecognized',
    'empty signature': 'unsigned',
    'two stack elements before the script': 'unrecognized',
  };
  assert.deepEqual(KAT.negatives.map((n) => n.name).sort(), Object.keys(expected).sort());
  for (const negative of KAT.negatives) {
    const vin = input(spk, negative.witness);
    const kind = expected[negative.name];
    assert.equal(parseWaystoneV2Input(vin).kind, kind, negative.name);
    assert.equal(isUnrecognizedInputSignature(vin), kind === 'unrecognized', negative.name);
    const sigs = processInputSignatures(vin);
    assert.equal(sigs.length, kind === 'signed' ? 1 : 0, negative.name);
    if (kind === 'signed') assert.equal(sigs[0].label, WAYSTONE_V2_SIGNATURE_LABEL, negative.name);
  }
});

test('a P2MR input without a witness, with an empty witness or an empty signature is unsigned, not unrecognized', () => {
  const [vin] = fixture(ONE_INPUT[0]).vin;
  const spk = vin.prevout.scriptpubkey;
  for (const witness of [undefined, [], ['', vin.witness[1], 'c3']]) {
    const unsigned = input(spk, witness);
    assert.deepEqual(processInputSignatures(unsigned), [], JSON.stringify(witness?.length));
    assert.equal(isUnrecognizedInputSignature(unsigned), false);
    assert.equal(parseWaystoneV2Input(unsigned).kind, 'unsigned');
  }
});

test('malformed or unknown Waystone witnesses are unrecognized', () => {
  const [vin] = fixture(ONE_INPUT[0]).vin;
  const [signature, script, control] = vin.witness;
  const spk = vin.prevout.scriptpubkey;
  const other = fixture(TWO_INPUTS).vin[0].prevout.scriptpubkey;
  const otherKeyVersion = `4c93a3${script.slice(6)}`;
  const cases = {
    'another P2MR output (the leaf does not commit to it)': input(other, vin.witness),
    'a leaf of key version 0xa3 that commits to its output': input(`5220${tripleProgram(otherKeyVersion)}`, [
      signature,
      otherKeyVersion,
      control,
    ]),
    'a leaf script one byte short': input(spk, [signature, script.slice(0, -2), control]),
    'a leaf script without OP_CHECKSIG': input(spk, [signature, `${script.slice(0, -2)}ad`, control]),
    'upper-case hex': input(spk, [signature.toUpperCase(), script, control]),
    'odd-length hex': input(spk, [`${signature}0`, script, control]),
    'a non-hex item': input(spk, [signature, script, 'zz']),
    'a non-string item': input(spk, [signature, script, 0xc3]),
    'one item': input(spk, [signature]),
    'two items': input(spk, [signature, script]),
    'four items (two signatures)': input(spk, [signature, signature, script, control]),
    'the control block of a Merkle path': input(spk, [signature, script, `c3${'00'.repeat(32)}`]),
    'a P2TR-style control block': input(spk, [signature, script, `c1${'00'.repeat(32)}`]),
  };
  for (const [name, unknown] of Object.entries(cases)) {
    assert.equal(parseWaystoneV2Input(unknown).kind, 'unrecognized', name);
    assert.equal(isUnrecognizedInputSignature(unknown), true, name);
    assert.deepEqual(processInputSignatures(unknown), [], name);
  }
});

test('inputs that spend no P2MR output are read exactly as upstream reads them', () => {
  const [p2mr] = fixture(ONE_INPUT[0]).vin;
  const program = p2mr.prevout.scriptpubkey.slice(4);
  // The same Waystone witness on outputs that are not exactly OP_2 OP_PUSHBYTES_32 <32 bytes>.
  for (const spk of [
    `5320${program}`,
    `5120${program}`,
    `0020${program}`,
    `5221${program}00`,
    `521f${program.slice(2)}`,
    `5220${program.toUpperCase()}`,
  ]) {
    const vin = input(spk, p2mr.witness, spk.startsWith('5120') ? 'v1_p2tr' : 'unknown');
    assert.equal(parseWaystoneV2Input(vin), null, spk);
    assert.equal(isUnrecognizedInputSignature(vin), false, spk);
    assert.deepEqual(processInputSignatures(vin), [], spk);
  }
  // No prevout (a coinbase or an unknown previous output).
  assert.equal(parseWaystoneV2Input({ is_coinbase: true, witness: [] }), null);
  assert.deepEqual(processInputSignatures({ is_coinbase: true }), []);

  // Signed upstream paths keep their readings: the real P2WPKH grant, a P2TR key path, a P2PKH scriptSig.
  const grant = fixture(GRANT);
  assert.equal(grant.vin[0].prevout.scriptpubkey_type, 'v0_p2wpkh');
  const [der] = processInputSignatures(grant.vin[0]);
  assert.equal(der.signature, grant.vin[0].witness[0]);
  assert.equal(der.sighash, SighashFlag.ALL);
  assert.equal(der.label, undefined);
  assert.equal(isUnrecognizedInputSignature(grant.vin[0]), false);
  const schnorr = 'ab'.repeat(64);
  assert.deepEqual(processInputSignatures(input(`5120${program}`, [schnorr], 'v1_p2tr')), [
    { signature: schnorr, sighash: SighashFlag.DEFAULT },
  ]);
  assert.deepEqual(processInputSignatures(input(`5120${program}`, [`${schnorr}83`], 'v1_p2tr')), [
    { signature: `${schnorr}83`, sighash: 0x83 },
  ]);
  const p2pkh = {
    ...input(`76a914${'11'.repeat(20)}88ac`, undefined, 'p2pkh'),
    scriptsig_asm: `OP_PUSHBYTES_71 ${grant.vin[0].witness[0]} OP_PUSHBYTES_33 ${grant.vin[0].witness[1]}`,
  };
  assert.deepEqual(processInputSignatures(p2pkh), [{ signature: grant.vin[0].witness[0], sighash: SighashFlag.ALL }]);
  // An unsigned P2WPKH input stays unsigned.
  const unsigned = input(grant.vin[0].prevout.scriptpubkey, [], 'v0_p2wpkh');
  assert.deepEqual(processInputSignatures(unsigned), []);
  assert.equal(isUnrecognizedInputSignature(unsigned), false);
});

test('every other upstream input type keeps its reading (p2pk, multisig, p2sh with and without witness, p2wsh)', () => {
  const [der, pubkey] = fixture(GRANT).vin[0].witness;
  const der83 = `${der.slice(0, -2)}83`;
  const sig = (signature, sighash) => ({ signature, sighash });
  const hash20 = '11'.repeat(20);
  const cases = {
    p2pk: [{ ...input(`21${pubkey}ac`, undefined, 'p2pk'), scriptsig_asm: `OP_PUSHBYTES_71 ${der}` }, [sig(der, 1)]],
    multisig: [
      {
        ...input(`5121${pubkey}51ae`, undefined, 'multisig'),
        scriptsig_asm: `OP_0 OP_PUSHBYTES_71 ${der} OP_PUSHBYTES_71 ${der83}`,
      },
      [sig(der, 1), sig(der83, 0x83)],
    ],
    'p2sh-p2wpkh (witness)': [
      { ...input(`a914${hash20}87`, [der, pubkey], 'p2sh'), scriptsig_asm: `OP_PUSHBYTES_22 0014${hash20}` },
      [sig(der, 1)],
    ],
    'p2sh multisig (scriptSig and redeem script)': [
      {
        ...input(`a914${hash20}87`, undefined, 'p2sh'),
        scriptsig_asm: `OP_0 OP_PUSHBYTES_71 ${der83} OP_PUSHBYTES_37 5121${pubkey}51ae`,
        inner_redeemscript_asm: `OP_PUSHNUM_1 OP_PUSHBYTES_33 ${pubkey} OP_PUSHNUM_1 OP_CHECKMULTISIG`,
      },
      [sig(der83, 0x83)],
    ],
    p2wsh: [
      input(`0020${'22'.repeat(32)}`, ['', der, der83, `5121${pubkey}51ae`], 'v0_p2wsh'),
      [sig(der, 1), sig(der83, 0x83)],
    ],
    'p2wsh without signature': [input(`0020${'22'.repeat(32)}`, ['', `5121${pubkey}51ae`], 'v0_p2wsh'), []],
    // esplora omits `witness` for an input without one
    'p2wpkh without witness': [input(fixture(GRANT).vin[0].prevout.scriptpubkey, undefined, 'v0_p2wpkh'), []],
    'p2wsh without witness': [input(`0020${'22'.repeat(32)}`, undefined, 'v0_p2wsh'), []],
  };
  for (const [name, [vin, expected]] of Object.entries(cases)) {
    assert.deepEqual(processInputSignatures(vin), expected, name);
    assert.equal(parseWaystoneV2Input(vin), null, name);
    assert.equal(isUnrecognizedInputSignature(vin), false, name);
  }
});

test('default mode: only transactions whose every input is proven unsigned count as all unsigned', () => {
  const read = (vins) => [
    vins.map((vin) => processInputSignatures(vin)),
    vins.map((vin) => isUnrecognizedInputSignature(vin)),
  ];
  const [p2mr] = fixture(ONE_INPUT[0]).vin;
  const spk = p2mr.prevout.scriptpubkey;
  const grant = fixture(GRANT).vin[0];
  const malformed = input(spk, [p2mr.witness[0], p2mr.witness[1], 'c2']);
  const empty = input(spk, []);
  const cases = {
    'a one-input Waystone v2 transfer': [fixture(ONE_INPUT[0]).vin, false],
    'a two-input Waystone v2 transfer': [fixture(TWO_INPUTS).vin, false],
    'the P2WPKH grant': [[grant], false],
    'an unrecognized P2MR input': [[malformed], false],
    'two unrecognized P2MR inputs': [[malformed, malformed], false],
    'an unrecognized and an empty P2MR input': [[malformed, empty], false],
    'one P2MR input without witness': [[empty], true],
    'two P2MR inputs without witness': [[empty, input(spk, undefined)], true],
    'an unsigned P2WPKH and an empty P2MR input': [[input(grant.prevout.scriptpubkey, [], 'v0_p2wpkh'), empty], true],
    'a signed P2WPKH and an empty P2MR input': [[grant, empty], false],
  };
  for (const [name, [vins, expected]] of Object.entries(cases)) {
    assert.equal(allInputsUnsigned(...read(vins)), expected, name);
  }
});

test('the patched transaction list: unrecognized before unsigned, labels as tooltips, no unrecognized input counts as unsigned', () => {
  const dir = join(SRC, 'frontend/src/app/components/transactions-list');
  const html = readFileSync(join(dir, 'transactions-list.component.html'), 'utf8');
  const ts = readFileSync(join(dir, 'transactions-list.component.ts'), 'utf8');
  const scss = readFileSync(join(dir, 'transactions-list.component.scss'), 'utf8');
  const column = html.slice(
    html.indexOf('<div class="sig-stack">'),
    html.indexOf('</div>', html.indexOf('<div class="sig-stack">')),
  );
  const unrecognized = column.indexOf("@if (tx['_sigUnrecognized']?.[vindex]) {");
  const unsigned = column.indexOf("} @else if (!tx['_sigs']?.[vindex]?.length) {");
  assert.ok(unrecognized >= 0 && unsigned > unrecognized, 'the unrecognized branch comes first');
  assert.match(
    column.slice(unrecognized, unsigned),
    /class="sig sig-key sig-unrecognized" ngbTooltip="unrecognized signature"/,
  );
  assert.match(column.slice(unrecognized, unsigned), /\['fas', 'circle-question'\]/);
  assert.match(column.slice(unsigned), /class="sig sig-key sig-no-lock" ngbTooltip="unsigned"[\s\S]*'lock-open'/);
  assert.match(column, /\[ngbTooltip\]="sig\.label \|\| sighashLabels\[sig\.sighash\]"/);
  assert.equal(
    html.match(/\[ngbTooltip\]="sigInfo\.sig\.label \|\| sighashLabels\[sigInfo\.sig\.sighash\]"/g)?.length,
    2,
  );
  assert.doesNotMatch(html, /\[ngbTooltip\]="sighashLabels\[/);
  assert.match(ts, /tx\['_sigUnrecognized'\] = tx\.vin\.map\(vin => isUnrecognizedInputSignature\(vin\)\);/);
  assert.match(ts, /\|\| allInputsUnsigned\(tx\['_sigs'\], tx\['_sigUnrecognized'\]\);/);
  assert.match(scss, /&\.sig-unrecognized \{\n\t\t--sigColor: var\(--grey\);\n\t\}/);
  // The icon of the unrecognized state is registered by upstream (faQuestionCircle is circle-question).
  assert.match(
    readFileSync(join(SRC, 'frontend/src/app/shared/shared.module.ts'), 'utf8'),
    /library\.addIcons\(faQuestionCircle\);/,
  );
});
