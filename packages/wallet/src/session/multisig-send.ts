import type {
  WalletApi,
  WalletBitcoinBlockchain,
  WalletBitcoinFeeRateChoice,
  WalletBitcoinSubmitResponse,
  WalletSubmitConfirmation,
  WalletTransactionConfirmation,
  WalletUltraPrepare,
  WalletUltraPrepareRequest,
  WalletUltraWallet,
} from '@dfx.swiss/core';
import { ApiException, walletApiRefusal } from '@dfx.swiss/core';
import type { BitcoinNetwork } from '../config/environment';
import { WALLET_API_BITCOIN_BLOCKCHAINS } from '../config/wallet-api';
import type { BitcoinNetworkGate } from '../derivation/keyring';
import { checkNetwork } from '../derivation/keyring';
import { MULTISIG_THRESHOLD, MultisigWallet } from '../multisig/multisig-wallet';
import { bitcoinOutputScript, bitcoinPsbtTxid } from '../signing/bitcoin-psbt';
import type { MultisigPsbtSummary, MultisigSignatures } from '../signing/multisig-psbt';
import {
  describeMultisigPsbt,
  multisigSignatures,
  signedMultisigPsbt,
  signedMultisigPsbtFault,
  signerMultisigPsbt,
} from '../signing/multisig-psbt';
import type { MultisigSigner } from '../signing/multisig-signer';
import { bytesToHex } from '../util/bytes';
import { WalletError } from '../util/errors';
import { unusedChangeIndexes } from '../wallet-management/xpub-wallet';
import type { BitcoinFeeRateBound, BitcoinVsizeEstimate, TransactionConfirmer } from './bitcoin-send';
import {
  bitcoinFeeRateSteps,
  FEE_RATE_STEPS_PER_SAT,
  FEE_VSIZE_TOLERANCE,
  feeRateOfChoice,
  preparedTxid,
  requestedFeeRate,
  toSats,
  varIntSize,
} from './bitcoin-send';
import { detached, ownPayment } from './bitcoin-send-input';
import {
  combineAnswer,
  multisigPrepareAnswer,
  multisigSendOptions,
  multisigSendParams,
  signedMultisigPayment,
} from './multisig-send-input';
import type { PaymentFacts, PaymentRun } from './payment-runs';
import { PaymentRuns, PaymentSubmitError, retryableStatus } from './payment-runs';

/** The wallet a payment is made from, as the Ultra account view answers it (`WalletUltraAccount.wallets`). */
export type MultisigSendWallet = Pick<WalletUltraWallet, 'id' | 'descriptor' | 'addresses'>;

export interface MultisigSendParams {
  wallet: MultisigSendWallet;
  destination: string;
  /** Satoshis for the destination, or `max` to send everything one payment can. */
  amount: number | bigint | 'max';
  /** A class of `fees()`, default `normal`; its rate there bounds the fee. */
  feeRate?: WalletBitcoinFeeRateChoice;
  /** The rate in sat/vB instead, 0.1..1000 in steps of 0.1. */
  feeRateSatPerVb?: number;
  /** Refuses a prepared payment whose fee is higher, in satoshis. */
  maxFee?: number | bigint;
}

/** What {@link MultisigSend.submit} needs of a prepared payment. */
export interface SubmittableMultisigPayment {
  blockchain: WalletBitcoinBlockchain;
  /** The descriptor of the wallet that pays, as this package writes it. */
  descriptor: string;
  prepare: Pick<WalletUltraPrepare, 'preparedId' | 'psbt' | 'txid'> & Partial<Pick<WalletUltraPrepare, 'expiresAt'>>;
}

/** A payment of a multisig wallet, checked on this device: what the review shows and what is signed. */
export interface PreparedMultisigSend extends SubmittableMultisigPayment {
  request: WalletUltraPrepareRequest;
  prepare: WalletUltraPrepare;
  /** Decoded from the PSBT on this device. */
  summary: MultisigPsbtSummary;
  /** What bounded the fee: the requested rate, or the `fees()` rate of the chosen class. */
  feeRate: BitcoinFeeRateBound;
  vsize: BitcoinVsizeEstimate;
}

/** A payment with two signatures on every input, as wallet-api's submit takes it. */
export interface SignedMultisigTransaction {
  /** Base64, built on this device from the prepared transaction and the two verified signatures of each input. */
  psbt: string;
  txid: string;
  /** The master fingerprints of the two keys that signed, in the order they did. */
  signedBy: string[];
}

