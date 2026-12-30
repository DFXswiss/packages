import { base64 } from '@scure/base';
import type { BitcoinNetwork } from '../config/environment';
import { verifyBitcoinMessage } from '../signing/bitcoin-message';
import { isKeyProofMessage } from '../signing/key-proof';
import type { RequireLive } from '../signing/multisig-psbt';
import { utf8ToBytes } from '../util/bytes';
import { BITBOX_MIN_FIRMWARE, BitBoxConnection, firmwareOutdated } from './bitbox-connection';
import type { HardwareSignerOptions } from './common';
import { HardwareWalletError } from './common';
import { defaultExport, loadHardwareSdk } from './loader';
import { importBitBoxApi } from './sdk/bitbox';

export type BitBoxCoin = 'btc' | 'tbtc' | 'rbtc';

export type P2wpkhConfig = { simpleType: 'p2wpkh' };
export const P2WPKH: P2wpkhConfig = { simpleType: 'p2wpkh' };

/** The part of `PairedBitBox` of `@bitboxswiss/bitbox-api` every signer uses. */
export interface BitBoxBase {
  /** The firmware version, e.g. `9.29.0`. */
  version(): string;
  rootFingerprint(): Promise<string>;
  btcXpub(coin: BitBoxCoin, keypath: string, xpubType: 'xpub' | 'tpub', display: boolean): Promise<string>;
  btcSignMessage(
    coin: BitBoxCoin,
    scriptConfig: { scriptConfig: P2wpkhConfig; keypath: string },
    message: Uint8Array,
  ): Promise<{ sig: ArrayLike<number>; recid: number }>;
  close(): void;
}

