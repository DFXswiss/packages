import { HDKey } from '@scure/bip32';
import type { BitcoinNetwork } from '../config/environment';
import { WalletError } from '../util/errors';
import { descriptorChecksum } from './descriptor';
import {
  BITCOIN_BIP32_VERSIONS,
  BITCOIN_COIN_TYPE,
  BitcoinChain,
  checkChain,
  checkIndex,
  p2wpkhAddress,
} from './bitcoin-keys';
import type { BitcoinAccountInfo, BitcoinAccountKeys, BitcoinAddressInfo, BitcoinNetworkGate } from './keyring';
import { checkNetwork } from './keyring';

/** Script types a watch-only account can be. Only BIP-84 P2WPKH so far; BIP-86, BIP-49 and BIP-44 are open. */
export const WATCH_ACCOUNT_SCRIPT_TYPES = ['p2wpkh'] as const;
export type WatchAccountScriptType = (typeof WATCH_ACCOUNT_SCRIPT_TYPES)[number];

export interface BitcoinWatchAccountInput {
  bitcoinNetwork: BitcoinNetwork;
  /** Account extended public key: `xpub` on mainnet, `tpub` on the test networks (no SLIP-132 `zpub`/`vpub`). */
  xpub: string;
  /** Master key fingerprint of the device, 8 hex characters. */
  fingerprint: string;
  /** BIP-84 account path, `m/84'/<coin>'/<account>'` (`h` is accepted for `'`); coin 0 on mainnet, 1 on test networks. */
  path: string;
  /** Default and only value so far: `p2wpkh`. */
  scriptType?: WatchAccountScriptType;
}

const BIP84_PATH = /^m\/84['h]\/(\d{1,10})['h]\/(\d{1,10})['h]$/;
const HARDENED = 0x80000000;

/**
 * A BIP-84 Bitcoin account known by its public key only: the account xpub, the master fingerprint and the account
 * path of a hardware wallet (or any other key origin). It derives the receive (0) and change (1) addresses like a
 * `KeyRing` and has no private key; a {@link BitcoinPsbtSigner} signs for it. The xpub must be a depth 3 node of the
 * hardened account index of `path`, serialized with the network's version bytes.
 *
 * PSBTs of a watch-only account are checked strictly: every input and every output to the change chain must carry a
 * BIP-32 derivation with this fingerprint and a path below this account that derives to its script (see
 * `describeBitcoinPsbt`); the address search a `KeyRing` falls back to is used only to refuse change without one.
 */
export class BitcoinWatchAccount implements BitcoinAccountKeys {
  readonly bitcoinNetwork: BitcoinNetwork;
  readonly scriptType: WatchAccountScriptType;
  private readonly info: BitcoinAccountInfo;
  private readonly chains: [HDKey, HDKey];

  /** `network` is the checked `input.bitcoinNetwork`. */
  private constructor(input: BitcoinWatchAccountInput, network: BitcoinNetwork) {
    const scriptType = input.scriptType ?? 'p2wpkh';
    if (!WATCH_ACCOUNT_SCRIPT_TYPES.includes(scriptType)) {
      throw new WalletError('unsupported-script-type', `Unsupported script type: ${String(scriptType)}`);
    }
    const match = typeof input.path === 'string' ? BIP84_PATH.exec(input.path) : null;
    const coin = match ? Number(match[1]) : NaN;
    const account = match ? Number(match[2]) : NaN;
    if (!match || coin !== BITCOIN_COIN_TYPE[network] || account >= HARDENED) {
      throw new WalletError('invalid-derivation-path', `Not a BIP-84 ${network} account path: ${String(input.path)}`);
    }
    if (typeof input.fingerprint !== 'string' || !/^[0-9a-fA-F]{8}$/.test(input.fingerprint)) {
      throw new WalletError('invalid-fingerprint', `Invalid master fingerprint: ${String(input.fingerprint)}`);
    }
    let node: HDKey;
    try {
      node = HDKey.fromExtendedKey(input.xpub, BITCOIN_BIP32_VERSIONS[network]);
    } catch (error) {
      throw new WalletError('invalid-xpub', `Not a ${network} account xpub`, { cause: error });
    }
    if (node.privateKey) throw new WalletError('invalid-xpub', 'An extended private key is not accepted');
    if (node.depth !== 3 || node.index !== HARDENED + account) {
      throw new WalletError('invalid-xpub', `The xpub is not the node of ${input.path}`);
    }
    this.bitcoinNetwork = network;
    this.scriptType = scriptType;
    this.info = {
      path: `m/84'/${coin}'/${account}'`,
      xpub: node.publicExtendedKey,
      fingerprint: input.fingerprint.toLowerCase(),
    };
    this.chains = [node.deriveChild(0), node.deriveChild(1)];
  }

  /** Checks the input (network gate as for `KeyRing`: regtest needs `gate.env` of an enabled non-PRD environment). */
  static fromXpub(input: BitcoinWatchAccountInput, gate?: BitcoinNetworkGate): BitcoinWatchAccount {
    return new BitcoinWatchAccount(input, checkNetwork(input?.bitcoinNetwork, gate));
  }

  /**
   * The watch-only view of a ring's BIP-84 account, or of any other account (same addresses, no private key). What an
   * external signer signs is always checked against this view, whatever kind of account the caller named, so it is
   * always checked strictly. The account's network passed its gate when the account was made.
   */
  static fromKeyRing(keys: BitcoinAccountKeys): BitcoinWatchAccount {
    const { path, xpub, fingerprint } = keys.bitcoinAccount();
    return new BitcoinWatchAccount(
      { bitcoinNetwork: keys.bitcoinNetwork, xpub, fingerprint, path },
      keys.bitcoinNetwork,
    );
  }

  bitcoinAccount(): BitcoinAccountInfo {
    return { ...this.info };
  }

  /**
   * The account key with its origin, `[fingerprint/84'/coin'/account']xpub…`: the form wallet-api takes for an `xpub`
   * wallet with a known key origin (`extendedKey` of `POST /v1/wallet/wallets/xpub`, script type `wpkh`).
   */
  originKey(): string {
    return `[${this.info.fingerprint}${this.info.path.slice(1)}]${this.info.xpub}`;
  }

  /**
   * The public account descriptor `wpkh([fingerprint/84h/coin h/account h]xpub…/<0;1>/*)#checksum`, as wallet-api names
   * the `xpub` wallet of a hardware account ({@link originKey}): `BitcoinSend` and the key proof compare with it which
   * wallet of the list is this account.
   */
  descriptor(): string {
    const origin = `${this.info.fingerprint}${this.info.path.slice(1).replace(/'/g, 'h')}`;
    const body = `wpkh([${origin}]${this.info.xpub}/<0;1>/*)`;
    return `${body}#${descriptorChecksum(body)}`;
  }

  /** BIP-84 P2WPKH address of the receive (0) or change (1) chain. */
  bitcoinAddress(chain: BitcoinChain, index: number): BitcoinAddressInfo {
    checkChain(chain);
    checkIndex(index);
    const publicKey = this.chains[chain].deriveChild(index).publicKey as Uint8Array;
    return {
      path: `${this.info.path}/${chain}/${index}`,
      address: p2wpkhAddress(publicKey, this.bitcoinNetwork),
      publicKey,
    };
  }
}
