import type { WalletPaymentApproval, WalletSubmitConfirmation } from '@dfx.swiss/core';
import { sha256 } from '@noble/hashes/sha2';
import { base64UrlDecode, equalBytes } from '../../util/bytes';
import { WalletError } from '../../util/errors';

/**
 * The passkey confirmation of a Spark send (wallet-api feature `transactionPasskeyConfirmation`, the one switch of the
 * confirmation of every transaction; wallet-api README, "Transaction confirmation"). wallet-api enforces it: while the
 * feature is on it takes the user's confirmation of a prepared send (`POST spark/send/:id/confirm`) only with a fresh,
 * user-verified passkey assertion for exactly that send, and it takes no signature of a package whose amount and fee
 * were not confirmed that way. This module is the device's part, beside `WalletApiAuth.transactionConfirmation` of the
 * Bitcoin routes:
 *
 * 1. **Bound to the send the user is shown.** The challenge of `POST spark/send/:id/confirm/begin` is 32 random bytes
 *    and {@link sparkSendConfirmationDigest} of the send: its id, request id, destination, amount, fee and leaf swap.
 *    The device computes the digest from what it shows and confirms no other challenge: a send whose stored destination
 *    is not the destination the device shows (`checkSparkStoredDestination`) is refused before a challenge is fetched.
 * 2. **The prompt starts in the click.** Safari opens a passkey prompt only inside the user's gesture, so the challenge
 *    is fetched before the confirm step is offered, and the click calls one synchronous function that has called
 *    `navigator.credentials.get` when it returns ({@link SparkSendApproval.approve}).
 * 3. **Nothing is signed before wallet-api took the confirmation.** The assertion goes to `POST spark/send/:id/confirm`
 *    before the device signs: a refusal there (missing, another passkey, used before, bound to another send, a fee that
 *    changed) ends the send unsigned.
 */

/** The domain of wallet-api's digest of a Spark send (`src/passkey/transaction-confirmation.ts` of wallet-api). */
export const SPARK_SEND_CONFIRMATION_DOMAIN = 'dfx-wallet-spark-send-confirmation:v1';

/** How long a challenge of wallet-api lives. */
export const SPARK_CONFIRMATION_CHALLENGE_LIFETIME_MS = 300_000;
/** While a confirm step is open its challenge is fetched again this long after it was fetched, before it runs out. */
export const SPARK_CONFIRMATION_REFRESH_MS = 240_000;

/** What a passkey confirmation of a Spark send is bound to: the send as the device checked and shows it. */
export interface ConfirmableSparkSend {
  /** The id of the send at wallet-api. */
  id: string;
  /** The request id of the payment intent, or null without one. */
  clientRequestId: string | null;
  /**
   * The destination as the send stores it (an invoice in lower case, or the Spark address), once the device checked
   * that it is the destination it shows.
   */
  destination: string;
  amountSat: number;
  feeSat: number;
  /** The sats of the leaf swap the user confirms with the send, or null when it needs none. */
  swapSats: number | null;
}

/**
 * The last 32 bytes of the challenge of a Spark send's confirmation: SHA-256 of the UTF-8 text of the domain
 * `dfx-wallet-spark-send-confirmation:v1`, the lower-case send id, the lower-case request id (empty without one), the
 * destination as stored, the amount, the fee and the swap sats (empty without a swap), whole numbers in decimal,
 * joined by `\n` (no trailing newline). The first 32 bytes of the challenge are random.
 */
export function sparkSendConfirmationDigest(send: ConfirmableSparkSend): Uint8Array {
  const whole = (value: number, name: string): string => {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new WalletError('confirmation-mismatch', `The ${name} of the send is no whole number of sats`);
    }
    return String(value);
  };
  const text = [
    SPARK_SEND_CONFIRMATION_DOMAIN,
    send.id.toLowerCase(),
    (send.clientRequestId ?? '').toLowerCase(),
    send.destination,
    whole(send.amountSat, 'amount'),
    whole(send.feeSat, 'fee'),
    send.swapSats === null ? '' : whole(send.swapSats, 'swap'),
  ].join('\n');
  return sha256(new TextEncoder().encode(text));
}

