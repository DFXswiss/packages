import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, concatBytes } from '@noble/hashes/utils';

/**
 * Test helpers (no test file): previous transactions for PSBT inputs (`nonWitnessUtxo`). The raw bytes are written
 * here by hand and the txid is hashed from them, independently of the code under test.
 */

export interface FundingOutput {
  script: Uint8Array;
  amount: bigint;
}

export interface FundingTransaction {
  raw: Uint8Array;
  hex: string;
  /** Display (big-endian) order. */
  txid: string;
}

export interface FundingOptions {
  lockTime?: number;
  /** One input per entry, spending `seed + i`-filled txids; default one input with an empty scriptSig. */
  scriptSigs?: Uint8Array[];
  seed?: number;
  /**
   * Serialize with witness data (BIP-144 marker and flag, then a two-item witness per input: a 72-byte signature and
   * a 33-byte public key, both filler). The txid stays the hash of the serialization without witness data.
   */
  witness?: boolean;
}

/** A version 2 transaction that pays `outputs`, without witness data unless `options.witness`. */
export function fundingTransaction(outputs: FundingOutput[], options: FundingOptions = {}): FundingTransaction {
  const scriptSigs = options.scriptSigs ?? [new Uint8Array()];
  const seed = options.seed ?? 0x11;
  const body = concatBytes(
    compactSize(scriptSigs.length),
    ...scriptSigs.flatMap((scriptSig, i) => [
      new Uint8Array(32).fill(seed + i),
      u32(i),
      compactSize(scriptSig.length),
      scriptSig,
      u32(0xffffffff),
    ]),
    compactSize(outputs.length),
    ...outputs.flatMap((output) => [u64(output.amount), compactSize(output.script.length), output.script]),
  );
  const lockTime = u32(options.lockTime ?? 0);
  const stripped = concatBytes(u32(2), body, lockTime);
  const witnesses = scriptSigs.flatMap(() => [
    compactSize(2),
    compactSize(72),
    new Uint8Array(72).fill(0x30),
    compactSize(33),
    new Uint8Array(33).fill(0x02),
  ]);
  const markerAndFlag = Uint8Array.of(0x00, 0x01);
  const raw = options.witness ? concatBytes(u32(2), markerAndFlag, body, ...witnesses, lockTime) : stripped;
  return { raw, hex: bytesToHex(raw), txid: bytesToHex(sha256(sha256(stripped)).reverse()) };
}

/** A P2WPKH script of another owner, as a filler output of a funding transaction. */
export const FOREIGN_SCRIPT = concatBytes(Uint8Array.of(0x00, 0x14), new Uint8Array(20).fill(0x99));

/** `haystack` with its only occurrence of `needle` replaced by `replacement` (same length). */
export function replaceBytes(haystack: Uint8Array, needle: Uint8Array, replacement: Uint8Array): Uint8Array {
  if (needle.length !== replacement.length) throw new Error('replaceBytes needs equal lengths');
  const found: number[] = [];
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    let match = true;
    for (let j = 0; j < needle.length && match; j++) match = haystack[i + j] === needle[j];
    if (match) found.push(i);
  }
  if (found.length !== 1) throw new Error(`replaceBytes found the needle ${found.length} times`);
  const result = Uint8Array.from(haystack);
  result.set(replacement, found[0]);
  return result;
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function u64(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}

function compactSize(value: number): Uint8Array {
  if (value < 0xfd) return Uint8Array.of(value);
  if (value <= 0xffff) return Uint8Array.of(0xfd, value & 0xff, value >>> 8);
  return concatBytes(Uint8Array.of(0xfe), u32(value));
}
