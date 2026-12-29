import { base64 } from '@scure/base';
import type { BitcoinNetwork } from '../config/environment';
import type { BitcoinChain } from '../derivation/bitcoin-keys';
import type { BitcoinWatchAccount } from '../derivation/watch-account';
import { verifyBitcoinMessage } from '../signing/bitcoin-message';
import { isKeyProofMessage } from '../signing/key-proof';
import type { BitcoinPsbtSignContext } from '../signing/psbt-signer';
import { utf8ToBytes } from '../util/bytes';
import { BitBoxConnection } from './bitbox-connection';
import type { HardwareAccountTarget, HardwareBitcoinSigner, HardwareSignerOptions } from './common';
import {
  addressMismatch,
  deviceAccount,
  deviceRequest,
  hardwareAccount,
  HardwareWalletError,
  sameAddress,
} from './common';
import { defaultExport, loadHardwareSdk } from './loader';
import { importBitBoxApi } from './sdk/bitbox';

type BitBoxCoin = 'btc' | 'tbtc' | 'rbtc';
type P2wpkhConfig = { simpleType: 'p2wpkh' };
type P2wpkhKeypath = { scriptConfig: P2wpkhConfig; keypath: string };

/** The part of `PairedBitBox` of `@bitboxswiss/bitbox-api` the signer uses. */
export interface PairedBitBoxLike {
  /** The firmware version, e.g. `9.29.0`. */
  version(): string;
  rootFingerprint(): Promise<string>;
  btcXpub(coin: BitBoxCoin, keypath: string, xpubType: 'xpub' | 'tpub', display: boolean): Promise<string>;
  btcAddress(coin: BitBoxCoin, keypath: string, scriptConfig: P2wpkhConfig, display: boolean): Promise<string>;
  btcSignPSBT(coin: BitBoxCoin, psbt: string, forceScriptConfig: P2wpkhKeypath, formatUnit: 'default'): Promise<string>;
  btcSignMessage(
    coin: BitBoxCoin,
    scriptConfig: P2wpkhKeypath,
    message: Uint8Array,
  ): Promise<{ sig: ArrayLike<number>; recid: number }>;
  close(): void;
}

interface BitBoxModule {
  bitbox02ConnectAuto(onClose?: () => void): Promise<{
    unlockAndPair(): Promise<{ getPairingCode(): string | undefined; waitConfirm(): Promise<PairedBitBoxLike> }>;
  }>;
}

export interface BitBox02SignerOptions extends HardwareSignerOptions {
  /**
   * Shows the pairing code of a new pairing; the user compares it with the code on the device. Not called when the
   * device was paired with this browser before.
   */
  onPairingCode?: (code: string) => void;
  /** The device was unplugged or closed the connection; not called for a `disconnect` of the caller. */
  onClose?: () => void;
}

/** The library's coin of each network: regtest is `rbtc`, the signet Mutinynet `tbtc` (`tb1` addresses). */
export const BITBOX_COINS: Readonly<Record<BitcoinNetwork, BitBoxCoin>> = Object.freeze({
  mainnet: 'btc',
  testnet4: 'tbtc',
  regtest: 'rbtc',
  mutinynet: 'tbtc',
});

/** The lowest firmware the signer works with; an older one is refused before anything is read. */
export const BITBOX_MIN_FIRMWARE = '9.29.0';

const P2WPKH: P2wpkhConfig = { simpleType: 'p2wpkh' };
/** Header of a compact message signature of a P2WPKH key (BIP-137), plus the recovery id. */
const P2WPKH_MESSAGE_HEADER = 39;

/** Whether `version` is at least {@link BITBOX_MIN_FIRMWARE}; a version that cannot be read is not. */
function firmwareSupported(version: unknown): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version));
  if (!match) return false;
  const minimum = BITBOX_MIN_FIRMWARE.split('.').map(Number);
  const own = match.slice(1).map(Number);
  const differs = own.findIndex((part, i) => part !== minimum[i]);
  return differs === -1 || own[differs] > minimum[differs];
}

