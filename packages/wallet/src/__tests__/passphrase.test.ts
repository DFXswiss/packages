import { sha256 } from '@noble/hashes/sha2';
import { argon2id } from '@noble/hashes/argon2';
import type { EncryptedSecretRandom } from '../encrypted-secret/encrypted-secret';
import {
  Argon2idFunction,
  EncryptedSecretContext,
  EncryptedSecretUnreadableError,
  PASSPHRASE_KDF_DEFAULTS,
  PASSPHRASE_KDF_LIMITS,
  PASSPHRASE_KDF_NEW_SLOT_MAX_MEMORY_KIB,
  PASSWORD_MIN_LENGTH,
  PassphraseKdf,
  addEncryptedSecretSlot,
  checkNewPassphraseKdf,
  checkNewPassword,
  checkPassphraseKdf,
  decryptPayload,
  decryptSecret,
  derivePassphraseKey,
  deriveSlotKey,
  encryptSecret,
  newPassphraseKdf,
  nobleArgon2id,
  openDataKey,
  passphraseKdfText,
  slotRequest,
} from '../index';
import { base64UrlDecode, base64UrlEncode, bytesToHex, concatBytes, utf8ToBytes } from '../util/bytes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const SECRET = '00000000-0000-4000-8000-0000000000b1';
const context: EncryptedSecretContext = { purpose: 'wallet-seed', walletAccountId: ACCOUNT, secretId: SECRET };
const SALT = base64UrlEncode(new Uint8Array(16).fill(5));
const KDF: PassphraseKdf = {
  name: 'argon2id',
  version: 19,
  memoryKiB: 65536,
  iterations: 3,
  parallelism: 1,
  salt: SALT,
};

/** A fast stand-in for Argon2id that keeps its inputs apart; it records what it returns. */
function fastArgon(): Argon2idFunction & { outputs: Uint8Array[]; calls: unknown[] } {
  const outputs: Uint8Array[] = [];
  const calls: unknown[] = [];
  const fn = (async (password: Uint8Array, salt: Uint8Array, params: unknown) => {
    calls.push(params);
    const output = sha256(concatBytes(password, new Uint8Array([0]), salt, utf8ToBytes(JSON.stringify(params))));
    outputs.push(output.slice());
    return output;
  }) as Argon2idFunction & { outputs: Uint8Array[]; calls: unknown[] };
  fn.outputs = outputs;
  fn.calls = calls;
  return fn;
}

function fixedRandom(): EncryptedSecretRandom {
  let fill = 0;
  let uuid = 0;
  return {
    bytes: (length) => new Uint8Array(length).fill(++fill),
    uuid: () => `00000000-0000-4000-8000-0000000000c${++uuid}`,
  };
}

async function unreadable(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof EncryptedSecretUnreadableError) return error.reason;
    throw error;
  }
  throw new Error('expected an unreadable secret');
}

