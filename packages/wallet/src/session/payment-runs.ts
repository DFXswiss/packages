import type {
  WalletApi,
  WalletApiRefusal,
  WalletBitcoinBlockchain,
  WalletBitcoinSubmitResponse,
  WalletSubmitConfirmation,
} from '@dfx.swiss/core';
import { ApiException, walletApiRefusal } from '@dfx.swiss/core';
import { WalletError } from '../util/errors';
import type { TransactionConfirmer } from './bitcoin-send';
import { detached, ownPayment, sentConfirmation, submitAnswer } from './bitcoin-send-input';

// What `BitcoinSend` and `MultisigSend` have in common: who may do what with a prepared payment, and what may be said
// about it. Both extend `PaymentRuns`, so each of these rules exists once:
// - a public method registers its run before it reads an argument, so `end()` and `cancel()` reach it from then on;
// - what a caller's code got is never read again, except to refuse (`checkShown`);
// - a payment has one owner, and only the owner submits or releases it (`may`, asked right before every effect);
// - whether a payment was sent is only ever said from the record of its submits (`notSent`);
// - no clock of this device decides anything: whether a payment can still be sent, and whether its confirmation still
//   counts, is wallet-api's answer alone. The one exception is no end of the payment but of the merchant's quote it pays
//   (`BitcoinSend.checkQuote`).

/** wallet-api's refusals of a submit for its passkey confirmation; it answers them only for a payment it did not queue. */
const CONFIRMATION_REFUSALS: ReadonlySet<string> = new Set([
  'TransactionConfirmationRequired',
  'TransactionConfirmationInvalid',
]);

/**
 * wallet-api's refusals that end a prepared payment for good: the app prepares a new one. `OpenCryptoPayExpired`: the
 * quote of the merchant it pays ended (also as `BitcoinSend.checkQuote` says it).
 */
const ENDED_REFUSALS: ReadonlySet<string> = new Set(['PrepareExpired', 'PrepareNotFound', 'OpenCryptoPayExpired']);

/** How long the check before a signature waits for wallet-api unless the caller says otherwise. */
const CHECK_TIMEOUT_MS = 10_000;
/** The longest wait a timer can have; a longer one would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Submitting failed after a payment was signed; see `BitcoinSubmitError` and `MultisigSubmitError`. */
export class PaymentSubmitError<P, S, C extends WalletSubmitConfirmation> extends WalletError {
  /** The submit answer, when the server answered with another txid. */
  readonly response?: WalletBitcoinSubmitResponse;
  /** wallet-api's refusal with its user message and retry hint, when wallet-api sent one. */
  readonly refusal?: WalletApiRefusal;
  /**
   * The confirmation the payment was signed after, when it had one:
   * `submit(error.prepared, error.signed, { confirmation: error.confirmation })` sends it again, so the same signed
   * payment needs no second ceremony. Its type is the confirmation type `C` of the send that threw it (by default the
   * passkey shape `WalletTransactionConfirmation`).
   */
  readonly confirmation?: C;

