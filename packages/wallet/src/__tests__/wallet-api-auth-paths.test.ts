import type { WalletAddress, WalletApi, WalletFamilies } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import { fixture } from './spark-regtest-vectors';
import { CredentialCache, KeyRing, PasskeyCeremonies, PasskeyRefusedError, RP_IDS, WalletApiAuth } from '../index';
import type { WalletEnv } from '../index';
import type { CeremonyCredentials, CeremonyWindow } from '../passkey/ceremonies';
import * as sparkLoaderModule from '../spark/loader';
import * as identityProof from '../spark/device/spark-identity-proof';
import { FAKE_CHALLENGE, identityChallenges, katSignMessage, serverProofMessage } from './spark/fake-signers';
import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2';

// Login, registration and unlock never load the Breez SDK: the shared loader fails the test if anything asks for it.
jest.mock('../spark/loader', () => {
  const actual = jest.requireActual<typeof import('../spark/loader')>('../spark/loader');
  return {
    ...actual,
    sharedSparkSdkLoader: jest.fn(() => {
      throw new Error('The sign-in must not load the Breez SDK');
    }),
  };
});

/** The key ring signs the identity proof (`signSparkIdentityProof`); the spy shows what it was asked to sign. */
let signProof: jest.SpiedFunction<typeof identityProof.signSparkIdentityProof>;

beforeEach(() => {
  signProof = jest.spyOn(identityProof, 'signSparkIdentityProof');
});

afterEach(() => {
  expect(sparkLoaderModule.sharedSparkSdkLoader).not.toHaveBeenCalled();
  signProof.mockRestore();
});

// The paths of WalletApiAuth that wallet-api-auth.test.ts does not reach: failed config loads, register options
// without a user handle, failed confirmations and recoveries, refusals, unlock without a usable cache entry,
// address bookkeeping corner cases and the seed checks of stored addresses. Together with the other two test files
// they bring src/session/wallet-api-auth.ts to 100 % and off coverage-exemptions.js.

const PRF = hexToBytes(fixture.vectors[0].prfOutput);
const CREDENTIAL_ID = new Uint8Array([9, 9, 9]);
const OTHER_ID = new Uint8Array([7, 7]);
const USER_HANDLE = 'MDAwMDAwMDAtMDAwMC00MDAwLTgwMDAtMDAwMDAwMDAwMDAw';

const OWN = KeyRing.fromMnemonic(fixture.vectors[0].mnemonic, { bitcoinNetwork: 'regtest', env: 'loc' });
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

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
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