describe('Argon2id of the password wallet', () => {
  // Argon2id at the floor (64 MiB, 3 passes) takes over a second in Node and about half a minute inside Jest's sandbox,
  // so the known answers use small memory; `passphrase-default.test.ts` checks the parameters the default path passes.
  it('gives the result of the reference implementation of Argon2id version 19', async () => {
    // phc-winner-argon2 (through argon2-cffi): password "password", salt "somesalt", t=2, m=256 KiB, p=1.
    const output = await nobleArgon2id(utf8ToBytes('password'), utf8ToBytes('somesalt'), {
      memoryKiB: 256,
      iterations: 2,
      parallelism: 1,
      dkLen: 32,
    });
    expect(bytesToHex(output)).toBe('9dfeb910e80bad0311fee20f9c0e2b12c17987b4cac90c2ef54d5b3021c68bfe');
  });

  it('derives a non-extractable key equal to the Argon2id output of the password', async () => {
    let raw: Uint8Array | undefined;
    const small: Argon2idFunction = async (password, salt) => {
      raw = argon2id(password, salt, { t: 3, m: 256, p: 1, dkLen: 32 });
      return raw.slice();
    };
    const key = await derivePassphraseKey({
      password: 'correct horse battery',
      kdf: KDF,
      walletAccountId: ACCOUNT,
      argon2id: small,
    });
    expect(key).toMatchObject({ kind: 'passphrase', walletAccountId: ACCOUNT, kdf: KDF });
    expect(key.key.extractable).toBe(false);
    expect([...key.key.usages].sort()).toEqual(['decrypt', 'encrypt']);
    await expect(globalThis.crypto.subtle.exportKey('raw', key.key)).rejects.toThrow();

    const reference = await globalThis.crypto.subtle.importKey('raw', raw as Uint8Array, 'AES-GCM', false, ['encrypt']);
    const iv = new Uint8Array(12);
    const sealed = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, reference, utf8ToBytes('x'));
    const opened = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key.key, sealed);
    expect(new Uint8Array(opened)).toEqual(utf8ToBytes('x'));
  });

  it('passes the parameters to the injected Argon2id and wipes its output and the password bytes', async () => {
    const argon = fastArgon();
    let seen: Uint8Array | undefined;
    const spy: Argon2idFunction = async (password, salt, params) => {
      seen = password;
      return argon(password, salt, params);
    };
    const returned: Uint8Array[] = [];
    const wrapped: Argon2idFunction = async (...args) => {
      const output = await spy(...args);
      returned.push(output);
      return output;
    };
    await derivePassphraseKey({ password: 'pässwörd-1234', kdf: KDF, walletAccountId: ACCOUNT, argon2id: wrapped });
    expect(argon.calls).toEqual([{ memoryKiB: 65536, iterations: 3, parallelism: 1, dkLen: 32 }]);
    expect(seen).toEqual(new Uint8Array(seen?.length));
    expect(returned[0]).toEqual(new Uint8Array(32));
  });

  it('normalizes the password to NFKC, so composed and decomposed input give the same key', async () => {
    const argon = fastArgon();
    await derivePassphraseKey({ password: 'café-password', kdf: KDF, walletAccountId: ACCOUNT, argon2id: argon });
    await derivePassphraseKey({ password: 'café-password', kdf: KDF, walletAccountId: ACCOUNT, argon2id: argon });
    expect(bytesToHex(argon.outputs[0])).toBe(bytesToHex(argon.outputs[1]));
  });

  it.each([
    ['an empty password', { password: '' }, 'invalid-password'],
    ['no password', { password: undefined as unknown as string }, 'invalid-password'],
    ['no account', { walletAccountId: '' }, 'invalid-encrypted-secret'],
    ['weak parameters', { kdf: { ...KDF, iterations: 2 } }, 'kdf-too-weak'],
  ])('refuses %s before deriving', async (_name, change, code) => {
    const argon = fastArgon();
    await expect(
      derivePassphraseKey({
        password: 'a long password',
        kdf: KDF,
        walletAccountId: ACCOUNT,
        argon2id: argon,
        ...change,
      }),
    ).rejects.toMatchObject({ code });
    expect(argon.calls).toEqual([]);
  });

  it.each([
    ['31 bytes', async () => new Uint8Array(31)],
    ['no bytes', async () => [1, 2, 3] as unknown as Uint8Array],
  ])('refuses an Argon2id that gives %s', async (_name, fn) => {
    await expect(
      derivePassphraseKey({ password: 'a long password', kdf: KDF, walletAccountId: ACCOUNT, argon2id: fn }),
    ).rejects.toMatchObject({ code: 'invalid-kdf' });
  });

  it('checks a new password for its length after normalization', () => {
    expect(PASSWORD_MIN_LENGTH).toBe(10);
    expect(() => checkNewPassword('123456789')).toThrow(expect.objectContaining({ code: 'weak-password' }));
    expect(() => checkNewPassword(1 as unknown as string)).toThrow(expect.objectContaining({ code: 'weak-password' }));
    expect(() => checkNewPassword('1234567890')).not.toThrow();
  });

  it('makes new parameters with the defaults and a fresh salt', () => {
    expect(PASSPHRASE_KDF_DEFAULTS).toEqual({ memoryKiB: 65536, iterations: 3, saltBytes: 16 });
    const kdf = newPassphraseKdf();
    expect(kdf).toMatchObject({ name: 'argon2id', version: 19, memoryKiB: 65536, iterations: 3, parallelism: 1 });
    expect(base64UrlDecode(kdf.salt)).toHaveLength(16);
    expect(newPassphraseKdf().salt).not.toBe(kdf.salt);
    expect(newPassphraseKdf({ memoryKiB: 131072, iterations: 4, random: (n) => new Uint8Array(n).fill(9) })).toEqual({
      ...KDF,
      memoryKiB: 131072,
      iterations: 4,
      salt: base64UrlEncode(new Uint8Array(16).fill(9)),
    });
    expect(() => newPassphraseKdf({ memoryKiB: 1024 })).toThrow(expect.objectContaining({ code: 'kdf-too-weak' }));
  });

  it('makes no new parameters above 256 MiB', () => {
    expect(PASSPHRASE_KDF_NEW_SLOT_MAX_MEMORY_KIB).toBe(262144);
    expect(newPassphraseKdf({ memoryKiB: 262144 })).toMatchObject({ memoryKiB: 262144 });
    expect(() => newPassphraseKdf({ memoryKiB: 262145 })).toThrow(expect.objectContaining({ code: 'invalid-kdf' }));
    expect(() => newPassphraseKdf({ memoryKiB: 1048576 })).toThrow(expect.objectContaining({ code: 'invalid-kdf' }));
  });
});

