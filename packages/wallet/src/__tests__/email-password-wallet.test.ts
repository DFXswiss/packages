import { ApiException } from '@dfx.swiss/core';
import { sha256 } from '@noble/hashes/sha2';
import { createBase58check } from '@scure/base';
import {
  Argon2idFunction,
  EMAIL_LOGIN_PROOF_INFO,
  EMAIL_MAX_LENGTH,
  EmailPasswordWallet,
  EmailPasswordWalletDeps,
  EncryptedSecretUnreadableError,
  ImportedWallets,
  InvalidWalletNameError,
  KeyRing,
  PasswordWallet,
  WalletManagement,
  deriveEmailLoginProof,
  nobleArgon2id,
  normalizeEmail,
} from '../index';
import type { PassphraseKdf } from '../encrypted-secret/encrypted-secret';
import { base64UrlDecode, base64UrlEncode, concatBytes, utf8ToBytes } from '../util/bytes';
import { FakeWalletServer } from './helpers/fake-wallet-server';

const EMAIL = 'user@example.com';
const PASSWORD = 'first password 1';
const NEW_PASSWORD = 'second password 2';
const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const WIF = createBase58check(sha256).encode(
  concatBytes(new Uint8Array([0xef]), new Uint8Array(32).fill(0x11), new Uint8Array([1])),
);

/** The floor of the password wallet with the salt 0x01..0x10, as the known-answer vectors use it. */
const FLOOR_KDF: PassphraseKdf = {
  name: 'argon2id',
  version: 19,
  memoryKiB: 65536,
  iterations: 3,
  parallelism: 1,
  salt: 'AQIDBAUGBwgJCgsMDQ4PEA',
};

/** A fast stand-in for Argon2id that keeps its outputs; `before` runs before each derivation (e.g. a lock). */
function fastArgon(before?: (count: number) => void): Argon2idFunction & { outputs: Uint8Array[] } {
  const fn = (async (password: Uint8Array, salt: Uint8Array) => {
    before?.(fn.outputs.length + 1);
    const output = sha256(concatBytes(password, new Uint8Array([0]), salt));
    fn.outputs.push(output.slice());
    return output;
  }) as Argon2idFunction & { outputs: Uint8Array[] };
  fn.outputs = [];
  return fn;
}

function setup(deps: Partial<EmailPasswordWalletDeps> = {}) {
  const server = new FakeWalletServer();
  server.seedProtection = 'password';
  const argon = fastArgon();
  const email = new EmailPasswordWallet({ api: server.api, bitcoinNetwork: 'testnet4', argon2id: argon, ...deps });
  const paths = () => server.requests.map((request) => `${request.method} ${new URL(request.url).pathname}`);
  return { server, argon, email, paths };
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof EncryptedSecretUnreadableError) return error.reason;
    return (error as { code: string }).code;
  }
  throw new Error('expected a failure');
}

describe('normalizeEmail', () => {
  it('keys the address as wallet-api does: NFC, trimmed, lower case', () => {
    expect(normalizeEmail('  User@Example.COM \n')).toBe('user@example.com');
    // "e" followed by a combining acute accent (NFD) becomes the composed character (NFC).
    expect(normalizeEmail('Rene\u0301@example.ch')).toBe('ren\u00e9@example.ch');
    expect(normalizeEmail(`${'a'.repeat(EMAIL_MAX_LENGTH - 12)}@example.com`)).toHaveLength(EMAIL_MAX_LENGTH);
  });

  it.each([
    ['no string', 42],
    ['empty', ''],
    ['no @', 'user.example.com'],
    ['two @', 'a@b@example.com'],
    ['no local part', '@example.com'],
    ['no dot in the domain', 'user@localhost'],
    ['an empty domain label', 'user@example..com'],
    ['white space inside', 'us er@example.com'],
    ['a control character', 'user\u0007@example.com'],
    ['too long', `${'a'.repeat(EMAIL_MAX_LENGTH - 11)}@example.com`],
  ])('refuses %s', (_name, value) => {
    expect(() => normalizeEmail(value)).toThrow(expect.objectContaining({ code: 'invalid-email' }));
  });
});

