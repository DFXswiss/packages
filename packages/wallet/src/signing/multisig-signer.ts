import { p2wpkhAddress } from '../derivation/bitcoin-keys';
import type { KeyRing } from '../derivation/keyring';
import { withPrivateKey } from '../derivation/keyring';
import type { MultisigAddress, MultisigKey, MultisigWallet } from '../multisig/multisig-wallet';
import { WalletError } from '../util/errors';
import { signBitcoinMessageBip137 } from './bitcoin-message';
import { isKeyProofMessage } from './key-proof';
import type { MultisigSignContext, RequireLive } from './multisig-psbt';
import { requestedMultisigPsbt, signMultisigPsbt, walletKeyOf } from './multisig-psbt';

/**
 * One key of a multisig wallet that can sign: the open wallet ({@link KeyRingMultisigSigner}) or a hardware wallet
 * (`BitBox02MultisigSigner` of `@dfx.swiss/wallet/hardware/bitbox02`). `MultisigSend` asks one after the other.
 *
 * `requireLive` throws once the send was ended or cancelled. A signer that waits during a call asks it right before each
 * further request to its device and before it signs, so nothing new starts for a payment that is given up.
 */
export interface MultisigSigner {
  /** The key of `wallet` this signer holds, or undefined when it holds none of the three. */
  multisigKey(wallet: MultisigWallet, requireLive?: RequireLive): Promise<MultisigKey | undefined>;
  /** Makes the wallet known to a device that has to hold it before it signs; asks nothing when it does already. */
  register?(wallet: MultisigWallet, requireLive?: RequireLive): Promise<void>;
  /**
   * Signs a checked PSBT (base64, version 0) and answers it with a `partialSig` of its key for every input. The caller
   * takes only these, each verified, so a signer cannot change what is paid.
   */
  signPsbt(psbtBase64: string, context: MultisigSignContext): Promise<string>;
}

/**
 * The key of the open wallet as a signer of configuration B: it signs without a prompt of its own. A PSBT that is another
 * payment than the `summary` of its context is `prepare-mismatch` and never signed.
 */
export class KeyRingMultisigSigner implements MultisigSigner {
  constructor(private readonly keys: KeyRing) {}

  async multisigKey(wallet: MultisigWallet): Promise<MultisigKey | undefined> {
    const key = this.keys.bitcoinMultisigAccount();
    return wallet.network === this.keys.bitcoinNetwork && wallet.position(key) >= 0 ? key : undefined;
  }

  async signPsbt(psbtBase64: string, context: MultisigSignContext): Promise<string> {
    const { wallet, requireLive } = context;
    walletKeyOf(this.keys, wallet);
    const psbt = requestedMultisigPsbt(psbtBase64, context);
    requireLive?.();
    return signMultisigPsbt(this.keys, wallet, psbt);
  }
}

/** One entry of `proofs` of `ultraRegisterDescriptor`: which key signed, and its signature. */
export interface MultisigKeyProof {
  /** The master fingerprint of the key. */
  fingerprint: string;
  /** The compact 65 byte signature of a Bitcoin signed message, base64. */
  signature: string;
}

/** The P2WPKH address of `key` at `<account path>/0/0`, whose key signs the proof, and its path. */
export function multisigProofAddress(wallet: MultisigWallet, key: MultisigKey): { address: string; path: string } {
  const { keys } = wallet.address(0, 0);
  const { path, publicKey } = keys.find((own) => own.fingerprint === key.fingerprint) as MultisigAddress['keys'][0];
  return { address: p2wpkhAddress(publicKey, wallet.network), path };
}

/**
 * Signs wallet-api's proof request for the registration of `wallet` (`message` of `ultraDescriptorChallenge`) with the
 * key of the open wallet, at `m/48'/coin'/0'/2'/0/0`. A wallet that does not hold this key is
 * `multisig-wallet-key-missing`. A message in any other form than `DFX Web Wallet key proof <checksum> <nonce>`, or with
 * another checksum than the one this package computed for `wallet`, is `invalid-message` and never signed.
 */
export function signMultisigKeyProof(keys: KeyRing, wallet: MultisigWallet, message: string): MultisigKeyProof {
  const { fingerprint } = walletKeyOf(keys, wallet);
  if (!isKeyProofMessage(message, wallet.descriptor)) {
    throw new WalletError('invalid-message', 'Not a proof request for this wallet');
  }
  const signature = withPrivateKey(keys, { family: 'multisig', chain: 0, index: 0 }, (privateKey) =>
    signBitcoinMessageBip137(message, privateKey),
  );
  return { fingerprint, signature };
}
