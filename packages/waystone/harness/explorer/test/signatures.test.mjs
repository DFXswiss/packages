// The signature column of the explorer for P2MR inputs under the BIP drafts, on the patched upstream source (test/run.sh
// builds the bundle WAYSTONE_EXPLORER_UTILS of frontend/src/app/shared/transaction.utils.ts and names the patched checkout
// WAYSTONE_EXPLORER_SRC). The spends come from spends.mjs and from the
// known-answer files of ../../fixtures, which the node of ../../regtest-node judges. No key is used; nothing is signed or sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  GRANT,
  ONE,
  TWO,
  checksig,
  filler,
  input,
  keyInput,
  merkleRoot,
  p2mrInput,
  push,
  statefulBytes,
  wayscriptKey,
  wayscriptSignature,
  witnessesOf,
} from './spends.mjs';

const UTILS = process.env.WAYSTONE_EXPLORER_UTILS;
const SRC = process.env.WAYSTONE_EXPLORER_SRC;
if (!UTILS || !SRC) throw new Error('run through test/run.sh (WAYSTONE_EXPLORER_UTILS, WAYSTONE_EXPLORER_SRC)');
const {
  processInputSignatures,
  parseP2mrInput,
  inputSignatureNote,
  allInputsUnsigned,
  computeLeafHash,
  computeMerkleRoot,
  describeLeaf,
  shrincsMode,
  SighashFlag,
} = await import(UTILS);

const COMPONENTS = {
  0x01: ['secp256k1'],
  0x02: ['secp521r1'],
  0x03: ['secp256k1', 'secp521r1'],
  0x40: ['SHRINCS'],
  0x41: ['secp256k1', 'SHRINCS'],
  0x42: ['secp521r1', 'SHRINCS'],
  0x43: ['secp256k1', 'secp521r1', 'SHRINCS'],
};
const TYPES = Object.keys(COMPONENTS).map(Number);
const HASH_TYPES = {
  0x01: 'SIGHASH_ALL',
  0x02: 'SIGHASH_NONE',
  0x03: 'SIGHASH_SINGLE',
  0x81: 'SIGHASH_ALL | ACP',
  0x82: 'SIGHASH_NONE | ACP',
  0x83: 'SIGHASH_SINGLE | ACP',
};
const byte = (value) => value.toString(16).padStart(2, '0');
const kindOf = (vin) => parseP2mrInput(vin).kind;

function assertUnrecognized(vin, name) {
  assert.equal(kindOf(vin), 'unrecognized', name);
  assert.equal(inputSignatureNote(vin), 'unrecognized signature', name);
  assert.deepEqual(processInputSignatures(vin), [], name);
}

test('all seven key types: one signature, split by the fixed sizes, the SHRINCS part is the remainder', () => {
  for (const type of TYPES) {
    for (const depth of type & 0x40 ? [0, 1, 20, 255] : [0]) {
      const vin = keyInput(type, { depth });
      const name = `0x${byte(type)} depth ${depth}`;
      const { kind, leaf, signatures } = parseP2mrInput(vin);
      assert.equal(kind, 'signed', name);
      assert.equal(inputSignatureNote(vin), null, name);
      assert.deepEqual(processInputSignatures(vin), signatures, name);
      assert.equal(signatures.length, 1, name);
      assert.equal(signatures[0].signature, vin.witness[0], name);
      assert.equal(signatures[0].sighash, SighashFlag.ALL, name);
      const mode = depth ? `stateful, depth ${depth}` : 'stateless';
      const names = COMPONENTS[type].map((n) => (n === 'SHRINCS' ? `${n} ${mode}` : n)).join(' + ');
      assert.equal(
        signatures[0].label,
        `SIGHASH_ALL (Wayscript 0x${byte(type)}: ${names}; not verified by the explorer)`,
      );
      const [check] = leaf.checks;
      const sizes = { secp256k1: 64, secp521r1: 131, SHRINCS: depth ? statefulBytes(depth) : 5777 };
      assert.deepEqual(
        check.parts.map((part) => [part.name, part.bytes]),
        COMPONENTS[type].map((n) => [n, sizes[n]]),
        name,
      );
      assert.equal(check.parts.map((part) => part.signature).join('') + '01', vin.witness[0], name);
      assert.equal(byte(type) + check.parts.map((part) => part.key).join(''), wayscriptKey(type, 'wallet'), name);
    }
  }
  const largest = keyInput(0x43).witness;
  assert.equal(largest[0].length / 2, 5973);
  assert.equal(largest[1].length / 2, 150);
  assert.equal(largest[2], 'c2');
});

test('the six hash types are read from the last byte; every other one is unrecognized', () => {
  for (const type of TYPES) {
    for (let hashType = 0; hashType < 256; hashType++) {
      const vin = keyInput(type, { hashType });
      if (HASH_TYPES[hashType]) {
        const [signature] = processInputSignatures(vin);
        assert.equal(signature.sighash, hashType);
        assert.ok(signature.label.startsWith(`${HASH_TYPES[hashType]} (Wayscript`));
      } else {
        assertUnrecognized(vin, `0x${byte(type)} with hash type 0x${byte(hashType)}`);
      }
    }
  }
});

test('a signature one byte short or long, or of a missing component, is unrecognized', () => {
  for (const type of TYPES) {
    const signature = wayscriptSignature(type);
    assertUnrecognized(keyInput(type, { signature: signature.slice(2) }), `0x${byte(type)} short`);
    assertUnrecognized(keyInput(type, { signature: `00${signature}` }), `0x${byte(type)} long`);
    assertUnrecognized(keyInput(type, { signature: signature.slice(-2) }), `0x${byte(type)} hash type only`);
  }
  assertUnrecognized(keyInput(0x43, { signature: wayscriptSignature(0x03) }), 'no SHRINCS part');
  assertUnrecognized(keyInput(0x43, { signature: wayscriptSignature(0x42) }), 'no secp256k1 part');
});

