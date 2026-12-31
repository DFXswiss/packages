import type { WalletEmailTransactionConfirmation, WalletSessionResponse } from '@dfx.swiss/core';
import type { KeyRing } from '../derivation/keyring';
import type { PassphraseKdf } from '../encrypted-secret/encrypted-secret';
import { checkNewPassword, newPassphraseKdf } from '../encrypted-secret/passphrase';
import type { ConfirmableEvmPayment, EvmTransactionConfirmer } from '../evm/evm-confirmation';
import { readFields } from '../evm/evm-fields';
import { InvalidWalletNameError } from '../passkey/errors';
import { normalizeWalletName } from '../passkey/wallet-name';
import { PasswordWallet, PasswordWalletDeps } from '../password-wallet/password-wallet';
import type { ConfirmableBitcoinPayment, TransactionConfirmer } from '../session/bitcoin-send';
import { WalletError, isWalletError } from '../util/errors';
import { normalizeEmail } from './email-address';
import {
  emailEvmConfirmer,
  EmailPasswordPrompt,
  emailPasswordConfirmer,
  emailSparkSendConfirmer,
} from './email-confirmation';
import type { ConfirmableSparkSend, SparkTransactionConfirmer } from '../spark/device/spark-send-confirmation';
import { deriveEmailCredentials, deriveEmailLoginProof } from './email-keys';

/**
 * The e-mail and password account of wallet-api (switch `emailPasswordLogin`, together with `passwordWallet`): a
 * `password` account without a passkey. Its seed is the password wallet's seed in exactly the same envelope
 * ({@link PasswordWallet}); only the sign-in is new. The device proves the password with a login proof that cannot open
 * the seed: `loginProof = HKDF-SHA-256(Argon2id(password, authSalt, authKdf), salt = empty, info =
 * "dfx-wallet-email-login-v1")`, 32 bytes, base64url. `authKdf` has its own random salt, apart from the salt of the
 * passphrase slot, and the floor of the password wallet. The same Argon2id output gives the confirmation key, whose
 * Ed25519 public key (`confirmPublicKey`, `newConfirmPublicKey`) register, a login and a password change send and which signs a transaction confirmation
 * (`email-keys.ts`). The password, the Argon2id output and every private key stay on the device: requests carry only
 * the normalised e-mail address, the Argon2id parameters, the proof, the public key, signatures and the ciphertexts.
 */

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
 * registers the addresses (`WalletApiAuth.syncAddresses(token, keys, undefined, accountId)`, with the `accountId` of the
 * answer: a Spark address is stored only with the proof of its identity, which names the account), and lock,
 * `unlock(password)`, the device unlock, imports and wallet management work on the returned {@link PasswordWallet}
 * unchanged.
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

  /** The login proof and the confirmation public key of a new password, from one Argon2id run. */
  private credentials(password: string, kdf: PassphraseKdf): Promise<{ loginProof: string; confirmPublicKey: string }> {
    return deriveEmailCredentials({ password, kdf, argon2id: this.deps.argon2id });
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
    const { loginProof, confirmPublicKey } = await this.credentials(input.password, kdf);
    const session = await this.deps.api.emailRegister({
      email,
      kdf,
      loginProof,
      confirmPublicKey,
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
   * Signs in (`POST wallet/email/prelogin`, then `POST wallet/email/login` with the login proof and the confirmation
   * public key `confirmPublicKey`, which wallet-api stores only for an account without one) and opens the wallet seed with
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
    // The confirmation key comes from the same Argon2id run as the proof; wallet-api stores it only for an account that
    // has none yet (one registered before the key), so a login repairs such an account (409 `ConfirmationKeyMissing`
    // at `confirm/begin`).
    const { loginProof, confirmPublicKey } = await this.credentials(input.password, kdf);
    const session = await this.deps.api.emailLogin({ email, loginProof, confirmPublicKey });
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
        const { loginProof: newLoginProof, confirmPublicKey: newConfirmPublicKey } = await this.credentials(
          input.newPassword,
          kdf,
        );
        checkUnlocked();
        await this.deps.api.emailChangePassword(
          { loginProof, kdf, newLoginProof, newConfirmPublicKey, slots },
          session.token,
        );
      },
    });
  }

  /**
   * The gate of `BitcoinSend` (`confirmTransaction`) for an e-mail session of this account (`emailPasswordConfirmer`
   * with this instance's `api` and `argon2id`): the password, checked on the device, signs the one-time challenge of
   * `confirm/begin` with the account's confirmation key.
   */
  transactionConfirmer(input: {
    wallet: PasswordWallet;
    token: string;
    askPassword: EmailPasswordPrompt<ConfirmableBitcoinPayment>;
  }): TransactionConfirmer<WalletEmailTransactionConfirmation> {
    return emailPasswordConfirmer({ ...input, api: this.deps.api, argon2id: this.deps.argon2id });
  }

  /**
   * The same gate for `EvmSend` (`emailEvmConfirmer` with this instance's `api` and `argon2id`). `askPassword` may be a
   * method of a class; an input that cannot be read is `evm-unreadable-input`.
   */
  evmTransactionConfirmer(input: {
    wallet: PasswordWallet;
    token: string;
    askPassword: EmailPasswordPrompt<ConfirmableEvmPayment>;
  }): EvmTransactionConfirmer<WalletEmailTransactionConfirmation> {
    const own = readFields(input, ['wallet', 'token', 'askPassword']) as typeof input;
    return emailEvmConfirmer({
      wallet: own.wallet,
      token: own.token,
      askPassword: (payment) => own.askPassword.call(input, payment),
      api: this.deps.api,
      argon2id: this.deps.argon2id,
    });
  }

  /**
   * The gate of `SparkDeviceSession` (`confirmTransaction`) for an e-mail session of this account
   * (`emailSparkSendConfirmer` with this instance's `api` and `argon2id`): the password, checked on the device, signs
   * the one-time challenge of `spark/send/:id/confirm/begin` with the account's confirmation key.
   */
  sparkSendConfirmer(input: {
    wallet: PasswordWallet;
    token: string;
    askPassword: EmailPasswordPrompt<ConfirmableSparkSend>;
  }): SparkTransactionConfirmer {
    return emailSparkSendConfirmer({ ...input, api: this.deps.api, argon2id: this.deps.argon2id });
  }
}
