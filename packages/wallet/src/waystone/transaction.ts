import { concatBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import { compactSize } from './p2mr';

/**
 * A minimal codec of Bitcoin transactions (BIP-144 serialization) for the Waystone regtest experiment. It parses only
 * what a signature message and a witness check need and refuses everything it does not understand
 * (`p2mr-invalid-transaction`); it is no general transaction library.
 */

export interface RawTxInput {
  /** The txid of the spent output in internal byte order (as serialized). */
  txid: Uint8Array;
  vout: number;
  scriptSig: Uint8Array;
  sequence: number;
  witness: Uint8Array[];
}

export interface RawTxOutput {
  amount: bigint;
  script: Uint8Array;
}

export interface RawTx {
  version: number;
  inputs: RawTxInput[];
  outputs: RawTxOutput[];
  lockTime: number;
}

/** The largest transaction the codec reads, in bytes. */
export const MAX_RAW_TX_BYTES = 100_000;

class Reader {
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  get done(): boolean {
    return this.offset === this.bytes.length;
  }

  peek(): number {
    if (this.offset >= this.bytes.length) throw invalid();
    return this.bytes[this.offset];
  }

  take(length: number): Uint8Array {
    if (length > this.bytes.length - this.offset) throw invalid();
    const slice = this.bytes.slice(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  u32(): number {
    const b = this.take(4);
    return (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
  }

  u64(): bigint {
    const b = this.take(8);
    let value = 0n;
    for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(b[i]);
    return value;
  }

  compactSize(): number {
    const first = this.take(1)[0];
    if (first < 0xfd) return first;
    const size = first === 0xfd ? 2 : first === 0xfe ? 4 : 8;
    const b = this.take(size);
    let value = 0;
    for (let i = size - 1; i >= 0; i--) value = value * 256 + b[i];
    const minimum = first === 0xfd ? 0xfd : first === 0xfe ? 0x10000 : 0x100000000;
    if (value < minimum || value > MAX_RAW_TX_BYTES) throw invalid();
    return value;
  }

  varBytes(): Uint8Array {
    return this.take(this.compactSize());
  }
}

function invalid(): WalletError {
  return new WalletError('p2mr-invalid-transaction');
}

/** Little-endian 32-bit unsigned. */
export function u32le(value: number): Uint8Array {
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff);
}

/** Little-endian 64-bit unsigned. */
export function u64le(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  let rest = value;
  for (let i = 0; i < 8; i++) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

/** `compact_size(len) || bytes`. */
export function varBytes(bytes: Uint8Array): Uint8Array {
  return concatBytes(compactSize(bytes.length), bytes);
}

/** Parses a serialized transaction, with or without witness data. */
export function parseRawTx(bytes: Uint8Array): RawTx {
  if (bytes.length > MAX_RAW_TX_BYTES) throw invalid();
  const reader = new Reader(bytes);
  const version = reader.u32();
  let segwit = false;
  if (reader.peek() === 0) {
    reader.take(1);
    if (reader.take(1)[0] !== 1) throw invalid();
    segwit = true;
  }
  const inputCount = reader.compactSize();
  if (inputCount === 0) throw invalid();
  const inputs: RawTxInput[] = [];
  for (let i = 0; i < inputCount; i++) {
    inputs.push({
      txid: reader.take(32),
      vout: reader.u32(),
      scriptSig: reader.varBytes(),
      sequence: reader.u32(),
      witness: [],
    });
  }
  const outputCount = reader.compactSize();
  const outputs: RawTxOutput[] = [];
  for (let i = 0; i < outputCount; i++) outputs.push({ amount: reader.u64(), script: reader.varBytes() });
  if (segwit) {
    for (const input of inputs) {
      const items = reader.compactSize();
      for (let j = 0; j < items; j++) input.witness.push(reader.varBytes());
    }
    // BIP-144: a transaction with the marker must carry at least one witness.
    if (inputs.every((input) => input.witness.length === 0)) throw invalid();
  }
  const lockTime = reader.u32();
  if (!reader.done) throw invalid();
  return { version, inputs, outputs, lockTime };
}

/** Serializes a transaction; with `withWitness` and at least one witness in the BIP-144 format. */
export function serializeRawTx(tx: RawTx, withWitness = true): Uint8Array {
  const segwit = withWitness && tx.inputs.some((input) => input.witness.length > 0);
  const parts: Uint8Array[] = [u32le(tx.version)];
  if (segwit) parts.push(Uint8Array.of(0, 1));
  parts.push(compactSize(tx.inputs.length));
  for (const input of tx.inputs)
    parts.push(input.txid, u32le(input.vout), varBytes(input.scriptSig), u32le(input.sequence));
  parts.push(compactSize(tx.outputs.length));
  for (const output of tx.outputs) parts.push(u64le(output.amount), varBytes(output.script));
  if (segwit) {
    for (const input of tx.inputs) parts.push(compactSize(input.witness.length), ...input.witness.map(varBytes));
  }
  parts.push(u32le(tx.lockTime));
  return concatBytes(...parts);
}