describe('deriveEmailLoginProof', () => {
  // Known answers of an independent implementation (argon2-cffi and an HKDF of the Python standard library), at the
  // floor of 64 MiB and 3 passes with the salt 0x01..0x10. Argon2id at 64 MiB takes tens of seconds in JavaScript, so
  // the reference's Argon2id output is injected after the inputs are checked, and the JavaScript Argon2id itself is
  // checked against the same reference with small parameters below.
  it.each([
    [
      'correct horse battery',
      '-6gQA1lvyIH-uOitGL5Y-Q4yK9azEg-xkv5TxCBcwEs',
      'D8rH7LR4MRVPF2T1mSbij026MEn4WAYImnjaXDydjQ4',
    ],
    // The password goes in as NFKC UTF-8, like the passphrase slot key.
    ['Pásswörd 10 chars', '7UC353inRbu7fiEcD7RMVrK5XXyN4Ptim640-MY62Tw', 'Vr_ueCOXaiRWDWnuFRLFbK02YwpfFbuhRL_QJzMkqjE'],
  ])('matches the known answer for %j', async (password, argonOutput, proof) => {
    const argon2id: Argon2idFunction = async (bytes, salt, params) => {
      expect(bytes).toEqual(utf8ToBytes(password.normalize('NFKC')));
      expect(salt).toEqual(base64UrlDecode(FLOOR_KDF.salt));
      expect(params).toEqual({ memoryKiB: 65536, iterations: 3, parallelism: 1, dkLen: 32 });
      return base64UrlDecode(argonOutput);
    };
    await expect(deriveEmailLoginProof({ password, kdf: FLOOR_KDF, argon2id })).resolves.toBe(proof);
  });

  it('runs the same Argon2id as the reference (the default nobleArgon2id, small parameters)', async () => {
    const output = await nobleArgon2id(utf8ToBytes('correct horse battery'), base64UrlDecode(FLOOR_KDF.salt), {
      memoryKiB: 256,
      iterations: 3,
      parallelism: 1,
      dkLen: 32,
    });
    expect(base64UrlEncode(output)).toBe('HrdhIK151EaNglfocyc8PmHu0y6eW5pD89CfQ5px9js');
  });

  it('is HKDF-SHA-256 with an empty salt and its own info over the Argon2id output', async () => {
    expect(EMAIL_LOGIN_PROOF_INFO).toBe('dfx-wallet-email-login-v1');
    const loginKey = Uint8Array.from({ length: 32 }, (_, index) => index);
    const seen: Uint8Array[] = [];
    const argon2id: Argon2idFunction = async (_password, _salt, params) => {
      expect(params).toEqual({ memoryKiB: 65536, iterations: 3, parallelism: 1, dkLen: 32 });
      seen.push(loginKey.slice());
      return loginKey;
    };
    const proof = await deriveEmailLoginProof({ password: PASSWORD, kdf: FLOOR_KDF, argon2id });
    expect(proof).toBe('hvglB6QJaZQkC_4uG6u7PoNYW7lHFQpgiCber6g1UA8');
    expect(base64UrlDecode(proof)).toHaveLength(32);
    // The Argon2id output is wiped once the proof is made.
    expect(seen).toHaveLength(1);
    expect(loginKey.every((byte) => byte === 0)).toBe(true);
  });

  it('refuses parameters below the floor or malformed before Argon2id runs', async () => {
    const argon = fastArgon();
    expect(
      await code(deriveEmailLoginProof({ password: PASSWORD, kdf: { ...FLOOR_KDF, iterations: 2 }, argon2id: argon })),
    ).toBe('kdf-too-weak');
    expect(
      await code(
        deriveEmailLoginProof({ password: PASSWORD, kdf: { ...FLOOR_KDF, memoryKiB: 1024 }, argon2id: argon }),
      ),
    ).toBe('kdf-too-weak');
    expect(
      await code(deriveEmailLoginProof({ password: PASSWORD, kdf: { ...FLOOR_KDF, salt: 'AQID' }, argon2id: argon })),
    ).toBe('kdf-too-weak');
    expect(
      await code(
        deriveEmailLoginProof({ password: PASSWORD, kdf: { ...FLOOR_KDF, name: 'scrypt' } as never, argon2id: argon }),
      ),
    ).toBe('invalid-kdf');
    expect(argon.outputs).toHaveLength(0);
  });

  it('refuses an empty password and an Argon2id that gives no 32-byte key', async () => {
    expect(await code(deriveEmailLoginProof({ password: '', kdf: FLOOR_KDF, argon2id: fastArgon() }))).toBe(
      'invalid-password',
    );
    const short: Argon2idFunction = async () => new Uint8Array(16);
    expect(await code(deriveEmailLoginProof({ password: PASSWORD, kdf: FLOOR_KDF, argon2id: short }))).toBe(
      'invalid-kdf',
    );
  });

  it('differs from the passphrase slot key: another salt gives another proof', async () => {
    const argon = fastArgon();
    const one = await deriveEmailLoginProof({ password: PASSWORD, kdf: FLOOR_KDF, argon2id: argon });
    const two = await deriveEmailLoginProof({
      password: PASSWORD,
      kdf: { ...FLOOR_KDF, salt: 'EA8ODQwLCgkIBwYFBAMCAQ' },
      argon2id: argon,
    });
    expect(one).not.toBe(two);
  });
});

