import type { WalletAddress, WalletApi, WalletFamilies } from '@dfx.swiss/core';
import { ApiException } from '@dfx.swiss/core';
import fixture from './fixtures/derivation-v1.json';
import { WALLET_API_BITCOIN_BLOCKCHAINS, walletApiBitcoinNetwork } from '../config/wallet-api';
import { KeyRing } from '../derivation/keyring';
import { PasskeyCeremonies } from '../passkey/ceremonies';
import type { CeremonyCredentials, CeremonyWindow } from '../passkey/ceremonies';
import { CredentialCache } from '../passkey/credential-cache';
import { InvalidWalletNameError } from '../passkey/errors';
import { PasskeyRefusedError } from '../session/passkey-auth';
import { WalletApiAuth } from '../session/wallet-api-auth';
import * as bytes from '../util/bytes';
import { isWalletError as isPublicWalletError } from '../index';
import { FAKE_CHALLENGE, identityChallenges } from './spark/fake-signers';

const RP_ID = 'stg-app.dfx.swiss';
const PRF = hexToBytes(fixture.vectors[0].prfOutput);
const OTHER_PRF = hexToBytes(fixture.vectors[1].prfOutput);
const CREDENTIAL_ID = new Uint8Array([9, 9, 9]);
const USER_HANDLE = 'MDAwMDAwMDAtMDAwMC00MDAwLTgwMDAtMDAwMDAwMDAwMDAw';

const OWN = KeyRing.fromMnemonic(fixture.vectors[0].mnemonic, { bitcoinNetwork: 'regtest', env: 'stg' });
const OTHER = KeyRing.fromMnemonic(fixture.vectors[1].mnemonic, { bitcoinNetwork: 'regtest', env: 'stg' });
const OWN_BITCOIN = OWN.bitcoinAddress(0, 0).address;
const OTHER_BITCOIN = OTHER.bitcoinAddress(0, 0).address;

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

function fakeWindow(): CeremonyWindow & { signalUnknown: jest.Mock } {
  const signalUnknown = jest.fn();
  return {
    location: { hostname: RP_ID },
    navigator: { userAgent: 'TestBrowser/1.0', userActivation: { isActive: true } },
    PublicKeyCredential: { signalUnknownCredential: signalUnknown },
    signalUnknown,
  } as CeremonyWindow & { signalUnknown: jest.Mock };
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

function fakeApi(families: WalletFamilies, stored: WalletAddress[] = []) {
  return {
    config: jest.fn(async () => ({ families })),
    registerBegin: jest.fn(async () => ({
      rp: { name: 'DFX', id: RP_ID },
      user: { id: USER_HANDLE, name: USER_HANDLE, displayName: USER_HANDLE },
      challenge: 'A'.repeat(64),
      pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
        authenticatorAttachment: 'platform',
      },
      rpId: RP_ID,
      rpName: 'DFX',
      challengeId: '11111111-1111-4111-8111-111111111111',
      userHandle: USER_HANDLE,
    })),
    registerFinish: jest.fn(async () => ({ token: 'register-token', accountId: 'account-1' })),
    authenticateBegin: jest.fn(async () => ({
      challenge: 'B'.repeat(64),
      rpId: RP_ID,
      challengeId: '22222222-2222-4222-8222-222222222222',
    })),
    authenticateFinish: jest.fn(async () => ({ token: 'login-token', accountId: 'account-1' })),
    walletSeed: jest.fn(async () => ({ seedProtection: 'prf', walletSeed: null })),
    addresses: jest.fn(async () => stored.slice()),
    sparkIdentityChallenge: identityChallenges('account-1'),
    // As wallet-api: the stored address is chain and address; a proof is checked and not stored.
    upsertAddress: jest.fn(async ({ chain, address }: WalletAddress) => {
      stored.push({ chain, address });
      return { chain, address };
    }),
    revokeBegin: jest.fn(async () => ({
      challenge: 'C'.repeat(64),
      rpId: RP_ID,
      challengeId: '33333333-3333-4333-8333-333333333333',
      allowCredentials: [{ id: base64url(CREDENTIAL_ID), type: 'public-key' }],
    })),
    revokeFinish: jest.fn(async () => ({ revokedAt: '2026-11-28T00:00:00.000Z' })),
    credentials: jest.fn(async () => []),
  };
}

/** The Spark address as it is stored: with the proof of its identity (a challenge and its signature). */
const SPARK_WITH_PROOF = {
  chain: 'spark',
  address: fixture.vectors[0].spark.address,
  challenge: FAKE_CHALLENGE,
  signature: expect.stringMatching(/^[0-9a-f]{128}$/),
};

const BITCOIN_ONLY: WalletFamilies = { bitcoin: true, spark: false, evm: false };
const ALL: WalletFamilies = { bitcoin: true, spark: true, evm: true };

function setup(families = BITCOIN_ONLY, stored: WalletAddress[] = [], spark?: boolean) {
  const api = fakeApi(families, stored);
  const credentials = new FakeCredentials();
  const win = fakeWindow();
  const cache = new CredentialCache(new MemoryStorage(), 'dfx.wallet.credentials.v1', RP_ID);
  const flow = new WalletApiAuth({
    api: api as unknown as WalletApi,
    ceremonies: new PasskeyCeremonies('stg', credentials, win),
    env: 'stg',
    cache,
    ...(spark === undefined ? {} : { spark }),
  });
  return { api, credentials, cache, flow, signalUnknown: win.signalUnknown };
}

afterEach(() => jest.restoreAllMocks());