/**
 * Refuses a begin answer of another `kind` than `expectedKind` (absent counts as an older wallet-api), one for another
 * send, and one whose challenge is not 32 random bytes followed by {@link sparkSendConfirmationDigest} of `send`.
 * Answers the 64 challenge bytes. The passkey confirmation confirms only kind `passkey`, the e-mail confirmation only
 * kind `password`, as for a Bitcoin payment (`checkConfirmationChallenge`).
 */
export function checkSparkSendConfirmationChallenge(
  options: { challenge: string; sendId?: unknown; kind?: unknown },
  send: ConfirmableSparkSend,
  expectedKind: 'passkey' | 'password' = 'passkey',
): Uint8Array {
  const mismatch = (message: string) => new WalletError('confirmation-mismatch', message);
  if (options.kind !== undefined && options.kind !== expectedKind) {
    throw mismatch(
      expectedKind === 'passkey'
        ? 'The confirmation was begun for another kind than the passkey'
        : 'The confirmation was begun for another kind than the password',
    );
  }
  if (typeof options.sendId !== 'string' || options.sendId.toLowerCase() !== send.id.toLowerCase()) {
    throw mismatch('The confirmation was begun for another send');
  }
  let challenge: Uint8Array;
  try {
    challenge = base64UrlDecode(options.challenge);
  } catch {
    throw mismatch('The confirmation challenge cannot be read');
  }
  if (challenge.length !== 64) throw mismatch('The confirmation challenge has not 64 bytes');
  if (!equalBytes(challenge.subarray(-32), sparkSendConfirmationDigest(send))) {
    throw mismatch('The confirmation challenge is not bound to this send');
  }
  return challenge;
}

/** A passkey prompt that is ready for the click: its challenge is fetched, checked and its options are built. */
export interface PreparedSparkConfirmation {
  /** When the challenge runs out, in milliseconds since the epoch. */
  readonly expiresAt: number;
  /**
   * Opens the passkey prompt now: `navigator.credentials.get` has been called when this returns. To be called
   * synchronously in the click handler, once. Rejects with {@link PasskeyDeclinedError} when the prompt gives no
   * assertion, and with `passkey-challenge-expired` or `passkey-challenge-used` without opening a prompt.
   */
  confirm(): Promise<WalletSubmitConfirmation>;
}

/**
 * The gate of `SparkDeviceSession` (option `confirmTransaction`), the Spark counterpart of `BitcoinSend`'s
 * `TransactionConfirmer`: fetches and checks the challenge of one send before the user is asked, and answers the prompt
 * the click opens, or `undefined` while wallet-api has the feature off. `WalletApiAuth.sparkSendConfirmer` builds it
 * for the passkey of the session (a PRF session and a password session alike); `emailSparkSendConfirmer`, or
 * `EmailPasswordWallet.sparkSendConfirmer`, for an e-mail account, which confirms with its wallet password.
 */
export type SparkTransactionConfirmer = (send: ConfirmableSparkSend) => Promise<PreparedSparkConfirmation | undefined>;

/**
 * The passkey prompt did not give an assertion: the user cancelled it, it timed out, the browser refused it (for
 * example for want of a user gesture), or the authenticator answered a passkey the account cannot use. Nothing was
 * signed. `cause` is the error of the ceremony.
 */
export class PasskeyDeclinedError extends WalletError {
  constructor(cause: unknown) {
    super('passkey-declined', 'The passkey did not confirm', { cause });
  }
}

/**
 * wallet-api refused the confirmation of a send with 403 `TransactionConfirmationRequired`: it asks for the passkey and
 * this send was confirmed without it (the feature was switched on meanwhile, or the app gave no `confirmTransaction`).
 * Nothing was signed and the send was refused. Start the payment again as a new intent; it then asks the passkey first.
 * `cause` is wallet-api's refusal.
 */
export class SparkConfirmationRestartError extends WalletError {
  constructor(cause: unknown) {
    super('transaction-confirmation-restart', 'wallet-api asks for the passkey; start the payment again', { cause });
  }
}

/** A refusal of wallet-api that means: the feature is on and this request carried no confirmation. */
export function isTransactionConfirmationRequired(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'TransactionConfirmationRequired';
}

