import {
  isWalletFeatureEnabled,
  type WalletConfig,
  type WalletSubmitConfirmation,
  type WalletWaystoneLiveAccount,
  type WalletWaystoneLiveAddress,
  type WalletWaystoneLiveAddressRequest,
  type WalletWaystoneLivePrepare,
  type WalletWaystoneLivePrepareRequest,
  type WalletWaystoneLiveSubmit,
  type WalletWaystoneLiveSubmitRequest,
  type WalletWaystoneWelcomeGrant,
} from '@dfx.swiss/core';
import {
  checkWaystoneTripleInput,
  loadShrincs,
  serializeRawTx,
  signWaystoneTripleInput,
  WAYSTONE_TRIPLE_FLAG,
  WAYSTONE_TRIPLE_KEY_TYPE,
  WAYSTONE_TRIPLE_MAX_INPUTS,
  WAYSTONE_TRIPLE_SIGNATURE_BYTES,
  waystoneTripleOutput,
  waystoneTriplePublicKeys,
  type P2mrLeaf,
  type RawTx,
  type Shrincs,
  type WaystoneTriplePublicKeys,
} from '@dfx.swiss/waystone';
import type { ConfirmableBitcoinPayment } from '../session/bitcoin-send';
import { isRegtestAllowed, isWalletEnv, type WalletEnv } from '../config/environment';
import { withWaystoneTripleSecrets, type KeyRing } from '../derivation/keyring';
import { WAYSTONE_TRIPLE_V2 } from '../derivation/waystone-triple-key';
import { bytesToHex, concatBytes, wipeBytes } from '../util/bytes';
import type { WalletError } from '../util/errors';
import {
  call,
  checkAmount,
  checkPrepare,
  destinationScript,
  liveError,
  rawTxid,
  WAYSTONE_LIVE_MAX_FEE_SATS,
  type CheckedPrepare,
  type PrepareLimits,
} from './live-core';
import type { WaystoneLiveAccount, WaystoneLiveErrorCode, WaystoneLiveSendRequest } from './live-wallet';
import { isWaystoneOffered } from './availability';

/**
 * The wallet's stable Waystone identity on the shared DEV network, DFX test network v2: one key type only,
 * secp256k1 + secp521r1 + SHRINCS (`@dfx.swiss/waystone`, flag 0xa7), one P2MR address of a single leaf. It replaces
 * `WaystoneSharedWallet` in the app; there is no other key type, no option for one and no fallback to the keys of
 * version 1, whatever wallet-api holds for the account (hard cut: coins of the version 1 address stay there).
 *
 * - The keys come from the unlocked wallet's seed (`WAYSTONE_TRIPLE_V2`, three independent HKDF outputs), so the address
 *   is the same after a lock and unlock, a reload and a recovery of the same wallet. No key of a real chain is used.
 * - SHRINCS is the pinned implementation embedded in `@dfx.swiss/waystone` as WebAssembly (no network). Loading it is
 *   asynchronous, hence `open()`; key generation and signing are synchronous after that, and every secret (the three
 *   keys, the SHRINCS seed and secret key) exists only during one synchronous call and is wiped right after.
 * - The object keeps only the public keys, the address, the loaded SHRINCS module and the unlocked `KeyRing` it was
 *   given. When the ring is wiped (lock) or the object disposed, every call fails with `waystone-triple-locked`.
 * - DEV only, as `WaystoneSharedWallet`: any other environment, and one where regtest is not allowed, is refused before
 *   anything is derived (`waystone-triple-unavailable`); wallet-api's switch `waystoneRegtest` must be on.
 * - A payment: wallet-api prepares it; the device checks it (only own listed coins, at most 8 inputs, exactly the
 *   destination and the own change, own leaf and key version 0xa7, SIGHASH_ALL, a fee of at most
 *   max(1000 sats, 2 sat/vB of the exact signed size)); the user confirms the payment the device computed
 *   (`confirmPayment`, a refusal signs nothing); then all three signatures of every input are made, the device checks
 *   every witness with the same verifier as the node and that the txid is unchanged, and submits with the confirmation.
 *
 * It needs no key of the secrets slot: a PRF session and a password session open the same `KeyRing` and use it alike;
 * the gate is the app's confirmation (passkey, or the password of an e-mail account).
 */