describe('slot key of the imported seeds (M-03 part B)', () => {
  const SECOND = new Uint8Array(32).fill(0x5e);
  /** A credential whose PRF results carry `first` and/or `second`. */
  const withResults = (results: { first?: Uint8Array; second?: Uint8Array }): PublicKeyCredential =>
    ({
      ...(fakeCredential(undefined) as object),
      getClientExtensionResults: () => ({ prf: { results } }),
    }) as unknown as PublicKeyCredential;

  it('derives it at login from the second PRF output, for this account and passkey', async () => {
    const { credentials, flow } = setup();
    const second = SECOND.slice();
    credentials.nextGet = withResults({ first: PRF, second });
    const result = await flow.login();
    expect(result.state).toBe('unlocked');
    expect(result.slotKey).toMatchObject({
      kind: 'passkey-prf',
      walletAccountId: 'account-1',
      credentialId: base64url(CREDENTIAL_ID),
    });
    expect(result.slotKey?.key.extractable).toBe(false);
  });

  it('signs in without imports when the second output cannot be used', async () => {
    const { credentials, flow } = setup();
    const short = new Uint8Array(16).fill(7);
    credentials.nextGet = withResults({ first: PRF, second: short });
    const result = await flow.login();
    expect(result.state).toBe('unlocked');
    expect(result).not.toHaveProperty('slotKey');
  });

  it('has none without a second output, and drops the second output of a passkey without the first', async () => {
    const { credentials, flow } = setup();
    credentials.nextGet = withResults({ first: PRF });
    expect(await flow.login()).not.toHaveProperty('slotKey');
    credentials.nextGet = withResults({ second: SECOND.slice() });
    const locked = await flow.login();
    expect(locked.state).toBe('locked');
    expect(locked).not.toHaveProperty('slotKey');
  });

  it('derives it at registration from the confirming tap', async () => {
    const { credentials, flow } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = withResults({ first: PRF, second: SECOND.slice() });
    const result = await flow.register();
    expect(result.slotKey).toMatchObject({ walletAccountId: 'account-1' });
  });

  // The passkey that opened the session, which wallet-api does not name: a transaction confirmation is pinned to it.
  it('names the passkey of the session in every result of login and register', async () => {
    const { credentials, flow } = setup();
    credentials.nextGet = withResults({ first: PRF });
    expect((await flow.login()).credentialId).toBe(base64url(CREDENTIAL_ID));
    credentials.nextGet = withResults({});
    const locked = await flow.login();
    expect(locked).toMatchObject({ state: 'locked', credentialId: base64url(CREDENTIAL_ID) });
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = withResults({ first: PRF });
    expect((await flow.register()).credentialId).toBe(base64url(CREDENTIAL_ID));
  });

  it('derives it at unlock only with the account and a matching seed', async () => {
    const { credentials, flow } = setup();
    credentials.nextGet = withResults({ first: PRF });
    await flow.login();

    credentials.nextGet = withResults({ first: PRF, second: SECOND.slice() });
    expect((await flow.unlock('account-1')).slotKey).toMatchObject({ walletAccountId: 'account-1' });

    credentials.nextGet = withResults({ first: PRF, second: SECOND.slice() });
    const withoutAccount = await flow.unlock();
    expect(withoutAccount).toMatchObject({ state: 'unlocked' });
    expect(withoutAccount).not.toHaveProperty('slotKey');

    credentials.nextGet = withResults({ first: OTHER_PRF, second: SECOND.slice() });
    const mismatch = await flow.unlock('account-1');
    expect(mismatch.state).toBe('seed-mismatch');
    expect(mismatch).not.toHaveProperty('slotKey');

    credentials.nextGet = withResults({ second: SECOND.slice() });
    expect(await flow.unlock('account-1')).toEqual({ state: 'locked' });
  });

  it('asks for the second PRF input only where a session uses imports', async () => {
    const { credentials, flow } = setup();
    const evalOf = (options: CredentialRequestOptions | undefined) =>
      Object.keys((options?.publicKey?.extensions as { prf: { eval: object } }).prf.eval);
    credentials.nextGet = withResults({ first: PRF });
    await flow.login();
    expect(evalOf(credentials.got[credentials.got.length - 1])).toEqual(['first', 'second']);
    await flow.exportMnemonic();
    expect(evalOf(credentials.got[credentials.got.length - 1])).toEqual(['first']);
    await flow.revoke('login-token');
    expect(evalOf(credentials.got[credentials.got.length - 1])).toEqual(['first']);
    await flow.unlock();
    expect(evalOf(credentials.got[credentials.got.length - 1])).toEqual(['first']);
    await flow.unlock('account-1');
    expect(evalOf(credentials.got[credentials.got.length - 1])).toEqual(['first', 'second']);
  });

  it('wipes both PRF outputs on every path that ends without a session', async () => {
    const wiped = jest.spyOn(bytes, 'wipeBytes');
    const outputs = () =>
      wiped.mock.calls
        .flat()
        .filter((entry): entry is Uint8Array => entry instanceof Uint8Array && entry.length === 32);

    // A login whose family request fails.
    let flow = setup();
    flow.api.config.mockRejectedValue(new Error('config down'));
    flow.credentials.nextGet = withResults({ first: PRF, second: SECOND });
    await expect(flow.flow.login()).rejects.toThrow('config down');
    expect(outputs()).toHaveLength(2);

    // A registration wallet-api refuses for good.
    wiped.mockClear();
    flow = setup();
    flow.api.registerFinish.mockRejectedValue(new ApiException(400, 'Cross-device', 'CrossDeviceRegistration'));
    flow.credentials.nextCreate = fakeCredential(PRF);
    flow.credentials.nextGet = withResults({ first: PRF, second: SECOND });
    await expect(flow.flow.register()).rejects.toBeDefined();
    expect(outputs()).toHaveLength(2);

    // A login whose passkey is another than the one asked for.
    wiped.mockClear();
    flow = setup();
    flow.credentials.nextGet = withResults({ first: PRF, second: SECOND });
    await expect(flow.flow.login(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({ code: 'credential-mismatch' });
    expect(outputs()).toHaveLength(2);
    wiped.mockRestore();
  });

  it('stays locked at unlock for a passkey this device does not know', async () => {
    const { credentials, flow } = setup();
    credentials.nextGet = withResults({ first: PRF.slice(), second: SECOND.slice() });
    expect(await flow.unlock('account-1')).toEqual({ state: 'locked' });
  });
});

describe('network', () => {
  it('uses regtest outside PRD and maps the wallet-api blockchains', () => {
    expect(walletApiBitcoinNetwork('prd')).toBe('mainnet');
    expect(walletApiBitcoinNetwork('stg')).toBe('regtest');
    expect(walletApiBitcoinNetwork('dev')).toBe('regtest');
    expect(walletApiBitcoinNetwork('stg', ['dev'])).toBe('testnet4');
    expect(walletApiBitcoinNetwork('prd', ['prd'])).toBe('mainnet');
    expect(WALLET_API_BITCOIN_BLOCKCHAINS).toEqual({
      mainnet: 'Bitcoin',
      testnet4: 'BitcoinTestnet4',
      regtest: 'BitcoinRegtest',
    });
    expect(OWN_BITCOIN.startsWith('bcrt1q')).toBe(true);
  });
});

describe('WalletApiAuth.register', () => {
  it('registers Bitcoin only with the server options, without EVM or Spark derivation', async () => {
    const { api, credentials, cache, flow, signalUnknown } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    const evm = jest.spyOn(KeyRing.prototype, 'evm');
    const spark = jest.spyOn(KeyRing.prototype, 'sparkIdentity');

    const result = await flow.register();

    expect(result.state).toBe('unlocked');
    expect(result.token).toBe('register-token');
    expect(result.accountId).toBe('account-1');
    expect(result.families).toEqual(BITCOIN_ONLY);
    expect(result.keys?.bitcoinNetwork).toBe('regtest');
    expect(result.keys?.bitcoinAddress(0, 0).address).toBe(OWN_BITCOIN);

    const created = credentials.created[0].publicKey as PublicKeyCredentialCreationOptions;
    expect(new Uint8Array(created.challenge as ArrayBuffer)).toEqual(new Uint8Array(48));
    expect(base64url(new Uint8Array(created.user.id as ArrayBuffer))).toBe(USER_HANDLE);
    expect(created.rp.id).toBe(RP_ID);
    expect(created.authenticatorSelection?.authenticatorAttachment).toBe('platform');

    expect(api.registerFinish).toHaveBeenCalledWith({
      challengeId: '11111111-1111-4111-8111-111111111111',
      response: expect.objectContaining({ id: 'test-credential' }),
    });
    const sent = (api.registerFinish.mock.calls[0] as unknown[])[0] as { response: Record<string, unknown> };
    expect(JSON.stringify(sent.response)).not.toContain('prf');

    expect(api.upsertAddress).toHaveBeenCalledTimes(1);
    expect(api.upsertAddress).toHaveBeenCalledWith({ chain: 'bitcoin', address: OWN_BITCOIN }, 'register-token');
    expect(result.addresses).toEqual([{ chain: 'bitcoin', address: OWN_BITCOIN }]);
    expect(evm).not.toHaveBeenCalled();
    expect(spark).not.toHaveBeenCalled();

    expect(cache.list()).toEqual([
      expect.objectContaining({
        credentialId: base64url(CREDENTIAL_ID),
        state: 'active',
        seedCheckAddress: OWN_BITCOIN,
      }),
    ]);
    expect(signalUnknown).not.toHaveBeenCalled();
    expect(api.config).toHaveBeenCalledTimes(1);
  });

  it('names the passkey with the default label when no wallet name is given', async () => {
    const { credentials, flow } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);

    await flow.register({});

    const created = credentials.created[0].publicKey as PublicKeyCredentialCreationOptions;
    expect(created.user.name).toMatch(/^DFX Wallet \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(created.user.displayName).toBe(created.user.name);
    expect(base64url(new Uint8Array(created.user.id as ArrayBuffer))).toBe(USER_HANDLE);
  });

  it('names the passkey with the trimmed wallet name and keeps the server user handle', async () => {
    const { api, credentials, flow } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.register({ walletName: '  Holiday savings  ' });

    expect(result.state).toBe('unlocked');
    const created = credentials.created[0].publicKey as PublicKeyCredentialCreationOptions;
    expect(created.user.name).toBe('Holiday savings');
    expect(created.user.displayName).toBe('Holiday savings');
    expect(base64url(new Uint8Array(created.user.id as ArrayBuffer))).toBe(USER_HANDLE);
    expect(api.registerFinish).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '   '],
    ['too long', 'x'.repeat(65)],
    ['more than 64 UTF-8 bytes', '😀'.repeat(17)],
    ['a control character', 'Wallet\u0007'],
    ['a line separator', 'Wallet\u2028two'],
    ['a bidi override', '\u202etellaw'],
  ])('refuses a wallet name that is %s before wallet-api and the ceremony', async (_label, walletName) => {
    const { api, credentials, flow, signalUnknown } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);

    const result = flow.register({ walletName });

    await expect(result).rejects.toBeInstanceOf(InvalidWalletNameError);
    await expect(result).rejects.toMatchObject({ code: 'invalid-wallet-name' });
    expect(api.registerBegin).not.toHaveBeenCalled();
    expect(credentials.created).toHaveLength(0);
    expect(signalUnknown).not.toHaveBeenCalled();
  });

  it('registers EVM and Spark addresses only when their families are on', async () => {
    const { api, credentials, flow } = setup(ALL);
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);

    await flow.register();

    expect(api.upsertAddress.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
      { chain: 'bitcoin', address: OWN_BITCOIN },
      { chain: 'ethereum', address: fixture.vectors[0].evm[0].address },
      SPARK_WITH_PROOF,
    ]);
    // The proof is for this account and the purpose `address`.
    expect(api.sparkIdentityChallenge).toHaveBeenCalledWith(
      { identityPublicKey: fixture.vectors[0].spark.identityPublicKey, purpose: 'address' },
      'register-token',
    );
  });

  // The app's own switch of the Spark family (option `spark`): off, Spark is left out of the sign-in although
  // wallet-api has the family on, so no Spark address is stored, no identity proof is asked and no signer is loaded.
  it('leaves Spark out of register and login while the app switches it off, whatever wallet-api says', async () => {
    for (const spark of [false, true]) {
      const { api, credentials, flow } = setup(ALL, [], spark);
      credentials.nextCreate = fakeCredential(PRF);
      credentials.nextGet = fakeCredential(PRF);
      const registered = await flow.register();
      credentials.nextGet = fakeCredential(PRF);
      const loggedIn = await flow.login();
      const chains = api.upsertAddress.mock.calls.map((call) => ((call as unknown[])[0] as { chain: string }).chain);
      expect([spark, chains.includes('spark'), api.sparkIdentityChallenge.mock.calls.length > 0]).toEqual([
        spark,
        spark,
        spark,
      ]);
      expect([registered.families.spark, loggedIn.families.spark, (await flow.families()).spark]).toEqual([
        spark,
        spark,
        spark,
      ]);
      expect(chains.filter((chain) => chain !== 'spark')).toEqual(expect.arrayContaining(['bitcoin', 'ethereum']));
    }
  });

  it('drops the new credential when register/finish rejects it', async () => {
    const { api, credentials, cache, flow, signalUnknown } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    const failure = new ApiException(400, 'Challenge invalid', 'ChallengeInvalid');
    api.registerFinish.mockRejectedValueOnce(failure);

    await expect(flow.register()).rejects.toBe(failure);
    expect(signalUnknown).toHaveBeenCalledWith({ credentialId: base64url(CREDENTIAL_ID), rpId: RP_ID });
    expect(cache.list()).toEqual([]);
    expect(api.upsertAddress).not.toHaveBeenCalled();
  });

  it('logs the new credential in once when the finish answer was lost', async () => {
    const { api, credentials, flow, signalUnknown } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    api.registerFinish.mockRejectedValueOnce(new ApiException(0, 'Network error'));

    const result = await flow.register();

    expect(result.state).toBe('unlocked');
    expect(result.token).toBe('login-token');
    expect(api.authenticateBegin).toHaveBeenCalledWith(base64url(CREDENTIAL_ID));
    expect(api.authenticateFinish).toHaveBeenCalledWith({
      challengeId: '22222222-2222-4222-8222-222222222222',
      response: expect.objectContaining({ id: 'test-credential' }),
    });
    expect(signalUnknown).not.toHaveBeenCalled();
  });

  it('drops the credential when the lost registration was never stored', async () => {
    const { api, credentials, flow, signalUnknown } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    const lost = new ApiException(0, 'Network error');
    api.registerFinish.mockRejectedValueOnce(lost);
    api.authenticateFinish.mockRejectedValueOnce(new ApiException(404, 'Unknown', 'PasskeyCredentialNotFound'));

    await expect(flow.register()).rejects.toBe(lost);
    expect(signalUnknown).toHaveBeenCalled();
  });

  it('drops the credential on a definitive 409 refusal without a second ceremony', async () => {
    const { api, credentials, cache, flow, signalUnknown } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    const refusal = new ApiException(409, 'Cross-device registration', 'CrossDeviceRegistration');
    api.registerFinish.mockRejectedValueOnce(refusal);

    await expect(flow.register()).rejects.toBe(refusal);
    expect(api.authenticateBegin).not.toHaveBeenCalled();
    expect(api.authenticateFinish).not.toHaveBeenCalled();
    expect(signalUnknown).toHaveBeenCalledWith({ credentialId: base64url(CREDENTIAL_ID), rpId: RP_ID });
    expect(cache.list()).toEqual([]);
    expect(api.upsertAddress).not.toHaveBeenCalled();
  });

  it('drops the credential on a 409 without a code', async () => {
    const { api, credentials, flow, signalUnknown } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    const refusal = new ApiException(409, 'Conflict');
    api.registerFinish.mockRejectedValueOnce(refusal);

    await expect(flow.register()).rejects.toBe(refusal);
    expect(api.authenticateBegin).not.toHaveBeenCalled();
    expect(signalUnknown).toHaveBeenCalled();
  });

  it.each([
    ['a server error', new ApiException(503, 'Service unavailable')],
    ['a timeout', new ApiException(408, 'Request timeout')],
    ['an already stored credential', new ApiException(409, 'Already registered', 'PasskeyCredentialAlreadyRegistered')],
  ])('logs the new credential in once after %s', async (_name, failure) => {
    const { api, credentials, flow, signalUnknown } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    api.registerFinish.mockRejectedValueOnce(failure);

    const result = await flow.register();

    expect(result.state).toBe('unlocked');
    expect(result.token).toBe('login-token');
    expect(api.authenticateBegin).toHaveBeenCalledTimes(1);
    expect(api.authenticateBegin).toHaveBeenCalledWith(base64url(CREDENTIAL_ID));
    expect(signalUnknown).not.toHaveBeenCalled();
  });

  it.each([
    ['a lost answer', new ApiException(0, 'Network error')],
    ['an already stored credential', new ApiException(409, 'Already registered', 'PasskeyCredentialAlreadyRegistered')],
  ])('reads the stored addresses after %s and registers nothing over another seed', async (_name, failure) => {
    const { api, credentials, cache, flow } = setup(ALL, [{ chain: 'bitcoin', address: OTHER_BITCOIN }]);
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    api.registerFinish.mockRejectedValueOnce(failure);

    const result = await flow.register();

    expect(result.state).toBe('seed-mismatch');
    expect(result.token).toBe('login-token');
    expect(result.addresses).toEqual([{ chain: 'bitcoin', address: OTHER_BITCOIN }]);
    expect(api.addresses).toHaveBeenCalledWith('login-token');
    expect(api.upsertAddress).not.toHaveBeenCalled();
    expect(cache.list()).toEqual([]);
  });

  it('passes the stored addresses of a recovered registration to the sync', async () => {
    const { api, credentials, flow } = setup(ALL, [{ chain: 'bitcoin', address: OWN_BITCOIN }]);
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    api.registerFinish.mockRejectedValueOnce(new ApiException(0, 'Network error'));

    const result = await flow.register();

    expect(result.state).toBe('unlocked');
    expect(api.addresses).toHaveBeenCalledWith('login-token');
    // Bitcoin is held already: only EVM and Spark are registered.
    expect(api.upsertAddress.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
      { chain: 'ethereum', address: fixture.vectors[0].evm[0].address },
      SPARK_WITH_PROOF,
    ]);
    expect(result.addresses).toEqual([
      { chain: 'bitcoin', address: OWN_BITCOIN },
      { chain: 'ethereum', address: fixture.vectors[0].evm[0].address },
      { chain: 'spark', address: fixture.vectors[0].spark.address },
    ]);
  });

  it('does not read the stored addresses after a successful finish', async () => {
    const { api, credentials, flow } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);

    await flow.register();

    expect(api.addresses).not.toHaveBeenCalled();
  });

  it('caches the seed check of an enabled family and derives no disabled one', async () => {
    const { credentials, cache, flow } = setup({ bitcoin: false, spark: false, evm: true });
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    const bitcoin = jest.spyOn(KeyRing.prototype, 'bitcoinAddress');
    const spark = jest.spyOn(KeyRing.prototype, 'sparkIdentity');

    const result = await flow.register();

    expect(result.addresses).toEqual([{ chain: 'ethereum', address: fixture.vectors[0].evm[0].address }]);
    expect(cache.list()).toEqual([
      expect.objectContaining({ state: 'active', seedCheckAddress: fixture.vectors[0].evm[0].address }),
    ]);
    expect(bitcoin).not.toHaveBeenCalled();
    expect(spark).not.toHaveBeenCalled();

    credentials.nextGet = fakeCredential(PRF);
    expect((await flow.unlock()).state).toBe('unlocked');
    credentials.nextGet = fakeCredential(OTHER_PRF);
    expect((await flow.unlock()).state).toBe('seed-mismatch');
  });

  it('caches the Spark identity as seed check when only Spark is on', async () => {
    const { credentials, cache, flow } = setup({ bitcoin: false, spark: true, evm: false });
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    const bitcoin = jest.spyOn(KeyRing.prototype, 'bitcoinAddress');
    const evm = jest.spyOn(KeyRing.prototype, 'evm');

    await flow.register();

    expect(cache.list()).toEqual([expect.objectContaining({ seedCheckAddress: fixture.vectors[0].spark.address })]);
    expect(bitcoin).not.toHaveBeenCalled();
    expect(evm).not.toHaveBeenCalled();

    credentials.nextGet = fakeCredential(PRF);
    expect((await flow.unlock()).state).toBe('unlocked');
    credentials.nextGet = fakeCredential(OTHER_PRF);
    expect((await flow.unlock()).state).toBe('seed-mismatch');
  });

  it('returns the re-read server state after a partial address registration', async () => {
    const stored: WalletAddress[] = [];
    const { api, credentials, flow } = setup(ALL, stored);
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    const failure = new ApiException(502, 'Bad gateway');
    api.upsertAddress
      .mockImplementationOnce(async (request: WalletAddress) => {
        stored.push(request);
        return { ...request };
      })
      .mockRejectedValueOnce(failure);

    const result = await flow.register();

    expect(result.state).toBe('unlocked');
    expect(result.addressSyncError).toBe(failure);
    expect(api.addresses).toHaveBeenCalledWith('register-token');
    expect(result.addresses).toEqual([{ chain: 'bitcoin', address: OWN_BITCOIN }]);
  });

  it('returns the partial progress when the server state cannot be re-read', async () => {
    const { api, credentials, flow } = setup(ALL);
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    const failure = new ApiException(502, 'Bad gateway');
    api.upsertAddress
      .mockImplementationOnce(async (request: WalletAddress) => ({ ...request }))
      .mockRejectedValueOnce(failure);
    api.addresses.mockRejectedValueOnce(new ApiException(0, 'Network error'));

    const result = await flow.register();

    expect(result.addressSyncError).toBe(failure);
    expect(result.addresses).toEqual([{ chain: 'bitcoin', address: OWN_BITCOIN }]);
  });

  it('keeps the session when the address registration fails', async () => {
    const { api, credentials, flow } = setup();
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    const failure = new ApiException(502, 'Bad gateway');
    api.upsertAddress.mockRejectedValueOnce(failure);

    const result = await flow.register();
    expect(result.state).toBe('unlocked');
    expect(result.addressSyncError).toBe(failure);
    expect(result.addresses).toEqual([]);
  });

  it('registers from localhost against the RP ID localhost that STG answers for it', async () => {
    const api = fakeApi(BITCOIN_ONLY);
    const credentials = new FakeCredentials();
    const win = { ...fakeWindow(), location: { hostname: 'localhost' } };
    const flow = new WalletApiAuth({
      api: api as unknown as WalletApi,
      ceremonies: new PasskeyCeremonies('stg', credentials, win),
      env: 'stg',
    });
    const hosted = await fakeApi(BITCOIN_ONLY).registerBegin();
    api.registerBegin.mockResolvedValueOnce({ ...hosted, rpId: 'localhost', rp: { ...hosted.rp, id: 'localhost' } });
    credentials.nextCreate = fakeCredential(PRF);
    credentials.nextGet = fakeCredential(PRF);
    const result = await flow.register();
    expect(result.state).toBe('unlocked');
    expect(credentials.created[0].publicKey?.rp.id).toBe('localhost');

    api.registerBegin.mockResolvedValueOnce(await fakeApi(BITCOIN_ONLY).registerBegin());
    await expect(flow.register()).rejects.toMatchObject({ code: 'wrong-origin' });
  });

  it('refuses a server of another RP ID', async () => {
    const { api, flow } = setup();
    api.registerBegin.mockResolvedValueOnce({
      ...(await fakeApi(BITCOIN_ONLY).registerBegin()),
      rpId: 'evil.example',
    });
    await expect(flow.register()).rejects.toMatchObject({ code: 'wrong-origin' });
  });
});