test('SHRINCS: the first byte fixes the length, 0xff is stateless', () => {
  assert.equal(shrincsMode(filler('s', 5777, 'ff')), 'stateless');
  assert.equal(shrincsMode(filler('s', 5776, 'ff')), null);
  assert.equal(shrincsMode(''), null);
  for (const depth of [1, 8, 9, 32, 33, 255]) {
    const head = byte(255 - depth);
    assert.equal(shrincsMode(filler('s', statefulBytes(depth), head)), `stateful, depth ${depth}`);
    assert.equal(shrincsMode(filler('s', statefulBytes(depth) + 1, head)), null);
  }
  assert.equal(statefulBytes(1), 548);
});

test('a defined key type with key data of the wrong length, and an empty key, are unrecognized', () => {
  for (const type of TYPES) {
    const key = wayscriptKey(type);
    for (const wrong of [key.slice(0, -2), `${key}00`, byte(type)]) {
      assertUnrecognized(p2mrInput(checksig(wrong), [wayscriptSignature(type)]), `0x${byte(type)}, ${wrong.length / 2}`);
    }
  }
  assertUnrecognized(p2mrInput('00ac', [wayscriptSignature(1)]), 'empty key');
});

test('every other first byte is an unknown key type whose check every non-empty element passes', () => {
  for (let type = 0; type < 256; type++) {
    if (COMPONENTS[type]) continue;
    const script = checksig(byte(type) + filler('key', 32));
    const vin = p2mrInput(script, ['aa']);
    assert.equal(kindOf(vin), 'unknown-key');
    assert.equal(
      inputSignatureNote(vin),
      `unknown key type 0x${byte(type)}: every non-empty element succeeds, no signature is needed`,
    );
    assert.deepEqual(processInputSignatures(vin), []);
    assert.equal(kindOf(p2mrInput(script, [''])), 'unsigned');
  }
});

test('the leaf version is the whole first byte of the control block; every one but 0xc2 is undefined', () => {
  for (let version = 0; version < 256; version++) {
    // 0x50 as the last element is an annex, so a single-leaf control block 0x50 cannot be used on its own.
    if (version === 0x50) continue;
    const vin = keyInput(0x43, { version });
    if (version === 0xc2) {
      assert.equal(kindOf(vin), 'signed');
      continue;
    }
    assert.equal(kindOf(vin), 'undefined-leaf');
    const hex = `0x${byte(version)}`;
    assert.equal(inputSignatureNote(vin), `undefined leaf version ${hex}: the script does not run`);
    assert.equal(describeLeaf(parseP2mrInput(vin).leaf).title, `Undefined leaf version ${hex}`);
  }
  // 0xc3 is no 0xc2 with a parity bit: the commitment covers the byte as it is.
  const [signature, script] = keyInput(0x43).witness;
  assertUnrecognized(input(keyInput(0x43).prevout.scriptpubkey, [signature, script, 'c3']), 'c3 on a c2 output');
  // An undefined leaf needs no stack element and no decodable script.
  assert.equal(kindOf(p2mrInput('ff', [], { version: 0xc0 })), 'undefined-leaf');
  assertUnrecognized(p2mrInput('ff', []), 'an undecodable Wayscript leaf');
});

test('Merkle paths of 0 to 128 steps prove the leaf; a longer, cut or changed one does not', () => {
  for (const steps of [0, 1, 2, 7, 128]) {
    const path = Array.from({ length: steps }, (_, i) => filler(`step/${i}`, 32));
    const vin = keyInput(0x42, { path });
    const { kind, leaf } = parseP2mrInput(vin);
    assert.equal(kind, 'signed', `${steps} steps`);
    assert.deepEqual(leaf.path, path);
    assert.equal(leaf.controlBytes, 1 + 32 * steps);
    assert.equal(leaf.root, vin.prevout.scriptpubkey.slice(4));
    assert.equal(leaf.leaf, computeLeafHash(vin.witness[1], 0xc2));
    assert.equal(leaf.leaf, merkleRoot(vin.witness[1]));
    assert.equal(computeMerkleRoot(vin.witness[1], 0xc2, path), merkleRoot(vin.witness[1], 0xc2, path));
    const cut = structuredClone(vin);
    cut.witness[2] = cut.witness[2].slice(0, -2) || '';
    assertUnrecognized(cut, `${steps} steps, cut`);
    const changed = structuredClone(vin);
    changed.witness[2] += '00'.repeat(32);
    assertUnrecognized(changed, `${steps} steps and another one`);
  }
  assertUnrecognized(keyInput(1, { path: Array(129).fill('11'.repeat(32)) }), '129 steps');
});

test('an annex is stripped and shown, whatever the leaf version', () => {
  for (const annex of ['50', `50${filler('annex', 40)}`]) {
    const vin = keyInput(0x43, { annex });
    const { kind, leaf } = parseP2mrInput(vin);
    assert.equal(kind, 'signed');
    assert.equal(leaf.annex, annex);
    assert.equal(parseP2mrInput(keyInput(0x43, { annex, version: 0xc0 })).leaf.annex, annex);
  }
  assert.equal(parseP2mrInput(keyInput(0x43)).leaf.annex, undefined);
  const spk = keyInput(1).prevout.scriptpubkey;
  assertUnrecognized(input(spk, ['50']), 'one element that starts with 0x50 is no annex');
  assertUnrecognized(input(spk, ['c2', '50aa']), 'nothing but a control block beside the annex');
});

