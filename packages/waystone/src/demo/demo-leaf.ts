import { schnorr } from '@noble/curves/secp256k1';
import { bytesToHex, concatBytes } from '../bytes';
import { WaystoneError } from '../errors';
import { p2mrLeafHash, type P2mrLeafInput } from '../p2mr';
import {
  checkP2mrWitness,
  p2mrSigHash,
  type P2mrLeafExecutor,
  type P2mrPrevout,
  type P2mrSpendCheck,
} from '../p2mr-spend';
import { CSV_144_DROP, syntheticRegtestSpend, type WaystoneRegtestSpend } from '../regtest-spend';
import type { RawTx } from '../transaction';
import {
  p521DemoPublicKey,
  p521DemoSign,
  p521DemoVerify,
  P521_DEMO_PUBLIC_KEY_BYTES,
  P521_DEMO_SIGNATURE_BYTES,
} from './p521-schnorr';

/**
 * EXPERIMENTAL OFFLINE WAYSTONE SIGNING DEMO. The Waystone proposal describes one new P2MR leaf type in which every
 * public key carries a prefix byte that selects its key type (secp521r1, SHRINCS, hybrids, each optionally with an
 * added secp256k1 key), but it does not specify the leaf version, the prefix values, the secp521r1 scheme, the hybrid
 * encodings or any test vector. This module fills those gaps with the documented assumptions below
 * (`WAYSTONE_DEMO_ASSUMPTIONS`) so the shape of a Waystone spend can be shown end to end on the device: it builds a
 * P2MR output with such a leaf over synthetic keys, signs a synthetic regtest spend and checks it.
 *
 * It is offline (no request at all), builds regtest addresses only, takes synthetic keys from its caller (the caller
 * makes them from the CSPRNG and zeroes them), and makes no claim of interoperability or consensus: the result means
 * only that this demo agrees with itself.
 * SHRINCS and every key type that contains it are not part of the demo (no implementation in this package).
 */

/** The key types of the demo; their flag values are placeholders of this demo, not Waystone's. */
export type WaystoneDemoKeyType = 'secp521r1' | 'secp256k1+secp521r1';

export interface WaystoneDemoKeyTypeInfo {
  keyType: WaystoneDemoKeyType;
  /** Assumed prefix byte (placeholder). */
  flag: number;
  publicKeyBytes: number;
  signatureBytes: number;
}

/** The leaf version the demo assumes for the Waystone leaf: 0xc2, the CHECKSIGMUX draft's. */
export const WAYSTONE_DEMO_LEAF_VERSION = 0xc2;

/** The hash type every demo signature carries: SIGHASH_ALL (CHECKSIGMUX drops SIGHASH_DEFAULT). */
export const WAYSTONE_DEMO_HASH_TYPE = 0x01;

export const WAYSTONE_DEMO_KEY_TYPES: Readonly<Record<WaystoneDemoKeyType, WaystoneDemoKeyTypeInfo>> = Object.freeze({
  secp521r1: Object.freeze({
    keyType: 'secp521r1' as const,
    flag: 0xa1,
    publicKeyBytes: P521_DEMO_PUBLIC_KEY_BYTES,
    signatureBytes: P521_DEMO_SIGNATURE_BYTES,
  }),
  'secp256k1+secp521r1': Object.freeze({
    keyType: 'secp256k1+secp521r1' as const,
    flag: 0xa3,
    publicKeyBytes: 32 + P521_DEMO_PUBLIC_KEY_BYTES,
    signatureBytes: 64 + P521_DEMO_SIGNATURE_BYTES,
  }),
});

