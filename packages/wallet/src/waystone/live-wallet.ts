import {
  isWalletFeatureEnabled,
  type WalletConfig,
  type WalletWaystoneLiveAccount,
  type WalletWaystoneLiveAddressRequest,
  type WalletWaystoneLivePrepare,
  type WalletWaystoneLivePrepareRequest,
  type WalletWaystoneLiveSubmit,
  type WalletWaystoneLiveSubmitRequest,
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
import { bitcoinOutputScript } from '../signing/bitcoin-psbt';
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

/** The live routes of wallet-api (`WalletApi` of `@dfx.swiss/core` has them). */
export interface WaystoneLiveApi {
  waystoneLiveAddress(request: WalletWaystoneLiveAddressRequest): Promise<WalletWaystoneLiveAccount>;
  waystoneLiveFaucet(): Promise<WalletWaystoneLiveAccount>;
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
  keyType: WaystoneDemoKeyType;
  /** Sources of the disposable keys; tests only. Default: the CSPRNG. */
  randomSecp256k1Key?: () => Uint8Array;
  randomSecp521r1Key?: () => Uint8Array;
}

export interface WaystoneLiveSendRequest {
  /** A regtest address (`bcrt1...`). */
  destination: string;
  amountSats: number;
  /**
   * INTEGRATION TESTS ONLY; an app must never offer it. Flips one byte of the first signature AFTER the device's own
   * check, so an integration test can show that the node refuses the spend by its rules.
   */
  tamperSignature?: boolean;
}

/** The most a prepared payment may pay as fee. */
export const WAYSTONE_LIVE_MAX_FEE_SATS = 1000;

const API_ERRORS: ReadonlyMap<string, string> = new Map([
  ['WalletFeatureDisabled', 'waystone-feature-disabled'],
  ['WaystoneRegtestUnavailable', 'waystone-regtest-unavailable'],
  ['WaystoneNodeUnavailable', 'waystone-node-unavailable'],
  ['WaystoneAddressMismatch', 'waystone-address-mismatch'],
  ['WaystoneFaucetLimited', 'waystone-faucet-limited'],
  ['WaystoneDestinationInvalid', 'waystone-destination-invalid'],
  ['WaystoneUtxoLocked', 'waystone-utxo-locked'],
  ['WaystoneInsufficientFunds', 'waystone-insufficient-funds'],
  ['WaystonePrepareExpired', 'waystone-prepare-expired'],
  ['WaystonePrepareUsed', 'waystone-prepare-used'],
  ['WaystoneTransactionMismatch', 'waystone-transaction-mismatch'],
  ['WaystoneWitnessInvalid', 'waystone-witness-invalid'],
]);

async function call<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    throw new WalletError(API_ERRORS.get(code as string) ?? 'waystone-request-failed', undefined, { cause: error });
  }
}

/** The output script of a regtest address: P2MR (`bcrt1z`) here, every other kind as the Bitcoin send does. */
function destinationScript(destination: string): Uint8Array {
  try {
    const decoded = decodeP2mrAddress(destination);
    if (decoded.network === 'regtest') return p2mrScriptPubKey(decoded.merkleRoot);
  } catch {
    // Not a P2MR address; the regular decoder below decides.
  }
  try {
    return bitcoinOutputScript(destination, 'regtest');
  } catch (cause) {
    throw new WalletError('waystone-destination-invalid', undefined, { cause });
  }
}

const outputKey = (script: string, amount: bigint) => `${script}:${amount}`;

export class WaystoneLiveWallet {
  readonly keyType: WaystoneDemoKeyType;
  /** The regtest P2MR address of the disposable key (leaf 0 the demo leaf, leaf 1 the same after a CSV of 144). */
  readonly ownAddress: string;
  private readonly flag: number;
  private readonly keys: WaystoneDemoKeys;
  private readonly publicKey: Uint8Array;
  private readonly scriptPubKey: Uint8Array;
  private readonly leaf: P2mrLeaf;
  private disposed = false;

  /** Refuses before it makes a key: `waystone-feature-disabled`, `waystone-regtest-unavailable`. */
  constructor(private readonly options: WaystoneLiveWalletOptions) {
    if (!isWalletFeatureEnabled(options.config, 'waystoneRegtest')) throw new WalletError('waystone-feature-disabled');
    if (!isRegtestAllowed(options.env, options.regtestEnvs)) throw new WalletError('waystone-regtest-unavailable');
    const info = WAYSTONE_DEMO_KEY_TYPES[options.keyType];
    if (!info) throw new WalletError('waystone-demo-invalid-key-type');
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
      throw new WalletError('waystone-live-invalid-key', undefined, { cause });
    }
  }

  /** Zeroes the disposable keys; every later call fails with `waystone-live-disposed`. */
  dispose(): void {
    wipeBytes(this.keys.secp256k1SecretKey, this.keys.secp521r1SecretKey);
    this.disposed = true;
  }

  private alive(): void {
    if (this.disposed) throw new WalletError('waystone-live-disposed');
  }

  /** Registers the own address (key type, public key, address) at wallet-api; answers the account. */
  async address(): Promise<WalletWaystoneLiveAccount> {
    this.alive();
    const request = { keyType: this.keyType, publicKey: bytesToHex(this.publicKey), address: this.ownAddress };
    return call(() => this.options.api.waystoneLiveAddress(request));
  }

  /** Asks wallet-api's faucet for regtest coins to the registered address; answers the account. */
  async faucet(): Promise<WalletWaystoneLiveAccount> {
    this.alive();
    return call(() => this.options.api.waystoneLiveFaucet());
  }

  async account(): Promise<WalletWaystoneLiveAccount> {
    this.alive();
    return call(() => this.options.api.waystoneLiveAccount());
  }

  /** Prepares, checks, signs, checks the witnesses and submits a payment from the own address. */
  async send(request: WaystoneLiveSendRequest): Promise<WalletWaystoneLiveSubmit> {
    this.alive();
    const { destination, amountSats } = request;
    if (!Number.isSafeInteger(amountSats) || amountSats <= 0) throw new WalletError('waystone-amount-invalid');
    const destinationHex = bytesToHex(destinationScript(destination));
    const prepared = await call(() => this.options.api.waystoneLivePrepare({ destination, amountSats }));
    const account = await call(() => this.options.api.waystoneLiveAccount());
    this.alive();

    let checked: { tx: RawTx; prevouts: P2mrPrevout[] } | undefined;
    try {
      checked = this.checkPrepare(prepared, account, destinationHex, amountSats);
    } catch (cause) {
      throw new WalletError('waystone-live-prepare-mismatch', undefined, { cause });
    }
    if (!checked) throw new WalletError('waystone-live-prepare-mismatch');
    const { tx, prevouts } = checked;

    const { script, controlBlock } = this.leaf;
    tx.inputs.forEach((input, inputIndex) => {
      const signature = signWaystoneDemoInput({ tx, inputIndex, prevouts, script, keys: this.keys });
      input.witness = [signature, script, controlBlock];
    });
    if (!tx.inputs.every((_, index) => checkWaystoneDemoInput(tx, index, prevouts).valid)) {
      throw new WalletError('waystone-live-signing-failed');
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
