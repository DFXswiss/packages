import type { WalletEnv } from '../config/environment';
import { rpIdFor } from '../config/environment';
import { prfInputV1 } from '../derivation/v1';
import { prfInputEncryptedSecretV1 } from '../encrypted-secret/encrypted-secret';
import { equalBytes } from '../util/bytes';
import { randomBytes } from '../util/random';
import { CeremonyGate, CeremonyRun } from './ceremony-gate';
import {
  CeremonySupersededError,
  EmbeddedContextError,
  PasskeyError,
  PrfMismatchError,
  PrfUnavailableError,
  UserActivationMissingError,
  WrongOriginError,
} from './errors';
import { isIpadDesktopMode } from './platform';
import { normalizeWalletName } from './wallet-name';
import { PrfClientInputs, PrfClientResults, WebAuthnJson, bytesToBase64Url, credentialToJSON } from './webauthn-json';

/** Credentials surface the ceremonies drive (the browser's, or a fake in tests). */
export interface CeremonyCredentials {
  create(options: CredentialCreationOptions): Promise<PublicKeyCredential | null>;
  get(options: CredentialRequestOptions): Promise<PublicKeyCredential | null>;
}

/** Window surface the ceremonies inspect. */
export interface CeremonyWindow {
  location: { hostname: string };
  navigator: {
    userAgent: string;
    userActivation?: { isActive: boolean };
    platform?: string;
    maxTouchPoints?: number;
  };
  PublicKeyCredential?: {
    signalUnknownCredential?: (input: { credentialId: string; rpId: string }) => Promise<void>;
  };
}

/** A created passkey that still needs its confirming second tap (§6.3). */
export interface PendingSeedPasskey {
  readonly credentialId: Uint8Array;
  /** Tap 2: the confirming `get()` that proves the credential and yields the PRF output. */
  confirm(): Promise<CreatedSeedPasskey>;
  /**
   * Tap 2 of a registration that may become a password account (wallet-api switch `passwordWallet`): a passkey whose
   * authenticator gives no PRF output, neither on `create()` nor on the confirming `get()`, comes back as a
   * {@link CreatedPasswordPasskey} instead of failing with `PrfUnavailableError`. A credential that gave PRF output on
   * `create()` but none on `get()` still fails, and so does a confirmation without any assertion.
   */
  confirm(options: { allowPassword: true }): Promise<CreatedSeedPasskey | CreatedPasswordPasskey>;
  /** Drops the aborted registration and tells the platform the credential is unknown. */
  abort(): Promise<void>;
}

export interface CreatedSeedPasskey {
  credentialId: Uint8Array;
  userHandle: Uint8Array;
  /** The `create()` result serialized for the API (PRF results stripped). */
  attestation: WebAuthnJson;
  /** The confirming `get()` result serialized for the API (PRF results stripped). */
  assertion: WebAuthnJson;
  prfOutput: Uint8Array;
  /** Second PRF output (`prfInputEncryptedSecretV1`): the key of the imported seeds' slots (M-03 part B), if given. */
  prfSecond?: Uint8Array;
  attachment: AuthenticatorAttachment | null;
  transports: string[];
}

/** A confirmed passkey without PRF output: it proves the account, the seed is kept under a password instead. */
export interface CreatedPasswordPasskey extends Omit<CreatedSeedPasskey, 'prfOutput' | 'prfSecond'> {
  prfOutput?: undefined;
  prfSecond?: undefined;
}

export interface SeedAssertion {
  credentialId: Uint8Array;
  /** The `get()` result serialized for the API (PRF results stripped). */
  assertion: WebAuthnJson;
  prfOutput?: Uint8Array;
  /** Second PRF output for the imported seeds' slot key, when the authenticator gives it. */
  prfSecond?: Uint8Array;
  backupEligible: boolean;
  backedUp: boolean;
}

/**
 * The PRF inputs of a ceremony that reads the seed: `first` derives the passkey wallet (v1, frozen); `second`, only
 * when the caller opens a session that uses imported seeds, the slot key of those (one tap yields both).
 */
function prfInputs(withSecond: boolean): PrfClientInputs {
  const evaluation = withSecond
    ? { first: prfInputV1(), second: prfInputEncryptedSecretV1() }
    : { first: prfInputV1() };
  return { prf: { eval: evaluation } } as PrfClientInputs;
}

