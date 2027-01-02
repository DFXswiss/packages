import type { WalletApi } from '@dfx.swiss/core';
import { sha256 } from '@noble/hashes/sha2';
import {
  Argon2idFunction,
  CeremonyCredentials,
  CeremonyWindow,
  deriveSlotKey,
  EmailPasswordWallet,
  EvmIntent,
  ImportedWallets,
  KeyRing,
  parseWif,
  PasskeyCeremonies,
  PasswordWallet,
  PreparedEvmTransaction,
  SecretSlotKey,
  signEvmTransaction,
  WalletApiAuth,
} from '../index';
import { concatBytes, hexToBytes } from '../util/bytes';
import derivation from './fixtures/derivation-v1.json';
import fixture from './fixtures/evm-transactions.json';
import { FakeWalletServer } from './helpers/fake-wallet-server';

// Every wallet kind whose seed is a KeyRing signs the same transaction to the same bytes: the PRF passkey wallet, the
// password wallet, the e-mail account, and an imported seed under either slot key. All of them hold the seed of vector
// 0 of derivation-v1.json here, so the expected bytes are those of ethers and viem.

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const PASSWORD = 'first password 1';
const SEED = derivation.vectors[0];
const VECTORS = fixture.vectors.filter((vector) => vector.mnemonic === 0);

const argon2id: Argon2idFunction = async (password, salt) => sha256(concatBytes(password, new Uint8Array([0]), salt));

/** Randomness whose only 16-byte draws with `entropy` first give the seed of vector 0; everything else is counted up. */
function seedRandom() {
  let count = 0;
  return {
    bytes: (length: number) => (length === 16 ? hexToBytes(SEED.entropy) : new Uint8Array(length).fill(++count)),
    uuid: () => `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`,
  };
}

function expectSigns(keys: KeyRing): void {
  expect(VECTORS.length).toBeGreaterThan(3);
  for (const { intent, prepared, rawTransaction, hash } of VECTORS) {
    const request = {
      intent: intent as unknown as EvmIntent,
      prepared: prepared as unknown as PreparedEvmTransaction,
    };
    expect(signEvmTransaction(keys, request)).toEqual({ rawTransaction, hash, from: intent.from });
  }
}

async function passkeySession(): Promise<KeyRing> {
  const assertion = {
    id: 'credential',
    rawId: new Uint8Array([9]).buffer,
    type: 'public-key',
    response: {
      clientDataJSON: new Uint8Array([1]).buffer,
      authenticatorData: new Uint8Array(37).buffer,
      signature: new Uint8Array([3]).buffer,
      userHandle: new Uint8Array(32).buffer,
    },
    getClientExtensionResults: () => ({ prf: { results: { first: hexToBytes(SEED.prfOutput) } } }),
  } as unknown as PublicKeyCredential;
  const credentials: CeremonyCredentials = { create: async () => null, get: async () => assertion };
  const win = {
    location: { hostname: 'stg-app.dfx.swiss' },
    navigator: { userAgent: 'TestBrowser/1.0', userActivation: { isActive: true } },
    PublicKeyCredential: {},
  } as unknown as CeremonyWindow;
  const api = {
    config: async () => ({ families: { bitcoin: true, spark: false, evm: true } }),
    authenticateBegin: async () => ({ challenge: 'B'.repeat(64), rpId: 'stg-app.dfx.swiss', challengeId: 'c' }),
    authenticateFinish: async () => ({ token: 'token', accountId: ACCOUNT }),
    walletSeed: async () => ({ seedProtection: 'prf', walletSeed: null }),
    addresses: async () => [],
    upsertAddress: async (address: unknown) => address,
  } as unknown as WalletApi;
  const ceremonies = new PasskeyCeremonies('stg', credentials, win);
  const { state, keys } = await new WalletApiAuth({ api, ceremonies, env: 'loc' }).login();
  expect(state).toBe('unlocked');
  return keys as KeyRing;
}

function passwordWallet() {
  const deps = { api: new FakeWalletServer().api, bitcoinNetwork: 'mainnet' as const, argon2id, random: seedRandom() };
  return new PasswordWallet(deps, { token: 'token', walletAccountId: ACCOUNT });
}

describe('wallet kinds that sign EVM transactions', () => {
  it('signs with the seed of a PRF passkey session', async () => {
    expectSigns(await passkeySession());
  });

  it('signs with the seed of a password session, after setting it up and after unlocking it', async () => {
    const wallet = passwordWallet();
    const created = await wallet.create(PASSWORD);
    expect(created.mnemonic()).toBe(SEED.mnemonic);
    expectSigns(created);
    wallet.lock();
    expectSigns(await wallet.unlock(PASSWORD));
  });

  it('signs with the seed of an e-mail account, after registration and after sign-in', async () => {
    const { api } = new FakeWalletServer();
    const email = new EmailPasswordWallet({ api, bitcoinNetwork: 'mainnet', argon2id, random: seedRandom() });
    const account = { email: 'user@example.com', password: PASSWORD };
    expectSigns((await email.register(account)).keys);
    expectSigns((await email.login(account)).keys);
  });

  it.each(['passkey-prf', 'passphrase'])('signs with an imported seed opened by a %s slot key', async (kind) => {
    let slotKey: SecretSlotKey | undefined;
    if (kind === 'passkey-prf') {
      const prfOutput = new Uint8Array(32).fill(6);
      slotKey = await deriveSlotKey({ prfOutput, walletAccountId: ACCOUNT, credentialId: 'Y3JlZA' });
    } else {
      const wallet = passwordWallet();
      await wallet.create(PASSWORD);
      slotKey = wallet.slotKey();
    }
    expect(slotKey?.kind).toBe(kind);
    const imports = new ImportedWallets(
      { api: new FakeWalletServer().api, blockchain: 'Bitcoin', bitcoinNetwork: 'mainnet' },
      { token: 'token', walletAccountId: ACCOUNT, slotKey },
    );
    const { id } = await imports.add({ mnemonic: SEED.mnemonic, name: 'Old wallet' });
    const opened = await imports.open(id);
    // What the import registers and shows stays Bitcoin; the EVM key comes with the ring of its words.
    expect(opened.accounts.every(({ descriptor }) => /^(wpkh|tr|sh|pkh)\(/.test(descriptor))).toBe(true);
    expectSigns(opened.keys);
  });

  it('takes no imported private key: it is a Bitcoin WIF key without a key ring', () => {
    const key = parseWif('KwDiBf89QgGbjEhKnhXJuH7LrciVrZi3qYjgd9M7rFU73sVHnoWn', 'mainnet');
    const { intent, prepared } = VECTORS[0];
    expect(key).not.toBeInstanceOf(KeyRing);
    expect(() => signEvmTransaction(key as never, { intent, prepared } as never)).toThrow();
  });
});