test('scripts with several keys: the first key takes the top element, empty signatures are no signatures', () => {
  const [a, b, c] = [0x01, 0x02, 0x43].map((type, i) => wayscriptKey(type, `key ${i}`));
  const [sa, sb, sc] = [0x01, 0x02, 0x43].map((type, i) => wayscriptSignature(type, { label: `signature ${i}` }));
  const both = `${push(a)}ad${push(b)}ac`;
  const two = parseP2mrInput(p2mrInput(both, [sb, sa]));
  assert.deepEqual(two.signatures.map((s) => s.signature), [sa, sb]);
  assert.deepEqual([two.leaf.mandatory, two.leaf.threshold], [2, 0]);
  assert.equal(describeLeaf(two.leaf).title, 'All 2 keys must sign');
  assertUnrecognized(p2mrInput(both, [sa, sb]), 'swapped');
  assertUnrecognized(p2mrInput(both, [sa]), 'one element for two keys');

  const threshold = `${push(a)}ac${push(b)}ba${push(c)}ba529c`;
  const some = parseP2mrInput(p2mrInput(threshold, [sc, '', sa]));
  assert.equal(some.kind, 'signed');
  assert.deepEqual(some.leaf.checks.map((check) => check.signed), [true, false, true]);
  assert.deepEqual([some.leaf.mandatory, some.leaf.threshold], [0, 2]);
  assert.equal(describeLeaf(some.leaf).title, 'Exactly 2 of 3 keys must sign');
  assert.equal(some.leaf.counted, 'exactly 2 of 3');
  const least = parseP2mrInput(p2mrInput(threshold.replace(/9c$/, 'a2'), [sc, '', sa]));
  assert.equal(least.leaf.counted, 'at least 2 of 3');
  assert.equal(describeLeaf(least.leaf).title, 'At least 2 of 3 keys must sign');
  // Every key is needed: the same with both opcodes
  for (const equal of ['9c', 'a2']) {
    const every = parseP2mrInput(p2mrInput(threshold.replace(/529c$/, `53${equal}`), [sc, sb, sa]));
    assert.equal(every.leaf.counted, '');
    assert.equal(describeLeaf(every.leaf).title, 'All 3 keys must sign');
  }
  assert.equal(kindOf(p2mrInput(threshold, ['', '', ''])), 'unsigned');
  assertUnrecognized(p2mrInput(threshold.replace(/529c$/, '549c'), [sc, sb, sa]), '4 of 3');

  // Time locks before, between and after the checks do not move the keys.
  for (const script of [`5ab275${checksig(a)}`, `03102700b175${checksig(a)}`, `${push(a)}ad5ab2`]) {
    assert.equal(kindOf(p2mrInput(script, [sa])), 'signed', script);
  }
  // Signatures of a known and of an unknown key type in one script show the known one.
  const mixed = p2mrInput(`${push('04aa')}ad${push(b)}ac`, [sb, 'ff']);
  assert.equal(processInputSignatures(mixed).length, 1);
  assert.deepEqual(describeLeaf(parseP2mrInput(mixed).leaf), {
    title: 'All 2 key checks must succeed',
    text:
      'Key types: 0x04, 0x02. No rule is defined for an unknown key type: its check needs no signature, every ' +
      'non-empty element succeeds. The network node checks the signatures of the other keys.',
  });
  // Scripts the explorer does not decode keep their proven leaf.
  for (const [script, stack] of [
    ['51', []],
    [`63${checksig(a)}68`, [sa, '01']],
    [`4d`, [sa]],
    [`20aa`, [sa]],
    [`5ab2`, []],
  ]) {
    const vin = p2mrInput(script, stack);
    assertUnrecognized(vin, script);
    assert.equal(parseP2mrInput(vin).leaf.checks, null);
    assert.equal(describeLeaf(parseP2mrInput(vin).leaf).title, 'Script revealed');
  }
});

test('the words of a revealed leaf, with the recommendation of the drafts where a path has only secp256k1', () => {
  const advice = /recommend that every spending path requires at least one secp521r1 or SHRINCS signature/;
  for (const type of TYPES) {
    const { title, text } = describeLeaf(parseP2mrInput(keyInput(type)).leaf);
    const n = COMPONENTS[type].length;
    assert.equal(title, n > 1 ? `All ${n} signatures are required` : 'One signature is required');
    assert.match(text, /The network node checks the signatures\./);
    assert.equal(advice.test(text), type === 0x01, `0x${byte(type)}`);
  }
  assert.match(
    describeLeaf(parseP2mrInput(keyInput(0x43)).leaf).text,
    /^One key of type 0x43 requires secp256k1, secp521r1 and SHRINCS together\./,
  );
  const [k1, k2] = [wayscriptKey(0x01), wayscriptKey(0x42)];
  const [s1, s2] = [wayscriptSignature(0x01), wayscriptSignature(0x42)];
  const text = (script, stack) => describeLeaf(parseP2mrInput(p2mrInput(script, stack)).leaf).text;
  assert.doesNotMatch(text(`${push(k1)}ad${push(k2)}ac`, [s2, s1]), advice);
  assert.match(text(`${push(k1)}ac${push(k2)}ba519c`, ['', s1]), advice);
  assert.match(text(checksig('04aa'), ['01']), advice);
});