const TIMEOUT_MS = 300_000;
const CRED_PARAMS: PublicKeyCredentialParameters[] = [
  { type: 'public-key', alg: -7 },
  { type: 'public-key', alg: -257 },
];

function copy(input: BufferSource | null | undefined): Uint8Array<ArrayBuffer> {
  if (!input) return new Uint8Array(0);
  const out = new Uint8Array(input.byteLength);
  out.set(
    input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength),
  );
  return out;
}

/** Copies caller bytes into a plain ArrayBuffer-backed view, the WebAuthn `BufferSource` shape. */
function source(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.length);
  out.set(bytes);
  return out;
}

function readPrf(credential: PublicKeyCredential, which: 'first' | 'second'): Uint8Array | undefined {
  const results = credential.getClientExtensionResults() as PrfClientResults;
  const output = results.prf?.results?.[which];
  if (output === undefined || output === null) return undefined;
  const bytes = copy(output);
  return bytes.length > 0 ? bytes : undefined;
}

function readPrfFirst(credential: PublicKeyCredential): Uint8Array | undefined {
  return readPrf(credential, 'first');
}

function backupFlags(authenticatorData: ArrayBuffer | undefined): { backupEligible: boolean; backedUp: boolean } {
  const bytes = authenticatorData ? new Uint8Array(authenticatorData) : new Uint8Array();
  const flags = bytes.length > 32 ? bytes[32] : 0;
  return { backupEligible: (flags & 0x08) !== 0, backedUp: (flags & 0x10) !== 0 };
}

