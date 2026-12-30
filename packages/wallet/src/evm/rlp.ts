import { concatBytes, isBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

/** A byte string or a list of items, as RLP (Ethereum yellow paper, appendix B) knows them. */
export type RlpItem = Uint8Array | readonly RlpItem[];

/** Longest payload whose length is part of the first byte. */
const SHORT_PAYLOAD = 55;
/** A length of more bytes than this (4 GiB) is no transaction. */
const MAX_LENGTH_BYTES = 4;

export function encodeRlp(item: RlpItem): Uint8Array {
  if (isBytes(item)) {
    if (item.length === 1 && item[0] < 0x80) return item.slice();
    return concatBytes(header(0x80, item.length), item);
  }
  const payload = concatBytes(...item.map((entry) => encodeRlp(entry)));
  return concatBytes(header(0xc0, payload.length), payload);
}

/**
 * Decodes exactly one item. Only the canonical encoding is accepted: a single byte below 0x80 stands for itself, a
 * length uses its shortest form without leading zeros, and nothing follows the item. Everything else is `invalid-rlp`.
 */
export function decodeRlp(bytes: Uint8Array): RlpItem {
  const { item, end } = readItem(bytes, 0, bytes.length);
  if (end !== bytes.length) throw invalid('bytes follow the item');
  return item;
}

function header(offset: number, length: number): Uint8Array {
  if (length <= SHORT_PAYLOAD) return Uint8Array.of(offset + length);
  const size: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) size.unshift(rest % 256);
  return Uint8Array.of(offset + SHORT_PAYLOAD + size.length, ...size);
}

function readItem(bytes: Uint8Array, start: number, limit: number): { item: RlpItem; end: number } {
  if (start >= limit) throw invalid('an item is missing');
  const first = bytes[start];
  if (first < 0x80) return { item: bytes.slice(start, start + 1), end: start + 1 };

  const isList = first >= 0xc0;
  const { from, end } = payloadRange(bytes, start, limit, first - (isList ? 0xc0 : 0x80));
  if (!isList) {
    if (end - from === 1 && bytes[from] < 0x80) throw invalid('a single byte has a length');
    return { item: bytes.slice(from, end), end };
  }
  const items: RlpItem[] = [];
  let at = from;
  while (at < end) {
    const next = readItem(bytes, at, end);
    items.push(next.item);
    at = next.end;
  }
  return { item: items, end };
}

function payloadRange(bytes: Uint8Array, start: number, limit: number, short: number): { from: number; end: number } {
  let from = start + 1;
  let length = short;
  if (short > SHORT_PAYLOAD) {
    const size = short - SHORT_PAYLOAD;
    from += size;
    if (size > MAX_LENGTH_BYTES || from > limit) throw invalid('a length is too long');
    if (bytes[start + 1] === 0) throw invalid('a length has a leading zero');
    length = 0;
    for (let i = start + 1; i < from; i++) length = length * 256 + bytes[i];
    if (length <= SHORT_PAYLOAD) throw invalid('a short length has the long form');
  }
  if (from + length > limit) throw invalid('an item is cut off');
  return { from, end: from + length };
}

function invalid(detail: string): WalletError {
  return new WalletError('invalid-rlp', `Not a canonical RLP encoding: ${detail}`);
}
