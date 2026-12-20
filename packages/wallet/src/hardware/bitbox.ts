import type { BitcoinNetwork } from '../config/environment';
import type { BitcoinChain } from '../derivation/bitcoin-keys';
import type { BitcoinWatchAccount } from '../derivation/watch-account';
import type { BitcoinPsbtSignContext } from '../signing/psbt-signer';
import type { HardwareAccountTarget, HardwareBitcoinSigner, HardwareSignerOptions } from './common';
import {
  addressMismatch,
  checkContext,
  deviceAccount,
  deviceCall,
  hardwareAccount,
  HardwareWalletError,
  sameAddress,
} from './common';
import { defaultExport, loadHardwareSdk } from './loader';
import { importBitBoxApi } from './sdk/bitbox';

type BitBoxCoin = 'btc' | 'tbtc' | 'rbtc';
type P2wpkhConfig = { simpleType: 'p2wpkh' };

/** The part of `PairedBitBox` of `bitbox-api` the signer uses. */
export interface PairedBitBoxLike {
  rootFingerprint(): Promise<string>;
  btcXpub(coin: BitBoxCoin, keypath: string, xpubType: 'xpub' | 'tpub', display: boolean): Promise<string>;
  btcAddress(coin: BitBoxCoin, keypath: string, scriptConfig: P2wpkhConfig, display: boolean): Promise<string>;
  btcSignPSBT(
    coin: BitBoxCoin,
    psbt: string,
    forceScriptConfig: { scriptConfig: P2wpkhConfig; keypath: string },
    formatUnit: 'default',
  ): Promise<string>;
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
  /** The device was unplugged or closed the connection. */
  onClose?: () => void;
}

/** bitbox-api's coin of each network: regtest is `rbtc`, the signet Mutinynet `tbtc` (`tb1` addresses). */
export const BITBOX_COINS: Readonly<Record<BitcoinNetwork, BitBoxCoin>> = Object.freeze({
  mainnet: 'btc',
  testnet4: 'tbtc',
  regtest: 'rbtc',
  mutinynet: 'tbtc',
});

const P2WPKH: P2wpkhConfig = { simpleType: 'p2wpkh' };

/** bitbox-api reports errors as `{ code, message }`; these codes are a refusal on the device. */
function cancelled(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === 'user-abort' || code === 'bitbox-user-abort';
}

/**
 * BitBox02 (Bitcoin-only and Multi edition) through `bitbox-api` (WebAssembly; WebHID in Chromium, otherwise the
 * BitBoxBridge on `localhost`). The first connection pairs the browser with the device (`onPairingCode`). The device
 * signs the PSBT with the account's script config forced to BIP-84 P2WPKH and shows outputs and fee; it recognizes
 * change by its derivation.
 */
export class BitBox02Signer implements HardwareBitcoinSigner {
  readonly device = 'bitbox02' as const;
  readonly bitcoinNetwork: BitcoinNetwork;
  readonly accountPath: string;
  private readonly target: HardwareAccountTarget;
  private readonly coin: BitBoxCoin;
  private paired?: PairedBitBoxLike;
  private connected?: BitcoinWatchAccount;

  constructor(private readonly options: BitBox02SignerOptions) {
    this.target = hardwareAccount(options);
    this.bitcoinNetwork = this.target.network;
    this.accountPath = this.target.path;
    this.coin = BITBOX_COINS[this.bitcoinNetwork];
  }

  async connect(): Promise<BitcoinWatchAccount> {
    await this.disconnect();
    const sdk = await loadHardwareSdk('bitbox', this.options.imports, importBitBoxApi, (module) =>
      [module, defaultExport(module)].find(
        (value): value is BitBoxModule =>
          typeof (value as Partial<BitBoxModule> | undefined)?.bitbox02ConnectAuto === 'function',
      ),
    );
    const device = await deviceCall(this.device, () => sdk.bitbox02ConnectAuto(this.options.onClose), cancelled);
    const pairing = await deviceCall(this.device, () => device.unlockAndPair(), cancelled);
    const code = pairing.getPairingCode();
    if (code !== undefined) this.options.onPairingCode?.(code);
    const paired = await deviceCall(this.device, () => pairing.waitConfirm(), cancelled);
    try {
      const fingerprint = await deviceCall(this.device, () => paired.rootFingerprint(), cancelled);
      const xpubType = this.bitcoinNetwork === 'mainnet' ? 'xpub' : 'tpub';
      const xpub = await deviceCall(
        this.device,
        () => paired.btcXpub(this.coin, this.accountPath, xpubType, false),
        cancelled,
      );
      this.connected = deviceAccount(this.target, xpub, fingerprint);
      this.paired = paired;
      return this.connected;
    } catch (error) {
      paired.close();
      throw error;
    }
  }

  account(): BitcoinWatchAccount | undefined {
    return this.connected;
  }

  async showAddress(chain: BitcoinChain, index: number): Promise<string> {
    const { account, paired } = this.require();
    const { address: expected, path } = account.bitcoinAddress(chain, index);
    const shown = await deviceCall(this.device, () => paired.btcAddress(this.coin, path, P2WPKH, true), cancelled);
    if (!sameAddress(this.bitcoinNetwork, expected, shown)) throw addressMismatch(this.device, chain, index);
    return expected;
  }

  async signPsbt(psbtBase64: string, context: BitcoinPsbtSignContext): Promise<string> {
    const { account, paired } = this.require();
    checkContext(this.device, account, context);
    const signed = await deviceCall(
      this.device,
      () => paired.btcSignPSBT(this.coin, psbtBase64, { scriptConfig: P2WPKH, keypath: this.accountPath }, 'default'),
      cancelled,
    );
    if (typeof signed !== 'string') {
      throw new HardwareWalletError('hardware-invalid-answer', 'The BitBox02 answered no PSBT', this.device);
    }
    return signed;
  }

  async disconnect(): Promise<void> {
    const paired = this.paired;
    this.paired = undefined;
    this.connected = undefined;
    try {
      paired?.close();
    } catch {
      // Closing is best effort: the device may be gone already.
    }
  }

  private require(): { account: BitcoinWatchAccount; paired: PairedBitBoxLike } {
    if (!this.paired || !this.connected) {
      throw new HardwareWalletError('hardware-not-connected', 'Connect the device first', this.device);
    }
    return { account: this.connected, paired: this.paired };
  }
}
