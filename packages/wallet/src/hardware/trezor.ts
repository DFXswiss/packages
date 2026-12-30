import { base64 } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import type { BitcoinNetwork } from '../config/environment';
import type { BitcoinChain } from '../derivation/bitcoin-keys';
import type { BitcoinWatchAccount } from '../derivation/watch-account';
import type { BitcoinPsbtSignContext } from '../signing/psbt-signer';
import { bytesToHex, concatBytes, hexToBytes } from '../util/bytes';
import type { HardwareAccountTarget, HardwareBitcoinSigner, HardwareSignerOptions } from './common';
import {
  addressMismatch,
  deviceAccount,
  deviceCall,
  deviceRequest,
  hardwareAccount,
  HardwareWalletError,
  sameAddress,
} from './common';
import { defaultExport, loadHardwareSdk } from './loader';
import { importTrezorConnect } from './sdk/trezor-connect';

/**
 * Trezor Connect's answer: `success` with `payload`; a failure carries `error` with `message` and `code` (Connect 10)
 * or `payload` with `error` and `code` (Connect 9).
 */
export type TrezorResponse<T> =
  | { success: true; payload: T }
  | { success: false; error: { message: string; code?: string } }
  | { success: false; payload: { error: string; code?: string } };

export interface TrezorHdNode {
  xpub: string;
  depth: number;
  /** Fingerprint of the parent node, as in the BIP-32 serialization; of a depth 1 node the master fingerprint. */
  fingerprint: number;
  /**
   * Master fingerprint: only Connect 10, and only with firmware that reports `root_fingerprint`; Connect 9 never
   * answers it.
   */
  rootFingerprint?: number;
}

/** The part of `TrezorConnect` (`@trezor/connect-web`) the signer uses. */
export interface TrezorConnectLike {
  init(settings: Record<string, unknown>): Promise<unknown>;
  /**
   * With `coin` Connect requires a path of at least 3 levels; the depth 1 request for the master fingerprint goes
   * without `coin` and with `_v9_compat` (Connect 10's Bitcoin fallback; Connect 9 ignores it).
   */
  getPublicKey(
    params:
      | { path: string; coin: TrezorCoin; showOnTrezor?: boolean }
      | { path: string; showOnTrezor?: boolean; _v9_compat: true },
  ): Promise<TrezorResponse<TrezorHdNode>>;
  getAddress(params: {
    path: string;
    coin: TrezorCoin;
    showOnTrezor?: boolean;
    address?: string;
    scriptType?: 'SPENDWITNESS';
  }): Promise<TrezorResponse<{ address: string }>>;
  signTransaction(params: {
    coin: TrezorCoin;
    inputs: TrezorInput[];
    outputs: TrezorOutput[];
    refTxs?: TrezorRefTransaction[];
    version?: number;
    locktime?: number;
    push?: boolean;
  }): Promise<TrezorResponse<{ signatures: string[] }>>;
  dispose(): unknown;
}

/** An input of `signTransaction`: an own P2WPKH output with its path. */
export interface TrezorInput {
  address_n: string;
  prev_hash: string;
  prev_index: number;
  amount: string;
  script_type: 'SPENDWITNESS';
  sequence: number;
}

/** An output of `signTransaction`: change by its path, everything else by its address. */
export type TrezorOutput =
  | { address_n: string; amount: string; script_type: 'PAYTOWITNESS' }
  | { address: string; amount: string; script_type: 'PAYTOADDRESS' };

/** A previous transaction, so that Connect needs no blockchain backend. */
export interface TrezorRefTransaction {
  hash: string;
  version: number;
  inputs: { prev_hash: string; prev_index: number; script_sig: string; sequence: number }[];
  bin_outputs: { amount: string; script_pubkey: string }[];
  lock_time: number;
}

export interface TrezorSignerOptions extends HardwareSignerOptions {
  /** Required by Trezor Connect: the app's name, URL and a contact address. */
  manifest: { appName: string; appUrl: string; email: string };
  /**
   * Further settings of `TrezorConnect.init`, e.g. `coreMode` (`auto`, `suite-web`, `suite-desktop`) or, for Connect
   * 9, `connectSrc` (a self-hosted Connect page).
   */
  settings?: Record<string, unknown>;
}

export type TrezorCoin = 'btc' | 'test' | 'regtest';

/** Connect's coin of each network: testnet4 and the signet Mutinynet are Connect's `test` (`tb1` addresses). */
export const TREZOR_COINS: Readonly<Record<BitcoinNetwork, TrezorCoin>> = Object.freeze({
  mainnet: 'btc',
  testnet4: 'test',
  regtest: 'regtest',
  mutinynet: 'test',
});

