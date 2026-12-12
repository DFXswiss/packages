import type { WalletApi } from '@dfx.swiss/core';
import fixture from './fixtures/derivation-v1.json';
import { CredentialCache, KeyRing, PasskeyCeremonies, RP_IDS, WalletApiAuth } from '../index';
import type { RecoveryExport, WalletEnv } from '../index';
import type { CeremonyCredentials, CeremonyWindow } from '../passkey/ceremonies';

// M-03 part A: the emergency export of the recovery words works without wallet-api. Every API method is a mock that
// fails the test when called, so a green run proves that the export never reaches wallet-api.

const PRF = hexToBytes(fixture.vectors[0].prfOutput);
const CREDENTIAL_ID = new Uint8Array([9, 9, 9]);
const OTHER_ID = new Uint8Array([7, 7]);

const OWN = KeyRing.fromMnemonic(fixture.vectors[0].mnemonic, { bitcoinNetwork: 'regtest', env: 'stg' });
const OTHER = KeyRing.fromMnemonic(fixture.vectors[1].mnemonic, { bitcoinNetwork: 'regtest', env: 'stg' });
const OWN_REGTEST = OWN.bitcoinAddress(0, 0).address;
const OWN_MAINNET = OWN.forBitcoinNetwork('mainnet').bitcoinAddress(0, 0).address;

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

class FakeCredentials implements CeremonyCredentials {
  nextGet: PublicKeyCredential | null = null;
  readonly got: CredentialRequestOptions[] = [];

  async create(): Promise<PublicKeyCredential | null> {
    throw new Error('the export must not create a passkey');
  }

  async get(options: CredentialRequestOptions): Promise<PublicKeyCredential | null> {
    this.got.push(options);
    return this.nextGet;
  }
}

function fakeCredential(prf: Uint8Array | undefined, id = CREDENTIAL_ID): PublicKeyCredential {
  return {
    id: 'test-credential',
    rawId: id.slice().buffer,
    type: 'public-key',
    authenticatorAttachment: 'platform',
    response: {
      clientDataJSON: new Uint8Array([1]).buffer,
      authenticatorData: new Uint8Array(37).buffer,
      signature: new Uint8Array([3]).buffer,
      userHandle: new Uint8Array(32).fill(1).buffer,
    },
    getClientExtensionResults: () => (prf ? { prf: { results: { first: prf } } } : {}),
  } as unknown as PublicKeyCredential;
}

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

function unreachableApi(): Record<string, jest.Mock> {
  const fail = () => jest.fn(() => Promise.reject(new Error('wallet-api must not be called')));
  return {
    config: fail(),
    registerBegin: fail(),
    registerFinish: fail(),
    authenticateBegin: fail(),
    authenticateFinish: fail(),
    addresses: fail(),
    upsertAddress: fail(),
    revokeBegin: fail(),
    revokeFinish: fail(),
    credentials: fail(),
    diagnostics: fail(),
  };
}

function setup(env: WalletEnv = 'stg', withCache = true) {
  const api = unreachableApi();
  const credentials = new FakeCredentials();
  const win = {
    location: { hostname: RP_IDS[env] },
    navigator: { userAgent: 'TestBrowser/1.0', userActivation: { isActive: true } },
    PublicKeyCredential: { signalUnknownCredential: jest.fn() },
  } as unknown as CeremonyWindow;
  const cache = new CredentialCache(new MemoryStorage(), 'dfx.wallet.credentials.v1', RP_IDS[env]);
  const flow = new WalletApiAuth({
    api: api as unknown as WalletApi,
    ceremonies: new PasskeyCeremonies(env, credentials, win),
    env,
    ...(withCache ? { cache } : {}),
  });
  return { api, credentials, cache, flow };
}

function requestOptions(credentials: FakeCredentials): PublicKeyCredentialRequestOptions {
  return credentials.got[0].publicKey as PublicKeyCredentialRequestOptions;
}