interface BitBoxModule<P> {
  bitbox02ConnectAuto(onClose?: () => void): Promise<{
    unlockAndPair(): Promise<{ getPairingCode(): string | undefined; waitConfirm(): Promise<P> }>;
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
 * The connection part of the BitBox02 signers: `P` is what a signer uses of the paired device, `R` what it reads when it
 * connects. One signer has one connection at a time; see `BitBox02Signer` for what ends it.
 */
export abstract class BitBox02Device<P extends BitBoxBase, R> {
  readonly device = 'bitbox02' as const;
  protected readonly coin: BitBoxCoin;
  private connection?: BitBoxConnection<P>;
  private open?: { read: R; paired: P };
  /** Settles when every connection that ended so far has closed its device: what the next connection waits for. */
  private closing: Promise<unknown> = Promise.resolve();
  /** The same without a device the browser is still opening: what the end of a connection waits for. */
  private ending: Promise<unknown> = Promise.resolve();

  /** `bitcoinNetwork`: checked by the signer. */
  protected constructor(
    readonly bitcoinNetwork: BitcoinNetwork,
    private readonly deviceOptions: Pick<BitBox02SignerOptions, 'imports' | 'onPairingCode' | 'onClose'>,
  ) {
    this.coin = BITBOX_COINS[bitcoinNetwork];
  }

  async disconnect(): Promise<void> {
    if (this.connection) void this.shut(this.connection);
    await this.ending;
  }

  /** Opens and pairs the device, refuses an old firmware, and keeps what `read` answers while the device is connected. */
  protected async openDevice(read: (connection: BitBoxConnection<P>, paired: P) => Promise<R>): Promise<R> {
    // Current before the first wait: `disconnect` and a newer `connect` end this attempt from its first moment.
    const previous = this.connection;
    const connection: BitBoxConnection<P> = new BitBoxConnection(() => this.closed(connection));
    this.connection = connection;
    this.open = undefined;
    if (previous) void this.shut(previous);
    try {
      // The browser refuses to open a device a second time. This wait ends with the connection, too.
      const { closing } = this;
      await connection.run(() => closing);
      const paired = await this.pair(connection);
      if (!firmwareSupported(await connection.run(async () => paired.version()))) throw firmwareOutdated();
      const answer = await read(connection, paired);
      // Given up or unplugged since the last answer: nothing of a connection that is over is published.
      connection.requireOpen();
      this.open = { read: answer, paired };
      return answer;
    } catch (error) {
      await this.shut(connection);
      throw error;
    }
  }

  /** What was read when the device connected; undefined without a connected device. */
  protected connected(): R | undefined {
    return this.open?.read;
  }

  protected require(): { connection: BitBoxConnection<P>; read: R; paired: P } {
    if (!this.connection || !this.open) {
      throw new HardwareWalletError('hardware-not-connected', 'Connect the device first', this.device);
    }
    return { connection: this.connection, ...this.open };
  }

  /** The extended public key at `path`, asked without a screen on the device; `requireLive` as for a request of a send. */
  protected readXpub(
    connection: BitBoxConnection<P>,
    paired: P,
    path: string,
    requireLive?: RequireLive,
  ): Promise<string> {
    const xpubType = this.bitcoinNetwork === 'mainnet' ? 'xpub' : 'tpub';
    return connection.run(() => paired.btcXpub(this.coin, path, xpubType, false), requireLive);
  }

  /** The PSBT the device signed, still to be verified; any other answer than a text is refused. */
  protected signedPsbt(signed: unknown): string {
    if (typeof signed !== 'string') {
      throw new HardwareWalletError('hardware-invalid-answer', 'The BitBox02 answered no PSBT', this.device);
    }
    return signed;
  }

  /**
   * The signature (65 bytes, base64) of wallet-api's proof request `message` for the registration of `descriptor`, by the
   * P2WPKH key `signer`. A message of any other form, or for another registration, never reaches the device
   * (`hardware-invalid-message`). The signature is checked here before it is returned.
   */
  protected async signProof(
    { connection, paired }: { connection: BitBoxConnection<P>; paired: P },
    signer: { address: string; path: string },
    descriptor: string,
    message: string,
  ): Promise<string> {
    if (!isKeyProofMessage(message, descriptor)) {
      throw new HardwareWalletError('hardware-invalid-message', 'Not a proof request for this account', this.device);
    }
    const answer = await connection.run(() =>
      paired.btcSignMessage(this.coin, { scriptConfig: P2WPKH, keypath: signer.path }, utf8ToBytes(message)),
    );
    const signature = base64.encode(
      Uint8Array.from([P2WPKH_MESSAGE_HEADER + Number(answer?.recid), ...Array.from(answer?.sig ?? [])]),
    );
    if (!verifyBitcoinMessage(this.bitcoinNetwork, signer.address, message, signature)) {
      throw new HardwareWalletError('hardware-invalid-answer', 'The BitBox02 answered another signature', this.device);
    }
    return signature;
  }

  private async pair(connection: BitBoxConnection<P>): Promise<P> {
    const sdk = await connection.run(() =>
      loadHardwareSdk('bitbox', this.deviceOptions.imports, importBitBoxApi, (module) =>
        [module, defaultExport(module)].find(
          (value): value is BitBoxModule<P> =>
            typeof (value as Partial<BitBoxModule<P>> | undefined)?.bitbox02ConnectAuto === 'function',
        ),
      ),
    );
    const device = await connection.run(() =>
      connection.open(() => sdk.bitbox02ConnectAuto(() => this.closed(connection))),
    );
    const pairing = await connection.run(() => device.unlockAndPair());
    const code = pairing.getPairingCode();
    if (code !== undefined) this.deviceOptions.onPairingCode?.(code);
    return connection.run(async () => connection.pair(await pairing.waitConfirm()));
  }

  /** The browser or the library's close callback says that the device of `connection` is gone. */
  private closed(connection: BitBoxConnection<P>): void {
    if (!connection.closed()) return;
    void this.shut(connection);
    this.deviceOptions.onClose?.();
  }

  /** Ends and closes `connection`, and drops it when it is the current one; answers {@link ending}. */
  private shut(connection: BitBoxConnection<P>): Promise<unknown> {
    if (this.connection === connection) {
      this.connection = undefined;
      this.open = undefined;
    }
    this.ending = Promise.all([this.ending, connection.close()]);
    this.closing = Promise.all([this.closing, connection.released()]);
    return this.ending;
  }
}
