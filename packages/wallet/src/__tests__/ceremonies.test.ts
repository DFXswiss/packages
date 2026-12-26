import type { WalletEnv } from '../config/environment';
import { prfInputV1 } from '../derivation/v1';
import { prfInputEncryptedSecretV1 } from '../encrypted-secret/encrypted-secret';
import { CeremonyCredentials, CeremonyWindow, PasskeyCeremonies } from '../passkey/ceremonies';
import {
  CeremonySupersededError,
  InvalidWalletNameError,
  PrfMismatchError,
  PrfUnavailableError,
} from '../passkey/errors';
import { bytesToBase64Url, credentialToJSON } from '../passkey/webauthn-json';
import { WalletError } from '../util/errors';

const HOSTNAME = 'app.dfx.swiss';
const CREDENTIAL_ID = new Uint8Array([1, 2, 3, 4]);
const USER_HANDLE = new Uint8Array(32).fill(7);
const PRF_A = new Uint8Array(32).fill(0xaa);
const PRF_B = new Uint8Array(32).fill(0xbb);

class FakeCredentials implements CeremonyCredentials {
  readonly created: CredentialCreationOptions[] = [];
  readonly got: CredentialRequestOptions[] = [];
  nextCreate: PublicKeyCredential | null = null;
  nextGet: PublicKeyCredential | null = null;
  createError?: Error;
  createHook?: () => Promise<void>;

  async create(options: CredentialCreationOptions): Promise<PublicKeyCredential | null> {
    this.created.push(options);
    await this.createHook?.();
    if (this.createError) throw this.createError;
    return this.nextCreate;
  }

  async get(options: CredentialRequestOptions): Promise<PublicKeyCredential | null> {
    this.got.push(options);
    return this.nextGet;
  }
}

function fakeWindow(overrides: Record<string, unknown> = {}): CeremonyWindow & { signalUnknown: jest.Mock } {
  const signalUnknown = jest.fn();
  return {
    location: { hostname: HOSTNAME },
    navigator: { userAgent: 'TestBrowser/1.0', userActivation: { isActive: true } },
    PublicKeyCredential: { signalUnknownCredential: signalUnknown },
    signalUnknown,
    ...overrides,
  } as CeremonyWindow & { signalUnknown: jest.Mock };
}

function attestationCredential(input: {
  id?: Uint8Array;
  prf?: Uint8Array;
  attachment?: AuthenticatorAttachment | null;
  transports?: string[];
}): PublicKeyCredential {
  const id = input.id ?? CREDENTIAL_ID;
  const prfResults = input.prf ? { prf: { results: { first: input.prf } } } : {};
  return {
    id: 'test-credential',
    rawId: id.slice().buffer,
    type: 'public-key',
    authenticatorAttachment: input.attachment ?? 'platform',
    response: {
      clientDataJSON: new Uint8Array([1]).buffer,
      attestationObject: new Uint8Array([2]).buffer,
      userHandle: USER_HANDLE.slice().buffer,
      getTransports: () => input.transports ?? ['internal'],
    },
    getClientExtensionResults: () => prfResults,
  } as unknown as PublicKeyCredential;
}

function assertionCredential(input: {
  id?: Uint8Array;
  prf?: Uint8Array;
  second?: Uint8Array;
  flags?: number;
}): PublicKeyCredential {
  const authenticatorData = new Uint8Array(37);
  authenticatorData[32] = input.flags ?? 0;
  return {
    id: 'test-credential',
    rawId: (input.id ?? CREDENTIAL_ID).slice().buffer,
    type: 'public-key',
    authenticatorAttachment: 'platform',
    response: {
      clientDataJSON: new Uint8Array([1]).buffer,
      authenticatorData: authenticatorData.buffer,
      signature: new Uint8Array([3]).buffer,
      userHandle: null,
    },
    getClientExtensionResults: () =>
      input.prf ? { prf: { results: { first: input.prf, ...(input.second ? { second: input.second } : {}) } } } : {},
  } as unknown as PublicKeyCredential;
}