function expectNoApiCall(api: Record<string, jest.Mock>): void {
  for (const method of Object.values(api)) expect(method).not.toHaveBeenCalled();
}

afterEach(() => jest.restoreAllMocks());

describe('WalletApiAuth.exportRecovery', () => {
  it('exports the words and the first address without a cache entry and without wallet-api', async () => {
    const { api, credentials, flow } = setup();
    credentials.nextGet = fakeCredential(PRF);
    const wipe = jest.spyOn(KeyRing.prototype, 'wipe');

    const result: RecoveryExport = await flow.exportRecovery();

    expect(result).toEqual({
      words: fixture.vectors[0].mnemonic.split(' '),
      firstAddress: OWN_REGTEST,
      seedChecked: false,
    });
    expect(result.firstAddress).toMatch(/^bcrt1q/);
    expectNoApiCall(api);
    const options = requestOptions(credentials);
    expect(options.rpId).toBe('stg-app.dfx.swiss');
    expect(options.allowCredentials).toBeUndefined();
    expect(new Uint8Array(options.challenge as ArrayBuffer)).toHaveLength(32);
    expect(wipe).toHaveBeenCalled();
  });

  it('works without a credential cache at all', async () => {
    const { api, credentials, flow } = setup('stg', false);
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.exportRecovery()).resolves.toMatchObject({ firstAddress: OWN_REGTEST, seedChecked: false });
    expectNoApiCall(api);
  });

  it('shows a bc1q address on PRD', async () => {
    const { credentials, flow } = setup('prd');
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.exportRecovery();

    expect(result.firstAddress).toBe(OWN_MAINNET);
    expect(result.firstAddress).toMatch(/^bc1q/);
  });

  it('confirms the seed against the cached seed check address of the passkey used', async () => {
    const { api, credentials, cache, flow } = setup();
    cache.put({
      credentialId: base64url(CREDENTIAL_ID),
      rpId: RP_IDS.stg,
      state: 'active',
      seedCheckAddress: OWN_REGTEST,
      createdAt: 1,
    });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.exportRecovery()).resolves.toMatchObject({ firstAddress: OWN_REGTEST, seedChecked: true });
    // Unlike exportMnemonic, the only cached passkey is not pinned: the cache may be stale on this device.
    expect(requestOptions(credentials).allowCredentials).toBeUndefined();
    expectNoApiCall(api);
  });

  // M-03 A "with cache and wrong passkey: seed-mismatch": the cache entry of the passkey used names an address of
  // another seed (for example after the authenticator's PRF output for that credential changed).
  it('refuses when the cache entry of the passkey used names an address of another seed', async () => {
    const { credentials, cache, flow } = setup();
    cache.put({
      credentialId: base64url(CREDENTIAL_ID),
      rpId: RP_IDS.stg,
      state: 'active',
      seedCheckAddress: OTHER.bitcoinAddress(0, 0).address,
      createdAt: 1,
    });
    credentials.nextGet = fakeCredential(PRF);
    const wipe = jest.spyOn(KeyRing.prototype, 'wipe');

    await expect(flow.exportRecovery()).rejects.toMatchObject({ code: 'seed-mismatch' });
    expect(wipe).toHaveBeenCalled();
  });

  // Another passkey derives another seed and has no entry of its own: it is not refused (the emergency export must
  // reach the words of a wallet never opened on this device); seedChecked stays false and the user compares.
  it('does not refuse a passkey without an entry of its own and leaves it unchecked', async () => {
    const { credentials, cache, flow } = setup();
    cache.put({
      credentialId: base64url(OTHER_ID),
      rpId: RP_IDS.stg,
      state: 'active',
      seedCheckAddress: OTHER.bitcoinAddress(0, 0).address,
      createdAt: 1,
    });
    cache.put({ credentialId: base64url(new Uint8Array([5])), rpId: RP_IDS.stg, state: 'active', createdAt: 2 });
    credentials.nextGet = fakeCredential(PRF);

    // Several active passkeys are not ambiguous here: the user picks one in the passkey prompt.
    await expect(flow.exportRecovery()).resolves.toMatchObject({ firstAddress: OWN_REGTEST, seedChecked: false });
  });

  it('treats a cache entry without a seed check address as unchecked', async () => {
    const { credentials, cache, flow } = setup();
    cache.put({ credentialId: base64url(CREDENTIAL_ID), rpId: RP_IDS.stg, state: 'revoked', createdAt: 1 });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.exportRecovery()).resolves.toMatchObject({ seedChecked: false });
  });

  it('pins a passkey the caller names and refuses another one', async () => {
    const { credentials, flow } = setup();
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.exportRecovery(CREDENTIAL_ID)).resolves.toMatchObject({ firstAddress: OWN_REGTEST });
    const allowed = requestOptions(credentials).allowCredentials?.[0]?.id;
    expect(new Uint8Array(allowed as ArrayBuffer)).toEqual(CREDENTIAL_ID);

    credentials.nextGet = fakeCredential(PRF, OTHER_ID);
    await expect(flow.exportRecovery(CREDENTIAL_ID)).rejects.toMatchObject({ code: 'credential-mismatch' });
  });

  it('refuses a passkey without PRF output', async () => {
    const { api, credentials, flow } = setup();
    credentials.nextGet = fakeCredential(undefined);

    await expect(flow.exportRecovery()).rejects.toMatchObject({ code: 'prf-unavailable' });
    expectNoApiCall(api);
  });

  it('rejects when the passkey prompt returns nothing', async () => {
    const { api, credentials, flow } = setup();
    credentials.nextGet = null;

    await expect(flow.exportRecovery()).rejects.toMatchObject({ code: 'no-credential' });
    expectNoApiCall(api);
  });
});

