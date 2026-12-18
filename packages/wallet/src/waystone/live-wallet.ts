import {
  isWalletFeatureEnabled,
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
  checkWaystoneDemoInput,
  decodeP2mrAddress,
  p2mrAddress,
  p2mrScriptPubKey,
  p2mrTree,
  p521DemoRandomSecretKey,
  parseRawTx,
  serializeRawTx,
  signWaystoneDemoInput,
  WAYSTONE_DEMO_HASH_TYPE,
  WAYSTONE_DEMO_KEY_TYPES,
  waystoneDemoLeaves,
  waystoneDemoPublicKey,
  type P2mrLeaf,
  type P2mrPrevout,
  type RawTx,
  type WaystoneDemoKeys,
  type WaystoneDemoKeyType,
} from '@dfx.swiss/waystone';
import { schnorr } from '@noble/curves/secp256k1';
import { isRegtestAllowed, type WalletEnv } from '../config/environment';
import { bytesToHex, hexToBytes, wipeBytes } from '../util/bytes';
import { WalletError } from '../util/errors';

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
  /**
   * INTEGRATION TESTS ONLY; an app must never offer it. Flips one byte of the first signature AFTER the device's own
   * check, so an integration test can show that the node refuses the spend by its rules.
   */
  tamperSignature?: boolean;
}

/** The most a prepared payment may pay as fee. */
export const WAYSTONE_LIVE_MAX_FEE_SATS = 1000;
/** The smallest amount `send` accepts. */
export const WAYSTONE_LIVE_MIN_AMOUNT_SATS = 1000;

const API_ERRORS: ReadonlyMap<string, WaystoneLiveErrorCode> = new Map([
  ['WalletFeatureDisabled', 'waystone-feature-disabled'],
  ['WaystoneRegtestUnavailable', 'waystone-regtest-unavailable'],
  ['WaystoneNodeUnavailable', 'waystone-node-unavailable'],
  ['WaystoneFaucetLimited', 'waystone-faucet-limited'],
  ['WaystoneAddressMismatch', 'waystone-live-address-mismatch'],
  ['WaystoneDestinationInvalid', 'waystone-live-destination-invalid'],
  ['WaystoneInsufficientFunds', 'waystone-live-insufficient-funds'],
  ['WaystoneUtxoLocked', 'waystone-live-utxo-locked'],
  ['WaystonePrepareExpired', 'waystone-live-prepare-expired'],
  ['WaystonePrepareUsed', 'waystone-live-prepare-used'],
  ['WaystoneTransactionMismatch', 'waystone-live-submit-refused'],
  ['WaystoneWitnessInvalid', 'waystone-live-submit-refused'],
] as [string, WaystoneLiveErrorCode][]);

function liveError(code: WaystoneLiveErrorCode, cause?: unknown): WalletError {
  return new WalletError(code, undefined, cause === undefined ? undefined : { cause });
}

/** Calls wallet-api; a refusal becomes a `WalletError` whose `cause` is the original error (an `ApiException`). */
async function call<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    throw new WalletError(API_ERRORS.get(code as string) ?? 'waystone-request-failed', undefined, { cause: error });
  }
}

/** The scriptPubKey of a regtest P2MR address; `waystone-live-destination-invalid` for anything else. */
function destinationScript(destination: string): Uint8Array {
  let decoded: ReturnType<typeof decodeP2mrAddress>;
  try {
    decoded = decodeP2mrAddress(destination);
  } catch (cause) {
    throw liveError('waystone-live-destination-invalid', cause);
  }
  if (decoded.network !== 'regtest') throw liveError('waystone-live-destination-invalid');
  return p2mrScriptPubKey(decoded.merkleRoot);
}

