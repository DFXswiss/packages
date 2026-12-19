import { bytesToHex } from '../../util/bytes';

/**
 * The login challenge: the only bytes the device signs with `signAuthenticationChallenge`.
 *
 * `signAuthenticationChallenge` signs the bytes it is given with the Spark identity key, ECDSA over SHA-256, the
 * scheme of `signMessage` and of the identity proof. So whoever chooses the bytes chooses what the identity key
 * signs. Breez SDK Spark 0.28.3 calls it in exactly two places, and each hands the signer one protobuf message that
 * names the wallet's own identity key:
 *
 * - the login at a Spark operator (`crates/spark/src/operator/rpc/auth.rs`): the encoding of the
 *   `spark_authn.Challenge` the operator issued (`protos/spark_authn.proto` of buildonspark/spark; the operator
 *   verifies the signature over `proto.Marshal` of the same message, `so/grpc/spark_authn_server.go`);
 * - the login at the service provider (`crates/spark/src/ssp/auth.rs`): the bytes of the `protected_challenge` as the
 *   SSP sent them, an `ssp_authn.ProtectedChallenge` (`crates/spark/protos/ssp/ssp_authn.proto` of the SDK).
 *
 * The device signs only bytes that are one of the two, byte for byte in the one encoding written out below, issued to
 * the identity key of its own session, with a timestamp of now; everything else is refused. The proxy signer of
 * wallet-api's sync service applies the same rule before it writes a sign request (`src/sync/spark/login-challenge.ts`
 * there); the two parsers accept the same bytes. The rule and its reasons: README, "Login challenge rule".
 */

/**
 * How far the timestamp of a login challenge may lie from the clock of the device, in seconds, either way.
 *
 * The operators refuse a challenge older than 60 seconds, and the proxy signer forwards one only within 120 seconds
 * of its own clock; both judge by clocks that are kept right. The clock of the device is the user's and may be off by
 * minutes, and a login the device refuses for its own wrong clock switches Spark off for that user. Five minutes is
 * the usual allowance for a client clock. What the window is for: it leaves a server no choice of the timestamp bytes
 * beyond these seconds, and it refuses a challenge kept from an earlier day.
 */
export const SPARK_LOGIN_CHALLENGE_MAX_SKEW_SECONDS = 300;

/** The one version of a challenge and of its protection (`currentChallengeVersion` of the operators). */
const VERSION = 1;
const NONCE_BYTES = 32;
const PUBLIC_KEY_BYTES = 33;
const HMAC_BYTES = 32;

export interface SparkLoginChallenge {
  /** Who issued it: a Spark operator (`spark_authn.Challenge`) or the SSP (`ssp_authn.ProtectedChallenge`). */
  issuer: 'operator' | 'ssp';
  /** Unix time in seconds. */
  timestamp: number;
  nonce: Uint8Array;
  /** The public key the challenge was issued to: 33 bytes, compressed. */
  publicKey: Uint8Array;
}

/** Why bytes are not signed as a login; `undefined` from {@link sparkLoginChallengeRefusal} means they are. */
export type SparkLoginChallengeRefusal =
  /** Not a login challenge in its one encoding. */
  | 'login-challenge'
  /** A login challenge issued to another public key than the identity key of this session. */
  | 'login-identity'
  /** A login challenge whose timestamp is not now. */
  | 'login-stale';

/** Reads bytes strictly from the front; a read that does not fit marks the reader as failed. */
class Reader {
  private at = 0;
  private failed = false;

  constructor(private readonly bytes: Uint8Array) {}

  /** The next bytes must be exactly `expected`. */
  expect(...expected: number[]): this {
    for (const byte of expected) {
      if (this.bytes[this.at++] !== byte) this.failed = true;
    }
    return this;
  }

  /**
   * A positive whole number as a base-128 varint in its shortest form, at most 2^53 - 1 (eight bytes): no leading
   * zero groups, so a number has one encoding. Zero is not accepted.
   */
  varint(): number {
    let value = 0;
    for (let index = 0; index < 8; index++) {
      const byte = this.bytes[this.at++];
      if (byte === undefined) break;
      value += (byte & 0x7f) * 2 ** (7 * index);
      if ((byte & 0x80) === 0) {
        // The last group of a shortest encoding is not zero.
        if (byte === 0 || !Number.isSafeInteger(value)) break;
        return value;
      }
    }
    this.failed = true;
    return 0;
  }

