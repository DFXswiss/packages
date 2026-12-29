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
  checkContext,
  deviceAccount,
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
 * change by its derivation.
 *
 * A call that waits for the device ends with `hardware-device-error` when the device is unplugged and when the caller
 * disconnects; whatever the device answers later is dropped. The same device connects again afterwards. A newer
 * `connect` replaces one that is still running, which ends the same way. Only the device this signer opened is closed,
 * never one of another signer or of the page.
 */
export class BitBox02Signer implements HardwareBitcoinSigner {
  readonly device = 'bitbox02' as const;
  readonly bitcoinNetwork: BitcoinNetwork;
  readonly accountPath: string;
  private readonly target: HardwareAccountTarget;
  private readonly coin: BitBoxCoin;
  private connection?: BitBoxConnection<PairedBitBoxLike>;
  private open?: { account: BitcoinWatchAccount; paired: PairedBitBoxLike };

  constructor(private readonly options: BitBox02SignerOptions) {
    this.target = hardwareAccount(options);
    this.bitcoinNetwork = this.target.network;
    this.accountPath = this.target.path;
    this.coin = BITBOX_COINS[this.bitcoinNetwork];
  }

  async connect(): Promise<BitcoinWatchAccount> {
    // Current before the first wait: `disconnect` and a newer `connect` end this attempt from its first moment.
    const previous = this.connection;
    const connection = new BitBoxConnection<PairedBitBoxLike>();
    this.connection = connection;
    this.open = undefined;
    try {
      await previous?.close();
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
      // One that ended already is closed; a newer connection may hold the device by now.
      if (this.forget(connection)) await connection.close();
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
    checkContext(this.device, account, context);
    const signed = await connection.run(() =>
      paired.btcSignPSBT(this.coin, psbtBase64, { scriptConfig: P2WPKH, keypath: this.accountPath }, 'default'),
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
    const connection = this.connection;
    if (!connection) return;
    this.forget(connection);
    await connection.close();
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

  /** The library's close callback of `connection`. */
  private closed(connection: BitBoxConnection<PairedBitBoxLike>): void {
    if (!connection.closed()) return;
    this.forget(connection);
    this.options.onClose?.();
  }

  /** Drops `connection` when it is the current one, and answers whether it was. */
  private forget(connection: BitBoxConnection<PairedBitBoxLike>): boolean {
    if (this.connection !== connection) return false;
    this.connection = undefined;
    this.open = undefined;
    return true;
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
