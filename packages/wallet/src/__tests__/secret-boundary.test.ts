import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
import { HDKey } from '@scure/bip32';
import { createBase58check } from '@scure/base';
import {
  Argon2idFunction,
  EmailPasswordWallet,
  ImportedWallets,
  PasswordWallet,
  WalletManagement,
  deriveSlotKey,
} from '../index';
import { BITCOIN_BIP32_VERSIONS } from '../derivation/bitcoin-keys';
import { confirmPrivateKey } from '../email-wallet/email-keys';
import { base64UrlEncode, bytesToHex, concatBytes, utf8ToBytes } from '../util/bytes';
import { FakeWalletServer, RecordedRequest } from './helpers/fake-wallet-server';

// The security boundary of the new device flows (password wallet, e-mail and password accounts, imported seeds under a
// password, private keys, watch-only keys): no request the package builds carries a password, a key derived from it, the words of a seed, a
// private key in any spelling, or a private extended key. Every request goes through the real DfxHttpClient and
// WalletApi and is checked as it would go out: URL, headers and body. The body is also checked for the field names
// wallet-api's plaintext guards refuse and for secret-shaped texts.

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const PASSWORD = 'first password 1';
const NEW_PASSWORD = 'second password 2';
const IMPORT_WORDS = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const IMPORT_PASSPHRASE = 'import passphrase';
const SECOND_IMPORT_WORDS = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above';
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

/**
 * The field names wallet-api's plaintext guards refuse: the exact names of the wallet routes (wallet-api#93,
 * `SECRET_FIELD_NAMES`, compared in lower case and letters only), and the names the seed routes (wallet-api#92) also
 * find inside a longer name. The text shapes below are this test's own, stricter in places than the guards.
 */
