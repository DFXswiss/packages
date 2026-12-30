import type {
  WalletApi,
  WalletApiRefusal,
  WalletEvmAccount,
  WalletEvmFeeChoice,
  WalletEvmFiat,
  WalletEvmNetworkId,
  WalletEvmPayment,
  WalletEvmPaymentKind,
  WalletEvmPaymentRefusal,
  WalletEvmPaymentState,
  WalletEvmPrepareRequest,
  WalletHex,
  WalletSubmitConfirmation,
  WalletTransactionConfirmation,
} from '@dfx.swiss/core';
import { ApiException, walletApiRefusal } from '@dfx.swiss/core';
import type { WalletEnv } from '../config/environment';
import type { EvmAddress } from '../derivation/evm-keys';
import type { KeyRing } from '../derivation/keyring';
import type { EvmTransactionSummary } from '../evm/evm-check';
import type { EvmTransactionConfirmer } from '../evm/evm-confirmation';
import { checkFields, isObject, parseAmount, readFields } from '../evm/evm-fields';
import { readEvmIntent } from '../evm/evm-intent';
import { evmAssetId, EvmNetwork, evmNetworksOf } from '../evm/evm-networks';
import {
  checkEvmPayment,
  CheckedEvmPayment,
  EvmKeptPayment,
  EvmPaymentExpectation,
  readTransactionBytes,
} from '../evm/evm-payment';
import { signEvmTransaction } from '../evm/evm-signer';
import { decodeEvmTransaction, evmTransactionHash } from '../evm/evm-transaction';
import { bytesToHex } from '../util/bytes';
import { WalletError } from '../util/errors';
import { AnswerFields, answered, detached, Names, named, sentConfirmation } from './bitcoin-send-input';
import { retryableStatus } from './payment-runs';

export interface EvmSendOptions<C extends WalletSubmitConfirmation = WalletTransactionConfirmation> {
  api: WalletApi;
  /** The unlocked wallet; EVM account 0 pays. */
  keys: KeyRing;
  /**
   * The environment the app was built for, never a value of an answer: `prd` pays on the mainnets only, every other one
   * on the simulated chains only.
   */
  env: WalletEnv;
  /** The wallet session; without it the token the client has. */
  token?: string;
  /** Asked after the review and before the signature ({@link EvmTransactionConfirmer}); without it nothing is asked. */
  confirmTransaction?: EvmTransactionConfirmer<C>;
  /** How often a submit without an answer is sent; default 6. */
  submitAttempts?: number;
  /** Milliseconds before the next attempt; default 500, doubled each time, at most 8000. */
  submitBackoffMs?: (attempt: number) => number;
  /** Milliseconds between two looks at a payment that is still being estimated, at most 35 of them; default 1000. */
  pollMs?: number;
  now?: () => number;
}

export interface EvmSendParams {
  network: WalletEvmNetworkId;
  /** `native` for the coin of the network, else the contract of a token in `EVM_TOKENS`. */
  asset: 'native' | { token: string };
  recipient: string;
  /** Base units as a bigint or a decimal text; `max` for everything, whose amount wallet-api names for the review. */
  amount: bigint | string | 'max';
  fee: WalletEvmFeeChoice;
  /** Needed to pay to the own address. */
  allowOwnDestination?: boolean;
  /** The most the payment may cost in fees, in wei; a higher ceiling is refused before the review. */
  maxFee?: bigint | string;
}

/** The payment to speed up or to cancel. */
export interface EvmReplaceParams {
  network: WalletEvmNetworkId;
  /** Any version of the payment that is not in a block yet. */
  prepareId: string;
  /** `result.kept` of the payment, when this device has it: another payment in the answer is then refused at once. */
  kept?: EvmKeptPayment;
  maxFee?: bigint | string;
}

export interface EvmSpeedUpParams extends EvmReplaceParams {
  fee: WalletEvmFeeChoice;
}

/** What the user confirms: frozen, and read from the transaction that will be signed. */
export interface EvmPaymentReview {
  network: WalletEvmNetworkId;
  prepareId: string;
  kind: WalletEvmPaymentKind;
  /** What the transaction does: recipient, amount, token, gas. */
  summary: Readonly<EvmTransactionSummary>;
  /** What the payment does; for a cancel the payment that is stopped, while `summary` moves nothing. */
  payment: Readonly<EvmKeptPayment>;
  /** The most the payment costs in fees, in wei, gas and L1 data fee together. The screen shows this number. */
  feeCeiling: bigint;
  /** The part of it wallet-api estimated for the L1 data fee (Optimism, Base); no signature bounds that fee. */
  l1DataFee: bigint;
  expiresAt: string;
  /** wallet-api's values of the amount and of the ceiling, when it has prices. */
  fiat?: WalletEvmFiat;
}

