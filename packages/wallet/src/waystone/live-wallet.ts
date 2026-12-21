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
  p2mrAddress,
  p2mrScriptPubKey,
  p2mrTree,
  p521DemoRandomSecretKey,
  WAYSTONE_DEMO_KEY_TYPES,
  waystoneDemoLeaves,
  waystoneDemoPublicKey,
  type P2mrLeaf,
  type WaystoneDemoKeys,
  type WaystoneDemoKeyType,
} from '@dfx.swiss/waystone';
import { schnorr } from '@noble/curves/secp256k1';
import { isRegtestAllowed, type WalletEnv } from '../config/environment';
import { bytesToHex, wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import { call, checkAmount, checkPrepare, destinationScript, liveError as coreError, signChecked } from './live-core';
import { isWaystoneOffered } from './availability';

/**
 * The LIVE Waystone regtest path of the passkey wallet (wallet-api switch `waystoneRegtest`): a P2MR address of the
 * EXPERIMENTAL demo leaf (leaf version 0xc2, assumed prefix bytes and secp521r1 scheme of `@dfx.swiss/waystone`) over
 * disposable keys, funded by wallet-api's faucet on its isolated regtest node that enforces the demo rules, and spent
 * from the device. Experimental rules on one regtest node, not Bitcoin consensus.
 *
 * The keys come from the CSPRNG when the object is made, never from the wallet seed; they stay only in this object's
 * memory, are never stored or sent, and `dispose()` zeroes them. The device talks only to wallet-api (`WalletApi`).
 * Before it signs a prepared payment it checks it against what it knows: the transaction spends only coins of its own
 * address that the account lists, pays exactly the destination and the change to its own address, the fee is at most
 * 1000 sats, and every input reveals its own leaf 0 with its control block under its own key version and SIGHASH_ALL;
 * otherwise it signs nothing (`waystone-live-prepare-mismatch`). It then checks its own witnesses with
 * `checkWaystoneDemoInput` and submits. It needs no key of the wallet, so a password session and a PRF session use it
 * alike.
 */

/** The key types of the live path (the demo's). */
export type WaystoneLiveKeyType = WaystoneDemoKeyType;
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
  | 'waystone-node-unavailable'
  | 'waystone-faucet-limited'
  | 'waystone-live-address-mismatch'
  | 'waystone-live-no-address'
  | 'waystone-live-destination-invalid'
  | 'waystone-live-amount-invalid'
  | 'waystone-live-insufficient-funds'
  | 'waystone-live-utxo-locked'
  | 'waystone-live-prepare-expired'
  | 'waystone-live-prepare-used'
  | 'waystone-live-submit-refused'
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
  keyType: WaystoneLiveKeyType;
  /** Sources of the disposable keys; tests only. Default: the CSPRNG. */
  randomSecp256k1Key?: () => Uint8Array;
  randomSecp521r1Key?: () => Uint8Array;
}

export interface WaystoneLiveSendRequest {
  /** A regtest P2MR address (`bcrt1z...`). */
  destination: string;
  /** Whole sats, at least `WAYSTONE_LIVE_MIN_AMOUNT_SATS`. */
  amountSats: number;
}

export { WAYSTONE_LIVE_MAX_FEE_SATS, WAYSTONE_LIVE_MIN_AMOUNT_SATS } from './live-core';

function liveError(code: WaystoneLiveErrorCode, cause?: unknown): WalletError {
  return coreError(code, cause);
}

export class WaystoneLiveWallet {
  readonly keyType: WaystoneLiveKeyType;
  /** The regtest P2MR address of the disposable key (leaf 0 the demo leaf, leaf 1 the same after a CSV of 144). */
  readonly ownAddress: string;
  private readonly flag: number;
  private readonly keys: WaystoneDemoKeys;
  private readonly publicKey: Uint8Array;
  private readonly scriptPubKey: Uint8Array;
  private readonly leaf: P2mrLeaf;
  private registered = false;
  private disposed = false;