export type MultisigSendResult = WalletBitcoinSubmitResponse & {
  prepared: PreparedMultisigSend;
  signed: SignedMultisigTransaction;
};

/** Where a payment stands when {@link MultisigSigners} is asked for the next signer. */
export interface MultisigSignProgress {
  /** How many keys have signed every input, each signature verified on this device: 0 before the first one. */
  signatures: number;
  /** The master fingerprints of the keys that signed. */
  signedBy: string[];
  /**
   * Why the last signer gave no signature, when it gave none: `multisig-signer-unknown` (none of the three keys),
   * `multisig-already-signed` (the key that signed before), or, after the first signature, whatever the signer failed
   * with, or wallet-api's refusal that can pass (409 `PaymentUnresolved`; read it with `walletApiRefusal`). The signer
   * was not asked to sign then, and the first signature is kept: resolve the other payment, then answer the signer again.
   * `signers` is called with it at once and the send does not wait by itself: every answer of a signer asks wallet-api's
   * check again. So answer only once the other payment is resolved or the user asks for it, never at once in a loop, which
   * would only use up wallet-api's limit of checks (429).
   */
  failure?: unknown;
}

/**
 * Answers the next signer of a payment: the open wallet (`KeyRingMultisigSigner`), or a device the user connected
 * meanwhile (`BitBox02MultisigSigner`). It is asked again until two keys have signed. A rejection ends the send; so does
 * an answer that is no signer.
 */
export type MultisigSigners = (progress: MultisigSignProgress) => MultisigSigner | Promise<MultisigSigner>;

/** The caller's check before every signer, as `BitcoinSendKeyOptions.beforeSign`. */
export type BeforeSignMultisigCheck = (prepared: PreparedMultisigSend) => boolean | Promise<boolean>;

export interface MultisigSendOptions<C extends WalletSubmitConfirmation = WalletTransactionConfirmation> {
  /** `DfxApiClient.wallet`, or a `WalletApi` of its own. */
  api: WalletApi;
  /** Wallet session token; default the token stored on `api`. */
  token?: string;
  /** The network of the wallets; it selects the wallet-api blockchain. */
  bitcoinNetwork: BitcoinNetwork;
  /** Network gate as for `KeyRing`: regtest needs `env` of an enabled non-PRD environment. */
  gate?: BitcoinNetworkGate;
  /** Attempts of a combine and of a submit on network errors, 408, 429 and 5xx (default 6). */
  submitAttempts?: number;
  /** Wait before attempt `attempt + 1` (default 500 ms doubling, at most 8 s). */
  submitBackoffMs?: (attempt: number) => number;
  /** How long wallet-api's check before each signer may take, as `BitcoinSendCommonOptions.checkTimeoutMs`. */
  checkTimeoutMs?: number;
  /** @deprecated Without effect and never called: no clock decides about a prepared payment or its confirmation. */
  now?: () => number;
  /** The gate of every payment, as `BitcoinSendCommonOptions.confirmTransaction`: before the first key signs. */
  confirmTransaction?: TransactionConfirmer<C>;
  /** Awaited right before every signer is asked; anything but `true`, and a throw, is `sign-check-refused`. */
  beforeSign?: BeforeSignMultisigCheck;
}

/**
 * The submit of a payment with both signatures failed; `code` and `refusal` as for `BitcoinSubmitError`. After
 * `submit-unknown` submit the same signed payment again ({@link MultisigSend.submit}), never a new one.
 */
export class MultisigSubmitError<
  C extends WalletSubmitConfirmation = WalletTransactionConfirmation,
> extends PaymentSubmitError<PreparedMultisigSend, SignedMultisigTransaction, C> {}

/**
 * The second confirmation of a payment both keys signed was declined or failed (`cause`), code `confirmation-failed`.
 * Nothing is on its way and nothing is released: {@link MultisigSend.confirmAndSubmit} asks again with the same signatures,
 * {@link MultisigSend.cancel} gives the payment up.
 */
export class MultisigConfirmationError extends WalletError {
  constructor(
    readonly prepared: PreparedMultisigSend,
    readonly signed: SignedMultisigTransaction,
    /** `message`: what became of the payment, as `MultisigSend` knows it. */
    options: { cause: unknown; message: string },
  ) {
    super('confirmation-failed', options.message, { cause: options.cause });
  }
}

