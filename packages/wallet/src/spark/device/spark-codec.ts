import { bytesToHex, hexToBytes, isBytes } from '../../util/bytes';
import { WalletError } from '../../util/errors';

/**
 * JSON encoding of SDK signer values on the wire between the device, wallet-api and the sync service (wallet-api
 * docs/spark-spike.md, step S3): a `Uint8Array` is `{ "$bytes": "<lower-case hex>" }`, a `bigint` is
 * `{ "$bigint": "<decimal>" }`, everything else is plain JSON. The SDK's `number[]` byte fields stay plain arrays.
 * An object with a key `__proto__`, `constructor` or `prototype` is refused in both directions.
 */

/** Deeper values are refused: no SDK signer value nests this far, and the decoder must not recurse without limit. */
export const SPARK_CODEC_MAX_DEPTH = 32;

const HEX = /^(?:[0-9a-f]{2})*$/;
const DECIMAL = /^-?(?:0|[1-9][0-9]*)$/;

function invalid(message: string): WalletError {
  return new WalletError('spark-codec-invalid', message);
}

/**
 * Keys no SDK signer value has and that are never copied: assigning `__proto__` to a plain object sets its prototype
 * instead of a property, so a value from the wire could hand an object fields it does not own (a check that reads
 * `request.operatorRecipients` would then read them from the prototype). `constructor` and `prototype` are refused
 * with it: nothing of an object's own machinery comes from the wire.
 */
const FORBIDDEN_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

function checkKey(key: string): void {
  if (FORBIDDEN_KEYS.includes(key)) throw invalid('A value has a key that is not allowed');
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Encodes an SDK value for the wire. Functions, symbols, non-finite numbers and class instances are refused. */
export function encodeSparkJson(value: unknown): unknown {
  return encode(value, 0);
}

function encode(value: unknown, depth: number): unknown {
  if (depth > SPARK_CODEC_MAX_DEPTH) throw invalid('Value nests too deeply');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalid('Number is not finite');
    return value;
  }
  if (typeof value === 'bigint') return { $bigint: value.toString(10) };
  if (isBytes(value)) return { $bytes: bytesToHex(value) };
  if (Array.isArray(value)) return value.map((item) => encode(item, depth + 1));
  if (typeof value === 'object' && isPlainObject(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      checkKey(key);
      // Like JSON.stringify: an undefined property is left out.
      if (item !== undefined) result[key] = encode(item, depth + 1);
    }
    return result;
  }
  throw invalid(`Cannot encode a value of type ${typeof value}`);
}

/** Decodes a wire value back to SDK values. A malformed `$bytes`/`$bigint` tag is refused, never passed on. */
export function decodeSparkJson(value: unknown): unknown {
  return decode(value, 0);
}

function decode(value: unknown, depth: number): unknown {
  if (depth > SPARK_CODEC_MAX_DEPTH) throw invalid('Value nests too deeply');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalid('Number is not finite');
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => decode(item, depth + 1));
  if (typeof value === 'object' && isPlainObject(value)) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.includes('$bytes') || keys.includes('$bigint')) return decodeTagged(record, keys);
    const result: Record<string, unknown> = {};
    for (const key of keys) {
      checkKey(key);
      result[key] = decode(record[key], depth + 1);
    }
    return result;
  }
  throw invalid(`Cannot decode a value of type ${typeof value}`);
}

function decodeTagged(record: Record<string, unknown>, keys: string[]): Uint8Array | bigint {
  if (keys.length !== 1) throw invalid('A tagged value has exactly one key');
  if (keys[0] === '$bytes') {
    const hex = record.$bytes;
    if (typeof hex !== 'string' || !HEX.test(hex)) throw invalid('$bytes must be lower-case hex');
    return hexToBytes(hex);
  }
  const decimal = record.$bigint;
  if (typeof decimal !== 'string' || !DECIMAL.test(decimal)) throw invalid('$bigint must be a decimal integer');
  return BigInt(decimal);
}
