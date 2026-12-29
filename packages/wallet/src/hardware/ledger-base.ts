import { base64 } from '@scure/base';
import { Transaction } from '@scure/btc-signer';
import type { BitcoinNetwork } from '../config/environment';
import type { BitcoinChain } from '../derivation/bitcoin-keys';
import type { BitcoinWatchAccount } from '../derivation/watch-account';
import type { BitcoinPsbtSignContext } from '../signing/psbt-signer';
import { isBytes } from '../util/bytes';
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
import { importLedgerBitcoin } from './sdk/ledger-app';

/** The part of a Ledger transport (`@ledgerhq/hw-transport-webhid`, `-web-ble`) the signer uses. */
export interface LedgerTransportLike {
  close(): Promise<void>;
}

/** A partial signature of the Bitcoin app: DER with the SIGHASH byte; `tapleafHash` only for taproot. */
export interface LedgerPartialSignature {
  pubkey: Uint8Array;
  signature: Uint8Array;
  tapleafHash?: Uint8Array;
}

/** The part of `AppClient` of `ledger-bitcoin` the signer uses. */
export interface LedgerAppClientLike {
  getMasterFingerprint(): Promise<string>;
  getExtendedPubkey(path: string, display?: boolean): Promise<string>;
  getWalletAddress(
    policy: unknown,
    walletHMAC: null,
    change: number,
    addressIndex: number,
    display: boolean,
  ): Promise<string>;
  signPsbt(psbt: string, policy: unknown, walletHMAC: null): Promise<[number, LedgerPartialSignature][]>;
}

interface LedgerBitcoinModule {
  AppClient: new (transport: LedgerTransportLike) => LedgerAppClientLike;
  DefaultWalletPolicy: new (template: 'wpkh(@0/**)', key: string) => unknown;
}

interface LedgerTransportClass {
  create(): Promise<LedgerTransportLike>;
}

export type LedgerSignerOptions = HardwareSignerOptions;

/** Ledger status words of a refusal on the device: denied by the user, or the device locked meanwhile. */
const LEDGER_CANCELLED = new Set([0x6985, 0x5501]);

function cancelled(error: unknown): boolean {
  return LEDGER_CANCELLED.has((error as { statusCode?: unknown } | null | undefined)?.statusCode as number);
}

/**
 * Ledger (Nano S Plus, Nano X, Stax, Flex) with the Bitcoin app 2.1 or later (`ledger-bitcoin`, standard wallet
 * policy `wpkh(@0/**)`; no registration). Mainnet needs the app "Bitcoin", testnet4, Mutinynet and regtest the app
 * "Bitcoin Test", which shows regtest addresses with the prefix `tb1`. The app needs every input's previous transaction and
 * the BIP-32 derivation of inputs and change in the PSBT; it shows the outputs that are not change and the fee.
 *
 * The transport is the subclass's: `LedgerSigner` (`@dfx.swiss/wallet/hardware/ledger`) over WebHID (USB, Chromium on
 * the desktop), `LedgerBleSigner` (`@dfx.swiss/wallet/hardware/ledger-ble`) over Web Bluetooth (Nano X, Stax, Flex;
 * also Chrome on Android). This module imports no transport, so each subpath bundles only its own transport SDK.
 */
export abstract class LedgerBaseSigner implements HardwareBitcoinSigner {
  readonly device = 'ledger' as const;
  readonly bitcoinNetwork: BitcoinNetwork;
  readonly accountPath: string;
  private readonly target: HardwareAccountTarget;
  private session?: { transport: LedgerTransportLike; client: LedgerAppClientLike; policy: unknown };
  private connected?: BitcoinWatchAccount;

  constructor(private readonly options: LedgerSignerOptions) {
    this.target = hardwareAccount(options);
    this.bitcoinNetwork = this.target.network;
    this.accountPath = this.target.path;
  }

  /** The transport SDK: WebHID in `LedgerSigner`, Web Bluetooth in `LedgerBleSigner`. */
  protected abstract transportSdk(): { sdk: 'ledgerWebHid' | 'ledgerWebBle'; load: () => Promise<unknown> };