type MultisigSendRun = PaymentRun<SubmittableMultisigPayment, SignedMultisigTransaction>;

/** wallet-api's dust limit of a P2WSH output: change below it goes into the fee. */
const DUST_LIMIT = 330n;
/** The virtual size of a P2WSH output: amount, script length and a 34-byte script. */
const CHANGE_VSIZE = 8 + 1 + 34;

/**
 * Sends from a multisig wallet of own keys (`MultisigWallet`): prepare on wallet-api, check on this device, the user's
 * review, the confirmation of the payment, two signers in turn, submit. It stands beside `BitcoinSend` and follows the same
 * rules, which both take from the same code: who owns a prepared payment, what ends a send, and what may be said about it.
 *
 * No key signs before {@link verifyMultisigPrepare} accepted the payment. Every signer gets a PSBT built anew from the
 * checked one, and only its verified signatures are used. Each of them goes to wallet-api's `combine` in turn, which has to
 * count the same signatures as this device; what is submitted is built here.
 *
 * Until the first signature a payment that goes no further is released. After it nothing releases the payment but
 * {@link cancel} and wallet-api's refusal of its confirmation: a device that fails, `end()` and a declined second
 * confirmation leave it prepared, and the wallet's view lists it (`prepared`).
 */
export class MultisigSend<C extends WalletSubmitConfirmation = WalletTransactionConfirmation> extends PaymentRuns<
  SubmittableMultisigPayment,
  SignedMultisigTransaction,
  C,
  'submit'