describe('WalletApiAuth.login', () => {
  it('unlocks when wallet-api holds this seed’s Bitcoin address', async () => {
    const { api, credentials, flow } = setup(BITCOIN_ONLY, [{ chain: 'bitcoin', address: OWN_BITCOIN }]);
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(result.token).toBe('login-token');
    expect(api.authenticateBegin).toHaveBeenCalledWith(undefined);
    expect(api.addresses).toHaveBeenCalledWith('login-token');
    expect(api.upsertAddress).not.toHaveBeenCalled();
    const sent = (api.authenticateFinish.mock.calls[0] as unknown[])[0] as { response: Record<string, unknown> };
    expect(JSON.stringify(sent.response)).not.toContain('prf');
  });

  it('registers a missing Bitcoin address', async () => {
    const { api, credentials, flow } = setup();
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();
    expect(result.state).toBe('unlocked');
    expect(api.upsertAddress).toHaveBeenCalledWith({ chain: 'bitcoin', address: OWN_BITCOIN }, 'login-token');
  });

  it('reports a seed mismatch and registers nothing', async () => {
    const { api, credentials, flow } = setup(BITCOIN_ONLY, [{ chain: 'bitcoin', address: OTHER_BITCOIN }]);
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();
    expect(result.state).toBe('seed-mismatch');
    expect(api.upsertAddress).not.toHaveBeenCalled();
  });

  it('reports a seed mismatch for a foreign Bitcoin address of another network and registers nothing', async () => {
    const foreignTestnet = OTHER.forBitcoinNetwork('testnet4').bitcoinAddress(0, 0).address;
    expect(foreignTestnet.startsWith('tb1')).toBe(true);
    const { api, credentials, cache, flow } = setup(BITCOIN_ONLY, [{ chain: 'bitcoin', address: foreignTestnet }]);
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('seed-mismatch');
    expect(api.upsertAddress).not.toHaveBeenCalled();
    expect(cache.list()).toEqual([]);
  });

  it('reports a seed mismatch for a foreign testnet4 address next to the own regtest address', async () => {
    const foreignTestnet = OTHER.forBitcoinNetwork('testnet4').bitcoinAddress(0, 0).address;
    const { api, credentials, flow } = setup(BITCOIN_ONLY, [
      { chain: 'bitcoin', address: foreignTestnet },
      { chain: 'bitcoin', address: OWN_BITCOIN },
    ]);
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('seed-mismatch');
    expect(api.upsertAddress).not.toHaveBeenCalled();
  });

  it('accepts this seed’s Bitcoin addresses of other networks', async () => {
    const ownTestnet = OWN.forBitcoinNetwork('testnet4').bitcoinAddress(0, 0).address;
    const ownMainnet = OWN.forBitcoinNetwork('mainnet').bitcoinAddress(0, 0).address;
    expect(ownMainnet.startsWith('bc1')).toBe(true);
    const { api, credentials, flow } = setup(BITCOIN_ONLY, [
      { chain: 'bitcoin', address: ownTestnet },
      { chain: 'bitcoin', address: ownMainnet },
      { chain: 'bitcoin', address: OWN_BITCOIN },
    ]);
    credentials.nextGet = fakeCredential(PRF);
    const wipe = jest.spyOn(KeyRing.prototype, 'wipe');

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(api.upsertAddress).not.toHaveBeenCalled();
    // The rings derived for testnet4 and mainnet are wiped; the session ring is not.
    expect(wipe).toHaveBeenCalledTimes(2);
    expect(result.keys?.wiped).toBe(false);
  });

  it('reports a seed mismatch for a stored Bitcoin address with an unknown prefix', async () => {
    const { api, credentials, flow } = setup(BITCOIN_ONLY, [
      { chain: 'bitcoin', address: '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2' },
    ]);
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('seed-mismatch');
    expect(api.upsertAddress).not.toHaveBeenCalled();
  });

  it('accepts own stored addresses of disabled families without registering them', async () => {
    const { api, credentials, cache, flow } = setup(BITCOIN_ONLY, [
      { chain: 'bitcoin', address: OWN_BITCOIN },
      { chain: 'ethereum', address: fixture.vectors[0].evm[0].address },
      { chain: 'spark', address: fixture.vectors[0].spark.address },
    ]);
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(api.upsertAddress).not.toHaveBeenCalled();
    expect(cache.list()).toEqual([expect.objectContaining({ seedCheckAddress: OWN_BITCOIN })]);
  });

  it('derives no disabled family when wallet-api holds no address of it', async () => {
    const { credentials, flow } = setup(BITCOIN_ONLY, [{ chain: 'bitcoin', address: OWN_BITCOIN }]);
    credentials.nextGet = fakeCredential(PRF);
    const evm = jest.spyOn(KeyRing.prototype, 'evm');
    const spark = jest.spyOn(KeyRing.prototype, 'sparkIdentity');

    expect((await flow.login()).state).toBe('unlocked');
    expect(evm).not.toHaveBeenCalled();
    expect(spark).not.toHaveBeenCalled();
  });

  it.each([
    ['EVM', { chain: 'ethereum', address: fixture.vectors[1].evm[0].address }],
    ['Spark', { chain: 'spark', address: fixture.vectors[1].spark.address }],
  ] as [string, WalletAddress][])(
    'reports a seed mismatch for a foreign %s address of a disabled family',
    async (_name, foreign) => {
      const { api, credentials, cache, flow } = setup(BITCOIN_ONLY, [
        { chain: 'bitcoin', address: OWN_BITCOIN },
        foreign,
      ]);
      credentials.nextGet = fakeCredential(PRF);

      const result = await flow.login();

      expect(result.state).toBe('seed-mismatch');
      expect(api.upsertAddress).not.toHaveBeenCalled();
      expect(cache.list()).toEqual([]);
    },
  );

  it('never attaches a second seed: a foreign Bitcoin address blocks the EVM registration when Bitcoin is off', async () => {
    const { api, credentials, cache, flow } = setup({ bitcoin: false, spark: false, evm: true }, [
      { chain: 'bitcoin', address: OTHER_BITCOIN },
    ]);
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('seed-mismatch');
    expect(result.addresses).toEqual([{ chain: 'bitcoin', address: OTHER_BITCOIN }]);
    expect(api.upsertAddress).not.toHaveBeenCalled();
    expect(cache.list()).toEqual([]);
  });

  it('registers the enabled family when the stored address of a disabled one is this seed’s', async () => {
    const { api, credentials, cache, flow } = setup({ bitcoin: false, spark: false, evm: true }, [
      { chain: 'bitcoin', address: OWN_BITCOIN },
    ]);
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();

    expect(result.state).toBe('unlocked');
    expect(api.upsertAddress).toHaveBeenCalledTimes(1);
    expect(api.upsertAddress).toHaveBeenCalledWith(
      { chain: 'ethereum', address: fixture.vectors[0].evm[0].address },
      'login-token',
    );
    expect(cache.list()).toEqual([expect.objectContaining({ seedCheckAddress: fixture.vectors[0].evm[0].address })]);
  });

  it('reports a seed mismatch for a foreign address of an enabled family', async () => {
    const { api, credentials, flow } = setup(ALL, [
      { chain: 'bitcoin', address: OWN_BITCOIN },
      { chain: 'ethereum', address: fixture.vectors[1].evm[0].address },
    ]);
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.login();
    expect(result.state).toBe('seed-mismatch');
    expect(api.upsertAddress).not.toHaveBeenCalled();
  });

  it('stays locked without PRF output', async () => {
    const { api, credentials, flow } = setup();
    credentials.nextGet = fakeCredential(undefined);

    const result = await flow.login();
    expect(result.state).toBe('locked');
    expect(result.keys).toBeUndefined();
    expect(api.addresses).not.toHaveBeenCalled();
  });

  it('surfaces a revoked credential as a typed refusal and marks it revoked', async () => {
    const { api, credentials, cache, flow } = setup();
    cache.put({ credentialId: base64url(CREDENTIAL_ID), rpId: RP_ID, state: 'active', createdAt: 1 });
    credentials.nextGet = fakeCredential(PRF);
    api.authenticateFinish.mockRejectedValueOnce(new ApiException(401, 'Revoked', 'PasskeyCredentialRevoked'));

    await expect(flow.login()).rejects.toBeInstanceOf(PasskeyRefusedError);
    expect(cache.list()[0].state).toBe('revoked');
  });

  it('unlocks against the cached Bitcoin seed check address', async () => {
    const { credentials, cache, flow } = setup();
    cache.put({
      credentialId: base64url(CREDENTIAL_ID),
      rpId: RP_ID,
      state: 'active',
      seedCheckAddress: OWN_BITCOIN,
      createdAt: 1,
    });
    credentials.nextGet = fakeCredential(PRF);
    expect((await flow.unlock()).state).toBe('unlocked');

    credentials.nextGet = fakeCredential(OTHER_PRF);
    expect((await flow.unlock()).state).toBe('seed-mismatch');
  });

  it.each([
    ['testnet4', 'tb1'],
    ['mainnet', 'bc1'],
  ] as const)(
    'unlocks a regtest ring against a cached %s seed check address on its own network',
    async (network, prefix) => {
      const own = OWN.forBitcoinNetwork(network).bitcoinAddress(0, 0).address;
      const other = OTHER.forBitcoinNetwork(network).bitcoinAddress(0, 0).address;
      expect(own.startsWith(prefix)).toBe(true);
      const { credentials, cache, flow } = setup();
      const cached = (seedCheckAddress: string) =>
        cache.put({
          credentialId: base64url(CREDENTIAL_ID),
          rpId: RP_ID,
          state: 'active',
          seedCheckAddress,
          createdAt: 1,
        });

      cached(own);
      credentials.nextGet = fakeCredential(PRF);
      const unlocked = await flow.unlock();
      expect(unlocked.state).toBe('unlocked');
      expect(unlocked.keys?.bitcoinNetwork).toBe('regtest');
      expect(unlocked.keys?.wiped).toBe(false);

      credentials.nextGet = fakeCredential(OTHER_PRF);
      expect((await flow.unlock()).state).toBe('seed-mismatch');

      cached(other);
      credentials.nextGet = fakeCredential(PRF);
      expect((await flow.unlock()).state).toBe('seed-mismatch');
    },
  );

  it('reports a seed mismatch for a cached Bitcoin seed check address with an unknown prefix', async () => {
    const { credentials, cache, flow } = setup();
    cache.put({
      credentialId: base64url(CREDENTIAL_ID),
      rpId: RP_ID,
      state: 'active',
      seedCheckAddress: '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2',
      createdAt: 1,
    });
    credentials.nextGet = fakeCredential(PRF);
    expect((await flow.unlock()).state).toBe('seed-mismatch');
  });
});