describe('Argon2id parameters of a new slot', () => {
  it('takes up to 256 MiB, while a stored slot may have up to 1 GiB', () => {
    expect(checkNewPassphraseKdf({ ...KDF, memoryKiB: 262144 })).toEqual({ ...KDF, memoryKiB: 262144 });
    expect(() => checkNewPassphraseKdf({ ...KDF, memoryKiB: 262145 })).toThrow(
      expect.objectContaining({ code: 'invalid-kdf' }),
    );
    expect(checkPassphraseKdf({ ...KDF, memoryKiB: 1048576 })).toEqual({ ...KDF, memoryKiB: 1048576 });
  });

  it('checks everything else as for a stored slot', () => {
    expect(() => checkNewPassphraseKdf({ ...KDF, memoryKiB: 65535 })).toThrow(
      expect.objectContaining({ code: 'kdf-too-weak' }),
    );
    expect(() => checkNewPassphraseKdf({ ...KDF, parallelism: 2 })).toThrow(
      expect.objectContaining({ code: 'invalid-kdf' }),
    );
  });
});

describe('Argon2id parameters', () => {
  it('returns exactly the fields of wallet-api in its order, whatever order they came in', () => {
    const reordered = { salt: SALT, parallelism: 1, iterations: 3, memoryKiB: 65536, version: 19, name: 'argon2id' };
    expect(Object.keys(checkPassphraseKdf(reordered))).toEqual([
      'name',
      'version',
      'memoryKiB',
      'iterations',
      'parallelism',
      'salt',
    ]);
    expect(passphraseKdfText(reordered as PassphraseKdf)).toBe(
      `{"name":"argon2id","version":19,"memoryKiB":65536,"iterations":3,"parallelism":1,"salt":"${SALT}"}`,
    );
    expect(PASSPHRASE_KDF_LIMITS).toEqual({
      minMemoryKiB: 65536,
      maxMemoryKiB: 1048576,
      minIterations: 3,
      maxIterations: 64,
      minSaltBytes: 16,
      maxSaltBytes: 64,
    });
  });

  it.each([
    ['memory below 64 MiB', { memoryKiB: 65535 }],
    ['two passes', { iterations: 2 }],
    ['a 15-byte salt', { salt: base64UrlEncode(new Uint8Array(15)) }],
  ])('refuses %s as too weak', (_name, change) => {
    expect(() => checkPassphraseKdf({ ...KDF, ...change })).toThrow(expect.objectContaining({ code: 'kdf-too-weak' }));
  });

  it.each([
    ['null', null],
    ['a string', 'argon2id'],
    ['another name', { ...KDF, name: 'argon2i' }],
    ['another version', { ...KDF, version: 16 }],
    ['two lanes', { ...KDF, parallelism: 2 }],
    ['an extra field', { ...KDF, keyLength: 32 }],
    ['a missing field', { name: 'argon2id', version: 19, memoryKiB: 65536, iterations: 3, parallelism: 1 }],
    ['a fractional memory', { ...KDF, memoryKiB: 65536.5 }],
    ['a text of passes', { ...KDF, iterations: '3' }],
    ['a salt that is no text', { ...KDF, salt: 5 }],
    ['a salt that is no base64url', { ...KDF, salt: '***' }],
    ['a padded salt', { ...KDF, salt: `${base64UrlEncode(new Uint8Array(16))}==` }],
    ['more than 1 GiB', { ...KDF, memoryKiB: 1048577 }],
    ['65 passes', { ...KDF, iterations: 65 }],
    ['a 65-byte salt', { ...KDF, salt: base64UrlEncode(new Uint8Array(65)) }],
  ])('refuses %s', (_name, value) => {
    expect(() => checkPassphraseKdf(value)).toThrow(expect.objectContaining({ code: 'invalid-kdf' }));
  });
});