export type EvmReviewer = (review: Readonly<EvmPaymentReview>) => boolean | Promise<boolean>;

/** A signed payment, JSON-safe: an app may store it to submit it again after a reload. */
export interface SignedEvmPayment<C extends WalletSubmitConfirmation = WalletTransactionConfirmation> {
  network: WalletEvmNetworkId;
  prepareId: string;
  expiresAt: string;
  /** The signed transaction, `0x`-prefixed. */
  transaction: string;
  hash: string;
  confirmation?: C;
}

export interface EvmSendResult<C extends WalletSubmitConfirmation = WalletTransactionConfirmation> {
  /** wallet-api's answer to the submit. */
  payment: WalletEvmPayment;
  review: Readonly<EvmPaymentReview>;
  signed: SignedEvmPayment<C>;
  /** To keep for a later speed-up or cancel. */
  kept: Readonly<EvmKeptPayment>;
}

/** wallet-api refused to prepare the payment: nothing was signed. `refusal.missing` says how much is missing. */
export class EvmPaymentRefusedError extends WalletError {
  constructor(readonly refusal: WalletEvmPaymentRefusal | null) {
    super('evm-payment-refused', `wallet-api refused the payment (${refusal?.code ?? 'without a reason'})`);
  }
}

/**
 * A submit failed after the payment was signed. `submit-refused`: wallet-api refused it, nothing was sent.
 * `submit-unknown`: it may have been sent; submit `signed` again (`outcomeUnknown: true`) or ask for the outcome, and
 * prepare no new payment before that.
 */
export class EvmSubmitError<C extends WalletSubmitConfirmation = WalletTransactionConfirmation> extends WalletError {
  readonly refusal?: WalletApiRefusal;
  /** The answer, when it was about another payment. */
  readonly response?: unknown;

  constructor(
    code: 'submit-unknown' | 'submit-refused',
    message: string,
    readonly signed: SignedEvmPayment<C>,
    options: { cause?: unknown; refusal?: WalletApiRefusal; response?: unknown },
  ) {
    super(code, message, options.cause === undefined ? undefined : { cause: options.cause });
    this.refusal = options.refusal;
    this.response = options.response;
  }
}

/** One call of a method that signs, for {@link EvmSend.end} and {@link EvmSend.release}. */
interface Run {
  network: Readonly<EvmNetwork>;
  /** The prepared payment this call has to release unless it submits it. */
  prepareId?: string;
  /** Why it goes no further. */
  over?: WalletError;
  /** The submit started: only its answer says how the payment ended. */
  submitting: boolean;
  stop: (error: WalletError) => void;
  stopped: Promise<never>;
}

const OPTIONS: Names<EvmSendOptions<WalletSubmitConfirmation>> = {
  api: true,
  keys: true,
  env: true,
  token: true,
  confirmTransaction: true,
  submitAttempts: true,
  submitBackoffMs: true,
  pollMs: true,
  now: true,
};
const PARAMS = ['network', 'asset', 'recipient', 'amount', 'fee', 'allowOwnDestination', 'maxFee'] as const;
const REPLACE_PARAMS = ['network', 'prepareId', 'fee', 'kept', 'maxFee'] as const;
const KEPT = ['asset', 'recipient', 'amount', 'nonce'] as const;
const SIGNED: Names<SignedEvmPayment> = {
  network: true,
  prepareId: true,
  expiresAt: true,
  transaction: true,
  hash: true,
  confirmation: true,
};

/** Every object of a payment answer is copied before it is looked at: one reading for the check and for everything after. */
const PAYMENT: AnswerFields = {
  versionTransactions: {},
  action: {},
  signing: { transaction: {} },
  fee: {},
  fiat: { CHF: {}, EUR: {}, USD: {} },
  speedUp: {},
  cancel: {},
  refusal: {},
};

