import type { WalletAddress, WalletApi, WalletFamilies } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import fixture from './fixtures/derivation-v1.json';
import { CredentialCache, KeyRing, PasskeyCeremonies, PasskeyRefusedError, RP_IDS, WalletApiAuth } from '../index';
import type { WalletEnv } from '../index';
import type { CeremonyCredentials, CeremonyWindow } from '../passkey/ceremonies';

// The paths of WalletApiAuth that wallet-api-auth.test.ts does not reach: failed config loads, register options
// without a user handle, failed confirmations and recoveries, refusals, unlock without a usable cache entry,
// address bookkeeping corner cases and the seed checks of stored addresses. Together with the other two test files
// they bring src/session/wallet-api-auth.ts to 100 % and off coverage-exemptions.js.

const PRF = hexToBytes(fixture.vectors[0].prfOutput);
const CREDENTIAL_ID = new Uint8Array([9, 9, 9]);
const OTHER_ID = new Uint8Array([7, 7]);
const USER_HANDLE = 'MDAwMDAwMDAtMDAwMC00MDAwLTgwMDAtMDAwMDAwMDAwMDAw';

const OWN = KeyRing.fromMnemonic(fixture.vectors[0].mnemonic, { bitcoinNetwork: 'regtest', env: 'stg' });
const OWN_BITCOIN = OWN.bitcoinAddress(0, 0).address;
const OWN_TESTNET4 = OWN.forBitcoinNetwork('testnet4').bitcoinAddress(0, 0).address;

const BITCOIN_ONLY: WalletFamilies = { bitcoin: true, spark: false, evm: false };
const ALL: WalletFamilies = { bitcoin: true, spark: true, evm: true };
const NONE: WalletFamilies = { bitcoin: false, spark: false, evm: false };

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
  nextCreate: PublicKeyCredential | null = null;
  nextGet: PublicKeyCredential | null = null;
  readonly created: CredentialCreationOptions[] = [];
  readonly got: CredentialRequestOptions[] = [];

  async create(options: CredentialCreationOptions): Promise<PublicKeyCredential | null> {
    this.created.push(options);
    return this.nextCreate;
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
      attestationObject: new Uint8Array([2]).buffer,
      authenticatorData: new Uint8Array(37).buffer,
      signature: new Uint8Array([3]).buffer,
      userHandle: new Uint8Array(32).fill(1).buffer,
      getTransports: () => ['internal'],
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

function fakeApi(env: WalletEnv, families: WalletFamilies, stored: WalletAddress[]) {
  const rpId = RP_IDS[env];
  return {
    config: jest.fn(async () => ({ families })),
    registerBegin: jest.fn(
      async (): Promise<Record<string, unknown>> => ({
        rp: { name: 'DFX', id: rpId },
        user: { id: USER_HANDLE, name: USER_HANDLE, displayName: USER_HANDLE },
        challenge: 'A'.repeat(64),
        pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        rpId,
        rpName: 'DFX',
        challengeId: '11111111-1111-4111-8111-111111111111',
        userHandle: USER_HANDLE,
      }),
    ),
    registerFinish: jest.fn(async () => ({ token: 'register-token', accountId: 'account-1' })),
    authenticateBegin: jest.fn(async () => ({
      challenge: 'B'.repeat(64),
      rpId,
      challengeId: '22222222-2222-4222-8222-222222222222',
    })),
    authenticateFinish: jest.fn(async () => ({ token: 'login-token', accountId: 'account-1' })),
    walletSeed: jest.fn(async () => ({ seedProtection: 'prf', walletSeed: null })),
    addresses: jest.fn(async (): Promise<unknown> => stored.slice()),
    upsertAddress: jest.fn(async (request: WalletAddress): Promise<unknown> => ({ ...request })),
    revokeBegin: jest.fn(
      async (): Promise<Record<string, unknown>> => ({
        challenge: 'C'.repeat(64),
        rpId,
        challengeId: '33333333-3333-4333-8333-333333333333',
      }),
    ),
    revokeFinish: jest.fn(async () => ({ revokedAt: '2026-12-04T00:00:00.000Z' })),
    credentials: jest.fn(async () => [{ credentialId: 'abc', state: 'active' }]),
  };
}

function setup(
  options: { env?: WalletEnv; families?: WalletFamilies; stored?: WalletAddress[]; withCache?: boolean } = {},
) {
  const env = options.env ?? 'stg';
  const api = fakeApi(env, options.families ?? BITCOIN_ONLY, options.stored ?? []);
  const credentials = new FakeCredentials();
  const signalUnknown = jest.fn();
  const win = {
    location: { hostname: RP_IDS[env] },
    navigator: { userAgent: 'TestBrowser/1.0', userActivation: { isActive: true } },
    PublicKeyCredential: { signalUnknownCredential: signalUnknown },
  } as unknown as CeremonyWindow;
  const cache = new CredentialCache(new MemoryStorage(), 'dfx.wallet.credentials.v1', RP_IDS[env]);
  const flow = new WalletApiAuth({
    api: api as unknown as WalletApi,
    ceremonies: new PasskeyCeremonies(env, credentials, win),
    env,
    ...(options.withCache === false ? {} : { cache }),
  });
  return { api, credentials, cache, flow, signalUnknown };
}

function createdOptions(credentials: FakeCredentials): PublicKeyCredentialCreationOptions {
  return credentials.created[0].publicKey as PublicKeyCredentialCreationOptions;
}

afterEach(() => jest.restoreAllMocks());

describe('WalletApiAuth.families', () => {
  it('forgets a failed config load and asks again on the next call', async () => {
    const { api, flow } = setup();
    api.config.mockRejectedValueOnce(new Error('offline'));

    await expect(flow.families()).rejects.toThrow('offline');
    await expect(flow.families()).resolves.toEqual(BITCOIN_ONLY);
    expect(api.config).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer request when an older one fails', async () => {
    const { api, flow } = setup();
    let fail!: (error: Error) => void;
    api.config.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));

    const first = flow.families();
    const second = flow.families(true);
    fail(new Error('offline'));
    await expect(first).rejects.toThrow('offline');
    await expect(second).resolves.toEqual(BITCOIN_ONLY);
    await expect(flow.families()).resolves.toEqual(BITCOIN_ONLY);
    expect(api.config).toHaveBeenCalledTimes(2);
  });
});

