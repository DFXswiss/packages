// The default Argon2id of the password key (`nobleArgon2id`), with the library replaced: real Argon2id at 64 MiB takes
// about half a minute inside Jest's sandbox. `passphrase.test.ts` checks the library against the reference
// implementation; this file checks what the default path passes to it.
const mockArgon2idAsync = jest.fn(async () => new Uint8Array(32).fill(7));
jest.mock('@noble/hashes/argon2', () => ({
  ...jest.requireActual('@noble/hashes/argon2'),
  argon2idAsync: (...args: unknown[]) => (mockArgon2idAsync as (...rest: unknown[]) => unknown)(...args),
}));

import { derivePassphraseKey } from '../index';
import { base64UrlEncode, utf8ToBytes } from '../util/bytes';

describe('the default Argon2id of the password key', () => {
  it('runs Argon2id version 0x13 with the stored parameters, one lane and 32 bytes', async () => {
    const salt = new Uint8Array(16).fill(5);
    const kdf = {
      name: 'argon2id' as const,
      version: 19 as const,
      memoryKiB: 131072,
      iterations: 4,
      parallelism: 1 as const,
      salt: base64UrlEncode(salt),
    };
    const key = await derivePassphraseKey({ password: 'a long password', kdf, walletAccountId: 'acc' });
    expect(mockArgon2idAsync).toHaveBeenCalledTimes(1);
    expect(mockArgon2idAsync).toHaveBeenCalledWith(expect.any(Uint8Array), salt, {
      t: 4,
      m: 131072,
      p: 1,
      dkLen: 32,
      version: 0x13,
    });
    // The password bytes were passed and wiped afterwards.
    const [password] = mockArgon2idAsync.mock.calls[0] as unknown as [Uint8Array];
    expect(password).toHaveLength(utf8ToBytes('a long password').length);
    expect(password).toEqual(new Uint8Array(password.length));
    expect(key.key.extractable).toBe(false);
  });
});