function userHandleLabel(now = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `DFX Wallet ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

/** Browser `navigator.credentials` when both `create` and `get` exist; otherwise a dummy that resolves null. */
function defaultCredentials(): CeremonyCredentials {
  const credentials = (globalThis as { navigator?: { credentials?: { create?: unknown; get?: unknown } } }).navigator
    ?.credentials;
  if (typeof credentials?.create === 'function' && typeof credentials?.get === 'function') {
    return credentials as CeremonyCredentials;
  }
  return { create: async () => null, get: async () => null };
}

/**
 * The wallet's passkey ceremonies. Every option is built locally — only the challenge comes from the
 * server — and exactly one ceremony runs at a time; a newer call or `cancel()` supersedes the running one.
 * No AbortSignal is passed on iOS/iPadOS WebKit (it breaks ceremonies there); superseding still applies.
 */
export class PasskeyCeremonies {
  private readonly gate = new CeremonyGate();

  constructor(
    private readonly env: WalletEnv,
    private readonly credentials: CeremonyCredentials = defaultCredentials(),
    private readonly win: CeremonyWindow = globalThis as unknown as CeremonyWindow,
  ) {}

  /** RP ID of every ceremony of this page: {@link rpIdFor} of the environment and the page host. */
  get rpId(): string {
    return rpIdFor(this.env, this.win.location.hostname);
  }

  /** Tap 1 of the registration: creates the credential with the PRF extension and returns the pending passkey. */
  async createCredential(input: {
    challenge: Uint8Array;
    excludeCredentialIds?: Uint8Array[];
    /** User handle chosen by the server (wallet-api `user.id`); a random 32-byte handle when omitted. */
    userId?: Uint8Array;
    /** Restricts the authenticator, e.g. `platform` as wallet-api requires; unrestricted when omitted. */
    authenticatorAttachment?: AuthenticatorAttachment;
    /**
     * `user.name` and `user.displayName` of the passkey, e.g. the wallet name the customer chose; trimmed and
     * validated ({@link normalizeWalletName}), an invalid name throws `InvalidWalletNameError` before the ceremony.
     * Defaults to `DFX Wallet <yyyy-mm-dd hh:mm>` when omitted.
     */
    userName?: string;
  }): Promise<PendingSeedPasskey> {
    const label = input.userName === undefined ? userHandleLabel() : normalizeWalletName(input.userName);
    this.requireTopLevelOrigin();
    this.requireActivation();

    const userId = source(input.userId && input.userId.length > 0 ? input.userId : randomBytes(32));
    const options: CredentialCreationOptions = {
      publicKey: {
        challenge: source(input.challenge),
        rp: { id: this.rpId, name: 'DFX' },
        user: { id: userId, name: label, displayName: label },
        pubKeyCredParams: CRED_PARAMS,
        authenticatorSelection: {
          residentKey: 'required',
          requireResidentKey: true,
          userVerification: 'required',
          ...(input.authenticatorAttachment ? { authenticatorAttachment: input.authenticatorAttachment } : {}),
        },
        attestation: 'none',
        timeout: TIMEOUT_MS,
        excludeCredentials: (input.excludeCredentialIds ?? []).map((id) => ({
          type: 'public-key' as const,
          id: source(id),
        })),
        extensions: { prf: { eval: { first: prfInputV1() } } } as PrfClientInputs,
      },
    };

    const { result, run } = await this.call((signal) => this.credentials.create(this.withSignal(options, signal)));
    const credential = result;
    try {
      run.checkCurrent();
    } catch (error) {
      if (credential) await this.signalUnknownCredential(copy(credential.rawId));
      throw error;
    }
    if (!credential) throw new PasskeyError('no-credential', 'The authenticator returned no credential');

    const rawAttachment = credential.authenticatorAttachment;
    const attachment: AuthenticatorAttachment | null =
      rawAttachment === 'platform' || rawAttachment === 'cross-platform' ? rawAttachment : null;
    const transports: string[] =
      ((credential.response as AuthenticatorAttestationResponse).getTransports?.() as string[] | undefined) ?? [];

    const credentialId = copy(credential.rawId);
    // The attestation response carries no user handle; the server gets the id this wallet generated.
    const userHandle = userId;
    const attestation = credentialToJSON(credential);
    const prfFromCreate = readPrfFirst(credential);

    const confirmingGet = (id: Uint8Array) => this.confirmingGet(id, input.challenge);
    const signalUnknown = (id: Uint8Array) => this.signalUnknownCredential(id);
    const confirm = (async (options?: { allowPassword?: boolean }) => {
      const assertionCredential = await confirmingGet(credentialId);
      const prfOutput = assertionCredential ? readPrfFirst(assertionCredential) : undefined;
      // Without PRF output only a password registration goes on, and only when create() gave none either.
      const passwordAccount = !prfOutput && !prfFromCreate && options?.allowPassword === true;
      if (!assertionCredential || (!prfOutput && !passwordAccount)) {
        await signalUnknown(credentialId);
        throw new PrfUnavailableError();
      }
      const base = { credentialId, userHandle, attestation, assertion: credentialToJSON(assertionCredential) };
      if (!prfOutput) return { ...base, attachment, transports };
      if (prfFromCreate && !equalBytes(prfOutput, prfFromCreate)) {
        await signalUnknown(credentialId);
        throw new PrfMismatchError();
      }
      const prfSecond = readPrf(assertionCredential, 'second');
      return { ...base, prfOutput, ...(prfSecond ? { prfSecond } : {}), attachment, transports };
    }) as PendingSeedPasskey['confirm'];
    return {
      credentialId,
      confirm,
      async abort(): Promise<void> {
        await signalUnknown(credentialId);
      },
    };
  }

  /** A login assertion with PRF output when the authenticator provides it.
   * `continueCeremony` skips the user-activation check: only for a retry inside a ceremony that already ran create(),
   * and for the step-up of a password change, which asks the passkey after its Argon2id derivations.
   * `withoutUserActivation` skips it for a sign-in the page starts by itself (`WalletApiAuth.login`), never for a
   * confirmation; the browser still decides whether its prompt needs a click. */
  async assert(input: {
    challenge?: Uint8Array;
    credentialId?: Uint8Array;
    continueCeremony?: boolean;
    withoutUserActivation?: boolean;
    /** Also ask for the second PRF output (the imported seeds' slot key): login and unlock only. */
    withSlotKey?: boolean;
    /**
     * A ceremony that opens no secret (the passkey confirmation of a payment): the request carries no PRF extension, so
     * the authenticator evaluates nothing, and the answer has no PRF output even if an authenticator sent one.
     */
    withoutPrf?: boolean;
  }): Promise<SeedAssertion> {
    this.requireTopLevelOrigin();
    if (!input.continueCeremony && input.withoutUserActivation !== true) this.requireActivation();
    const withoutPrf = input.withoutPrf === true;

    const options: CredentialRequestOptions = {
      publicKey: {
        challenge: source(input.challenge ?? randomBytes(32)),
        rpId: this.rpId,
        userVerification: 'required',
        timeout: TIMEOUT_MS,
        ...(input.credentialId
          ? { allowCredentials: [{ type: 'public-key' as const, id: source(input.credentialId) }] }
          : {}),
        ...(withoutPrf ? {} : { extensions: prfInputs(input.withSlotKey === true) }),
      },
    };

    const { result, run } = await this.call((signal) => this.credentials.get(this.withSignal(options, signal)));
    run.checkCurrent();
    const credential = result;
    if (!credential) throw new PasskeyError('no-credential', 'The authenticator returned no assertion');

    if (withoutPrf) {
      return {
        credentialId: copy(credential.rawId),
        assertion: credentialToJSON(credential),
        ...backupFlags((credential.response as AuthenticatorAssertionResponse).authenticatorData),
      };
    }
    const prfSecond = readPrf(credential, 'second');
    return {
      credentialId: copy(credential.rawId),
      assertion: credentialToJSON(credential),
      prfOutput: readPrfFirst(credential),
      ...(prfSecond ? { prfSecond } : {}),
      ...backupFlags((credential.response as AuthenticatorAssertionResponse).authenticatorData),
    };
  }

  /** Best-effort `signalUnknownCredential` for aborted registrations (§4.2); never throws. */
  async signalUnknownCredential(credentialId: Uint8Array): Promise<void> {
    try {
      await this.win.PublicKeyCredential?.signalUnknownCredential?.({
        credentialId: bytesToBase64Url(credentialId),
        rpId: this.rpId,
      });
    } catch {
      // signalling is advisory; a rejection must never break the ceremony
    }
  }

  /** Supersedes the running ceremony without starting a new one. */
  cancel(): void {
    this.gate.cancelActive();
  }

  /** Tap 2 helper: the confirming `get()` restricted to the new credential; the caller checks its PRF output.
   * The gesture that opened tap 1 does not survive that dialog, so this prompt is not gated on it. */
  private async confirmingGet(credentialId: Uint8Array, challenge: Uint8Array): Promise<PublicKeyCredential | null> {
    const options: CredentialRequestOptions = {
      publicKey: {
        challenge: source(challenge),
        rpId: this.rpId,
        allowCredentials: [{ type: 'public-key', id: source(credentialId) }],
        userVerification: 'required',
        timeout: TIMEOUT_MS,
        // The confirming tap of a registration opens the new session: it gives the slot key as well.
        extensions: prfInputs(true),
      },
    };
    const { result, run } = await this.call((signal) => this.credentials.get(this.withSignal(options, signal)));
    run.checkCurrent();
    return result;
  }

  /** Runs one gated WebAuthn call: user gesture, superseding, and the platform-appropriate signal. */
  private async call<T>(
    action: (signal: AbortSignal | undefined) => Promise<T>,
  ): Promise<{ result: T; run: CeremonyRun }> {
    const nav = this.win.navigator;
    const allowSignal = !isIpadDesktopMode(nav) && !/iPhone|iPad|iPod/i.test(nav.userAgent);
    const controller = allowSignal ? new AbortController() : undefined;

    const run = this.gate.begin(() => controller?.abort());
    try {
      const result = await action(controller?.signal);
      return { result, run };
    } catch (error) {
      if (!run.isCurrent()) throw new CeremonySupersededError();
      throw error;
    }
  }

  private withSignal<T extends { signal?: AbortSignal }>(options: T, signal: AbortSignal | undefined): T {
    return signal ? { ...options, signal } : options;
  }

  private requireTopLevelOrigin(): void {
    if (this.win.location.hostname !== this.rpId) {
      throw new WrongOriginError(this.win.location.hostname, this.rpId);
    }
    // `top` is only readable on same-origin pages; a cross-origin access throws and means embedded (NG3).
    try {
      const top = (this.win as unknown as { top?: unknown }).top;
      if (top !== undefined && top !== this.win) throw new EmbeddedContextError();
    } catch (error) {
      if (error instanceof EmbeddedContextError) throw error;
      throw new EmbeddedContextError();
    }
  }

  private requireActivation(): void {
    const activation = this.win.navigator.userActivation;
    if (activation && !activation.isActive) throw new UserActivationMissingError();
  }
}