/** Every assumption the demo makes where the Waystone proposal is silent. */
export const WAYSTONE_DEMO_ASSUMPTIONS: readonly string[] = Object.freeze([
  'Leaf version 0xc2 (the CHECKSIGMUX draft); Waystone names no leaf version.',
  'Key-type prefix bytes 0xa1 (secp521r1) and 0xa3 (secp256k1 + secp521r1) are placeholders of this demo; Waystone ' +
    'defines no values.',
  'A public key in the script is the prefix byte followed by the key data: 66 bytes for secp521r1 (x-only, even y), ' +
    '32 + 66 bytes for the hybrid (secp256k1 x-only key first).',
  'secp521r1 Schnorr: BIP-340 transferred to P-521 with SHAKE256 tagged hashes (98 bytes, reduced modulo n) and r and ' +
    's packed into 131 bytes. It is no standard and matches only the sizes the proposal states.',
  'A hybrid signature is the BIP-340 signature followed by the secp521r1 signature, both over the same signature hash.',
  'Signature hash: BIP-341 with the BIP-342 extension, key_version set to the prefix byte (CHECKSIGMUX); every ' +
    'signature ends with an explicit hash type, SIGHASH_DEFAULT is not allowed.',
  'Only `<prefix || key> OP_CHECKSIG` is executed; SHRINCS and its hybrids are not part of the demo.',
]);

function pushData(data: Uint8Array): Uint8Array {
  return data.length <= 75
    ? concatBytes(Uint8Array.of(data.length), data)
    : concatBytes(Uint8Array.of(0x4c, data.length), data);
}

/** `<flag || publicKey> OP_CHECKSIG` of the demo leaf. */
export function waystoneDemoLeafScript(keyType: WaystoneDemoKeyType, publicKey: Uint8Array): Uint8Array {
  const info = WAYSTONE_DEMO_KEY_TYPES[keyType];
  if (publicKey.length !== info.publicKeyBytes) throw new WaystoneError('waystone-demo-invalid-key');
  return concatBytes(pushData(concatBytes(Uint8Array.of(info.flag), publicKey)), Uint8Array.of(0xac));
}

/** The flag and key data of a demo leaf script, or undefined for any other script. */
export function parseWaystoneDemoLeaf(script: Uint8Array): { flag: number; keyData: Uint8Array } | undefined {
  let offset: number;
  let length: number;
  if (script.length > 1 && script[0] >= 1 && script[0] <= 75) {
    offset = 1;
    length = script[0];
  } else if (script.length > 2 && script[0] === 0x4c) {
    offset = 2;
    length = script[1];
  } else {
    return undefined;
  }
  if (script.length !== offset + length + 1 || script[script.length - 1] !== 0xac) return undefined;
  return { flag: script[offset], keyData: script.slice(offset + 1, offset + length) };
}

/** Executes a demo leaf: one signature `sig_data || hash_type` checked under the key type of the prefix byte. */
export const executeWaystoneDemoLeaf: P2mrLeafExecutor = ({ leafVersion, script, stack, sigHash }) => {
  if (leafVersion !== WAYSTONE_DEMO_LEAF_VERSION) return 'unsupported-leaf-version';
  const leaf = parseWaystoneDemoLeaf(script);
  if (!leaf) return 'unsupported-script';
  const info = Object.values(WAYSTONE_DEMO_KEY_TYPES).find((entry) => entry.flag === leaf.flag);
  if (!info) return 'unknown-key-flag';
  if (leaf.keyData.length !== info.publicKeyBytes) return 'unsupported-script';
  if (stack.length > 1) return 'unsupported-script';
  const signature = stack[0];
  if (!signature || signature.length === 0) return 'missing-signature';
  if (signature.length !== info.signatureBytes + 1) return 'invalid-signature';
  const hashType = signature[signature.length - 1];
  const message = hashType === 0x00 ? undefined : sigHash(hashType, info.flag);
  if (!message) return 'invalid-hash-type';
  const data = signature.subarray(0, -1);
  const valid =
    info.keyType === 'secp521r1'
      ? p521DemoVerify(data, message, leaf.keyData)
      : schnorr.verify(data.subarray(0, 64), message, leaf.keyData.subarray(0, 32)) &&
        p521DemoVerify(data.subarray(64), message, leaf.keyData.subarray(32));
  return valid ? undefined : 'invalid-signature';
};