const TREZOR_CANCELLED = new Set([
  'Failure_ActionCancelled',
  'Method_Cancel',
  'Method_Interrupted',
  'Failure_PinCancelled',
]);

class TrezorFailure extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
  ) {
    super(message);
    this.name = 'TrezorFailure';
  }
}

function cancelled(error: unknown): boolean {
  return error instanceof TrezorFailure && TREZOR_CANCELLED.has(error.code as string);
}

/** The payload of a successful answer; a failure is thrown as {@link TrezorFailure}. */
async function payload<T>(response: Promise<TrezorResponse<T>>): Promise<T> {
  const answer = await response;
  if (answer?.success === true) return answer.payload;
  const failed = answer as { error?: unknown; payload?: unknown } | undefined;
  const failure = (failed?.error ?? failed?.payload ?? {}) as { message?: unknown; error?: unknown; code?: unknown };
  const message = [failure.message, failure.error].find((text): text is string => typeof text === 'string');
  throw new TrezorFailure(
    message ?? 'Trezor Connect failed',
    typeof failure.code === 'string' ? failure.code : undefined,
  );
}

/**
 * Trezor (Model One, Model T, Safe 3, Safe 5) through Trezor Connect (`@trezor/connect-web` 9.4+ or 10): Connect runs in
 * Trezor's own page (Suite web popup) or Trezor Suite on the desktop and reaches the device over WebUSB or the Suite
 * bridge. `signTransaction` gets the inputs with their paths and every previous transaction (`refTxs`) from the
 * checked PSBT, so Connect needs no blockchain backend; change outputs go with their path, so the device does not show
 * them as payments. `push` is always false: the transaction goes to wallet-api.
 */
export class TrezorSigner implements HardwareBitcoinSigner {
  readonly device = 'trezor' as const;
  readonly bitcoinNetwork: BitcoinNetwork;
  readonly accountPath: string;
  private readonly target: HardwareAccountTarget;
  private readonly coin: TrezorCoin;
  private connect_?: TrezorConnectLike;
  private connected?: BitcoinWatchAccount;

  constructor(private readonly options: TrezorSignerOptions) {
    this.target = hardwareAccount(options);
    this.bitcoinNetwork = this.target.network;
    this.accountPath = this.target.path;
    this.coin = TREZOR_COINS[this.bitcoinNetwork];
  }

  async connect(): Promise<BitcoinWatchAccount> {
    const connect = this.connect_ ?? (await this.init());
    const coin = this.coin;
    const node = await deviceCall(
      this.device,
      () => payload(connect.getPublicKey({ path: this.accountPath, coin, showOnTrezor: false })),
      cancelled,
    );
    const root = node?.rootFingerprint ?? (await this.masterFingerprint(connect));
    if (!Number.isSafeInteger(root) || (root as number) < 0 || (root as number) > 0xffffffff) {
      throw new HardwareWalletError(
        'hardware-invalid-answer',
        'Trezor Connect answered no master fingerprint',
        this.device,
      );
    }
    this.connected = deviceAccount(this.target, node?.xpub, (root as number).toString(16).padStart(8, '0'));
    return this.connected;
  }

  /**
   * The master fingerprint when Connect does not answer `rootFingerprint` (Connect 9, or firmware without
   * `root_fingerprint`): the parent fingerprint of the depth 1 node `m/0'`, which is the master's. Requested without
   * `coin`: with a coin Connect refuses a path shorter than 3 (`validatePath(path, 3)`); without one Connect 9 takes
   * Bitcoin, and Connect 10 does so with `_v9_compat` (otherwise it derives the coin from the path, which `m/0'` does
   * not name). `m/0'` is the depth 1 path the firmware exports without a warning for exactly this purpose (purpose 0:
   * "trezorlib, HWI, Electrum: root fingerprint"); another depth 1 path such as `m/84'` makes current firmware ask
   * the user to confirm a restricted xpub export.
   */
  private async masterFingerprint(connect: TrezorConnectLike): Promise<number | undefined> {
    const node = await deviceCall(
      this.device,
      () => payload(connect.getPublicKey({ path: "m/0'", showOnTrezor: false, _v9_compat: true })),
      cancelled,
    );
    return node?.depth === 1 ? node.fingerprint : undefined;
  }

  account(): BitcoinWatchAccount | undefined {
    return this.connected;
  }

  async showAddress(chain: BitcoinChain, index: number): Promise<string> {
    const { account, connect } = this.require();
    const { address: expected, path } = account.bitcoinAddress(chain, index);
    const shown = await deviceCall(
      this.device,
      () =>
        payload(
          // With `address` Connect also compares the shown address itself.
          connect.getAddress({
            path,
            coin: this.coin,
            showOnTrezor: true,
            address: expected,
            scriptType: 'SPENDWITNESS',
          }),
        ),
      cancelled,
    );
    if (!sameAddress(this.bitcoinNetwork, expected, shown?.address)) throw addressMismatch(this.device, chain, index);
    return expected;
  }

