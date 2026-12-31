import {
  type WalletConfig,
  type WalletWaystoneLiveAccount,
  type WalletWaystoneLiveAddress,
  type WalletWaystoneLiveAddressRequest,
  type WalletWaystoneLiveFaucet,
  type WalletWaystoneLiveFaucetEntry,
  type WalletWaystoneLivePayment,
  type WalletWaystoneLivePrepare,
  type WalletWaystoneLivePrepareRequest,
  type WalletWaystoneLiveSubmit,
  type WalletWaystoneLiveSubmitRequest,
  type WalletWaystoneLiveUtxo,
} from '@dfx.swiss/core';
import {
  loadShrincs,
  secp521r1SecretKey,
  SHRINCS_SEED_BYTES,
  WAYSTONE_TRIPLE_KEY_TYPE,
  waystoneTripleOutput,
  waystoneTriplePublicKey,
  type P2mrLeaf,
  type Shrincs,
  type WaystoneTripleKeyType,
  type WaystoneTripleSecretKeys,
} from '@dfx.swiss/waystone';
import { schnorr } from '@noble/curves/secp256k1';
import { randomBytes } from '@noble/hashes/utils';
import { isRegtestAllowed, type WalletEnv } from '../config/environment';
import { bytesToHex, wipeBytes } from '../util/bytes';
import type { WalletError } from '../util/errors';
import {
  call,
  checkAmount,
  checkPrepare,
  destinationScript,
  liveError as coreError,
  rawTxid,
  signChecked,
  submitPayment,
  WAYSTONE_RULES_VERSION,
} from './live-core';
import { isWaystoneOffered } from './availability';

/**
 * The live Waystone path of the passkey wallet with disposable keys (wallet-api switch `waystoneRegtest`): a P2MR address
 * of the key type `WAYSTONE_TRIPLE_KEY_TYPE` by the standard of https://waystone.info/standard/, funded by wallet-api's
 * faucet on its isolated regtest node and spent from the device. The rules are drafts, not active on Bitcoin; the coins
 * have no value.
 *
 * The keys come from the CSPRNG when the object is made, never from the wallet seed; they stay only in this object's
 * memory, are never stored or sent, and `dispose()` zeroes them. The device talks only to wallet-api (`WalletApi`), and
 * only to one whose answers name `WAYSTONE_RULES_VERSION` (`waystone-node-unavailable` otherwise). Before it signs a
 * prepared payment it checks it as `WaystoneTripleWallet` does; otherwise it signs nothing (`waystone-live-prepare-mismatch`). It
 * then checks its own witnesses and submits. It needs no key of the wallet, so a password session and a PRF session use
 * it alike.
 */

/** The one key type of the live path. */
export type WaystoneLiveKeyType = WaystoneTripleKeyType;
/** `account()`: wallet-api's account answer, unchanged (amounts are numbers in sats). */
export type WaystoneLiveAccount = WalletWaystoneLiveAccount;
export type WaystoneLiveUtxo = WalletWaystoneLiveUtxo;
export type WaystoneLiveFaucetEntry = WalletWaystoneLiveFaucetEntry;
export type WaystoneLivePayment = WalletWaystoneLivePayment;
/** `address()`: the registered address, its scriptPubKey (hex) and key type. */
export interface WaystoneLiveAddress {
  address: string;
  scriptPubKey: string;
  keyType: WaystoneLiveKeyType;
}
/** `faucet()`: the queued faucet request. */
export type WaystoneLiveFaucet = WalletWaystoneLiveFaucet;
/** `send()`: the queued payment. */
export type WaystoneLiveSendResult = WalletWaystoneLiveSubmit;

