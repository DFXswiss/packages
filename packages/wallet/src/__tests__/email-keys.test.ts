import { ed25519 } from '@noble/curves/ed25519';
import {
  Argon2idFunction,
  EMAIL_CONFIRMATION_SIGNATURE_DOMAIN,
  EMAIL_CONFIRM_INFO,
  deriveEmailCredentials,
  deriveEmailLoginProof,
  emailConfirmationMessage,
  signEmailConfirmation,
  transactionConfirmationDigest,
} from '../index';
import type { PassphraseKdf } from '../encrypted-secret/encrypted-secret';
import { base64UrlDecode, bytesToHex, concatBytes } from '../util/bytes';

// The keys of an e-mail account from one Argon2id output (wallet-api#176, README "Transaction confirmation", "E-mail
// accounts"): the login proof and the Ed25519 confirmation key, with known answers of an independent implementation
// (Ed25519 of Python's `cryptography`, i.e. OpenSSL; argon2-cffi; an HKDF of the Python standard library).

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
const FIXED_LOGIN_KEY = Uint8Array.from({ length: 32 }, (_, index) => index);
/** The confirmation public key of FIXED_LOGIN_KEY. */
const FIXED_PUBLIC_KEY = '1uN8cAXu_xEQl63ce3vumjf-jOSgJVTKk5NNZFGGTFU';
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

describe('deriveEmailCredentials', () => {
  it('derives the login proof and the confirmation public key of the reference from one Argon2id output', async () => {
    const argon2id = fixedArgon(base64UrlDecode(ARGON_OUTPUT));
    await expect(deriveEmailCredentials({ password: PASSWORD, kdf: FLOOR_KDF, argon2id })).resolves.toEqual({
      loginProof: 'D8rH7LR4MRVPF2T1mSbij026MEn4WAYImnjaXDydjQ4',
      confirmPublicKey: 'l-kEgHhRwx15r8hHDsEa2K0wStY-TtLwQN46k_Nttio',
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

  it('takes HKDF-SHA-256 with info dfx-wallet-email-confirm-v1 as the Ed25519 private key (fixed login key)', async () => {
    expect(EMAIL_CONFIRM_INFO).toBe('dfx-wallet-email-confirm-v1');
    const { confirmPublicKey } = await deriveEmailCredentials({
      password: PASSWORD,
      kdf: FLOOR_KDF,
      argon2id: fixedArgon(FIXED_LOGIN_KEY),
    });
    expect(confirmPublicKey).toBe(FIXED_PUBLIC_KEY);
    // The private key of the reference: the HKDF output itself.
    const seed = Uint8Array.from(
      Buffer.from('ab466007cc2ae24c003cc3ae8b34edb35e9550dbb91347733f3fde430c5b9224', 'hex'),
    );
    expect(Buffer.from(ed25519.getPublicKey(seed)).toString('base64url')).toBe(FIXED_PUBLIC_KEY);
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
        argon2id,
      }),
    ).rejects.toMatchObject({ code: 'kdf-too-weak' });
    expect(argon2id.given).toHaveLength(0);
  });
});

describe('signEmailConfirmation', () => {
  const challenge = concatBytes(new Uint8Array(32).fill(1), transactionConfirmationDigest(PAYMENT));

  it('signs the domain, a line feed and the 64 challenge bytes as the reference does', async () => {
    expect(EMAIL_CONFIRMATION_SIGNATURE_DOMAIN).toBe('dfx-wallet-email-transaction-confirmation:v1');
    const message = emailConfirmationMessage(challenge);
    expect(bytesToHex(message)).toBe(
      '6466782d77616c6c65742d656d61696c2d7472616e73616374696f6e2d636f6e6669726d6174696f6e3a76310a' +
        '0101010101010101010101010101010101010101010101010101010101010101' +
        '8019b60df38e243a0678978a19720879aca006ab35b56263570e18c53b4f9aef',
    );
    const argon2id = fixedArgon(FIXED_LOGIN_KEY);
    const signature = await signEmailConfirmation({ password: PASSWORD, kdf: FLOOR_KDF, challenge, argon2id });
    expect(signature).toBe('DZaIFB39w1seeiVa1w0uZ3SWwkjdN8vzA6xvV-3l6UQawfFeF1NLQWCXsvsE30tedqejWWNSga2dtYLUVNVSCg');
    expect(argon2id.given[0].every((byte) => byte === 0)).toBe(true);
    // It verifies with the public key register sent, and with no other message.
    const publicKey = base64UrlDecode(FIXED_PUBLIC_KEY);
    expect(ed25519.verify(base64UrlDecode(signature), message, publicKey)).toBe(true);
    const other = emailConfirmationMessage(
      concatBytes(new Uint8Array(32).fill(2), transactionConfirmationDigest(PAYMENT)),
    );
    expect(ed25519.verify(base64UrlDecode(signature), other, publicKey)).toBe(false);
  });
});
