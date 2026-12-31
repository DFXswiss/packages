// Transactions for the explorer tests, in the form of GET /api/tx/<txid>, built from the encoding rules of the BIP drafts
// Waystone (P2MR) and Wayscript and independent of the code under test. Scripts, control blocks, Merkle proofs,
// addresses, sizes and transaction IDs are real; keys and signatures are filler bytes of the right size and header,
// because the explorer verifies no signature. Nothing here is a key, and none of these transactions exists on a chain.
import { createHash } from 'node:crypto';

const sha256 = (...parts) => createHash('sha256').update(Buffer.concat(parts)).digest();
const hex = (value) => Buffer.from(value, 'hex');
const byte = (value) => value.toString(16).padStart(2, '0');

/** `size` reproducible bytes for `label`, the first ones replaced by `head`. */
export function filler(label, size, head = '') {
  let out = '';
  for (let i = 0; out.length < size * 2; i++) out += sha256(Buffer.from(`${label}/${i}`)).toString('hex');
  return head + out.slice(head.length, size * 2);
}

function compactSize(value) {
  if (value < 0xfd) return Buffer.from([value]);
  const b = Buffer.alloc(3);
  b[0] = 0xfd;
  b.writeUInt16LE(value, 1);
  return b;
}
function tagged(tag, ...parts) {
  const t = sha256(Buffer.from(tag));
  return sha256(t, t, ...parts);
}

/** The P2MR root of `script` under `version`, with the Merkle path `path` (hex hashes from the leaf up). */
export function merkleRoot(script, version = 0xc2, path = []) {
  const s = hex(script);
  let hash = tagged('TapLeaf', Buffer.from([version]), compactSize(s.length), s);
  for (const step of path) hash = tagged('TapBranch', ...[hash, hex(step)].sort(Buffer.compare));
  return hash.toString('hex');
}

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
/** The bech32m address of the witness version 2 program `program` on regtest. */
export function p2mrAddress(program) {
  const words = [2];
  let acc = 0;
  let bits = 0;
  for (const b of hex(program)) {
    acc = ((acc << 8) | b) & 0xfff;
    for (bits += 8; bits >= 5; ) words.push((acc >> (bits -= 5)) & 31);
  }
  if (bits) words.push((acc << (5 - bits)) & 31);
  const hrp = [...'bcrt'].map((c) => c.charCodeAt(0));
  const all = [...hrp.map((c) => c >> 5), 0, ...hrp.map((c) => c & 31), ...words, 0, 0, 0, 0, 0, 0];
  let chk = 1;
  for (const value of all) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].forEach((g, i) => {
      if ((top >> i) & 1) chk ^= g;
    });
  }
  chk ^= 0x2bc830a3;
  const checksum = [5, 4, 3, 2, 1, 0].map((i) => (chk >> (5 * i)) & 31);
  return `bcrt1${[...words, ...checksum].map((w) => CHARSET[w]).join('')}`;
}

/** A Wayscript public key of `type`: the key type byte and the keys of its components. */
export function wayscriptKey(type, label = 'key') {
  return (
    byte(type) +
    (type & 0x01 ? filler(`${label}/secp256k1`, 32) : '') +
    (type & 0x02 ? filler(`${label}/secp521r1`, 66, '08') : '') +
    (type & 0x40 ? filler(`${label}/shrincs`, 48) : '')
  );
}

/** The size of a stateful SHRINCS signature of `depth` 1 to 255 (BIP 363). */
export const statefulBytes = (depth) => 1 + 16 + Math.ceil(Math.min(depth, 32) / 8) + 2 + 512 + 16 * depth;

/** A signature for a key of `type` with `hashType`; `depth` makes the SHRINCS part stateful. */
export function wayscriptSignature(type, { label = 'signature', hashType = 1, depth = 0 } = {}) {
  const shrincs = depth
    ? filler(`${label}/shrincs`, statefulBytes(depth), byte(255 - depth))
    : filler(`${label}/shrincs`, 5777, 'ff');
  return (
    (type & 0x01 ? filler(`${label}/secp256k1`, 64) : '') +
    (type & 0x02 ? filler(`${label}/secp521r1`, 131, '18') : '') +
    (type & 0x40 ? shrincs : '') +
    byte(hashType)
  );
}

/** A minimal push of `data` (up to 255 bytes). */
export const push = (data) => (data.length / 2 < 0x4c ? '' : '4c') + byte(data.length / 2) + data;
export const checksig = (key) => `${push(key)}ac`;

/** The witness of every input of the serialized transaction `raw` (hex), as lists of hex elements. */
export function witnessesOf(raw) {
  const b = hex(raw);
  let at = 4;
  const size = () => {
    const first = b[at++];
    if (first < 0xfd) return first;
    const width = { 0xfd: 2, 0xfe: 4 }[first];
    at += width;
    return b.readUIntLE(at - width, width);
  };
  const skip = (bytes) => (at += bytes);
  const list = (read) => Array.from({ length: size() }, read);
  const segwit = b[at] === 0;
  if (segwit) skip(2);
  const inputs = list(() => {
    skip(36);
    const script = size();
    skip(script + 4);
  });
  list(() => {
    skip(8);
    const script = size();
    skip(script);
  });
  const witnesses = inputs.map(() =>
    segwit
      ? list(() => {
          const bytes = size();
          skip(bytes);
          return b.subarray(at - bytes, at).toString('hex');
        })
      : [],
  );
  if (at + 4 !== b.length) throw new Error('the transaction does not end with its lock time');
  return witnesses;
}