test('mandatory checks before a threshold stay apart from it, and only what every combination contains is required', () => {
  const advice = /recommend that every spending path requires at least one secp521r1 or SHRINCS signature/;
  const key = (type, n) => wayscriptKey(type, `key ${n}`);
  const signature = (type, n) => wayscriptSignature(type, { label: `signature ${n}` });
  /** `verified` keys with CHECKSIGVERIFY, then `counted` keys with `n` of them needed; the first `signing` counted keys sign. */
  const read = (verified, counted, n, { equal = '9c', signing = n } = {}) => {
    const all = [...verified, ...counted];
    const script =
      verified.map((type, i) => `${push(key(type, i))}ad`).join('') +
      counted.map((type, i) => `${push(key(type, verified.length + i))}${i ? 'ba' : 'ac'}`).join('') +
      byte(0x50 + n) +
      equal;
    const stack = all.map((type, i) => (i < verified.length + signing ? signature(type, i) : '')).reverse();
    const { kind, leaf } = parseP2mrInput(p2mrInput(script, stack));
    assert.equal(kind, 'signed');
    const { title, text } = describeLeaf(leaf);
    return { rule: [leaf.mandatory, leaf.threshold], title, text, advised: advice.test(text) };
  };

  for (const [equal, words] of [['9c', 'exactly'], ['a2', 'at least']]) {
    // a mandatory SHRINCS key and one of two secp256k1 keys: every spend has a SHRINCS signature
    const strongFirst = read([0x40], [0x01, 0x01], 1, { equal });
    assert.deepEqual(strongFirst.rule, [1, 1]);
    assert.equal(strongFirst.title, `Key 0x40 required, and ${words} 1 of 2 other keys`);
    assert.ok(strongFirst.text.startsWith(`Key types: 0x40 (required); 0x01, 0x01 (${words} 1 of 2).`), strongFirst.text);
    assert.equal(strongFirst.advised, false);
    // a mandatory secp256k1 key and one of two strong keys: the threshold requires a strong one
    const weakFirst = read([0x01], [0x02, 0x40], 1, { equal });
    assert.equal(weakFirst.title, `Key 0x01 required, and ${words} 1 of 2 other keys`);
    assert.equal(weakFirst.advised, false);
  }
  // [mandatory key types, threshold key types, n, advice of the drafts]
  for (const [verified, counted, n, advised] of [
    [[0x01], [0x01, 0x40], 1, true], // the weak one of the two is enough
    [[0x01], [0x01, 0x40], 2, false],
    [[0x01, 0x01], [0x01, 0x01, 0x43], 2, true],
    [[0x01, 0x42], [0x01, 0x01, 0x01], 2, false],
    [[0x01], [0x01, 0x02, 0x40], 2, false], // at most one of two is weak
    [[], [0x01, 0x40], 1, true],
    [[], [0x02, 0x40], 1, false],
    [[], [0x01, 0x01, 0x40], 2, true],
    [[], [0x01, 0x40, 0x42], 2, false],
  ]) {
    const name = JSON.stringify([verified, counted, n]);
    const { rule, title, advised: shown } = read(verified, counted, n);
    const every = n === counted.length;
    assert.deepEqual(rule, every ? [verified.length + n, 0] : [verified.length, n], name);
    assert.equal(shown, advised, name);
    if (every) assert.equal(title, `All ${verified.length + n} keys must sign`, name);
    else if (!verified.length) assert.equal(title, `Exactly ${n} of ${counted.length} keys must sign`, name);
    else if (verified.length > 1) assert.equal(title, `2 keys required, and exactly ${n} of 3 other keys`, name);
  }
  // the words describe the rule, not the keys that happened to sign
  assert.equal(read([0x01], [0x01, 0x40], 1, { equal: 'a2', signing: 2 }).advised, true);

  // Forms whose rule is not certain are shown without one.
  const [k, a, b] = [key(0x40, 0), key(0x01, 1), key(0x01, 2)];
  const [sk, sa, sb] = [signature(0x40, 0), signature(0x01, 1), signature(0x01, 2)];
  const oneOfTwo = `${push(a)}ac${push(b)}ba519c`;
  for (const [name, script, stack] of [
    ['a threshold inside IF', `${push(k)}ad63${oneOfTwo}67${push(a)}ac68`, ['', sa, '01', sk]],
    ['a mandatory check inside IF', `63${push(k)}ad68${oneOfTwo}`, ['', sa, sk, '01']],
    ['a threshold before another check', `${oneOfTwo}69${push(k)}ac`, [sk, '', sa]],
    ['a threshold whose result is added to', `${oneOfTwo}${push(k)}ba529c`, [sk, '', sa]],
    ['a threshold with its result inverted', `${push(k)}ad${oneOfTwo}91`, ['', sa, sk]],
    ['two alternatives joined with BOOLOR', `${push(k)}ac7c${push(a)}ac9b`, [sa, sk]],
    ['a mandatory key repeated in the threshold', `${push(a)}ad${oneOfTwo}`, ['', sa, sa]],
    ['a key repeated in the threshold', `${push(a)}ac${push(a)}ba${push(b)}ba529c`, ['', sa, sa]],
    ['a threshold of zero', `${push(k)}ad${push(a)}ac${push(b)}ba009c`, ['', '', sk]],
    ['a threshold above the counted keys', `${push(k)}ad${push(a)}ac${push(b)}ba539c`, [sb, sa, sk]],
    ['a time lock of zero as the result', `${push(k)}ad00b2`, [sk]],
  ]) {
    const vin = p2mrInput(script, stack);
    assertUnrecognized(vin, name);
    const { leaf } = parseP2mrInput(vin);
    assert.equal(leaf.checks, null, name);
    const words = describeLeaf(leaf);
    assert.equal(words.title, 'Script revealed', name);
    assert.doesNotMatch(words.text, advice, name);
  }
});