  constructor(
    code: 'submit-unknown' | 'submit-refused',
    message: string,
    readonly prepared: P,
    readonly signed: S,
    options?: PaymentSubmitErrorOptions<C>,
  ) {
    super(code, message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.response = options?.response;
    this.refusal = options?.refusal;
    this.confirmation = options?.confirmation;
  }
}

export interface PaymentSubmitErrorOptions<C extends WalletSubmitConfirmation> {
  cause?: unknown;
  response?: WalletBitcoinSubmitResponse;
  refusal?: WalletApiRefusal;
  confirmation?: C;
}

/** All these classes read of a payment, each value once and before the payment goes to any code of the caller. */
export interface PaymentFacts {
  readonly blockchain: WalletBitcoinBlockchain;
  readonly prepareId: string;
  readonly psbt: string;
  readonly txid: string;
}

/** The options both sends have. */
export interface PaymentRunOptions<C extends WalletSubmitConfirmation> {
  api: WalletApi;
  token?: string;
  submitAttempts?: number;
  submitBackoffMs?: (attempt: number) => number;
  checkTimeoutMs?: number;
  confirmTransaction?: TransactionConfirmer<C>;
}

/**
 * What an instance knows of the submits of one prepared payment; there is none until the first one is handed off. Only
 * what the statements about the payment need: the signed transaction itself lives in the run of a call and goes with it.
 */
interface SubmitRecord {
  /** The submits that have no answer yet. */
  open: number;
  /**
   * What the answers proved: wallet-api has the payment (which no later answer takes back), refused it, or nothing
   * (`unknown`: a lost answer, another txid, or the caller said so).
   */
  outcome?: 'accepted' | 'refused' | 'unknown';
}

/** Whether wallet-api may have the payment, also from a submit other than the `own` open ones. */
function mayBeSent(record: SubmitRecord | undefined, own = 0): boolean {
  return !!record && (record.open > own || record.outcome === 'accepted' || record.outcome === 'unknown');
}

/** Notes what an answer proved; that wallet-api has the payment is never taken back. */
function proved(record: SubmitRecord, outcome: SubmitRecord['outcome']): void {
  if (record.outcome !== 'accepted') record.outcome = outcome;
}

/** Whether a call that ended with this HTTP status (0: no answer) is worth repeating. */
export function retryableStatus(status: number | undefined): boolean {
  return status !== undefined && (status === 0 || status === 408 || status === 429 || status >= 500);
}

/**
 * Whether the body of a failed answer names another status than the answer has. After a submit such an answer proves
 * nothing, whatever its code: the outcome is unknown, and the submit is not repeated by itself.
 */
export function contradictsItself(error: unknown): boolean {
  return error instanceof ApiException && error.statusConflict === true;
}

/** The HTTP status of the answer to a submit (0: no answer); undefined for an error that is no answer of an API. */
export function submitStatus(error: unknown): number | undefined {
  return error instanceof ApiException ? (error.httpStatus ?? error.statusCode) : undefined;
}

/**
 * One call of a public method, from before it reads its arguments until the last of its work is done. `end()` and
 * `cancel()` find it here, and it holds what the call knows of its payment.
 */
export interface PaymentRun<P, S> {
  facts?: PaymentFacts;
  /** The payment as results and errors carry it; never read, `facts` are. */
  payment?: P;
  /**
   * The signed payment (`given` as results and errors carry it, `body` as wallet-api takes it), until the run is over,
   * ended or given up.
   */
  signed?: { readonly given: S; readonly body: string; readonly txid: string };
  /** It still reads what the caller handed it, in one tick: an end waits until it is known which payment that is. */
  reading: boolean;
  /** The payments given up while it was not known yet which one this run has. */
  cancelled: Set<string>;
  /** `end()` was called. */
  ended: boolean;
  /** Why it has its payment no more: given up by `cancel()`, or taken over by a later call. */
  lost?: 'cancelled' | 'taken';
  /**
   * Its payment carries a signature that can still be used, or waits for another one to be resolved
   * ({@link PaymentRuns.keepsUnresolved}), so the run does not give it up by itself.
   */
  kept: boolean;
  /** wallet-api's last refusal of the check that can pass: it stands until a later check allows the payment. */
  unresolved?: unknown;
  /** Its submit started, so only the answer of the submit says how the payment ended. */
  submitting: boolean;
  /** It releases its payment by itself: the error it ends with is the reason, not the release. */
  givingUp: boolean;
  /** It handed a submit off, also one that was refused since: no later confirmation takes the payment from it. */
  handedOff: boolean;
  /** Rejects `stopped`. */
  stop: (error: WalletError) => void;
  stopped: Promise<never>;
}

/**
 * What a run does to the outside, each behind `PaymentRuns.may`: `step` asks for something (a prepare, the review, the
 * gate, the check, the signature), `submit` sends the signed payment, `give up` releases a payment that will not be
 * submitted, and `refused` one whose submit wallet-api refused before it queued anything.
 */
type PaymentEffect = 'step' | 'submit' | 'give up' | 'refused';

/** A public method a run asked for a step with its payment, until that method answers ({@link PaymentRuns.hand}). */
interface HandedStep<P, S, M> {
  run: PaymentRun<P, S>;
  method: M;
  /** The method is the caller's: it may call the package's own one at any time, with the payment it got or a copy. */
  replaced: boolean;
}

/** A submitted payment: wallet-api's answer with what was prepared and signed. */
export type PaymentResult<P, S> = WalletBitcoinSubmitResponse & { prepared: P; signed: S };

/**
 * The runs of one send: `P` the prepared payment, `S` its signed form, `C` the confirmation, `M` the public methods a
 * run asks for a step with its payment, so that one the caller replaced on the instance is called. Package-internal.
 */
export abstract class PaymentRuns<
  P extends { blockchain: WalletBitcoinBlockchain; prepare: object },
  S extends { txid: string },
  C extends WalletSubmitConfirmation,
  M extends string,
> {
  abstract readonly blockchain: WalletBitcoinBlockchain;
  protected abstract readonly options: PaymentRunOptions<C>;
  /**
   * The submits this instance handed off, by `prepareId`: the one source of every statement about whether a payment was
   * sent ({@link notSent}). After a lost answer a later 4xx proves nothing.
   */
  private readonly submits = new Map<string, SubmitRecord>();
  /** The payments wallet-api confirmed as released: only of these is it said ({@link stopped}). */
  private readonly released = new Set<string>();
  /** The calls that are not over, for {@link end} and {@link cancel}. */
  private readonly runs = new Set<PaymentRun<P, S>>();
  /**
   * The one owner of each payment, `prepareId` → run, also of a gate the caller asks for by itself. Only the owner
   * submits and releases ({@link may}). A call that takes a payment over replaces the owner ({@link claim}), and
   * {@link cancel} leaves none.
   */
  private readonly owners = new Map<string, PaymentRun<P, S>>();
  /** How many calls read their arguments right now ({@link quietly}). */
  private quiet = 0;
  /** The steps that wait for a public method, by the objects it was handed: the payment and the signed transaction. */
  private readonly handed = new Map<object, HandedStep<P, S, M | 'submit'>>();
  /** The errors of this instance's own submits and records: another `submit-unknown` is somebody else's statement. */
  private readonly stated = new WeakSet<object>();

  // --- What a send says about its own kind of payment ---------------------------------------------------------------

  /** The values of a prepared payment, each read once. */
  protected abstract preparedFacts(payment: P): Omit<PaymentFacts, 'blockchain'>;
  /** The signed payment as wallet-api takes it (the raw transaction, or the signed PSBT). */
  protected abstract signedBody(signed: S): string;
  /** The package's own public method, to know one the caller replaced. */
  protected abstract ownStep(method: M | 'submit'): unknown;
  /** The submit call of the caller's `api`, read now: nothing of the caller runs between the guard and the call. */
  protected abstract submitter(): (
    prepareId: string,
    body: string,
    confirmation: { confirmation?: WalletSubmitConfirmation },
  ) => Promise<WalletBitcoinSubmitResponse>;
  /** The public `submit` of the instance, which the caller may have replaced. */
  protected abstract submitStep(
    payment: P,
    signed: S,
    options?: { confirmation: C },
  ): Promise<WalletBitcoinSubmitResponse>;
  protected abstract submitError(
    code: 'submit-unknown' | 'submit-refused',
    message: string,
    payment: P,
    signed: S,
    options?: PaymentSubmitErrorOptions<C>,
  ): PaymentSubmitError<P, S, C>;
  protected abstract confirmationError(
    payment: P,
    signed: S,
    options: { cause: unknown; message: string },
  ): WalletError;
  /**
   * Whether {@link cancel} ends a call at once instead of at its next step. A signed payment only waits for a new
   * confirmation, which nobody needs any more.
   */
  protected stopsAtCancel(run: PaymentRun<P, S>): boolean {
    return run.kept;
  }
  /**
   * Whether a payment whose submit wallet-api refused for a missing confirmation is released also when the send has no gate
   * and none was sent.
   */
  protected releasesUnconfirmed(): boolean {
    return false;
  }
  /**
   * Whether an unsigned payment stays prepared when wallet-api refuses it only for now (409 `PaymentUnresolved`): only
   * where the caller can go on with the same prepared payment later.
   */
  protected keepsUnresolved(): boolean {
    return false;
  }
  /** What the caller gets of wallet-api's answer to an accepted submit, whose txid was compared. */
  protected acceptedAnswer(answer: WalletBitcoinSubmitResponse, _prepareId: string): WalletBitcoinSubmitResponse {
    return answer;
  }
  /** What else the instance keeps of a payment that is given up. */
  protected abstract forget(prepareId: string): void;

  // --- The public methods both sends have ---------------------------------------------------------------------------

  /**
   * Releases a prepared payment that will not be submitted (the user declined its review): wallet-api ends it at once,
   * and a later submit of it is refused (410 `PrepareExpired`, `reason` `released`). A repeat answers the same. A refusal is wallet-api's `ApiException`: 404
   * `PrepareNotFound`, 409 `PrepareAlreadySubmitted` (a submitted payment is never released), 503 `SpendLockBusy` (try
   * again). A send calls it by itself, best-effort, for every payment it will not submit and that carries no signature:
   * the `fees()` rate of the chosen class is missing or cannot be read, this device refuses the server's PSBT, the user
   * declines or `confirm` throws, or signing fails.
   *
   * Every call of this instance that has the payment ends at its next step, whatever wallet-api answers here
   * (`send-cancelled`), unless its submit started. Its error says "released" only when wallet-api confirmed it.
   */
  async cancel(prepareId: string): Promise<void> {
    // A payment given up is never signed: an unused success of its passkey gate goes with it, and nobody owns it any
    // more, so a gate still running for it records nothing, a signature its signer still has is dropped, and a refused
    // submit asks for no new confirmation.
    this.forget(prepareId);
    this.owners.delete(prepareId);
    for (const run of this.runs) {
      if (!run.facts) run.cancelled.add(prepareId);
      else if (run.facts.prepareId === prepareId) {
        run.lost ??= 'cancelled';
        if (this.endsNow(run)) this.halt(run);
      }
    }
    await this.options.api.bitcoinCancelPrepare(this.blockchain, prepareId, this.options.token);
    this.released.add(prepareId);
  }

  /**
   * Ends every call that prepares, confirms, signs or submits a payment on this instance and has not started its submit,
   * from the moment it was called, each step the app calls by itself included. An app calls it when its session ends and
   * when the browser goes offline. Each of them rejects at once with `sign-check-refused`, also while the prepare, the
   * review, the gate, the check or a signer is still waiting; whatever these answer or throw later is dropped. The
   * prepared payment is released without waiting for them, except when it carries a signature: while a multisig payment
   * waits for its second signer, and while a second gate asks for a signed payment again (`confirmAndSubmit()`). Then the
   * signatures are dropped and nothing is released. `signAsync()` and `submit()` called by themselves release nothing
   * either. A payment whose submit has started is left to the submit's answer. A signer keeps the request on its screen
   * until its own `disconnect`. Payments started later run as usual. A payment an earlier call may have submitted already
   * (its answer was lost, then `confirmAndSubmit()`) rejects with `submit-unknown` instead, because nobody can say that
   * nothing was sent.
   */
  end(): void {
    for (const run of this.runs) {
      run.ended = true;
      this.halt(run);
    }
  }

  /**
   * What `run` is about: read once, before anything else is done with it. `lostBefore`: the caller says that an earlier
   * submit may have arrived; it is recorded with the facts, before anything is said about the payment.
   */
  protected know(run: PaymentRun<P, S>, payment: P, signed?: S, lostBefore = false): void {
    const { blockchain } = payment;
    const prepared = this.preparedFacts(payment);
    const { prepareId } = prepared;
    run.facts = Object.freeze({ blockchain, ...prepared });
    run.payment = payment;
    if (lostBefore) proved(this.recordOf(prepareId), 'unknown');
    if (signed) this.hold(run, signed);
    if (run.cancelled.has(prepareId)) run.lost = 'cancelled';
    run.reading = false;
  }

  /** A payment wallet-api just prepared for `run`: from now on the run owns it, and releases it. */
  protected own(run: PaymentRun<P, S>, payment: P): void {
    this.know(run, payment);
    // Prepared anew: an earlier cancel() of this id was about the payment before.
    if (!run.lost) for (const other of this.runs) other.cancelled.delete((run.facts as PaymentFacts).prepareId);
    this.take(run);
  }

  /** The signed payment of `run`: read once, as {@link know} reads the prepared one. */
  protected hold(run: PaymentRun<P, S>, signed: S): void {
    const body = this.signedBody(signed);
    run.signed = { given: signed, body, txid: signed.txid };
  }

  /** The record of the submits of a payment, from now on. */
  private recordOf(prepareId: string): SubmitRecord {
    const record: SubmitRecord = this.submits.get(prepareId) ?? { open: 0 };
    this.submits.set(prepareId, record);
    return record;
  }

  /** Makes `run` the owner of its payment; whoever had it takes no further step and releases nothing. */
  private claim(run: PaymentRun<P, S>): void {
    const { prepareId } = run.facts as PaymentFacts;
    const owner = this.owners.get(prepareId);
    if (run.lost || owner === run) return;
    if (owner) owner.lost = 'taken';
    this.owners.set(prepareId, run);
    this.released.delete(prepareId);
  }

  /**
   * {@link claim}, but never of a payment whose submit another call handed off, while that submit has no answer or its
   * run still goes on with the payment: the result of that call says how the payment ended.
   */
  protected take(run: PaymentRun<P, S>): void {
    const { prepareId } = run.facts as PaymentFacts;
    const owner = this.owners.get(prepareId);
    if (owner !== run && (this.submits.get(prepareId)?.open || (owner?.handedOff && !owner.ended))) {
      throw this.unknown(run, 'Another call submits this payment: wait for its result, do not prepare a new one');
    }
    this.claim(run);
  }

  /** `submit-unknown` of a call without a submit of its own, with the signed payment when the call has it. */
  private unknown(run: PaymentRun<P, S>, message: string, options?: { cause: unknown }): WalletError {
    if (!run.signed) return new WalletError('submit-unknown', message, options);
    const payment = run.payment as P;
    return this.failed('submit-unknown', message, payment, run.signed.given, options);
  }

  /** A failed submit as this instance itself says it, so that {@link sentPayment} knows it from anybody else's. */
  private failed(...given: Parameters<PaymentRuns<P, S, C, M>['submitError']>): PaymentSubmitError<P, S, C> {
    const error = this.submitError(...given);
    this.stated.add(error);
    return error;
  }

  /**
   * The error of a call that ends without a submit of its own, and the only place that says so. `said` follows `what`
   * only while this instance never handed a submit of the payment off. After a refused submit the text names the
   * refusal; when wallet-api may have the payment, the error is `submit-unknown`, whatever `code` was.
   */
  protected notSent(
    run: PaymentRun<P, S>,
    code: string,
    what: string,
    said: string,
    options?: { cause: unknown },
  ): WalletError {
    const record = run.facts && this.submits.get(run.facts.prepareId);
    if (!record) return new WalletError(code, what + said, options);
    if (!mayBeSent(record)) return new WalletError(code, `${what}: wallet-api refused its submit`, options);
    const submitted = record.outcome === 'accepted' ? 'was submitted' : 'may have been submitted';
    const message = `${what}, but it ${submitted}; ask for its outcome or submit it again, do not prepare a new one`;
    return this.unknown(run, message, options);
  }

  /** Why a run that was ended, given up or taken over goes no further. */
  protected stopped(run: PaymentRun<P, S>, options?: { cause: unknown }): WalletError {
    if (run.ended) {
      return this.notSent(run, 'sign-check-refused', 'The payment was ended', ': nothing was sent', options);
    }
    // The later call may still send it, so nothing is said about that here.
    if (run.lost === 'taken') return this.notSent(run, 'send-cancelled', 'A later call has the payment', '', options);
    if (this.released.has((run.facts as PaymentFacts).prepareId)) {
      return this.notSent(run, 'send-cancelled', 'The payment was released', ': nothing was sent', options);
    }
    const said =
      ' here: nothing was sent. wallet-api has not confirmed its release: another cancel() or a later payment ends it there';
    return this.notSent(run, 'send-cancelled', 'The payment was cancelled', said, options);
  }

  /** Whether a run whose payment was given up is told so at once; not one that gave it up by itself. */
  private endsNow(run: PaymentRun<P, S>): boolean {
    return !run.givingUp && this.stopsAtCancel(run);
  }

  /** Tells the caller of `run` at once that it was stopped, and drops its signed payment; a started submit goes on. */
  private halt(run: PaymentRun<P, S>): void {
    if (this.quiet || run.submitting || run.reading) return;
    run.stop(this.stopped(run));
    run.signed = undefined;
  }

  /**
   * Reads what arguments say about an earlier submit and records it, in one tick. An end or a cancel out of them waits
   * until then with its statement, for every call: any of them may turn out to be about this payment.
   */
  private quietly(read: () => void): void {
    this.quiet++;
    try {
      read();
    } finally {
      this.quiet--;
      for (const run of this.runs) if (run.ended || (run.lost === 'cancelled' && this.endsNow(run))) this.halt(run);
    }
  }

  /**
   * The one guard of everything a run does to the outside ({@link PaymentEffect}). It is asked immediately before
   * the effect, in the same tick: what a callback, a getter of the caller or an answer gives is read before, so nothing can end the run or take its payment in between. From the moment it allows the submit, {@link end} leaves the
   * payment to the answer of the submit.
   */
  private may(run: PaymentRun<P, S>, effect: PaymentEffect): boolean {
    if (effect === 'step' || effect === 'submit') {
      if (run.ended || run.lost) return false;
      if (effect === 'submit') {
        // Whoever submits the payment owns it.
        this.claim(run);
        Object.assign(run, { submitting: true, handedOff: true });
      }
      return true;
    }
    // Only the owner releases, and it does not give up a payment wallet-api may have.
    const prepareId = run.facts?.prepareId as string;
    if (this.owners.get(prepareId) !== run) return false;
    return effect === 'refused' || (!run.submitting && !run.kept && !mayBeSent(this.submits.get(prepareId)));
  }

  /** {@link may} for a step or the submit; says why when it is refused. */
  protected start(run: PaymentRun<P, S>, effect: 'step' | 'submit'): void {
    if (!this.may(run, effect)) throw this.stopped(run);
  }

  /** {@link cancel} for the owner of a payment, without its failures: a later prepare ends it as well. */
  protected async release(run: PaymentRun<P, S>, effect: 'give up' | 'refused'): Promise<void> {
    if (!this.may(run, effect)) return;
    run.givingUp = true;
    try {
      await this.cancel((run.facts as PaymentFacts).prepareId);
    } catch {
      // Nothing to do: the error the run ends with is the reason, and nothing of the payment was sent.
    }
  }

  /**
   * Registers a call, as the first act of its method: before it reads an argument, {@link end} and {@link cancel} reach
   * it. `reading`: its payment comes with the arguments.
   */
  protected open(reading: boolean): PaymentRun<P, S> {
    let stop!: (error: WalletError) => void;
    const stopped = new Promise<never>((_, reject) => {
      stop = reject;
    });
    // Whoever waits for it hears it; a call that is over needs nobody to.
    stopped.catch(() => undefined);
    const state = { ended: false, kept: false, submitting: false, givingUp: false, handedOff: false };
    const run: PaymentRun<P, S> = { ...state, reading, cancelled: new Set(), stop, stopped };
    this.runs.add(run);
    return run;
  }

  /** The call is over: it owns nothing, and nothing of it stays, its signed payment least of all. */
  protected close(run: PaymentRun<P, S>): void {
    this.runs.delete(run);
    for (const [prepareId, owner] of this.owners) {
      if (owner === run) this.owners.delete(prepareId);
    }
    run.signed = undefined;
  }

  /**
   * One call as a run: when it is stopped its caller is told at once, and `work` goes on to its next effect, which `may`
   * refuses. The run counts until then, so it still releases a payment it owns, here and only once.
   */
  protected async endable<T>(work: (run: PaymentRun<P, S>) => Promise<T>, reading = false): Promise<T> {
    const run = this.open(reading);
    const working = async () => {
      try {
        const value = await work(run);
        // Stopped in the tick its work was done: nothing was sent yet, so it ends as if it had been stopped before.
        if (!run.handedOff) this.start(run, 'step');
        return value;
      } catch (error) {
        // Not submitted (declined, refused, not signed, ended): released on wallet-api at once. `may` knows what is
        // somebody else's, kept or submitted already.
        await this.release(run, 'give up');
        throw error;
      } finally {
        this.close(run);
      }
    };
    return await Promise.race([run.stopped, working()]);
  }

  /**
   * Asks the public `method` for a step of `run` with `payment`, an object of its own. The method may be the caller's,
   * replaced on the instance: whenever it calls the package's one before it answers, that is this step of `run`, under
   * its guard and with what `run` knows of the payment, whatever became of `payment` ({@link stepOf}). A submit is known
   * by the `signed` transaction as well.
   */
  protected hand<T>(
    run: PaymentRun<P, S>,
    method: M | 'submit',
    payment: P,
    step: () => T | Promise<T>,
    signed?: S,
  ): Promise<T> {
    const replaced = (this as unknown as Record<M | 'submit', unknown>)[method] !== this.ownStep(method);
    const given = signed ? [payment, signed] : [payment];
    return this.during(run, async () => {
      for (const one of given) this.handed.set(one, { run, method, replaced });
      try {
        return await step();
      } finally {
        for (const one of given) this.handed.delete(one);
      }
    });
  }

  /** The run that handed `given` to `method`, known by the object without reading it; undefined for any other call. */
  protected stepOf(method: M | 'submit', given: object | undefined): PaymentRun<P, S> | undefined {
    const step = given && this.handed.get(given);
    return step?.method === method ? step.run : undefined;
  }

  /**
   * The run `method` is a step of when a replaced method called it with copies: the newest one that waits for it with the
   * payment of `own`.
   */
  protected stepOfCopy(method: M | 'submit', own: PaymentRun<P, S>): PaymentRun<P, S> | undefined {
    const { prepareId } = own.facts as PaymentFacts;
    const steps = [...this.handed.values()].filter(
      (step) => step.replaced && step.method === method && (step.run.facts as PaymentFacts).prepareId === prepareId,
    );
    return steps.pop()?.run;
  }

  /** A public method with a prepared payment: a step of the run that asked for it, or a run of its `own`. */
  protected withPayment<T>(
    method: M | 'submit',
    prepared: P,
    work: (run: PaymentRun<P, S>, own: boolean) => Promise<T>,
    submitted?: { signed: S; lostBefore: () => boolean },
  ): Promise<T> {
    const asking = this.stepOf(method, prepared) ?? this.stepOf(method, submitted?.signed);
    if (asking) return work(asking, false);
    return this.endable((run) => {
      this.quietly(() => this.know(run, prepared, submitted?.signed, submitted?.lostBefore()));
      const step = this.stepOfCopy(method, run);
      if (!step) return work(run, true);
      // The run that asked is the one that is ended or given up.
      this.runs.delete(run);
      return work(step, false);
    }, true);
  }

  /**
   * Submits the signed payment of `run`, which takes it over from any other call. Every submit that was handed off
   * records its own answer, also when the payment has another owner by then: what wallet-api answered is a fact about the
   * payment, and the record would say something false without it.
   */
  private async submitSigned(run: PaymentRun<P, S>, confirmation: C | undefined): Promise<WalletBitcoinSubmitResponse> {
    // Read once: every attempt sends the same, whatever the caller does with its objects in between.
    const { prepareId } = run.facts as PaymentFacts;
    const { given: signed, body, txid } = run.signed as NonNullable<PaymentRun<P, S>['signed']>;
    const prepared = run.payment as P;
    const kept: { confirmation?: C } = confirmation ? { confirmation } : {};
    const sent = confirmation ? { confirmation: detached(sentConfirmation(confirmation)) } : {};
    const post = this.submitter();

    // Once for all attempts: the first one may be queued although its answer was lost, so nothing stops the next ones.
    this.start(run, 'submit');
    const record = this.recordOf(prepareId);
    record.open++;
    // Whether wallet-api may have the payment already, so that a refusal of this attempt does not prove the contrary.
    const maybeSent = () => mayBeSent(record, 1);
    try {
      for (let attempt = 0; ; attempt++) {
        let result: WalletBitcoinSubmitResponse;
        try {
          result = submitAnswer(await post(prepareId, body, detached(sent)));
        } catch (error) {
          // Neither a refusal, final or not, nor a reason to repeat; its sentence is only in the `cause`.
          if (contradictsItself(error)) {
            proved(record, 'unknown');
            throw this.failed(
              'submit-unknown',
              'The transaction may have been broadcast; ask for its outcome, do not prepare a new one',
              prepared,
              signed,
              { cause: error, ...kept },
            );
          }
          const status = submitStatus(error);
          const retryable = retryableStatus(status);
          const refusal = walletApiRefusal(error);
          // A final refusal is wallet-api's stored outcome of this prepareId, also after a lost answer.
          if (refusal && !refusal.retryable) {
            const confirmationRefused = CONFIRMATION_REFUSALS.has(refusal.code);
            // After a lost answer for this prepareId, or while another submit of it is open, a refused confirmation
            // proves nothing: the other attempt may still be on its way to wallet-api's queue (it used the confirmation
            // up, so this attempt finds it used). The outcome stays unknown and nothing is released;
            // `outcome(prepareId)` tells what wallet-api holds. wallet-api's sentence ("… Nothing was sent.") does not
            // hold then, so the message is the package's own.
            if (confirmationRefused && maybeSent()) {
              throw this.failed(
                'submit-unknown',
                'The transaction may have been broadcast; ask for its outcome, do not prepare a new one',
                prepared,
                signed,
                { cause: error, refusal, ...kept },
              );
            }
            proved(record, 'refused');
            // wallet-api refused the passkey confirmation (feature `transactionPasskeyConfirmation`) of a payment with
            // no earlier lost answer: it checks it only for a payment it has not queued, so nothing was sent, and the
            // prepared payment is released at once. Only an instance with a gate, or a submit that carried a
            // confirmation, does so: without either, a refused submit keeps the prepared payment as every other final
            // refusal does ({@link releasesUnconfirmed}: not of a multisig wallet). A payment is kept as well while a new
            // confirmation can still submit it.
            const released = confirmationRefused && !this.keepsRefusedConfirmation(refusal);
            if (released && (this.options.confirmTransaction || confirmation || this.releasesUnconfirmed())) {
              await this.release(run, 'refused');
            }
            throw this.failed('submit-refused', refusal.userMessage, prepared, signed, {
              cause: error,
              refusal,
              ...kept,
            });
          }
          // A refusal that is not final (409 `PaymentUnresolved`, or a 4xx without `retryable`), on a status this loop
          // does not retry. After a lost answer, an accepted submit, or with another one open, it does not prove that
          // nothing was broadcast.
          if (!retryable && (refusal || status !== undefined)) {
            if (!maybeSent()) {
              proved(record, 'refused');
              const message = refusal?.userMessage ?? 'wallet-api refused the transaction';
              throw this.failed('submit-refused', message, prepared, signed, {
                cause: error,
                refusal,
                ...kept,
              });
            }
            throw this.failed(
              'submit-unknown',
              'The transaction may have been broadcast; submit it again, do not prepare a new one',
              prepared,
              signed,
              { cause: error, refusal, ...kept },
            );
          }
          // Network error, 5xx or anything that is not an API answer: the server may have broadcast it.
          proved(record, 'unknown');
          const wait = this.retryWait(attempt);
          if (!retryable || wait === undefined) {
            throw this.failed(
              'submit-unknown',
              'The transaction may have been broadcast; submit it again, do not prepare a new one',
              prepared,
              signed,
              { cause: error, ...kept },
            );
          }
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
          continue;
        }
        if (typeof result?.txid !== 'string' || result.txid.toLowerCase() !== txid) {
          proved(record, 'unknown');
          throw this.failed(
            'submit-unknown',
            `wallet-api accepted the submit but reported another transaction id; look for ${txid} on chain`,
            prepared,
            signed,
            { response: result, ...kept },
          );
        }
        proved(record, 'accepted');
        return this.acceptedAnswer(result, prepareId);
      }
    } finally {
      record.open--;
    }
  }

  /**
   * How long to wait before attempt `attempt + 1` of a call wallet-api answers the same when it is repeated; undefined
   * when all attempts are used up.
   */
  protected retryWait(attempt: number): number | undefined {
    const attempts = Math.max(1, Math.floor(this.options.submitAttempts ?? 6));
    const backoff = this.options.submitBackoffMs ?? ((n: number) => Math.min(500 * 2 ** n, 8000));
    const wait = Math.max(0, backoff(attempt));
    return attempt + 1 >= attempts ? undefined : wait;
  }

  /** One step of a run: rejects as soon as the run is stopped, and starts nothing for a run that was. */
  protected async during<T>(run: PaymentRun<P, S>, step: () => T | Promise<T>): Promise<T> {
    this.start(run, 'step');
    return await Promise.race([run.stopped, step()]);
  }

  /**
   * The gate once more, for a payment that is signed, and its submit. It releases nothing, whatever happens: a decline
   * or a failure is the send's {@link confirmationError} with the signed payment, or `submit-unknown` when wallet-api may
   * have the payment from an earlier submit.
   */
  protected async confirmSigned<Q extends P>(run: PaymentRun<P, S>): Promise<PaymentResult<Q, S>> {
    this.start(run, 'step');
    const gate = this.options.confirmTransaction;
    const { blockchain, prepareId } = run.facts as PaymentFacts;
    const { given, txid } = run.signed as NonNullable<PaymentRun<P, S>['signed']>;
    run.kept = true;
    let confirmation: C | undefined;
    try {
      confirmation = await this.during(run, () => gate?.({ blockchain, prepareId, txid }));
    } catch (cause) {
      // Ended, given up or taken over before the gate or while it was open: the signed payment is dropped.
      this.start(run, 'step');
      const what = 'The signed payment was not confirmed again';
      const error = this.notSent(run, 'confirmation-failed', what, ': nothing was sent', { cause });
      if (error.code === 'submit-unknown') throw error;
      throw this.confirmationError(run.payment as P, given, { cause, message: error.message });
    }
    return this.sentPayment(run, confirmation);
  }

  /**
   * The submit of the signed payment of `run`, through the public {@link submit} of the instance, with the payment in its
   * result. A `submit` the caller replaced may call the package's one at once, later, more than once or never, and
   * answers or throws what it likes: the run goes on with that. What wallet-api has is only ever taken from the submits
   * this instance handed off; a replaced one that says it sent the payment by itself leaves the outcome open.
   */
  private async sentPayment<Q extends P>(
    run: PaymentRun<P, S>,
    confirmation: C | undefined,
  ): Promise<PaymentResult<Q, S>> {
    this.start(run, 'step');
    const { given: signed } = run.signed as NonNullable<PaymentRun<P, S>['signed']>;
    const { prepareId } = run.facts as PaymentFacts;
    const payment = ownPayment(run.payment as P) as P;
    const transaction = detached({ ...signed });
    const { kept } = run;
    // A failed submit gives no payment up by itself.
    run.kept = true;
    const sentOtherwise = () => proved(this.recordOf(prepareId), 'unknown');
    // Noted as soon as `submit` answers, so an end or a cancel right after it counts it, and so does a later call when the
    // answer comes after an end.
    const submitting = async () => {
      try {
        const answer = await this.submitStep(payment, transaction, confirmation ? { confirmation } : undefined);
        // Said to be sent: a later call does not say the contrary, whatever the package's own submits were answered.
        sentOtherwise();
        return answer;
      } catch (error) {
        // Not this instance's own statement, whose submits have a record already: a replaced `submit` says that it may
        // have sent the payment by itself, also when it says so after an end or a cancel.
        if (error instanceof WalletError && error.code === 'submit-unknown' && !this.stated.has(error)) sentOtherwise();
        throw error;
      }
    };
    let result: WalletBitcoinSubmitResponse;
    try {
      result = await this.hand(run, 'submit', payment, submitting, transaction);
    } catch (error) {
      // Ended before anything was handed off: given up as before the submit.
      if (run.ended && !run.submitting) run.kept = kept;
      throw error;
    }
    Object.assign(run, { submitting: true, handedOff: true });
    return { ...result, prepared: run.payment as Q, signed };
  }

  /**
   * The submit of a payment this run just signed. A signature can take longer than a confirmation lives; only wallet-api
   * knows whether it did. So the confirmation is always sent, and the gate runs once more, for the same signed payment,
   * when wallet-api refuses it (`TransactionConfirmationInvalid`) before it queued anything.
   */
  protected async submitConfirmed<Q extends P>(
    run: PaymentRun<P, S>,
    confirmation: C | undefined,
  ): Promise<PaymentResult<Q, S>> {
    try {
      return await this.sentPayment<Q>(run, confirmation);
    } catch (error) {
      const again =
        error instanceof PaymentSubmitError &&
        error.code === 'submit-refused' &&
        this.keepsRefusedConfirmation(error.refusal) &&
        // A replaced `submit` may have sent it once more before it answered with the refusal.
        !mayBeSent(this.submits.get((run.facts as PaymentFacts).prepareId)) &&
        // Ended, given up or taken over during the submit: its answer stands, and no prompt opens.
        this.may(run, 'step');
      if (!again) throw error;
      // wallet-api queued nothing: the payment waits for its submit again.
      run.submitting = false;
      return this.confirmSigned<Q>(run);
    }
  }

  /** A signed payment whose confirmation wallet-api refused: with a gate kept for a new confirmation, not released. */
  private keepsRefusedConfirmation(refusal: WalletApiRefusal | undefined): boolean {
    return refusal?.code === 'TransactionConfirmationInvalid' && !!this.options.confirmTransaction;
  }

  /**
   * Refuses the payment of `run` (the copy shown for review) when it may not be signed now: ended or given up since its
   * run began ({@link start}), or the caller's `prepared.prepare` no longer the one shown (same `prepareId`, `txid` and
   * PSBT text; a PSBT that is no string counts as changed: `prepare-changed`). How long the review was open does not
   * count. The caller's object is read first, because it may end or give up the payment. This is the one reading of an
   * object the caller had before: it can only refuse, and no value of it is used.
   */
  protected checkShown(run: PaymentRun<P, S>, prepared: P): void {
    const shown = run.facts as PaymentFacts;
    const { psbt, prepareId, txid } = this.preparedFacts(prepared);
    this.start(run, 'step');
    if (typeof psbt !== 'string' || psbt !== shown.psbt || prepareId !== shown.prepareId || txid !== shown.txid) {
      throw new WalletError('prepare-changed', 'The prepared transaction changed after its review');
    }
  }

  /**
   * The review of the payment of `run`: `payment` is the private copy every later step works with, `prepared` the object
   * the caller is shown. Anything but `true` declines. Given up or changed during the review refuses it.
   */
  protected async review<Q extends P>(
    run: PaymentRun<P, S>,
    payment: Q,
    prepared: Q,
    confirm: (prepared: Q) => boolean | Promise<boolean>,
    declined: string,
  ): Promise<void> {
    this.know(run, payment);
    this.take(run);
    if ((await this.during(run, () => confirm(prepared))) !== true) {
      throw this.notSent(run, 'send-cancelled', declined, '');
    }
    // Given up or changed during the review: no ceremony for it.
    this.checkShown(run, prepared);
  }

  /** The caller's `beforeSign` with a copy of `payment` of its own; anything but `true`, and a throw, refuses. */
  protected async checkSignable(
    run: PaymentRun<P, S>,
    check: ((prepared: never) => boolean | Promise<boolean>) | undefined,
    payment: P,
  ): Promise<void> {
    if (!check) return;
    let refused: string | undefined;
    let options: { cause: unknown } | undefined;
    try {
      // An object of its own: the check may keep it, and what it does to it reaches no later step.
      const asked = ownPayment(payment) as never;
      if ((await this.during(run, () => check(asked))) !== true) refused = 'The transaction is no longer valid';
    } catch (cause) {
      // Fail closed: a check that cannot tell refuses.
      refused = 'The transaction could not be checked';
      options = { cause };
    }
    // Ended or given up while the check ran: that is the reason, whatever the check answered.
    this.start(run, 'step');
    if (refused) throw this.notSent(run, 'sign-check-refused', refused, ': nothing was signed', options);
  }

  /**
   * Asks wallet-api right before a signature whether the payment of `run` can still be sent, so that nobody signs what
   * was released, replaced or spent meanwhile. Only a refusal of its catalog stops the payment. No answer, a 5xx, 408 or
   * 429, and an older wallet-api without the route (a 404 that is no refusal) say nothing about it: the submit checks the
   * same again. A refusal of an earlier check of this run that can pass (409 `PaymentUnresolved`) stands until a check
   * allows the payment: a later check without an answer does not lift it.
   *
   * The wait is bounded (`checkTimeoutMs`), so a request that never settles blocks no signature. That is the time limit
   * of one request, counted by a timer, and no decision about the payment by the clock of the device: once it is over
   * the check counts as without an answer. An answer that comes later changes nothing. The request is aborted at that
   * limit, and at once when the run is stopped: by {@link end}, and by {@link cancel} where that stops it at once
   * ({@link stopsAtCancel}), as always in `MultisigSend`. In `BitcoinSend` a `cancel` of an unsigned payment does not:
   * the run ends with the answer of the check or at the limit. An aborted request that reached wallet-api still counts
   * against its limit of checks (429).
   */
  protected async checkSendable(run: PaymentRun<P, S>): Promise<void> {
    const { api, token, checkTimeoutMs = 0 } = this.options;
    const { prepareId } = run.facts as PaymentFacts;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unanswered = new Promise<boolean>((resolve) => {
      const wait = checkTimeoutMs > 0 ? Math.min(checkTimeoutMs, MAX_TIMER_MS) : CHECK_TIMEOUT_MS;
      timer = setTimeout(() => resolve(false), wait);
    });
    // An `api` of the caller's own without this method, or that fails when it is read, is as an older wallet-api without
    // the route.
    const asked = async () => {
      const { bitcoinCheckPrepare } = api;
      // Reading it may have ended the run.
      this.start(run, 'step');
      await bitcoinCheckPrepare.call(api, this.blockchain, prepareId, token, request.signal);
      return true;
    };
    let allowed = false;
    try {
      allowed = await this.during(run, () => Promise.race([asked(), unanswered]));
    } catch (error) {
      // Ended or given up while it was asked: that is the reason.
      this.start(run, 'step');
      const refusal = walletApiRefusal(error);
      if (refusal && !retryableStatus(refusal.statusCode)) {
        if (refusal.retryable) run.unresolved = error;
        throw this.beforeSignature(run, error);
      }
    } finally {
      clearTimeout(timer);
      // Without effect on a request that has its answer.
      request.abort();
    }
    if (allowed) run.unresolved = undefined;
    else if (run.unresolved) throw run.unresolved;
  }

  /** The gate of `run` before anything is signed; the begin of its confirmation may refuse as {@link checkSendable}. */
  protected async gated<T>(run: PaymentRun<P, S>, gate: () => T | Promise<T>): Promise<T> {
    try {
      return await this.during(run, gate);
    } catch (error) {
      throw this.beforeSignature(run, error);
    }
  }

  /**
   * What a failure before the signature is: `prepare-expired` with wallet-api's refusal as `cause` when wallet-api says
   * that the prepared payment can no longer be sent, anything else unchanged. After a refusal that can pass (409
   * `PaymentUnresolved`) the payment stays prepared where the caller can go on with it ({@link keepsUnresolved}): the
   * unresolved payment comes first, and nothing is wrong with this one.
   */
  protected beforeSignature(run: PaymentRun<P, S>, cause: unknown): unknown {
    const refusal = walletApiRefusal(cause);
    if (!refusal) return cause;
    const passes = refusal.retryable && !retryableStatus(refusal.statusCode);
    if (!passes && !ENDED_REFUSALS.has(refusal.code)) return cause;
    // Given up here meanwhile: that is why wallet-api refuses it.
    this.start(run, 'step');
    if (passes) {
      run.kept ||= this.keepsUnresolved();
      return cause;
    }
    const what = 'wallet-api can no longer send the prepared payment';
    return this.notSent(run, 'prepare-expired', what, ': nothing was sent, prepare a new one', { cause });
  }

  /** The body of the public `submit` of both sends. */
  protected submitPrepared(
    method: M | 'submit',
    prepared: P,
    signed: S,
    submitOptions?: { outcomeUnknown?: boolean; confirmation?: C },
  ): Promise<WalletBitcoinSubmitResponse> {
    let unknown: boolean | undefined;
    // Read once and first, whoever this call turns out to be a step of.
    const lostBefore = () => (unknown ??= submitOptions?.outcomeUnknown === true);
    const work = async (run: PaymentRun<P, S>, own: boolean) => {
      // The run that asked for this submit says itself whether it still keeps its payment.
      if (own) run.kept = true;
      else {
        this.quietly(() => {
          if (lostBefore()) proved(this.recordOf((run.facts as PaymentFacts).prepareId), 'unknown');
        });
      }
      const confirmation = submitOptions?.confirmation;
      this.start(run, 'step');
      return this.submitSigned(run, confirmation);
    };
    return this.withPayment(method, prepared, work, { signed, lostBefore });
  }
}