> {
  readonly blockchain: WalletBitcoinBlockchain;
  private readonly network: BitcoinNetwork;
  protected readonly options: MultisigSendOptions<C>;

  constructor(given: MultisigSendOptions<C>) {
    super();
    // Read once: what the caller does with its object later changes no payment on its way.
    this.options = multisigSendOptions(given);
    this.network = checkNetwork(this.options.bitcoinNetwork, this.options.gate);
    this.blockchain = WALLET_API_BITCOIN_BLOCKCHAINS[this.network];
  }

  /**
   * One payment from prepare to submit. `confirm` shows the prepared payment (recipient, amount, fee, change); anything but
   * `true` declines it (`send-cancelled`). Then the gate (`confirmTransaction`) runs, once and before any key signs.
   *
   * `signers` answers one signer after the other. Each is asked for its key of the wallet, `beforeSign` is awaited, the
   * device registers the wallet when it does not hold it, wallet-api is asked whether the payment can still be sent
   * (`prepare-expired` with its refusal as `cause` when it can not), the payment is checked against its review
   * (`prepare-changed`), and then it signs, however long the review was open. A signer that is no key of the wallet, or the one that
   * signed already, is asked for nothing and `signers` is asked again. Any other failure of a signer ends the send before
   * the first signature and releases the payment; after it, `signers` is asked for another one with the failure. The same
   * holds for a refusal of wallet-api's check that can pass (409 `PaymentUnresolved`): after the first signature no signer
   * signs and nothing is submitted until a later check allows it.
   *
   * With both signatures the payment is submitted; when wallet-api refuses its confirmation (two signers can take longer
   * than one lives), the gate runs once more and it is submitted again ({@link MultisigConfirmationError}). Once submitted, a failure is a
   * {@link MultisigSubmitError}.
   */
  async send(
    params: MultisigSendParams,
    confirm: (prepared: PreparedMultisigSend) => boolean | Promise<boolean>,
    signers: MultisigSigners,
  ): Promise<MultisigSendResult> {
    if (typeof confirm !== 'function') {
      throw new WalletError('confirm-required', 'send() needs a confirm callback that shows the payment');
    }
    if (typeof signers !== 'function') {
      throw new WalletError('invalid-options', 'send() needs a callback that answers its signers');
    }
    return this.endable(async (run) => {
      const { wallet, prepared } = await this.prepare(run, params);
      // The payment as the user is shown it: every later step uses this copy, the caller's object is only compared.
      const payment = ownPayment(prepared);
      await this.review(run, payment, prepared, confirm, 'The payment was not confirmed');
      const { blockchain, prepareId, psbt, txid: reported } = run.facts as PaymentFacts;
      const txid = preparedTxid(reported, psbt);
      const gate = this.options.confirmTransaction;
      const confirmation = await this.gated(run, () => gate?.({ blockchain, prepareId, txid }));
      const signed = await this.sign(run, wallet, payment, prepared, signers);
      this.start(run, 'step');
      this.hold(run, signed);
      return this.submitConfirmed<PreparedMultisigSend>(run, confirmation);
    });
  }

  /**
   * Submits a payment both keys signed, with the rules of `BitcoinSend.submit`: the same payment again after
   * `submit-unknown`, wallet-api broadcasts it at most once. {@link send} and {@link confirmAndSubmit} submit through this
   * method of the instance.
   */
  submit(
    prepared: SubmittableMultisigPayment,
    signed: SignedMultisigTransaction,
    submitOptions?: { outcomeUnknown?: boolean; confirmation?: C },
  ): Promise<WalletBitcoinSubmitResponse> {
    return this.submitPrepared('submit', prepared, signed, submitOptions);
  }

  /**
   * Runs the gate again for a payment both keys signed and submits it: the way on after a
   * {@link MultisigConfirmationError}, with its `prepared` and `signed`. The PSBT must be the prepared transaction
   * (`txid-mismatch`) with exactly two valid signatures of the wallet on every input (`invalid-signature`), both checked
   * before the gate is asked. A gate that declines or fails is that error again, and nothing is released.
   */
  confirmAndSubmit(prepared: PreparedMultisigSend, signed: SignedMultisigTransaction): Promise<MultisigSendResult> {
    return this.endable((run) => {
      const { payment, transaction } = signedMultisigPayment(prepared, signed);
      this.know(run, payment, transaction);
      run.kept = true;
      this.start(run, 'step');
      const { txid, psbt } = run.facts as PaymentFacts;
      if (preparedTxid(txid, psbt) !== transaction.txid) {
        throw new WalletError('txid-mismatch', 'The signed transaction differs from the prepared one');
      }
      const wallet = MultisigWallet.parse(payment.descriptor, this.network);
      const fault = signedMultisigPsbtFault(wallet, psbt, transaction.psbt);
      if (fault) throw new WalletError('invalid-signature', `The signed payment cannot be submitted: ${fault}`);
      this.take(run);
      return this.confirmSigned<PreparedMultisigSend>(run);
    }, true);
  }

  private async prepare(
    run: MultisigSendRun,
    given: MultisigSendParams,
  ): Promise<{ wallet: MultisigWallet; prepared: PreparedMultisigSend }> {
    // The payment as asked for now: everything below reads this copy, and nothing of the caller's objects after a wait.
    const { wallet: view, destination, amount, maxFee, ...rates } = multisigSendParams(given);
    const wallet = MultisigWallet.parse(view.descriptor, this.network);
    const { feeRateSatPerVb, feeRate: choice } = requestedFeeRate(rates);
    const sats = amount === 'max' ? 'max' : toSats(amount, 'amount', true);
    const base = { id: view.id, destination, feeRate: feeRateSatPerVb ?? choice };
    const request: WalletUltraPrepareRequest =
      sats === 'max' ? { ...base, sendAll: true } : { ...base, amount: sats.toString() };
    const changeIndexes = unusedChangeIndexes(view);
    const limit = maxFee === undefined ? undefined : toSats(maxFee, 'maxFee');
    const { api, token } = this.options;
    const { bitcoinFees, ultraPrepare } = api;
    this.start(run, 'step');
    const fees = Promise.allSettled([choice && bitcoinFees.call(api, this.blockchain, token)]);
    // Asked for the fees, the caller's `api` may have ended the run.
    this.start(run, 'step');
    const prepare = multisigPrepareAnswer(await ultraPrepare.call(api, this.blockchain, detached(request), token));
    // Owned from its answer on, before the fees are waited for: an end releases it at once, whenever the fees answer.
    const { descriptor } = wallet;
    this.own(run, { blockchain: this.blockchain, descriptor, prepare });
    const [feesResult] = await this.during(run, () => fees);
    if (feesResult.status === 'rejected') throw feesResult.reason;
    const feeRate: BitcoinFeeRateBound = choice
      ? { satPerVb: feeRateOfChoice(feesResult.value, choice), exact: false }
      : { satPerVb: feeRateSatPerVb as number, exact: true };
    const summary = verifyMultisigPrepare(wallet, prepare, {
      destination,
      amount: sats,
      feeRate,
      maxFee: limit,
      changeIndexes,
    });
    const vsize = estimateMultisigVsize(summary);
    const prepared = { blockchain: this.blockchain, descriptor, request, prepare, summary, feeRate, vsize };
    return { wallet, prepared };
  }

  /** Two signatures of two keys, from as many signers as it takes. */
  private async sign(
    run: MultisigSendRun,
    wallet: MultisigWallet,
    payment: PreparedMultisigSend,
    prepared: PreparedMultisigSend,
    signers: MultisigSigners,
  ): Promise<SignedMultisigTransaction> {
    const { psbt, txid: reported } = run.facts as PaymentFacts;
    const txid = preparedTxid(reported, psbt);
    const signed: MultisigSignatures[] = [];
    const signedBy = () => signed.map(({ key }) => key.fingerprint);
    /** wallet-api's PSBT with the signatures so far. */
    let combined: string | undefined;
    /** For the signers: nothing new starts for a send that was ended, or whose payment was given up. */
    const requireLive = () => this.start(run, 'step');
    let failure: { failure: unknown } | undefined;
    /**
     * One request to a signer, with its answer. Its failure ends the send before the first signature; after it there is no
     * answer and the next signer is asked for. A run that was ended or given up ends with that, whatever the signer said.
     */
    const asked = async <T>(request: () => T | Promise<T>): Promise<{ answer: T } | undefined> => {
      try {
        return { answer: await this.during(run, request) };
      } catch (cause) {
        if (run.ended || run.lost) throw this.stopped(run, { cause });
        if (signed.length === 0) throw cause;
        failure = { failure: cause };
        return undefined;
      }
    };
    while (signed.length < MULTISIG_THRESHOLD) {
      const progress = { signatures: signed.length, signedBy: signedBy(), ...failure };
      failure = undefined;
      const signer = await this.during(run, () => signers(progress));
      // Read once, as everything of the caller's: what the signer is asked with is what was looked at here.
      const { multisigKey, register, signPsbt } = (signer ?? {}) as Partial<MultisigSigner>;
      if (typeof multisigKey !== 'function' || typeof signPsbt !== 'function') {
        throw this.notSent(run, 'send-cancelled', 'No further key signs the payment', '');
      }
      const holds = await asked(async () => {
        const named = await multisigKey.call(signer, wallet, requireLive);
        // The wallet's own entry, whatever object the signer answered.
        return named && wallet.keys[wallet.position(named)];
      });
      if (!holds) continue;
      const key = holds.answer;
      if (!key || signedBy().includes(key.fingerprint)) {
        const again = key
          ? new WalletError('multisig-already-signed', 'This key has signed the payment already')
          : new WalletError('multisig-signer-unknown', 'This signer is not part of this wallet');
        failure = { failure: again };
        continue;
      }
      // A device that does not hold the wallet yet: the user confirms its keys there, before anything of the payment.
      if (!(await asked(() => register?.call(signer, wallet, requireLive)))) continue;
      await this.checkSignable(run, this.options.beforeSign, payment);
      // Before each of the two: the user may look for the second device for hours.
      try {
        await this.checkSendable(run);
      } catch (refused) {
        // Refused for now only: the first signature is kept, and the next signer waits until a check allows it.
        if (signed.length === 0 || !walletApiRefusal(refused)?.retryable) throw refused;
        failure = { failure: refused };
        continue;
      }
      const request = signerMultisigPsbt(wallet, psbt);
      const context = { wallet, key, summary: request.summary, requireLive };
      // The last thing before the signer is asked, in the same tick.
      this.checkShown(run, prepared);
      const gave = await asked(async () =>
        multisigSignatures(wallet, key, psbt, await signPsbt.call(signer, request.psbt, context)),
      );
      if (!gave) continue;
      signed.push(gave.answer);
      // From here on the payment carries a signature: nothing but a cancel gives it up.
      run.kept = true;
      const psbts = [...(combined ? [combined] : []), signedMultisigPsbt(wallet, psbt, [gave.answer])];
      combined = await this.combine(run, txid, psbts, signed);
    }
    return { psbt: signedMultisigPsbt(wallet, psbt, signed), txid, signedBy: signedBy() };
  }

  /**
   * wallet-api's combine of the signed PSBTs, repeated like a submit when it has no answer: it stores nothing. Its answer
   * must be the prepared transaction (`txid-mismatch`) and count for every input exactly the `signed` keys, whose
   * signatures were verified here (`combine-mismatch`). Answers its PSBT, which only the next combine gets.
   */
  private async combine(
    run: MultisigSendRun,
    txid: string,
    psbts: string[],
    signed: readonly MultisigSignatures[],
  ): Promise<string> {
    const { prepareId: preparedId } = run.facts as PaymentFacts;
    const { api, token } = this.options;
    const { ultraCombine } = api;
    for (let attempt = 0; ; attempt++) {
      let answer: ReturnType<typeof combineAnswer>;
      try {
        answer = combineAnswer(
          await this.during(run, () =>
            ultraCombine.call(api, this.blockchain, { preparedId, psbts: [...psbts] }, token),
          ),
        );
      } catch (error) {
        // Ended or given up while it was asked: that is the reason.
        this.start(run, 'step');
        const final = walletApiRefusal(error)?.retryable === false;
        const wait = this.retryWait(attempt);
        if (final || wait === undefined || !(error instanceof ApiException) || !retryableStatus(error.statusCode)) {
          throw error;
        }
        await this.during(run, () => new Promise((resolve) => setTimeout(resolve, wait)));
        continue;
      }
      const { psbt, signatures, complete } = answer;
      if (typeof psbt !== 'string' || bitcoinPsbtTxid(psbt) !== txid) {
        throw new WalletError('txid-mismatch', 'wallet-api combined another transaction than the prepared one');
      }
      const counted =
        Array.isArray(signatures) &&
        signatures.length === signed[0].signatures.length &&
        signatures.every((count) => count === signed.length) &&
        complete === (signed.length === MULTISIG_THRESHOLD);
      if (!counted) {
        throw new WalletError('combine-mismatch', 'wallet-api counts other signatures than this device verified');
      }
      return psbt;
    }
  }

  // --- What `PaymentRuns` asks about a payment of a multisig wallet --------------------------------------------------

  protected preparedFacts({ prepare }: SubmittableMultisigPayment): Omit<PaymentFacts, 'blockchain'> {
    const { preparedId: prepareId, psbt, txid } = prepare;
    return { prepareId, psbt, txid };
  }

  protected signedBody(signed: SignedMultisigTransaction): string {
    return signed.psbt;
  }

  protected ownStep(method: 'submit'): unknown {
    return MultisigSend.prototype[method];
  }

  protected submitter() {
    const { api, token } = this.options;
    const { ultraSubmit } = api;
    return (preparedId: string, psbt: string, confirmation: { confirmation?: WalletSubmitConfirmation }) =>
      ultraSubmit.call(api, this.blockchain, { preparedId, psbt, ...confirmation }, token);
  }

  protected submitStep(
    payment: SubmittableMultisigPayment,
    signed: SignedMultisigTransaction,
    options?: { confirmation: C },
  ): Promise<WalletBitcoinSubmitResponse> {
    return options ? this.submit(payment, signed, options) : this.submit(payment, signed);
  }

  protected submitError(
    code: 'submit-unknown' | 'submit-refused',
    message: string,
    payment: SubmittableMultisigPayment,
    ...rest: [SignedMultisigTransaction, ConstructorParameters<typeof MultisigSubmitError<C>>[4]?]
  ) {
    return new MultisigSubmitError<C>(code, message, payment as PreparedMultisigSend, ...rest);
  }

  protected confirmationError(
    payment: SubmittableMultisigPayment,
    signed: SignedMultisigTransaction,
    options: { cause: unknown; message: string },
  ) {
    return new MultisigConfirmationError(payment as PreparedMultisigSend, signed, options);
  }

  /** At once, also while it waits for the user to connect the next device. */
  protected stopsAtCancel(): boolean {
    return true;
  }

  /** A payment both keys signed and nobody confirmed cannot be submitted as it is, with or without a gate here. */
  protected releasesUnconfirmed(): boolean {
    return true;
  }

  /** The payment is the submitted one, whatever id the answer names. */
  protected acceptedAnswer(answer: WalletBitcoinSubmitResponse, prepareId: string): WalletBitcoinSubmitResponse {
    return { ...answer, prepareId };
  }

  protected forget(): void {
    // Nothing is kept of a payment beside its run.
  }
}