export interface SparkSendApprovalOptions {
  /** Told when the passkey prompt opens and when it has ended, with or without an assertion. */
  onPrompt?: (state: 'open' | 'closed') => void;
  /**
   * Called once, synchronously in the confirming click ({@link SparkSendApproval.approve}), also while no passkey is
   * asked. With a passkey it runs after the attempt to open the prompt, so it never delays the prompt; it also runs when
   * no prompt opens (the challenge has run out). For work that may run beside the passkey step; it must not throw.
   */
  onApprove?: () => void;
}

/**
 * The passkey step of one confirm step of one Spark send (`WalletPaymentApproval` of `@dfx.swiss/core` towards the
 * app). {@link SparkSendApproval.open} runs before the confirm step is offered: it fetches and checks the challenge
 * (none without a gate or while the feature is off). While the step is open the challenge is fetched again every
 * {@link SPARK_CONFIRMATION_REFRESH_MS}. The app calls {@link approve} in the confirming click: the prompt opens at
 * once. After the user's yes the send awaits {@link confirmation} and hands it to wallet-api before anything is signed.
 */
export class SparkSendApproval implements WalletPaymentApproval {
  private pending?: Promise<WalletSubmitConfirmation>;
  private timer?: ReturnType<typeof setTimeout>;
  private approved = false;
  private closed = false;

  private constructor(
    private readonly refresh: () => Promise<PreparedSparkConfirmation | undefined>,
    private prepared: PreparedSparkConfirmation | undefined,
    private readonly options: SparkSendApprovalOptions,
  ) {
    if (prepared) this.schedule();
  }

  /** Everything asynchronous of the passkey step, before the user is asked. */
  static async open(
    gate: SparkTransactionConfirmer | undefined,
    send: ConfirmableSparkSend,
    options: SparkSendApprovalOptions = {},
  ): Promise<SparkSendApproval> {
    const prepare = async () => (gate ? gate(send) : undefined);
    return new SparkSendApproval(prepare, await prepare(), options);
  }

  get passkeyRequired(): boolean {
    return this.prepared !== undefined;
  }

  /**
   * Synchronous, for the click handler: while the passkey is required and its challenge has not run out, the prompt is
   * open when this returns. A challenge that has run out opens no prompt, and the send ends unsigned with
   * `passkey-challenge-expired`. The attempt to open the prompt comes first; only then `onApprove` is told of the
   * click, in both cases. Only the first call before `close()` counts.
   */
  approve(): void {
    if (this.approved || this.closed) return;
    if (this.prepared) this.openPrompt(this.prepared);
    this.approved = true;
    this.options.onApprove?.();
  }

  private openPrompt(prepared: PreparedSparkConfirmation): void {
    this.stopRefresh();
    this.report('open');
    this.pending = prepared.confirm();
    // The outcome is read in `confirmation()`; until then a failed prompt must not count as unhandled.
    this.pending.then(
      () => this.report('closed'),
      () => this.report('closed'),
    );
  }

  /**
   * After the user's yes and before anything is signed: the assertion of the prompt `approve()` opened, or `undefined`
   * while no passkey is asked. Throws `passkey-not-started` when the passkey is required and `approve()` was not called
   * in the click, and what the prompt rejected with ({@link PasskeyDeclinedError}).
   */
  async confirmation(): Promise<WalletSubmitConfirmation | undefined> {
    if (!this.prepared) return undefined;
    if (!this.pending) {
      throw new WalletError(
        'passkey-not-started',
        'The passkey prompt must be started in the confirming click: call approval.approve() there',
      );
    }
    return this.pending;
  }

  /** Ends the step: no further refresh. A prompt that is open keeps its outcome. */
  close(): void {
    this.closed = true;
    this.stopRefresh();
  }

  private schedule(): void {
    this.timer = setTimeout(() => void this.renew(), SPARK_CONFIRMATION_REFRESH_MS);
  }

  private async renew(): Promise<void> {
    try {
      const next = await this.refresh();
      // A refresh that answers nothing (the feature was switched off meanwhile) keeps the challenge at hand:
      // wallet-api decides at the confirmation.
      if (!this.closed && !this.pending && next) this.prepared = next;
    } catch {
      // The challenge at hand stays; if it has run out at the click, the send ends with `passkey-challenge-expired`.
    }
    if (!this.closed && !this.pending) this.schedule();
  }

  private stopRefresh(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private report(state: 'open' | 'closed'): void {
    try {
      this.options.onPrompt?.(state);
    } catch {
      // A screen that fails to show the prompt does not change the payment.
    }
  }
}