const SECRET_FIELD_NAMES = new Set([
  'mnemonic',
  'seed',
  'seedphrase',
  'recoveryphrase',
  'words',
  'entropy',
  'privatekey',
  'privkey',
  'secretkey',
  'masterkey',
  'wif',
  'xprv',
  'tprv',
  'extendedprivatekey',
  'password',
  'passphrase',
  'pin',
  'prf',
  'prfoutput',
  'datakey',
  'kek',
  'secret',
]);
const SECRET_FIELD_PARTS = /mnemonic|seed|privatekey|secretkey|wif|xprv|password|passphrase|datakey|prfoutput/;
const SECRET_FIELD = {
  test: (key: string) => {
    const name = key.toLowerCase().replace(/[^a-z]/g, '');
    return SECRET_FIELD_NAMES.has(name) || SECRET_FIELD_PARTS.test(name);
  },
};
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
    // The recognising import: a seed through WalletManagement, a descriptor and the candidates of a bare key.
    await management.addSeed({ mnemonic: SECOND_IMPORT_WORDS, passphrase: IMPORT_PASSPHRASE, name: 'Second wallet' });
    const node = ACCOUNT_NODE.publicExtendedKey;
    await management.addDescriptor(`wpkh(${node}/<0;1>/*)`);
    await management.xpubCandidates(node);
    await expect(management.addDescriptor(`wpkh(${ACCOUNT_NODE.privateExtendedKey}/<0;1>/*)`)).rejects.toMatchObject({
      code: 'plaintext-secret-refused',
    });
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
    const words = walletWords.split(' ');
    for (const paste of [
      [walletWords],
      [words.join(', ')],
      [words.map((word, index) => `${index + 1}.${word}`).join(' ')],
      words,
      [`label ${walletWords.toUpperCase()} end`],
      [`2${WIF}x`],
      [`wpkh(${ACCOUNT_NODE.privateExtendedKey}/0/*)`],
      [bytesToHex(PRIVATE_KEY)],
      ['的一是在不了有和人这中大'],
    ]) {
      await expect(management.addAddresses(paste)).rejects.toMatchObject({ code: 'plaintext-secret-refused' });
    }
    await expect(management.addExtendedKey(ACCOUNT_NODE.privateExtendedKey)).rejects.toMatchObject({
      code: 'extended-private-key',
    });

    await wallet.changePassword({
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
      // An assertion the app serialised itself, PRF results included: they must not reach the request.
      assert: async () => ({
        id: 'credential',
        response: { signature: 'c2ln' },
        clientExtensionResults: { prf: { results: { first: base64UrlEncode(prfCopy) } }, credProps: { rk: true } },
      }),
    });
    const passwordChange = server.requests.find((request) => request.url.endsWith('/v1/wallet/seed/password'));
    expect(JSON.parse(passwordChange?.body as string).response).toEqual({
      id: 'credential',
      response: { signature: 'c2ln' },
      clientExtensionResults: { credProps: { rk: true } },
    });
    await management.revealPrivateKey(server.wallets[0].id as string).catch(() => undefined);
    await imports.list();

    const secrets: (string | Uint8Array)[] = [
      PASSWORD,
      NEW_PASSWORD,
      walletWords,
      IMPORT_WORDS,
      SECOND_IMPORT_WORDS,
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
      const path = new URL(request.url).pathname;
      expect(path.startsWith('/v1/wallet/')).toBe(true);
      // The public `GET config` of the password change (wallet-api's features) carries no token; every other call does.
      const headers = path === '/v1/wallet/config' ? ['Content-Type'] : ['Authorization', 'Content-Type'];
      expect(Object.keys(request.headers).sort()).toEqual(headers);
      expect(guardFindings(request.body ? JSON.parse(request.body) : undefined)).toEqual([]);
    }
  });

  it('sends no password, Argon2id output, key or seed word in the e-mail flows; the public ones carry no token', async () => {
    const server = new FakeWalletServer();
    const argon = recordingArgon();
    const email = new EmailPasswordWallet({ api: server.api, bitcoinNetwork: 'testnet4', argon2id: argon });

    // Register, sign out of memory, sign in again, use the password key, change the password, sign in with the new one.
    const registered = await email.register({ email: 'User@Example.com', password: PASSWORD, walletName: 'Mine' });
    const walletWords = registered.keys.mnemonic();
    registered.wallet.lock();
    const signedIn = await email.login({ email: 'user@example.com', password: PASSWORD });
    const imports = new ImportedWallets(
      { api: server.api, blockchain: 'BitcoinTestnet4', bitcoinNetwork: 'testnet4' },
      { token: signedIn.token, walletAccountId: signedIn.accountId, slotKey: signedIn.wallet.slotKey() },
    );
    await imports.add({ mnemonic: IMPORT_WORDS, passphrase: IMPORT_PASSPHRASE, name: 'Old wallet' });
    await email.changePassword({
      wallet: signedIn.wallet,
      email: 'user@example.com',
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    await expect(email.login({ email: 'user@example.com', password: PASSWORD })).rejects.toMatchObject({
      code: 'EmailLoginFailed',
    });
    const again = await email.login({ email: 'user@example.com', password: NEW_PASSWORD });
    expect(again.keys.mnemonic()).toBe(walletWords);

    // A payment confirmation: the password signs the one-time challenge of confirm/begin. The signed submit is checked
    // as BitcoinSend would send it.
    server.confirmTxid = 'ab'.repeat(32);
    const payment = { blockchain: 'BitcoinRegtest' as const, prepareId: 'p-1', txid: 'ab'.repeat(32) };
    const gate = email.transactionConfirmer({
      wallet: again.wallet,
      token: again.token,
      email: 'user@example.com',
      askPassword: async () => NEW_PASSWORD,
    });
    const confirmation = await gate(payment);
    server.requests.push({
      url: 'https://api.example/v1/wallet/bitcoin/BitcoinRegtest/submit',
      method: 'POST',
      headers: { Authorization: `Bearer ${again.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prepareId: 'p-1', transactionHex: '00', confirmation }),
    });

    // Every Argon2id output also gives a confirmation seed and private key: none of them may go out either.
    const confirmSecrets = argon.keys.flatMap((key) => {
      const seed = hkdf(sha256, key, new Uint8Array(0), utf8ToBytes('dfx-wallet-email-confirm-v1'), 32);
      return [seed, confirmPrivateKey(seed)];
    });
    const secrets: (string | Uint8Array)[] = [
      PASSWORD,
      NEW_PASSWORD,
      walletWords,
      IMPORT_WORDS,
      IMPORT_PASSPHRASE,
      ...argon.keys,
      ...confirmSecrets,
    ];
    // Proofs (register, login, change: current and new) and slot keys (seed, unlock, re-wrap) all ran Argon2id.
    expect(argon.keys.length).toBeGreaterThanOrEqual(10);
    expect(leaks(server.requests, secrets)).toEqual([]);
    const publicRoutes = new Set([
      '/v1/wallet/config',
      '/v1/wallet/email/prelogin',
      '/v1/wallet/email/register',
      '/v1/wallet/email/login',
    ]);
    const paths = server.requests.map((request) => new URL(request.url).pathname);
    expect(paths).toEqual(
      expect.arrayContaining([
        ...publicRoutes,
        '/v1/wallet/email/password',
        '/v1/wallet/bitcoin/BitcoinRegtest/prepare/p-1/confirm/begin',
      ]),
    );
    for (const request of server.requests) {
      const path = new URL(request.url).pathname;
      expect(path.startsWith('/v1/wallet/')).toBe(true);
      const headers = publicRoutes.has(path) ? ['Content-Type'] : ['Authorization', 'Content-Type'];
      expect(Object.keys(request.headers).sort()).toEqual(headers);
      expect(guardFindings(request.body ? JSON.parse(request.body) : undefined)).toEqual([]);
    }
    // What the e-mail routes carry: the address, the public parameters, the proofs and the re-wrapped slots.
    for (const request of server.requests.filter((entry) => entry.url.includes('/v1/wallet/email/'))) {
      const keys = Object.keys(JSON.parse(request.body as string)).sort();
      expect([
        ['email'],
        ['confirmKey', 'email', 'kdf', 'loginProof', 'walletName'],
        ['confirmKey', 'email', 'loginProof'],
        ['confirmKey', 'kdf', 'loginProof', 'newLoginProof', 'slots'],
      ]).toContainEqual(keys);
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
    expect(guardFindings({ phrase: IMPORT_WORDS, key: bytesToHex(PRIVATE_KEY) })).toHaveLength(2);
    expect(guardFindings({ key: ACCOUNT_NODE.privateExtendedKey })).toHaveLength(1);
    expect(
      guardFindings({ PIN: '1', prf_output: 'x', masterKey: 'x', seedProtection: 'password', publicKey: '02' }),
    ).toEqual([
      'body.PIN: secret field name',
      'body.prf_output: secret field name',
      'body.masterKey: secret field name',
      'body.seedProtection: secret field name',
    ]);
  });
});