/** The version of the stable identity; the app may show it and must not branch on anything but equality. */
export const WAYSTONE_TRIPLE_VERSION = WAYSTONE_TRIPLE_V2.version;
/** The environments the identity runs in. A fixed safety rule, no feature switch. */
export const WAYSTONE_TRIPLE_ENVS: readonly WalletEnv[] = Object.freeze(['dev'] as const);
/** The confirmation target of a payment, as the established payment confirmation names the chain. */
export const WAYSTONE_TRIPLE_CONFIRMATION_BLOCKCHAIN = 'BitcoinRegtest' as const;
/**
 * The fee rate bound of the device's check, sat/vB of the exact signed size, with a floor of 1000 sats; wallet-api's
 * fee, the signed vsize at 1 sat/vB and at least 1000 sats, is within it.
 */
export const WAYSTONE_TRIPLE_MAX_FEE_RATE_SAT_VB = 2;

export type WaystoneTripleKeyType = typeof WAYSTONE_TRIPLE_KEY_TYPE;

/** Every `WalletError.code` of `WaystoneTripleWallet`. */
export type WaystoneTripleErrorCode =
  | Exclude<WaystoneLiveErrorCode, 'waystone-faucet-limited' | 'waystone-live-disposed'>
  | 'waystone-triple-unavailable'
  /** An option asked for a key type other than the triple. */
  | 'waystone-triple-key-type'
  | 'waystone-triple-locked'
  /** `open()` was aborted through its signal. */
  | 'waystone-triple-aborted'
  /** The embedded SHRINCS module could not be instantiated (the cause attached). */
  | 'waystone-triple-shrincs-unavailable'
  | 'waystone-triple-confirmation-refused'
  /** wallet-api refused the submit for its confirmation (403 `TransactionConfirmationRequired`, 400 `...Invalid`). */
  | 'waystone-triple-confirmation-rejected'
  /** wallet-api answered the submit with another txid than the confirmed one; the payment may still be queued. */
  | 'waystone-triple-txid-mismatch';

/** The routes of wallet-api the identity uses (`WalletApi` of `@dfx.swiss/core` has them); no faucet. */
export interface WaystoneTripleApi {
  waystoneLiveAddress(request: WalletWaystoneLiveAddressRequest): Promise<WalletWaystoneLiveAddress>;
  waystoneLiveAccount(): Promise<WalletWaystoneLiveAccount>;
  waystoneLivePrepare(request: WalletWaystoneLivePrepareRequest): Promise<WalletWaystoneLivePrepare>;
  waystoneLiveSubmit(request: WalletWaystoneLiveSubmitRequest): Promise<WalletWaystoneLiveSubmit>;
}

/** The payment the user confirms, computed by the device from the transaction it checked. */
export interface WaystoneTriplePayment extends ConfirmableBitcoinPayment {
  blockchain: typeof WAYSTONE_TRIPLE_CONFIRMATION_BLOCKCHAIN;
  prepareId: string;
  /** Lower-case hex txid of the transaction this device is about to sign. */
  txid: string;
  version: typeof WAYSTONE_TRIPLE_VERSION;
  /** The own address the coins come from. */
  from: string;
  destination: string;
  amountSats: number;
  feeSats: number;
  changeSats: number;
}

/**
 * The gate of every payment, as for `WaystoneSharedWallet`: `WalletApiAuth.transactionConfirmation` (passkey) or
 * `emailPasswordConfirmer` (e-mail account); `undefined` only while `transactionPasskeyConfirmation` is off.
 */
export type WaystoneTripleConfirmer = (payment: WaystoneTriplePayment) => Promise<WalletSubmitConfirmation | undefined>;

export interface WaystoneTripleWalletOptions {
  api: WaystoneTripleApi;
  /** The unlocked key ring of the wallet; the identity follows its seed. */
  keys: KeyRing;
  /** Environment of the app build; only `dev` (`WAYSTONE_TRIPLE_ENVS`). */
  env: WalletEnv;
  /** As for every regtest path; PRD is refused whatever it says. */
  regtestEnvs?: readonly WalletEnv[];
  /** `GET /v1/wallet/config` as the caller loaded it; the identity runs only while `features.waystoneRegtest` is true. */
  config: WalletConfig | undefined;
  /** The gate of every payment. Required. */
  confirmPayment: WaystoneTripleConfirmer;
}