  async connect(): Promise<BitcoinWatchAccount> {
    await this.disconnect();
    const { sdk, load } = this.transportSdk();
    const Transport = await loadHardwareSdk(sdk, this.options.imports, load, (module) => {
      const value = defaultExport(module) as Partial<LedgerTransportClass> | undefined;
      return typeof value?.create === 'function' ? (value as LedgerTransportClass) : undefined;
    });
    const lib = await loadHardwareSdk('ledgerBitcoin', this.options.imports, importLedgerBitcoin, (module) => {
      const value = module as Partial<LedgerBitcoinModule> | undefined;
      return typeof value?.AppClient === 'function' && typeof value.DefaultWalletPolicy === 'function'
        ? (value as LedgerBitcoinModule)
        : undefined;
    });
    const transport = await deviceCall(this.device, () => Transport.create(), cancelled);
    try {
      const client = new lib.AppClient(transport);
      const fingerprint = await deviceCall(this.device, () => client.getMasterFingerprint(), cancelled);
      const xpub = await deviceCall(this.device, () => client.getExtendedPubkey(this.accountPath, false), cancelled);
      const account = deviceAccount(this.target, xpub, fingerprint);
      const { fingerprint: fpr, path, xpub: key } = account.bitcoinAccount();
      const policy = new lib.DefaultWalletPolicy('wpkh(@0/**)', `[${fpr}${path.slice(1)}]${key}`);
      this.session = { transport, client, policy };
      this.connected = account;
      return account;
    } catch (error) {
      await transport.close().catch(() => undefined);
      throw error;
    }
  }

  account(): BitcoinWatchAccount | undefined {
    return this.connected;
  }

  async showAddress(chain: BitcoinChain, index: number): Promise<string> {
    const { account, session } = this.require();
    const expected = account.bitcoinAddress(chain, index).address;
    const shown = await deviceCall(
      this.device,
      () => session.client.getWalletAddress(session.policy, null, chain, index, true),
      cancelled,
    );
    if (!sameAddress(this.bitcoinNetwork, expected, shown)) throw addressMismatch(this.device, chain, index);
    return expected;
  }

  async signPsbt(psbtBase64: string, context: BitcoinPsbtSignContext): Promise<string> {
    const { account, session } = this.require();
    const { psbt } = deviceRequest(this.device, account, psbtBase64, context);
    const signatures = await deviceCall(
      this.device,
      () => session.client.signPsbt(psbt, session.policy, null),
      cancelled,
    );
    const tx = Transaction.fromPSBT(base64.decode(psbt));
    if (!Array.isArray(signatures)) throw this.invalidAnswer();
    for (const entry of signatures) {
      const [index, signature] = Array.isArray(entry) ? entry : [];
      if (
        !Number.isSafeInteger(index) ||
        (index as number) < 0 ||
        (index as number) >= tx.inputsLength ||
        !isBytes(signature?.pubkey) ||
        !isBytes(signature?.signature) ||
        signature?.tapleafHash !== undefined
      ) {
        throw this.invalidAnswer();
      }
      const sig = signature as LedgerPartialSignature;
      // Only the signature is taken over; `finalizeSignedBitcoinPsbt` verifies it against the input's own key.
      try {
        tx.updateInput(
          index as number,
          { partialSig: [[Uint8Array.from(sig.pubkey), Uint8Array.from(sig.signature)]] },
          true,
        );
      } catch {
        throw this.invalidAnswer();
      }
    }
    return base64.encode(tx.toPSBT(0));
  }

  async disconnect(): Promise<void> {
    const session = this.session;
    this.session = undefined;
    this.connected = undefined;
    await session?.transport.close().catch(() => undefined);
  }

  private require(): { account: BitcoinWatchAccount; session: NonNullable<LedgerBaseSigner['session']> } {
    if (!this.session || !this.connected) {
      throw new HardwareWalletError('hardware-not-connected', 'Connect the device first', this.device);
    }
    return { account: this.connected, session: this.session };
  }

  private invalidAnswer(): HardwareWalletError {
    return new HardwareWalletError(
      'hardware-invalid-answer',
      'The device answered with invalid signatures',
      this.device,
    );
  }
}
