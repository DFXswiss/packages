import type { BitcoinNetwork } from '../config/environment';
import { BITCOIN_COIN_TYPE, BitcoinChain, p2wpkhKeyHash } from '../derivation/bitcoin-keys';
import type { BitcoinNetworkGate } from '../derivation/keyring';
import { checkNetwork } from '../derivation/keyring';
import { BitcoinWatchAccount } from '../derivation/watch-account';
import { signerBitcoinPsbt } from '../signing/bitcoin-psbt';
import type { BitcoinPsbtSignContext, BitcoinPsbtSigner } from '../signing/psbt-signer';
import { equalBytes } from '../util/bytes';
import { WalletError } from '../util/errors';
import type { HardwareSdkImports } from './loader';

export type HardwareDevice = 'ledger' | 'trezor' | 'bitbox02';

export interface HardwareSignerOptions {
  bitcoinNetwork: BitcoinNetwork;
  /** BIP-84 account index (default 0): `m/84'/coin'/account'`. */
  account?: number;
  /** Network gate as for `KeyRing`: regtest needs `env` of an enabled non-PRD environment. */
  gate?: BitcoinNetworkGate;
  /** Replaces SDK imports, e.g. in tests. */
  imports?: Partial<HardwareSdkImports>;
}

/**
 * A hardware wallet as a {@link BitcoinPsbtSigner} of a BIP-84 account (P2WPKH only so far). The private keys never
 * leave the device: `connect` reads the account xpub and the master fingerprint, `showAddress` has the device show an
 * address and compares it with the address derived here, and `signPsbt` has the device sign a PSBT the wallet checked
 * before (`BitcoinSend` with `account` and `signer`). The device shows the outputs and the fee itself; the user
 * confirms there.
 */
export interface HardwareBitcoinSigner extends BitcoinPsbtSigner {
  readonly device: HardwareDevice;
  readonly bitcoinNetwork: BitcoinNetwork;
  /** `m/84'/coin'/account'`. */
  readonly accountPath: string;
  /** Opens the device and reads the account: xpub and master fingerprint. */
  connect(): Promise<BitcoinWatchAccount>;
  /** The connected account, or `undefined`. */
  account(): BitcoinWatchAccount | undefined;
  /**
   * Shows the receive (0) or change (1) address `index` on the device and returns it after it matched the address
   * derived from the account xpub (`hardware-address-mismatch` otherwise).
   */
  showAddress(chain: BitcoinChain, index: number): Promise<string>;
  /** Closes the connection; `connect` opens it again. */
  disconnect(): Promise<void>;
}

export type HardwareErrorCode =
  | 'hardware-not-connected'
  | 'hardware-account-mismatch'
  | 'hardware-address-mismatch'
  | 'hardware-cancelled'
  | 'hardware-not-selected'
  | 'hardware-firmware-outdated'
  | 'hardware-invalid-message'
  | 'hardware-device-error'
  | 'hardware-unsupported-output'
  | 'hardware-invalid-answer';

/**
 * A refusal of a hardware signer. `hardware-cancelled`: the user declined on the device. Only the BitBox02 signer
 * answers `hardware-not-selected` (the browser's device chooser was closed), `hardware-firmware-outdated` and
 * `hardware-invalid-message` (a message that is no proof request for the connected account; the device never saw it).
 */
export class HardwareWalletError extends WalletError {
  constructor(
    code: HardwareErrorCode,
    message: string,
    readonly device: HardwareDevice,
    options?: { cause?: unknown },
  ) {
    super(code, message, options);
  }
}

const HARDENED = 0x80000000;

/** The checked network and the account path `m/84'/coin'/account'` of a signer's options. */
export interface HardwareAccountTarget {
  network: BitcoinNetwork;
  path: string;
  gate?: BitcoinNetworkGate;
}

export function hardwareAccount(options: HardwareSignerOptions): HardwareAccountTarget {
  const network = checkNetwork(options?.bitcoinNetwork, options?.gate);
  const account = options.account ?? 0;
  if (!Number.isSafeInteger(account) || account < 0 || account >= HARDENED) {
    throw new WalletError('invalid-derivation-path', `Invalid account index: ${String(account)}`);
  }
  return { network, path: `m/84'/${BITCOIN_COIN_TYPE[network]}'/${account}'`, gate: options.gate };
}

/** The watch-only account of what the device answered; the xpub must be the node of the path on the network. */
export function deviceAccount(target: HardwareAccountTarget, xpub: unknown, fingerprint: unknown): BitcoinWatchAccount {
  return BitcoinWatchAccount.fromXpub(
    { bitcoinNetwork: target.network, xpub: xpub as string, fingerprint: fingerprint as string, path: target.path },
    target.gate,
  );
}

/**
 * Whether the address the device showed is `expected`. A device app that knows no regtest (the Ledger Bitcoin Test
 * app) shows a regtest address with the testnet prefix `tb1`; the witness program must still be the same.
 */
export function sameAddress(network: BitcoinNetwork, expected: string, shown: unknown): boolean {
  if (typeof shown !== 'string') return false;
  const own = p2wpkhKeyHash(expected, network) as Uint8Array;
  const device =
    p2wpkhKeyHash(shown, network) ?? (network === 'regtest' ? p2wpkhKeyHash(shown, 'testnet4') : undefined);
  return device !== undefined && equalBytes(device, own);
}

/**
 * What the device is asked to sign, checked here once more against the connected account: the PSBT built anew with the
 * proven derivations alone ({@link signerBitcoinPsbt}), and the summary and keys of exactly that PSBT. Of `context` only
 * the account counts; a request for another account than the connected one is refused.
 */
export function deviceRequest(
  device: HardwareDevice,
  account: BitcoinWatchAccount,
  psbt: string,
  context: BitcoinPsbtSignContext,
): ReturnType<typeof signerBitcoinPsbt> {
  const own = account.bitcoinAccount();
  const asked = context?.account;
  if (
    context?.network !== account.bitcoinNetwork ||
    asked?.xpub !== own.xpub ||
    asked.fingerprint !== own.fingerprint ||
    asked.path !== own.path
  ) {
    throw new HardwareWalletError('hardware-account-mismatch', 'The PSBT is for another account', device);
  }
  return signerBitcoinPsbt(account, psbt);
}

/**
 * Runs one device call and turns what it throws into a {@link HardwareWalletError}: `hardware-cancelled` when
 * `cancelled` recognizes the user's refusal, else `hardware-device-error` with the SDK's error as `cause`.
 */
export async function deviceCall<T>(
  device: HardwareDevice,
  call: () => Promise<T> | T,
  cancelled: (error: unknown) => boolean,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof WalletError) throw error;
    const message = errorMessage(error);
    if (cancelled(error)) throw new HardwareWalletError('hardware-cancelled', message, device, { cause: error });
    throw new HardwareWalletError('hardware-device-error', message, device, { cause: error });
  }
}

/** The message of an SDK error, which may be an `Error` or a plain `{ message }` object (bitbox-api). */
export function errorMessage(error: unknown): string {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' && message.length > 0 ? message : 'The device call failed';
}

/** A shown address that is not the derived one: the device holds another key, or the xpub was not its own. */
export function addressMismatch(device: HardwareDevice, chain: number, index: number): HardwareWalletError {
  return new HardwareWalletError(
    'hardware-address-mismatch',
    `The device showed another address for ${chain}/${index} than the account derives`,
    device,
  );
}