export interface MultisigPrepareExpectation {
  destination: string;
  amount: bigint | 'max';
  feeRate: BitcoinFeeRateBound;
  /** Refuses a higher fee, in satoshis. */
  maxFee?: bigint;
  /** The indexes the change may take: the unused chain 1 addresses the wallet's view lists. */
  changeIndexes: number[];
}

/**
 * Checks a payment wallet-api prepared for `wallet` before any key signs it, and returns what it spends and pays. Refuses
 * with `prepare-mismatch`, or a code of `describeMultisigPsbt`, unless all of this holds:
 * - the outputs are the recipient with the requested amount and at most one change, or for `max` the recipient alone;
 * - the change is the wallet's own at the chain 1 index its derivation names, and that index is one of `changeIndexes`; the
 *   recipient is not named as change, because a device shows no screen for its own change;
 * - every input is the wallet's own at the chain and index its derivation names, with the amount its previous transaction
 *   proves, asks for no sighash type but ALL, and is the one wallet-api reported;
 * - the fee is the sum of the inputs less the outputs, the one wallet-api named, and fits the rate: the requested one, or at
 *   most the `fees()` rate of the chosen class, for the size estimated here ({@link estimateMultisigVsize}) with the
 *   tolerance of `verifyBitcoinPrepare`. Without a change output it may be higher by what a change of less than 330 sat
 *   would have held and its output would have cost;
 * - the transaction id is the prepared one;
 * - whatever else wallet-api names of the payment says the same (`changeAddress`, null without a change; `change`, `amount`).
 */
