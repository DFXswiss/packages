import {
  isWalletFeatureEnabled,
  type WalletConfig,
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
  p2mrAddress,
  p2mrScriptPubKey,
  p2mrTree,
  p521DemoPublicKey,
  WAYSTONE_DEMO_KEY_TYPES,
  waystoneDemoLeaves,
  type P2mrLeaf,
} from '@dfx.swiss/waystone';
import { isRegtestAllowed, isWalletEnv, type WalletEnv } from '../config/environment';
import { withWaystoneSharedKey, type KeyRing } from '../derivation/keyring';
import { WAYSTONE_SHARED_V1 } from '../derivation/waystone-shared-key';
import { bytesToHex } from '../util/bytes';
import type { WalletError } from '../util/errors';
import { call, checkAmount, checkPrepare, destinationScript, liveError, rawTxid, signChecked } from './live-core';
import type {
  WaystoneLiveAccount,
  WaystoneLiveAddress,
  WaystoneLiveErrorCode,
  WaystoneLiveSendRequest,
} from './live-wallet';

/**
 * The wallet's own, stable Waystone test identity on the shared DEV test network (wallet-api's regtest node behind
 * waystone.info; wallet-api switch `waystoneRegtest`). Beside the ephemeral `WaystoneLiveWallet`, which stays as it is.
 *
 * - One identity per wallet: one key type (`secp521r1`), one P2MR address (leaf 0 the demo leaf, leaf 1 the same after
 *   a CSV of 144). Its key is derived from the unlocked wallet's seed (`WAYSTONE_SHARED_V1`), so the address is the
 *   same after a lock and unlock, a reload and a recovery of the same wallet, and differs from wallet to wallet. It is
 *   no key of a real chain, and no real spending key is used for it.
 * - No key material leaves the package and nothing is stored: the object keeps only the public key, the address and
 *   the unlocked `KeyRing` it was given. The secret key exists only while a payment is signed, synchronously, and is
 *   wiped right after (`withWaystoneSharedKey`). When the ring is wiped (the lock of the wallet) or the object is
 *   disposed, every call fails with `waystone-shared-locked`.
 * - DEV only: any other environment, also STG, LOC and PRD, is refused before anything is derived
 *   (`waystone-shared-unavailable`), and so is an environment where regtest is not allowed (never PRD). The switch
 *   `waystoneRegtest` of wallet-api must be on (`waystone-feature-disabled`).
 * - A payment is checked as in the ephemeral mode (only own listed coins, exactly the destination and the own change,
 *   a fee of at most 1000 sats, own leaf, own key version, SIGHASH_ALL), then confirmed by the user through the app's
 *   `confirmPayment` gate (a rejection signs nothing), then signed, every witness checked on the device, and submitted.
 * - There is no faucet call: wallet-api funds a new account once at the first registration of its address.
 *
 * It needs no key of the seed's secrets slot: a PRF session and a password session open the same `KeyRing` and use it
 * alike, and the gate is the app's confirmation of the session (passkey, or the password of an e-mail account).
 */

/** The version of the stable identity; the app may show it and must not branch on anything but equality. */
export const WAYSTONE_SHARED_VERSION = WAYSTONE_SHARED_V1.version;
/** The environments the stable identity runs in. A fixed safety rule, no feature switch. */
export const WAYSTONE_SHARED_ENVS: readonly WalletEnv[] = Object.freeze(['dev'] as const);
/** The one key type of the stable identity. */
export const WAYSTONE_SHARED_KEY_TYPE = WAYSTONE_SHARED_V1.keyType;

export type WaystoneSharedKeyType = typeof WAYSTONE_SHARED_KEY_TYPE;

/** Every `WalletError.code` of `WaystoneSharedWallet`. */
export type WaystoneSharedErrorCode =
  | Exclude<WaystoneLiveErrorCode, 'waystone-faucet-limited' | 'waystone-live-disposed'>
  | 'waystone-shared-unavailable'
  | 'waystone-shared-key-type'
  | 'waystone-shared-locked'
  | 'waystone-shared-confirmation-refused'
  /** wallet-api answered the submit with another txid than the confirmed one; the payment may still be queued. */
  | 'waystone-shared-txid-mismatch';

/** The routes of wallet-api the stable identity uses (`WalletApi` of `@dfx.swiss/core` has them); no faucet. */
export interface WaystoneSharedApi {
  waystoneLiveAddress(request: WalletWaystoneLiveAddressRequest): Promise<WalletWaystoneLiveAddress>;
  waystoneLiveAccount(): Promise<WalletWaystoneLiveAccount>;
  waystoneLivePrepare(request: WalletWaystoneLivePrepareRequest): Promise<WalletWaystoneLivePrepare>;
  waystoneLiveSubmit(request: WalletWaystoneLiveSubmitRequest): Promise<WalletWaystoneLiveSubmit>;
}

