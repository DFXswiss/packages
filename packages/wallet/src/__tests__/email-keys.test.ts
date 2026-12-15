import { schnorr, secp256k1 } from '@noble/curves/secp256k1';
import {
  Argon2idFunction,
  EMAIL_CONFIRM_INFO,
  deriveEmailCredentials,
  deriveEmailLoginProof,
  emailConfirmationMessage,
  signEmailConfirmation,
  transactionConfirmationDigest,
} from '../index';
import { confirmPrivateKey } from '../email-wallet/email-keys';
import type { PassphraseKdf } from '../encrypted-secret/encrypted-secret';
import { base64UrlDecode, base64UrlEncode, bytesToHex, concatBytes } from '../util/bytes';

// The keys of an e-mail account from one Argon2id output: the login proof and the confirmation key (BIP340), with
// known answers of an independent implementation (pure-Python BIP340 after the BIP's reference code, argon2-cffi and an
// HKDF of the Python standard library).

const FLOOR_KDF: PassphraseKdf = {
  name: 'argon2id',
  version: 19,
  memoryKiB: 65536,
  iterations: 3,
  parallelism: 1,
  salt: 'AQIDBAUGBwgJCgsMDQ4PEA',
};
const PASSWORD = 'correct horse battery';
/** The reference's Argon2id output of PASSWORD under FLOOR_KDF (64 MiB, 3 passes). */
const ARGON_OUTPUT = '-6gQA1lvyIH-uOitGL5Y-Q4yK9azEg-xkv5TxCBcwEs';
const PAYMENT = {
  blockchain: 'BitcoinRegtest',
  prepareId: '77777777-7777-4777-8777-777777777777',
  txid: 'ab'.repeat(32),
};

/** An Argon2id stand-in that answers fixed bytes and keeps them, to see they are wiped. */
function fixedArgon(output: Uint8Array): Argon2idFunction & { given: Uint8Array[] } {
  const fn = (async () => {
    const copy = output.slice();
    fn.given.push(copy);
    return copy;
  }) as Argon2idFunction & { given: Uint8Array[] };
  fn.given = [];
  return fn;
}

const FIXED_LOGIN_KEY = Uint8Array.from({ length: 32 }, (_, index) => index);

describe('deriveEmailCredentials', () => {
  it('derives the login proof and the confirmation key of the reference from one Argon2id output', async () => {
    const argon2id = fixedArgon(base64UrlDecode(ARGON_OUTPUT));
    await expect(deriveEmailCredentials({ password: PASSWORD, kdf: FLOOR_KDF, argon2id })).resolves.toEqual({
      loginProof: 'D8rH7LR4MRVPF2T1mSbij026MEn4WAYImnjaXDydjQ4',
      confirmKey: 'eo3cYqVPW95uMdh49V8N2Pk013KXX3Hc8s-TW1e--kM',
    });
    // One Argon2id run for both, its output wiped.
    expect(argon2id.given).toHaveLength(1);
    expect(argon2id.given[0].every((byte) => byte === 0)).toBe(true);
    // The proof is the one deriveEmailLoginProof makes alone.
    await expect(
      deriveEmailLoginProof({
        password: PASSWORD,
        kdf: FLOOR_KDF,
        argon2id: fixedArgon(base64UrlDecode(ARGON_OUTPUT)),
      }),
    ).resolves.toBe('D8rH7LR4MRVPF2T1mSbij026MEn4WAYImnjaXDydjQ4');
  });

  it('is HKDF-SHA-256 with info dfx-wallet-email-confirm-v1, mod n, BIP340 x-only (fixed login key)', async () => {
    expect(EMAIL_CONFIRM_INFO).toBe('dfx-wallet-email-confirm-v1');
    const { confirmKey } = await deriveEmailCredentials({
      password: PASSWORD,
      kdf: FLOOR_KDF,
      argon2id: fixedArgon(FIXED_LOGIN_KEY),
    });
    expect(confirmKey).toBe('Ma9kujU4qZ5DDYEM_nEdNVT3z6DDswpj_u6-TI8GMWk');
    expect(base64UrlDecode(confirmKey)).toHaveLength(32);
  });

  it('refuses parameters below the floor before Argon2id runs', async () => {
    const argon2id = fixedArgon(FIXED_LOGIN_KEY);
    await expect(
      deriveEmailCredentials({ password: PASSWORD, kdf: { ...FLOOR_KDF, iterations: 2 }, argon2id }),
    ).rejects.toMatchObject({ code: 'kdf-too-weak' });
    await expect(
      signEmailConfirmation({
        password: PASSWORD,
        kdf: { ...FLOOR_KDF, memoryKiB: 8 },
        challenge: new Uint8Array(64),
        digest: new Uint8Array(32),
        argon2id,
      }),
    ).rejects.toMatchObject({ code: 'kdf-too-weak' });
    expect(argon2id.given).toHaveLength(0);
  });
});