/**
 * BitBox02 (Bitcoin-only and Multi edition) through `@bitboxswiss/bitbox-api` (WebHID in Chromium, otherwise the
 * BitBoxBridge on `localhost`). The first connection pairs the browser with the device (`onPairingCode`). The device
 * signs the PSBT with the account's script config forced to BIP-84 P2WPKH and shows outputs and fee; it recognizes
 * change by its derivation, so it gets a PSBT that names only the derivations checked here.
 *
 * A call that waits for the device ends with `hardware-device-error` when the caller disconnects and, with WebHID from
 * the moment the device was found, when it is unplugged; whatever the device answers later is dropped. A newer `connect`
 * replaces one that is still running, which ends the same way. With WebHID every connection closes the handle it opened
 * and no other one, also when it is given up before its pairing ended, and `connect` waits until the one before has
 * closed; `disconnect` ends that wait like any other. A connection given up while the browser still opens the device ends
 * at once, and the handle is closed as soon as it is open. The BitBoxBridge has no such handle: the library closes that
 * connection only once it is paired.
 */
export class BitBox02Signer implements HardwareBitcoinSigner {
  readonly device = 'bitbox02' as const;
  readonly bitcoinNetwork: BitcoinNetwork;
  readonly accountPath: string;
  private readonly target: HardwareAccountTarget;
  private readonly coin: BitBoxCoin;
  private connection?: BitBoxConnection<PairedBitBoxLike>;
  private open?: { account: BitcoinWatchAccount; paired: PairedBitBoxLike };
  /** Settles when every connection that ended so far has closed its device: what the next connection waits for. */
  private closing: Promise<unknown> = Promise.resolve();
  /** The same without a device the browser is still opening: what the end of a connection waits for. */
  private ending: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: BitBox02SignerOptions) {
    this.target = hardwareAccount(options);
    this.bitcoinNetwork = this.target.network;
    this.accountPath = this.target.path;
    this.coin = BITBOX_COINS[this.bitcoinNetwork];
  }

  async connect(): Promise<BitcoinWatchAccount> {
    // Current before the first wait: `disconnect` and a newer `connect` end this attempt from its first moment.
    const previous = this.connection;
    const connection: BitBoxConnection<PairedBitBoxLike> = new BitBoxConnection(() => this.closed(connection));
    this.connection = connection;
    this.open = undefined;
    if (previous) void this.shut(previous);
    try {
      // The browser refuses to open a device a second time. This wait ends with the connection, too.
      const { closing } = this;
      await connection.run(() => closing);
      const paired = await this.pair(connection);
      if (!firmwareSupported(await connection.run(async () => paired.version()))) {
        throw new HardwareWalletError(
          'hardware-firmware-outdated',
          `The BitBox02 needs firmware ${BITBOX_MIN_FIRMWARE} or newer`,
          this.device,
        );
      }
      const fingerprint = await connection.run(() => paired.rootFingerprint());
      const xpubType = this.bitcoinNetwork === 'mainnet' ? 'xpub' : 'tpub';
      const xpub = await connection.run(() => paired.btcXpub(this.coin, this.accountPath, xpubType, false));
      const account = deviceAccount(this.target, xpub, fingerprint);
      // Given up or unplugged since the last answer: no account of a connection that is over is published.
      connection.requireOpen();
      this.open = { account, paired };
      return account;
    } catch (error) {
      await this.shut(connection);
      throw error;
    }
  }

  account(): BitcoinWatchAccount | undefined {
    return this.open?.account;
  }

  async showAddress(chain: BitcoinChain, index: number): Promise<string> {
    const { connection, account, paired } = this.require();
    const { address: expected, path } = account.bitcoinAddress(chain, index);
    const shown = await connection.run(() => paired.btcAddress(this.coin, path, P2WPKH, true));
    if (!sameAddress(this.bitcoinNetwork, expected, shown)) throw addressMismatch(this.device, chain, index);
    return expected;
  }

  async signPsbt(psbtBase64: string, context: BitcoinPsbtSignContext): Promise<string> {
    const { connection, account, paired } = this.require();
    // The library reads the first derivation with the device's fingerprint: it gets the checked ones and no other.
    const { psbt } = deviceRequest(this.device, account, psbtBase64, context);
    const signed = await connection.run(() =>
      paired.btcSignPSBT(this.coin, psbt, { scriptConfig: P2WPKH, keypath: this.accountPath }, 'default'),
    );
    if (typeof signed !== 'string') {
      throw new HardwareWalletError('hardware-invalid-answer', 'The BitBox02 answered no PSBT', this.device);
    }
    return signed;
  }

  /**
   * Signs wallet-api's proof request for the connected account (`message` of `walletDeviceChallenge`) with the key of
   * its first receive address, `<account path>/0/0`, and answers the 65 byte signature in base64 (`signature` of
   * `bindWalletDevice`). A message of any other form, or for another registration, never reaches the device
   * (`hardware-invalid-message`). The signature is checked here before it is returned.
   */
  async signKeyProof(message: string): Promise<string> {
    const { connection, account, paired } = this.require();
    if (!isKeyProofMessage(message, account.descriptor())) {
      throw new HardwareWalletError('hardware-invalid-message', 'Not a proof request for this account', this.device);
    }
    const { address, path } = account.bitcoinAddress(0, 0);
    const answer = await connection.run(() =>
      paired.btcSignMessage(this.coin, { scriptConfig: P2WPKH, keypath: path }, utf8ToBytes(message)),
    );
    const signature = base64.encode(
      Uint8Array.from([P2WPKH_MESSAGE_HEADER + Number(answer?.recid), ...Array.from(answer?.sig ?? [])]),
    );
    if (!verifyBitcoinMessage(this.bitcoinNetwork, address, message, signature)) {
      throw new HardwareWalletError('hardware-invalid-answer', 'The BitBox02 answered another signature', this.device);
    }
    return signature;
  }

  async disconnect(): Promise<void> {
    if (this.connection) void this.shut(this.connection);
    await this.ending;
  }

  private async pair(connection: BitBoxConnection<PairedBitBoxLike>): Promise<PairedBitBoxLike> {
    const sdk = await connection.run(() =>
      loadHardwareSdk('bitbox', this.options.imports, importBitBoxApi, (module) =>
        [module, defaultExport(module)].find(
          (value): value is BitBoxModule =>
            typeof (value as Partial<BitBoxModule> | undefined)?.bitbox02ConnectAuto === 'function',
        ),
      ),
    );
    const device = await connection.run(() =>
      connection.open(() => sdk.bitbox02ConnectAuto(() => this.closed(connection))),
    );
    const pairing = await connection.run(() => device.unlockAndPair());
    const code = pairing.getPairingCode();
    if (code !== undefined) this.options.onPairingCode?.(code);
    return connection.run(async () => connection.pair(await pairing.waitConfirm()));
  }

  /** The browser or the library's close callback says that the device of `connection` is gone. */
  private closed(connection: BitBoxConnection<PairedBitBoxLike>): void {
    if (!connection.closed()) return;
    void this.shut(connection);
    this.options.onClose?.();
  }

  /** Ends and closes `connection`, and drops it when it is the current one; answers {@link ending}. */
  private shut(connection: BitBoxConnection<PairedBitBoxLike>): Promise<unknown> {
    if (this.connection === connection) {
      this.connection = undefined;
      this.open = undefined;
    }
    this.ending = Promise.all([this.ending, connection.close()]);
    this.closing = Promise.all([this.closing, connection.released()]);
    return this.ending;
  }

  private require(): {
    connection: BitBoxConnection<PairedBitBoxLike>;
    account: BitcoinWatchAccount;
    paired: PairedBitBoxLike;
  } {
    if (!this.connection || !this.open) {
      throw new HardwareWalletError('hardware-not-connected', 'Connect the device first', this.device);
    }
    return { connection: this.connection, ...this.open };
  }
}
