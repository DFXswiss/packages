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
  loadShrincs,
  secp521r1SecretKeyFromScalar,
  WAYSTONE_TRIPLE_KEY_TYPE,
  waystoneTripleOutput,
  waystoneTriplePublicKey,
  type P2mrLeaf,
  type Shrincs,
  type WaystoneTripleSecretKeys,
} from '@dfx.swiss/waystone';
import type { ConfirmableBitcoinPayment } from '../session/bitcoin-send';
import { isWalletEnv, type WalletEnv } from '../config/environment';
import { withWaystoneTripleSecrets, type KeyRing } from '../derivation/keyring';
import { WAYSTONE_TRIPLE_V2 } from '../derivation/waystone-triple-key';
import { bytesToHex, wipeBytes } from '../util/bytes';
import type { WalletError } from '../util/errors';
import {
  call,
  checkAmount,
  checkPrepare,
  destinationScript,
  liveError,
  rawTxid,
  signChecked,
  submitPayment,
  WAYSTONE_RULES_VERSION,
} from './live-core';
import type { WaystoneLiveAccount, WaystoneLiveErrorCode, WaystoneLiveSendRequest } from './live-wallet';
import { isWaystoneOffered } from './availability';

/**
 * The wallet's stable Waystone identity on the shared test network. The standard is defined by waystone.info alone
 * (https://waystone.info/standard/); `@dfx.swiss/waystone` applies it. The wallet uses one key only, the type that needs
 * the signatures of secp256k1, secp521r1 and SHRINCS (`WAYSTONE_TRIPLE_KEY_TYPE`), and one address of a single leaf.
 * There is no other key type, no option for one and no fallback to an earlier one, whatever wallet-api holds for the
 * account. The rules are drafts, not active on Bitcoin; the coins have no value.
 *
 * - The keys come from the unlocked wallet's seed (`WAYSTONE_TRIPLE_V2`, three independent HKDF outputs), so the address
 *   is the same after a lock and unlock, a reload and a recovery of the same wallet. No key of a real chain is used.
 *   They are the keys of the test network before this one. The drafts encode them in another way, so the address of a
 *   wallet changed once; coins of the address before belong to the ended chain.
 * - SHRINCS is the pinned implementation embedded in `@dfx.swiss/waystone` as WebAssembly (no network). It signs
 *   statelessly only: a counter of the stateful form must never be used twice, which a wallet on several devices cannot
 *   guarantee. Loading it is asynchronous, hence `open()`; key generation and signing are synchronous after that, and
 *   every secret (the three keys, the SHRINCS seed and secret key) exists only during one synchronous call and is wiped
 *   right after.
 * - The object keeps only the public key, the address, the loaded SHRINCS module and the unlocked `KeyRing` it was
 *   given. When the ring is wiped (lock) or the object disposed, every call fails with `waystone-triple-locked`.
 * - DEV, STG and PRD, each only when the app names it in `regtestEnvs`: any other environment, and one the app does not
 *   name, is refused before anything is derived (`waystone-triple-unavailable`); wallet-api's switch `waystoneRegtest`
 *   must be on. No other regtest path opens on PRD through it.
 * - A wallet-api whose answers do not name `WAYSTONE_RULES_VERSION` has no Waystone for this wallet: every call fails with
 *   `waystone-node-unavailable`, and nothing is registered, signed or submitted there (`address()` reads the account
 *   first, which changes nothing). A payment fails with the same code while the account names its node as anything but
 *   `ok`, before the user is asked.
 * - A payment: wallet-api prepares it; the device checks it (only own listed coins, at most 8 inputs, exactly the
 *   destination and the own change, own leaf, key type and hash type, a fee of at most
 *   max(1000 sats, 2 sat/vB of the exact signed size)); the user confirms the payment the device computed
 *   (`confirmPayment`, a refusal signs nothing); then all three signatures of every input are made, the device checks
 *   every witness by the rules of the drafts and that the txid is unchanged, and submits with the confirmation. From
 *   then on it is sent only when wallet-api answers that exactly the confirmed txid is queued, and not sent only when
 *   wallet-api clearly refuses it; every other outcome is open (`waystone-live-submit-unknown`).
 *
 * It needs no key of the secrets slot: a PRF session and a password session open the same `KeyRing` and use it alike;
 * the gate is the app's confirmation (passkey, or the password of an e-mail account).
 */

