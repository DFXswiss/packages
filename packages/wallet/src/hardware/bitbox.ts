import type { BitcoinChain } from '../derivation/bitcoin-keys';
import type { BitcoinWatchAccount } from '../derivation/watch-account';
import type { BitcoinPsbtSignContext } from '../signing/psbt-signer';
import { BITBOX_MIN_FIRMWARE } from './bitbox-connection';
import type { BitBox02SignerOptions, BitBoxBase, BitBoxCoin, P2wpkhConfig } from './bitbox-device';
import { BITBOX_COINS, BitBox02Device, P2WPKH } from './bitbox-device';
import type { HardwareAccountTarget, HardwareBitcoinSigner } from './common';
import { addressMismatch, deviceAccount, deviceRequest, hardwareAccount, sameAddress } from './common';

export { BITBOX_COINS, BITBOX_MIN_FIRMWARE };
export type { BitBox02SignerOptions };
export { BitBox02MultisigSigner } from './bitbox-multisig';
export type { BitBox02MultisigSignerOptions, MultisigPairedBitBoxLike } from './bitbox-multisig';

/** The part of `PairedBitBox` of `@bitboxswiss/bitbox-api` the signer of a single-key account uses. */
export interface PairedBitBoxLike extends BitBoxBase {
  btcAddress(coin: BitBoxCoin, keypath: string, scriptConfig: P2wpkhConfig, display: boolean): Promise<string>;
  btcSignPSBT(
    coin: BitBoxCoin,
    psbt: string,
    forceScriptConfig: { scriptConfig: P2wpkhConfig; keypath: string },
    formatUnit: 'default',
  ): Promise<string>;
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
export class BitBox02Signer
  extends BitBox02Device<PairedBitBoxLike, BitcoinWatchAccount>
  implements HardwareBitcoinSigner
{
  readonly accountPath: string;
  private readonly target: HardwareAccountTarget;

  constructor(options: BitBox02SignerOptions) {
    const target = hardwareAccount(options);
    super(target.network, options);
    this.target = target;
    this.accountPath = target.path;
  }

  connect(): Promise<BitcoinWatchAccount> {
    return this.openDevice(async (connection, paired) => {
      const fingerprint = await connection.run(() => paired.rootFingerprint());
      return deviceAccount(this.target, await this.readXpub(connection, paired, this.accountPath), fingerprint);
    });
  }

  account(): BitcoinWatchAccount | undefined {
    return this.connected();
  }

  async showAddress(chain: BitcoinChain, index: number): Promise<string> {
    const { connection, read: account, paired } = this.require();
    const { address: expected, path } = account.bitcoinAddress(chain, index);
    const shown = await connection.run(() => paired.btcAddress(this.coin, path, P2WPKH, true));
    if (!sameAddress(this.bitcoinNetwork, expected, shown)) throw addressMismatch(this.device, chain, index);
    return expected;
  }

  async signPsbt(psbtBase64: string, context: BitcoinPsbtSignContext): Promise<string> {
    const { connection, read: account, paired } = this.require();
    // The library reads the first derivation with the device's fingerprint: it gets the checked ones and no other.
    const { psbt } = deviceRequest(this.device, account, psbtBase64, context);
    const signed = await connection.run(() =>
      paired.btcSignPSBT(this.coin, psbt, { scriptConfig: P2WPKH, keypath: this.accountPath }, 'default'),
    );
    return this.signedPsbt(signed);
  }

  /**
   * Signs wallet-api's proof request for the connected account (`message` of `walletDeviceChallenge`) with the key of
   * its first receive address, `<account path>/0/0`, and answers the 65 byte signature in base64 (`signature` of
   * `bindWalletDevice`). A message of any other form, or for another registration, never reaches the device
   * (`hardware-invalid-message`). The signature is checked here before it is returned.
   */
  async signKeyProof(message: string): Promise<string> {
    const device = this.require();
    const { read: account } = device;
    return this.signProof(device, account.bitcoinAddress(0, 0), account.descriptor(), message);
  }
}