describe('passphrase slots of the encrypted secret format', () => {
  const plaintext = utf8ToBytes('{"t":"wallet-seed"}');
  const key = (password = 'a long password', kdf = KDF, walletAccountId = ACCOUNT) =>
    derivePassphraseKey({ password, kdf, walletAccountId, argon2id: fastArgon() });

  it('wraps the data key under the password key and opens it again', async () => {
    const slotKey = await key();
    const { payload, slots } = await encryptSecret({ context, plaintext, slotKeys: [slotKey], random: fixedRandom() });
    expect(slots).toEqual([
      {
        v: 1,
        id: '00000000-0000-4000-8000-0000000000c1',
        kind: 'passphrase',
        credentialId: null,
        kdf: KDF,
        nonce: expect.any(String),
        wrappedKey: expect.any(String),
      },
    ]);
    expect(base64UrlDecode(slots[0].wrappedKey)).toHaveLength(48);
    await expect(decryptSecret({ context, payload, slots, slotKey: await key() })).resolves.toEqual(plaintext);
  });

  it('binds the kind and the exact parameters into the associated data of the slot', async () => {
    // Known answer: the wrapped key opens with the password key under exactly this associated data.
    const argon = fastArgon();
    const slotKey = await derivePassphraseKey({
      password: 'a long password',
      kdf: KDF,
      walletAccountId: ACCOUNT,
      argon2id: argon,
    });
    const { slots } = await encryptSecret({ context, plaintext, slotKeys: [slotKey], random: fixedRandom() });
    const aad = [
      'dfx.swiss/encrypted-secret',
      'v1',
      'slot',
      'wallet-seed',
      ACCOUNT,
      SECRET,
      slots[0].id,
      'passphrase',
      `{"name":"argon2id","version":19,"memoryKiB":65536,"iterations":3,"parallelism":1,"salt":"${SALT}"}`,
    ].join('|');
    const kek = await globalThis.crypto.subtle.importKey('raw', argon.outputs[0], 'AES-GCM', false, ['decrypt']);
    const dataKey = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64UrlDecode(slots[0].nonce), additionalData: utf8ToBytes(aad) },
      kek,
      base64UrlDecode(slots[0].wrappedKey),
    );
    expect(new Uint8Array(dataKey)).toHaveLength(32);
  });

  it('opens nothing with a wrong password, other parameters, another purpose or account', async () => {
    const { payload, slots } = await encryptSecret({ context, plaintext, slotKeys: [await key()] });
    expect(await unreadable(decryptSecret({ context, payload, slots, slotKey: await key('another password') }))).toBe(
      'slot-auth-failed',
    );
    const stronger = { ...KDF, iterations: 4 };
    expect(await unreadable(decryptSecret({ context, payload, slots, slotKey: await key(undefined, stronger) }))).toBe(
      'no-slot',
    );
    // The stored parameters were changed: the slot no longer matches the key (and its associated data would not).
    const tampered = [{ ...slots[0], kdf: stronger }];
    expect(await unreadable(decryptSecret({ context, payload, slots: tampered, slotKey: await key() }))).toBe(
      'no-slot',
    );
    // An empty entry in front of the slot is skipped.
    const withHole = [undefined as unknown as (typeof slots)[0], ...slots];
    await expect(decryptSecret({ context, payload, slots: withHole, slotKey: await key() })).resolves.toEqual(
      plaintext,
    );
    const broken = [{ ...slots[0], kdf: { ...KDF, name: 'scrypt' } as unknown as PassphraseKdf }];
    expect(await unreadable(decryptSecret({ context, payload, slots: broken, slotKey: await key() }))).toBe('no-slot');
    const imported = { ...context, purpose: 'imported-seed' as const };
    expect(await unreadable(decryptSecret({ context: imported, payload, slots, slotKey: await key() }))).toBe(
      'slot-auth-failed',
    );
    const other = '00000000-0000-4000-8000-0000000000a2';
    expect(
      await unreadable(decryptSecret({ context, payload, slots, slotKey: await key(undefined, undefined, other) })),
    ).toBe('no-slot');
  });

  it('refuses two passphrase slots in one secret', async () => {
    await expect(
      encryptSecret({ context, plaintext, slotKeys: [await key(), await key('other password')] }),
    ).rejects.toMatchObject({
      code: 'invalid-encrypted-secret',
    });
  });

  it('re-wraps the same data key from a passkey slot to a passphrase slot and between passwords', async () => {
    const passkey = await deriveSlotKey({
      prfOutput: new Uint8Array(32).fill(3),
      walletAccountId: ACCOUNT,
      credentialId: 'Y3JlZA',
    });
    const { payload, slots } = await encryptSecret({ context, plaintext, slotKeys: [passkey] });
    const first = await addEncryptedSecretSlot({ context, slots, slotKey: passkey, newKey: await key() });
    expect(first).toMatchObject({ kind: 'passphrase', credentialId: null, kdf: KDF });
    const newKdf = { ...KDF, salt: base64UrlEncode(new Uint8Array(16).fill(8)) };
    const second = await addEncryptedSecretSlot({
      context,
      slots: [first],
      slotKey: await key(),
      newKey: await key('the new password', newKdf),
    });
    await expect(
      decryptSecret({ context, payload, slots: [second], slotKey: await key('the new password', newKdf) }),
    ).resolves.toEqual(plaintext);
  });

  it('wraps no new slot with parameters above 256 MiB', async () => {
    const heavy = { ...KDF, memoryKiB: 524288 };
    const heavyKey = await key(undefined, heavy);
    await expect(encryptSecret({ context, plaintext, slotKeys: [heavyKey] })).rejects.toMatchObject({
      code: 'invalid-kdf',
    });
    const passkey = await deriveSlotKey({
      prfOutput: new Uint8Array(32).fill(3),
      walletAccountId: ACCOUNT,
      credentialId: 'Y3JlZA',
    });
    const { slots } = await encryptSecret({ context, plaintext, slotKeys: [passkey] });
    await expect(addEncryptedSecretSlot({ context, slots, slotKey: passkey, newKey: heavyKey })).rejects.toMatchObject({
      code: 'invalid-kdf',
    });
    const ceiling = await key(undefined, { ...KDF, memoryKiB: 262144 });
    await expect(addEncryptedSecretSlot({ context, slots, slotKey: passkey, newKey: ceiling })).resolves.toMatchObject({
      kind: 'passphrase',
      kdf: { memoryKiB: 262144 },
    });
  });

  it('still opens a stored slot of up to 1 GiB and moves it to new parameters', async () => {
    // A slot that wallet-api accepted before the ceiling of new slots fell to 256 MiB, sealed here by hand.
    const passkey = await deriveSlotKey({
      prfOutput: new Uint8Array(32).fill(3),
      walletAccountId: ACCOUNT,
      credentialId: 'Y3JlZA',
    });
    // fixedRandom: the data key is 32 bytes of 1.
    const { payload } = await encryptSecret({ context, plaintext, slotKeys: [passkey], random: fixedRandom() });
    const oldKdf = { ...KDF, memoryKiB: 1048576 };
    const oldKey = await key(undefined, oldKdf);
    const slotId = '00000000-0000-4000-8000-0000000000d1';
    const nonce = new Uint8Array(12).fill(7);
    const aad = [
      'dfx.swiss/encrypted-secret',
      'v1',
      'slot',
      'wallet-seed',
      ACCOUNT,
      SECRET,
      slotId,
      'passphrase',
      passphraseKdfText(oldKdf),
    ].join('|');
    const wrapped = await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: utf8ToBytes(aad) },
      oldKey.key,
      new Uint8Array(32).fill(1),
    );
    const stored = {
      v: 1 as const,
      id: slotId,
      kind: 'passphrase' as const,
      credentialId: null,
      kdf: oldKdf,
      nonce: base64UrlEncode(nonce),
      wrappedKey: base64UrlEncode(new Uint8Array(wrapped)),
    };
    await expect(decryptSecret({ context, payload, slots: [stored], slotKey: oldKey })).resolves.toEqual(plaintext);
    // Until the password changes, no further secret (an import) can be wrapped under the stored parameters.
    const imported = {
      ...context,
      purpose: 'imported-seed' as const,
      secretId: '00000000-0000-4000-8000-0000000000b2',
    };
    await expect(encryptSecret({ context: imported, plaintext, slotKeys: [oldKey] })).rejects.toMatchObject({
      code: 'invalid-kdf',
    });
    // A password change re-wraps the same data key under the parameters of a new slot.
    const moved = await addEncryptedSecretSlot({
      context,
      slots: [stored],
      slotKey: oldKey,
      newKey: await key('the new password'),
    });
    expect(moved.kdf).toEqual(KDF);
    await expect(
      decryptSecret({ context, payload, slots: [moved], slotKey: await key('the new password') }),
    ).resolves.toEqual(plaintext);
    // With the new password the import works again.
    await expect(
      encryptSecret({ context: imported, plaintext, slotKeys: [await key('the new password')] }),
    ).resolves.toMatchObject({ slots: [{ kind: 'passphrase', kdf: KDF }] });
  });

  it('builds no wallet-api request for a slot above 256 MiB', async () => {
    const { slots } = await encryptSecret({ context, plaintext, slotKeys: [await key()] });
    expect(slotRequest(slots[0])).toMatchObject({ kind: 'passphrase', kdf: KDF });
    expect(() => slotRequest({ ...slots[0], kdf: { ...KDF, memoryKiB: 262145 } })).toThrow(
      expect.objectContaining({ code: 'invalid-kdf' }),
    );
  });

  it('holds the unlocked data key only as a non-extractable key', async () => {
    const slotKey = await key();
    const { payload, slots } = await encryptSecret({ context, plaintext, slotKeys: [slotKey] });
    const dataKey = await openDataKey({ context, slots, slotKey });
    expect(dataKey.extractable).toBe(false);
    await expect(globalThis.crypto.subtle.exportKey('raw', dataKey)).rejects.toThrow();
    await expect(decryptPayload({ context, payload, dataKey })).resolves.toEqual(plaintext);
    expect(await unreadable(decryptPayload({ context, payload: { ...payload, v: 2 as 1 }, dataKey }))).toBe(
      'unsupported-version',
    );
    expect(await unreadable(decryptPayload({ context: { ...context, secretId: 'other' }, payload, dataKey }))).toBe(
      'payload-auth-failed',
    );
  });

  it('turns a stored slot into the request shape of wallet-api', async () => {
    const passkey = await deriveSlotKey({
      prfOutput: new Uint8Array(32).fill(3),
      walletAccountId: ACCOUNT,
      credentialId: 'Y3JlZA',
    });
    const { slots } = await encryptSecret({ context, plaintext, slotKeys: [passkey, await key()] });
    expect(slotRequest(slots[0])).toEqual({
      v: 1,
      id: slots[0].id,
      kind: 'passkey-prf',
      credentialId: 'Y3JlZA',
      nonce: slots[0].nonce,
      wrappedKey: slots[0].wrappedKey,
    });
    expect(slotRequest(slots[1])).toEqual({
      v: 1,
      id: slots[1].id,
      kind: 'passphrase',
      kdf: KDF,
      nonce: slots[1].nonce,
      wrappedKey: slots[1].wrappedKey,
    });
    expect('credentialId' in slotRequest(slots[1])).toBe(false);
  });
});