describe('second PRF output for the imported seeds (M-03 part B)', () => {
  const SECOND = new Uint8Array(32).fill(0x5e);
  const evalOf = (options: CredentialRequestOptions) =>
    (options.publicKey?.extensions as { prf: { eval: { first: Uint8Array; second: Uint8Array } } }).prf.eval;

  it('asks for both PRF inputs in one assertion when asked to, and returns the second output', async () => {
    const credentials = new FakeCredentials();
    credentials.nextGet = assertionCredential({ prf: PRF_A, second: SECOND });
    const assertion = await ceremonies(credentials).assert({ challenge: new Uint8Array(32), withSlotKey: true });
    expect(evalOf(credentials.got[0])).toEqual({ first: prfInputV1(), second: prfInputEncryptedSecretV1() });
    expect(assertion.prfSecond).toEqual(SECOND);
    expect(JSON.stringify(assertion.assertion)).not.toContain('second');
  });

  it('asks for the wallet PRF input only by default', async () => {
    const credentials = new FakeCredentials();
    credentials.nextGet = assertionCredential({ prf: PRF_A });
    await ceremonies(credentials).assert({ challenge: new Uint8Array(32) });
    expect(evalOf(credentials.got[0])).toEqual({ first: prfInputV1() });
  });

  it('leaves the second output out when the authenticator gives none', async () => {
    const credentials = new FakeCredentials();
    credentials.nextGet = assertionCredential({ prf: PRF_A });
    const input = { challenge: new Uint8Array(32), withSlotKey: true };
    expect(await ceremonies(credentials).assert(input)).not.toHaveProperty('prfSecond');
    credentials.nextGet = assertionCredential({ prf: PRF_A, second: new Uint8Array(0) });
    expect(await ceremonies(credentials).assert(input)).not.toHaveProperty('prfSecond');
  });

  it('returns the second output from the confirming tap of a registration', async () => {
    for (const second of [SECOND, undefined]) {
      const credentials = new FakeCredentials();
      credentials.nextCreate = attestationCredential({ prf: PRF_A });
      const pending = await ceremonies(credentials).createCredential({ challenge: new Uint8Array(32) });
      credentials.nextGet = assertionCredential({ prf: PRF_A, second });
      const created = await pending.confirm();
      expect(evalOf(credentials.got[0])).toEqual({ first: prfInputV1(), second: prfInputEncryptedSecretV1() });
      expect(created.prfSecond).toEqual(second);
    }
  });
});

function ceremonies(credentials: FakeCredentials, win = fakeWindow(), env: WalletEnv = 'prd'): PasskeyCeremonies {
  return new PasskeyCeremonies(env, credentials, win);
}