export interface WaystoneTripleOpenOptions {
  /** Aborts `open()` (`waystone-triple-aborted`); nothing of a key stays behind. */
  signal?: AbortSignal;
}

/** `address()`: the registered address, its scriptPubKey, the key type and the account's welcome grant (wallet-api's word). */
export interface WaystoneTripleAddress {
  address: string;
  scriptPubKey: string;
  keyType: WaystoneTripleKeyType;
  welcomeGrant: WalletWaystoneWelcomeGrant | null;
}

/** `send()`: the queued payment and the txid the user confirmed. */
export interface WaystoneTripleSendResult extends WalletWaystoneLiveSubmit {
  confirmedTxid: string;
}

function tripleError(code: WaystoneTripleErrorCode, cause?: unknown): WalletError {
  return liveError(code, cause);
}

/** The serialized witness of one input: count, signature, script and control block with their lengths. */
const WITNESS_BYTES_PER_INPUT = 1 + 3 + WAYSTONE_TRIPLE_SIGNATURE_BYTES + 1 + 150 + 1 + 1;

/** The exact virtual size of `tx` once every input carries its triple witness. */
export function waystoneTripleSignedVsize(tx: RawTx): number {
  const base = serializeRawTx({ ...tx, inputs: tx.inputs.map((input) => ({ ...input, witness: [] })) }, false).length;
  const weight = base * 4 + 2 + tx.inputs.length * WITNESS_BYTES_PER_INPUT;
  return Math.ceil(weight / 4);
}

const TRIPLE_LIMITS: PrepareLimits = Object.freeze({
  maxInputs: WAYSTONE_TRIPLE_MAX_INPUTS,
  maxFeeSats: (tx: RawTx) =>
    BigInt(Math.max(WAYSTONE_LIVE_MAX_FEE_SATS, WAYSTONE_TRIPLE_MAX_FEE_RATE_SAT_VB * waystoneTripleSignedVsize(tx))),
});

/** wallet-api's refusals of a submit for its confirmation; it queues nothing then. */
const CONFIRMATION_REFUSALS: ReadonlySet<string> = new Set([
  'TransactionConfirmationRequired',
  'TransactionConfirmationInvalid',
]);

function isSubmitConfirmation(value: unknown): value is WalletSubmitConfirmation {
  const candidate = value as { challengeId?: unknown; response?: unknown; signature?: unknown } | null;
  if (typeof candidate !== 'object' || candidate === null) return false;
  if (typeof candidate.challengeId !== 'string' || candidate.challengeId.length === 0) return false;
  return (
    (typeof candidate.response === 'object' && candidate.response !== null) ||
    (typeof candidate.signature === 'string' && candidate.signature.length > 0)
  );
}

/** Refuses before anything is derived; the same checks as the constructor of `WaystoneSharedWallet`. */
function checkOptions(options: WaystoneTripleWalletOptions): void {
  const env = options?.env;
  if (!isWalletEnv(env) || !WAYSTONE_TRIPLE_ENVS.includes(env) || !isRegtestAllowed(env, options.regtestEnvs)) {
    throw tripleError('waystone-triple-unavailable');
  }
  if (!isWaystoneOffered(options.config)) throw tripleError('waystone-feature-disabled');
  // No other key type, not even through an untyped option.
  const keyType = (options as { keyType?: unknown }).keyType;
  if (keyType !== undefined && keyType !== WAYSTONE_TRIPLE_KEY_TYPE) throw tripleError('waystone-triple-key-type');
  if (!options.api || typeof options.confirmPayment !== 'function') throw tripleError('waystone-request-failed');
  if (!options.keys || options.keys.wiped) throw tripleError('waystone-triple-locked');
}

export class WaystoneTripleWallet {
  readonly version = WAYSTONE_TRIPLE_VERSION;
  readonly keyType: WaystoneTripleKeyType = WAYSTONE_TRIPLE_KEY_TYPE;
  /** The wallet's regtest P2MR address on the shared DEV network (`bcrt1z...`). */
  readonly ownAddress: string;
  private readonly publicKeys: WaystoneTriplePublicKeys;
  private readonly scriptPubKey: Uint8Array;
  private readonly leaf: P2mrLeaf;
  private readonly api: WaystoneTripleApi;
  private readonly config: WalletConfig | undefined;
  private readonly confirmPayment: WaystoneTripleConfirmer;
  private readonly shrincs: Shrincs;
  private keys?: KeyRing;
  private registered = false;