export function verifyMultisigPrepare(
  wallet: MultisigWallet,
  prepare: WalletUltraPrepare,
  expected: MultisigPrepareExpectation,
): MultisigPsbtSummary {
  const { network } = wallet;
  const fail = (message: string): never => {
    throw new WalletError('prepare-mismatch', message);
  };
  const scriptOf = (address: string) => bytesToHex(bitcoinOutputScript(address, network));
  const destination = scriptOf(expected.destination);
  if (scriptOf(prepare.destination) !== destination) fail('The prepared destination is not the requested one');

  const summary = describeMultisigPsbt(wallet, prepare.psbt);
  if (typeof prepare.txid !== 'string' || bitcoinPsbtTxid(prepare.psbt) !== prepare.txid.toLowerCase()) {
    throw new WalletError('txid-mismatch', 'The prepared PSBT is not the transaction wallet-api reported');
  }

  if (summary.inputs.length !== prepare.inputs.length) fail('The PSBT inputs differ from the reported inputs');
  summary.inputs.forEach((input, i) => {
    const reported = prepare.inputs[i];
    if (input.txid !== reported.txid.toLowerCase() || input.vout !== reported.vout) {
      fail(`Input ${i} is not the reported outpoint`);
    }
    if (input.amount !== toSats(reported.value, `input ${i} value`)) fail(`Input ${i} has another value`);
    if (input.script !== scriptOf(reported.address)) fail(`Input ${i} spends another address than reported`);
  });

  if (summary.outputs.length !== prepare.outputs.length) fail('The PSBT outputs differ from the reported outputs');
  const paid = { destination: 0n, change: 0n };
  const count = { destination: 0, change: 0 };
  summary.outputs.forEach((output, i) => {
    const { kind, address, value } = prepare.outputs[i];
    if (output.script !== scriptOf(address)) fail(`Output ${i} pays another address than reported`);
    if (output.amount !== toSats(value, `output ${i} value`)) fail(`Output ${i} has another value`);
    const { script, change, changeIndex } = output;
    // The recipient first: it must not be the wallet's change, and the change must be an unused address the view lists.
    if (kind === 'destination' && script === destination) {
      if (change) fail('The destination is a change address of this wallet');
    } else if (kind !== 'change' || !change || !expected.changeIndexes.includes(changeIndex as number)) {
      fail(`Output ${i} is neither the destination nor an unused change address of this wallet`);
    }
    count[kind]++;
    paid[kind] += output.amount;
  });
  if (count.destination !== 1) fail('The PSBT must pay the destination exactly once');
  if (count.change > 1) fail('The PSBT has more than one change output');
  if (paid.destination !== toSats(prepare.amount, 'amount')) fail('The amount differs from the reported one');
  if (expected.amount === 'max') {
    if (count.change > 0) fail('A max payment must not have change');
  } else if (paid.destination !== expected.amount) fail('The amount differs from the requested one');
  // A change address without the wallet's derivation is none; a payment to one would be the recipient's.
  if (expected.changeIndexes.some((index) => isChangeOf(wallet, destination, index))) {
    fail('The destination is a change address of this wallet');
  }
  if (paid.change !== toSats(prepare.change, 'change', true)) fail('The change differs from the reported one');
  const change = summary.outputs.find((_, i) => prepare.outputs[i].kind === 'change');
  if ((change?.address ?? null) !== prepare.changeAddress) fail('The change address differs from the reported one');
  if (summary.fee !== toSats(prepare.fee, 'fee', true)) fail('The fee differs from the reported one');

  checkFee(summary, prepare, expected, count.change > 0, fail);
  return summary;
}