/** Every `WalletError.code` of `WaystoneLiveWallet`. */
export type WaystoneLiveErrorCode =
  | 'waystone-feature-disabled'
  | 'waystone-regtest-unavailable'
  /**
   * wallet-api's node does not answer (also when only the account says so at a payment, which signs nothing then), or
   * wallet-api does not name `WAYSTONE_RULES_VERSION`: Waystone is not available.
   */
  | 'waystone-node-unavailable'
  | 'waystone-faucet-limited'
  | 'waystone-live-address-mismatch'
  | 'waystone-live-no-address'
  | 'waystone-live-destination-invalid'
  | 'waystone-live-amount-invalid'
  | 'waystone-live-insufficient-funds'
  | 'waystone-live-utxo-locked'
  | 'waystone-live-prepare-expired'
  | 'waystone-live-submit-refused'
  /**
   * The payment was handed over and its outcome is open: it may be queued, and for 409 `WaystonePrepareUsed` (the cause)
   * a payment of the same prepare is. Check the payments of the account before paying again.
   */
  | 'waystone-live-submit-unknown'
  | 'waystone-live-prepare-mismatch'
  | 'waystone-live-disposed'
  | 'waystone-request-failed';

/** The live routes of wallet-api (`WalletApi` of `@dfx.swiss/core` has them). */
export interface WaystoneLiveApi {
  waystoneLiveAddress(request: WalletWaystoneLiveAddressRequest): Promise<WalletWaystoneLiveAddress>;
  waystoneLiveFaucet(): Promise<WalletWaystoneLiveFaucet>;
  waystoneLiveAccount(): Promise<WalletWaystoneLiveAccount>;
  waystoneLivePrepare(request: WalletWaystoneLivePrepareRequest): Promise<WalletWaystoneLivePrepare>;
  waystoneLiveSubmit(request: WalletWaystoneLiveSubmitRequest): Promise<WalletWaystoneLiveSubmit>;
}

export interface WaystoneLiveWalletOptions {
  api: WaystoneLiveApi;
  /** Environment of the app build; regtest is refused on PRD whatever `regtestEnvs` says. */
  env: WalletEnv;
  regtestEnvs?: readonly WalletEnv[];
  /** `GET /v1/wallet/config` as the caller loaded it; the path runs only while `features.waystoneRegtest` is true. */
  config: WalletConfig | undefined;
}

export interface WaystoneLiveSendRequest {
  /** A regtest P2MR address (`bcrt1z...`). */
  destination: string;
  /** Whole sats, at least `WAYSTONE_LIVE_MIN_AMOUNT_SATS`. */
  amountSats: number;
}

export { WAYSTONE_LIVE_MIN_AMOUNT_SATS, WAYSTONE_RULES_VERSION } from './live-core';

function liveError(code: WaystoneLiveErrorCode, cause?: unknown): WalletError {
  return coreError(code, cause);
}

export class WaystoneLiveWallet {
  readonly keyType: WaystoneLiveKeyType = WAYSTONE_TRIPLE_KEY_TYPE;
  /** The regtest P2MR address of the disposable keys (a single leaf). */
  readonly ownAddress: string;
  private readonly scriptPubKey: Uint8Array;
  private readonly leaf: P2mrLeaf;
  private registered = false;
  private disposed = false;

  /**
   * Refuses before it makes a key: `waystone-feature-disabled` while the switch is off, `waystone-regtest-unavailable`
   * where regtest is not allowed (always on PRD). Then it loads the embedded SHRINCS module (`waystone-request-failed`
   * with the cause when that fails) and makes the keys.
   */
  static async open(options: WaystoneLiveWalletOptions): Promise<WaystoneLiveWallet> {
    if (!isWaystoneOffered(options.config)) throw liveError('waystone-feature-disabled');
    if (!isRegtestAllowed(options.env, options.regtestEnvs)) throw liveError('waystone-regtest-unavailable');
    let shrincs: Shrincs;
    try {
      shrincs = await loadShrincs();
    } catch (cause) {
      throw liveError('waystone-request-failed', cause);
    }
    const seed = randomBytes(SHRINCS_SEED_BYTES);
    const { secretKey: shrincsSecretKey, publicKey: shrincsPublicKey } = shrincs.keygen(seed);
    wipeBytes(seed);
    const keys: WaystoneTripleSecretKeys = {
      secp256k1SecretKey: schnorr.utils.randomPrivateKey(),
      secp521r1SecretKey: secp521r1SecretKey(),
      shrincsSecretKey,
    };
    return new WaystoneLiveWallet(options.api, shrincs, keys, waystoneTriplePublicKey(keys, shrincsPublicKey));
  }

