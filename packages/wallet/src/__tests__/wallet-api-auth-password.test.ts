import { sha256 } from '@noble/hashes/sha2';
import type { WalletAddress, WalletApi, WalletFamilies, WalletSeedPasswordBeginResponse } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import fixture from './fixtures/derivation-v1.json';
import { secp256k1 } from '@noble/curves/secp256k1';
import { CredentialCache, KeyRing, PasskeyCeremonies, PasswordWallet, RP_IDS, WalletApiAuth } from '../index';
import { FAKE_CHALLENGE, identityChallenges, serverProofMessage } from './spark/fake-signers';
import type { Argon2idFunction, CreatedPasswordPasskey, SeedAssertion, WalletEnv } from '../index';
import type { CeremonyCredentials, CeremonyWindow } from '../passkey/ceremonies';
import { concatBytes } from '../util/bytes';
import { FakeWalletServer } from './helpers/fake-wallet-server';

// The client side of wallet-api's password wallet: the registration of a passkey without PRF as a `password` account
// (`register({ allowPassword: true })`), the login of such an account, and the passkey step-up of a password change
// (`seedPasswordAssertion`). None may send a password, a derived key, a PRF output or the seed: the negative tests read
// every request body.

const PRF = hexToBytes(fixture.vectors[0].prfOutput);
const PRF_SECOND = new Uint8Array(32).fill(0x5a);
const CREDENTIAL_ID = new Uint8Array([9, 9, 9]);
const OTHER_ID = new Uint8Array([7, 7]);
const USER_HANDLE = 'MDAwMDAwMDAtMDAwMC00MDAwLTgwMDAtMDAwMDAwMDAwMDAw';
const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const PASSWORD = 'first password 1';
const NEW_PASSWORD = 'second password 2';
const BITCOIN_ONLY: WalletFamilies = { bitcoin: true, spark: false, evm: false };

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

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Every spelling of secret bytes (a PRF output, a derived key, the seed's entropy) a body could carry. */
function byteSpellings(bytes: Uint8Array): string[] {
  return [base64url(bytes), btoa(String.fromCharCode(...bytes)), hex(bytes)];
}

class FakeCredentials implements CeremonyCredentials {
  readonly createQueue: (PublicKeyCredential | null)[] = [];
  readonly getQueue: (PublicKeyCredential | null)[] = [];
  readonly created: CredentialCreationOptions[] = [];
  readonly got: CredentialRequestOptions[] = [];

  async create(options: CredentialCreationOptions): Promise<PublicKeyCredential | null> {
    this.created.push(options);
    return this.createQueue.shift() ?? null;
  }

  async get(options: CredentialRequestOptions): Promise<PublicKeyCredential | null> {
    this.got.push(options);
    return this.getQueue.shift() ?? null;
  }
}

function fakeCredential(prf: { first?: Uint8Array; second?: Uint8Array } | undefined, id = CREDENTIAL_ID) {
  return {
    id: base64url(id),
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
    getClientExtensionResults: () => (prf ? { prf: { results: prf } } : {}),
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

function fakeApi(env: WalletEnv) {
  const rpId = RP_IDS[env];
  return {
    config: jest.fn(async () => ({ families: BITCOIN_ONLY })),
    registerBegin: jest.fn(async () => ({
      rp: { name: 'DFX', id: rpId },
      user: { id: USER_HANDLE, name: USER_HANDLE, displayName: USER_HANDLE },
      challenge: 'A'.repeat(64),
      pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      rpId,
      rpName: 'DFX',
      challengeId: '11111111-1111-4111-8111-111111111111',
      userHandle: USER_HANDLE,
    })),
    registerFinish: jest.fn(async (_request: Record<string, unknown>) => ({
      token: 'register-token',
      accountId: ACCOUNT,
    })),
    authenticateBegin: jest.fn(async (_credentialId?: string) => ({
      challenge: 'B'.repeat(64),
      rpId,
      challengeId: '22222222-2222-4222-8222-222222222222',
    })),
    authenticateFinish: jest.fn(async () => ({ token: 'login-token', accountId: ACCOUNT })),
    walletSeed: jest.fn(
      async (_token?: string): Promise<unknown> => ({ seedProtection: 'password', walletSeed: null }),
    ),
    addresses: jest.fn(async (): Promise<WalletAddress[]> => []),
    upsertAddress: jest.fn(async (request: unknown) => request),
  };
}

function setup(options: { env?: WalletEnv; activation?: boolean; api?: WalletApi } = {}) {
  const env = options.env ?? 'stg';
  const api = fakeApi(env);
  const credentials = new FakeCredentials();
  const signalUnknown = jest.fn();
  const win = {
    location: { hostname: RP_IDS[env] },
    navigator: { userAgent: 'TestBrowser/1.0', userActivation: { isActive: options.activation ?? true } },
    PublicKeyCredential: { signalUnknownCredential: signalUnknown },
  } as unknown as CeremonyWindow;
  const cache = new CredentialCache(new MemoryStorage(), 'dfx.wallet.credentials.v1', RP_IDS[env]);
  const ceremonies = new PasskeyCeremonies(env, credentials, win);
  const flow = new WalletApiAuth({
    api: options.api ?? (api as unknown as WalletApi),
    ceremonies,
    env,
    cache,
  });
  return { api, credentials, cache, ceremonies, flow, signalUnknown };
}

function requestOptions(credentials: FakeCredentials, index: number): PublicKeyCredentialRequestOptions {
  return credentials.got[index].publicKey as PublicKeyCredentialRequestOptions;
}

function stepUpOptions(overrides: Partial<WalletSeedPasswordBeginResponse> = {}): WalletSeedPasswordBeginResponse {
  return {
    challenge: 'Q'.repeat(43),
    challengeId: '44444444-4444-4444-8444-444444444444',
    rpId: RP_IDS.stg,
    userVerification: 'required',
    allowCredentials: [{ id: base64url(CREDENTIAL_ID), type: 'public-key' }],
    ...overrides,
  };
}

/** A fast stand-in for Argon2id that keeps every key it derived, so the tests can look for them in the bodies. */
function recordingArgon(): Argon2idFunction & { keys: Uint8Array[] } {
  const fn = (async (password: Uint8Array, salt: Uint8Array) => {
    const output = sha256(concatBytes(password, new Uint8Array([0]), salt));
    fn.keys.push(output.slice());
    return output;
  }) as Argon2idFunction & { keys: Uint8Array[] };
  fn.keys = [];
  return fn;
}

afterEach(() => jest.restoreAllMocks());

describe('WalletApiAuth.register({ allowPassword: true })', () => {
  it('registers a passkey without PRF as a locked password account', async () => {
    const { api, credentials, cache, flow, signalUnknown } = setup();
    credentials.createQueue.push(fakeCredential(undefined));
    credentials.getQueue.push(fakeCredential(undefined));

    const result = await flow.register({ walletName: 'Savings', allowPassword: true });

    expect(result).toEqual({
      token: 'register-token',
      accountId: ACCOUNT,
      // The passkey of the session, which a transaction confirmation is pinned to (wallet-api does not name it).
      credentialId: 'CQkJ',
      families: BITCOIN_ONLY,
      state: 'locked',
      addresses: [],
    });
    expect(api.registerFinish).toHaveBeenCalledTimes(1);
    const request = api.registerFinish.mock.calls[0][0];
    expect(Object.keys(request).sort()).toEqual(['challengeId', 'response', 'seedProtection']);
    expect(request).toMatchObject({ challengeId: '11111111-1111-4111-8111-111111111111', seedProtection: 'password' });
    // The passkey is named as asked; both taps ran, and nothing is derived, cached or registered.
    const created = credentials.created[0].publicKey as PublicKeyCredentialCreationOptions;
    expect(created.user.name).toBe('Savings');
    expect(credentials.got).toHaveLength(1);
    expect(api.addresses).not.toHaveBeenCalled();
    expect(api.upsertAddress).not.toHaveBeenCalled();
    expect(cache.list()).toEqual([]);
    expect(signalUnknown).not.toHaveBeenCalled();
  });

  it('sends no password, PRF output or seed in the registration', async () => {
    const { api, credentials, flow } = setup();
    credentials.createQueue.push(fakeCredential(undefined));
    // An authenticator that gives a second output but no first one still makes a password account.
    credentials.getQueue.push(fakeCredential({ second: PRF_SECOND }));

    await expect(flow.register({ allowPassword: true })).resolves.toMatchObject({ state: 'locked' });

    const body = JSON.stringify(api.registerFinish.mock.calls[0][0]);
    expect(body).not.toMatch(/"prf"/);
    for (const spelling of byteSpellings(PRF_SECOND)) expect(body).not.toContain(spelling);
    expect(body).not.toMatch(/"(password|passphrase|key|seed|mnemonic|prfOutput)"\s*:/i);
    expect(body).not.toContain(fixture.vectors[0].mnemonic);
  });

  it('registers a prf account as without the flag when the passkey gives PRF output', async () => {
    const { api, credentials, flow } = setup();
    credentials.createQueue.push(fakeCredential({ first: PRF }));
    credentials.getQueue.push(fakeCredential({ first: PRF }));

    const result = await flow.register({ walletName: 'Main', allowPassword: true });

    expect(result.state).toBe('unlocked');
    expect(result.keys?.mnemonic()).toBe(fixture.vectors[0].mnemonic);
    expect(api.registerFinish.mock.calls[0][0]).not.toHaveProperty('seedProtection');
    const body = JSON.stringify(api.registerFinish.mock.calls[0][0]);
    for (const spelling of byteSpellings(PRF)) expect(body).not.toContain(spelling);
  });

  it('still refuses a passkey without PRF when the flag is not set', async () => {
    const { api, credentials, flow, signalUnknown } = setup();
    credentials.createQueue.push(fakeCredential(undefined));
    credentials.getQueue.push(fakeCredential(undefined));

    await expect(flow.register({ walletName: 'Savings' })).rejects.toMatchObject({ code: 'prf-unavailable' });
    expect(api.registerFinish).not.toHaveBeenCalled();
    expect(signalUnknown).toHaveBeenCalledWith(expect.objectContaining({ credentialId: base64url(CREDENTIAL_ID) }));
  });

  it('refuses a passkey that gave PRF output on create() but none on the confirming tap', async () => {
    const { api, credentials, flow, signalUnknown } = setup();
    credentials.createQueue.push(fakeCredential({ first: PRF }));
    credentials.getQueue.push(fakeCredential(undefined));

    await expect(flow.register({ allowPassword: true })).rejects.toMatchObject({ code: 'prf-unavailable' });
    expect(api.registerFinish).not.toHaveBeenCalled();
    expect(signalUnknown).toHaveBeenCalledWith(expect.objectContaining({ credentialId: base64url(CREDENTIAL_ID) }));
  });

  it('refuses a confirmation without an assertion', async () => {
    const { api, credentials, flow, signalUnknown } = setup();
    credentials.createQueue.push(fakeCredential(undefined));
    credentials.getQueue.push(null);

    await expect(flow.register({ allowPassword: true })).rejects.toMatchObject({ code: 'prf-unavailable' });
    expect(api.registerFinish).not.toHaveBeenCalled();
    expect(signalUnknown).toHaveBeenCalledWith(expect.objectContaining({ credentialId: base64url(CREDENTIAL_ID) }));
  });

  it('drops the new passkey when wallet-api has the switch off', async () => {
    const { api, credentials, flow, signalUnknown } = setup();
    credentials.createQueue.push(fakeCredential(undefined));
    credentials.getQueue.push(fakeCredential(undefined));
    const disabled = new ApiException(403, 'WalletFeatureDisabled');
    api.registerFinish.mockRejectedValueOnce(disabled);

    await expect(flow.register({ allowPassword: true })).rejects.toBe(disabled);
    expect(api.authenticateBegin).not.toHaveBeenCalled();
    expect(signalUnknown).toHaveBeenCalledWith(expect.objectContaining({ credentialId: base64url(CREDENTIAL_ID) }));
  });

  it('recovers a lost finish answer by a login of the new passkey and stays locked', async () => {
    const { api, credentials, flow, signalUnknown } = setup();
    credentials.createQueue.push(fakeCredential(undefined));
    credentials.getQueue.push(fakeCredential(undefined), fakeCredential(undefined));
    api.registerFinish.mockRejectedValueOnce(new Error('socket closed'));

    const result = await flow.register({ allowPassword: true });

    expect(result).toEqual({
      token: 'login-token',
      accountId: ACCOUNT,
      credentialId: 'CQkJ',
      families: BITCOIN_ONLY,
      state: 'locked',
      addresses: [],
    });
    expect(api.authenticateBegin).toHaveBeenCalledWith(base64url(CREDENTIAL_ID));
    expect(api.addresses).not.toHaveBeenCalled();
    expect(signalUnknown).not.toHaveBeenCalled();
  });

  it('passes on a failed recovery of a password registration', async () => {
    const { api, credentials, flow } = setup();
    credentials.createQueue.push(fakeCredential(undefined));
    credentials.getQueue.push(fakeCredential(undefined), fakeCredential(undefined));
    api.registerFinish.mockRejectedValueOnce(new ApiException(503, 'ServiceUnavailable'));
    const failure = new ApiException(500, 'Internal server error');
    api.authenticateFinish.mockRejectedValueOnce(failure);

    await expect(flow.register({ allowPassword: true })).rejects.toBe(failure);
  });
});

describe('WalletApiAuth.seedPasswordAssertion', () => {
  it('signs the step-up with the only allowed passkey, without PRF results and without a fresh activation', async () => {
    const { credentials, flow } = setup({ activation: false });
    credentials.getQueue.push(fakeCredential({ first: PRF, second: PRF_SECOND }));

    const response = await flow.seedPasswordAssertion(stepUpOptions());

    const options = requestOptions(credentials, 0);
    expect(base64url(new Uint8Array(options.challenge as ArrayBuffer))).toBe('Q'.repeat(43));
    expect(options.rpId).toBe(RP_IDS.stg);
    expect(new Uint8Array(options.allowCredentials?.[0].id as ArrayBuffer)).toEqual(CREDENTIAL_ID);
    expect(response).toMatchObject({ rawId: base64url(CREDENTIAL_ID), type: 'public-key' });
    expect(response.clientExtensionResults).toEqual({});
    const text = JSON.stringify(response);
    for (const spelling of [...byteSpellings(PRF), ...byteSpellings(PRF_SECOND)]) expect(text).not.toContain(spelling);
  });

  it('lets the authenticator choose without allowed passkeys and pins the one it is given', async () => {
    const { credentials, flow } = setup();
    credentials.getQueue.push(fakeCredential(undefined, OTHER_ID), fakeCredential(undefined, OTHER_ID));

    await expect(
      flow.seedPasswordAssertion(stepUpOptions({ allowCredentials: undefined, rpId: undefined })),
    ).resolves.toMatchObject({ rawId: base64url(OTHER_ID) });
    expect(requestOptions(credentials, 0).allowCredentials).toBeUndefined();

    await expect(flow.seedPasswordAssertion(stepUpOptions({ allowCredentials: [] }), OTHER_ID)).resolves.toMatchObject({
      rawId: base64url(OTHER_ID),
    });
    expect(new Uint8Array(requestOptions(credentials, 1).allowCredentials?.[0].id as ArrayBuffer)).toEqual(OTHER_ID);
  });

  it('refuses another passkey than the one it pinned', async () => {
    const { credentials, flow } = setup();
    credentials.getQueue.push(fakeCredential(undefined, OTHER_ID));

    await expect(flow.seedPasswordAssertion(stepUpOptions())).rejects.toMatchObject({ code: 'credential-mismatch' });
  });

  it('refuses a passkey the options do not allow', async () => {
    const { credentials, flow } = setup();
    const allowCredentials = [
      { id: base64url(CREDENTIAL_ID), type: 'public-key' as const },
      { id: base64url(new Uint8Array([4])), type: 'public-key' as const },
    ];
    credentials.getQueue.push(fakeCredential(undefined, OTHER_ID));

    await expect(flow.seedPasswordAssertion(stepUpOptions({ allowCredentials }))).rejects.toMatchObject({
      code: 'credential-mismatch',
    });
    expect(requestOptions(credentials, 0).allowCredentials).toBeUndefined();
  });

  it('refuses options of another RP ID before the authenticator is asked', async () => {
    const { credentials, flow } = setup();

    await expect(flow.seedPasswordAssertion(stepUpOptions({ rpId: 'evil.example' }))).rejects.toMatchObject({
      code: 'wrong-origin',
    });
    expect(credentials.got).toHaveLength(0);
  });

  it('wipes the PRF outputs of the assertion', async () => {
    const prfOutput = PRF.slice();
    const prfSecond = PRF_SECOND.slice();
    const assertion: SeedAssertion = {
      credentialId: CREDENTIAL_ID,
      assertion: { id: base64url(CREDENTIAL_ID), clientExtensionResults: {} },
      prfOutput,
      prfSecond,
      backupEligible: false,
      backedUp: false,
    };
    const ceremonies = { rpId: RP_IDS.stg, assert: jest.fn(async () => assertion) };
    const flow = new WalletApiAuth({
      api: fakeApi('stg') as unknown as WalletApi,
      ceremonies: ceremonies as unknown as PasskeyCeremonies,
      env: 'loc',
    });

    await expect(flow.seedPasswordAssertion(stepUpOptions())).resolves.toBe(assertion.assertion);
    expect(ceremonies.assert).toHaveBeenCalledWith({
      challenge: expect.any(Uint8Array),
      credentialId: CREDENTIAL_ID,
      continueCeremony: true,
    });
    expect(prfOutput.every((byte) => byte === 0)).toBe(true);
    expect(prfSecond.every((byte) => byte === 0)).toBe(true);
  });

  it('changes the password with the step-up and sends neither password, key, PRF output nor seed', async () => {
    const server = new FakeWalletServer();
    const { credentials, flow } = setup({ api: server.api });
    const argon = recordingArgon();
    // Real randomness, recorded: the first draw of create() is the 16 bytes of entropy of the seed.
    const draws: Uint8Array[] = [];
    const random = {
      bytes: (length: number) => {
        const bytes = globalThis.crypto.getRandomValues(new Uint8Array(length));
        draws.push(bytes.slice());
        return bytes;
      },
      uuid: () => globalThis.crypto.randomUUID(),
    };
    const wallet = new PasswordWallet(
      { api: server.api, bitcoinNetwork: 'testnet4', argon2id: argon, random },
      { token: 'wallet-token', walletAccountId: ACCOUNT },
    );
    const ring = await wallet.create(PASSWORD);
    const mnemonic = ring.mnemonic();
    const entropy = draws[0];
    expect(entropy).toHaveLength(16);
    credentials.getQueue.push(fakeCredential({ first: PRF, second: PRF_SECOND }));

    await wallet.changePassword({
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
      assert: (options) => flow.seedPasswordAssertion(options),
    });

    expect(server.passwordChange).toMatchObject({ challengeId: 'challenge-1', response: { type: 'public-key' } });
    expect((server.passwordChange?.response as { clientExtensionResults: unknown }).clientExtensionResults).toEqual({});
    await expect(wallet.unlock(NEW_PASSWORD)).resolves.toBeDefined();
    const bodies = server.requests.map((request) => request.body ?? '').join('\n');
    expect(bodies).not.toContain(PASSWORD);
    expect(bodies).not.toContain(NEW_PASSWORD);
    expect(bodies).not.toContain(mnemonic);
    expect(bodies).not.toMatch(/"prf"/);
    // Two derivations at least: the password of create() and the new one of the change.
    expect(argon.keys.length).toBeGreaterThanOrEqual(2);
    const secrets = [PRF, PRF_SECOND, entropy, ...argon.keys];
    for (const spelling of secrets.flatMap(byteSpellings)) expect(bodies).not.toContain(spelling);
  });
});

describe('WalletApiAuth.login without user activation', () => {
  it.each([
    ['a prf account', 'prf', 'unlocked'],
    ['a password account', 'password', 'locked'],
  ])('signs in to %s when the caller asks for it, and not otherwise', async (_label, seedProtection, state) => {
    const { api, credentials, flow } = setup({ activation: false });
    api.walletSeed.mockResolvedValue({ seedProtection, walletSeed: null });

    for (const refused of [flow.login(), flow.login(undefined, {}), flow.login(CREDENTIAL_ID)]) {
      await expect(refused).rejects.toMatchObject({ code: 'user-activation-missing' });
    }
    await expect(flow.login(undefined, { withoutUserActivation: false })).rejects.toMatchObject({
      code: 'user-activation-missing',
    });
    expect(credentials.got).toHaveLength(0);

    credentials.getQueue.push(fakeCredential({ first: PRF }));
    await expect(flow.login(undefined, { withoutUserActivation: true })).resolves.toMatchObject({ state });
    expect(credentials.got).toHaveLength(1);
  });

  it("passes on the browser's own refusal", async () => {
    const { credentials, flow } = setup({ activation: false });
    const refusal = Object.assign(new Error('The operation is not allowed'), { name: 'NotAllowedError' });
    jest.spyOn(credentials, 'get').mockRejectedValue(refusal);
    await expect(flow.login(undefined, { withoutUserActivation: true })).rejects.toBe(refusal);
  });

  it('never registers a passkey without user activation', async () => {
    const { credentials, flow } = setup({ activation: false });
    await expect(flow.register({ allowPassword: true })).rejects.toMatchObject({ code: 'user-activation-missing' });
    expect(credentials.created).toHaveLength(0);
  });
});

describe('WalletApiAuth.login of a password account', () => {
  it('stays locked when the passkey gives PRF output, and derives, registers and caches nothing', async () => {
    const { api, credentials, cache, flow } = setup();
    credentials.getQueue.push(fakeCredential({ first: PRF, second: PRF_SECOND }));

    const result = await flow.login();

    expect(result).toEqual({
      token: 'login-token',
      accountId: ACCOUNT,
      credentialId: 'CQkJ',
      families: BITCOIN_ONLY,
      state: 'locked',
      addresses: [],
    });
    expect(api.walletSeed).toHaveBeenCalledWith('login-token');
    expect(api.addresses).not.toHaveBeenCalled();
    expect(api.upsertAddress).not.toHaveBeenCalled();
    expect(cache.list()).toEqual([]);
  });

  it('wipes the PRF outputs it does not use', async () => {
    const prfOutput = PRF.slice();
    const prfSecond = PRF_SECOND.slice();
    const api = fakeApi('stg');
    const ceremonies = {
      rpId: RP_IDS.stg,
      assert: jest.fn(
        async (): Promise<SeedAssertion> => ({
          credentialId: CREDENTIAL_ID,
          assertion: { id: base64url(CREDENTIAL_ID) },
          prfOutput,
          prfSecond,
          backupEligible: false,
          backedUp: false,
        }),
      ),
    };
    const flow = new WalletApiAuth({
      api: api as unknown as WalletApi,
      ceremonies: ceremonies as unknown as PasskeyCeremonies,
      env: 'loc',
    });

    await expect(flow.login()).resolves.toMatchObject({ state: 'locked' });
    expect(prfOutput.every((byte) => byte === 0)).toBe(true);
    expect(prfSecond.every((byte) => byte === 0)).toBe(true);

    // A failed read of the seed protection wipes them as well and stands.
    prfOutput.set(PRF);
    prfSecond.set(PRF_SECOND);
    const failure = new ApiException(500, 'Internal server error');
    api.walletSeed.mockRejectedValueOnce(failure);
    await expect(flow.login()).rejects.toBe(failure);
    expect(prfOutput.every((byte) => byte === 0)).toBe(true);
    expect(prfSecond.every((byte) => byte === 0)).toBe(true);
    expect(api.addresses).not.toHaveBeenCalled();
  });

  it.each([
    ['the switch is off', new ApiException(403, 'Feature disabled', 'WalletFeatureDisabled')],
    ['wallet-api does not know the route', new ApiException(404, 'Cannot GET /v1/wallet/seed', 'NotFound')],
  ])('opens a prf account when %s', async (_label, refusal) => {
    const { api, credentials, flow } = setup();
    api.walletSeed.mockRejectedValueOnce(refusal);
    credentials.getQueue.push(fakeCredential({ first: PRF }));

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(result.keys?.mnemonic()).toBe(fixture.vectors[0].mnemonic);
    expect(api.upsertAddress).toHaveBeenCalledTimes(1);
  });

  it('opens a prf account as before', async () => {
    const { api, credentials, flow } = setup();
    api.walletSeed.mockResolvedValueOnce({ seedProtection: 'prf', walletSeed: null });
    credentials.getQueue.push(fakeCredential({ first: PRF }));

    await expect(flow.login()).resolves.toMatchObject({ state: 'unlocked' });
  });

  it('asks nothing about the seed protection without PRF output', async () => {
    const { api, credentials, flow } = setup();
    credentials.getQueue.push(fakeCredential(undefined));

    await expect(flow.login()).resolves.toMatchObject({ state: 'locked', addresses: [] });
    expect(api.walletSeed).not.toHaveBeenCalled();
  });

  it('stores the Spark address of the ring the password opened with the proof of its identity for the account', async () => {
    const { api, credentials, flow } = setup();
    api.config.mockResolvedValue({ families: { bitcoin: true, spark: true, evm: false } });
    const challenges = identityChallenges(ACCOUNT);
    const withChallenges = Object.assign(api, { sparkIdentityChallenge: challenges });
    credentials.getQueue.push(fakeCredential(undefined));
    const session = await flow.login();
    expect(session).toMatchObject({ state: 'locked', accountId: ACCOUNT });
    // The ring PasswordWallet.unlock returns: a seed of its own, the same key derivation as after a PRF login.
    const ring = KeyRing.fromMnemonic(fixture.vectors[1].mnemonic, { bitcoinNetwork: 'regtest', env: 'loc' });

    await flow.syncAddresses(session.token, ring, undefined, session.accountId);

    const identity = fixture.vectors[1].spark.identityPublicKey;
    expect(challenges).toHaveBeenCalledWith({ identityPublicKey: identity, purpose: 'address' }, 'login-token');
    const spark = withChallenges.upsertAddress.mock.calls
      .map((call) => call[0] as { chain: string; address: string; challenge?: string; signature?: string })
      .find((request) => request.chain === 'spark');
    expect(spark).toMatchObject({ address: fixture.vectors[1].spark.address, challenge: FAKE_CHALLENGE });
    const message = new TextEncoder().encode(serverProofMessage('address', ACCOUNT, identity, FAKE_CHALLENGE));
    expect(secp256k1.verify(hexToBytes(spark!.signature!), sha256(message), hexToBytes(identity))).toBe(true);
  });
});

describe('PendingSeedPasskey.confirm({ allowPassword: true })', () => {
  it('returns a password passkey without PRF fields', async () => {
    const { credentials, ceremonies } = setup();
    credentials.createQueue.push(fakeCredential(undefined));
    credentials.getQueue.push(fakeCredential(undefined));
    const pending = await ceremonies.createCredential({ challenge: new Uint8Array(32).fill(1) });

    const created = (await pending.confirm({ allowPassword: true })) as CreatedPasswordPasskey;

    expect(created.credentialId).toEqual(CREDENTIAL_ID);
    expect(created).not.toHaveProperty('prfOutput');
    expect(created).not.toHaveProperty('prfSecond');
    expect(created).toMatchObject({ attachment: 'platform', transports: ['internal'] });
  });
});
