import type {
  WalletApi,
  WalletEmailConfirmationKeyParameters,
  WalletEmailTransactionConfirmation,
  WalletSparkSendConfirmationBeginResponse,
} from '@dfx.swiss/core';
import { isWalletFeatureDisabled } from '@dfx.swiss/core';
import type { Argon2idFunction } from '../encrypted-secret/passphrase';
import { ConfirmableEvmPayment, EvmTransactionConfirmer, readConfirmablePayment } from '../evm/evm-confirmation';
import { readFields } from '../evm/evm-fields';
import type { PasswordWallet } from '../password-wallet/password-wallet';
import type { ConfirmableBitcoinPayment, TransactionConfirmer } from '../session/bitcoin-send';
import { confirmBeginAnswer } from '../session/bitcoin-send-input';
import {
  checkConfirmationChallenge,
  checkEvmConfirmationChallenge,
  evmConfirmBeginAnswer,
  otherConfirmationKind,
} from '../session/wallet-api-auth';
import {
  checkSparkSendConfirmationChallenge,
  SPARK_CONFIRMATION_CHALLENGE_LIFETIME_MS,
  type ConfirmableSparkSend,
  type SparkTransactionConfirmer,
} from '../spark/device/spark-send-confirmation';
import { WalletError } from '../util/errors';
import { EMAIL_CONFIRM_INFO, signEmailConfirmation } from './email-keys';

/**
 * The confirmation of an e-mail account (owner decision of 2026-12-15, CONTRIBUTING.md "Password wallets are equal to
 * PRF wallets", item 4): wherever the wallet asks for a passkey to confirm (payment, sell, cancellation, signing,
 * opening), an e-mail account has none and confirms with its wallet password instead, checked on this device with
 * `PasswordWallet.slotKeyFromPassword`. A wrong password fails with `EncryptedSecretUnreadableError`
 * (`slot-auth-failed`) and confirms nothing. For a prepared payment wallet-api checks the confirmation as well
 * (wallet-api#176, README "Transaction confirmation", "E-mail accounts"): the password's Ed25519 confirmation key signs
 * the one-time challenge of `confirm/begin` (`email-keys.ts`). Neither the password nor a key is sent or kept.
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
 * The parameters of the confirmation key in a begin answer: present (an e-mail account), algorithm `Ed25519` and the key
 * info this device derives with; else `confirmation-mismatch` and nothing is asked or signed. The Argon2id parameters
 * are checked against the floor when the key is derived (`kdf-too-weak`, `invalid-kdf`).
 */
