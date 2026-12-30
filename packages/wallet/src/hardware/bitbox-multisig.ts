import { HDKey } from '@scure/bip32';
import type { BitcoinChain } from '../derivation/bitcoin-keys';
import { BITCOIN_BIP32_VERSIONS, multisigAccountPath } from '../derivation/bitcoin-keys';
import { checkNetwork } from '../derivation/keyring';
import type { MultisigKey, MultisigWallet } from '../multisig/multisig-wallet';
import { MULTISIG_THRESHOLD } from '../multisig/multisig-wallet';
import type { MultisigSignContext, RequireLive } from '../signing/multisig-psbt';
import { requestedMultisigPsbt } from '../signing/multisig-psbt';
import type { MultisigKeyProof, MultisigSigner } from '../signing/multisig-signer';
import { multisigProofAddress } from '../signing/multisig-signer';
import type { BitBoxConnection } from './bitbox-connection';
import type { BitBox02SignerOptions, BitBoxBase, BitBoxCoin } from './bitbox-device';
import { BitBox02Device } from './bitbox-device';
import { addressMismatch, HardwareWalletError } from './common';

/** The library's script configuration of a multisig account. */
interface MultisigConfig {
  multisig: { threshold: number; xpubs: string[]; ourXpubIndex: number; scriptType: 'p2wsh' };
}

/** The part of `PairedBitBox` of `@bitboxswiss/bitbox-api` the multisig signer uses. */
export interface MultisigPairedBitBoxLike extends BitBoxBase {
  btcIsScriptConfigRegistered(coin: BitBoxCoin, scriptConfig: MultisigConfig, keypathAccount: string): Promise<boolean>;
  btcRegisterScriptConfig(
    coin: BitBoxCoin,
    scriptConfig: MultisigConfig,
    keypathAccount: string,
    xpubType: 'autoXpubTpub',
    name: string,
  ): Promise<void>;
  btcAddress(coin: BitBoxCoin, keypath: string, scriptConfig: MultisigConfig, display: boolean): Promise<string>;
  btcSignPSBT(
    coin: BitBoxCoin,
    psbt: string,
    forceScriptConfig: { scriptConfig: MultisigConfig; keypath: string },
    formatUnit: 'default',
  ): Promise<string>;
}

/** As for `BitBox02Signer`, without an account: a new wallet takes account 0, any other names the paths of its keys. */
export type BitBox02MultisigSignerOptions = Omit<BitBox02SignerOptions, 'account'>;

/** The connected device as one key of a wallet. */
interface Member {
  connection: BitBoxConnection<MultisigPairedBitBoxLike>;
  paired: MultisigPairedBitBoxLike;
  key: MultisigKey;
  config: MultisigConfig;
}

const FINGERPRINT = /^[0-9a-f]{8}$/;

/**
 * BitBox02 as one key of a 2-of-3 multisig wallet (`MultisigWallet`), over the same connection as `BitBox02Signer`: it
 * pairs the same way, refuses the same firmware, and ends every pending call the same way when the device is unplugged or
 * the caller disconnects.
 *
 * The device has to hold the wallet before it shows an address or signs a payment: {@link register} asks it and has the
 * user confirm the threshold and the three keys there, once per device. Every method with a wallet first finds the key of
 * the device in it; a device that is none of the three is `hardware-account-mismatch`.
 *
 * One method can take several requests to the device. Each is made only while the connection is open and, in a
 * `MultisigSend`, while the send goes on (`requireLive`).
 */