describe('confirmPrivateKey', () => {
  const n = secp256k1.CURVE.n;
  const bytesOf = (value: bigint) => Uint8Array.from(Buffer.from(value.toString(16).padStart(64, '0'), 'hex'));

  it('reads the seed big-endian modulo n', () => {
    expect(bytesToHex(confirmPrivateKey(bytesOf(1n)))).toBe('0'.repeat(63) + '1');
    expect(bytesToHex(confirmPrivateKey(bytesOf(n + 1n)))).toBe('0'.repeat(63) + '1');
    expect(bytesToHex(confirmPrivateKey(bytesOf(n - 1n)))).toBe((n - 1n).toString(16).padStart(64, '0'));
    expect(confirmPrivateKey(new Uint8Array(32).fill(0xff))).toHaveLength(32);
  });

  it('refuses a seed that is 0 modulo n', () => {
    for (const seed of [new Uint8Array(32), bytesOf(n)]) {
      expect(() => confirmPrivateKey(seed)).toThrow(expect.objectContaining({ code: 'invalid-confirm-key' }));
    }
  });
});

describe('signEmailConfirmation', () => {
  const digest = transactionConfirmationDigest(PAYMENT);
  const challenge = concatBytes(new Uint8Array(32).fill(1), digest);

  it('signs SHA-256(domain || challenge || digest) as the reference does (fixed key and aux randomness)', async () => {
    expect(bytesToHex(digest)).toBe('8019b60df38e243a0678978a19720879aca006ab35b56263570e18c53b4f9aef');
    const message = emailConfirmationMessage(challenge, digest);
    expect(bytesToHex(message)).toBe('4fd2c4a04f712a014b708edd28900c50823d4896b6b91f906d13528d0ece7154');
    const argon2id = fixedArgon(FIXED_LOGIN_KEY);
    const signature = await signEmailConfirmation({
      password: PASSWORD,
      kdf: FLOOR_KDF,
      challenge,
      digest,
      argon2id,
      auxRand: new Uint8Array(32),
    });
    expect(signature).toBe('Ek45ubip5rjf2YSYRo3jHEJ9Q8usAPTianwDtrp4st17kOwOVx03MzrTnOKBJhBTMgytLpnwi-cfVdyObpc_IA');
    expect(argon2id.given[0].every((byte) => byte === 0)).toBe(true);
    // It verifies with the public key register sent.
    const pub = base64UrlDecode('Ma9kujU4qZ5DDYEM_nEdNVT3z6DDswpj_u6-TI8GMWk');
    expect(schnorr.verify(base64UrlDecode(signature), message, pub)).toBe(true);
  });

  it('draws fresh aux randomness by default, and still verifies', async () => {
    const make = () =>
      signEmailConfirmation({
        password: PASSWORD,
        kdf: FLOOR_KDF,
        challenge,
        digest,
        argon2id: fixedArgon(FIXED_LOGIN_KEY),
      });
    const [one, two] = [await make(), await make()];
    expect(one).not.toBe(two);
    const pub = base64UrlDecode('Ma9kujU4qZ5DDYEM_nEdNVT3z6DDswpj_u6-TI8GMWk');
    for (const signature of [one, two]) {
      expect(schnorr.verify(base64UrlDecode(signature), emailConfirmationMessage(challenge, digest), pub)).toBe(true);
    }
    expect(base64UrlEncode(base64UrlDecode(one))).toBe(one);
  });
});