test('an unknown key type in any place of any decoded form: checks that succeed, never signatures that are required', () => {
  const advice = /recommend that every spending path requires at least one secp521r1 or SHRINCS signature/;
  const needsNone = /No rule is defined for an unknown key type: its check needs no signature, every non-empty element succeeds\./;
  const known = (type) => TYPES.includes(type);
  const strong = (type) => known(type) && (type & 0x42) !== 0;
  const types = (list) => list.map((type) => `0x${byte(type)}`).join(', ');
  const key = (type, i) => (known(type) ? wayscriptKey(type, `key ${i}`) : `${byte(type)}${byte(i)}`);
  // Every form of checkedKeys: [mandatory checks, counted checks, needed, script of the keys, words of the threshold]
  const verify = (keys) => keys.map((k) => `${push(k)}ad`).join('');
  const count = (keys) => keys.map((k, i) => `${push(k)}${i ? 'ba' : 'ac'}`).join('');
  const forms = { 'one CHECKSIG': [1, 0, 0, (keys) => checksig(keys[0])] };
  forms['a time lock, then CHECKSIG'] = [1, 0, 0, (keys) => `5ab275${checksig(keys[0])}`];
  forms['CHECKSIGVERIFY, then a time lock'] = [1, 0, 0, (keys) => `${verify(keys)}5ab2`];
  for (const n of [2, 3]) {
    forms[`${n} keys, CHECKSIGVERIFY and CHECKSIG`] = [n, 0, 0, (keys) => verify(keys.slice(0, -1)) + checksig(keys.at(-1))];
    forms[`${n} keys, CHECKSIGVERIFY and a time lock`] = [n, 0, 0, (keys) => `${verify(keys)}5ab2`];
  }
  for (const [name, equal, words] of [['NUMEQUAL', '9c', 'exactly'], ['GREATERTHANOREQUAL', 'a2', 'at least']]) {
    for (const mandatory of [0, 1, 2]) {
      for (const [n, counted] of [[1, 2], [2, 2], [2, 3]]) {
        const script = (keys) =>
          verify(keys.slice(0, mandatory)) + count(keys.slice(mandatory)) + byte(0x50 + n) + equal;
        forms[`${mandatory} mandatory, ${n} of ${counted}, ${name}`] =
          n === counted ? [mandatory + n, 0, 0, script] : [mandatory, counted, n, script, words];
      }
    }
  }
  let read = 0;
  for (const [form, [mandatory, counted, needed, script, bound]] of Object.entries(forms)) {
    const size = mandatory + counted;
    // Every choice of a weak, a strong and an unknown key type for every key
    for (let choice = 0; choice < 3 ** size; choice++) {
      const chosen = Array.from({ length: size }, (_, i) => [0x01, 0x42, 0x04][Math.floor(choice / 3 ** i) % 3]);
      const name = `${form}: ${types(chosen)}`;
      const first = chosen.slice(0, mandatory);
      const others = chosen.slice(mandatory);
      const stack = chosen
        .map((type, i) => (i >= mandatory + needed ? '' : known(type) ? wayscriptSignature(type) : 'ff'))
        .reverse();
      const { kind, leaf } = parseP2mrInput(p2mrInput(script(chosen.map(key)), stack));
      assert.deepEqual([leaf.mandatory, leaf.threshold], [mandatory, needed], name);
      const rule = counted ? `${bound} ${needed} of ${counted}` : '';
      assert.equal(leaf.counted, rule, name);
      const met = chosen.slice(0, mandatory + needed);
      assert.equal(kind, met.some(known) ? 'signed' : 'unknown-key', name);
      const { title, text } = describeLeaf(leaf);
      read++;

      if (counted) {
        assert.ok(title.toLowerCase().includes(rule), name);
        if (mandatory) assert.ok(text.includes(`${types(others)} (${rule}).`), name);
      } else {
        assert.doesNotMatch(title + text, /exactly|at least \d/i, name);
      }
      const unknown = chosen.some((type) => !known(type));
      assert.equal(needsNone.test(text), unknown, name);
      if (unknown) {
        assert.doesNotMatch(title, /sign/i, name);
        const rest = text.replace(needsNone, '').replace(advice, '');
        assert.doesNotMatch(rest, /must sign|signatures? (?:is|are) required|requires/, name);
        const words =
          size === 1
            ? 'Unknown key type 0x04'
            : !counted
              ? `All ${mandatory} key checks must succeed`
              : !mandatory
                ? `${rule[0].toUpperCase()}${rule.slice(1)} key checks must succeed`
                : `${mandatory > 1 ? `${mandatory} key checks` : `Check of key ${types(first)}`} required, and ` +
                  `${rule} other key checks`;
        assert.equal(title, words, name);
        if (mandatory && counted) {
          assert.ok(text.startsWith(`Key types: ${types(first)} (check required); ${types(others)} (`), name);
        }
        assert.equal(/checks the signatures of the other keys\./.test(text), chosen.some(known), name);
      }
      // The advice appears exactly when some satisfying choice of checks has no strong signature.
      const weakest = others.filter((type) => !strong(type)).length >= needed && !first.some(strong);
      assert.equal(advice.test(text), weakest, name);
    }
  }
  assert.ok(read > 500, `${read} scripts`);
});

test('transfers of one and two inputs read as signed on every input', () => {
  for (const tx of [ONE, TWO]) {
    for (const vin of tx.vin) {
      assert.equal(kindOf(vin), 'signed');
      assert.equal(processInputSignatures(vin)[0].signature, vin.witness[0]);
    }
  }
  assert.equal(TWO.vin.length, 2);
  assert.notEqual(TWO.vin[0].witness[0], TWO.vin[1].witness[0]);
});