const FEES: readonly unknown[] = ['slow', 'normal', 'fast'];
/** The states a payment can have once wallet-api took its signed transaction. */
const SUBMITTED: readonly WalletEvmPaymentState[] = [
  'queued',
  'broadcast',
  'confirmed',
  'rejected',
  'reverted',
  'replaced',
];
/** wallet-api answers `ChainSyncStale` when an estimate takes longer than 30 seconds. */
const ESTIMATE_POLLS = 35;
const CONFIRMATION_REFUSALS: readonly string[] = ['TransactionConfirmationRequired', 'TransactionConfirmationInvalid'];

/**
 * Payments on the EVM networks through wallet-api: prepare, the device's own check, the review, the confirmation, the
 * signature and the submit, in this order and in one call. The app has no step in between, so nothing is signed that was
 * not checked, shown and confirmed. The steps of a payment follow `docs/evm-foundation.md` of DFXswiss/wallet-api; the
 * README, section "EVM send flow", has the whole of it with every refusal.
 *
 * A prepared payment that is not submitted is released. Between the review and the submit only this object has it.
 */
export class EvmSend<C extends WalletSubmitConfirmation = WalletTransactionConfirmation> {
  private readonly options: EvmSendOptions<C>;
  private readonly runs = new Set<Run>();

  constructor(options: EvmSendOptions<C>) {
    // Read once: what is checked with one environment is not signed with another.
    this.options = named(options, OPTIONS);
    for (const name of ['confirmTransaction', 'submitBackoffMs', 'now'] as const) {
      const run = this.options[name] as unknown;
      if (typeof run === 'function') this.options[name] = run.bind(options) as never;
    }
  }

  /** The address that pays: EVM account 0 of the wallet, the same on every network. */
  get address(): EvmAddress {
    return this.options.keys.evm(0).address;
  }

  /**
   * Balances and payments of the account on `network`. Refuses an answer about another address than the one that signs
   * (`account-mismatch`) and one for another chain than that of the environment (`evm-wrong-chain`).
   */
  async account(network: WalletEvmNetworkId): Promise<WalletEvmAccount> {
    const { blockchain, chainId } = this.network(network);
    const { api, token } = this.options;
    const account = await api.evmAccount(blockchain, token);
    if (account?.network !== blockchain || !isSameHex(account.address, this.address)) {
      throw new WalletError('account-mismatch', 'The account is not the EVM account of this wallet');
    }
    if (account.chainId !== chainId) {
      throw new WalletError('evm-wrong-chain', `The account is not on chain ${chainId} of this environment`);
    }
    return account;
  }

  /** Pays. `confirm` shows the review; anything but `true` declines, and nothing is signed (`send-cancelled`). */
  async send(params: EvmSendParams, confirm: EvmReviewer): Promise<EvmSendResult<C>> {
    const { network, request, expected } = this.readPayment(params);
    return this.run(network, async (run) => {
      // The prepared payment names no sender: the account of the session has to be the one that signs.
      await this.step(run, () => this.account(network.blockchain));
      const { api, token } = this.options;
      return this.pay(run, expected, () => api.evmPrepare(network.blockchain, request, token), confirm);
    });
  }

  /**
   * Sends a payment that is in no block yet once more with a higher fee. It takes the nonce of the payment, so only one
   * of the two can happen; the device proves this with the transactions it signed itself.
   */
  async speedUp(params: EvmSpeedUpParams, confirm: EvmReviewer): Promise<EvmSendResult<C>> {
    const { network, prepareId, fee, expected } = this.readReplacement(params, 'speedUp');
    const body = { fee: readFeeChoice(fee) };
    const { api, token } = this.options;
    const request = () => api.evmPrepareSpeedUp(network.blockchain, prepareId, body, token);
    return this.run(network, (run) => this.pay(run, expected, request, confirm));
  }

  /**
   * Stops a payment that is in no block yet: a transaction of zero to the own address with the same nonce and a higher
   * fee. The payment can still win; the state of both says which one did. This does not release a payment that was only
   * prepared ({@link release}).
   */
  async cancelPayment(params: EvmReplaceParams, confirm: EvmReviewer): Promise<EvmSendResult<C>> {
    const { network, prepareId, expected } = this.readReplacement(params, 'cancel');
    const { api, token } = this.options;
    const request = () => api.evmPrepareCancel(network.blockchain, prepareId, token);
    return this.run(network, (run) => this.pay(run, expected, request, confirm));
  }