  /**
   * Refuses before it makes a key: `waystone-feature-disabled` while the switch is off, `waystone-regtest-unavailable`
   * where regtest is not allowed (always on PRD).
   */
  constructor(private readonly options: WaystoneLiveWalletOptions) {
    if (!isWaystoneOffered(options.config)) throw liveError('waystone-feature-disabled');
    if (!isRegtestAllowed(options.env, options.regtestEnvs)) throw liveError('waystone-regtest-unavailable');
    const info = WAYSTONE_DEMO_KEY_TYPES[options.keyType];
    if (!info) throw liveError('waystone-request-failed');
    this.keyType = info.keyType;
    this.flag = info.flag;
    // The secp521r1 key type has no secp256k1 key; the empty array keeps the shape of `WaystoneDemoKeys`.
    const secp256k1SecretKey =
      info.keyType === 'secp521r1'
        ? new Uint8Array(0)
        : (options.randomSecp256k1Key ?? schnorr.utils.randomPrivateKey)();
    const secp521r1SecretKey = (options.randomSecp521r1Key ?? p521DemoRandomSecretKey)();
    this.keys = { keyType: info.keyType, secp256k1SecretKey, secp521r1SecretKey };
    try {
      this.publicKey = waystoneDemoPublicKey(this.keys);
      const tree = p2mrTree(waystoneDemoLeaves(info.keyType, this.publicKey));
      this.leaf = tree.leaves[0];
      this.scriptPubKey = p2mrScriptPubKey(tree.merkleRoot);
      this.ownAddress = p2mrAddress(tree.merkleRoot, 'regtest');
    } catch (cause) {
      this.dispose();
      throw liveError('waystone-request-failed', cause);
    }
  }

  /** Zeroes the disposable keys; every later call fails with `waystone-live-disposed`. */
  dispose(): void {
    wipeBytes(this.keys.secp256k1SecretKey, this.keys.secp521r1SecretKey);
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
   * Registers the own address (key type, public key, address) at wallet-api. `waystone-live-address-mismatch` when
   * wallet-api computes another address or answers another one. It never sends `stableAddress`: a disposable address
   * gets no welcome grant (only `WaystoneSharedWallet` registers the stable one).
   */
  async address(): Promise<WaystoneLiveAddress> {
    this.alive();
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
      }),
    );
    if (answer?.address !== own.address || answer.scriptPubKey !== own.scriptPubKey || answer.keyType !== own.keyType) {
      throw liveError('waystone-live-address-mismatch');
    }
    this.registered = true;
    return own;
  }

  /** Asks wallet-api's faucet for regtest coins to the registered address. */
  async faucet(): Promise<WaystoneLiveFaucet> {
    this.withAddress();
    return call(() => this.options.api.waystoneLiveFaucet());
  }

  /** wallet-api's account answer, unchanged. */
  async account(): Promise<WaystoneLiveAccount> {
    this.alive();
    return call(() => this.options.api.waystoneLiveAccount());
  }

  /** Prepares, checks, signs, checks the witnesses and submits a payment from the own address. */
  async send(request: WaystoneLiveSendRequest): Promise<WaystoneLiveSendResult> {
    this.withAddress();
    const { destination, amountSats } = request;
    const destinationHex = bytesToHex(destinationScript(destination));
    checkAmount(amountSats);
    const prepared = await call(() => this.options.api.waystoneLivePrepare({ destination, amountSats }));
    const account = await call(() => this.options.api.waystoneLiveAccount());
    this.alive();

    const own = { address: this.ownAddress, scriptPubKey: this.scriptPubKey, leaf: this.leaf, flag: this.flag };
    const checked = checkPrepare(own, prepared, account, destinationHex, amountSats);
    const signedTx = signChecked(checked, this.leaf, this.keys);
    return call(() => this.options.api.waystoneLiveSubmit({ prepareId: prepared.prepareId, signedTx }));
  }
}