describe('WalletApiAuth.syncAddresses', () => {
  it('refuses with seed-mismatch and registers nothing when wallet-api holds another seed’s Bitcoin address', async () => {
    const { api, flow } = setup(ALL, [{ chain: 'bitcoin', address: OTHER_BITCOIN }]);

    await expect(flow.syncAddresses('wallet-token', OWN)).rejects.toMatchObject({ code: 'seed-mismatch' });
    expect(api.addresses).toHaveBeenCalledWith('wallet-token');
    expect(api.upsertAddress).not.toHaveBeenCalled();
  });

  it('refuses a foreign Bitcoin address of another network', async () => {
    const foreignTestnet = OTHER.forBitcoinNetwork('testnet4').bitcoinAddress(0, 0).address;
    const { api, flow } = setup(ALL, [{ chain: 'bitcoin', address: foreignTestnet }]);

    await expect(flow.syncAddresses('wallet-token', OWN, ALL)).rejects.toMatchObject({ code: 'seed-mismatch' });
    expect(api.upsertAddress).not.toHaveBeenCalled();
  });

  it('refuses a foreign address of a disabled family', async () => {
    const { api, flow } = setup(BITCOIN_ONLY, [{ chain: 'ethereum', address: fixture.vectors[1].evm[0].address }]);

    await expect(flow.syncAddresses('wallet-token', OWN)).rejects.toMatchObject({ code: 'seed-mismatch' });
    expect(api.upsertAddress).not.toHaveBeenCalled();
  });

  it('registers the missing addresses of this seed after reading the server state', async () => {
    const { api, flow } = setup(ALL, [{ chain: 'bitcoin', address: OWN_BITCOIN }]);

    const result = await flow.syncAddresses('wallet-token', OWN, undefined, 'account-1');

    expect(api.addresses).toHaveBeenCalledWith('wallet-token');
    expect(api.upsertAddress.mock.calls.map((call) => (call as unknown[])[0])).toEqual([
      { chain: 'ethereum', address: fixture.vectors[0].evm[0].address },
      SPARK_WITH_PROOF,
    ]);
    expect(result).toEqual([
      { chain: 'bitcoin', address: OWN_BITCOIN },
      { chain: 'ethereum', address: fixture.vectors[0].evm[0].address },
      { chain: 'spark', address: fixture.vectors[0].spark.address },
    ]);
  });

  it('never registers a family wallet/config turns off, even when the caller asks for it', async () => {
    const { api, flow } = setup(BITCOIN_ONLY);

    const result = await flow.syncAddresses('wallet-token', OWN, ALL);

    expect(api.upsertAddress).toHaveBeenCalledTimes(1);
    expect(api.upsertAddress).toHaveBeenCalledWith({ chain: 'bitcoin', address: OWN_BITCOIN }, 'wallet-token');
    expect(result).toEqual([{ chain: 'bitcoin', address: OWN_BITCOIN }]);
  });
});