  private constructor(
    private readonly api: WaystoneLiveApi,
    private readonly shrincs: Shrincs,
    private readonly keys: WaystoneTripleSecretKeys,
    private readonly publicKey: Uint8Array,
  ) {
    const output = waystoneTripleOutput(publicKey);
    this.leaf = output.leaf;
    this.scriptPubKey = output.scriptPubKey;
    this.ownAddress = output.address;
  }

  /** Zeroes the disposable keys; every later call fails with `waystone-live-disposed`. */
  dispose(): void {
    wipeBytes(this.keys.secp256k1SecretKey, this.keys.secp521r1SecretKey, this.keys.shrincsSecretKey);
    this.disposed = true;
  }

  private alive(): void {
    if (this.disposed) throw liveError('waystone-live-disposed');
  }

  private withAddress(): void {
    this.alive();
    if (!this.registered) throw liveError('waystone-live-no-address');
  }

  /**
   * Registers the own address (key type, public key, address) at wallet-api, once the account it reads first shows that
   * wallet-api follows the same rules. `waystone-live-address-mismatch` when wallet-api computes another address or
   * answers another one. It never sends `stableAddress`: a disposable address gets no welcome grant (only
   * `WaystoneTripleWallet` registers the stable one).
   */
  async address(): Promise<WaystoneLiveAddress> {
    this.alive();
    const own: WaystoneLiveAddress = {
      address: this.ownAddress,
      scriptPubKey: bytesToHex(this.scriptPubKey),
      keyType: this.keyType,
    };
    await call(() => this.api.waystoneLiveAccount());
    this.alive();
    const answer = await call(() =>
      this.api.waystoneLiveAddress({
        rulesVersion: WAYSTONE_RULES_VERSION,
        keyType: own.keyType,
        publicKey: bytesToHex(this.publicKey),
        address: own.address,
      }),
    );
    if (answer.address !== own.address || answer.scriptPubKey !== own.scriptPubKey || answer.keyType !== own.keyType) {
      throw liveError('waystone-live-address-mismatch');
    }
    this.registered = true;
    return own;
  }

  /** Asks wallet-api's faucet for regtest coins to the registered address. */
  async faucet(): Promise<WaystoneLiveFaucet> {
    this.withAddress();
    return call(() => this.api.waystoneLiveFaucet());
  }

  /** wallet-api's account answer, unchanged. */
  async account(): Promise<WaystoneLiveAccount> {
    this.alive();
    return call(() => this.api.waystoneLiveAccount());
  }

  /** Prepares, checks, signs, checks the witnesses and submits a payment from the own address. */
  async send(request: WaystoneLiveSendRequest): Promise<WaystoneLiveSendResult> {
    this.withAddress();
    const { destination, amountSats } = request;
    const destinationHex = bytesToHex(destinationScript(destination));
    checkAmount(amountSats);
    const prepared = await call(() =>
      this.api.waystoneLivePrepare({ rulesVersion: WAYSTONE_RULES_VERSION, destination, amountSats }),
    );
    const account = await call(() => this.api.waystoneLiveAccount());
    this.alive();

    const own = { address: this.ownAddress, scriptPubKey: this.scriptPubKey, leaf: this.leaf };
    const checked = checkPrepare(own, prepared, account, destinationHex, amountSats);
    const signedTx = signChecked(checked, this.leaf, this.keys, this.shrincs);
    return submitPayment(rawTxid(checked.tx), () =>
      this.api.waystoneLiveSubmit({ prepareId: prepared.prepareId, signedTx }),
    );
  }
}
