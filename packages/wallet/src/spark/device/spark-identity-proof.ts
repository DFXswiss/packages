import type {
  WalletApi,
  WalletSparkIdentityChallenge,
  WalletSparkIdentityProof,
  WalletSparkIdentityPurpose,
} from '@dfx.swiss/core';
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import type { KeyRing } from '../../derivation/keyring';
import { withPrivateKey } from '../../derivation/keyring';
import { bytesToHex, hexToBytes, isBytes, utf8ToBytes } from '../../util/bytes';
import { WalletError } from '../../util/errors';

/**
 * The device proves that it holds the key of its Spark identity (wallet-api docs/spark-spike.md, section 9). Before
 * its Spark address is stored (`PUT /v1/wallet/addresses`, purpose `address`) and before every device session
 * (`PUT /v1/wallet/spark/session`, purpose `session`) it fetches a challenge for its own account, checks that the
 * message is exactly the one of that account, purpose and identity, signs it with the identity key of its key ring
 * ({@link signSparkIdentityProof}) and sends challenge and signature with the request.
 *
 * This is the only place where the device signs this format: its own foreground flow, for a challenge it fetched
 * itself. It never signs it as the answer to a sign request; `decideSignRequest` refuses every request whose bytes
 * contain the title, because such a signature could bind the identity to another account.
 */

/** First line of every proof message. A sign request whose bytes contain it is always refused. */
export const SPARK_IDENTITY_PROOF_TITLE = 'DFX wallet: prove Spark identity';

const TITLE_BYTES = utf8ToBytes(SPARK_IDENTITY_PROOF_TITLE);
const IDENTITY = /^0[23][0-9a-f]{64}$/;
const CHALLENGE = /^[0-9a-f]{64}$/;
/** A wallet account id as wallet-api issues it (a UUID); nothing that could add a line or a field to the message. */
const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,128}$/;

function proofError(code: string, message: string): WalletError {
  return new WalletError(code, message);
}

/**
 * The message of a challenge: five lines joined with `\n`, without a final line end, exactly as wallet-api builds it
 * (`sparkIdentityProofMessage` in its `src/spark/spark-identity-proof.ts`).
 */
export function sparkIdentityProofMessage(values: {
  purpose: WalletSparkIdentityPurpose;
  accountId: string;
  identityPublicKey: string;
  challenge: string;
}): string {
  return [
    SPARK_IDENTITY_PROOF_TITLE,
    `purpose: ${values.purpose}`,
    `account: ${values.accountId}`,
    `identity: ${values.identityPublicKey}`,
    `challenge: ${values.challenge}`,
  ].join('\n');
}

/**
 * The bytes of `value` when it is a `Uint8Array` or an array of integers 0 to 255, the two forms in which bytes
 * travel; `undefined` for anything else (an array-like object, a string, a number array with other values, nothing),
 * which cannot be checked for the proof title and is therefore never signed.
 */
export function sparkProofBytes(value: unknown): Uint8Array | undefined {
  if (isBytes(value)) return value;
  if (Array.isArray(value) && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    return Uint8Array.from(value as number[]);
  }
  return undefined;
}

/** Whether `bytes` contain the title of the identity proof anywhere. */
export function containsSparkIdentityProofTitle(bytes: Uint8Array): boolean {
  for (let start = 0; start + TITLE_BYTES.length <= bytes.length; start++) {
    let index = 0;
    while (index < TITLE_BYTES.length && bytes[start + index] === TITLE_BYTES[index]) index++;
    if (index === TITLE_BYTES.length) return true;
  }
  return false;
}

/**
 * Signs a proof message with the Spark identity key of `keys`: ECDSA secp256k1 over SHA-256 of the bytes, 64 bytes
 * `r || s` (low S, deterministic). These are exactly the bytes `signMessage` of the Breez SDK's Spark signer answers
 * for the same key and message (`spark-real-sdk.test.ts` pins the equality with the real SDK 0.28.3), so the proof
 * needs neither the SDK's WebAssembly nor any network access. Login, registration and the device session all sign
 * with this one function. It signs nothing but a proof: bytes that do not begin with the title line are refused
 * (`spark-identity-message-invalid`).
 */
export function signSparkIdentityProof(keys: KeyRing, message: Uint8Array): Uint8Array {
  const titled =
    isBytes(message) &&
    message.length > TITLE_BYTES.length &&
    message[TITLE_BYTES.length] === 0x0a &&
    TITLE_BYTES.every((byte, index) => message[index] === byte);
  if (!titled) throw proofError('spark-identity-message-invalid', 'Not a message of the Spark identity proof');
  return withPrivateKey(keys, { family: 'spark' }, (privateKey) =>
    secp256k1.sign(sha256(message), privateKey).toBytes('compact'),
  );
}