/** Whether `destination` is the change address of `wallet` at `index`; derived only for a P2WSH script. */
function isChangeOf(wallet: MultisigWallet, destination: string, index: number): boolean {
  return destination.startsWith('0020') && bytesToHex(wallet.address(1, index).script) === destination;
}

/** The fee limits of `verifyBitcoinPrepare` for the size of a multisig payment. */
function checkFee(
  { inputs, outputs, fee }: MultisigPsbtSummary,
  prepare: WalletUltraPrepare,
  { amount, feeRate: bound, maxFee }: MultisigPrepareExpectation,
  hasChange: boolean,
  fail: (message: string) => never,
): void {
  const rate = prepare.feeRate;
  const steps = bitcoinFeeRateSteps(rate);
  const boundSteps = bitcoinFeeRateSteps(bound.satPerVb);
  if (steps === undefined || boundSteps === undefined) return fail(`Invalid reported fee rate: ${String(rate)}`);
  if (bound.exact ? steps !== boundSteps : steps > boundSteps) {
    fail(`The fee rate of ${rate} sat/vB is not the requested ${bound.satPerVb} sat/vB`);
  }
  const vsize = estimateMultisigVsize({ inputs, outputs });
  const reported = prepare.vsize;
  if (
    !Number.isSafeInteger(reported) ||
    reported < vsize.min - FEE_VSIZE_TOLERANCE ||
    reported > vsize.max + FEE_VSIZE_TOLERANCE
  ) {
    fail(`The reported vsize of ${String(reported)} vB does not fit the PSBT (${vsize.min}..${vsize.max} vB)`);
  }
  const at = (vbytes: number, round: (value: number) => number) =>
    BigInt(round((steps * vbytes) / FEE_RATE_STEPS_PER_SAT));
  // Both sides of the reported size, and never more than the largest size estimated here.
  const highest = Math.min(vsize.max, reported + FEE_VSIZE_TOLERANCE);
  const lowest = Math.max(vsize.min, reported) - FEE_VSIZE_TOLERANCE;
  // Change that would have been dust went into the fee: the change-less payment covers the fee of one with change, too.
  const dropped = !hasChange && amount !== 'max';
  const allowed = dropped ? at(highest + CHANGE_VSIZE, Math.ceil) + DUST_LIMIT - 1n : at(highest, Math.ceil);
  if (fee > allowed) fail(`The fee of ${fee} sat exceeds ${allowed} sat at ${rate} sat/vB`);
  const needed = at(lowest, Math.floor);
  if (fee < needed) fail(`The fee of ${fee} sat is below ${needed} sat at ${rate} sat/vB`);
  if (maxFee !== undefined && fee > maxFee) fail(`The fee of ${fee} sat exceeds the limit of ${maxFee} sat`);
}

/**
 * vsize of the signed transaction of a payment whose inputs are all of a 2-of-3 multisig wallet: 41 bytes per input plus
 * its witness of an empty item, two signatures and the 105-byte witness script. `max` with 72-byte signatures, `min` with
 * 71-byte ones.
 */
export function estimateMultisigVsize(summary: Pick<MultisigPsbtSummary, 'inputs' | 'outputs'>): BitcoinVsizeEstimate {
  const inputs = summary.inputs.length;
  const outputBytes = summary.outputs.reduce((sum, { script }) => {
    const length = script.length / 2;
    return sum + 8 + varIntSize(length) + length;
  }, 0);
  const baseBytes = 4 + varIntSize(inputs) + 41 * inputs + varIntSize(summary.outputs.length) + outputBytes + 4;
  // Marker and flag, and per input: item count, the empty item, each signature and the script with their lengths.
  const witness = (signature: number) => 2 + inputs * (1 + 1 + MULTISIG_THRESHOLD * (1 + signature) + 1 + 105);
  return {
    min: Math.ceil((baseBytes * 4 + witness(71)) / 4),
    max: Math.ceil((baseBytes * 4 + witness(72)) / 4),
  };
}
