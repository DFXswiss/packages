import type { WalletSessionResponse } from '@dfx.swiss/core';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha2';
import type { KeyRing } from '../derivation/keyring';
import { PassphraseKdf, checkPassphraseKdf } from '../encrypted-secret/encrypted-secret';
import {
  Argon2idFunction,
  checkNewPassword,
  newPassphraseKdf,
  withArgon2idOutput,
} from '../encrypted-secret/passphrase';
import { InvalidWalletNameError } from '../passkey/errors';
import { normalizeWalletName } from '../passkey/wallet-name';
import { PasswordWallet, PasswordWalletDeps } from '../password-wallet/password-wallet';
import { base64UrlEncode, utf8ToBytes, wipeBytes } from '../util/bytes';
import { WalletError, isWalletError } from '../util/errors';

/**
 * The e-mail and password account of wallet-api (switch `emailPasswordLogin`, together with `passwordWallet`): a
 * `password` account without a passkey. Its seed is the password wallet's seed in exactly the same envelope
 * ({@link PasswordWallet}); only the sign-in is new. The device proves the password with a login proof that cannot open
 * the seed: `loginProof = HKDF-SHA-256(Argon2id(password, authSalt, authKdf), salt = empty, info =
 * "dfx-wallet-email-login-v1")`, 32 bytes, base64url. `authKdf` has its own random salt, apart from the salt of the
 * passphrase slot, and the floor of the password wallet. The password, the Argon2id output and every key stay on the
 * device: requests carry only the normalised e-mail address, the Argon2id parameters, the proof and the ciphertexts.
 */

/** HKDF info of the login proof. */
export const EMAIL_LOGIN_PROOF_INFO = 'dfx-wallet-email-login-v1';

/** Longest e-mail address (characters, after normalisation). */
export const EMAIL_MAX_LENGTH = 254;

/**
 * The e-mail address as wallet-api keys it: Unicode NFC, trimmed, lower case. Refused (`invalid-email`) when it is no
 * string, is longer than {@link EMAIL_MAX_LENGTH}, holds white space or a control character, or is not one `@` between
 * a non-empty local part and a domain with a dot.
 */
export function normalizeEmail(email: unknown): string {
  const normalized = typeof email === 'string' ? email.normalize('NFC').trim().toLowerCase() : '';
  if (
    [...normalized].length > EMAIL_MAX_LENGTH ||
    /[\s\p{Cc}]/u.test(normalized) ||
    !/^[^@]+@[^@.]+(\.[^@.]+)+$/u.test(normalized)
  ) {
    throw new WalletError('invalid-email', 'Enter a valid e-mail address');
  }
  return normalized;
}

/**
 * The login proof of `password` under `kdf` (checked first: below the floor `kdf-too-weak`, otherwise malformed
 * `invalid-kdf`, so a server cannot make the proof cheap to guess). Argon2id runs as for a passphrase slot
 * (`derivePassphraseKey`, the same {@link Argon2idFunction}); its output and the HKDF output are wiped before this
 * returns, also on error. Only the base64url proof leaves this function.
 */
export async function deriveEmailLoginProof(input: {
  password: string;
  kdf: PassphraseKdf;
  argon2id?: Argon2idFunction;
}): Promise<string> {
  const kdf = checkPassphraseKdf(input.kdf);
  return withArgon2idOutput(input.password, kdf, input.argon2id, async (loginKey) => {
    const proof = hkdf(sha256, loginKey, new Uint8Array(0), utf8ToBytes(EMAIL_LOGIN_PROOF_INFO), 32);
    try {
      return base64UrlEncode(proof);
    } finally {
      wipeBytes(proof);
    }
  });
}

/**
 * The wallet name of an e-mail registration: `normalizeWalletName` (trimmed, at most 64 UTF-8 bytes, no control, line
 * separator or bidi character) and, as wallet-api's `register` checks it (400 `WalletNameInvalid`), no character of
 * Unicode category C at all (also no format character such as a zero-width joiner). `InvalidWalletNameError` otherwise.
 */
function emailWalletName(name: unknown): string {
  const normalized = normalizeWalletName(name);
  if (/\p{C}/u.test(normalized)) throw new InvalidWalletNameError('must not contain control or format characters');
  return normalized;
}

/** What {@link EmailPasswordWallet} needs: the same as a {@link PasswordWallet}, whose instances it makes. */
export type EmailPasswordWalletDeps = PasswordWalletDeps;

/**
 * A signed-in e-mail account: the wallet session (`token`, `accountId`, as after a passkey sign-in), the unlocked
 * {@link PasswordWallet} of the account (its `slotKey()` is the password key, `lock()` ends it) and its key ring.
 */
export interface EmailWalletSignIn extends WalletSessionResponse {
  wallet: PasswordWallet;
  keys: KeyRing;
}

/**
 * Register, sign in and change the password of an e-mail account. After {@link register} or {@link login} the app
 * holds the same objects as after a passkey sign-in of a password account and `PasswordWallet.create`/`unlock`: it
 * registers the addresses (`WalletApiAuth.syncAddresses(token, keys)`), and lock, `unlock(password)`, the device unlock,
 * imports and wallet management work on the returned {@link PasswordWallet} unchanged.
 */
export class EmailPasswordWallet {
  constructor(private readonly deps: EmailPasswordWalletDeps) {}

