import type { WalletTransactionConfirmation } from '@dfx.swiss/core';
import type { PasswordWallet } from '../password-wallet/password-wallet';
import type { ConfirmableBitcoinPayment, TransactionConfirmer } from '../session/bitcoin-send';
import { WalletError } from '../util/errors';

/**
 * The confirmation of an e-mail account (owner decision of 2026-12-15, CONTRIBUTING.md "Password wallets are equal to
 * PRF wallets", item 4): wherever the wallet asks for a passkey to confirm (payment, sell, cancellation, signing,
 * opening), an e-mail account has none and confirms with its wallet password instead, checked on this device with
 * `PasswordWallet.slotKeyFromPassword`. A wrong password fails with `EncryptedSecretUnreadableError`
 * (`slot-auth-failed`) and confirms nothing. The password is not kept and nothing of it is sent.
 */

/**
 * Asks the user for the wallet password of this confirmation; `undefined` (or an empty text) when the user cancels.
 * The app shows what is confirmed (for a payment, `payment` names it).
 */
export type EmailPasswordPrompt<T> = (subject: T) => Promise<string | undefined>;

/**
 * The server-side part of the confirmation of a payment of an e-mail account: what wallet-api checks at submit for an
 * account without a passkey (wallet-api#176, built for e-mail accounts by wallet-api#183). wallet-api has not published
 * this contract yet; until it has, no server-side confirmation is sent and this hook stays unset. Called only after the
 * password was checked; its answer goes with the submit like a passkey confirmation.
 */
export type EmailServerConfirmation = (
  payment: ConfirmableBitcoinPayment,
) => Promise<WalletTransactionConfirmation | undefined>;

/**
 * Asks for the wallet password and checks it on this device against the wallet seed's passphrase slot
 * (`PasswordWallet.slotKeyFromPassword`). Resolves when the password is right; rejects otherwise: `confirmation-cancelled`
 * when the user gave none, `slot-auth-failed` for a wrong password, and the errors of `slotKeyFromPassword`
 * (`wallet-locked`, `wallet-seed-missing`, ...). The derived key is dropped; nothing is sent but `GET wallet/seed`.
 */
export async function confirmWithPassword<T>(input: {
  wallet: PasswordWallet;
  askPassword: EmailPasswordPrompt<T>;
  subject: T;
}): Promise<void> {
  const password = await input.askPassword(input.subject);
  if (typeof password !== 'string' || password.length === 0) {
    throw new WalletError('confirmation-cancelled', 'The confirmation was cancelled');
  }
  await input.wallet.slotKeyFromPassword(password);
}

/**
 * The gate of `BitcoinSend` (`confirmTransaction`) for an e-mail session, in place of `WalletApiAuth.transactionConfirmation`
 * (which answers `credential-required` without a passkey): it asks the app's `askPassword` with the payment and checks
 * the password with {@link confirmWithPassword}. A wrong or missing password rejects, so `BitcoinSend` signs nothing and
 * releases the prepared payment. A right one answers the server-side confirmation of `serverConfirmation` when it is set,
 * else `undefined` (no confirmation is sent).
 */
export function emailPasswordConfirmer(input: {
  wallet: PasswordWallet;
  askPassword: EmailPasswordPrompt<ConfirmableBitcoinPayment>;
  serverConfirmation?: EmailServerConfirmation;
}): TransactionConfirmer {
  return async (payment) => {
    await confirmWithPassword({ wallet: input.wallet, askPassword: input.askPassword, subject: payment });
    return input.serverConfirmation ? input.serverConfirmation(payment) : undefined;
  };
}