/** Checks a P2MR witness whose revealed leaf is a demo leaf (BIP-360 structure, then the demo leaf). */
export function checkWaystoneDemoInput(
  tx: RawTx,
  inputIndex: number,
  prevouts: WaystoneRegtestSpend['prevouts'],
): P2mrSpendCheck {
  return checkP2mrWitness(tx, inputIndex, prevouts, executeWaystoneDemoLeaf);
}

export interface WaystoneDemoKeys {
  keyType: WaystoneDemoKeyType;
  /** 32-byte synthetic secp256k1 secret key; used only by the hybrid key type. */
  secp256k1SecretKey: Uint8Array;
  /** 66-byte synthetic secp521r1 secret key. */
  secp521r1SecretKey: Uint8Array;
}

export interface WaystoneDemoReport {
  label: 'experimental-offline-demo';
  interoperable: false;
  consensus: false;
  broadcast: false;
  network: 'regtest';
  keyType: WaystoneDemoKeyType;
  flag: number;
  leafVersion: number;
  publicKeyBytes: number;
  signatureBytes: number;
  address: string;
  merkleRoot: string;
  sigHash: string;
  witness: string[];
  /** The demo's own check of the signed witness. */
  check: { valid: boolean; error?: string };
  /** Changed witnesses the check must refuse; each entry should be invalid. */
  negatives: { name: string; valid: boolean; error?: string }[];
  assumptions: readonly string[];
}

function result(check: { valid: boolean; error?: string }): { valid: boolean; error?: string } {
  return check.valid ? { valid: true } : { valid: false, error: check.error };
}

function keyTypeInfo(keyType: WaystoneDemoKeyType): WaystoneDemoKeyTypeInfo {
  const info = WAYSTONE_DEMO_KEY_TYPES[keyType];
  if (!info) throw new WaystoneError('waystone-demo-invalid-key-type');
  return info;
}

/** The public key data of a demo leaf for `keys`: the P-521 key, or the BIP-340 key followed by it for the hybrid. */
export function waystoneDemoPublicKey(keys: WaystoneDemoKeys): Uint8Array {
  const info = keyTypeInfo(keys.keyType);
  const p521Public = p521DemoPublicKey(keys.secp521r1SecretKey);
  return info.keyType === 'secp521r1'
    ? p521Public
    : concatBytes(schnorr.getPublicKey(keys.secp256k1SecretKey), p521Public);
}

/**
 * The two leaves of the demo output, both leaf version 0xc2: leaf 0 `<flag || key> OP_CHECKSIG`, leaf 1
 * `144 OP_CHECKSEQUENCEVERIFY OP_DROP <flag || key> OP_CHECKSIG`.
 */
export function waystoneDemoLeaves(
  keyType: WaystoneDemoKeyType,
  publicKey: Uint8Array,
): [P2mrLeafInput, P2mrLeafInput] {
  const script = waystoneDemoLeafScript(keyTypeInfo(keyType).keyType, publicKey);
  return [
    { script, leafVersion: WAYSTONE_DEMO_LEAF_VERSION },
    { script: concatBytes(CSV_144_DROP, script), leafVersion: WAYSTONE_DEMO_LEAF_VERSION },
  ];
}

/** The demo signature of a signature hash: `sig_data || SIGHASH_ALL` under the key type of `keys`. */
export function waystoneDemoSignature(keys: WaystoneDemoKeys, sigHash: Uint8Array): Uint8Array {
  const info = keyTypeInfo(keys.keyType);
  const p521Signature = p521DemoSign(sigHash, keys.secp521r1SecretKey);
  const signatureData =
    info.keyType === 'secp521r1'
      ? p521Signature
      : concatBytes(schnorr.sign(sigHash, keys.secp256k1SecretKey), p521Signature);
  return concatBytes(signatureData, Uint8Array.of(WAYSTONE_DEMO_HASH_TYPE));
}

