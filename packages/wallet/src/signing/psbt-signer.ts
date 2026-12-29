import type { BitcoinNetwork } from '../config/environment';
import type { BitcoinAccountInfo, KeyRing } from '../derivation/keyring';
import type { BitcoinPsbtKeys, BitcoinPsbtSummary } from './bitcoin-psbt';
import { signBitcoinPsbt } from './bitcoin-psbt';

/**
 * What a signer gets besides the PSBT: all of it was checked on this device before the signer is called. `BitcoinSend`
 * builds the PSBT itself from what it checked: one proven derivation per input and for the change, none elsewhere.
 */
export interface BitcoinPsbtSignContext {
  network: BitcoinNetwork;
  /** The account that signs: path, xpub and master fingerprint. */
  account: BitcoinAccountInfo;
  /** What the PSBT spends and pays, as the user confirmed it. */
  summary: BitcoinPsbtSummary;
  /** The path and public key of every input and of every own output that is known (the change always). */
  keys: BitcoinPsbtKeys;
}

/**
 * Signs a checked PSBT (base64, version 0) and returns it with the signatures (base64): `partialSig` entries, or
 * finalized P2WPKH witnesses. The caller takes only the signature of each input's own key from the answer and
 * verifies it (`finalizeSignedBitcoinPsbt`), so a signer cannot change what is paid. Private keys stay with the
 * signer: the key ring in memory ({@link KeyRingPsbtSigner}) or a hardware wallet (`@dfx.swiss/wallet/hardware`).
 */
export interface BitcoinPsbtSigner {
  signPsbt(psbtBase64: string, context: BitcoinPsbtSignContext): Promise<string>;
}

/** The passkey wallet's signer: the key ring of this device signs with `signBitcoinPsbt`. */
export class KeyRingPsbtSigner implements BitcoinPsbtSigner {
  constructor(
    private readonly keys: KeyRing,
    private readonly scan?: number,
  ) {}

  async signPsbt(psbtBase64: string): Promise<string> {
    return signBitcoinPsbt(this.keys, psbtBase64, this.scan).psbt;
  }
}
