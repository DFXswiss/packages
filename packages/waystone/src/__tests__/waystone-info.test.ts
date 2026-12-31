import { createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import {
  ANNEX_TAG,
  BITCOIN_HRP,
  P2MR_MAX_DEPTH,
  P2MR_WITNESS_VERSION,
  SECP521R1_PUBLIC_KEY_BYTES,
  SECP521R1_SIGNATURE_BYTES,
  SHRINCS_C_SOURCE,
  SHRINCS_PUBLIC_KEY_BYTES,
  SHRINCS_STATELESS_SIGNATURE_BYTES,
  WAYSCRIPT_COMPONENTS,
  WAYSCRIPT_HASH_TYPES,
  WAYSCRIPT_KEY_TYPES,
  WAYSCRIPT_LEAF_VERSION,
  WAYSCRIPT_MAX_INITIAL_ELEMENT_BYTES,
  WAYSCRIPT_MAX_PUSH_BYTES,
  WAYSCRIPT_SHRINCS_CONTEXT,
  WAYSTONE_REGTEST_HASH_TYPE,
  WAYSTONE_SPECS,
  WAYSTONE_TRIPLE_CONTROL_BLOCK_HEX,
  WAYSTONE_TRIPLE_HASH_TYPE,
  WAYSTONE_TRIPLE_KEY_TYPE_BYTE,
  WAYSTONE_TRIPLE_PUBLIC_KEY_BYTES,
  WAYSTONE_TRIPLE_SCRIPT_BYTES,
  WAYSTONE_TRIPLE_SIGNATURE_BYTES,
  bytesToHex,
  checkP2mrInput,
  checkWaystoneTripleInput,
  hexToBytes,
  loadShrincs,
  p2mrAddress,
  p2mrBranchHash,
  p2mrLeafHash,
  p2mrScriptPubKey,
  p2mrTree,
  parseRawTx,
  secp521r1Verify,
  serializeRawTx,
  taggedHash,
  waystoneTripleLeafScript,
  waystoneTripleOutput,
  wayscriptSigHash,
  wayscriptSigMsg,
  wayscriptSignatureCost,
  type P2mrSpendError,
  type Shrincs,
} from '../index';
import kat from './fixtures/wayscript-kat.json';
import { FIXTURES, cases, manifest, standard } from './helpers/waystone-info';

/**
 * waystoneinfo/waystone.info defines the standard; this package follows it. Every value of the definition that the code
 * holds is compared with the pinned copy here, and every transaction of the network's own scenario is checked.
 */

const byte = (value: number) => `0x${value.toString(16).padStart(2, '0')}`;
const definition = standard();
const signing = (keyType: number) => kat.signing.find((entry) => entry.keyType === keyType);

/** The path of every field of `value`, nested ones too; the entries of a list share one path, `list[]`. */
function fieldsOf(value: unknown, path = ''): string[] {
  if (Array.isArray(value))
    return value.length ? [...new Set(value.flatMap((entry) => fieldsOf(entry, `${path}[]`)))] : [`${path}[]`];
  if (value === null || typeof value !== 'object') return [path];
  return Object.entries(value).flatMap(([name, field]) => fieldsOf(field, path ? `${path}.${name}` : name));
}
const below = (path: string, names: string) => names.split(' ').map((name) => `${path}.${name}`);

describe('the copies of waystone.info', () => {
  it('are the files the manifest names, each with its SHA-256', () => {
    const { repository, commit, files } = manifest();
    expect(repository).toBe('waystoneinfo/waystone.info');
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    for (const { copy, sha256 } of files) {
      const digest = createHash('sha256').update(readFileSync(join(FIXTURES, copy)));
      expect([copy, digest.digest('hex')]).toEqual([copy, sha256]);
    }
    const copied = files.map(({ copy }) => copy);
    const present = ['waystone.info', 'secp521r1'].flatMap((directory) =>
      readdirSync(join(FIXTURES, directory)).map((name) => `${directory}/${name}`),
    );
    expect(present.sort()).toEqual([...copied, 'waystone.info/manifest.json'].sort());
  });
});

describe('the package follows the definition of the standard', () => {
  it('knows every field of the definition: compared below, or not held by this package', () => {
    const compared = [
      ...['annexPrefix', 'hashTypes[]', 'leafVersion', 'network', 'rulesVersion'],
      ...below('budget', 'startsAt added unknownKeyTypeCost'),
      ...below('components[]', 'bit name publicKeyBytes signatureBytes cost'),
      ...below('controlBlock', 'leafVersionBytes pathHashBytes maxPathHashes'),
      ...Object.keys(definition.drafts).flatMap((name) => below(`drafts.${name}`, 'repository commit file')),
      ...below('keyTypes[]', 'id name publicKeyBytes signatureBytes cost'),
      ...below('limits', 'initialElementBytes scriptPushBytes'),
      ...below('merkle', 'leafTag branchTag'),
      ...below('node', 'shrincsRepository shrincsCommit'),
      ...below('output', 'type witnessVersion programBytes scriptPubKeyPrefix addressEncoding hrp addressPrefix'),
      ...below('shrincs', 'statelessSignatureBytes context statefulSignatureBytes.min statefulSignatureBytes.max'),
      ...below('signatureMessage', 'tag epoch leafPathTag combineTag'),
      ...below('verification.transactionsRulesOn', 'total valid'),
      ...below('walletProfile', 'keyType leaves controlBlock scriptPrefix scriptSuffix scriptBytes hashType'),
      ...below('walletProfile', 'shrincsSignatures witness[] annex'),
    ];
    // The chain, its blocks, its policy and the build of the node are the node's; the rest describes the definition.
    const notHeld = [
      ...['formatVersion', 'verifiedAt'],
      ...below('definition', 'page data build repository file'),
      ...below('chain', 'base rulesFromHeight messageStart initialSubsidySats halvingInterval coinbaseMaturity'),
      ...below('chain.genesis', 'hash version time bits nonce merkleRoot'),
      ...below('production', 'normative defaultBlockIntervalSeconds burnAddress'),
      ...below('policy', 'mempool relaysPaymentsToP2mr relaysSpendsOfP2mr'),
      ...below('node', 'coreVersion coreUrl coreSha256 patch patchSha256 option'),
      ...Object.keys(definition.drafts).flatMap((name) =>
        below(`drafts.${name}`, 'title pullRequest bip status assigned requires[]'),
      ),
      'drafts.waystone.replaces',
      ...below('requiredBips', 'repository commit bips[].bip bips[].title bips[].status bips[].file'),
      ...below('comparedBip', 'bip title status version repository commit file'),
      ...below('verification', 'record commit patchSha256 platform'),
      ...['secp521r1Signatures', 'secp521r1Points', 'secp521r1MoreSignatures', 'secp521r1MoreEncodings', 'shrincs']
        .concat('transactionsRulesOff')
        .flatMap((name) => below(`verification.${name}`, 'passed total')),
      ...below('verification.transactionsRulesOn', 'passed refused'),
    ];
    expect(fieldsOf(definition).sort()).toEqual([...compared, ...notHeld].sort());
  });

  it('hashes of the Merkle tree', () => {
    const { leafTag, branchTag } = definition.merkle;
    const [a, b] = [Uint8Array.of(0x51), Uint8Array.of(0x52)].map((script) => {
      const hash = taggedHash(leafTag, Uint8Array.of(WAYSCRIPT_LEAF_VERSION, script.length), script);
      expect(bytesToHex(p2mrLeafHash(WAYSCRIPT_LEAF_VERSION, script))).toBe(bytesToHex(hash));
      return hash;
    });
    const [low, high] = bytesToHex(a) < bytesToHex(b) ? [a, b] : [b, a];
    expect(bytesToHex(p2mrBranchHash(a, b))).toBe(bytesToHex(taggedHash(branchTag, low, high)));
  });

  it('drafts and SHRINCS sources', () => {
    const { waystone, wayscript, secp521r1, shrincs } = WAYSTONE_SPECS;
    const held = Object.entries({ waystone, wayscript, secp521r1_schnorr: secp521r1, shrincs });
    expect(Object.keys(definition.drafts).sort()).toEqual(held.map(([name]) => name).sort());
    for (const [name, { repository, commit, path }] of held)
      expect(definition.drafts[name]).toMatchObject({ repository, commit, file: path });
    const { shrincsRepository, shrincsCommit } = definition.node;
    expect(SHRINCS_C_SOURCE).toMatchObject({ repository: shrincsRepository, commit: shrincsCommit });
  });

  it('output, address and control block', () => {
    const { output, controlBlock, leafVersion, annexPrefix } = definition;
    expect(output).toMatchObject({ type: 'P2MR', addressEncoding: 'bech32m' });
    expect(P2MR_WITNESS_VERSION).toBe(output.witnessVersion);
    expect(BITCOIN_HRP.regtest).toBe(output.hrp);
    expect(byte(WAYSCRIPT_LEAF_VERSION)).toBe(leafVersion);
    expect(byte(ANNEX_TAG)).toBe(annexPrefix);
    expect(P2MR_MAX_DEPTH).toBe(controlBlock.maxPathHashes);

    const leaf = { script: Uint8Array.of(0x51), leafVersion: WAYSCRIPT_LEAF_VERSION };
    const { merkleRoot, leaves } = p2mrTree([leaf, leaf]);
    expect(leaves[0].controlBlock).toHaveLength(controlBlock.leafVersionBytes + controlBlock.pathHashBytes);
    expect(merkleRoot).toHaveLength(output.programBytes);
    expect(bytesToHex(p2mrScriptPubKey(merkleRoot))).toBe(output.scriptPubKeyPrefix + bytesToHex(merkleRoot));
    expect(p2mrAddress(merkleRoot, 'regtest').startsWith(output.addressPrefix)).toBe(true);
  });

  it('components, key types and their costs', () => {
    expect(
      WAYSCRIPT_COMPONENTS.map(({ bit, scheme, keyBytes, signatureBytes = null, cost = null }) => ({
        bit: byte(bit),
        name: scheme,
        publicKeyBytes: keyBytes,
        signatureBytes,
        cost,
      })),
    ).toEqual(definition.components.map((entry) => ({ ...entry, name: entry.name.replace('SHRINCS', 'shrincs') })));
    const component = (name: string) => definition.components.find((entry) => entry.name === name);
    expect(SECP521R1_PUBLIC_KEY_BYTES).toBe(component('secp521r1').publicKeyBytes);
    expect(SECP521R1_SIGNATURE_BYTES).toBe(component('secp521r1').signatureBytes);
    expect(SHRINCS_PUBLIC_KEY_BYTES).toBe(component('SHRINCS').publicKeyBytes);

    const stateless = definition.shrincs.statelessSignatureBytes;
    expect(SHRINCS_STATELESS_SIGNATURE_BYTES).toBe(stateless);
    expect(WAYSCRIPT_SHRINCS_CONTEXT).toBe(definition.shrincs.context);
    expect(
      WAYSCRIPT_KEY_TYPES.map(({ type, name, publicKeyBytes, fixedSignatureBytes, hasShrincs }) => {
        const signatureBytes = fixedSignatureBytes + (hasShrincs ? stateless : 0) + 1;
        const cost = wayscriptSignatureCost(type, signatureBytes);
        return { id: byte(type), name, publicKeyBytes, signatureBytes, cost };
      }),
    ).toEqual(
      definition.keyTypes.map((entry) => ({
        ...entry,
        name: entry.name.replace('SHRINCS', 'shrincs').replaceAll(' + ', '+'),
      })),
    );
  });

  it('sizes of a stateful SHRINCS signature, which this package verifies but never makes', () => {
    // The known-answer cases of the shortest and the longest one; wayscript.test.ts checks that both are valid.
    const names = [
      '0x40: unbalanced depth 1, counter 0',
      '0x40: unbalanced depth 255, counter 254, the largest stateful signature',
    ];
    const [min, max] = names.map((name) => {
      const { tx, inputIndex } = kat.cases.find((entry) => entry.group === 'stateful' && entry.name === name);
      // Without the hash type byte.
      return parseRawTx(hexToBytes(tx)).inputs[inputIndex].witness[0].length - 1;
    });
    expect({ min, max }).toEqual(definition.shrincs.statefulSignatureBytes);
  });

  it('limits, hash types and budget', () => {
    expect(WAYSCRIPT_MAX_INITIAL_ELEMENT_BYTES).toBe(definition.limits.initialElementBytes);
    expect(WAYSCRIPT_MAX_PUSH_BYTES).toBe(definition.limits.scriptPushBytes);
    expect(WAYSCRIPT_HASH_TYPES.map(byte)).toEqual(definition.hashTypes);
    // The interpreter starts at the size of the witness and adds nothing; the cases of the group "budget" run it.
    expect(definition.budget.startsAt).toBe('size of the serialized witness of the input');
    expect(definition.budget.added).toBe(0);
    expect(wayscriptSignatureCost(0x04, 1000)).toBe(definition.budget.unknownKeyTypeCost);
  });

  it('signature message', () => {
    const { tag, epoch, leafPathTag, combineTag } = definition.signatureMessage;
    const entry = signing(0x03);
    const script = hexToBytes(entry.script);
    const leaf = { script, leafVersion: WAYSCRIPT_LEAF_VERSION };
    const { merkleRoot, leaves } = p2mrTree([leaf, { ...leaf, script: Uint8Array.of(0x51) }]);
    const { leafHash, controlBlock } = leaves[0];
    const tx = parseRawTx(hexToBytes(entry.tx));
    const prevouts = [{ amount: 100_000n, script: p2mrScriptPubKey(merkleRoot) }];
    const publicKey = hexToBytes(entry.publicKey);
    const input = { tx, inputIndex: 0, prevouts, hashType: 0x01, leafHash, controlBlock, publicKey };
    const message = wayscriptSigMsg(input);
    expect(byte(message[0])).toBe(epoch);
    expect(bytesToHex(wayscriptSigHash(input))).toBe(bytesToHex(taggedHash(tag, message)));
    expect(bytesToHex(message)).toContain(bytesToHex(taggedHash(leafPathTag, leafHash, controlBlock.subarray(1))));

    // The second component signs the first message combined with the first signature.
    const signature = hexToBytes(entry.signature);
    const combined = taggedHash(combineTag, hexToBytes(entry.sigHash), signature.subarray(0, 64));
    expect(secp521r1Verify(signature.slice(64, 195), combined, publicKey.slice(33))).toBe(true);
  });

  it('the output of a wallet', () => {
    const profile = definition.walletProfile;
    const keyType = definition.keyTypes.find(({ id }) => id === profile.keyType);
    expect(byte(WAYSTONE_TRIPLE_KEY_TYPE_BYTE)).toBe(profile.keyType);
    expect(WAYSTONE_TRIPLE_PUBLIC_KEY_BYTES).toBe(keyType.publicKeyBytes);
    // `signatureBytes` counts a stateless SHRINCS signature, the only form this package makes.
    expect(WAYSTONE_TRIPLE_SIGNATURE_BYTES).toBe(keyType.signatureBytes);
    expect(profile.shrincsSignatures).toBe('stateless');
    expect(WAYSTONE_TRIPLE_SCRIPT_BYTES).toBe(profile.scriptBytes);
    expect(WAYSTONE_TRIPLE_CONTROL_BLOCK_HEX).toBe(profile.controlBlock);
    expect(byte(WAYSTONE_TRIPLE_HASH_TYPE)).toBe(profile.hashType);
    expect(byte(WAYSTONE_REGTEST_HASH_TYPE)).toBe(profile.hashType);

    const { publicKey } = signing(WAYSTONE_TRIPLE_KEY_TYPE_BYTE);
    const script = waystoneTripleLeafScript(hexToBytes(publicKey));
    expect(bytesToHex(script)).toBe(profile.scriptPrefix + publicKey + profile.scriptSuffix);
    expect(script).toHaveLength(profile.scriptBytes);
    // A single leaf: no Merkle path in the control block.
    expect(profile.leaves).toBe(1);
    expect(bytesToHex(waystoneTripleOutput(hexToBytes(publicKey)).leaf.controlBlock)).toBe(profile.controlBlock);
  });

  it('the witness of a wallet', async () => {
    const { witness, annex } = definition.walletProfile;
    const entry = kat.cases.find(({ name }) => name === 'input 0 of a payment with change');
    const tx = parseRawTx(hexToBytes(entry.tx));
    const prevouts = entry.prevouts.map((p) => ({ amount: BigInt(p.amountSats), script: hexToBytes(p.scriptPubKey) }));
    const { leaf } = waystoneTripleOutput(hexToBytes(signing(WAYSTONE_TRIPLE_KEY_TYPE_BYTE).publicKey));
    const elements: Record<string, Uint8Array> = { ...leaf, signature: tx.inputs[0].witness[0] };
    tx.inputs[0].witness = witness.map((element: string) => elements[element]);
    const shrincs = await loadShrincs();
    expect(checkWaystoneTripleInput(tx, 0, prevouts, shrincs)).toMatchObject({ valid: true });
    expect(annex).toBe('none');
    tx.inputs[0].witness.push(Uint8Array.of(ANNEX_TAG));
    expect(checkWaystoneTripleInput(tx, 0, prevouts, shrincs)).toMatchObject({ valid: false });
  });
});

/** The ids of the scenario (`nodeErrors`) for the rules a case of it breaks, by the names of this package. */
const NODE_ERRORS: Partial<Record<P2mrSpendError, string[]>> = {
  'fewer-than-two-witness-elements': ['witness_empty', 'program_mismatch'],
  'invalid-control-block-size': ['control_size'],
  'witness-program-mismatch': ['program_mismatch'],
  'bad-opcode': ['bad_opcode'],
  'stack-size': ['stack_size'],
  'element-size': ['push_size'],
  'push-size': ['push_size'],
  'large-element': ['large_element'],
  'minimal-if': ['minimalif'],
  'number-size': ['scriptnum'],
  'verify-failed': ['checksigverify'],
  'op-return': ['op_return'],
  'disabled-multisig': ['checkmultisig'],
  'clean-stack': ['cleanstack'],
  'eval-false': ['eval_false'],
  'empty-public-key': ['pubkey_empty'],
  'signature-budget': ['budget'],
  'key-data-size': ['key_data_size'],
  'invalid-hash-type': ['hash_type'],
  'signature-size': ['sig_size'],
  'invalid-signature': ['sig_secp256k1', 'sig_secp521r1', 'sig_shrincs'],
};

describe("the transactions of the network's own scenario", () => {
  const scenario = cases();
  let shrincs: Shrincs;
  beforeAll(async () => {
    shrincs = await loadShrincs();
  });

  it('are of the network and the rules version of the definition, with a name and an expected answer each', () => {
    expect(scenario).toMatchObject({ network: definition.network, rulesVersion: definition.rulesVersion });
    const { valid, total } = definition.verification.transactionsRulesOn;
    expect(scenario.cases).toHaveLength(total);
    expect(scenario.cases.filter((entry) => entry.expect === 'valid')).toHaveLength(valid);
  });

  it.each(scenario.cases)('$id: $rule', (entry) => {
    const tx = parseRawTx(hexToBytes(entry.tx));
    expect(bytesToHex(serializeRawTx(tx))).toBe(entry.tx);
    const prevouts = entry.prevouts.map(({ amountSats, scriptPubKey }) => ({
      amount: BigInt(amountSats),
      script: hexToBytes(scriptPubKey),
    }));
    prevouts.forEach((_, index) => {
      const check = checkP2mrInput(tx, index, prevouts, shrincs);
      // An output of another type is no matter of these rules: this package says so, the node lets it pass.
      const answer = check.valid || check.error === 'not-p2mr-output' ? ['valid'] : NODE_ERRORS[check.error];
      expect(answer).toContain(index === entry.input ? entry.expect : 'valid');
    });
  });
});