  /**
   * Opens the identity: refuses as the options say (`waystone-triple-unavailable`, `waystone-feature-disabled`,
   * `waystone-triple-key-type`, `waystone-request-failed`, `waystone-triple-locked`), loads the embedded SHRINCS module
   * (`waystone-triple-shrincs-unavailable`), then derives the public keys. `waystone-triple-locked` when the ring was
   * wiped meanwhile, `waystone-triple-aborted` when `signal` aborted; nothing is derived then.
   */
  static async open(
    options: WaystoneTripleWalletOptions,
    { signal }: WaystoneTripleOpenOptions = {},
  ): Promise<WaystoneTripleWallet> {
    checkOptions(options);
    if (signal?.aborted) throw tripleError('waystone-triple-aborted');
    let shrincs: Shrincs;
    try {
      shrincs = await loadShrincs();
    } catch (cause) {
      throw tripleError('waystone-triple-shrincs-unavailable', cause);
    }
    if (signal?.aborted) throw tripleError('waystone-triple-aborted');
    if (options.keys.wiped) throw tripleError('waystone-triple-locked');
    const publicKeys = withWaystoneTripleSecrets(options.keys, (secrets) => {
      const shrincsKeys = shrincs.keygen(secrets.shrincsSeed);
      wipeBytes(shrincsKeys.secretKey);
      return waystoneTriplePublicKeys(secrets, shrincsKeys.publicKey);
    });
    return new WaystoneTripleWallet(options, shrincs, publicKeys);
  }

  private constructor(options: WaystoneTripleWalletOptions, shrincs: Shrincs, publicKeys: WaystoneTriplePublicKeys) {
    this.api = options.api;
    this.config = options.config;
    this.confirmPayment = options.confirmPayment;
    this.keys = options.keys;
    this.shrincs = shrincs;
    this.publicKeys = publicKeys;
    const output = waystoneTripleOutput(publicKeys);
    this.leaf = output.leaf;
    this.scriptPubKey = output.scriptPubKey;
    this.ownAddress = output.address;
  }

  /** True once the wallet's ring was wiped (locked) or the object disposed. */
  get locked(): boolean {
    return !this.keys || this.keys.wiped;
  }

  /** Drops the reference to the ring; every later call fails with `waystone-triple-locked`. The ring itself stays. */
  dispose(): void {
    this.keys = undefined;
  }

  private unlocked(): KeyRing {
    if (this.locked) {
      this.keys = undefined;
      throw tripleError('waystone-triple-locked');
    }
    return this.keys as KeyRing;
  }

  /**
   * Registers the stable address (key type, the 146-byte public key, address; `stableAddress: true`) at wallet-api;
   * again after every unlock is fine. `waystone-live-address-mismatch` when wallet-api answers another address. A
   * refusal keeps wallet-api's error as `cause` (e.g. 409 `WaystoneStableAddressLocked` with its `retryAfter`).
   */
  async address(): Promise<WaystoneTripleAddress> {
    this.unlocked();
    const own = {
      address: this.ownAddress,
      scriptPubKey: bytesToHex(this.scriptPubKey),
      keyType: this.keyType,
    };
    const publicKey = concatBytes(this.publicKeys.secp256k1, this.publicKeys.secp521r1, this.publicKeys.shrincs);
    const answer = await call(() =>
      this.api.waystoneLiveAddress({
        keyType: own.keyType,
        publicKey: bytesToHex(publicKey),
        address: own.address,
        stableAddress: true,
      }),
    );
    if (answer?.address !== own.address || answer.scriptPubKey !== own.scriptPubKey || answer.keyType !== own.keyType) {
      throw tripleError('waystone-live-address-mismatch');
    }
    this.registered = true;
    return { ...own, welcomeGrant: answer.welcomeGrant ?? null };
  }

  /** wallet-api's account answer, unchanged; `waystone-live-address-mismatch` when it lists another address or type. */
  async account(): Promise<WaystoneLiveAccount> {
    this.unlocked();
    const account = await call(() => this.api.waystoneLiveAccount());
    if (account.address !== null && (account.address !== this.ownAddress || account.keyType !== this.keyType)) {
      throw tripleError('waystone-live-address-mismatch');
    }
    return account;
  }

