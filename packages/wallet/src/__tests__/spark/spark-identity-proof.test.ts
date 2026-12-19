/**
 * The device proves its Spark identity (wallet-api docs/spark-spike.md, section 9): the message it signs, the checks
 * before it signs, the form of the signature, and the one repetition with a fresh challenge.
 */
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';
import type { WalletSparkIdentityProof } from '@dfx.swiss/core';
import { SPARK_IDENTITY_PROOF_TITLE } from '../../index';
import {
  proveSparkIdentity,
  signSparkIdentityProof,
  sparkIdentityProofMessage,
  sparkIdentitySignatureHex,
  withSparkIdentityProof,
} from '../../spark/device/spark-identity-proof';
import type { SparkIdentityProofRequest } from '../../spark/device/spark-identity-proof';
import { bytesToHex, hexToBytes, utf8ToBytes } from '../../util/bytes';
import {
  apiError,
  FAKE_ACCOUNT_ID,
  FAKE_CHALLENGE,
  identityChallenges,
  KAT_IDENTITY,
  katKeys,
  katSignMessage,
  OTHER_IDENTITY,
  serverProofMessage,
} from './fake-signers';

const MESSAGE = serverProofMessage('session', FAKE_ACCOUNT_ID, KAT_IDENTITY, FAKE_CHALLENGE);
const BYTES = utf8ToBytes(MESSAGE);