describe('createCredential', () => {
  it('builds every option locally; only the challenge comes from the caller', async () => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({ prf: PRF_A });
    const challenge = new Uint8Array(32).fill(9);

    await ceremonies(credentials).createCredential({ challenge, excludeCredentialIds: [new Uint8Array([5])] });

    expect(credentials.created).toHaveLength(1);
    const options = credentials.created[0].publicKey as PublicKeyCredentialCreationOptions;
    expect(new Uint8Array(options.challenge)).toEqual(challenge);
    expect(options.rp).toEqual({ id: 'app.dfx.swiss', name: 'DFX' });
    expect(new Uint8Array(options.user.id)).toHaveLength(32);
    expect(options.user.name).toMatch(/^DFX Wallet \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(options.user.displayName).toEqual(options.user.name);
    expect(options.pubKeyCredParams).toEqual([
      { type: 'public-key', alg: -7 },
      { type: 'public-key', alg: -257 },
    ]);
    expect(options.authenticatorSelection).toEqual({
      residentKey: 'required',
      requireResidentKey: true,
      userVerification: 'required',
    });
    expect(options.attestation).toBe('none');
    expect(options.timeout).toBe(300_000);
    expect(options.excludeCredentials).toEqual([{ type: 'public-key', id: new Uint8Array([5]) }]);
    expect((options.extensions as { prf: { eval: { first: Uint8Array } } }).prf.eval.first).toEqual(prfInputV1());
  });

  it('names the passkey with the given user name, trimmed', async () => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({ prf: PRF_A });

    await ceremonies(credentials).createCredential({ challenge: new Uint8Array(32), userName: '  My Wallet 😀 ' });

    const options = credentials.created[0].publicKey as PublicKeyCredentialCreationOptions;
    expect(options.user.name).toBe('My Wallet 😀');
    expect(options.user.displayName).toBe('My Wallet 😀');
  });

  it('keeps the user id handling unchanged with a user name', async () => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({ prf: PRF_A });
    const userId = new Uint8Array([4, 5, 6]);
    const pending = await ceremonies(credentials).createCredential({
      challenge: new Uint8Array(32),
      userId,
      userName: 'Savings',
    });
    const options = credentials.created[0].publicKey as PublicKeyCredentialCreationOptions;
    expect(new Uint8Array(options.user.id as Uint8Array)).toEqual(userId);

    credentials.nextGet = assertionCredential({ prf: PRF_A });
    const created = await pending.confirm();
    expect(new Uint8Array(created.userHandle)).toEqual(userId);

    const randomCredentials = new FakeCredentials();
    randomCredentials.nextCreate = attestationCredential({ prf: PRF_A });
    await ceremonies(randomCredentials).createCredential({ challenge: new Uint8Array(32), userName: 'Savings' });
    const randomOptions = randomCredentials.created[0].publicKey as PublicKeyCredentialCreationOptions;
    expect(new Uint8Array(randomOptions.user.id as Uint8Array)).toHaveLength(32);
    expect(randomOptions.user.name).toBe('Savings');
  });

  it.each([
    ['empty', ''],
    ['whitespace only', ' \t '],
    ['65 ASCII bytes', 'a'.repeat(65)],
    ['17 four-byte emoji (68 bytes)', '😀'.repeat(17)],
    ['16 emoji plus one ASCII byte (65 bytes)', `${'😀'.repeat(16)}a`],
    ['22 three-byte characters (66 bytes)', '€'.repeat(22)],
    ['32 two-byte characters plus one ASCII byte (65 bytes)', `${'ä'.repeat(32)}a`],
    ['a line feed', 'My\nWallet'],
    ['a NUL', 'My\u0000Wallet'],
    ['a C1 control', 'My\u0085Wallet'],
    ['a line separator', 'My\u2028Wallet'],
    ['a paragraph separator', 'My\u2029Wallet'],
    ['an RLO override', 'My\u202eWallet'],
    ['an RLI isolate', 'My\u2067Wallet'],
    ['a right-to-left mark', 'My‏Wallet'],
    ['an Arabic letter mark', 'My؜Wallet'],
    ['a lone surrogate', 'My\uD800Wallet'],
  ])('refuses a user name with %s before the ceremony', async (_label, userName) => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({ prf: PRF_A });

    const result = ceremonies(credentials).createCredential({ challenge: new Uint8Array(32), userName });

    await expect(result).rejects.toBeInstanceOf(InvalidWalletNameError);
    await expect(result).rejects.toBeInstanceOf(WalletError);
    await expect(result).rejects.toMatchObject({ code: 'invalid-wallet-name' });
    expect(credentials.created).toHaveLength(0);
  });

  it('refuses a non-string user name before the ceremony', async () => {
    const credentials = new FakeCredentials();
    const result = ceremonies(credentials).createCredential({
      challenge: new Uint8Array(32),
      userName: 42 as unknown as string,
    });
    await expect(result).rejects.toMatchObject({ code: 'invalid-wallet-name' });
    expect(credentials.created).toHaveLength(0);
  });

  it('refuses a name of 64 code points that exceeds 64 UTF-8 bytes', async () => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({ prf: PRF_A });

    const result = ceremonies(credentials).createCredential({
      challenge: new Uint8Array(32),
      userName: '😀'.repeat(64),
    });

    await expect(result).rejects.toThrow('must be at most 64 bytes in UTF-8');
    expect(credentials.created).toHaveLength(0);
  });

  it.each([
    ['64 ASCII bytes', 'a'.repeat(64)],
    ['16 four-byte emoji (64 bytes)', '😀'.repeat(16)],
    ['21 three-byte characters plus one ASCII byte (64 bytes)', `${'€'.repeat(21)}a`],
    ['32 two-byte characters (64 bytes)', 'ä'.repeat(32)],
    ['64 bytes after trimming', `  ${'😀'.repeat(16)}  `],
  ])('accepts a user name of exactly %s', async (_label, userName) => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({ prf: PRF_A });

    await ceremonies(credentials).createCredential({ challenge: new Uint8Array(32), userName });

    const options = credentials.created[0].publicKey as PublicKeyCredentialCreationOptions;
    expect(options.user.name).toBe(userName.trim());
    expect(options.user.displayName).toBe(userName.trim());
    expect(new TextEncoder().encode(options.user.name).byteLength).toBe(64);
  });

  it('keeps a cross-platform credential and confirms it', async () => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({ attachment: 'cross-platform', prf: PRF_A });
    const win = fakeWindow();
    const pending = await ceremonies(credentials, win).createCredential({ challenge: new Uint8Array(32) });

    credentials.nextGet = assertionCredential({ prf: PRF_A });
    const created = await pending.confirm();

    expect(created.attachment).toBe('cross-platform');
    expect(new Uint8Array(created.prfOutput)).toEqual(PRF_A);
    expect(win.signalUnknown).not.toHaveBeenCalled();
  });

  it('keeps a platform credential that also reports the hybrid transport', async () => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({
      attachment: 'platform',
      transports: ['internal', 'hybrid'],
      prf: PRF_A,
    });
    const win = fakeWindow();
    const pending = await ceremonies(credentials, win).createCredential({ challenge: new Uint8Array(32) });

    credentials.nextGet = assertionCredential({ prf: PRF_A });
    const created = await pending.confirm();

    expect(created.attachment).toBe('platform');
    expect(created.transports).toEqual(['internal', 'hybrid']);
    expect(win.signalUnknown).not.toHaveBeenCalled();
  });

  it('confirm() returns the PRF output of the confirming get()', async () => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({ prf: PRF_A });
    const challenge = new Uint8Array(32).fill(9);
    const pending = await ceremonies(credentials).createCredential({ challenge });

    credentials.nextGet = assertionCredential({ prf: PRF_A });
    const created = await pending.confirm();

    expect(new Uint8Array(created.prfOutput)).toEqual(PRF_A);
    expect(new Uint8Array(created.credentialId)).toEqual(CREDENTIAL_ID);
    // The user handle is the id this wallet generated in the create options.
    const createOptions = credentials.created[0].publicKey as PublicKeyCredentialCreationOptions;
    expect(new Uint8Array(created.userHandle)).toEqual(new Uint8Array(createOptions.user.id as Uint8Array));
    expect(new Uint8Array(createOptions.user.id)).toHaveLength(32);
    expect(created.transports).toEqual(['internal']);
    // The attestation JSON carries the create() result, without PRF bytes.
    expect(created.attestation['clientExtensionResults']).toEqual({});
    expect(created.assertion).toEqual(credentialToJSON(credentials.nextGet));

    const getOptions = credentials.got[0].publicKey as PublicKeyCredentialRequestOptions;
    expect(getOptions.rpId).toBe('app.dfx.swiss');
    expect(getOptions.allowCredentials).toEqual([{ type: 'public-key', id: CREDENTIAL_ID }]);
    expect(new Uint8Array(getOptions.challenge)).toEqual(challenge);
    expect((getOptions.extensions as { prf: { eval: { first: Uint8Array } } }).prf.eval.first).toEqual(prfInputV1());
  });

  it('confirm() throws PrfMismatchError when create and get returned different PRF outputs', async () => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({ prf: PRF_A });
    const win = fakeWindow();
    const pending = await ceremonies(credentials, win).createCredential({ challenge: new Uint8Array(32) });

    credentials.nextGet = assertionCredential({ prf: PRF_B });
    await expect(pending.confirm()).rejects.toThrow(PrfMismatchError);
    expect(win.signalUnknown).toHaveBeenCalled();
  });

  it('confirm() throws PrfUnavailableError when the authenticator has no PRF', async () => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({});
    const win = fakeWindow();
    const pending = await ceremonies(credentials, win).createCredential({ challenge: new Uint8Array(32) });

    credentials.nextGet = assertionCredential({});
    await expect(pending.confirm()).rejects.toThrow(PrfUnavailableError);
    expect(win.signalUnknown).toHaveBeenCalled();
  });

  it('confirm() still runs the second tap after transient activation has expired', async () => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({ prf: PRF_A });
    const activation = { isActive: true };
    const win = fakeWindow({ navigator: { userAgent: 'TestBrowser/1.0', userActivation: activation } });
    const pending = await ceremonies(credentials, win).createCredential({ challenge: new Uint8Array(32) });

    activation.isActive = false;
    credentials.nextGet = assertionCredential({ prf: PRF_A });
    await expect(pending.confirm()).resolves.toMatchObject({ prfOutput: PRF_A });
    expect(credentials.got).toHaveLength(1);
    expect(win.signalUnknown).not.toHaveBeenCalled();
  });

  it('confirm() succeeds when only the confirming get() provides PRF', async () => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({});
    const pending = await ceremonies(credentials).createCredential({ challenge: new Uint8Array(32) });

    credentials.nextGet = assertionCredential({ prf: PRF_B });
    await expect(pending.confirm()).resolves.toMatchObject({ prfOutput: PRF_B });
  });

  it('abort() signals the credential as unknown', async () => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({ prf: PRF_A });
    const win = fakeWindow();
    const pending = await ceremonies(credentials, win).createCredential({ challenge: new Uint8Array(32) });

    await pending.abort();
    expect(win.signalUnknown).toHaveBeenCalledWith({
      credentialId: bytesToBase64Url(CREDENTIAL_ID),
      rpId: 'app.dfx.swiss',
    });
  });
});