describe('WalletApiAuth.register paths', () => {
  it('excludes the server and cached credentials and takes the user handle when the user has no id', async () => {
    const { api, credentials, cache, flow } = setup();
    cache.put({ credentialId: base64url(OTHER_ID), rpId: RP_IDS.stg, state: 'active', createdAt: 1 });
    api.registerBegin.mockResolvedValueOnce({
      ...(await api.registerBegin()),
      user: undefined,
      excludeCredentials: [{ id: base64url(new Uint8Array([4])), type: 'public-key' }],
    });
    api.registerBegin.mockClear();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.register()).resolves.toMatchObject({ state: 'unlocked' });

    const created = createdOptions(credentials);
    expect(base64url(new Uint8Array(created.user.id as ArrayBuffer))).toBe(USER_HANDLE);
    const excluded = (created.excludeCredentials ?? []).map((entry) =>
      base64url(new Uint8Array(entry.id as ArrayBuffer)),
    );
    expect(excluded).toEqual([base64url(new Uint8Array([4])), base64url(OTHER_ID)]);
  });

  it('lets the device choose the user id without a server handle and keeps no cache when there is none', async () => {
    const { api, credentials, flow } = setup({ withCache: false });
    api.registerBegin.mockResolvedValueOnce({
      ...(await api.registerBegin()),
      user: undefined,
      userHandle: undefined,
    });
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.register()).resolves.toMatchObject({ state: 'unlocked' });

    const created = createdOptions(credentials);
    expect(new Uint8Array(created.user.id as ArrayBuffer)).toHaveLength(32);
    expect(created.excludeCredentials ?? []).toEqual([]);
  });

  it('drops the new passkey when its confirmation fails', async () => {
    const { api, credentials, flow, signalUnknown } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    // The second step of the ceremony (the PRF assertion of the new passkey) returns nothing.
    credentials.nextGet = null;

    await expect(flow.register()).rejects.toMatchObject({ code: 'prf-unavailable' });
    expect(signalUnknown).toHaveBeenCalledWith(expect.objectContaining({ credentialId: base64url(CREDENTIAL_ID) }));
    expect(api.registerFinish).not.toHaveBeenCalled();
  });

  it('passes on a failed recovery login that is no refusal', async () => {
    const { api, credentials, flow, signalUnknown } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    // A non-API error may mean the finish was stored, so the new passkey logs in once.
    api.registerFinish.mockRejectedValueOnce(new Error('socket closed'));
    const serverError = new ApiException(500, 'Internal server error');
    api.authenticateFinish.mockRejectedValueOnce(serverError);

    await expect(flow.register()).rejects.toBe(serverError);
    expect(api.authenticateBegin).toHaveBeenCalledWith(base64url(CREDENTIAL_ID));
    expect(signalUnknown).not.toHaveBeenCalled();
  });
});

