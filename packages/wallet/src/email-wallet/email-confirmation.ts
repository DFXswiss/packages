import type { WalletApi, WalletEmailTransactionConfirmation } from '@dfx.swiss/core';
import type { Argon2idFunction } from '../encrypted-secret/passphrase';
import type { PasswordWallet } from '../password-wallet/password-wallet';
import type { ConfirmableBitcoinPayment, TransactionConfirmer } from '../session/bitcoin-send';
import { checkConfirmationChallenge, transactionConfirmationDigest } from '../session/wallet-api-auth';
import { WalletError } from '../util/errors';
import { normalizeEmail } from './email-address';
import { signEmailConfirmation } from './email-keys';

/**
 * The confirmation of an e-mail account (owner decision of 2026-12-15, CONTRIBUTING.md "Password wallets are equal to
 * PRF wallets", item 4): wherever the wallet asks for a passkey to confirm (payment, sell, cancellation, signing,
 * opening), an e-mail account has none and confirms with its wallet password instead, checked on this device with
 * `PasswordWallet.slotKeyFromPassword`. A wrong password fails with `EncryptedSecretUnreadableError`
 * (`slot-auth-failed`) and confirms nothing. For a prepared payment wallet-api checks the confirmation as well: the
 * password signs the one-time challenge of `confirm/begin` with the account's confirmation key (`email-keys.ts`).
 * Neither the password nor a key is sent or kept.
 */

/**
 * Asks the user for the wallet password of this confirmation; `undefined` (or an empty text) when the user cancels.
 * The app shows what is confirmed (for a payment, `payment` names it).
 */
export type EmailPasswordPrompt<T> = (subject: T) => Promise<string | undefined>;

/** The password of a confirmation, asked and checked against the wallet seed's passphrase slot. */
async function checkedPassword<T>(wallet: PasswordWallet, askPassword: EmailPasswordPrompt<T>, subject: T) {
  const password = await askPassword(subject);
  if (typeof password !== 'string' || password.length === 0) {
    throw new WalletError('confirmation-cancelled', 'The confirmation was cancelled');
  }
  // The key it gives is dropped here; the check is that the stored slot opens with it.
  await wallet.slotKeyFromPassword(password);
  return password;
}

/**
 * Asks for the wallet password and checks it on this device against the wallet seed's passphrase slot
 * (`PasswordWallet.slotKeyFromPassword`), for every confirmation that is not a prepared payment (sell, signing,
 * opening). Resolves when the password is right; rejects otherwise: `confirmation-cancelled` when the user gave none,
 * `slot-auth-failed` for a wrong password, and the errors of `slotKeyFromPassword` (`wallet-locked`,
 * `wallet-seed-missing`, ...). Nothing is sent but `GET wallet/seed`.
 */
export async function confirmWithPassword<T>(input: {
  wallet: PasswordWallet;
  askPassword: EmailPasswordPrompt<T>;
  subject: T;
}): Promise<void> {
  await checkedPassword(input.wallet, input.askPassword, input.subject);
}

/**
 * The gate of `BitcoinSend` (`confirmTransaction`) for an e-mail session, in place of `WalletApiAuth.transactionConfirmation`
 * (which answers `credential-required` without a passkey), for a payment, a cancellation or a DFX Ultra payment:
 *
 * 1. asks the app's `askPassword(payment)` and checks the password on the device (as {@link confirmWithPassword});
 *    a wrong or missing one rejects before anything else is sent, so `BitcoinSend` signs nothing and releases the
 *    prepared payment;
 * 2. `POST prepare/:prepareId/confirm/begin` of the session (`token`), whose answer must be bound to exactly this
 *    payment (`confirmation-mismatch` otherwise, as for a passkey);
 * 3. the Argon2id parameters of the account (`POST email/prelogin` of `email`), then the confirmation key from the
 *    password, and a BIP340 signature of SHA-256(`dfx-wallet-email-confirm-v1` || challenge || digest);
 *
 * and answers `{ challengeId, signature }` for the submit. Every secret is wiped once the signature is made.
 * `email` is checked when the gate is made (`invalid-email`).
 */
export function emailPasswordConfirmer(input: {
  api: WalletApi;
  wallet: PasswordWallet;
  token: string;
  email: string;
  askPassword: EmailPasswordPrompt<ConfirmableBitcoinPayment>;
  argon2id?: Argon2idFunction;
  /** BIP340 auxiliary randomness (32 bytes) per signature; fresh by default, for tests only. */
  auxRand?: () => Uint8Array;
}): TransactionConfirmer {
  const email = normalizeEmail(input.email);
  return async (payment): Promise<WalletEmailTransactionConfirmation> => {
    const password = await checkedPassword(input.wallet, input.askPassword, payment);
    const options = await input.api.bitcoinConfirmBegin(payment.blockchain, payment.prepareId, input.token);
    const challenge = checkConfirmationChallenge(options, payment);
    const { kdf } = await input.api.emailPrelogin({ email });
    const signature = await signEmailConfirmation({
      password,
      kdf,
      challenge,
      digest: transactionConfirmationDigest(payment),
      argon2id: input.argon2id,
      auxRand: input.auxRand?.(),
    });
    return { challengeId: options.challengeId, signature };
  };
}