describe('assert', () => {
  it('returns the assertion with PRF output and backup flags', async () => {
    const credentials = new FakeCredentials();
    credentials.nextGet = assertionCredential({ prf: PRF_A, flags: 0x08 });

    const assertion = await ceremonies(credentials).assert({ credentialId: CREDENTIAL_ID });

    expect(new Uint8Array(assertion.credentialId)).toEqual(CREDENTIAL_ID);
    expect(new Uint8Array(assertion.prfOutput!)).toEqual(PRF_A);
    expect(assertion.backupEligible).toBe(true);
    expect(assertion.backedUp).toBe(false);
    expect(assertion.assertion['clientExtensionResults']).toEqual({});

    const options = credentials.got[0].publicKey as PublicKeyCredentialRequestOptions;
    expect(options.allowCredentials).toEqual([{ type: 'public-key', id: CREDENTIAL_ID }]);
  });

  it('runs discoverable without a credential id and uses a local random challenge', async () => {
    const credentials = new FakeCredentials();
    credentials.nextGet = assertionCredential({ flags: 0x18 });

    const assertion = await ceremonies(credentials).assert({});

    expect(assertion.backupEligible).toBe(true);
    expect(assertion.backedUp).toBe(true);
    const options = credentials.got[0].publicKey as PublicKeyCredentialRequestOptions;
    expect(options.allowCredentials).toBeUndefined();
    expect(new Uint8Array(options.challenge)).toHaveLength(32);
  });

  it('works without PRF output (locked session path, D17)', async () => {
    const credentials = new FakeCredentials();
    credentials.nextGet = assertionCredential({});

    const assertion = await ceremonies(credentials).assert({});
    expect(assertion.prfOutput).toBeUndefined();
  });

  // The passkey confirmation of a payment opens no secret: its request carries no PRF extension, so the authenticator
  // evaluates nothing, and an output an authenticator sends anyway is neither read nor returned.
  it('asks for no PRF and reads none with withoutPrf', async () => {
    for (const answer of [assertionCredential({ prf: PRF_A, second: PRF_B, flags: 0x08 }), assertionCredential({})]) {
      const credentials = new FakeCredentials();
      credentials.nextGet = answer;
      const assertion = await ceremonies(credentials).assert({
        challenge: new Uint8Array(64),
        credentialId: CREDENTIAL_ID,
        continueCeremony: true,
        withoutPrf: true,
      });
      const options = credentials.got[0].publicKey as PublicKeyCredentialRequestOptions;
      expect(options).not.toHaveProperty('extensions');
      expect(options.userVerification).toBe('required');
      expect(options.allowCredentials).toEqual([{ type: 'public-key', id: CREDENTIAL_ID }]);
      expect(assertion).not.toHaveProperty('prfOutput');
      expect(assertion).not.toHaveProperty('prfSecond');
      expect(new Uint8Array(assertion.credentialId)).toEqual(CREDENTIAL_ID);
      expect(assertion.assertion['clientExtensionResults']).toEqual({});
    }
    // Also not with the slot key asked for: withoutPrf wins.
    const credentials = new FakeCredentials();
    credentials.nextGet = assertionCredential({ prf: PRF_A });
    await ceremonies(credentials).assert({ withSlotKey: true, withoutPrf: true });
    expect(credentials.got[0].publicKey).not.toHaveProperty('extensions');
  });
});