  /**
   * Prepares, checks, has the user confirm (`confirmPayment`), signs, checks every witness and submits a payment from
   * the stable address. The address must be registered in this object first (`address()`).
   */
  async send(request: WaystoneLiveSendRequest): Promise<WaystoneTripleSendResult> {
    this.unlocked();
    if (!this.registered) throw tripleError('waystone-live-no-address');
    const { destination, amountSats } = request;
    const destinationHex = bytesToHex(destinationScript(destination));
    checkAmount(amountSats);
    const prepared = await call(() => this.api.waystoneLivePrepare({ destination, amountSats }));
    const account = await call(() => this.api.waystoneLiveAccount());
    this.unlocked();

    const own = {
      address: this.ownAddress,
      scriptPubKey: this.scriptPubKey,
      leaf: this.leaf,
      flag: WAYSTONE_TRIPLE_FLAG,
    };
    const checked = checkPrepare(own, prepared, account, destinationHex, amountSats, TRIPLE_LIMITS);
    const txid = rawTxid(checked.tx);
    const confirmation = await this.confirm({
      blockchain: WAYSTONE_TRIPLE_CONFIRMATION_BLOCKCHAIN,
      prepareId: prepared.prepareId,
      txid,
      version: this.version,
      from: this.ownAddress,
      destination,
      amountSats,
      feeSats: prepared.feeSats,
      changeSats: prepared.changeSats,
    });
    // The wallet may have been locked while the user confirmed.
    const keys = this.unlocked();
    const signedTx = this.sign(keys, checked, txid);
    let submitted: WalletWaystoneLiveSubmit;
    try {
      submitted = await call(() =>
        this.api.waystoneLiveSubmit({
          prepareId: prepared.prepareId,
          signedTx,
          ...(confirmation ? { confirmation } : {}),
        }),
      );
    } catch (error) {
      const code = ((error as WalletError).cause as { code?: unknown } | undefined)?.code;
      if (CONFIRMATION_REFUSALS.has(code as string)) {
        throw tripleError('waystone-triple-confirmation-rejected', (error as WalletError).cause);
      }
      throw error;
    }
    if (submitted?.txid !== txid) throw tripleError('waystone-triple-txid-mismatch');
    return { ...submitted, confirmedTxid: txid };
  }

  /**
   * Signs every input with the three keys of the seed (synchronously; the SHRINCS secret key and the other secrets are
   * wiped before it returns), checks every witness and the unchanged txid, and answers the signed transaction (hex).
   */
  private sign(keys: KeyRing, { tx, prevouts }: CheckedPrepare, txid: string): string {
    const { script, controlBlock } = this.leaf;
    withWaystoneTripleSecrets(keys, (secrets) => {
      const shrincsKeys = this.shrincs.keygen(secrets.shrincsSeed);
      try {
        tx.inputs.forEach((input, inputIndex) => {
          const signature = signWaystoneTripleInput({
            tx,
            inputIndex,
            prevouts,
            script,
            keys: { ...secrets, shrincsSecretKey: shrincsKeys.secretKey },
            shrincs: this.shrincs,
          });
          input.witness = [signature, script, controlBlock];
        });
      } finally {
        wipeBytes(shrincsKeys.secretKey);
      }
    });
    // The device's own check of every witness with the node's rules; a refusal means nothing is submitted.
    const valid = tx.inputs.every((_, index) => checkWaystoneTripleInput(tx, index, prevouts, this.shrincs).valid);
    if (!valid || rawTxid(tx) !== txid) throw tripleError('waystone-live-prepare-mismatch');
    return bytesToHex(serializeRawTx(tx));
  }

  /** The gate: the standard confirmation, or `undefined` only while the switch is off. Anything else signs nothing. */
  private async confirm(payment: WaystoneTriplePayment): Promise<WalletSubmitConfirmation | undefined> {
    let confirmation: WalletSubmitConfirmation | undefined;
    try {
      confirmation = await this.confirmPayment(payment);
    } catch (cause) {
      throw tripleError('waystone-triple-confirmation-refused', cause);
    }
    if (confirmation === undefined) {
      if (isWalletFeatureEnabled(this.config, 'transactionPasskeyConfirmation')) {
        throw tripleError('waystone-triple-confirmation-refused');
      }
      return undefined;
    }
    if (!isSubmitConfirmation(confirmation)) throw tripleError('waystone-triple-confirmation-refused');
    return confirmation;
  }
}