export class BitBox02MultisigSigner
  extends BitBox02Device<MultisigPairedBitBoxLike, MultisigKey>
  implements MultisigSigner
{
  constructor(options: BitBox02MultisigSignerOptions) {
    super(checkNetwork(options?.bitcoinNetwork, options?.gate), options);
  }

  /** Opens the device and reads the key a new wallet takes of it: `m/48'/coin'/0'/2'` with the master fingerprint. */
  connect(): Promise<MultisigKey> {
    return this.openDevice(async (connection, paired) => {
      const fingerprint = await connection.run(() => paired.rootFingerprint());
      const path = multisigAccountPath(this.bitcoinNetwork);
      const xpub = await this.readXpub(connection, paired, path);
      if (typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint) || !this.isAccountKey(xpub)) {
        throw new HardwareWalletError('hardware-invalid-answer', 'The BitBox02 answered no multisig key', this.device);
      }
      return Object.freeze({ fingerprint, path, xpub });
    });
  }

  /** The key {@link connect} read, or undefined without a connected device. */
  key(): MultisigKey | undefined {
    return this.connected();
  }

  /**
   * The key of `wallet` the connected device holds: the one with its master fingerprint, when the device has that key at
   * the path the wallet names. Undefined when the device is none of the three. Asks the device without a screen.
   */
  async multisigKey(wallet: MultisigWallet, requireLive?: RequireLive): Promise<MultisigKey | undefined> {
    return (await this.find(wallet, requireLive))?.key;
  }

  /**
   * Has the device hold `wallet` under the name `DFX Multisig <checksum>`: it shows the threshold and the three keys, and
   * the user confirms (`hardware-cancelled` when they refuse). A device that holds it already, under any name, asks
   * nothing.
   */
  async register(wallet: MultisigWallet, requireLive?: RequireLive): Promise<void> {
    await this.registered(await this.member(wallet, requireLive), wallet, requireLive);
  }

  /**
   * Shows the receive (0) or change (1) address `index` of `wallet` on the device and returns it after it matched the
   * address derived here (`hardware-address-mismatch` otherwise). A device that does not hold the wallet yet registers it
   * first ({@link register}).
   */
  async showAddress(wallet: MultisigWallet, chain: BitcoinChain, index: number): Promise<string> {
    const { address: expected } = wallet.address(chain, index);
    const member = await this.member(wallet);
    await this.registered(member, wallet);
    const { connection, paired, key, config } = member;
    const shown = await connection.run(() =>
      paired.btcAddress(this.coin, `${key.path}/${chain}/${index}`, config, true),
    );
    if (shown !== expected) throw addressMismatch(this.device, chain, index);
    return expected;
  }

  /**
   * Has the device sign a payment of a wallet it holds ({@link register}); it shows the recipient, the amount and the fee.
   * The device gets a PSBT built anew here from what was checked, never one that is another payment than the `summary` of
   * the context (`prepare-mismatch`). Its answer is still to be verified, as `MultisigSend` does it.
   */
  async signPsbt(psbtBase64: string, context: MultisigSignContext): Promise<string> {
    const { wallet, requireLive } = context;
    const psbt = requestedMultisigPsbt(psbtBase64, context);
    const { connection, paired, key, config } = await this.member(wallet, requireLive);
    const signed = await connection.run(
      () => paired.btcSignPSBT(this.coin, psbt, { scriptConfig: config, keypath: key.path }, 'default'),
      requireLive,
    );
    return this.signedPsbt(signed);
  }

  /**
   * Signs wallet-api's proof request for the registration of `wallet` (`message` of `ultraDescriptorChallenge`) with the
   * key of the device at `<its account path>/0/0`; the device shows the message. A message of any other form, or for
   * another registration, never reaches the device (`hardware-invalid-message`). The signature is checked before it is
   * returned.
   */
  async signKeyProof(wallet: MultisigWallet, message: string): Promise<MultisigKeyProof> {
    const member = await this.member(wallet);
    const signer = multisigProofAddress(wallet, member.key);
    const signature = await this.signProof(member, signer, wallet.descriptor, message);
    return { fingerprint: member.key.fingerprint, signature };
  }

  private async registered(
    { connection, paired, key, config }: Member,
    wallet: MultisigWallet,
    requireLive?: RequireLive,
  ): Promise<void> {
    const known = await connection.run(
      () => paired.btcIsScriptConfigRegistered(this.coin, config, key.path),
      requireLive,
    );
    if (known === true) return;
    const name = `DFX Multisig ${wallet.checksum}`;
    await connection.run(
      () => paired.btcRegisterScriptConfig(this.coin, config, key.path, 'autoXpubTpub', name),
      requireLive,
    );
  }

  private async member(wallet: MultisigWallet, requireLive?: RequireLive): Promise<Member> {
    const member = await this.find(wallet, requireLive);
    if (!member) {
      throw new HardwareWalletError(
        'hardware-account-mismatch',
        'This BitBox02 is not part of this wallet',
        this.device,
      );
    }
    return member;
  }

  private async find(wallet: MultisigWallet, requireLive?: RequireLive): Promise<Member | undefined> {
    const { connection, paired, read: own } = this.require();
    if (wallet.network !== this.bitcoinNetwork) return undefined;
    const position = wallet.keys.findIndex(({ fingerprint }) => fingerprint === own.fingerprint);
    if (position < 0) return undefined;
    const key = wallet.keys[position];
    // A fingerprint is no proof of a key: the device has to have the very key at the path.
    const xpub = key.path === own.path ? own.xpub : await this.readXpub(connection, paired, key.path, requireLive);
    if (xpub !== key.xpub) return undefined;
    const xpubs = wallet.keys.map((each) => each.xpub);
    const multisig = { threshold: MULTISIG_THRESHOLD, xpubs, ourXpubIndex: position, scriptType: 'p2wsh' as const };
    return { connection, paired, key, config: { multisig } };
  }

  /** An extended public key of the network, four levels deep; `MultisigWallet` checks the rest. */
  private isAccountKey(xpub: string): boolean {
    try {
      const node = HDKey.fromExtendedKey(xpub, BITCOIN_BIP32_VERSIONS[this.bitcoinNetwork]);
      return node.depth === 4 && !node.privateKey;
    } catch {
      return false;
    }
  }
}