describe('guards', () => {
  it('refuses the wrong origin', async () => {
    const win = fakeWindow({ location: { hostname: 'evil.example' } });
    await expect(ceremonies(new FakeCredentials(), win).assert({})).rejects.toMatchObject({ code: 'wrong-origin' });
  });

  it('refuses embedded contexts', async () => {
    const win = fakeWindow() as CeremonyWindow & { top?: unknown };
    win.top = {};
    await expect(ceremonies(new FakeCredentials(), win).assert({})).rejects.toMatchObject({ code: 'embedded-context' });
  });

  it('continues a ceremony after transient activation has expired', async () => {
    const credentials = new FakeCredentials();
    credentials.nextGet = assertionCredential({ prf: PRF_A });
    const activation = { isActive: false };
    const win = fakeWindow({ navigator: { userAgent: 'TestBrowser/1.0', userActivation: activation } });

    const assertion = await ceremonies(credentials, win).assert({
      credentialId: CREDENTIAL_ID,
      continueCeremony: true,
    });

    expect(new Uint8Array(assertion.prfOutput!)).toEqual(PRF_A);
    expect(credentials.got).toHaveLength(1);
    expect(win.signalUnknown).not.toHaveBeenCalled();
  });

  it('refuses to start without user activation', async () => {
    const win = fakeWindow({ navigator: { userAgent: 'TestBrowser/1.0', userActivation: { isActive: false } } });
    await expect(ceremonies(new FakeCredentials(), win).assert({})).rejects.toMatchObject({
      code: 'user-activation-missing',
    });
  });

  it('asserts without user activation only when the caller asks for it, and keeps every other guard', async () => {
    const credentials = new FakeCredentials();
    credentials.nextGet = assertionCredential({ prf: PRF_A });
    const navigator = { userAgent: 'TestBrowser/1.0', userActivation: { isActive: false } };
    const instance = ceremonies(credentials, fakeWindow({ navigator }));

    await expect(instance.assert({ withoutUserActivation: false })).rejects.toMatchObject({
      code: 'user-activation-missing',
    });
    expect(credentials.got).toHaveLength(0);
    const assertion = await instance.assert({ withoutUserActivation: true });
    expect(new Uint8Array(assertion.prfOutput!)).toEqual(PRF_A);
    expect(credentials.got).toHaveLength(1);
    expect(credentials.got[0].publicKey?.userVerification).toBe('required');

    const foreign = fakeWindow({ navigator, location: { hostname: 'evil.example' } });
    await expect(ceremonies(credentials, foreign).assert({ withoutUserActivation: true })).rejects.toMatchObject({
      code: 'wrong-origin',
    });
    const embedded = fakeWindow({ navigator, top: {} });
    await expect(ceremonies(credentials, embedded).assert({ withoutUserActivation: true })).rejects.toMatchObject({
      code: 'embedded-context',
    });
  });

  it('refuses to create a passkey without user activation', async () => {
    const credentials = new FakeCredentials();
    const win = fakeWindow({ navigator: { userAgent: 'TestBrowser/1.0', userActivation: { isActive: false } } });
    await expect(
      ceremonies(credentials, win).createCredential({ challenge: new Uint8Array(32) }),
    ).rejects.toMatchObject({ code: 'user-activation-missing' });
    expect(credentials.created).toHaveLength(0);
  });

  it('runs a STG or DEV ceremony from localhost against the RP ID localhost', async () => {
    for (const env of ['stg', 'dev'] as const) {
      const credentials = new FakeCredentials();
      credentials.nextGet = assertionCredential({ prf: PRF_A });
      const instance = ceremonies(credentials, fakeWindow({ location: { hostname: 'localhost' } }), env);
      expect(instance.rpId).toBe('localhost');
      await instance.assert({});
      expect(credentials.got.at(-1)?.publicKey?.rpId).toBe('localhost');
    }
  });

  it('refuses a PRD ceremony from localhost', async () => {
    const instance = ceremonies(new FakeCredentials(), fakeWindow({ location: { hostname: 'localhost' } }), 'prd');
    expect(instance.rpId).toBe('app.dfx.swiss');
    await expect(instance.assert({})).rejects.toMatchObject({ code: 'wrong-origin' });
  });

  it('refuses the DEV RP ID on the PRD host', async () => {
    await expect(ceremonies(new FakeCredentials(), fakeWindow(), 'dev').assert({})).rejects.toMatchObject({
      code: 'wrong-origin',
    });
  });
});