/** An esplora input that spends `scriptpubkey` with `witness`. */
export function input(scriptpubkey, witness, { type = 'unknown', value = 10000, label = 'coin' } = {}) {
  const p2mr = /^5220[0-9a-f]{64}$/.test(scriptpubkey);
  return {
    txid: filler(`${label}/txid`, 32),
    vout: 0,
    prevout: {
      scriptpubkey,
      scriptpubkey_asm: p2mr ? `OP_PUSHNUM_2 OP_PUSHBYTES_32 ${scriptpubkey.slice(4)}` : '',
      scriptpubkey_type: type,
      ...(p2mr ? { scriptpubkey_address: p2mrAddress(scriptpubkey.slice(4)) } : {}),
      value,
    },
    scriptsig: '',
    scriptsig_asm: '',
    ...(witness === undefined ? {} : { witness }),
    is_coinbase: false,
    sequence: 0xfffffffd,
  };
}

/** An input that spends the P2MR output of `script` with the stack `stack`. */
export function p2mrInput(script, stack, { version = 0xc2, path = [], annex, ...rest } = {}) {
  const control = byte(version) + path.join('');
  const witness = [...stack, script, control, ...(annex ? [annex] : [])];
  return input(`5220${merkleRoot(script, version, path)}`, witness, rest);
}

/** An input that spends the single-key leaf of a key of `type`. */
export function keyInput(type, options = {}) {
  const { label = 'wallet', signature, hashType, depth, ...rest } = options;
  const signed = signature ?? wayscriptSignature(type, { label: `${label}/${rest.coin ?? 0}`, hashType, depth });
  return p2mrInput(checksig(wayscriptKey(type, label)), [signed], { ...rest, label: `${label}/${rest.coin ?? 0}` });
}

const output = (value, scriptpubkey, type = 'unknown') => {
  const { prevout } = input(scriptpubkey, undefined, { type, value });
  return prevout;
};

function transactionId(vin, vout, locktime) {
  const u32 = (value) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(value);
    return b;
  };
  const parts = [u32(2), compactSize(vin.length)];
  for (const i of vin) parts.push(hex(i.txid).reverse(), u32(i.vout), compactSize(0), u32(i.sequence));
  parts.push(compactSize(vout.length));
  for (const o of vout) {
    const value = Buffer.alloc(8);
    value.writeBigUInt64LE(BigInt(o.value));
    parts.push(value, compactSize(o.scriptpubkey.length / 2), hex(o.scriptpubkey));
  }
  return sha256(sha256(...parts, u32(locktime)))
    .reverse()
    .toString('hex');
}

/** An esplora transaction. `prefix` searches the lock time for a transaction ID that starts with it. */
export function transaction(vin, vout, { height = 7127, prefix = '' } = {}) {
  let locktime = 0;
  while (!transactionId(vin, vout, locktime).startsWith(prefix)) locktime++;
  const items = vin.flatMap((i) => i.witness ?? []);
  const base = 10 + vin.length * 41 + vout.reduce((sum, o) => sum + 9 + o.scriptpubkey.length / 2, 0);
  const witness = 2 + vin.length + items.reduce((sum, w) => sum + compactSize(w.length / 2).length + w.length / 2, 0);
  const paid = (list) => list.reduce((sum, o) => sum + o.value, 0);
  return {
    txid: transactionId(vin, vout, locktime),
    version: 2,
    locktime,
    vin,
    vout,
    size: base + witness,
    weight: base * 4 + witness,
    fee: paid(vin.map((i) => i.prevout)) - paid(vout),
    status: {
      confirmed: true,
      block_height: height,
      block_hash: filler(`block/${height}`, 32, '0000'),
      block_time: 1798675200 + height * 600,
    },
  };
}

const A = keyInput(0x43, { label: 'wallet A' });
const B = keyInput(0x43, { label: 'wallet B', value: 4000 });
const spk = (vin) => vin.prevout.scriptpubkey;

/** A wallet's transfer: 4,000 sats from A to B, the change back to A, one signature of key type 0x43. */
export const ONE = transaction([A], [output(4000, spk(B)), output(4330, spk(A))]);
/** A transfer of two coins of one wallet. */
export const TWO = transaction(
  [
    keyInput(0x43, { label: 'wallet C', coin: 0, value: 6000 }),
    keyInput(0x43, { label: 'wallet C', coin: 1, value: 5000 }),
  ],
  [output(8000, spk(A)), output(500, spk(keyInput(0x43, { label: 'wallet C' })))],
  { height: 7130 },
);
/** A transfer whose transaction ID starts with zeros. */
export const ZERO = transaction([B], [output(2000, spk(A))], { height: 7131, prefix: '00' });
/** A grant: a P2WPKH input pays 10,000 sats to A. */
export const GRANT = transaction(
  [
    input(
      `0014${filler('grant/program', 20)}`,
      [`30440220${filler('grant/r', 32, '11')}0220${filler('grant/s', 32, '11')}01`, filler('grant/key', 33, '02')],
      { type: 'v0_p2wpkh', value: 100000, label: 'grant' },
    ),
  ],
  [output(10000, spk(A)), output(89000, `0014${filler('grant/change', 20)}`, 'v0_p2wpkh')],
  { height: 7126 },
);