describe('WalletApiAuth.login paths', () => {
  it('refuses another passkey than the one asked for before wallet-api sees it', async () => {
    const { api, credentials, flow } = setup();
    credentials.nextGet = fakeCredential(PRF, CREDENTIAL_ID);

    await expect(flow.login(OTHER_ID)).rejects.toMatchObject({ code: 'credential-mismatch' });
    expect(api.authenticateBegin).toHaveBeenCalledWith(base64url(OTHER_ID));
    expect(api.authenticateFinish).not.toHaveBeenCalled();
  });

  it('passes on a non-API failure of authenticate/finish unchanged', async () => {
    const { api, credentials, flow } = setup();
    credentials.nextGet = fakeCredential(PRF);
    const failure = new TypeError('Failed to fetch');
    api.authenticateFinish.mockRejectedValueOnce(failure);

    await expect(flow.login()).rejects.toBe(failure);
  });

  it('reads the refusal code from the message and marks a revoked passkey in the cache', async () => {
    const { api, credentials, cache, flow } = setup();
    cache.put({ credentialId: base64url(CREDENTIAL_ID), rpId: RP_IDS.stg, state: 'active', createdAt: 1 });
    credentials.nextGet = fakeCredential(PRF);
    api.authenticateFinish.mockRejectedValueOnce(new ApiException(401, 'PasskeyCredentialRevoked'));

    const failure = await flow.login().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PasskeyRefusedError);
    expect((failure as PasskeyRefusedError).refusal.code).toBe('PasskeyCredentialRevoked');
    expect(cache.list()[0].state).toBe('revoked');
  });

  it('keeps the re-read progress when the addresses cannot be read as a list after a failed upsert', async () => {
    const { api, credentials, flow } = setup();
    credentials.nextGet = fakeCredential(PRF);
    const failure = new Error('upsert lost');
    api.upsertAddress.mockRejectedValueOnce(failure);
    api.addresses.mockResolvedValueOnce([]).mockResolvedValueOnce(null);

    const result = await flow.login();

    expect(result.addresses).toEqual([]);
    expect(result.addressSyncError).toBe(failure);
  });

  it('fails after the ceremony when the config cannot be loaded, without an unhandled rejection', async () => {
    const { api, credentials, flow } = setup();
    credentials.nextGet = fakeCredential(PRF);
    api.config.mockRejectedValueOnce(new Error('offline'));

    await expect(flow.login()).rejects.toThrow('offline');
    expect(api.authenticateFinish).toHaveBeenCalledTimes(1);
    expect(api.addresses).not.toHaveBeenCalled();
  });

  it('replaces the stored address of the same seed on another network, also without an upsert answer', async () => {
    const { api, credentials, flow } = setup({ stored: [{ chain: 'bitcoin', address: OWN_TESTNET4 }] });
    credentials.nextGet = fakeCredential(PRF);
    api.upsertAddress.mockResolvedValueOnce(undefined);

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(api.upsertAddress).toHaveBeenCalledWith({ chain: 'bitcoin', address: OWN_BITCOIN }, 'login-token');
    expect(result.addresses).toEqual([{ chain: 'bitcoin', address: OWN_BITCOIN }]);
  });

  it('ignores stored addresses of chains it does not know', async () => {
    const unknown = { chain: 'lightning', address: 'lnurl1example' } as unknown as WalletAddress;
    const { credentials, flow } = setup({ stored: [unknown] });
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(result.addresses).toEqual([unknown, { chain: 'bitcoin', address: OWN_BITCOIN }]);
  });

  it('treats a stored Bitcoin address that is no text as another seed', async () => {
    const odd = { chain: 'bitcoin', address: 42 } as unknown as WalletAddress;
    const { api, credentials, flow } = setup({ stored: [odd] });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.login()).resolves.toMatchObject({ state: 'seed-mismatch' });
    expect(api.upsertAddress).not.toHaveBeenCalled();
  });

  it('treats a stored regtest address as another seed on PRD, where regtest cannot be derived', async () => {
    const { api, credentials, flow } = setup({ env: 'prd', stored: [{ chain: 'bitcoin', address: OWN_BITCOIN }] });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.login()).resolves.toMatchObject({ state: 'seed-mismatch' });
    expect(api.upsertAddress).not.toHaveBeenCalled();
  });

  it('keeps a stored EVM address of this seed and registers the other families', async () => {
    const evm = OWN.evm(0).address;
    const { api, credentials, flow } = setup({ families: ALL, stored: [{ chain: 'ethereum', address: evm }] });
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    const chains = api.upsertAddress.mock.calls.map((call) => (call[0] as WalletAddress).chain);
    expect(chains).toEqual(['bitcoin', 'spark']);
  });

  it('keeps the cached seed check address when no family is enabled', async () => {
    const { credentials, cache, flow } = setup({ families: NONE });
    cache.put({
      credentialId: base64url(CREDENTIAL_ID),
      rpId: RP_IDS.stg,
      state: 'active',
      seedCheckAddress: OWN_BITCOIN,
      createdAt: 7,
    });
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(cache.list()).toEqual([
      expect.objectContaining({ credentialId: base64url(CREDENTIAL_ID), seedCheckAddress: OWN_BITCOIN, createdAt: 7 }),
    ]);
  });

  it('logs in without a credential cache', async () => {
    const { credentials, flow } = setup({ withCache: false });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.login()).resolves.toMatchObject({ state: 'unlocked' });
  });
});