describe('WalletApiAuth.exportMnemonic', () => {
  it('exports against a cached seed check address of another network than the ring', async () => {
    const { credentials, cache, flow } = setup();
    cache.put({
      credentialId: base64url(CREDENTIAL_ID),
      rpId: RP_ID,
      state: 'active',
      seedCheckAddress: OWN.forBitcoinNetwork('testnet4').bitcoinAddress(0, 0).address,
      createdAt: 1,
    });
    credentials.nextGet = fakeCredential(PRF);
    expect((await flow.exportMnemonic()).join(' ')).toBe(fixture.vectors[0].mnemonic);

    cache.put({
      credentialId: base64url(CREDENTIAL_ID),
      rpId: RP_ID,
      state: 'active',
      seedCheckAddress: OTHER.forBitcoinNetwork('mainnet').bitcoinAddress(0, 0).address,
      createdAt: 1,
    });
    credentials.nextGet = fakeCredential(PRF);
    await expect(flow.exportMnemonic()).rejects.toMatchObject({ code: 'seed-mismatch' });
  });
});

describe('WalletApiAuth.revoke', () => {
  it('pins the only allowed credential and revokes with the wallet session', async () => {
    const { api, credentials, cache, flow } = setup();
    cache.put({ credentialId: base64url(CREDENTIAL_ID), rpId: RP_ID, state: 'active', createdAt: 1 });
    credentials.nextGet = fakeCredential(PRF);

    const result = await flow.revoke('wallet-token');

    expect(result.revokedAt).toBe('2026-11-28T00:00:00.000Z');
    expect(api.revokeBegin).toHaveBeenCalledWith('wallet-token');
    expect(api.revokeFinish).toHaveBeenCalledWith(
      {
        challengeId: '33333333-3333-4333-8333-333333333333',
        response: expect.objectContaining({ id: 'test-credential' }),
      },
      'wallet-token',
    );
    const options = credentials.got[0].publicKey as PublicKeyCredentialRequestOptions;
    const allowedId = options.allowCredentials?.[0]?.id;
    expect(allowedId).toBeDefined();
    expect(new Uint8Array(allowedId as ArrayBuffer)).toEqual(CREDENTIAL_ID);
    expect(cache.list()[0].state).toBe('revoked');
  });

  it('refuses a passkey the account does not list', async () => {
    const { api, credentials, flow } = setup();
    credentials.nextGet = fakeCredential(PRF, new Uint8Array([1, 2, 3]));
    api.revokeBegin.mockResolvedValueOnce({
      challenge: 'C'.repeat(64),
      rpId: RP_ID,
      challengeId: '33333333-3333-4333-8333-333333333333',
      allowCredentials: [
        { id: base64url(CREDENTIAL_ID), type: 'public-key' },
        { id: base64url(new Uint8Array([4])), type: 'public-key' },
      ],
    });

    await expect(flow.revoke('wallet-token')).rejects.toMatchObject({ code: 'credential-mismatch' });
    expect(api.revokeFinish).not.toHaveBeenCalled();
  });

  it('sends confirmLast only when the caller confirms the last passkey', async () => {
    const { api, credentials, flow } = setup();
    credentials.nextGet = fakeCredential(PRF);
    await flow.revoke('wallet-token', undefined, { confirmLast: false });
    expect(api.revokeFinish.mock.calls[0][0]).not.toHaveProperty('confirmLast');

    credentials.nextGet = fakeCredential(PRF);
    await flow.revoke('wallet-token', undefined, { confirmLast: true });
    expect(api.revokeFinish.mock.calls[1]).toEqual([
      {
        challengeId: '33333333-3333-4333-8333-333333333333',
        response: expect.objectContaining({ id: 'test-credential' }),
        confirmLast: true,
      },
      'wallet-token',
    ]);
  });

  it.each([
    ['the code', new ApiException(409, 'Conflict', 'LastCredential')],
    ['the message', new ApiException(409, 'LastCredential')],
  ])('turns 409 LastCredential (in %s) into a last-credential error and keeps the cache', async (_where, refusal) => {
    const { api, credentials, cache, flow } = setup();
    cache.put({ credentialId: base64url(CREDENTIAL_ID), rpId: RP_ID, state: 'active', createdAt: 1 });
    credentials.nextGet = fakeCredential(PRF);
    api.revokeFinish.mockRejectedValueOnce(refusal);

    const error = await flow.revoke('wallet-token').catch((caught: unknown) => caught);

    expect(isPublicWalletError(error, 'last-credential')).toBe(true);
    expect((error as Error).cause).toBe(refusal);
    expect(cache.list()[0].state).toBe('active');
  });

  it.each([
    ['another 409', new ApiException(409, 'Conflict', 'AddressConflict')],
    ['LastCredential with another status', new ApiException(400, 'Bad', 'LastCredential')],
    ['a plain error', new Error('offline')],
  ])('passes %s through unchanged', async (_name, failure) => {
    const { api, credentials, flow } = setup();
    credentials.nextGet = fakeCredential(PRF);
    api.revokeFinish.mockRejectedValueOnce(failure);

    await expect(flow.revoke('wallet-token', undefined, { confirmLast: true })).rejects.toBe(failure);
  });
});
