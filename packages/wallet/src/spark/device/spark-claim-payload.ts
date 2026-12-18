import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, isBytes } from '../../util/bytes';

/**
 * The one message the device signs with `signMessage`: the signing payload of a claim package.
 *
 * Breez SDK Spark 0.28.3 ends every claim of a transfer (`prepare_claim_package`, `crates/spark/src/services/
 * transfer.rs`) with an ECDSA signature of the identity key over a payload it builds itself, outside the signer:
 * `tag || tag || values`, where `tag` is SHA-256 of the length-prefixed words `spark`, `claim`, `signing payload`, and
 * `values` are the transfer id (16 bytes) and the key tweak packages of the operators, as a map from the operator's
 * identifier (64 hex characters) to its encrypted package, sorted by key. Every part carries its length as eight
 * bytes, big-endian (`TaggedHasher` of the SDK). The operators check that signature when they take the claim.
 *
 * Both inputs are known to the device: the transfer id is in the `prepareClaim` request it answered, and the
 * packages are its own answer. So it never signs a message it is given: it builds the payload itself and signs a
 * `signMessage` only when its bytes are exactly that (`decideSignRequest`, context `claims`).
 */
const TAG_WORDS = ['spark', 'claim', 'signing payload'];

/**
 * wallet-api's limit of an answer and of a signature: 512 KiB of the value as it serializes it
 * (`SPARK_LIMITS.maxAnswerBytes`; a larger one is answered with 413 `SparkAnswerTooLarge`). The encrypted packages of
 * a `prepareClaim` answer are part of that answer, so the claim message built from them is never longer than this for
 * a claim wallet-api has; the device builds no claim message that is longer, counted over the whole message.
 */
export const SPARK_MAX_ANSWER_BYTES = 512 * 1024;

/** A frost identifier of an operator, as the SDK serializes it. */
const IDENTIFIER_BYTES = 32;
const TRANSFER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function uint64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value));
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function lengthPrefixed(bytes: Uint8Array): Uint8Array[] {
  return [uint64(bytes.length), bytes];
}

function byteArray(value: unknown): Uint8Array | undefined {
  if (isBytes(value)) return value;
  if (Array.isArray(value) && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    return Uint8Array.from(value as number[]);
  }
  return undefined;
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** `tag`: SHA-256 of the length-prefixed tag words. */
export const SPARK_CLAIM_PAYLOAD_TAG: Uint8Array = sha256(
  concat(TAG_WORDS.flatMap((word) => lengthPrefixed(text(word)))),
);

/**
 * The signing payload of the claim package for `request`, the first argument of a `prepareClaim` call, and `answer`,
 * what the signer answered to it (`ExternalPrepareClaimRequest`, `ExternalPreparedClaim` of SDK 0.28.3). `undefined`
 * when either has another shape: no transfer id in the form of a UUID, no operator package, an identifier that is not
 * 32 bytes, two packages of one operator, or bytes that are none.
 */
export function sparkClaimSigningPayload(request: unknown, answer: unknown): Uint8Array | undefined {
  const transferId = (request as { transferId?: unknown } | null)?.transferId;
  const packages = (answer as { operatorPackages?: unknown } | null)?.operatorPackages;
  if (typeof transferId !== 'string' || !TRANSFER_ID.test(transferId)) return undefined;
  if (!Array.isArray(packages) || packages.length === 0) return undefined;
  const entries = new Map<string, Uint8Array>();
  // The length of the whole message as it is built below: both tags, the transfer id and the operator count with
  // their lengths, then per operator its identifier and its package with their lengths.
  let size = 2 * SPARK_CLAIM_PAYLOAD_TAG.length + (8 + 16) + (8 + 8);
  for (const item of packages as { operatorIdentifier?: { bytes?: unknown }; encryptedPackage?: unknown }[]) {
    const identifier = byteArray(item?.operatorIdentifier?.bytes);
    const encrypted = byteArray(item?.encryptedPackage);
    if (!identifier || identifier.length !== IDENTIFIER_BYTES || !encrypted) return undefined;
    const key = bytesToHex(identifier);
    if (entries.has(key)) return undefined;
    entries.set(key, encrypted);
    // Bounded by what wallet-api stores of an answer: the whole message, not only its packages, is no longer than
    // that (the proxy signer of the sync service bounds the message the same way). Packages beyond it never reached
    // wallet-api, so no claim for them exists that would need a signature, and the device builds (and hashes) no
    // message of unbounded size.
    size += 8 + 2 * IDENTIFIER_BYTES + 8 + encrypted.length;
    if (size > SPARK_MAX_ANSWER_BYTES) return undefined;
  }
  const idBytes = Uint8Array.from(transferId.replace(/-/g, '').match(/../g) as string[], (pair) => parseInt(pair, 16));
  // Lower-case hex keys of one length: their order as text is their order as bytes.
  const keys = [...entries.keys()].sort();
  return concat([
    SPARK_CLAIM_PAYLOAD_TAG,
    SPARK_CLAIM_PAYLOAD_TAG,
    ...lengthPrefixed(idBytes),
    ...lengthPrefixed(uint64(keys.length)),
    ...keys.flatMap((key) => [...lengthPrefixed(text(key)), ...lengthPrefixed(entries.get(key) as Uint8Array)]),
  ]);
}