/** The version of the key derivation; the app may show it and must not branch on anything but equality. */
export const WAYSTONE_TRIPLE_VERSION = WAYSTONE_TRIPLE_V2.version;
/**
 * The environments the identity runs in, each only when the app names it in `regtestEnvs` as well. A fixed safety rule,
 * no feature switch, and a rule of this class alone: `isRegtestAllowed` still refuses the package's other regtest paths
 * on PRD.
 */
export const WAYSTONE_TRIPLE_ENVS: readonly WalletEnv[] = Object.freeze(['dev', 'stg', 'prd'] as const);
/** The confirmation target of a payment, as the established payment confirmation names the chain. */
export const WAYSTONE_TRIPLE_CONFIRMATION_BLOCKCHAIN = 'BitcoinRegtest' as const;
export { WAYSTONE_TRIPLE_MAX_FEE_RATE_SAT_VB, waystoneTripleSignedVsize } from './live-core';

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
  | 'waystone-triple-confirmation-rejected';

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
 * The gate of every payment: `WalletApiAuth.transactionConfirmation` (passkey) or
 * `emailPasswordConfirmer` (e-mail account); `undefined` only while `transactionPasskeyConfirmation` is off.
 */
export type WaystoneTripleConfirmer = (payment: WaystoneTriplePayment) => Promise<WalletSubmitConfirmation | undefined>;

export interface WaystoneTripleWalletOptions {
  api: WaystoneTripleApi;
  /** The unlocked key ring of the wallet; the identity follows its seed. */
  keys: KeyRing;
  /** Environment of the app build; one of `WAYSTONE_TRIPLE_ENVS`. */
  env: WalletEnv;
  /** The environments the app opens Waystone in, PRD included; without `env` in it the identity is refused. */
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

/**
 * Whether the identity may open in `env`: an environment of `WAYSTONE_TRIPLE_ENVS` the app names itself. Its own check
 * and not `isRegtestAllowed`, which refuses PRD whatever the app says and stays the gate of the other regtest paths of
 * this package (Bitcoin, Spark, chain clients, `WaystoneLiveWallet`, `WaystoneRegtestExperiment`). This identity derives
 * keys of the test network only, so opening it on PRD puts no key of a real chain on regtest.
 */
function isTripleAllowed(env: unknown, regtestEnvs: readonly WalletEnv[] | undefined): boolean {
  return (
    isWalletEnv(env) && WAYSTONE_TRIPLE_ENVS.includes(env) && Array.isArray(regtestEnvs) && regtestEnvs.includes(env)
  );
}

/** Refuses before anything is derived. */
function checkOptions(options: WaystoneTripleWalletOptions): void {
  if (!isTripleAllowed(options?.env, options?.regtestEnvs)) throw tripleError('waystone-triple-unavailable');
  if (!isWaystoneOffered(options.config)) throw tripleError('waystone-feature-disabled');
  // No other key type, not even through an untyped option.
  const keyType = (options as { keyType?: unknown }).keyType;
  if (keyType !== undefined && keyType !== WAYSTONE_TRIPLE_KEY_TYPE) throw tripleError('waystone-triple-key-type');
  if (!options.api || typeof options.confirmPayment !== 'function') throw tripleError('waystone-request-failed');
  if (!options.keys || options.keys.wiped) throw tripleError('waystone-triple-locked');
}

/**
 * The secret keys of the wallet in the encodings of the drafts, and the SHRINCS public key, for one synchronous `use`;
 * every secret is wiped afterwards, also when `use` throws.
 */
function withTripleKeys<T>(
  keys: KeyRing,
  shrincs: Shrincs,
  use: (secretKeys: WaystoneTripleSecretKeys, shrincsPublicKey: Uint8Array) => T,
): T {
  return withWaystoneTripleSecrets(keys, (secrets) => {
    const { secretKey: shrincsSecretKey, publicKey } = shrincs.keygen(secrets.shrincsSeed);
    const secp521r1SecretKey = secp521r1SecretKeyFromScalar(secrets.secp521r1SecretKey);
    try {
      return use({ secp256k1SecretKey: secrets.secp256k1SecretKey, secp521r1SecretKey, shrincsSecretKey }, publicKey);
    } finally {
      wipeBytes(secp521r1SecretKey, shrincsSecretKey);
    }
  });
}

export class WaystoneTripleWallet {
  readonly version = WAYSTONE_TRIPLE_VERSION;
  readonly keyType: WaystoneTripleKeyType = WAYSTONE_TRIPLE_KEY_TYPE;
  /** The wallet's regtest P2MR address on the shared test network (`bcrt1z...`). */
  readonly ownAddress: string;
  private readonly publicKey: Uint8Array;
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
   * (`waystone-triple-shrincs-unavailable`), then derives the public key. `waystone-triple-locked` when the ring was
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
    const publicKey = withTripleKeys(options.keys, shrincs, waystoneTriplePublicKey);
    return new WaystoneTripleWallet(options, shrincs, publicKey);
  }