  /**
   * Submits a signed payment again, after `submit-unknown` or a reload. It sends exactly the signed bytes: wallet-api
   * keeps the first transaction it stored, so a repeat pays nothing twice. `outcomeUnknown`: an earlier submit may have
   * arrived, so a refusal does not prove that nothing was sent.
   */
  async submit(signed: SignedEvmPayment<C>, options?: { outcomeUnknown?: boolean }): Promise<WalletEvmPayment> {
    const own = this.readSigned(signed);
    return this.sendSigned(own, options?.outcomeUnknown === true);
  }

  /**
   * One version of a payment as wallet-api has it. An answer about another payment is `prepare-mismatch`; with the `hash`
   * of the signed payment also one with another transaction.
   */
  async payment(params: { network: WalletEvmNetworkId; prepareId: string; hash?: string }): Promise<WalletEvmPayment> {
    const { network, prepareId, hash } = params;
    const { blockchain } = this.network(network);
    const { api, token } = this.options;
    return this.samePayment(await api.evmPayment(blockchain, prepareId, token), blockchain, prepareId, hash);
  }

  /** What became of a submit without an answer; 409 `PaymentNotSubmitted` when no transaction arrived. */
  async outcome(params: { network: WalletEvmNetworkId; prepareId: string; hash?: string }): Promise<WalletEvmPayment> {
    const { network, prepareId, hash } = params;
    const { blockchain } = this.network(network);
    const { api, token } = this.options;
    return this.samePayment(await api.evmSubmit(blockchain, { prepareId }, token), blockchain, prepareId, hash);
  }

  /**
   * Releases a payment that was prepared and will not be submitted. A call of this object that still has it ends with
   * `send-cancelled`, unless its submit started.
   */
  async release(network: WalletEvmNetworkId, prepareId: string): Promise<void> {
    const { blockchain } = this.network(network);
    for (const run of this.runs) {
      if (run.prepareId !== prepareId || run.network.blockchain !== blockchain) continue;
      this.stop(run, new WalletError('send-cancelled', 'The payment was released: nothing was sent'));
    }
    await this.options.api.evmCancelPrepare(blockchain, prepareId, this.options.token);
  }

  /**
   * Ends every call that has not started its submit, at once and with `sign-check-refused`, also while the review or the
   * confirmation is open: for the lock of the wallet and the end of the session. Its prepared payment is released. A
   * submit that started runs to its answer.
   */
  end(): void {
    for (const run of this.runs) {
      this.stop(run, new WalletError('sign-check-refused', 'The payment was ended: nothing was sent'));
    }
  }

  // --- What the caller hands over, each value read once -------------------------------------------------------------

  private network(id: unknown): Readonly<EvmNetwork> {
    const network = evmNetworksOf(this.options.env).find(({ blockchain }) => blockchain === id);
    if (!network) throw new WalletError('evm-unsupported-chain', 'The network is none of this environment');
    return network;
  }

  private readPayment(given: EvmSendParams) {
    const params = readParams(given, PARAMS, PARAMS, 'a payment');
    const network = this.network(params.network);
    const { env } = this.options;
    const from = this.address;
    const fee = readFeeChoice(params.fee);
    const maxFee = readMaxFee(params.maxFee);
    const isMax = params.amount === 'max';
    // The same reading as before the signature: an address, an asset and an amount the device would refuse then are
    // refused here, before anything is asked.
    const { contract, recipient, amount } = readEvmIntent(
      {
        action: 'transfer',
        chainId: network.chainId,
        from,
        asset: params.asset as EvmSendParams['asset'],
        recipient: params.recipient as string,
        amount: isMax ? 1n : (params.amount as bigint),
        maxFee: 0n,
      },
      env,
    );
    const assetId = evmAssetId(network, contract);
    if (assetId === undefined) throw new WalletError('evm-contract-not-pinned', 'The token is not a pinned contract');
    const request: WalletEvmPrepareRequest = {
      assetId,
      recipient,
      fee,
      ...(params.allowOwnDestination === true ? { allowOwnDestination: true } : {}),
      ...(isMax ? { max: true as const } : { amount: amount.toString() }),
    };
    const expected: EvmPaymentExpectation = {
      kind: 'payment',
      network,
      env,
      from,
      asked: { asset: contract ? { token: contract } : 'native', recipient, amount: isMax ? 'max' : amount },
      maxFee,
    };
    return { network, request, expected };
  }