test('a P2MR input without a witness, with an empty witness or an empty signature is unsigned, not unrecognized', () => {
  const [vin] = ONE.vin;
  const spk = vin.prevout.scriptpubkey;
  for (const witness of [undefined, [], ['', vin.witness[1], 'c2']]) {
    const unsigned = input(spk, witness);
    assert.deepEqual(processInputSignatures(unsigned), []);
    assert.equal(inputSignatureNote(unsigned), null);
    assert.equal(kindOf(unsigned), 'unsigned');
  }
});

test('malformed witnesses are unrecognized', () => {
  const [signature, script, control] = ONE.vin[0].witness;
  const spk = ONE.vin[0].prevout.scriptpubkey;
  const cases = {
    'another P2MR output (it does not commit to the leaf)': input(TWO.vin[0].prevout.scriptpubkey, [
      signature,
      script,
      control,
    ]),
    'a leaf script one byte short': input(spk, [signature, script.slice(0, -2), control]),
    'upper-case hex': input(spk, [signature.toUpperCase(), script, control]),
    'odd-length hex': input(spk, [`${signature}0`, script, control]),
    'a non-hex item': input(spk, [signature, script, 'zz']),
    'a non-string item': input(spk, [signature, script, 0xc2]),
    'one item': input(spk, [signature]),
    'two items': input(spk, [signature, script]),
    'four items (two signatures)': input(spk, [signature, signature, script, control]),
    'an empty control block': input(spk, [signature, script, '']),
    'a P2TR control block': input(spk, [signature, script, `c1${'00'.repeat(32)}`]),
  };
  for (const [name, vin] of Object.entries(cases)) assertUnrecognized(vin, name);
});

test('inputs that spend no P2MR output are read exactly as upstream reads them', () => {
  const [p2mr] = ONE.vin;
  const program = p2mr.prevout.scriptpubkey.slice(4);
  // The same witness on outputs that are not exactly OP_2 OP_PUSHBYTES_32 <32 bytes>.
  for (const spk of [
    `5320${program}`,
    `5120${program}`,
    `0020${program}`,
    `5221${program}00`,
    `521f${program.slice(2)}`,
    `5220${program.toUpperCase()}`,
  ]) {
    const vin = input(spk, p2mr.witness, { type: spk.startsWith('5120') ? 'v1_p2tr' : 'unknown' });
    assert.equal(parseP2mrInput(vin), null, spk);
    assert.equal(inputSignatureNote(vin), null, spk);
    assert.deepEqual(processInputSignatures(vin), [], spk);
  }
  // No prevout (a coinbase or an unknown previous output).
  assert.equal(parseP2mrInput({ is_coinbase: true, witness: [] }), null);
  assert.deepEqual(processInputSignatures({ is_coinbase: true }), []);

  // Signed upstream paths keep their readings: the P2WPKH grant, a P2TR key path, a P2PKH scriptSig.
  const grant = GRANT;
  assert.equal(grant.vin[0].prevout.scriptpubkey_type, 'v0_p2wpkh');
  const [der] = processInputSignatures(grant.vin[0]);
  assert.equal(der.signature, grant.vin[0].witness[0]);
  assert.equal(der.sighash, SighashFlag.ALL);
  assert.equal(der.label, undefined);
  assert.equal(inputSignatureNote(grant.vin[0]), null);
  const schnorr = 'ab'.repeat(64);
  assert.deepEqual(processInputSignatures(input(`5120${program}`, [schnorr], { type: 'v1_p2tr' })), [
    { signature: schnorr, sighash: SighashFlag.DEFAULT },
  ]);
  assert.deepEqual(processInputSignatures(input(`5120${program}`, [`${schnorr}83`], { type: 'v1_p2tr' })), [
    { signature: `${schnorr}83`, sighash: 0x83 },
  ]);
  const p2pkh = {
    ...input(`76a914${'11'.repeat(20)}88ac`, undefined, { type: 'p2pkh' }),
    scriptsig_asm: `OP_PUSHBYTES_71 ${grant.vin[0].witness[0]} OP_PUSHBYTES_33 ${grant.vin[0].witness[1]}`,
  };
  assert.deepEqual(processInputSignatures(p2pkh), [{ signature: grant.vin[0].witness[0], sighash: SighashFlag.ALL }]);
  // An unsigned P2WPKH input stays unsigned.
  const unsigned = input(grant.vin[0].prevout.scriptpubkey, [], { type: 'v0_p2wpkh' });
  assert.deepEqual(processInputSignatures(unsigned), []);
  assert.equal(inputSignatureNote(unsigned), null);
});