function fakeApi(env: WalletEnv, families: WalletFamilies, stored: WalletAddress[], sparkNetwork?: unknown) {
  const rpId = RP_IDS[env];
  return {
    // A wallet-api before `sparkNetwork` does not send the field at all.
    config: jest.fn(async () => ({ families, ...(sparkNetwork === undefined ? {} : { sparkNetwork }) })),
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
    sparkIdentityChallenge: identityChallenges('account-1'),
    // As wallet-api: the answer is the stored address; a proof is checked and not stored.
    upsertAddress: jest.fn(async ({ chain, address }: WalletAddress): Promise<unknown> => ({ chain, address })),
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
  options: {
    env?: WalletEnv;
    families?: WalletFamilies;
    stored?: WalletAddress[];
    withCache?: boolean;
    sparkNetwork?: unknown;
  } = {},
) {
  const env = options.env ?? 'loc';
  const api = fakeApi(env, options.families ?? BITCOIN_ONLY, options.stored ?? [], options.sparkNetwork);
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

describe('WalletApiAuth: the Spark address is stored with the proof of its identity', () => {
  const SPARK = fixture.vectors[0].spark;

  function sparkUpserts(api: ReturnType<typeof fakeApi>): WalletAddress[] {
    return api.upsertAddress.mock.calls.map((call) => call[0] as WalletAddress).filter((a) => a.chain === 'spark');
  }

  it('signs the challenge of this account and purpose address with the identity key, as wallet-api verifies it', async () => {
    const { api, credentials, flow } = setup({ families: ALL });
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(result).not.toHaveProperty('addressSyncError');
    expect(api.sparkIdentityChallenge).toHaveBeenCalledTimes(1);
    expect(api.sparkIdentityChallenge).toHaveBeenCalledWith(
      { identityPublicKey: SPARK.identityPublicKey, purpose: 'address' },
      'login-token',
    );
    const [spark] = sparkUpserts(api) as (WalletAddress & { challenge: string; signature: string })[];
    expect(spark).toEqual({
      chain: 'spark',
      address: SPARK.address,
      challenge: FAKE_CHALLENGE,
      signature: expect.any(String),
    });
    // What wallet-api's verify does: ECDSA secp256k1 over SHA-256 of its own message, r || s.
    const message = serverProofMessage('address', 'account-1', SPARK.identityPublicKey, FAKE_CHALLENGE);
    expect(
      secp256k1.verify(
        hexToBytes(spark.signature),
        sha256(new TextEncoder().encode(message)),
        hexToBytes(SPARK.identityPublicKey),
      ),
    ).toBe(true);
    // Other chains carry no proof.
    const bitcoin = api.upsertAddress.mock.calls.map((call) => call[0]).find((a) => a.chain === 'bitcoin');
    expect(bitcoin).toEqual({ chain: 'bitcoin', address: OWN_BITCOIN });
  });

  it('asks for no challenge and sends no proof while the spark family is off', async () => {
    const { api, credentials, flow } = setup({ families: BITCOIN_ONLY });
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(api.sparkIdentityChallenge).not.toHaveBeenCalled();
    expect(api.upsertAddress.mock.calls.map((call) => call[0])).toEqual([{ chain: 'bitcoin', address: OWN_BITCOIN }]);
  });

  it('repeats once with a fresh challenge when wallet-api refuses the proof as invalid', async () => {
    const { api, credentials, flow } = setup({ families: ALL });
    const refusal = new ApiException(403, 'Spark identity proof invalid', 'SparkIdentityProofInvalid');
    let refused = false;
    api.upsertAddress.mockImplementation(async ({ chain, address }: WalletAddress) => {
      if (chain === 'spark' && !refused) {
        refused = true;
        throw refusal;
      }
      return { chain, address };
    });
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result).not.toHaveProperty('addressSyncError');
    expect(api.sparkIdentityChallenge).toHaveBeenCalledTimes(2);
    expect(sparkUpserts(api)).toHaveLength(2);
  });

  it('keeps the session and reports the refusal as the address sync error when wallet-api refuses twice', async () => {
    const { api, credentials, flow } = setup({ families: ALL });
    const refusal = new ApiException(403, 'Spark identity proof invalid', 'SparkIdentityProofInvalid');
    api.upsertAddress.mockImplementation(async (request: WalletAddress) => {
      if (request.chain === 'spark') throw refusal;
      return { chain: request.chain, address: request.address };
    });
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(result.addressSyncError).toBe(refusal);
    expect(api.sparkIdentityChallenge).toHaveBeenCalledTimes(2);
  });

  it('signs nothing for a challenge of another account and stores no Spark address', async () => {
    const { api, credentials, flow } = setup({ families: ALL });
    api.sparkIdentityChallenge = identityChallenges('account-2');
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(result.addressSyncError).toMatchObject({ code: 'spark-identity-challenge-invalid' });
    expect(sparkUpserts(api)).toHaveLength(0);
  });

  it('asks for nothing when syncAddresses gets no account id, and reports spark-account-missing', async () => {
    const { api, flow } = setup({ families: ALL, stored: [{ chain: 'bitcoin', address: OWN_BITCOIN }] });

    await expect(flow.syncAddresses('wallet-token', OWN)).rejects.toMatchObject({ code: 'spark-account-missing' });
    expect(api.sparkIdentityChallenge).not.toHaveBeenCalled();
    expect(sparkUpserts(api)).toHaveLength(0);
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

  it.each(['dev', 'stg'] as const)(
    'keeps a regtest address this seed registered on %s as its own and moves the account to mainnet',
    async (env) => {
      const { api, credentials, flow } = setup({ env, stored: [{ chain: 'bitcoin', address: OWN_BITCOIN }] });
      credentials.nextGet = fakeCredential(PRF);
      const mainnet = OWN.forBitcoinNetwork('mainnet').bitcoinAddress(0, 0).address;

      const result = await flow.login();

      expect(flow.bitcoinNetwork).toBe('mainnet');
      expect(result.state).toBe('unlocked');
      expect(api.upsertAddress).toHaveBeenCalledWith({ chain: 'bitcoin', address: mainnet }, 'login-token');
    },
  );

  it('still treats a regtest address of another seed on STG as another seed', async () => {
    const other = KeyRing.fromMnemonic(fixture.vectors[1].mnemonic, { bitcoinNetwork: 'regtest', env: 'loc' });
    const { api, credentials, flow } = setup({
      env: 'stg',
      stored: [{ chain: 'bitcoin', address: other.bitcoinAddress(0, 0).address }],
    });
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

describe('WalletApiAuth: the Spark network follows wallet-api', () => {
  const SPARK = fixture.vectors[0].spark;
  const OTHER_SPARK = fixture.vectors[1].spark;
  const SPARK_ONLY: WalletFamilies = { bitcoin: false, spark: true, evm: false };

  function sparkUpserts(api: ReturnType<typeof fakeApi>): string[] {
    return api.upsertAddress.mock.calls
      .map((call) => call[0] as WalletAddress)
      .filter((address) => address.chain === 'spark')
      .map((address) => address.address);
  }

  it.each([
    ['mainnet when wallet-api names mainnet', 'mainnet', 'mainnet'],
    ['mainnet when wallet-api does not send the field yet', undefined, 'mainnet'],
    ['regtest when wallet-api names regtest outside PRD', 'regtest', 'regtest'],
  ])('answers %s', async (_label, sparkNetwork, expected) => {
    const { api, flow } = setup({ sparkNetwork });

    await expect(flow.sparkNetwork()).resolves.toBe(expected);
    await expect(flow.families()).resolves.toEqual(BITCOIN_ONLY);
    expect(api.config).toHaveBeenCalledTimes(1);
    await expect(flow.sparkNetwork(true)).resolves.toBe(expected);
    expect(api.config).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['regtest on PRD', 'prd' as const, 'regtest', 'network-not-allowed'],
    ['a network it has no pins for', 'stg' as const, 'testnet', 'invalid-network'],
    ['null', 'stg' as const, null, 'invalid-network'],
    ['another spelling', 'stg' as const, 'REGTEST', 'invalid-network'],
  ])('refuses %s', async (_label, env, sparkNetwork, code) => {
    const { flow } = setup({ env, sparkNetwork });

    await expect(flow.sparkNetwork()).rejects.toMatchObject({ code });
    // The families of the same config still load: Bitcoin does not depend on the Spark network.
    await expect(flow.families()).resolves.toEqual(BITCOIN_ONLY);
  });

  it.each([
    ['the mainnet address on mainnet', 'mainnet', SPARK.address],
    ['the mainnet address for a wallet-api without the field', undefined, SPARK.address],
    ['the regtest address on regtest', 'regtest', SPARK.regtest.address],
  ])('registers %s', async (_label, sparkNetwork, address) => {
    const { api, credentials, flow } = setup({ families: ALL, sparkNetwork });
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(result.addressSyncError).toBeUndefined();
    expect(sparkUpserts(api)).toEqual([address]);
    expect(address).toHaveLength(sparkNetwork === 'regtest' ? 70 : 68);
  });

  // Fail closed (owner decision of 2026-12-11): a Spark network this device refuses ends the sign-in. It never goes
  // on without Spark.
  const REFUSED = [
    ['regtest on PRD', 'prd' as const, ALL, 'regtest', 'network-not-allowed'],
    ['an unknown network', 'stg' as const, ALL, 'signet', 'invalid-network'],
    ['null', 'stg' as const, ALL, null, 'invalid-network'],
    ['regtest on PRD while the spark family is off', 'prd' as const, BITCOIN_ONLY, 'regtest', 'network-not-allowed'],
    ['an unknown network while the spark family is off', 'stg' as const, BITCOIN_ONLY, 'testnet', 'invalid-network'],
    ['regtest on PRD with Spark as the only family', 'prd' as const, SPARK_ONLY, 'regtest', 'network-not-allowed'],
  ] as const;

  it.each(REFUSED)('fails the login for %s: nothing is derived, read, registered or cached', async (...row) => {
    const [, env, families, sparkNetwork, code] = row;
    const { api, credentials, cache, flow } = setup({ env, families, sparkNetwork });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.login()).rejects.toMatchObject({ code });

    expect(api.addresses).not.toHaveBeenCalled();
    expect(api.upsertAddress).not.toHaveBeenCalled();
    expect(api.sparkIdentityChallenge).not.toHaveBeenCalled();
    expect(signProof).not.toHaveBeenCalled();
    expect(cache.list()).toEqual([]);
  });

  it.each(REFUSED)('fails the registration for %s before the passkey is created', async (...row) => {
    const [, env, families, sparkNetwork, code] = row;
    const { api, credentials, cache, flow } = setup({ env, families, sparkNetwork });
    credentials.nextCreate = fakeCredential(PRF);

    await expect(flow.register()).rejects.toMatchObject({ code });

    expect(credentials.created).toEqual([]);
    expect(api.registerFinish).not.toHaveBeenCalled();
    expect(api.upsertAddress).not.toHaveBeenCalled();
    expect(cache.list()).toEqual([]);
  });

  it('fails an unlock closed as well, and unlocks again once wallet-api names a network it accepts', async () => {
    const { api, credentials, flow } = setup({ families: SPARK_ONLY, sparkNetwork: 'regtest' });
    credentials.nextGet = fakeCredential(PRF);
    await flow.login();

    api.config.mockResolvedValue({ families: SPARK_ONLY, sparkNetwork: 'signet' });
    await expect(flow.sparkNetwork(true)).rejects.toMatchObject({ code: 'invalid-network' });
    await expect(flow.unlock()).rejects.toMatchObject({ code: 'invalid-network' });

    api.config.mockResolvedValue({ families: SPARK_ONLY, sparkNetwork: 'regtest' });
    await flow.sparkNetwork(true);
    await expect(flow.unlock()).resolves.toMatchObject({ state: 'unlocked' });
  });

  it.each([
    ['mainnet', 'mainnet', SPARK.address],
    ['mainnet for a wallet-api without the field', undefined, SPARK.address],
    ['regtest', 'regtest', SPARK.regtest.address],
  ])('gives the key ring the Spark network of the config: %s', async (_label, sparkNetwork, address) => {
    const { credentials, flow } = setup({ families: ALL, sparkNetwork });
    credentials.nextGet = fakeCredential(PRF);
    const expected = sparkNetwork ?? 'mainnet';

    const login = await flow.login();
    expect(login.keys?.sparkNetwork).toBe(expected);
    expect(login.keys?.sparkIdentity().address).toBe(address);
    // The Bitcoin side of the ring is what it was.
    expect(login.keys?.bitcoinAddress(0, 0).address).toBe(OWN_BITCOIN);

    const unlocked = await flow.unlock();
    expect(unlocked.state).toBe('unlocked');
    expect(unlocked.keys?.sparkNetwork).toBe(expected);
    expect(unlocked.keys?.sparkIdentity().address).toBe(address);

    credentials.nextCreate = fakeCredential(PRF);
    const registered = await flow.register();
    expect(registered.keys?.sparkIdentity().address).toBe(address);
  });

  it.each([
    ['its regtest address on regtest', 'regtest', SPARK.regtest.address],
    ['its mainnet address on regtest (compared by its prefix)', 'regtest', SPARK.address],
    ['its regtest address on mainnet (compared by its prefix)', 'mainnet', SPARK.regtest.address],
  ])('accepts a stored Spark address of this seed: %s', async (_label, sparkNetwork, address) => {
    const { credentials, flow } = setup({ sparkNetwork, stored: [{ chain: 'spark', address }] });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.login()).resolves.toMatchObject({ state: 'unlocked' });
  });

  it('derives each Spark address once for several stored addresses of a network', async () => {
    const stored: WalletAddress[] = [
      { chain: 'spark', address: SPARK.regtest.address },
      { chain: 'spark', address: SPARK.regtest.address },
    ];
    const { credentials, flow } = setup({ sparkNetwork: 'regtest', stored });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.login()).resolves.toMatchObject({ state: 'unlocked' });
  });

  it.each([
    ['the regtest address of another seed', 'stg' as const, OTHER_SPARK.regtest.address],
    ['the mainnet address of another seed', 'stg' as const, OTHER_SPARK.address],
    ['its own regtest address on PRD, where regtest cannot be used', 'prd' as const, SPARK.regtest.address],
    ['an address with an unknown prefix', 'stg' as const, `sparkt1${SPARK.address.slice(6)}`],
    ['an address that is no text', 'stg' as const, 42 as unknown as string],
  ])('treats a stored Spark address as another seed: %s', async (_label, env, address) => {
    const { api, credentials, flow } = setup({ env, families: ALL, stored: [{ chain: 'spark', address }] });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.login()).resolves.toMatchObject({ state: 'seed-mismatch' });
    expect(api.upsertAddress).not.toHaveBeenCalled();
  });

  it('caches the regtest Spark address as seed check address and unlocks with it', async () => {
    const { credentials, cache, flow } = setup({ families: SPARK_ONLY, sparkNetwork: 'regtest' });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.login()).resolves.toMatchObject({ state: 'unlocked' });
    expect(cache.list()[0].seedCheckAddress).toBe(SPARK.regtest.address);
    await expect(flow.unlock()).resolves.toMatchObject({ state: 'unlocked' });

    cache.put({ ...cache.list()[0], seedCheckAddress: OTHER_SPARK.regtest.address });
    await expect(flow.unlock()).resolves.toMatchObject({ state: 'seed-mismatch' });
  });

  it('caches the mainnet Spark address as before, and does not unlock on PRD with a regtest one', async () => {
    const { credentials, cache, flow } = setup({ env: 'prd', families: SPARK_ONLY });
    credentials.nextGet = fakeCredential(PRF);

    await expect(flow.login()).resolves.toMatchObject({ state: 'unlocked' });
    expect(cache.list()[0].seedCheckAddress).toBe(SPARK.address);
    await expect(flow.unlock()).resolves.toMatchObject({ state: 'unlocked' });

    cache.put({ ...cache.list()[0], seedCheckAddress: SPARK.regtest.address });
    await expect(flow.unlock()).resolves.toMatchObject({ state: 'seed-mismatch' });
  });
});

describe('WalletApiAuth: a Spark address is stored with the proof of its identity', () => {
  const SPARK = fixture.vectors[0].spark;

  function sparkUpsert(api: ReturnType<typeof fakeApi>): Record<string, unknown> | undefined {
    return api.upsertAddress.mock.calls
      .map((call) => call[0] as unknown as Record<string, unknown>)
      .find((request) => request.chain === 'spark');
  }

  it('fetches a challenge for its account and the purpose address, signs it and sends both with the address', async () => {
    const { api, credentials, flow } = setup({ families: ALL });
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.addressSyncError).toBeUndefined();
    expect(api.sparkIdentityChallenge).toHaveBeenCalledTimes(1);
    expect(api.sparkIdentityChallenge).toHaveBeenCalledWith(
      { identityPublicKey: SPARK.identityPublicKey, purpose: 'address' },
      'login-token',
    );
    // Signed is exactly the message of this account: the account id of the login answer, never one of the challenge.
    expect(signProof).toHaveBeenCalledTimes(1);
    const signed = new TextDecoder().decode(signProof.mock.calls[0][1]);
    expect(signed).toBe(serverProofMessage('address', 'account-1', SPARK.identityPublicKey, FAKE_CHALLENGE));
    expect(sparkUpsert(api)).toEqual({
      chain: 'spark',
      address: SPARK.address,
      challenge: FAKE_CHALLENGE,
      // The signature the Breez SDK's signer gives for this key and message (`spark-real-sdk.test.ts`).
      signature: bytesToHex(Uint8Array.from(katSignMessage(new TextEncoder().encode(signed)).bytes)),
    });
    // Bitcoin and EVM addresses carry no proof.
    expect(api.upsertAddress.mock.calls[0][0]).toEqual({ chain: 'bitcoin', address: OWN_BITCOIN });
  });

  it('neither signs nor asks for a challenge while the spark family is off or the address is stored', async () => {
    const off = setup({ families: BITCOIN_ONLY });
    off.credentials.nextGet = fakeCredential(PRF);
    await off.flow.login();
    expect(signProof).not.toHaveBeenCalled();
    expect(off.api.sparkIdentityChallenge).not.toHaveBeenCalled();

    const held = setup({ families: ALL, stored: [{ chain: 'spark', address: SPARK.address }] });
    held.credentials.nextGet = fakeCredential(PRF);
    await held.flow.login();
    expect(signProof).not.toHaveBeenCalled();
    expect(held.api.sparkIdentityChallenge).not.toHaveBeenCalled();
  });

  it.each([
    ['another account', (message: string) => message.replace('account: account-1', 'account: account-2')],
    ['another purpose', (message: string) => message.replace('purpose: address', 'purpose: session')],
    [
      'another identity',
      (message: string) => message.replace(SPARK.identityPublicKey, fixture.vectors[1].spark.identityPublicKey),
    ],
    ['a further line', (message: string) => `${message}\naccount: account-2`],
    ['another title', (message: string) => message.replace('DFX wallet', 'DFX Wallet')],
  ])('signs nothing and stores no Spark address when the message names %s', async (_label, change) => {
    const { api, credentials, flow } = setup({ families: ALL });
    credentials.nextGet = fakeCredential(PRF);
    const honest = identityChallenges('account-1');
    api.sparkIdentityChallenge.mockImplementation(async (request: { identityPublicKey: string; purpose: string }) => {
      const answer = await honest(request);
      return { ...answer, message: change(answer.message) };
    });

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(result.addressSyncError).toMatchObject({ code: 'spark-identity-challenge-invalid' });
    expect(signProof).not.toHaveBeenCalled();
    expect(sparkUpsert(api)).toBeUndefined();
  });

  it('repeats the proof once with a fresh challenge when wallet-api refuses it as invalid', async () => {
    const { api, credentials, flow } = setup({ families: ALL });
    credentials.nextGet = fakeCredential(PRF);
    const second = 'ab'.repeat(32);
    api.sparkIdentityChallenge
      .mockImplementationOnce(identityChallenges('account-1'))
      .mockImplementationOnce(identityChallenges('account-1', second));
    const upsert = api.upsertAddress.getMockImplementation() as (request: WalletAddress) => Promise<unknown>;
    let refusals = 0;
    api.upsertAddress.mockImplementation(async (request: WalletAddress) => {
      if (request.chain === 'spark' && refusals++ === 0) throw new ApiException(403, 'x', 'SparkIdentityProofInvalid');
      return upsert(request);
    });

    const result = await flow.login();

    expect(result.addressSyncError).toBeUndefined();
    expect(api.sparkIdentityChallenge).toHaveBeenCalledTimes(2);
    expect(sparkUpsert(api)).toMatchObject({ challenge: FAKE_CHALLENGE });
    const last = api.upsertAddress.mock.calls[api.upsertAddress.mock.calls.length - 1][0];
    expect(last).toMatchObject({ chain: 'spark', challenge: second });
  });

  it.each([
    ['refuses the proof a second time', 'SparkIdentityProofInvalid', 403, 2],
    ['asks for a proof although one was sent', 'SparkIdentityProofRequired', 400, 1],
  ])('reports the refusal when wallet-api %s, without a loop', async (_label, code, status, challenges) => {
    const { api, credentials, flow } = setup({ families: ALL });
    credentials.nextGet = fakeCredential(PRF);
    const upsert = api.upsertAddress.getMockImplementation() as (request: WalletAddress) => Promise<unknown>;
    api.upsertAddress.mockImplementation(async (request: WalletAddress) => {
      if (request.chain === 'spark') throw new ApiException(status, 'x', code);
      return upsert(request);
    });

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(result.addressSyncError).toMatchObject({ code });
    expect(api.sparkIdentityChallenge).toHaveBeenCalledTimes(challenges);
  });

  it('stores no Spark address through syncAddresses without the account id of the session', async () => {
    const { api, flow } = setup({ families: ALL });

    await expect(flow.syncAddresses('wallet-token', OWN)).rejects.toMatchObject({ code: 'spark-account-missing' });
    expect(api.sparkIdentityChallenge).not.toHaveBeenCalled();
    expect(signProof).not.toHaveBeenCalled();
    expect(sparkUpsert(api)).toBeUndefined();

    await expect(flow.syncAddresses('wallet-token', OWN, undefined, 'account-1')).resolves.toEqual(
      expect.arrayContaining([{ chain: 'spark', address: SPARK.address }]),
    );
  });

  it('proves the same identity for a regtest address', async () => {
    const { api, credentials, flow } = setup({ families: ALL, sparkNetwork: 'regtest' });
    credentials.nextGet = fakeCredential(PRF);

    await flow.login();

    expect(api.sparkIdentityChallenge).toHaveBeenCalledWith(
      { identityPublicKey: SPARK.identityPublicKey, purpose: 'address' },
      'login-token',
    );
    expect(sparkUpsert(api)).toMatchObject({ address: SPARK.regtest.address, challenge: FAKE_CHALLENGE });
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
