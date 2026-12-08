import { sha256 } from '@noble/hashes/sha2';
import { HDKey } from '@scure/bip32';
import { createBase58check } from '@scure/base';
import { Argon2idFunction, ImportedWallets, PasswordWallet, WalletManagement, deriveSlotKey } from '../index';
import { BITCOIN_BIP32_VERSIONS } from '../derivation/bitcoin-keys';
import { base64UrlEncode, bytesToHex, concatBytes } from '../util/bytes';
import { FakeWalletServer, RecordedRequest } from './helpers/fake-wallet-server';

// The security boundary of the new device flows (password wallet, imported seeds under a password, private keys,
// watch-only keys): no request the package builds carries a password, a key derived from it, the words of a seed, a
// private key in any spelling, or a private extended key. Every request goes through the real DfxHttpClient and
// WalletApi and is checked as it would go out: URL, headers and body. The body is also checked against the plaintext
// guard of wallet-api (secret-like field names and secret-shaped texts), which would refuse it.

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const PASSWORD = 'first password 1';
const NEW_PASSWORD = 'second password 2';
const IMPORT_WORDS = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const IMPORT_PASSPHRASE = 'import passphrase';
const PRIVATE_KEY = new Uint8Array(32).fill(0x33);
const WIF = createBase58check(sha256).encode(concatBytes(new Uint8Array([0xef]), PRIVATE_KEY, new Uint8Array([1])));
const ACCOUNT_NODE = HDKey.fromMasterSeed(new Uint8Array(32).fill(4), BITCOIN_BIP32_VERSIONS.testnet4).derive(
  "m/84'/1'/0'",
);

/** Argon2id stand-in that keeps every derived key, to look for it in the requests. */
function recordingArgon(): Argon2idFunction & { keys: Uint8Array[] } {
  const fn = (async (password: Uint8Array, salt: Uint8Array) => {
    const output = sha256(concatBytes(password, new Uint8Array([0]), salt));
    fn.keys.push(output.slice());
    return output;
  }) as Argon2idFunction & { keys: Uint8Array[] };
  fn.keys = [];
  return fn;
}

/** The secret spellings to look for: as given, in hex, base64url and base64, and runs of three seed words. */
function spellings(secrets: (string | Uint8Array)[]): string[] {
  const out: string[] = [];
  for (const secret of secrets) {
    if (typeof secret === 'string') {
      out.push(secret);
      const words = secret.split(' ');
      if (words.length >= 12) for (let i = 0; i + 3 <= words.length; i++) out.push(words.slice(i, i + 3).join(' '));
    } else {
      out.push(bytesToHex(secret), base64UrlEncode(secret), Buffer.from(secret).toString('base64'));
    }
  }
  return out;
}

/** Field names and text shapes wallet-api's plaintext guard refuses (README "Password wallet" and "Wallets"). */
const SECRET_FIELD = /mnemonic|seed|privatekey|wif|xprv|password|passphrase|datakey/i;
const SECRET_TEXT = [
  /^(0x)?[0-9a-f]{64}$/i,
  /(^|\s)(\p{L}+\s+){11,}\p{L}+(\s|$)/u,
  /[xtyzuv]prv[1-9A-HJ-NP-Za-km-z]{100,}/,
  /(^|[^1-9A-HJ-NP-Za-km-z])[5KLc9][1-9A-HJ-NP-Za-km-z]{50,51}($|[^1-9A-HJ-NP-Za-km-z])/,
];

function guardFindings(value: unknown, path = 'body'): string[] {
  if (typeof value === 'string') return SECRET_TEXT.some((shape) => shape.test(value)) ? [`${path}: ${value}`] : [];
  if (Array.isArray(value)) return value.flatMap((entry, index) => guardFindings(entry, `${path}[${index}]`));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, entry]) => [
      ...(SECRET_FIELD.test(key) ? [`${path}.${key}: secret field name`] : []),
      ...guardFindings(entry, `${path}.${key}`),
    ]);
  }
  return [];
}

function leaks(requests: RecordedRequest[], secrets: (string | Uint8Array)[]): string[] {
  const needles = spellings(secrets);
  return requests.flatMap((request) => {
    const text = `${request.method} ${request.url} ${JSON.stringify(request.headers)} ${request.body ?? ''}`;
    return needles
      .filter((needle) => text.includes(needle))
      .map((needle) => `${request.method} ${request.url}: ${needle}`);
  });
}