  private readReplacement(given: EvmReplaceParams, kind: 'speedUp' | 'cancel') {
    const allowed = kind === 'speedUp' ? REPLACE_PARAMS : REPLACE_PARAMS.filter((name) => name !== 'fee');
    const params = readParams(given, REPLACE_PARAMS, allowed, `the action ${kind}`);
    const network = this.network(params.network);
    const prepareId = readText(params.prepareId);
    const expected: EvmPaymentExpectation = {
      kind,
      network,
      env: this.options.env,
      from: this.address,
      kept: params.kept === undefined ? undefined : readKept(params.kept),
      maxFee: readMaxFee(params.maxFee),
    };
    return { network, prepareId, fee: params.fee, expected };
  }

  /** A signed payment from outside: its bytes must be a transaction of this wallet on its network, with its hash. */
  private readSigned(given: SignedEvmPayment<C>): SignedEvmPayment<C> {
    if (!isObject(given)) throw new WalletError('evm-signature-invalid', 'There is no signed payment');
    const signed = Object.freeze(detached(named(given, SIGNED)));
    const { chainId } = this.network(signed.network);
    const raw = readTransactionBytes(signed.transaction);
    const { sender, transaction } = decodeEvmTransaction(raw);
    if (sender !== this.address || transaction.chainId !== chainId || hashOf(raw) !== signed.hash) {
      throw new WalletError('evm-signature-invalid', 'The signed payment is not one of this wallet on its network');
    }
    return signed;
  }

  // --- The flow -----------------------------------------------------------------------------------------------------

  /** From the prepare to the answer of the submit. Every payment, speed-up and cancel goes through here. */
  private async pay(
    run: Run,
    expected: EvmPaymentExpectation,
    request: () => Promise<WalletEvmPayment>,
    confirm: EvmReviewer,
  ): Promise<EvmSendResult<C>> {
    const { blockchain } = expected.network;
    const answer = await this.estimated(run, request);
    const { prepareId, expiresAt } = answer;
    const checked = checkEvmPayment(answer, expected);
    const review = reviewOf(answer, checked);

    if ((await this.step(run, () => confirm(review))) !== true) {
      throw new WalletError('send-cancelled', 'The payment was not confirmed');
    }
    this.checkUnexpired(expiresAt);
    const { signingHash } = checked.summary;
    const gate = this.options.confirmTransaction;
    const confirmation = gate && (await this.step(run, () => gate({ network: blockchain, prepareId, signingHash })));

    // From here to the submit in one tick: nothing can end the payment or change it between its last check, its
    // signature and the moment it is handed off.
    this.checkUnexpired(expiresAt);
    if (run.over) throw run.over;
    const { keys, env } = this.options;
    const { intent, prepared } = checked;
    const { rawTransaction, hash } = signEvmTransaction(keys, { intent, prepared, env });
    const signed: SignedEvmPayment<C> = Object.freeze({
      network: blockchain,
      prepareId,
      expiresAt,
      transaction: rawTransaction,
      hash,
      ...(confirmation ? { confirmation: detached(confirmation) } : {}),
    });
    run.submitting = true;
    return { payment: await this.sendSigned(signed, false), review, signed, kept: checked.payment };
  }

  /** The prepared payment once wallet-api has its gas and its fee. */
  private async estimated(run: Run, request: () => Promise<WalletEvmPayment>): Promise<WalletEvmPayment> {
    const { blockchain } = run.network;
    const { api, token, pollMs = 1000 } = this.options;
    let answer = await this.step(run, () => this.preparedFor(run, request));
    const { prepareId } = answer;
    for (let polls = 0; answer.state === 'estimating'; polls++) {
      if (polls === ESTIMATE_POLLS) throw new WalletError('evm-estimate-timeout', 'The fee estimate did not come in time');
      await this.step(run, () => sleep(pollMs));
      try {
        const read = await this.step(run, () => api.evmPayment(blockchain, prepareId, token));
        answer = this.samePayment(read, blockchain, prepareId);
      } catch (error) {
        // A look that got no answer is repeated; a refusal of wallet-api stands.
        const status = error instanceof ApiException ? error.statusCode : undefined;
        if (!retryableStatus(status) || walletApiRefusal(error)) throw error;
      }
    }
    if (answer.state === 'refused') {
      // It is over at wallet-api as well: nothing to release.
      run.prepareId = undefined;
      throw new EvmPaymentRefusedError(answer.refusal ?? null);
    }
    if (answer.state !== 'prepared') throw mismatch('The answer is no prepared payment');
    return answer;
  }