  private constructor(options: WaystoneTripleWalletOptions, shrincs: Shrincs, publicKey: Uint8Array) {
    this.api = options.api;
    this.config = options.config;
    this.confirmPayment = options.confirmPayment;
    this.keys = options.keys;
    this.shrincs = shrincs;
    this.publicKey = publicKey;
    const output = waystoneTripleOutput(publicKey);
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
   * Registers the stable address (key type, public key, address; `stableAddress: true`) at wallet-api, once
   * the account it reads first shows that wallet-api follows the same rules (`waystone-node-unavailable` otherwise);
   * again after every unlock is fine. `waystone-live-address-mismatch` when wallet-api answers another address. A
   * refusal keeps wallet-api's error as `cause` (e.g. 409 `WaystoneStableAddressLocked` with its `retryAfter`).
   *
   * wallet-api alone decides the mode of its path (`mode` of the account, `isolated` or `shared`). The identity reads it
   * in no call and refuses none: its keys belong to a test network in both, and every payment gets the same checks.
   */
  async address(): Promise<WaystoneTripleAddress> {
    this.unlocked();
    const own = {
      address: this.ownAddress,
      scriptPubKey: bytesToHex(this.scriptPubKey),
      keyType: this.keyType,
    };
    await call(() => this.api.waystoneLiveAccount());
    this.unlocked();
    const answer = await call(() =>
      this.api.waystoneLiveAddress({
        rulesVersion: WAYSTONE_RULES_VERSION,
        keyType: own.keyType,
        publicKey: bytesToHex(this.publicKey),
        address: own.address,
        stableAddress: true,
      }),
    );
    if (answer.address !== own.address || answer.scriptPubKey !== own.scriptPubKey || answer.keyType !== own.keyType) {
      throw tripleError('waystone-live-address-mismatch');
    }
    this.registered = true;
    return { ...own, welcomeGrant: answer.welcomeGrant ?? null };
  }

  /**
   * wallet-api's account answer, unchanged, also its `mode`; `waystone-live-address-mismatch` when it lists another
   * address or type.
   */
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
    const prepared = await call(() =>
      this.api.waystoneLivePrepare({ rulesVersion: WAYSTONE_RULES_VERSION, destination, amountSats }),
    );
    const account = await call(() => this.api.waystoneLiveAccount());
    this.unlocked();

    const own = { address: this.ownAddress, scriptPubKey: this.scriptPubKey, leaf: this.leaf };
    const checked = checkPrepare(own, prepared, account, destinationHex, amountSats);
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
    const signedTx = withTripleKeys(keys, this.shrincs, (secretKeys) =>
      signChecked(checked, this.leaf, secretKeys, this.shrincs),
    );
    let submitted: WalletWaystoneLiveSubmit;
    try {
      submitted = await submitPayment(txid, () =>
        this.api.waystoneLiveSubmit({
          prepareId: prepared.prepareId,
          signedTx,
          ...(confirmation ? { confirmation } : {}),
        }),
      );
    } catch (error) {
      const { code, cause } = error as WalletError;
      // Only a clear refusal: the same codes on an answer that leaves the outcome open stay an open outcome.
      if (code === 'waystone-request-failed' && CONFIRMATION_REFUSALS.has((cause as { code: string }).code)) {
        throw tripleError('waystone-triple-confirmation-rejected', cause);
      }
      throw error;
    }
    return { ...submitted, confirmedTxid: txid };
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