  /** The next `length` bytes; fewer when the input ends before, which `done` then answers false for. */
  take(length: number): Uint8Array {
    const taken = this.bytes.slice(this.at, this.at + length);
    this.at += length;
    return taken;
  }

  /** True when every read fitted and nothing is left. */
  get done(): boolean {
    return !this.failed && this.at === this.bytes.length;
  }
}

const isCompressedKey = (key: Uint8Array): boolean => key[0] === 0x02 || key[0] === 0x03;

/** `spark_authn.Challenge`: fields 1 (version), 2 (timestamp), 3 (nonce), 4 (public key), in this order. */
function operatorChallenge(bytes: Uint8Array): SparkLoginChallenge | undefined {
  const reader = new Reader(bytes);
  const timestamp = reader.expect(0x08, VERSION, 0x10).varint();
  const nonce = reader.expect(0x1a, NONCE_BYTES).take(NONCE_BYTES);
  const publicKey = reader.expect(0x22, PUBLIC_KEY_BYTES).take(PUBLIC_KEY_BYTES);
  return reader.done && isCompressedKey(publicKey) ? { issuer: 'operator', timestamp, nonce, publicKey } : undefined;
}

/**
 * `ssp_authn.ProtectedChallenge`: fields 1 (version), 10 (the challenge: fields 1 version, 10 timestamp, 20 nonce,
 * 30 public key), 20 (the SSP's HMAC), in this order.
 */
function sspChallenge(bytes: Uint8Array): SparkLoginChallenge | undefined {
  const reader = new Reader(bytes);
  const length = reader.expect(0x08, VERSION, 0x52).varint();
  const inner = new Reader(reader.take(length));
  const timestamp = inner.expect(0x08, VERSION, 0x50).varint();
  const nonce = inner.expect(0xa2, 0x01, NONCE_BYTES).take(NONCE_BYTES);
  const publicKey = inner.expect(0xf2, 0x01, PUBLIC_KEY_BYTES).take(PUBLIC_KEY_BYTES);
  reader.expect(0xa2, 0x01, HMAC_BYTES).take(HMAC_BYTES);
  return reader.done && inner.done && isCompressedKey(publicKey)
    ? { issuer: 'ssp', timestamp, nonce, publicKey }
    : undefined;
}

/**
 * The login challenge `bytes` are, or `undefined` when they are neither form in its one encoding: another field,
 * order, length or version, a number that is not in its shortest form, a missing or an extra byte.
 */
export function parseSparkLoginChallenge(bytes: Uint8Array): SparkLoginChallenge | undefined {
  return operatorChallenge(bytes) ?? sspChallenge(bytes);
}

/**
 * Why `bytes` may not be signed as a login of the identity `identityPublicKey` (33 bytes, compressed, as hex) at
 * `nowMs`: `login-challenge` when they are no login challenge, `login-identity` when it names another key (or the
 * session's key is not known), `login-stale` when its timestamp is more than
 * {@link SPARK_LOGIN_CHALLENGE_MAX_SKEW_SECONDS} from now or the time is not known; `undefined` when they may.
 */
export function sparkLoginChallengeRefusal(
  bytes: Uint8Array,
  identityPublicKey: string | undefined,
  nowMs: number | undefined,
): SparkLoginChallengeRefusal | undefined {
  const challenge = parseSparkLoginChallenge(bytes);
  if (challenge === undefined) return 'login-challenge';
  // Compared as the 33 bytes in lower-case hex, the form in which the signer names its identity.
  if (bytesToHex(challenge.publicKey) !== identityPublicKey) return 'login-identity';
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return 'login-stale';
  const skew = Math.abs(challenge.timestamp - Math.floor(nowMs / 1000));
  return skew > SPARK_LOGIN_CHALLENGE_MAX_SKEW_SECONDS ? 'login-stale' : undefined;
}