/** What the user confirms, computed by the device from the transaction it checked (not wallet-api's word). */
export interface WaystoneSharedPayment {
  version: typeof WAYSTONE_SHARED_VERSION;
  prepareId: string;
  /** Lower-case hex txid of the transaction this device is about to sign. */
  txid: string;
  /** The own address the coins come from. */
  from: string;
  destination: string;
  amountSats: number;
  feeSats: number;
  changeSats: number;
}

/**
 * The confirmation of one payment, after the device checked it and before anything is signed: the app's passkey
 * confirmation of the session (for an e-mail account its password). It resolves to confirm; a rejection stops the
 * payment (`waystone-shared-confirmation-refused`, the rejection as `cause`) and nothing is signed.
 */
export type WaystoneSharedConfirmer = (payment: WaystoneSharedPayment) => Promise<void>;

export interface WaystoneSharedWalletOptions {
  api: WaystoneSharedApi;
  /** The unlocked key ring of the wallet (the ring of its own seed); the identity follows its seed. */
  keys: KeyRing;
  /** Environment of the app build; only `dev` (`WAYSTONE_SHARED_ENVS`). */
  env: WalletEnv;
  /** As for every regtest path; PRD is refused whatever it says. */
  regtestEnvs?: readonly WalletEnv[];
  /** `GET /v1/wallet/config` as the caller loaded it; the identity runs only while `features.waystoneRegtest` is true. */
  config: WalletConfig | undefined;
  /** The gate of every payment. Required. */
  confirmPayment: WaystoneSharedConfirmer;
  /** Only `secp521r1` (the default). */
  keyType?: WaystoneSharedKeyType;
}

/**
 * `address()`: the registered stable address and the account's welcome grant (`null` without one, also from a wallet-api
 * that does not answer it). The grant is wallet-api's word, shown only; nothing here claims or checks it.
 */
export interface WaystoneSharedAddress extends WaystoneLiveAddress {
  welcomeGrant: WalletWaystoneWelcomeGrant | null;
}

/** `send()`: the queued payment and the txid the user confirmed. */
export interface WaystoneSharedSendResult extends WalletWaystoneLiveSubmit {
  confirmedTxid: string;
}

function sharedError(code: WaystoneSharedErrorCode, cause?: unknown): WalletError {
  return liveError(code, cause);
}

export class WaystoneSharedWallet {
  readonly version = WAYSTONE_SHARED_VERSION;
  readonly keyType: WaystoneSharedKeyType = WAYSTONE_SHARED_KEY_TYPE;
  /** The wallet's regtest P2MR address on the shared DEV network. */
  readonly ownAddress: string;
  private readonly flag = WAYSTONE_DEMO_KEY_TYPES[WAYSTONE_SHARED_KEY_TYPE].flag;
  private readonly publicKey: Uint8Array;
  private readonly scriptPubKey: Uint8Array;
  private readonly leaf: P2mrLeaf;
  private keys?: KeyRing;
  private registered = false;

  /**
   * Refuses before it derives anything: `waystone-shared-unavailable` outside DEV (or where regtest is not allowed),
   * `waystone-feature-disabled` while the switch is off, `waystone-shared-key-type` for another key type,
   * `waystone-shared-locked` for a wiped ring, `waystone-request-failed` without an api or a `confirmPayment` gate.
   */
  constructor(private readonly options: WaystoneSharedWalletOptions) {
    const env = options?.env;
    if (!isWalletEnv(env) || !WAYSTONE_SHARED_ENVS.includes(env) || !isRegtestAllowed(env, options.regtestEnvs)) {
      throw sharedError('waystone-shared-unavailable');
    }
    if (!isWalletFeatureEnabled(options.config, 'waystoneRegtest')) throw sharedError('waystone-feature-disabled');
    if ((options.keyType ?? WAYSTONE_SHARED_KEY_TYPE) !== WAYSTONE_SHARED_KEY_TYPE) {
      throw sharedError('waystone-shared-key-type');
    }
    if (!options.api || typeof options.confirmPayment !== 'function') throw sharedError('waystone-request-failed');
    if (!options.keys || options.keys.wiped) throw sharedError('waystone-shared-locked');
    this.keys = options.keys;
    this.publicKey = withWaystoneSharedKey(options.keys, (secretKey) => p521DemoPublicKey(secretKey));
    const tree = p2mrTree(waystoneDemoLeaves(WAYSTONE_SHARED_KEY_TYPE, this.publicKey));
    this.leaf = tree.leaves[0];
    this.scriptPubKey = p2mrScriptPubKey(tree.merkleRoot);
    this.ownAddress = p2mrAddress(tree.merkleRoot, 'regtest');
  }