// exportMnemonic shares the ceremony with exportRecovery; its own rules (pin the only active passkey, refuse to guess
// between several) stay as they were.
describe('WalletApiAuth.exportMnemonic after the shared export ceremony', () => {
  it('pins the only active passkey and returns only the words', async () => {
    const { api, credentials, cache, flow } = setup();
    cache.put({ credentialId: base64url(CREDENTIAL_ID), rpId: RP_IDS.stg, state: 'active', createdAt: 1 });
    cache.put({ credentialId: base64url(OTHER_ID), rpId: RP_IDS.stg, state: 'revoked', createdAt: 2 });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.exportMnemonic()).resolves.toEqual(fixture.vectors[0].mnemonic.split(' '));
    const allowed = requestOptions(credentials).allowCredentials?.[0]?.id;
    expect(new Uint8Array(allowed as ArrayBuffer)).toEqual(CREDENTIAL_ID);
    expectNoApiCall(api);
  });

  it('refuses to guess between several active passkeys without asking the authenticator', async () => {
    const { credentials, cache, flow } = setup();
    cache.put({ credentialId: base64url(CREDENTIAL_ID), rpId: RP_IDS.stg, state: 'active', createdAt: 1 });
    cache.put({ credentialId: base64url(OTHER_ID), rpId: RP_IDS.stg, state: 'active', createdAt: 2 });

    await expect(flow.exportMnemonic()).rejects.toMatchObject({ code: 'credential-ambiguous' });
    expect(credentials.got).toHaveLength(0);

    credentials.nextGet = fakeCredential(PRF, OTHER_ID);
    await expect(flow.exportMnemonic(OTHER_ID)).resolves.toHaveLength(12);
  });

  it('asks for any passkey without a cache', async () => {
    const { credentials, flow } = setup('stg', false);
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.exportMnemonic()).resolves.toHaveLength(12);
    expect(requestOptions(credentials).allowCredentials).toBeUndefined();
  });
});