describe('EmailPasswordWallet.register', () => {
  it('creates the account with a fresh login proof, then sets up the seed as a password wallet', async () => {
    const { server, email, paths, argon } = setup();
    const result = await email.register({ email: ' User@Example.com ', password: PASSWORD, walletName: ' Mine ' });

    expect(result).toMatchObject({ token: 'email-token', accountId: ACCOUNT });
    expect(result.keys).toBeInstanceOf(KeyRing);
    expect(result.wallet).toBeInstanceOf(PasswordWallet);
    expect(result.wallet.unlocked).toBe(true);
    expect(result.wallet.slotKey()).toMatchObject({ kind: 'passphrase', walletAccountId: ACCOUNT });
    expect(paths()).toEqual(['POST /v1/wallet/email/register', 'GET /v1/wallet/seed', 'POST /v1/wallet/seed']);

    const register = JSON.parse(server.requests[0].body as string);
    expect(Object.keys(register).sort()).toEqual(['confirmPublicKey', 'email', 'kdf', 'loginProof', 'walletName']);
    // The Ed25519 public key of the confirmation key, from the same Argon2id output as the proof.
    expect(base64UrlDecode(register.confirmPublicKey)).toHaveLength(32);
    expect(register.email).toBe(EMAIL);
    expect(register.walletName).toBe('Mine');
    expect(register.kdf).toEqual({ ...FLOOR_KDF, salt: expect.any(String) });
    expect(base64UrlDecode(register.kdf.salt)).toHaveLength(16);
    expect(base64UrlDecode(register.loginProof)).toHaveLength(32);
    expect(server.requests[0].headers.Authorization).toBeUndefined();
    expect(server.requests[2].headers.Authorization).toBe('Bearer email-token');

    // The proof and the slot have their own salts: the seed envelope is the password wallet's, unchanged.
    const slot = (server.walletSeed?.slots as { kind: string; kdf: PassphraseKdf }[])[0];
    expect(slot.kind).toBe('passphrase');
    expect(slot.kdf.salt).not.toBe(register.kdf.salt);
    expect(argon.outputs).toHaveLength(2);
    expect(register.loginProof).toBe(
      await deriveEmailLoginProof({ password: PASSWORD, kdf: register.kdf, argon2id: fastArgon() }),
    );

    // The same seed opens with the password after a lock.
    const words = result.keys.mnemonic();
    result.wallet.lock();
    await expect(result.wallet.unlock(PASSWORD)).resolves.toBeInstanceOf(KeyRing);
    expect((await result.wallet.keys()).mnemonic()).toBe(words);
  });

  it('sends no wallet name when none is given, and draws the salt from the given randomness', async () => {
    let fill = 0;
    let uuid = 0;
    const random = {
      bytes: (length: number) => new Uint8Array(length).fill(++fill),
      uuid: () => `00000000-0000-4000-8000-0000000000c${++uuid}`,
    };
    const { server, email } = setup({ random });
    await email.register({ email: EMAIL, password: PASSWORD });
    const register = JSON.parse(server.requests[0].body as string);
    expect(Object.keys(register).sort()).toEqual(['confirmPublicKey', 'email', 'kdf', 'loginProof']);
    expect(register.kdf).toEqual({ ...FLOOR_KDF, salt: 'AQEBAQEBAQEBAQEBAQEBAQ' });
  });

  it('pins the login proof to the floor defaults; deps.kdf applies to the passphrase slots only', async () => {
    // Any other stored value would make the prelogin tell an account from an unknown address (whose fake parameters
    // are the defaults).
    const { server, email } = setup({ kdf: { memoryKiB: 131072, iterations: 4 } });
    const result = await email.register({ email: EMAIL, password: PASSWORD });
    const floor = { name: 'argon2id', version: 19, memoryKiB: 65536, iterations: 3, parallelism: 1 };
    const register = JSON.parse(server.requests[0].body as string);
    expect(register.kdf).toEqual({ ...floor, salt: expect.any(String) });
    expect(base64UrlDecode(register.kdf.salt)).toHaveLength(16);
    const seedSlot = (server.walletSeed?.slots as { kdf: PassphraseKdf }[])[0];
    expect(seedSlot.kdf).toMatchObject({ memoryKiB: 131072, iterations: 4 });

    await email.changePassword({
      wallet: result.wallet,
      email: EMAIL,
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    const change = server.emailPasswordChange as { kdf: PassphraseKdf; slots: { slot: { kdf: PassphraseKdf } }[] };
    expect(change.kdf).toEqual({ ...floor, salt: expect.any(String) });
    expect(base64UrlDecode(change.kdf.salt)).toHaveLength(16);
    expect(change.kdf.salt).not.toBe(register.kdf.salt);
    expect(change.slots[0].slot.kdf).toMatchObject({ memoryKiB: 131072, iterations: 4 });
    await expect(email.login({ email: EMAIL, password: NEW_PASSWORD })).resolves.toMatchObject({
      token: 'email-token',
    });
  });

  it('refuses a weak password, an invalid address or wallet name before any request', async () => {
    const { server, email, argon } = setup();
    expect(await code(email.register({ email: EMAIL, password: 'short' }))).toBe('weak-password');
    expect(await code(email.register({ email: 'nope', password: PASSWORD }))).toBe('invalid-email');
    await expect(email.register({ email: EMAIL, password: PASSWORD, walletName: ' ' })).rejects.toBeInstanceOf(
      InvalidWalletNameError,
    );
    // wallet-api's rule (400 `WalletNameInvalid`): no character of category C, also no zero-width joiner or soft hyphen.
    for (const walletName of ['A\u200dB', 'Soft\u00adhyphen', 'Private\ue000']) {
      await expect(email.register({ email: EMAIL, password: PASSWORD, walletName })).rejects.toMatchObject({
        code: 'invalid-wallet-name',
      });
    }
    expect(server.requests).toHaveLength(0);
    expect(argon.outputs).toHaveLength(0);
  });

  it('lets EmailTaken, the rate limit and WalletFeatureDisabled stand and creates no seed', async () => {
    const { server, email } = setup();
    server.registrationRateLimited = true;
    await expect(email.register({ email: EMAIL, password: PASSWORD })).rejects.toMatchObject({
      statusCode: 429,
      code: 'RegistrationRateLimited',
      retryAfter: 60,
    });
    server.registrationRateLimited = false;
    await email.register({ email: EMAIL, password: PASSWORD });
    server.walletSeed = null;
    const taken = email.register({ email: EMAIL, password: NEW_PASSWORD });
    await expect(taken).rejects.toBeInstanceOf(ApiException);
    await expect(taken).rejects.toMatchObject({ statusCode: 409, code: 'EmailTaken' });

    server.disabled.add('email/');
    await expect(email.register({ email: 'other@example.com', password: PASSWORD })).rejects.toMatchObject({
      statusCode: 403,
      code: 'WalletFeatureDisabled',
    });
    expect(server.walletSeed).toBeNull();
  });

  it('signs the session out when the seed set-up fails, and a later login finishes it', async () => {
    const { server, email, paths } = setup();
    // The account was made, but the seed route refuses: the session ends and the error stands.
    server.disabled.add('seed');
    await expect(email.register({ email: EMAIL, password: PASSWORD })).rejects.toMatchObject({
      code: 'WalletFeatureDisabled',
    });
    expect(paths()).toEqual(['POST /v1/wallet/email/register', 'GET /v1/wallet/seed', 'POST /v1/wallet/logout']);
    expect(server.requests[2].headers.Authorization).toBe('Bearer email-token');

    server.disabled.clear();
    const login = await email.login({ email: EMAIL, password: PASSWORD });
    expect(login.wallet.unlocked).toBe(true);
    expect(server.walletSeed).not.toBeNull();
  });

  it('keeps the original error when the sign-out fails too', async () => {
    const { server, email } = setup();
    server.disabled.add('seed');
    server.disabled.add('logout');
    await expect(email.register({ email: EMAIL, password: PASSWORD })).rejects.toMatchObject({
      code: 'WalletFeatureDisabled',
    });
    expect(server.requests.map((request) => new URL(request.url).pathname).pop()).toBe('/v1/wallet/logout');
  });
});

describe('EmailPasswordWallet.login', () => {
  async function registered(deps: Partial<EmailPasswordWalletDeps> = {}) {
    const context = setup(deps);
    const first = await context.email.register({ email: EMAIL, password: PASSWORD });
    const words = first.keys.mnemonic();
    first.wallet.lock();
    context.server.requests.length = 0;
    return { ...context, words };
  }

  it('reads the parameters, proves the password, and opens the same seed', async () => {
    const { server, email, paths, words } = await registered();
    const result = await email.login({ email: 'USER@example.com', password: PASSWORD });

    expect(result).toMatchObject({ token: 'email-token', accountId: ACCOUNT });
    expect(result.keys.mnemonic()).toBe(words);
    expect(result.wallet.slotKey()).toMatchObject({ kind: 'passphrase' });
    expect(paths()).toEqual(['POST /v1/wallet/email/prelogin', 'POST /v1/wallet/email/login', 'GET /v1/wallet/seed']);
    expect(JSON.parse(server.requests[0].body as string)).toEqual({ email: EMAIL });
    const login = JSON.parse(server.requests[1].body as string);
    expect(Object.keys(login).sort()).toEqual(['confirmPublicKey', 'email', 'loginProof']);
    // The key of this password: the one register sent.
    expect(login.confirmPublicKey).toBe(server.emailAccounts.get(EMAIL)?.confirmPublicKey);
    expect(login.loginProof).toBe(server.emailAccounts.get(EMAIL)?.proof);
    expect(server.requests[0].headers.Authorization).toBeUndefined();
    expect(server.requests[1].headers.Authorization).toBeUndefined();
  });

  it('gives an account without a confirmation key its key at the login, and never replaces one', async () => {
    const { server, email } = await registered();
    const account = server.emailAccounts.get(EMAIL) as { confirmPublicKey?: string };
    const registeredKey = account.confirmPublicKey;
    // An account registered before the confirmation key: the login sends the key of this password.
    delete account.confirmPublicKey;
    await email.login({ email: EMAIL, password: PASSWORD });
    expect(account.confirmPublicKey).toBe(registeredKey);
    // An account that has a key keeps it, whatever a login sends.
    account.confirmPublicKey = 'kept';
    await email.login({ email: EMAIL, password: PASSWORD });
    expect(account.confirmPublicKey).toBe('kept');
  });

  it('fails a wrong password and an unknown address alike with EmailLoginFailed', async () => {
    const { server, email, paths } = await registered();
    const wrong = email.login({ email: EMAIL, password: NEW_PASSWORD });
    await expect(wrong).rejects.toBeInstanceOf(ApiException);
    await expect(wrong).rejects.toMatchObject({ statusCode: 401, code: 'EmailLoginFailed' });
    await expect(email.login({ email: 'unknown@example.com', password: PASSWORD })).rejects.toMatchObject({
      statusCode: 401,
      code: 'EmailLoginFailed',
    });
    // The unknown address got the fake parameters of the prelogin and a proof under them; no seed was read.
    expect(JSON.parse(server.requests[2].body as string)).toEqual({ email: 'unknown@example.com' });
    expect(paths()).not.toContain('GET /v1/wallet/seed');
  });

  it('lets the rate limit and a switched-off feature stand', async () => {
    const { server, email } = await registered();
    server.emailRateLimited = true;
    await expect(email.login({ email: EMAIL, password: PASSWORD })).rejects.toMatchObject({
      statusCode: 429,
      code: 'EmailLoginRateLimited',
      // The seconds to wait reach the app on the thrown error.
      retryAfter: 30,
    });
    server.emailRateLimited = false;
    server.disabled.add('email/');
    await expect(email.login({ email: EMAIL, password: PASSWORD })).rejects.toMatchObject({
      statusCode: 403,
      code: 'WalletFeatureDisabled',
    });
  });

  it('refuses weak prelogin parameters before Argon2id runs and sends no proof', async () => {
    const { server, email, argon, paths } = setup();
    server.unknownEmailKdf = { ...FLOOR_KDF, memoryKiB: 8 };
    expect(await code(email.login({ email: EMAIL, password: PASSWORD }))).toBe('kdf-too-weak');
    expect(argon.outputs).toHaveLength(0);
    expect(paths()).toEqual(['POST /v1/wallet/email/prelogin']);
  });

  it('refuses an empty password and an invalid address before any request', async () => {
    const { server, email } = setup();
    expect(await code(email.login({ email: EMAIL, password: '' }))).toBe('invalid-password');
    expect(await code(email.login({ email: EMAIL, password: undefined as unknown as string }))).toBe(
      'invalid-password',
    );
    expect(await code(email.login({ email: 'x', password: PASSWORD }))).toBe('invalid-email');
    expect(server.requests).toHaveLength(0);
  });

  it('signs the session out when the seed does not open, and the error stands', async () => {
    const { server, email, paths } = await registered();
    server.seedProtection = 'prf';
    expect(await code(email.login({ email: EMAIL, password: PASSWORD }))).toBe('seed-protection-mismatch');
    expect(paths().pop()).toBe('POST /v1/wallet/logout');
  });
});

describe('EmailPasswordWallet.changePassword', () => {
  async function signedIn(deps: Partial<EmailPasswordWalletDeps> = {}) {
    const context = setup(deps);
    const result = await context.email.register({ email: EMAIL, password: PASSWORD });
    context.server.requests.length = 0;
    return { ...context, result };
  }

  it('re-wraps every passphrase slot and replaces the login proof with the current proof as step-up', async () => {
    const { server, email, paths, result } = await signedIn();
    const imports = new ImportedWallets(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: result.token, walletAccountId: ACCOUNT, slotKey: result.wallet.slotKey() },
    );
    await imports.add({
      mnemonic: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
      name: 'Old wallet',
    });
    const management = new WalletManagement(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: result.token, walletAccountId: ACCOUNT, slotKey: result.wallet.slotKey() },
    );
    await management.addPrivateKey({ wif: WIF, name: 'Paper key' });
    const oldProof = server.emailAccounts.get(EMAIL)?.proof;
    server.requests.length = 0;

    await email.changePassword({
      wallet: result.wallet,
      email: EMAIL,
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });

    expect(paths()).toEqual([
      'GET /v1/wallet/seed',
      'GET /v1/wallet/imported-seeds',
      'GET /v1/wallet/config',
      'GET /v1/wallet/wallets',
      'POST /v1/wallet/email/prelogin',
      'POST /v1/wallet/email/password',
    ]);
    const change = server.emailPasswordChange as Record<string, unknown>;
    expect(Object.keys(change).sort()).toEqual(['kdf', 'loginProof', 'newConfirmPublicKey', 'newLoginProof', 'slots']);
    expect(change.loginProof).toBe(oldProof);
    expect(change.newLoginProof).not.toBe(oldProof);
    expect(change.slots).toHaveLength(3);
    expect(server.requests.pop()?.headers.Authorization).toBe('Bearer email-token');
    expect(result.wallet.slotKey()?.kdf).toEqual((change.slots as { slot: { kdf: unknown } }[])[0].slot.kdf);

    // The new password signs in and opens the seed; the old one is refused.
    await expect(email.login({ email: EMAIL, password: PASSWORD })).rejects.toMatchObject({ code: 'EmailLoginFailed' });
    const again = await email.login({ email: EMAIL, password: NEW_PASSWORD });
    expect(again.keys.mnemonic()).toBe(result.keys.mnemonic());
  });

  it('fails a wrong current password before anything is sent', async () => {
    const { server, email, paths, result } = await signedIn();
    expect(
      await code(
        email.changePassword({
          wallet: result.wallet,
          email: EMAIL,
          currentPassword: 'wrong password 9',
          newPassword: NEW_PASSWORD,
        }),
      ),
    ).toBe('slot-auth-failed');
    expect(paths()).not.toContain('POST /v1/wallet/email/prelogin');
    expect(server.emailPasswordChange).toBeUndefined();
  });

  it('refuses a weak new password and an invalid address before any request', async () => {
    const { server, email, result } = await signedIn();
    const input = { wallet: result.wallet, email: EMAIL, currentPassword: PASSWORD, newPassword: NEW_PASSWORD };
    expect(await code(email.changePassword({ ...input, newPassword: 'short' }))).toBe('weak-password');
    expect(await code(email.changePassword({ ...input, email: 'x' }))).toBe('invalid-email');
    expect(server.requests).toHaveLength(0);
  });

  it('lets PassphraseSlotsMismatch stand and keeps the old password', async () => {
    const { server, email, result } = await signedIn();
    // A private key wallet-api holds under a passphrase slot that the device does not read (management off).
    server.features = { walletManagement: false };
    server.wallets.push({
      id: 'w-key',
      kind: 'private-key',
      secret: { payload: {}, slots: [{ kind: 'passphrase', id: 's' }] },
    });
    await expect(
      email.changePassword({
        wallet: result.wallet,
        email: EMAIL,
        currentPassword: PASSWORD,
        newPassword: NEW_PASSWORD,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PassphraseSlotsMismatch' });
    server.wallets.length = 0;
    await expect(email.login({ email: EMAIL, password: PASSWORD })).resolves.toMatchObject({ token: 'email-token' });
  });

  it('lets EmailLoginFailed stand when wallet-api does not take the current proof', async () => {
    const { server, email, result } = await signedIn();
    (server.emailAccounts.get(EMAIL) as { proof: string }).proof = 'changed-elsewhere';
    await expect(
      email.changePassword({
        wallet: result.wallet,
        email: EMAIL,
        currentPassword: PASSWORD,
        newPassword: NEW_PASSWORD,
      }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'EmailLoginFailed' });
  });

  it('ends with wallet-locked and sends nothing when the wallet is locked while the proofs are derived', async () => {
    const held: { wallet?: PasswordWallet } = {};
    let lockAt = Infinity;
    const argon = fastArgon((count) => {
      if (count === lockAt) held.wallet?.lock();
    });
    const server = new FakeWalletServer();
    const email = new EmailPasswordWallet({ api: server.api, bitcoinNetwork: 'testnet4', argon2id: argon });
    const { wallet } = await email.register({ email: EMAIL, password: PASSWORD });
    held.wallet = wallet;
    // Derivations of the change: the new slot key, the current slot key, the current proof, then the new proof, whose
    // derivation the lock interrupts.
    lockAt = argon.outputs.length + 4;
    expect(
      await code(email.changePassword({ wallet, email: EMAIL, currentPassword: PASSWORD, newPassword: NEW_PASSWORD })),
    ).toBe('wallet-locked');
    expect(server.emailPasswordChange).toBeUndefined();
  });
});