describe('WalletApiAuth.unlock paths', () => {
  it('stays locked without PRF output', async () => {
    const { credentials, flow } = setup();
    credentials.nextGet = fakeCredential(undefined);

    await expect(flow.unlock()).resolves.toEqual({ state: 'locked' });
  });

  it.each([
    ['no cache entry', undefined],
    ['a revoked entry', { state: 'revoked' as const, seedCheckAddress: OWN_BITCOIN }],
    ['an entry without a seed check address', { state: 'active' as const }],
  ])('stays locked with %s', async (_label, entry) => {
    const { credentials, cache, flow } = setup();
    if (entry) cache.put({ credentialId: base64url(CREDENTIAL_ID), rpId: RP_IDS.stg, createdAt: 1, ...entry });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.unlock()).resolves.toEqual({ state: 'locked' });
  });

  it('stays locked without a credential cache', async () => {
    const { credentials, flow } = setup({ withCache: false });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.unlock()).resolves.toEqual({ state: 'locked' });
  });
});

describe('WalletApiAuth.credentials and revoke paths', () => {
  it('reads the credentials of the account with the wallet session', async () => {
    const { api, flow } = setup();

    await expect(flow.credentials('wallet-token')).resolves.toEqual([{ credentialId: 'abc', state: 'active' }]);
    expect(api.credentials).toHaveBeenCalledWith('wallet-token');
  });

  it('revokes a named passkey when the server lists no allowed credentials', async () => {
    const { api, credentials, flow } = setup({ withCache: false });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.revoke('wallet-token', CREDENTIAL_ID)).resolves.toEqual({
      revokedAt: '2026-12-04T00:00:00.000Z',
    });
    const allowed = (credentials.got[0].publicKey as PublicKeyCredentialRequestOptions).allowCredentials?.[0]?.id;
    expect(new Uint8Array(allowed as ArrayBuffer)).toEqual(CREDENTIAL_ID);
    expect(api.revokeFinish).toHaveBeenCalledTimes(1);
  });
});
