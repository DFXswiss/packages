import { sha256 } from '@noble/hashes/sha2';
import {
  ENCRYPTED_SECRET_PRF_LABEL,
  EncryptedSecretContext,
  EncryptedSecretRandom,
  EncryptedSecretUnreadableError,
  EncryptedSlot,
  SlotKey,
  addSlot,
  decryptSecret,
  deriveSlotKey,
  encryptSecret,
  prfInputEncryptedSecretV1,
} from '../encrypted-secret/encrypted-secret';
import { prfInputV1 } from '../derivation/v1';
import { base64UrlDecode, base64UrlEncode, bytesToHex, utf8ToBytes } from '../util/bytes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const OTHER_ACCOUNT = '00000000-0000-4000-8000-0000000000a2';
const SECRET = '00000000-0000-4000-8000-0000000000b1';
const context: EncryptedSecretContext = { purpose: 'imported-seed', walletAccountId: ACCOUNT, secretId: SECRET };

/** Counting randomness: every call gives the next fill byte, uuids are numbered. */
function fixedRandom(): EncryptedSecretRandom {
  let fill = 0;
  let uuid = 0;
  return {
    bytes: (length) => new Uint8Array(length).fill(++fill),
    uuid: () => `00000000-0000-4000-8000-0000000000c${++uuid}`,
  };
}

const prf = (fill: number) => new Uint8Array(32).fill(fill);
const slotKey = (fill: number, credentialId = 'Y3JlZA', walletAccountId = ACCOUNT) =>
  deriveSlotKey({ prfOutput: prf(fill), walletAccountId, credentialId });

async function unreadable(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof EncryptedSecretUnreadableError) return error.reason;
    throw error;
  }
  throw new Error('expected an unreadable secret');
}