  /** True once the wallet's ring was wiped (locked) or the object disposed. */
  get locked(): boolean {
    return !this.keys || this.keys.wiped;
  }

  /** Drops the reference to the ring; every later call fails with `waystone-shared-locked`. The ring itself stays. */
  dispose(): void {
    this.keys = undefined;
  }

  private unlocked(): KeyRing {
    if (this.locked) {
      this.keys = undefined;
      throw sharedError('waystone-shared-locked');
    }
    return this.keys as KeyRing;
  }

  /**
   * Registers the stable address (key type, public key, address) at wallet-api; again after every unlock is fine.
   * wallet-api funds a new account once at its first registration. `waystone-live-address-mismatch` when wallet-api
   * computes or answers another address.
   */
  async address(): Promise<WaystoneSharedAddress> {
    this.unlocked();
    const own: WaystoneLiveAddress = {
      address: this.ownAddress,
      scriptPubKey: bytesToHex(this.scriptPubKey),
      keyType: this.keyType,
    };
    const answer = await call(() =>
      this.options.api.waystoneLiveAddress({
        keyType: own.keyType,
        publicKey: bytesToHex(this.publicKey),
        address: own.address,
        // The only registration that sends it: the stable address of this wallet (wallet-api's welcome grant).
        stableAddress: true,
      }),
    );
    if (answer?.address !== own.address || answer.scriptPubKey !== own.scriptPubKey || answer.keyType !== own.keyType) {
      throw sharedError('waystone-live-address-mismatch');
    }
    this.registered = true;
    return { ...own, welcomeGrant: answer.welcomeGrant ?? null };
  }

  /** wallet-api's account answer, unchanged; `waystone-live-address-mismatch` when it lists another address. */
  async account(): Promise<WaystoneLiveAccount> {
    this.unlocked();
    const account = await call(() => this.options.api.waystoneLiveAccount());
    if (account.address !== null && account.address !== this.ownAddress) {
      throw sharedError('waystone-live-address-mismatch');
    }
    return account;
  }

  /**
   * Prepares, checks, has the user confirm (`confirmPayment`), signs, checks the witnesses and submits a payment from
   * the stable address. The address must be registered in this object first (`address()`).
   */
  async send(request: WaystoneLiveSendRequest): Promise<WaystoneSharedSendResult> {
    this.unlocked();
    if (!this.registered) throw sharedError('waystone-live-no-address');
    const { destination, amountSats } = request;
    const destinationHex = bytesToHex(destinationScript(destination));
    checkAmount(amountSats);
    const prepared = await call(() => this.options.api.waystoneLivePrepare({ destination, amountSats }));
    const account = await call(() => this.options.api.waystoneLiveAccount());
    this.unlocked();

    const own = { address: this.ownAddress, scriptPubKey: this.scriptPubKey, leaf: this.leaf, flag: this.flag };
    const checked = checkPrepare(own, prepared, account, destinationHex, amountSats);
    const txid = rawTxid(checked.tx);
    try {
      await this.options.confirmPayment({
        version: this.version,
        prepareId: prepared.prepareId,
        txid,
        from: this.ownAddress,
        destination,
        amountSats,
        feeSats: prepared.feeSats,
        changeSats: prepared.changeSats,
      });
    } catch (cause) {
      throw sharedError('waystone-shared-confirmation-refused', cause);
    }
    // The wallet may have been locked while the user confirmed.
    const keys = this.unlocked();
    const signedTx = withWaystoneSharedKey(keys, (secretKey) =>
      signChecked(checked, this.leaf, {
        keyType: WAYSTONE_SHARED_KEY_TYPE,
        secp256k1SecretKey: new Uint8Array(0),
        secp521r1SecretKey: secretKey,
      }),
    );
    const submitted = await call(() =>
      this.options.api.waystoneLiveSubmit({ prepareId: prepared.prepareId, signedTx }),
    );
    // wallet-api queued a transaction under another txid than the one confirmed: never shown as the confirmed payment.
    if (submitted?.txid !== txid) throw sharedError('waystone-shared-txid-mismatch');
    return { ...submitted, confirmedTxid: txid };
  }
}