  /**
   * Parameters of a new login proof: always the floor defaults (64 MiB, 3 passes, parallelism 1) with a fresh 16-byte
   * salt, never `deps.kdf`. wallet-api's prelogin answers these defaults for an unknown address, so any other stored
   * value would tell that an account exists. `deps.kdf` applies to the passphrase slots only.
   */
  private loginKdf(): PassphraseKdf {
    return newPassphraseKdf({ random: this.deps.random?.bytes });
  }

  private proof(password: string, kdf: PassphraseKdf): Promise<string> {
    return deriveEmailLoginProof({ password, kdf, argon2id: this.deps.argon2id });
  }

  private wallet(session: WalletSessionResponse): PasswordWallet {
    return new PasswordWallet(this.deps, { token: session.token, walletAccountId: session.accountId });
  }

  /**
   * Ends a session that was opened but cannot be handed out (its set-up failed); a failure of the sign-out is dropped,
   * the original error stands.
   */
  private async abandon(session: WalletSessionResponse, error: unknown): Promise<never> {
    await this.deps.api.logout(session.token).catch(() => undefined);
    throw error;
  }

  /**
   * Creates an e-mail account (`POST wallet/email/register`) and sets up its wallet seed with
   * `PasswordWallet.create(password)` (`POST wallet/seed`), so the seed envelope is the password wallet's. The login
   * proof gets fresh Argon2id parameters with a random 16-byte salt. Refused before any request for a password shorter
   * than `PASSWORD_MIN_LENGTH` (`weak-password`), an invalid address (`invalid-email`) or wallet name
   * (`InvalidWalletNameError`). wallet-api answers 409 `EmailTaken` for a known address and 403
   * `WalletFeatureDisabled` while a switch is off (as `ApiException`). When the seed set-up fails after the account was
   * made, the session is signed out and the error stands; {@link login} with the same password finishes the set-up.
   */
  async register(input: { email: string; password: string; walletName?: string }): Promise<EmailWalletSignIn> {
    checkNewPassword(input.password);
    const email = normalizeEmail(input.email);
    const walletName = input.walletName === undefined ? undefined : emailWalletName(input.walletName);
    const kdf = this.loginKdf();
    const loginProof = await this.proof(input.password, kdf);
    const session = await this.deps.api.emailRegister({
      email,
      kdf,
      loginProof,
      ...(walletName === undefined ? {} : { walletName }),
    });
    const wallet = this.wallet(session);
    try {
      const keys = await wallet.create(input.password);
      return { ...session, wallet, keys };
    } catch (error) {
      return this.abandon(session, error);
    }
  }

  /**
   * Signs in (`POST wallet/email/prelogin`, then `POST wallet/email/login`) and opens the wallet seed with
   * `PasswordWallet.unlock(password)` (`GET wallet/seed`). An account whose registration ended before its seed was
   * stored gets it now (`PasswordWallet.create`). A wrong password and an unknown address both fail with wallet-api's
   * 401 `EmailLoginFailed`; 429 `EmailLoginRateLimited` and 403 `WalletFeatureDisabled` stand as they come
   * (`ApiException`). Parameters below the floor in the prelogin answer are refused before Argon2id runs
   * (`kdf-too-weak`). A failure after the sign-in signs the session out; the error stands.
   */
  async login(input: { email: string; password: string }): Promise<EmailWalletSignIn> {
    const email = normalizeEmail(input.email);
    if (typeof input.password !== 'string' || input.password.length === 0) {
      throw new WalletError('invalid-password', 'A password is required');
    }
    const { kdf } = await this.deps.api.emailPrelogin({ email });
    const loginProof = await this.proof(input.password, kdf);
    const session = await this.deps.api.emailLogin({ email, loginProof });
    const wallet = this.wallet(session);
    try {
      let keys: KeyRing;
      try {
        keys = await wallet.unlock(input.password);
      } catch (error) {
        if (!isWalletError(error, 'wallet-seed-missing')) throw error;
        keys = await wallet.create(input.password);
      }
      return { ...session, wallet, keys };
    } catch (error) {
      return this.abandon(session, error);
    }
  }

  /**
   * Changes the password of the e-mail account of `wallet` (a {@link PasswordWallet} of {@link register} or
   * {@link login}, or one the app made with the same session): every passphrase slot is re-wrapped as in
   * `PasswordWallet.changePassword` (a wrong `currentPassword` fails with `slot-auth-failed` before anything is sent),
   * then the current login proof (parameters from `POST wallet/email/prelogin`), a new proof under fresh parameters and
   * the new slots go out at once (`POST wallet/email/password`). The current proof is the step-up instead of a passkey
   * assertion. wallet-api answers 401 `EmailLoginFailed` for a wrong proof and 409 `PassphraseSlotsMismatch` when the
   * slots are not exactly those of the account. While unlocked, `wallet.slotKey()` is the new password key afterwards.
   */
  async changePassword(input: {
    wallet: PasswordWallet;
    email: string;
    currentPassword: string;
    newPassword: string;
  }): Promise<void> {
    checkNewPassword(input.newPassword);
    const email = normalizeEmail(input.email);
    await input.wallet.changePasswordWith({
      currentPassword: input.currentPassword,
      newPassword: input.newPassword,
      commit: async (slots, { session, checkUnlocked }) => {
        const { kdf: currentKdf } = await this.deps.api.emailPrelogin({ email });
        const loginProof = await this.proof(input.currentPassword, currentKdf);
        const kdf = this.loginKdf();
        const newLoginProof = await this.proof(input.newPassword, kdf);
        checkUnlocked();
        await this.deps.api.emailChangePassword({ loginProof, kdf, newLoginProof, slots }, session.token);
      },
    });
  }
}