  /** Notes the payment as soon as it is there, also when the call was ended meanwhile: then it is released at once. */
  private async preparedFor(run: Run, request: () => Promise<WalletEvmPayment>): Promise<WalletEvmPayment> {
    const { blockchain } = run.network;
    const answer = readPaymentAnswer(await request());
    const { prepareId } = answer;
    if (typeof prepareId !== 'string' || prepareId === '') throw mismatch('The answer names no payment');
    if (run.over) await this.releaseQuietly(blockchain, prepareId);
    else run.prepareId = prepareId;
    return this.samePayment(answer, blockchain, prepareId);
  }

  private samePayment(
    given: WalletEvmPayment,
    network: WalletEvmNetworkId,
    prepareId: string,
    hash?: string,
  ): WalletEvmPayment {
    const answer = readPaymentAnswer(given);
    if (answer.prepareId !== prepareId) throw mismatch('The answer is about another payment');
    if (answer.network !== network) throw mismatch('The answer is about another network');
    if (hash !== undefined && !isSameHex(answer.hash, hash)) {
      throw mismatch('The answer is about another transaction');
    }
    return answer;
  }

  /**
   * Sends the signed bytes until wallet-api answers. A lost answer is repeated with the same bytes, until the attempts
   * or the time of the prepared payment are used up. What may be said about a failure is that of `BitcoinSend`.
   */
  private async sendSigned(signed: SignedEvmPayment<C>, lostBefore: boolean): Promise<WalletEvmPayment> {
    const { network, prepareId, transaction, hash, confirmation } = signed;
    const { api, token } = this.options;
    const sent = confirmation ? { confirmation: sentConfirmation(confirmation) } : {};
    // Whether wallet-api may have the payment already, so that a refusal does not prove the contrary.
    let lost = lostBefore;
    for (let attempt = 0; ; attempt++) {
      let answer: WalletEvmPayment;
      try {
        const request = { prepareId, transaction: transaction as WalletHex, ...detached(sent) };
        answer = readPaymentAnswer(await api.evmSubmit(network, request, token));
      } catch (error) {
        const status = error instanceof ApiException ? error.statusCode : undefined;
        const refusal = walletApiRefusal(error);
        const options = { cause: error, refusal };
        if (refusal && !refusal.retryable) {
          const confirmationRefused = CONFIRMATION_REFUSALS.includes(refusal.code);
          // The lost attempt may have used the confirmation up, so its refusal proves nothing.
          if (confirmationRefused && lost) throw unknownOutcome(signed, options);
          if (confirmationRefused) await this.releaseQuietly(network, prepareId);
          throw new EvmSubmitError('submit-refused', refusal.userMessage, signed, options);
        }
        const retryable = retryableStatus(status);
        if (status !== undefined && !retryable) {
          if (lost) throw unknownOutcome(signed, options);
          const message = refusal?.userMessage ?? 'wallet-api refused the transaction';
          throw new EvmSubmitError('submit-refused', message, signed, options);
        }
        // No answer, a server error, or no answer of an API at all: the transaction may have arrived.
        lost = true;
        const wait = this.retryWait(attempt, signed.expiresAt);
        if (!retryable || wait === undefined) throw unknownOutcome(signed, options);
        await sleep(wait);
        continue;
      }
      const isSame = answer.prepareId === prepareId && answer.network === network && isSameHex(answer.hash, hash);
      if (!isSame || !SUBMITTED.includes(answer.state)) {
        const message = `wallet-api answered the submit with another payment; look for ${hash} on the network`;
        throw new EvmSubmitError('submit-unknown', message, signed, { response: answer });
      }
      return answer;
    }
  }

  private retryWait(attempt: number, expiresAt: string): number | undefined {
    const { submitAttempts = 6, submitBackoffMs = (n: number) => Math.min(500 * 2 ** n, 8000) } = this.options;
    const wait = Math.max(0, submitBackoffMs(attempt));
    const inTime = this.now() + wait < Date.parse(expiresAt);
    return inTime && attempt + 1 < submitAttempts ? wait : undefined;
  }

  // --- Calls that can be ended --------------------------------------------------------------------------------------

