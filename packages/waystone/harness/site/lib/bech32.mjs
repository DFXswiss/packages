// Segwit addresses (BIP-173 bech32 for version 0, BIP-350 bech32m for versions 1 to 16), enough for the harness to
// check an address and derive its output script. Version 2 with a 32-byte program is a P2MR (Waystone) address.
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const BECH32 = 1;
const BECH32M = 0x2bc830a3;

function polymod(values) {
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GENERATOR[i];
  }
  return chk >>> 0;
}

function hrpExpand(hrp) {
  const chars = [...hrp].map((c) => c.charCodeAt(0));
  return [...chars.map((c) => c >> 5), 0, ...chars.map((c) => c & 31)];
}

/** Regroups `data` from `from`-bit to `to`-bit words; undefined when the padding is not allowed. */
function convertBits(data, from, to, pad) {
  let acc = 0;
  let bits = 0;
  const out = [];
  const max = (1 << to) - 1;
  for (const value of data) {
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & max);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & max);
  } else if (bits >= from || ((acc << (to - bits)) & max) !== 0) {
    return undefined;
  }
  return out;
}

/** `{ version, program }` of a segwit address of `hrp`, or undefined for anything else (also mixed case). */
export function decodeSegwitAddress(address, hrp) {
  if (typeof address !== 'string' || address.length < 8 || address.length > 90) return undefined;
  if (address !== address.toLowerCase() && address !== address.toUpperCase()) return undefined;
  const lower = address.toLowerCase();
  const separator = lower.lastIndexOf('1');
  if (lower.slice(0, separator) !== hrp) return undefined;
  const data = [];
  for (const char of lower.slice(separator + 1)) {
    const value = CHARSET.indexOf(char);
    if (value < 0) return undefined;
    data.push(value);
  }
  if (data.length < 7) return undefined;
  const version = data[0];
  const constant = polymod([...hrpExpand(hrp), ...data]);
  if (constant !== (version === 0 ? BECH32 : BECH32M)) return undefined;
  const program = convertBits(data.slice(1, -6), 5, 8, false);
  if (!program || version > 16 || program.length < 2 || program.length > 40) return undefined;
  if (version === 0 && program.length !== 20 && program.length !== 32) return undefined;
  return { version, program: Uint8Array.from(program) };
}

/** `hrp` + `1` + the 5-bit `words` + their checksum (bech32m unless `bech32`). */
export function encodeWords(hrp, words, bech32 = false) {
  const mod = polymod([...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ (bech32 ? BECH32 : BECH32M);
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((value) => CHARSET[value]).join('')}`;
}

/** The segwit address of `program` with `version` for `hrp` (bech32 for version 0, bech32m above). */
export function encodeSegwitAddress(hrp, version, program) {
  return encodeWords(hrp, [version, ...convertBits(program, 8, 5, true)], version === 0);
}

/** The output script `OP_<version> <program>`. */
export function segwitScript(version, program) {
  return Uint8Array.from([version === 0 ? 0x00 : 0x50 + version, program.length, ...program]);
}