describe('superseding and signals', () => {
  it('a newer ceremony supersedes the running one', async () => {
    const credentials = new FakeCredentials();
    let release!: (value: void) => void;
    credentials.createHook = () => new Promise<void>((resolve) => (release = resolve));
    credentials.nextGet = assertionCredential({});
    const instance = ceremonies(credentials);

    const first = instance.createCredential({ challenge: new Uint8Array(32) });
    const inFlight = credentials.created[0].signal;
    expect(inFlight).toBeInstanceOf(AbortSignal);
    expect(inFlight?.aborted).toBe(false);

    const second = instance.assert({});
    expect(inFlight?.aborted).toBe(true);
    release();

    await expect(first).rejects.toThrow(CeremonySupersededError);
    await expect(second).resolves.toMatchObject({ backupEligible: false });
  });

  it('cancel() supersedes without starting a new ceremony', async () => {
    const credentials = new FakeCredentials();
    let release!: (value: void) => void;
    credentials.createHook = () => new Promise<void>((resolve) => (release = resolve));
    const instance = ceremonies(credentials);

    const pending = instance.createCredential({ challenge: new Uint8Array(32) });
    instance.cancel();
    release();

    await expect(pending).rejects.toThrow(CeremonySupersededError);
  });

  it('passes an AbortSignal outside iOS and none on iOS WebKit', async () => {
    const credentials = new FakeCredentials();
    credentials.nextCreate = attestationCredential({ prf: PRF_A });
    await ceremonies(credentials).createCredential({ challenge: new Uint8Array(32) });
    expect(credentials.created[0].signal).toBeInstanceOf(AbortSignal);

    const iosWindow = fakeWindow({
      navigator: {
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)',
        userActivation: { isActive: true },
      },
    });
    const iosCredentials = new FakeCredentials();
    iosCredentials.nextCreate = attestationCredential({ prf: PRF_A });
    await ceremonies(iosCredentials, iosWindow).createCredential({ challenge: new Uint8Array(32) });
    expect(iosCredentials.created[0].signal).toBeUndefined();

    const ipadDesktop = fakeWindow({
      navigator: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 5,
        userActivation: { isActive: true },
      },
    });
    const ipadCredentials = new FakeCredentials();
    ipadCredentials.nextCreate = attestationCredential({ prf: PRF_A });
    await ceremonies(ipadCredentials, ipadDesktop).createCredential({ challenge: new Uint8Array(32) });
    expect(ipadCredentials.created[0].signal).toBeUndefined();

    const desktopSafari = fakeWindow({
      navigator: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 0,
        userActivation: { isActive: true },
      },
    });
    const desktopCredentials = new FakeCredentials();
    desktopCredentials.nextCreate = attestationCredential({ prf: PRF_A });
    await ceremonies(desktopCredentials, desktopSafari).createCredential({ challenge: new Uint8Array(32) });
    expect(desktopCredentials.created[0].signal).toBeInstanceOf(AbortSignal);
  });

  it('turns a superseded WebAuthn AbortError into CeremonySupersededError', async () => {
    const credentials = new FakeCredentials();
    let release!: (value: void) => void;
    credentials.createHook = () => new Promise<void>((resolve) => (release = resolve));
    const abortError = new Error('The operation was aborted.');
    abortError.name = 'AbortError';
    credentials.createError = abortError;
    const instance = ceremonies(credentials);

    const pending = instance.createCredential({ challenge: new Uint8Array(32) });
    instance.cancel();
    release();

    await expect(pending).rejects.toThrow(CeremonySupersededError);
  });

  it('forwards a WebAuthn error while the ceremony is still current', async () => {
    const credentials = new FakeCredentials();
    const notAllowed = new Error('not allowed');
    notAllowed.name = 'NotAllowedError';
    credentials.createError = notAllowed;

    await expect(ceremonies(credentials).createCredential({ challenge: new Uint8Array(32) })).rejects.toBe(notAllowed);
  });
});