/** What {@link signWaystoneDemoInput} signs: input `inputIndex` of `tx` through the demo leaf `script`. */
export interface WaystoneDemoInputSigning {
  tx: RawTx;
  inputIndex: number;
  prevouts: readonly P2mrPrevout[];
  /** The revealed demo leaf script (leaf version 0xc2). */
  script: Uint8Array;
  keys: WaystoneDemoKeys;
}

/**
 * Signs one input of any transaction through a demo leaf: the BIP-341/342 signature hash with SIGHASH_ALL and
 * `key_version` = the key type's prefix byte, signed as {@link waystoneDemoSignature} does. The witness is
 * `[signature, script, controlBlock]`; check it with {@link checkWaystoneDemoInput}. It neither makes nor keeps keys.
 */
export function signWaystoneDemoInput({
  tx,
  inputIndex,
  prevouts,
  script,
  keys,
}: WaystoneDemoInputSigning): Uint8Array {
  const info = keyTypeInfo(keys.keyType);
  const sigHash = p2mrSigHash({
    tx,
    inputIndex,
    prevouts,
    hashType: WAYSTONE_DEMO_HASH_TYPE,
    keyVersion: info.flag,
    leafHash: p2mrLeafHash(WAYSTONE_DEMO_LEAF_VERSION, script),
  });
  return waystoneDemoSignature(keys, sigHash);
}

/**
 * Signs the synthetic regtest spend of a demo leaf with the given synthetic keys and checks it and a set of changed
 * witnesses. It neither makes nor keeps keys; the caller owns them.
 */
export function signWaystoneDemo(keys: WaystoneDemoKeys): WaystoneDemoReport {
  const info = keyTypeInfo(keys.keyType);
  const leaves = waystoneDemoLeaves(info.keyType, waystoneDemoPublicKey(keys));
  const spend = syntheticRegtestSpend(leaves, WAYSTONE_DEMO_HASH_TYPE, info.flag);
  const signature = waystoneDemoSignature(keys, spend.sigHash);
  const signatureData = signature.subarray(0, -1);
  const leaf = spend.tree.leaves[0];
  const check = (witness: Uint8Array[]) =>
    result(checkWaystoneDemoInput({ ...spend.tx, inputs: [{ ...spend.tx.inputs[0], witness }] }, 0, spend.prevouts));
  const flipped = (index: number) => {
    const copy = signature.slice();
    copy[index] ^= 0x01;
    return copy;
  };
  const badPath = leaf.controlBlock.slice();
  badPath[1] ^= 0x01;
  const negatives: [string, Uint8Array[]][] = [
    ['tampered secp521r1 signature', [flipped(signature.length - 2), leaf.script, leaf.controlBlock]],
    ['other hash type', [concatBytes(signatureData, Uint8Array.of(0x02)), leaf.script, leaf.controlBlock]],
    ['truncated signature', [signature.subarray(1), leaf.script, leaf.controlBlock]],
    ['tampered Merkle path', [signature, leaf.script, badPath]],
  ];
  if (info.keyType === 'secp256k1+secp521r1') {
    negatives.unshift(['tampered secp256k1 signature', [flipped(0), leaf.script, leaf.controlBlock]]);
  }
  return {
    label: 'experimental-offline-demo',
    interoperable: false,
    consensus: false,
    broadcast: false,
    network: 'regtest',
    keyType: info.keyType,
    flag: info.flag,
    leafVersion: WAYSTONE_DEMO_LEAF_VERSION,
    publicKeyBytes: info.publicKeyBytes,
    signatureBytes: info.signatureBytes,
    address: spend.address,
    merkleRoot: bytesToHex(spend.tree.merkleRoot),
    sigHash: bytesToHex(spend.sigHash),
    witness: [signature, leaf.script, leaf.controlBlock].map(bytesToHex),
    check: check([signature, leaf.script, leaf.controlBlock]),
    negatives: negatives.map(([name, witness]) => ({ name, ...check(witness) })),
    assumptions: WAYSTONE_DEMO_ASSUMPTIONS,
  };
}