describe('encrypted secret format (M-03 part B)', () => {
  it('uses its own PRF input, not the one of the passkey wallet', () => {
    expect(prfInputEncryptedSecretV1()).toEqual(sha256(utf8ToBytes(ENCRYPTED_SECRET_PRF_LABEL)));
    expect(bytesToHex(prfInputEncryptedSecretV1())).not.toBe(bytesToHex(prfInputV1()));
  });

  it('derives a non-extractable slot key and wipes the PRF output', async () => {
    const output = prf(7);
    const key = await deriveSlotKey({ prfOutput: output, walletAccountId: ACCOUNT, credentialId: 'Y3JlZA' });
    expect(output).toEqual(new Uint8Array(32));
    expect(key).toMatchObject({ kind: 'passkey-prf', walletAccountId: ACCOUNT, credentialId: 'Y3JlZA' });
    expect(key.key.extractable).toBe(false);
    await expect(globalThis.crypto.subtle.exportKey('raw', key.key)).rejects.toThrow();
  });

  it.each([
    [
      'a short PRF output',
      { prfOutput: new Uint8Array(31), walletAccountId: ACCOUNT, credentialId: 'c' },
      'invalid-prf-output',
    ],
    [
      'no bytes',
      { prfOutput: 'x' as unknown as Uint8Array, walletAccountId: ACCOUNT, credentialId: 'c' },
      'invalid-prf-output',
    ],
    [
      'a separator in the account',
      { prfOutput: prf(1), walletAccountId: 'a|b', credentialId: 'c' },
      'invalid-encrypted-secret',
    ],
    [
      'an empty credential',
      { prfOutput: prf(1), walletAccountId: ACCOUNT, credentialId: '' },
      'invalid-encrypted-secret',
    ],
  ])('refuses %s', async (_name, input, code) => {
    await expect(deriveSlotKey(input)).rejects.toMatchObject({ code });
  });

  it('encrypts and decrypts, and gives the same bytes for the same inputs (known answer)', async () => {
    const key = await slotKey(9);
    const plaintext = utf8ToBytes('{"words":"secret"}');
    const first = await encryptSecret({ context, plaintext, slotKeys: [key], random: fixedRandom() });
    const second = await encryptSecret({ context, plaintext, slotKeys: [key], random: fixedRandom() });
    expect(second).toEqual(first);
    // The stored format is frozen: these bytes (also computed independently from the documented HKDF salt and info,
    // AES-256-GCM and AAD strings) must never change, or every stored import becomes unreadable.
    expect(first.payload).toEqual({
      v: 1,
      alg: 'A256GCM',
      nonce: base64UrlEncode(new Uint8Array(12).fill(2)),
      ciphertext: 'fPS-Jjgzst_p7s-tP9WnxoDI3QtN2vO_xdCtpwxBsIxHEg',
    });
    expect(first.slots).toEqual([
      {
        v: 1,
        id: '00000000-0000-4000-8000-0000000000c1',
        kind: 'passkey-prf',
        credentialId: 'Y3JlZA',
        nonce: base64UrlEncode(new Uint8Array(12).fill(3)),
        wrappedKey: 'aJkMnqY_CIEeeR4nKw9SJnqlYB3bFdIejDP3NPpF7sDBNX1L2Jvwx3ed1xydKnmy',
      },
    ]);
    expect(base64UrlDecode(first.slots[0].wrappedKey)).toHaveLength(48);
    expect(base64UrlDecode(first.payload.ciphertext)).toHaveLength(plaintext.length + 16);
    await expect(decryptSecret({ context, ...first, slotKey: key })).resolves.toEqual(plaintext);
  });

  describe('refuses every change', () => {
    let key: SlotKey;
    let sealed: Awaited<ReturnType<typeof encryptSecret>>;

    beforeAll(async () => {
      key = await slotKey(9);
      sealed = await encryptSecret({ context, plaintext: utf8ToBytes('secret words'), slotKeys: [key] });
    });

    const flip = (text: string) => {
      const bytes = base64UrlDecode(text);
      bytes[0] ^= 1;
      return base64UrlEncode(bytes);
    };

    it('of the ciphertext or its nonce', async () => {
      const payloads = [
        { ...sealed.payload, ciphertext: flip(sealed.payload.ciphertext) },
        { ...sealed.payload, nonce: flip(sealed.payload.nonce) },
      ];
      for (const payload of payloads) {
        expect(await unreadable(decryptSecret({ context, payload, slots: sealed.slots, slotKey: key }))).toBe(
          'payload-auth-failed',
        );
      }
    });

    it('of the wrapped key, its nonce, or the slot id', async () => {
      const slots: EncryptedSlot[][] = [
        [{ ...sealed.slots[0], wrappedKey: flip(sealed.slots[0].wrappedKey) }],
        [{ ...sealed.slots[0], nonce: flip(sealed.slots[0].nonce) }],
        [{ ...sealed.slots[0], id: '00000000-0000-4000-8000-0000000000ff' }],
      ];
      for (const entry of slots) {
        expect(await unreadable(decryptSecret({ context, payload: sealed.payload, slots: entry, slotKey: key }))).toBe(
          'slot-auth-failed',
        );
      }
    });

    it('as another secret of the same account (replay under another id)', async () => {
      const moved = { ...context, secretId: '00000000-0000-4000-8000-0000000000b2' };
      expect(await unreadable(decryptSecret({ context: moved, ...sealed, slotKey: key }))).toBe('slot-auth-failed');
    });

    it('as a secret of another account (replay of its ciphertext)', async () => {
      const other = await slotKey(9, 'Y3JlZA', OTHER_ACCOUNT);
      const moved = { ...context, walletAccountId: OTHER_ACCOUNT };
      expect(await unreadable(decryptSecret({ context: moved, ...sealed, slotKey: other }))).toBe('slot-auth-failed');
      // The key of this account does not open it under the other account's context either.
      expect(await unreadable(decryptSecret({ context: moved, ...sealed, slotKey: key }))).toBe('no-slot');
    });

    it('with the wrong key or without a slot of this passkey', async () => {
      const wrong = await slotKey(10);
      expect(await unreadable(decryptSecret({ context, ...sealed, slotKey: wrong }))).toBe('slot-auth-failed');
      const otherPasskey = await slotKey(9, 'b3RoZXI');
      expect(await unreadable(decryptSecret({ context, ...sealed, slotKey: otherPasskey }))).toBe('no-slot');
    });

    it('of the version, the algorithm, or a field', async () => {
      const version = { ...sealed.payload, v: 2 } as unknown as typeof sealed.payload;
      expect(await unreadable(decryptSecret({ context, payload: version, slots: sealed.slots, slotKey: key }))).toBe(
        'unsupported-version',
      );
      const alg = { ...sealed.payload, alg: 'XC20P' } as unknown as typeof sealed.payload;
      expect(await unreadable(decryptSecret({ context, payload: alg, slots: sealed.slots, slotKey: key }))).toBe(
        'unsupported-version',
      );
      expect(
        await unreadable(decryptSecret({ context, payload: undefined as never, slots: sealed.slots, slotKey: key })),
      ).toBe('unsupported-version');
      const slotVersion = [{ ...sealed.slots[0], v: 2 }] as unknown as EncryptedSlot[];
      expect(
        await unreadable(decryptSecret({ context, payload: sealed.payload, slots: slotVersion, slotKey: key })),
      ).toBe('unsupported-version');
      const shortNonce = [{ ...sealed.slots[0], nonce: 'AAAA' }];
      expect(
        await unreadable(decryptSecret({ context, payload: sealed.payload, slots: shortNonce, slotKey: key })),
      ).toBe('malformed');
      const notText = [{ ...sealed.slots[0], wrappedKey: 7 as unknown as string }];
      expect(await unreadable(decryptSecret({ context, payload: sealed.payload, slots: notText, slotKey: key }))).toBe(
        'malformed',
      );
    });
  });

  it('refuses a wrapped key of another length before opening it', async () => {
    const key = await slotKey(9);
    const random = fixedRandom();
    // The format wraps exactly 32 bytes (48 with the tag); a validly sealed 33-byte key is refused by its length.
    const short = await encryptSecret({ context, plaintext: new Uint8Array(1), slotKeys: [key], random });
    const nonce = base64UrlDecode(short.slots[0].nonce);
    const aad = utf8ToBytes(
      `dfx.swiss/encrypted-secret|v1|slot|imported-seed|${ACCOUNT}|${SECRET}|${short.slots[0].id}|passkey-prf|Y3JlZA`,
    );
    const forged = new Uint8Array(
      await globalThis.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: aad },
        key.key,
        new Uint8Array(32 - 0 + 1),
      ),
    );
    const slots = [{ ...short.slots[0], wrappedKey: base64UrlEncode(forged) }];
    expect(forged).toHaveLength(49);
    expect(await unreadable(decryptSecret({ context, payload: short.payload, slots, slotKey: key }))).toBe('malformed');
  });

  it('adds a slot for another passkey of the account without touching the payload', async () => {
    const key = await slotKey(9);
    const sealed = await encryptSecret({ context, plaintext: utf8ToBytes('words'), slotKeys: [key] });
    const second = await slotKey(11, 'c2Vjb25k');
    const slot = await addSlot({ context, slots: sealed.slots, slotKey: key, newKey: second });
    expect(slot).toMatchObject({ kind: 'passkey-prf', credentialId: 'c2Vjb25k' });
    const slots = [...sealed.slots, slot];
    await expect(decryptSecret({ context, payload: sealed.payload, slots, slotKey: second })).resolves.toEqual(
      utf8ToBytes('words'),
    );
    expect(await unreadable(addSlot({ context, slots: sealed.slots, slotKey: second, newKey: key }))).toBe('no-slot');
  });

  it('refuses slot counts outside 1 to 10, a secret too large, and a key of another account', async () => {
    const key = await slotKey(9);
    await expect(encryptSecret({ context, plaintext: new Uint8Array(1), slotKeys: [] })).rejects.toMatchObject({
      code: 'invalid-encrypted-secret',
    });
    await expect(
      encryptSecret({ context, plaintext: new Uint8Array(1), slotKeys: Array(11).fill(key) }),
    ).rejects.toMatchObject({ code: 'invalid-encrypted-secret' });
    await expect(encryptSecret({ context, plaintext: new Uint8Array(4081), slotKeys: [key] })).rejects.toMatchObject({
      code: 'invalid-encrypted-secret',
    });
    const foreign = await slotKey(9, 'Y3JlZA', OTHER_ACCOUNT);
    await expect(encryptSecret({ context, plaintext: new Uint8Array(1), slotKeys: [foreign] })).rejects.toMatchObject({
      code: 'invalid-encrypted-secret',
    });
    await expect(
      encryptSecret({ context: { ...context, secretId: 'a|b' }, plaintext: new Uint8Array(1), slotKeys: [key] }),
    ).rejects.toMatchObject({ code: 'invalid-encrypted-secret' });
  });

  it('wipes the copies of PRF output, data key, and plaintext it hands to WebCrypto', async () => {
    const subtle = globalThis.crypto.subtle;
    const handed: Uint8Array[] = [];
    const importKey = jest.spyOn(subtle, 'importKey').mockImplementation(((
      format: string,
      data: Uint8Array,
      ...rest: unknown[]
    ) => {
      handed.push(data);
      return (SubtleCrypto.prototype.importKey as (...args: unknown[]) => Promise<CryptoKey>).call(
        subtle,
        format,
        data,
        ...rest,
      );
    }) as never);
    const encrypt = jest.spyOn(subtle, 'encrypt').mockImplementation(((
      algorithm: unknown,
      key: CryptoKey,
      data: Uint8Array,
    ) => {
      handed.push(data);
      return (SubtleCrypto.prototype.encrypt as (...args: unknown[]) => Promise<ArrayBuffer>).call(
        subtle,
        algorithm,
        key,
        data,
      );
    }) as never);
    try {
      const key = await slotKey(9);
      await encryptSecret({ context, plaintext: utf8ToBytes('secret words'), slotKeys: [key] });
      expect(handed.length).toBeGreaterThanOrEqual(4);
      for (const bytes of handed) expect(bytes.every((byte) => byte === 0)).toBe(true);
    } finally {
      importKey.mockRestore();
      encrypt.mockRestore();
    }
  });

  it('tries every slot of the passkey, so a bogus first slot cannot hide the valid one', async () => {
    const key = await slotKey(9);
    const sealed = await encryptSecret({ context, plaintext: utf8ToBytes('words'), slotKeys: [key] });
    const bogus = {
      ...sealed.slots[0],
      id: '00000000-0000-4000-8000-0000000000ee',
      wrappedKey: sealed.slots[0].wrappedKey,
    };
    await expect(
      decryptSecret({ context, payload: sealed.payload, slots: [bogus, ...sealed.slots], slotKey: key }),
    ).resolves.toEqual(utf8ToBytes('words'));
    const separator = { ...sealed.slots[0], id: 'a|b' };
    expect(
      await unreadable(decryptSecret({ context, payload: sealed.payload, slots: [separator], slotKey: key })),
    ).toBe('malformed');
    expect(
      await unreadable(decryptSecret({ context, payload: sealed.payload, slots: 'x' as never, slotKey: key })),
    ).toBe('no-slot');
  });

  it('says so when WebCrypto is missing', async () => {
    const crypto = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', {
      value: { getRandomValues: crypto.getRandomValues.bind(crypto) },
      configurable: true,
    });
    try {
      await expect(
        deriveSlotKey({ prfOutput: prf(1), walletAccountId: ACCOUNT, credentialId: 'c' }),
      ).rejects.toMatchObject({
        code: 'webcrypto-unavailable',
      });
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: crypto, configurable: true });
    }
  });

  it('never puts key material or plaintext into its error messages', async () => {
    const error = new EncryptedSecretUnreadableError('payload-auth-failed');
    expect(error.message).toBe('The encrypted secret cannot be opened: payload-auth-failed');
    expect(error.code).toBe('encrypted-secret-unreadable');
  });
});