  async signPsbt(psbtBase64: string, context: BitcoinPsbtSignContext): Promise<string> {
    const { account, connect } = this.require();
    const request = deviceRequest(this.device, account, psbtBase64, context);
    const tx = Transaction.fromPSBT(base64.decode(request.psbt));
    const refTxs = new Map<string, TrezorRefTransaction>();
    const inputs = request.summary.inputs.map((summary, i): TrezorInput => {
      const input = tx.getInput(i);
      const previous = input.nonWitnessUtxo as NonNullable<typeof input.nonWitnessUtxo>;
      refTxs.set(summary.txid, {
        hash: summary.txid,
        version: previous.version,
        inputs: previous.inputs.map((prev) => ({
          prev_hash: bytesToHex(prev.txid),
          prev_index: prev.index,
          script_sig: bytesToHex(prev.finalScriptSig),
          sequence: prev.sequence,
        })),
        bin_outputs: previous.outputs.map((output) => ({
          amount: output.amount.toString(),
          script_pubkey: bytesToHex(output.script),
        })),
        lock_time: previous.lockTime,
      });
      return {
        address_n: request.keys.inputs[i].path,
        prev_hash: summary.txid,
        prev_index: summary.vout,
        amount: summary.amount.toString(),
        script_type: 'SPENDWITNESS',
        sequence: input.sequence as number,
      };
    });
    const outputs = request.summary.outputs.map((output, i): TrezorOutput => {
      // The request names the key of the change alone.
      const own = request.keys.outputs[i];
      if (own) {
        return { address_n: own.path, amount: output.amount.toString(), script_type: 'PAYTOWITNESS' };
      }
      if (!output.address) {
        throw new HardwareWalletError('hardware-unsupported-output', `Output ${i} has no address`, this.device);
      }
      return { address: output.address, amount: output.amount.toString(), script_type: 'PAYTOADDRESS' };
    });
    const signed = await deviceCall(
      this.device,
      () =>
        payload(
          connect.signTransaction({
            coin: this.coin,
            inputs,
            outputs,
            refTxs: [...refTxs.values()],
            version: tx.version,
            locktime: tx.lockTime,
            push: false,
          }),
        ),
      cancelled,
    );
    const signatures = signed?.signatures;
    if (!Array.isArray(signatures) || signatures.length !== inputs.length) throw this.invalidAnswer();
    signatures.forEach((signature, i) => {
      // Connect answers DER signatures without the SIGHASH byte; the inputs are SIGHASH_ALL.
      if (typeof signature !== 'string' || !/^(?:[0-9a-fA-F]{2})+$/.test(signature)) throw this.invalidAnswer();
      tx.updateInput(
        i,
        { partialSig: [[request.keys.inputs[i].publicKey, concatBytes(hexToBytes(signature), Uint8Array.of(0x01))]] },
        true,
      );
    });
    return base64.encode(tx.toPSBT(0));
  }

  async disconnect(): Promise<void> {
    const connect = this.connect_;
    this.connect_ = undefined;
    this.connected = undefined;
    try {
      await connect?.dispose();
    } catch {
      // Disposing is best effort: Connect is created again on the next connect().
    }
  }

  private async init(): Promise<TrezorConnectLike> {
    const connect = await loadHardwareSdk('trezorConnect', this.options.imports, importTrezorConnect, (module) => {
      const value = defaultExport(module) as Partial<TrezorConnectLike> | undefined;
      return typeof value?.init === 'function' && typeof value.getPublicKey === 'function'
        ? (value as TrezorConnectLike)
        : undefined;
    });
    await deviceCall(
      this.device,
      async () => {
        try {
          await connect.init({ ...this.options.settings, manifest: this.options.manifest });
        } catch (error) {
          // Connect is a single instance per page: a second signer uses the instance the first one started.
          if ((error as { code?: unknown } | null)?.code !== 'Init_AlreadyInitialized') throw error;
        }
      },
      cancelled,
    );
    this.connect_ = connect;
    return connect;
  }

  private require(): { account: BitcoinWatchAccount; connect: TrezorConnectLike } {
    if (!this.connect_ || !this.connected) {
      throw new HardwareWalletError('hardware-not-connected', 'Connect the device first', this.device);
    }
    return { account: this.connected, connect: this.connect_ };
  }

  private invalidAnswer(): HardwareWalletError {
    return new HardwareWalletError(
      'hardware-invalid-answer',
      'Trezor Connect answered invalid signatures',
      this.device,
    );
  }
}