test('every other upstream input type keeps its reading (p2pk, multisig, p2sh with and without witness, p2wsh)', () => {
  const [der, pubkey] = GRANT.vin[0].witness;
  const der83 = `${der.slice(0, -2)}83`;
  const sig = (signature, sighash) => ({ signature, sighash });
  const hash20 = '11'.repeat(20);
  const cases = {
    p2pk: [
      { ...input(`21${pubkey}ac`, undefined, { type: 'p2pk' }), scriptsig_asm: `OP_PUSHBYTES_71 ${der}` },
      [sig(der, 1)],
    ],
    multisig: [
      {
        ...input(`5121${pubkey}51ae`, undefined, { type: 'multisig' }),
        scriptsig_asm: `OP_0 OP_PUSHBYTES_71 ${der} OP_PUSHBYTES_71 ${der83}`,
      },
      [sig(der, 1), sig(der83, 0x83)],
    ],
    'p2sh-p2wpkh (witness)': [
      {
        ...input(`a914${hash20}87`, [der, pubkey], { type: 'p2sh' }),
        scriptsig_asm: `OP_PUSHBYTES_22 0014${hash20}`,
      },
      [sig(der, 1)],
    ],
    'p2sh multisig (scriptSig and redeem script)': [
      {
        ...input(`a914${hash20}87`, undefined, { type: 'p2sh' }),
        scriptsig_asm: `OP_0 OP_PUSHBYTES_71 ${der83} OP_PUSHBYTES_37 5121${pubkey}51ae`,
        inner_redeemscript_asm: `OP_PUSHNUM_1 OP_PUSHBYTES_33 ${pubkey} OP_PUSHNUM_1 OP_CHECKMULTISIG`,
      },
      [sig(der83, 0x83)],
    ],
    p2wsh: [
      input(`0020${'22'.repeat(32)}`, ['', der, der83, `5121${pubkey}51ae`], { type: 'v0_p2wsh' }),
      [sig(der, 1), sig(der83, 0x83)],
    ],
    'p2wsh without signature': [input(`0020${'22'.repeat(32)}`, ['', `5121${pubkey}51ae`], { type: 'v0_p2wsh' }), []],
    // esplora omits `witness` for an input without one
    'p2wpkh without witness': [input(GRANT.vin[0].prevout.scriptpubkey, undefined, { type: 'v0_p2wpkh' }), []],
    'p2wsh without witness': [input(`0020${'22'.repeat(32)}`, undefined, { type: 'v0_p2wsh' }), []],
  };
  for (const [name, [vin, expected]] of Object.entries(cases)) {
    assert.deepEqual(processInputSignatures(vin), expected, name);
    assert.equal(parseP2mrInput(vin), null, name);
    assert.equal(inputSignatureNote(vin), null, name);
  }
});

test('default mode: only transactions whose every input is proven unsigned count as all unsigned', () => {
  const read = (vins) => [
    vins.map((vin) => processInputSignatures(vin)),
    vins.map((vin) => inputSignatureNote(vin)),
  ];
  const [p2mr] = ONE.vin;
  const spk = p2mr.prevout.scriptpubkey;
  const grant = GRANT.vin[0];
  const malformed = input(spk, [p2mr.witness[0], p2mr.witness[1], 'c3']);
  const empty = input(spk, []);
  const cases = {
    'a one-input transfer': [ONE.vin, false],
    'a two-input transfer': [TWO.vin, false],
    'an undefined leaf version': [[keyInput(0x43, { version: 0xc0 })], false],
    'an unknown key type': [[p2mrInput(checksig('04aa'), ['01'])], false],
    'the P2WPKH grant': [[grant], false],
    'an unrecognized P2MR input': [[malformed], false],
    'two unrecognized P2MR inputs': [[malformed, malformed], false],
    'an unrecognized and an empty P2MR input': [[malformed, empty], false],
    'one P2MR input without witness': [[empty], true],
    'two P2MR inputs without witness': [[empty, input(spk, undefined)], true],
    'an unsigned P2WPKH and an empty P2MR input': [[input(grant.prevout.scriptpubkey, [], { type: 'v0_p2wpkh' }), empty], true],
    'a signed P2WPKH and an empty P2MR input': [[grant, empty], false],
  };
  for (const [name, [vins, expected]] of Object.entries(cases)) {
    assert.equal(allInputsUnsigned(...read(vins)), expected, name);
  }
});

const fixture = (name) => JSON.parse(readFileSync(new URL(`../../fixtures/${name}`, import.meta.url), 'utf8'));

test('known-answer cases of the node: the explorer agrees wherever the witness and the output alone decide', () => {
  const { cases } = fixture('wayscript-cases.json');
  const read = { outputs: 0, commitment: 0, encoding: 0, types: 0, unknown: 0, leaves: 0, thresholds: 0 };
  for (const c of cases) {
    const witnesses = witnessesOf(c.tx);
    assert.equal(witnesses.length, c.prevouts.length, c.id);
    const vins = c.prevouts.map((prevout, i) => input(prevout.scriptPubKey, witnesses[i]));
    // Outputs that only look like P2MR carry no Wayscript rule.
    for (const [i, prevout] of c.prevouts.entries()) {
      if (/^5220.{64}$/.test(prevout.scriptPubKey)) continue;
      read.outputs++;
      assert.equal(parseP2mrInput(vins[i]), null, `${c.id}, input ${i}`);
    }
    const vin = vins[c.input];
    const parsed = parseP2mrInput(vin);
    if (['program_mismatch', 'control_size'].includes(c.expect)) {
      read.commitment++;
      assertUnrecognized(vin, c.id);
      assert.equal(parsed.leaf, undefined, c.id);
    } else if (c.expect === 'witness_empty') {
      assert.equal(parsed.kind, 'unsigned', c.id);
    } else if (['key_data_size', 'sig_size', 'pubkey_empty', 'hash_type'].includes(c.expect)) {
      // SIGHASH_SINGLE without an output of the same index is a valid encoding; only the node sees the outputs.
      if (c.id.endsWith('-no-output')) {
        assert.equal(parsed.kind, 'signed', c.id);
      } else {
        read.encoding++;
        assertUnrecognized(vin, c.id);
      }
    }
    if (c.expect !== 'valid') continue;
    const type = /^type-([0-9a-f]{2})(-stateless)?$/.exec(c.id);
    if (type) {
      read.types++;
      const keyType = parseInt(type[1], 16);
      assert.equal(parsed.kind, 'signed', c.id);
      const [check] = parsed.leaf.checks;
      assert.equal(check.keyType, keyType, c.id);
      assert.deepEqual(check.parts.map((part) => part.name), COMPONENTS[keyType], c.id);
      if (type[2]) assert.equal(check.parts.at(-1).mode, 'stateless', c.id);
    }
    if (/^unknown-type-(?:[0-9a-f]{2}|key-only)$/.test(c.id)) {
      read.unknown++;
      assert.equal(parsed.kind, 'unknown-key', c.id);
    }
    if (c.group === 'leaf versions') {
      read.leaves++;
      assert.equal(parsed.kind, 'undefined-leaf', c.id);
    }
    const threshold = /^threshold-(\d)(\d)$/.exec(c.id);
    if (threshold) {
      read.thresholds++;
      const signing = [1, 2, 3].map((key) => threshold.slice(1).map(Number).includes(key));
      assert.equal(parsed.kind, 'signed', c.id);
      assert.deepEqual(parsed.leaf.checks.map((check) => check.signed), signing, c.id);
      assert.deepEqual([parsed.leaf.mandatory, parsed.leaf.threshold], [0, 2], c.id);
    }
  }
  // The file has every kind of case this test reads.
  assert.ok(Object.values(read).every((count) => count > 0), JSON.stringify(read));
  assert.ok(read.types >= TYPES.length, `${read.types} key types`);
});