  private async run<T>(network: Readonly<EvmNetwork>, work: (run: Run) => Promise<T>): Promise<T> {
    let stop!: Run['stop'];
    const stopped = new Promise<never>((_, reject) => {
      stop = reject;
    });
    stopped.catch(() => undefined);
    const run: Run = { network, submitting: false, stop, stopped };
    this.runs.add(run);
    try {
      return await work(run);
    } catch (error) {
      if (!run.submitting && run.prepareId !== undefined) {
        const released = this.releaseQuietly(network.blockchain, run.prepareId);
        // An ended call answers at once.
        if (!run.over) await released;
      }
      throw error;
    } finally {
      this.runs.delete(run);
    }
  }

  private stop(run: Run, error: WalletError): void {
    if (run.submitting || run.over) return;
    run.over = error;
    // `release` asks wallet-api itself; everything else is released by the call that ends.
    if (error.code === 'send-cancelled') run.prepareId = undefined;
    run.stop(error);
  }

  /** One step that waits: rejects as soon as the call is ended, and starts nothing for one that was. */
  private async step<T>(run: Run, work: () => T | Promise<T>): Promise<T> {
    if (run.over) throw run.over;
    return Promise.race([run.stopped, Promise.resolve(work())]);
  }

  private async releaseQuietly(network: WalletEvmNetworkId, prepareId: string): Promise<void> {
    try {
      await this.options.api.evmCancelPrepare(network, prepareId, this.options.token);
    } catch {
      // Nothing to do: the prepared payment expires by itself.
    }
  }

  private checkUnexpired(expiresAt: string): void {
    if (!(this.now() < Date.parse(expiresAt))) {
      throw new WalletError('prepare-expired', 'The prepared payment expired before its signature');
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

function readParams<Name extends string>(
  given: object,
  names: readonly Name[],
  allowed: readonly string[],
  what: string,
): Record<Name, unknown> {
  if (!isObject(given)) throw new WalletError('evm-invalid-intent', `There are no parameters of ${what}`);
  const params = readFields(given, names);
  checkFields(given, params, allowed, what);
  return params;
}

function readFeeChoice(fee: unknown): WalletEvmFeeChoice {
  if (!FEES.includes(fee)) throw new WalletError('evm-invalid-intent', 'fee is none of slow, normal and fast');
  return fee as WalletEvmFeeChoice;
}

function readMaxFee(maxFee: unknown): bigint | undefined {
  return maxFee === undefined ? undefined : parseAmount(maxFee, 'maxFee');
}

function readKept(given: unknown): EvmKeptPayment {
  const { asset, recipient, amount, nonce } = readParams(given as object, KEPT, KEPT, 'a kept payment');
  const token = isObject(asset) ? readFields(asset, ['token']).token : undefined;
  return {
    asset: asset === 'native' ? asset : { token: readText(token) },
    recipient: readText(recipient),
    amount: readText(amount),
    nonce: readText(nonce),
  };
}

function readText(value: unknown): string {
  if (typeof value !== 'string') throw new WalletError('evm-invalid-intent', 'A field that has to be a text is none');
  return value;
}

/** Whether an answer has this hex text, in any case. */
function isSameHex(answer: unknown, expected: string): boolean {
  return typeof answer === 'string' && answer.toLowerCase() === expected.toLowerCase();
}

function readPaymentAnswer(answer: WalletEvmPayment): WalletEvmPayment {
  if (!isObject(answer)) throw mismatch('The answer is no payment');
  return answered(answer, PAYMENT);
}

function reviewOf(answer: WalletEvmPayment, checked: CheckedEvmPayment): Readonly<EvmPaymentReview> {
  const { network, prepareId, kind, expiresAt, fiat } = answer;
  const { summary, payment, feeCeiling, l1DataFee } = checked;
  const review = { network, prepareId, kind, summary, payment, feeCeiling, l1DataFee, expiresAt };
  return Object.freeze(fiat ? { ...review, fiat } : review);
}

function hashOf(raw: Uint8Array): string {
  return `0x${bytesToHex(evmTransactionHash(raw))}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mismatch(message: string): WalletError {
  return new WalletError('prepare-mismatch', message);
}

function unknownOutcome<C extends WalletSubmitConfirmation>(
  signed: SignedEvmPayment<C>,
  options: { cause: unknown; refusal?: WalletApiRefusal },
): EvmSubmitError<C> {
  const message = 'The transaction may have been sent; submit it again or ask for its outcome, prepare no new payment';
  return new EvmSubmitError('submit-unknown', message, signed, options);
}