/**
 * The signature of a proof as wallet-api takes it: 64 bytes `r || s`, 128 hex characters. The SDK's Spark signer
 * (0.28.3) answers `signMessage` with `{ bytes: number[] }` of exactly these 64 bytes; a DER signature is converted,
 * should a signer ever answer one. The result must verify against the identity key (ECDSA secp256k1 over SHA-256 of
 * the message), so a signer that answers another shape or signs another scheme is noticed here and nothing is sent.
 * Throws `spark-identity-signature-invalid`.
 */
export function sparkIdentitySignatureHex(answer: unknown, message: Uint8Array, identityPublicKey: string): string {
  const invalid = () => proofError('spark-identity-signature-invalid', 'The signer gave no usable identity signature');
  const wrapped = typeof answer === 'object' && answer !== null && 'bytes' in answer;
  const raw = sparkProofBytes(wrapped ? (answer as { bytes: unknown }).bytes : answer);
  if (!raw) throw invalid();
  let compact = raw;
  let verified = false;
  try {
    if (raw.length !== 64) compact = secp256k1.Signature.fromDER(raw).toBytes('compact');
    verified = secp256k1.verify(compact, sha256(message), hexToBytes(identityPublicKey), { lowS: false });
  } catch {
    // Not a signature, or not a key: it does not verify.
  }
  if (!verified) throw invalid();
  return bytesToHex(compact);
}

export interface SparkIdentityProofRequest {
  api: Pick<WalletApi, 'sparkIdentityChallenge'>;
  token?: string;
  /**
   * The wallet account of this device, from the answer of its own login or registration (`accountId` of
   * `WalletApiAuth`). Never a value of the challenge answer.
   */
  accountId: string | undefined;
  /** The compressed identity public key of this device's Spark signer, hex. */
  identityPublicKey: string;
  purpose: WalletSparkIdentityPurpose;
  /**
   * Signs the bytes with the identity key: `(message) => signSparkIdentityProof(keys, message)` of the device's key
   * ring. The answer is verified against `identityPublicKey` before it is sent.
   */
  sign: (message: Uint8Array) => unknown;
}

/**
 * Fetches a challenge and signs it. The message is built on the device from its own account, the purpose of the step
 * it is in, its own identity key and the challenge; the answer of wallet-api must carry exactly that text, purpose and
 * identity, otherwise nothing is signed (`spark-identity-challenge-invalid`). Without an account id nothing is asked
 * (`spark-account-missing`).
 */
export async function proveSparkIdentity(request: SparkIdentityProofRequest): Promise<WalletSparkIdentityProof> {
  const { accountId, purpose } = request;
  if (typeof accountId !== 'string' || !ACCOUNT_ID.test(accountId)) {
    throw proofError('spark-account-missing', 'The wallet account of this device is not known');
  }
  const identityPublicKey = String(request.identityPublicKey).toLowerCase();
  if (!IDENTITY.test(identityPublicKey)) {
    throw proofError('spark-identity-challenge-invalid', 'Not a compressed identity public key');
  }
  // `Object(...)`: an answer that is no object has none of the fields and is refused below.
  const answer: Partial<WalletSparkIdentityChallenge> = Object(
    await request.api.sparkIdentityChallenge({ identityPublicKey, purpose }, request.token),
  );
  const { challenge } = answer;
  const refused = () => proofError('spark-identity-challenge-invalid', 'The challenge is not the one of this device');
  if (typeof challenge !== 'string' || !CHALLENGE.test(challenge)) throw refused();
  const message = sparkIdentityProofMessage({ purpose, accountId, identityPublicKey, challenge });
  if (answer.message !== message || answer.purpose !== purpose || answer.identityPublicKey !== identityPublicKey) {
    throw refused();
  }
  // Signed is the text the device built itself; it equals the answer's.
  const bytes = utf8ToBytes(message);
  const signature = sparkIdentitySignatureHex(await request.sign(bytes), bytes, identityPublicKey);
  return { challenge, signature };
}

/**
 * Runs a request that carries a proof. A challenge can expire (120 s), be replaced by a newer one of the same account
 * and purpose (another tab), or be used up: wallet-api then answers 403 `SparkIdentityProofInvalid`. The request is
 * repeated once with a fresh challenge, never in a loop; a second refusal is reported.
 */
export async function withSparkIdentityProof<T>(
  prove: () => Promise<WalletSparkIdentityProof>,
  run: (proof: WalletSparkIdentityProof) => Promise<T>,
): Promise<T> {
  try {
    return await run(await prove());
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'SparkIdentityProofInvalid') throw error;
  }
  return run(await prove());
}