test('known-answer spends of the wallet: signed with key type 0x43 on every input, changed witnesses as the bytes say', () => {
  const { spends, negatives } = fixture('spends.json');
  assert.deepEqual(spends.map((spend) => spend.inputs), [1, 2, 8]);
  for (const spend of spends) {
    const witnesses = witnessesOf(spend.signedTx);
    assert.equal(witnesses.length, spend.inputs);
    for (const [i, witness] of witnesses.entries()) {
      const { kind, leaf } = parseP2mrInput(input(spend.prevouts[i].scriptPubKey, witness));
      assert.equal(kind, 'signed', `${spend.inputs} inputs, input ${i}`);
      assert.equal(leaf.checks[0].keyType, 0x43);
      assert.deepEqual(leaf.checks[0].parts.map((part) => part.bytes), [64, 131, 5777]);
    }
  }
  // The explorer verifies no signature: one that only the mathematics refuses reads as signed (and "not verified").
  const kinds = {
    'secp256k1 signature tampered': 'signed',
    'secp521r1 signature tampered': 'signed',
    'SHRINCS signature tampered': 'signed',
    'SHRINCS indicator byte not stateless': 'unrecognized',
    'hash type 0x00': 'unrecognized',
    'hash type SIGHASH_ALL|ANYONECANPAY (0x81), signed as 0x01': 'signed',
    'signature one byte short': 'unrecognized',
    'signature one byte long': 'unrecognized',
    'secp256k1 signature only': 'unrecognized',
    'secp256k1 and secp521r1 signatures only': 'unrecognized',
    'empty signature': 'unsigned',
    'annex added': 'signed',
    'control byte 0xc3': 'unrecognized',
    'Merkle path added': 'unrecognized',
    'another script': 'unrecognized',
    'no witness': 'unsigned',
  };
  const [{ prevouts }] = spends;
  assert.deepEqual(
    Object.fromEntries(negatives.map(({ name, witness }) => [name, kindOf(input(prevouts[0].scriptPubKey, witness))])),
    kinds,
  );
});

test('the patched transaction list: notes before unsigned, labels as tooltips, no input with a note counts as unsigned', () => {
  const dir = join(SRC, 'frontend/src/app/components/transactions-list');
  const html = readFileSync(join(dir, 'transactions-list.component.html'), 'utf8');
  const ts = readFileSync(join(dir, 'transactions-list.component.ts'), 'utf8');
  const scss = readFileSync(join(dir, 'transactions-list.component.scss'), 'utf8');
  const column = html.slice(
    html.indexOf('<div class="sig-stack">'),
    html.indexOf('</div>', html.indexOf('<div class="sig-stack">')),
  );
  const unrecognized = column.indexOf("@if (tx['_sigNotes']?.[vindex]; as note) {");
  const unsigned = column.indexOf("} @else if (!tx['_sigs']?.[vindex]?.length) {");
  assert.ok(unrecognized >= 0 && unsigned > unrecognized, 'the branch of the notes comes first');
  assert.match(
    column.slice(unrecognized, unsigned),
    /class="sig sig-key sig-unrecognized" \[ngbTooltip\]="note"/,
  );
  assert.match(column.slice(unrecognized, unsigned), /\['fas', 'circle-question'\]/);
  assert.match(column.slice(unsigned), /class="sig sig-key sig-no-lock" ngbTooltip="unsigned"[\s\S]*'lock-open'/);
  assert.match(column, /\[ngbTooltip\]="sig\.label \|\| sighashLabels\[sig\.sighash\]"/);
  assert.equal(
    html.match(/\[ngbTooltip\]="sigInfo\.sig\.label \|\| sighashLabels\[sigInfo\.sig\.sighash\]"/g)?.length,
    2,
  );
  assert.doesNotMatch(html, /\[ngbTooltip\]="sighashLabels\[/);
  assert.match(ts, /tx\['_sigNotes'\] = tx\.vin\.map\(vin => inputSignatureNote\(vin\)\);/);
  assert.match(ts, /\|\| allInputsUnsigned\(tx\['_sigs'\], tx\['_sigNotes'\]\);/);
  assert.match(scss, /&\.sig-unrecognized \{\n\t\t--sigColor: var\(--grey\);\n\t\}/);
  // The icon of the notes is registered by upstream (faQuestionCircle is circle-question).
  assert.match(
    readFileSync(join(SRC, 'frontend/src/app/shared/shared.module.ts'), 'utf8'),
    /library\.addIcons\(faQuestionCircle\);/,
  );
});