describe('authenticator answers of unusual shape', () => {
  it('signals a credential that a superseded create() still returned', async () => {
    const credentials = new FakeCredentials();
    let release!: (value: void) => void;
    credentials.createHook = () => new Promise<void>((resolve) => (release = resolve));
    credentials.nextCreate = attestationCredential({ prf: PRF_A });
    const win = fakeWindow();
    const instance = ceremonies(credentials, win);

    const pending = instance.createCredential({ challenge: new Uint8Array(32) });
    instance.cancel();
    release();

    await expect(pending).rejects.toThrow(CeremonySupersededError);
    expect(win.signalUnknown).toHaveBeenCalledWith({ credentialId: bytesToBase64Url(CREDENTIAL_ID), rpId: HOSTNAME });
  });

  it('keeps an unknown attachment as null and no transports when the response cannot list them', async () => {
    const credentials = new FakeCredentials();
    const created = attestationCredential({ prf: PRF_A }) as unknown as Record<string, unknown>;
    const response = { ...(created.response as Record<string, unknown>) };
    delete response.getTransports;
    credentials.nextCreate = {
      ...created,
      authenticatorAttachment: 'hybrid',
      response,
    } as unknown as PublicKeyCredential;
    credentials.nextGet = assertionCredential({ prf: PRF_A });

    const confirmed = await (
      await ceremonies(credentials).createCredential({ challenge: new Uint8Array(32) })
    ).confirm();

    expect(confirmed.attachment).toBeNull();
    expect(confirmed.transports).toEqual([]);
  });

  it('reads no backup flags from missing or short authenticator data and no id from a missing raw id', async () => {
    const credentials = new FakeCredentials();
    const base = assertionCredential({}) as unknown as Record<string, unknown>;
    const response = base.response as Record<string, unknown>;
    credentials.nextGet = {
      ...base,
      rawId: null,
      response: { ...response, authenticatorData: undefined },
    } as unknown as PublicKeyCredential;

    const missing = await ceremonies(credentials).assert({});
    expect(missing).toMatchObject({ backupEligible: false, backedUp: false });
    expect(missing.credentialId).toHaveLength(0);

    const short = new Uint8Array(10).fill(0xff);
    credentials.nextGet = {
      ...base,
      response: { ...response, authenticatorData: short.buffer },
    } as unknown as PublicKeyCredential;
    await expect(ceremonies(credentials).assert({})).resolves.toMatchObject({
      backupEligible: false,
      backedUp: false,
    });
  });

  it('treats a window whose top cannot be read as embedded', async () => {
    const win = fakeWindow();
    Object.defineProperty(win, 'top', {
      get() {
        throw new Error('Blocked a frame from accessing a cross-origin frame');
      },
    });

    await expect(ceremonies(new FakeCredentials(), win).assert({})).rejects.toMatchObject({ code: 'embedded-context' });
  });
});