function codeOf(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

async function failure(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return undefined;
}

function request(change: Partial<SparkIdentityProofRequest> = {}) {
  const api = { sparkIdentityChallenge: identityChallenges() };
  const sign = jest.fn(async (message: Uint8Array): Promise<unknown> => katSignMessage(message));
  const proof: SparkIdentityProofRequest = {
    api,
    token: 'tok',
    accountId: FAKE_ACCOUNT_ID,
    identityPublicKey: KAT_IDENTITY,
    purpose: 'session',
    sign,
    ...change,
  };
  return { api, sign, proof };
}

describe('the message of an identity proof', () => {
  it('is the five lines of the contract, joined with line feeds and without a final line end', () => {
    const message = sparkIdentityProofMessage({
      purpose: 'address',
      accountId: 'a-1',
      identityPublicKey: KAT_IDENTITY,
      challenge: FAKE_CHALLENGE,
    });
    expect(message).toBe(
      `DFX wallet: prove Spark identity\npurpose: address\naccount: a-1\nidentity: ${KAT_IDENTITY}\nchallenge: ${FAKE_CHALLENGE}`,
    );
    expect(message.split('\n')).toHaveLength(5);
    expect(message.split('\n')[0]).toBe(SPARK_IDENTITY_PROOF_TITLE);
    expect(SPARK_IDENTITY_PROOF_TITLE).toBe('DFX wallet: prove Spark identity');
  });
});

describe('the signature of an identity proof', () => {
  const compact = Uint8Array.from(katSignMessage(BYTES).bytes);

  it('takes the 64 bytes of the SDK signer as 128 hex characters, in every form bytes travel in', () => {
    const hex = bytesToHex(compact);
    expect(hex).toMatch(/^[0-9a-f]{128}$/);
    expect(sparkIdentitySignatureHex({ bytes: Array.from(compact) }, BYTES, KAT_IDENTITY)).toBe(hex);
    expect(sparkIdentitySignatureHex(compact, BYTES, KAT_IDENTITY)).toBe(hex);
    expect(sparkIdentitySignatureHex(Array.from(compact), BYTES, KAT_IDENTITY)).toBe(hex);
    // What wallet-api checks: ECDSA secp256k1 over SHA-256 of the message, r || s.
    expect(secp256k1.verify(hexToBytes(hex), sha256(BYTES), hexToBytes(KAT_IDENTITY))).toBe(true);
  });

  it('converts a DER signature to r || s', () => {
    const der = secp256k1.Signature.fromCompact(compact).toBytes('der');
    expect(der.length).not.toBe(64);
    expect(sparkIdentitySignatureHex({ bytes: Array.from(der) }, BYTES, KAT_IDENTITY)).toBe(bytesToHex(compact));
  });

  it('accepts a signature with a high s, as wallet-api does, and sends it as the signer gave it', () => {
    const low = secp256k1.Signature.fromCompact(compact);
    const high = new secp256k1.Signature(low.r, secp256k1.CURVE.n - low.s).toBytes('compact');
    expect(sparkIdentitySignatureHex(high, BYTES, KAT_IDENTITY)).toBe(bytesToHex(high));
  });

  it.each([
    ['a signature of another message', { bytes: katSignMessage(utf8ToBytes('other')).bytes }, KAT_IDENTITY],
    ['a signature of another key', { bytes: Array.from(compact) }, OTHER_IDENTITY],
    ['65 bytes that are no DER signature', { bytes: [...compact, 1] }, KAT_IDENTITY],
    ['too few bytes', { bytes: [1, 2, 3] }, KAT_IDENTITY],
    ['bytes that are no bytes', { bytes: 'abcd' }, KAT_IDENTITY],
    ['an array with a value that is no byte', { bytes: [...compact.slice(1), 256] }, KAT_IDENTITY],
    ['an answer without bytes', { signature: Array.from(compact) }, KAT_IDENTITY],
    ['hex text', bytesToHex(compact), KAT_IDENTITY],
    ['nothing', undefined, KAT_IDENTITY],
    ['null', null, KAT_IDENTITY],
    ['a key that is no point', { bytes: Array.from(compact) }, `02${'ff'.repeat(32)}`],
  ])('refuses %s', (_label, answer, identity) => {
    let error: unknown;
    try {
      sparkIdentitySignatureHex(answer, BYTES, identity);
    } catch (caught) {
      error = caught;
    }
    expect(codeOf(error)).toBe('spark-identity-signature-invalid');
  });
});

describe('signSparkIdentityProof', () => {
  it('signs a proof message with the identity key of the ring, as wallet-api verifies it', () => {
    const signature = signSparkIdentityProof(katKeys(), BYTES);
    expect(signature).toHaveLength(64);
    expect(secp256k1.verify(signature, sha256(BYTES), hexToBytes(KAT_IDENTITY))).toBe(true);
    expect(Array.from(signature)).toEqual(katSignMessage(BYTES).bytes);
  });

  it.each([
    ['bytes without the title line', utf8ToBytes('purpose: address')],
    ['the title alone, without a line end after it', utf8ToBytes(SPARK_IDENTITY_PROOF_TITLE)],
    ['the title followed by another character', utf8ToBytes(`${SPARK_IDENTITY_PROOF_TITLE}:x`)],
    ['the title later in the bytes', utf8ToBytes(`x\n${MESSAGE}`)],
    ['no bytes', 'DFX wallet: prove Spark identity\npurpose: address' as unknown as Uint8Array],
  ])('refuses %s', (_label, message) => {
    let error: unknown;
    try {
      signSparkIdentityProof(katKeys(), message);
    } catch (caught) {
      error = caught;
    }
    expect(codeOf(error)).toBe('spark-identity-message-invalid');
  });
});

describe('proveSparkIdentity', () => {
  it('asks for a challenge of its identity and purpose, signs the message of its own account and answers the proof', async () => {
    const { api, sign, proof } = request();

    const result: WalletSparkIdentityProof = await proveSparkIdentity(proof);

    expect(api.sparkIdentityChallenge).toHaveBeenCalledWith(
      { identityPublicKey: KAT_IDENTITY, purpose: 'session' },
      'tok',
    );
    expect(sign).toHaveBeenCalledTimes(1);
    expect(new TextDecoder().decode(sign.mock.calls[0][0])).toBe(MESSAGE);
    expect(result).toEqual({
      challenge: FAKE_CHALLENGE,
      signature: bytesToHex(Uint8Array.from(katSignMessage(BYTES).bytes)),
    });
    expect(secp256k1.verify(hexToBytes(result.signature), sha256(BYTES), hexToBytes(KAT_IDENTITY))).toBe(true);
  });

  it('asks with the identity in lower case and signs for the purpose address as well', async () => {
    const { api, sign, proof } = request({ identityPublicKey: KAT_IDENTITY.toUpperCase(), purpose: 'address' });

    await proveSparkIdentity(proof);

    expect(api.sparkIdentityChallenge).toHaveBeenCalledWith(
      { identityPublicKey: KAT_IDENTITY, purpose: 'address' },
      'tok',
    );
    expect(new TextDecoder().decode(sign.mock.calls[0][0])).toBe(
      serverProofMessage('address', FAKE_ACCOUNT_ID, KAT_IDENTITY, FAKE_CHALLENGE),
    );
  });

  it.each([
    ['no account id', undefined],
    ['an empty account id', ''],
    ['an account id with a line feed', `${FAKE_ACCOUNT_ID}\nidentity: x`],
    ['an account id with a space', 'account 1'],
    ['an account id that is no text', 7 as unknown as string],
  ])('asks for nothing and signs nothing with %s', async (_label, accountId) => {
    const { api, sign, proof } = request({ accountId });

    expect(codeOf(await failure(() => proveSparkIdentity(proof)))).toBe('spark-account-missing');
    expect(api.sparkIdentityChallenge).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
  });

  it('asks for nothing with an identity that is no compressed public key', async () => {
    const { api, sign, proof } = request({ identityPublicKey: KAT_IDENTITY.slice(2) });

    expect(codeOf(await failure(() => proveSparkIdentity(proof)))).toBe('spark-identity-challenge-invalid');
    expect(api.sparkIdentityChallenge).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
  });

  const honest = {
    purpose: 'session',
    identityPublicKey: KAT_IDENTITY,
    challenge: FAKE_CHALLENGE,
    message: MESSAGE,
    expiresAt: '2026-12-01T12:02:00.000Z',
  };
  const otherChallenge = 'ab'.repeat(32);

  it.each([
    [
      'a message for another account',
      { message: MESSAGE.replace(FAKE_ACCOUNT_ID, '0193002d-0000-7000-8000-00000000bbbb') },
    ],
    ['a message for another purpose', { message: MESSAGE.replace('purpose: session', 'purpose: address') }],
    ['a message for another identity', { message: MESSAGE.replace(KAT_IDENTITY, OTHER_IDENTITY) }],
    [
      'a message with another challenge than the answer names',
      { message: MESSAGE.replace(FAKE_CHALLENGE, otherChallenge) },
    ],
    ['a message with a sixth line', { message: `${MESSAGE}\naccount: other` }],
    ['a message with a final line end', { message: `${MESSAGE}\n` }],
    ['a message with carriage returns', { message: MESSAGE.replace(/\n/g, '\r\n') }],
    ['a message with another title', { message: MESSAGE.replace('DFX wallet', 'DFX login') }],
    ['a message with the lines in another order', { message: MESSAGE.split('\n').reverse().join('\n') }],
    ['a free text', { message: 'By_signing_this_message,_you_confirm' }],
    ['no message', { message: undefined }],
    ['another purpose in the answer', { purpose: 'address' }],
    ['another identity in the answer', { identityPublicKey: OTHER_IDENTITY }],
    [
      'a challenge in upper case',
      {
        challenge: FAKE_CHALLENGE.toUpperCase(),
        message: MESSAGE.replace(FAKE_CHALLENGE, FAKE_CHALLENGE.toUpperCase()),
      },
    ],
    [
      'a challenge of 31 bytes',
      { challenge: FAKE_CHALLENGE.slice(2), message: MESSAGE.replace(FAKE_CHALLENGE, FAKE_CHALLENGE.slice(2)) },
    ],
    ['a challenge with a line feed', { challenge: `${FAKE_CHALLENGE}\n` }],
    ['no challenge', { challenge: undefined }],
  ])('signs nothing for %s', async (_label, change) => {
    const { api, sign, proof } = request();
    api.sparkIdentityChallenge.mockResolvedValue({ ...honest, ...change });

    expect(codeOf(await failure(() => proveSparkIdentity(proof)))).toBe('spark-identity-challenge-invalid');
    expect(sign).not.toHaveBeenCalled();
  });

  it.each([null, undefined, 'text'])('signs nothing for an answer that is %p', async (answer) => {
    const { api, sign, proof } = request();
    api.sparkIdentityChallenge.mockResolvedValue(answer);

    expect(codeOf(await failure(() => proveSparkIdentity(proof)))).toBe('spark-identity-challenge-invalid');
    expect(sign).not.toHaveBeenCalled();
  });

  it('sends nothing when the signer answers no signature of the message', async () => {
    const { proof } = request({ sign: async () => ({ bytes: [1, 2, 3] }) });
    expect(codeOf(await failure(() => proveSparkIdentity(proof)))).toBe('spark-identity-signature-invalid');
  });

  it('passes on a refusal of the challenge route and a failure of the signer', async () => {
    const off = request();
    const disabled = apiError('WalletFamilyDisabled', 403);
    off.api.sparkIdentityChallenge.mockRejectedValue(disabled);
    expect(await failure(() => proveSparkIdentity(off.proof))).toBe(disabled);

    const closed = new Error('closed');
    const broken = request({ sign: async () => Promise.reject(closed) });
    expect(await failure(() => proveSparkIdentity(broken.proof))).toBe(closed);
  });
});

describe('withSparkIdentityProof', () => {
  const first = { challenge: 'a'.repeat(64), signature: 'b'.repeat(128) };
  const second = { challenge: 'c'.repeat(64), signature: 'd'.repeat(128) };

  it('runs the request with the proof', async () => {
    const prove = jest.fn().mockResolvedValue(first);
    const run = jest.fn().mockResolvedValue('stored');

    await expect(withSparkIdentityProof(prove, run)).resolves.toBe('stored');
    expect(prove).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(first);
  });

  it('repeats once with a fresh challenge when wallet-api refuses the proof as invalid', async () => {
    const prove = jest.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const run = jest.fn().mockRejectedValueOnce(apiError('SparkIdentityProofInvalid', 403)).mockResolvedValue('stored');

    await expect(withSparkIdentityProof(prove, run)).resolves.toBe('stored');
    expect(run.mock.calls.map((call) => call[0])).toEqual([first, second]);
  });

  it('reports the second refusal and never tries a third time', async () => {
    const refusal = apiError('SparkIdentityProofInvalid', 403);
    const prove = jest.fn().mockResolvedValue(first);
    const run = jest.fn().mockRejectedValue(refusal);

    expect(await failure(() => withSparkIdentityProof(prove, run))).toBe(refusal);
    expect(prove).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a proof that is required', apiError('SparkIdentityProofRequired', 400)],
    ['an identity in use', apiError('SparkIdentityInUse', 409)],
    ['a lost answer', apiError('Network error', 0)],
    ['an error that is no object', null],
  ])('does not repeat after %s', async (_label, refusal) => {
    const prove = jest.fn().mockResolvedValue(first);
    const run = jest.fn().mockRejectedValue(refusal);

    expect(await failure(() => withSparkIdentityProof(prove, run))).toBe(refusal);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not repeat when the challenge itself is refused', async () => {
    const refused = Object.assign(new Error('x'), { code: 'spark-identity-challenge-invalid' });
    const prove = jest.fn().mockRejectedValue(refused);
    const run = jest.fn();

    expect(await failure(() => withSparkIdentityProof(prove, run))).toBe(refused);
    expect(prove).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
  });
});