describe('secret boundary of the device flows', () => {
  it('sends no password, derived key, seed word, private key or private extended key in any request', async () => {
    const server = new FakeWalletServer();
    const argon = recordingArgon();
    const wallet = new PasswordWallet(
      { api: server.api, bitcoinNetwork: 'testnet4', argon2id: argon },
      { token: 'wallet-token', walletAccountId: ACCOUNT },
    );

    // Password wallet: set up, lock, unlock, change the password.
    const ring = await wallet.create(PASSWORD);
    const walletWords = ring.mnemonic();
    wallet.lock();
    await wallet.unlock(PASSWORD);

    // An imported seed (with a BIP-39 passphrase) under the password key.
    const imports = new ImportedWallets(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: 'wallet-token', walletAccountId: ACCOUNT, slotKey: wallet.slotKey() },
    );
    await imports.add({ mnemonic: IMPORT_WORDS, passphrase: IMPORT_PASSPHRASE, name: 'Old wallet' });

    // Wallet management: a private key under the password key, a passkey slot key, and watch-only keys.
    const management = new WalletManagement(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: 'wallet-token', walletAccountId: ACCOUNT, slotKey: wallet.slotKey() },
    );
    await management.addPrivateKey({ wif: WIF, name: 'Paper key' });
    const prfOutput = new Uint8Array(32).fill(6);
    const prfCopy = prfOutput.slice();
    const withPasskey = new WalletManagement(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      {
        token: 'wallet-token',
        walletAccountId: ACCOUNT,
        slotKey: await deriveSlotKey({ prfOutput, walletAccountId: ACCOUNT, credentialId: 'Y3JlZA' }),
      },
    );
    await withPasskey.addPrivateKey({ wif: WIF, name: 'Paper key 2' });
    await management.addExtendedKey(ACCOUNT_NODE.publicExtendedKey);
    await management.addAddresses(['tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx']);

    // Mistakes the device refuses before anything is sent.
    await expect(management.addAddresses([WIF])).rejects.toMatchObject({ code: 'plaintext-secret-refused' });
    await expect(management.addAddresses([walletWords])).rejects.toMatchObject({ code: 'plaintext-secret-refused' });
    await expect(management.addExtendedKey(ACCOUNT_NODE.privateExtendedKey)).rejects.toMatchObject({
      code: 'extended-private-key',
    });

    await wallet.changePassword({
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
      assert: async () => ({ id: 'credential', response: { signature: 'c2ln' } }),
    });
    await management.revealPrivateKey(server.wallets[0].id as string).catch(() => undefined);
    await imports.list();

    const secrets: (string | Uint8Array)[] = [
      PASSWORD,
      NEW_PASSWORD,
      walletWords,
      IMPORT_WORDS,
      IMPORT_PASSPHRASE,
      WIF,
      PRIVATE_KEY,
      ACCOUNT_NODE.privateExtendedKey,
      ACCOUNT_NODE.privateKey as Uint8Array,
      prfCopy,
      ...argon.keys,
    ];
    expect(argon.keys.length).toBeGreaterThanOrEqual(4);
    expect(server.requests.length).toBeGreaterThanOrEqual(15);
    expect(leaks(server.requests, secrets)).toEqual([]);
    for (const request of server.requests) {
      expect(new URL(request.url).pathname.startsWith('/v1/wallet/')).toBe(true);
      expect(Object.keys(request.headers).sort()).toEqual(['Authorization', 'Content-Type']);
      expect(guardFindings(request.body ? JSON.parse(request.body) : undefined)).toEqual([]);
    }
  });

  it('finds a planted secret, so the scan itself works', () => {
    const planted: RecordedRequest = {
      url: 'https://api.example/v1/wallet/seed',
      method: 'POST',
      headers: {},
      body: JSON.stringify({ payload: { ciphertext: `x${bytesToHex(PRIVATE_KEY)}` }, newPassword: 'x', note: WIF }),
    };
    expect(leaks([planted], [PRIVATE_KEY, WIF])).toHaveLength(2);
    expect(leaks([{ ...planted, body: IMPORT_WORDS.split(' ').slice(4, 8).join(' ') }], [IMPORT_WORDS])).not.toEqual(
      [],
    );
    expect(guardFindings(JSON.parse(planted.body as string))).toEqual([
      'body.newPassword: secret field name',
      `body.note: ${WIF}`,
    ]);
    expect(guardFindings({ words: IMPORT_WORDS, key: bytesToHex(PRIVATE_KEY) })).toHaveLength(2);
    expect(guardFindings({ key: ACCOUNT_NODE.privateExtendedKey })).toHaveLength(1);
  });
});