describe('default credentials', () => {
  const originalNavigator = globalThis.navigator;

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: originalNavigator });
  });

  it('uses navigator.credentials when create and get are functions', async () => {
    const get = jest.fn(async () => assertionCredential({ prf: PRF_A }));
    const create = jest.fn(async () => null);
    const navCreate = jest.fn();
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { credentials: { create, get }, create: navCreate },
    });

    const instance = new PasskeyCeremonies('prd', undefined, fakeWindow());
    await instance.assert({});

    expect(get).toHaveBeenCalled();
    expect(navCreate).not.toHaveBeenCalled();
  });

  it('creates nothing with the dummy: no-credential', async () => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });

    const instance = new PasskeyCeremonies('prd', undefined, fakeWindow());
    await expect(instance.createCredential({ challenge: new Uint8Array(32) })).rejects.toMatchObject({
      code: 'no-credential',
    });
  });

  it('uses the page itself as the window by default', async () => {
    const originalLocation = (globalThis as { location?: unknown }).location;
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { hostname: HOSTNAME } });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { userAgent: 'TestBrowser/1.0', userActivation: { isActive: true } },
    });
    try {
      const credentials = new FakeCredentials();
      credentials.nextGet = assertionCredential({});
      const instance = new PasskeyCeremonies('prd', credentials);

      expect(instance.rpId).toBe(HOSTNAME);
      await expect(instance.assert({})).resolves.toMatchObject({ backupEligible: false });
    } finally {
      Object.defineProperty(globalThis, 'location', { configurable: true, value: originalLocation });
    }
  });

  it('uses the dummy when navigator has create but no credentials', async () => {
    const navCreate = jest.fn(async () => attestationCredential({}));
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { create: navCreate },
    });

    const instance = new PasskeyCeremonies('prd', undefined, fakeWindow());
    await expect(instance.assert({})).rejects.toMatchObject({ code: 'no-credential' });
    expect(navCreate).not.toHaveBeenCalled();
  });
});