const outputKey = (script: string, amount: bigint) => `${script}:${amount}`;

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
    if (!isWalletFeatureEnabled(options.config, 'waystoneRegtest')) throw liveError('waystone-feature-disabled');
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
   * wallet-api computes another address or answers another one.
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
    if (!Number.isSafeInteger(amountSats) || amountSats < WAYSTONE_LIVE_MIN_AMOUNT_SATS) {
      throw liveError('waystone-live-amount-invalid');
    }
    const prepared = await call(() => this.options.api.waystoneLivePrepare({ destination, amountSats }));
    const account = await call(() => this.options.api.waystoneLiveAccount());
    this.alive();

    let checked: { tx: RawTx; prevouts: P2mrPrevout[] } | undefined;
    try {
      checked = this.checkPrepare(prepared, account, destinationHex, amountSats);
    } catch (cause) {
      throw liveError('waystone-live-prepare-mismatch', cause);
    }
    if (!checked) throw liveError('waystone-live-prepare-mismatch');
    const { tx, prevouts } = checked;

    const { script, controlBlock } = this.leaf;
    tx.inputs.forEach((input, inputIndex) => {
      const signature = signWaystoneDemoInput({ tx, inputIndex, prevouts, script, keys: this.keys });
      input.witness = [signature, script, controlBlock];
    });
    // The device's own check of every witness; a refusal means nothing is submitted.
    if (!tx.inputs.every((_, index) => checkWaystoneDemoInput(tx, index, prevouts).valid)) {
      throw liveError('waystone-live-prepare-mismatch');
    }
    if (request.tamperSignature === true) {
      const signature = tx.inputs[0].witness[0];
      signature[signature.length - 2] ^= 0x01;
    }
    const signedTx = bytesToHex(serializeRawTx(tx));
    return call(() => this.options.api.waystoneLiveSubmit({ prepareId: prepared.prepareId, signedTx }));
  }

  /** The prepared transaction and its prevouts when it is exactly the payment asked for; undefined otherwise. */
  private checkPrepare(
    prepared: WalletWaystoneLivePrepare,
    account: WalletWaystoneLiveAccount,
    destinationHex: string,
    amountSats: number,
  ): { tx: RawTx; prevouts: P2mrPrevout[] } | undefined {
    const own = bytesToHex(this.scriptPubKey);
    const leafScript = bytesToHex(this.leaf.script);
    const controlBlock = bytesToHex(this.leaf.controlBlock);
    if (account.address !== this.ownAddress) return undefined;
    if (prepared.hashType !== WAYSTONE_DEMO_HASH_TYPE || prepared.keyVersion !== this.flag) return undefined;
    const tx = parseRawTx(hexToBytes(prepared.unsignedTx));
    const count = tx.inputs.length;
    if (prepared.prevouts.length !== count || prepared.inputs.length !== count) return undefined;

    const spent = new Set<string>();
    let inputSum = 0n;
    for (let index = 0; index < count; index++) {
      const input = tx.inputs[index];
      const txid = bytesToHex(input.txid.slice().reverse());
      const outpoint = `${txid}:${input.vout}`;
      const utxo = account.utxos.find((entry) => entry.txid === txid && entry.vout === input.vout);
      const prevout = prepared.prevouts[index];
      const control = prepared.inputs[index];
      if (!utxo || spent.has(outpoint) || input.scriptSig.length > 0) return undefined;
      if (prevout.amountSats !== utxo.amountSats || prevout.scriptPubKey !== own) return undefined;
      if (control.index !== index || control.leafScript !== leafScript || control.controlBlock !== controlBlock) {
        return undefined;
      }
      spent.add(outpoint);
      inputSum += BigInt(utxo.amountSats);
    }

    const wanted = [outputKey(destinationHex, BigInt(amountSats))];
    if (prepared.changeSats > 0) wanted.push(outputKey(own, BigInt(prepared.changeSats)));
    const outputs = tx.outputs.map((output) => outputKey(bytesToHex(output.script), output.amount));
    if (outputs.sort().join() !== wanted.sort().join()) return undefined;
    const fee = inputSum - tx.outputs.reduce((sum, output) => sum + output.amount, 0n);
    if (fee !== BigInt(prepared.feeSats) || fee < 0n || fee > BigInt(WAYSTONE_LIVE_MAX_FEE_SATS)) return undefined;

    const prevouts = prepared.prevouts.map((entry) => ({
      amount: BigInt(entry.amountSats),
      script: hexToBytes(entry.scriptPubKey),
    }));
    return { tx, prevouts };
  }
}