function emailKeyParameters(options: { keyParameters?: unknown }): WalletEmailConfirmationKeyParameters {
  const parameters = options.keyParameters as Partial<WalletEmailConfirmationKeyParameters> | undefined;
  if (parameters?.algorithm !== 'Ed25519' || parameters.keyInfo !== EMAIL_CONFIRM_INFO) {
    throw new WalletError('confirmation-mismatch', 'The confirmation was not begun for a key of this e-mail account');
  }
  return parameters as WalletEmailConfirmationKeyParameters;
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
 * (which needs a passkey), for a payment, a cancellation or a DFX Ultra payment:
 *
 * 1. `POST prepare/:prepareId/confirm/begin` of the session (`token`); its answer must be bound to exactly this payment
 *    (`prepareId`, txid and the digest in the challenge, as for a passkey; `confirmation-mismatch` otherwise) and carry
 *    `keyParameters` of an Ed25519 key with info `dfx-wallet-email-confirm-v1`. 409 `ConfirmationKeyMissing` (an
 *    account created before its key: `isConfirmationKeyMissing` of `@dfx.swiss/core`, sign in again) and every other
 *    refusal of the begin stand;
 * 2. asks the app's `askPassword(payment)` and checks the password on the device (as {@link confirmWithPassword}); a
 *    wrong or missing one rejects;
 * 3. derives the confirmation key with the Argon2id parameters of `keyParameters` (no prelogin) and signs the domain,
 *    a line feed and the 64 challenge bytes (Ed25519);
 *
 * and answers `{ challengeId, signature }` for the submit. A rejection at any step signs nothing: `BitcoinSend` releases
 * the prepared payment. Every secret is wiped once the signature is made.
 */
export function emailPasswordConfirmer(input: {
  api: WalletApi;
  wallet: PasswordWallet;
  token: string;
  askPassword: EmailPasswordPrompt<ConfirmableBitcoinPayment>;
  argon2id?: Argon2idFunction;
}): TransactionConfirmer<WalletEmailTransactionConfirmation> {
  return async (given): Promise<WalletEmailTransactionConfirmation> => {
    // Each field read once, before anything is asked: the payment that is begun is the one that is checked and shown,
    // whatever becomes of the caller's object meanwhile.
    const { blockchain, prepareId, txid } = given;
    const payment = { blockchain, prepareId, txid };
    const { api, wallet, token, askPassword, argon2id } = input;
    const options = confirmBeginAnswer(await api.bitcoinConfirmBegin(blockchain, prepareId, token));
    const challenge = checkConfirmationChallenge(options, payment, 'password');
    const { kdf } = emailKeyParameters(options);
    const password = await checkedPassword(wallet, askPassword, payment);
    const signature = await signEmailConfirmation({ password, kdf, challenge, argon2id });
    return { challengeId: options.challengeId, signature };
  };
}

const EVM_INPUT = ['api', 'wallet', 'token', 'askPassword', 'argon2id'] as const;

/**
 * The gate of `EvmSend` (`confirmTransaction`) for an e-mail session, in place of
 * `WalletApiAuth.evmTransactionConfirmation`: the same steps and refusals as {@link emailPasswordConfirmer}, with a
 * challenge that is bound to the signing hash this device computed (`evmConfirmationDigest`). The begin's answer must name
 * the `kind` `password`: one without a `kind` is refused like one of another. An input or a payment that cannot be read
 * is `evm-unreadable-input`, and a payment with a field that is no text `evm-invalid-intent`, before anything is asked.
 */
export function emailEvmConfirmer(input: {
  api: WalletApi;
  wallet: PasswordWallet;
  token: string;
  askPassword: EmailPasswordPrompt<ConfirmableEvmPayment>;
  argon2id?: Argon2idFunction;
}): EvmTransactionConfirmer<WalletEmailTransactionConfirmation> {
  return async (given): Promise<WalletEmailTransactionConfirmation> => {
    const payment = readConfirmablePayment(given);
    const { network, prepareId } = payment;
    const { api, wallet, token, askPassword, argon2id } = readFields(input, EVM_INPUT) as unknown as typeof input;
    const options = evmConfirmBeginAnswer(await api.evmConfirmBegin(network, prepareId, token));
    if (options.kind !== 'password') throw otherConfirmationKind('password');
    const challenge = checkEvmConfirmationChallenge(options, payment);
    const { kdf } = emailKeyParameters(options);
    // Called on the caller's object: a method of a class keeps its `this`.
    const password = await checkedPassword(wallet, (subject) => askPassword.call(input, subject), payment);
    const signature = await signEmailConfirmation({ password, kdf, challenge, argon2id });
    return { challengeId: options.challengeId, signature };
  };
}

/**
 * The gate of `SparkDeviceSession` (`confirmTransaction`) for an e-mail session, in place of
 * `WalletApiAuth.sparkSendConfirmer` (which needs a passkey), exactly like {@link emailPasswordConfirmer} for a Bitcoin
 * payment:
 *
 * 1. before the user is asked, `POST spark/send/:id/confirm/begin` of the session (`token`); its answer must be bound to
 *    exactly the send the device shows (`sendId` and the digest in the challenge; `confirmation-mismatch` otherwise),
 *    of kind `password` (or without a kind) and carry `keyParameters` of an Ed25519 key with info
 *    `dfx-wallet-email-confirm-v1`. 403 `WalletFeatureDisabled` answers `undefined` (nothing is asked; wallet-api
 *    decides at the confirmation); 409 `ConfirmationKeyMissing` and every other refusal stand;
 * 2. the click's `confirm()` asks the app's `askPassword(send)` and checks the password on the device (as
 *    {@link confirmWithPassword}); a wrong or missing one rejects and signs nothing;
 * 3. derives the confirmation key with the Argon2id parameters of `keyParameters` and signs the domain, a line feed and
 *    the 64 challenge bytes (Ed25519),
 *
 * and answers `{ challengeId, signature }` for `POST spark/send/:id/confirm`. A challenge opens one confirmation
 * (`passkey-challenge-used`) and runs out with the passkey's lifetime (`passkey-challenge-expired`).
 */
export function emailSparkSendConfirmer(input: {
  api: WalletApi;
  wallet: PasswordWallet;
  token: string;
  askPassword: EmailPasswordPrompt<ConfirmableSparkSend>;
  argon2id?: Argon2idFunction;
  now?: () => number;
}): SparkTransactionConfirmer {
  const now = input.now ?? Date.now;
  return async (send) => {
    const fetchedAt = now();
    let options: WalletSparkSendConfirmationBeginResponse;
    try {
      options = await input.api.sparkConfirmSendBegin(send.id, input.token);
    } catch (error) {
      if (isWalletFeatureDisabled(error)) return undefined;
      throw error;
    }
    const challenge = checkSparkSendConfirmationChallenge(options, send, 'password');
    const { kdf } = emailKeyParameters(options);
    const expiresAt = fetchedAt + SPARK_CONFIRMATION_CHALLENGE_LIFETIME_MS;
    let used = false;
    return {
      expiresAt,
      confirm: async (): Promise<WalletEmailTransactionConfirmation> => {
        if (used) throw new WalletError('passkey-challenge-used', 'A challenge opens one confirmation');
        used = true;
        if (now() >= expiresAt) {
          throw new WalletError('passkey-challenge-expired', 'The challenge of the confirmation has run out');
        }
        const password = await checkedPassword(input.wallet, input.askPassword, send);
        const signature = await signEmailConfirmation({ password, kdf, challenge, argon2id: input.argon2id });
        return { challengeId: options.challengeId, signature };
      },
    };
  };
}
