import { HDKey } from '@scure/bip32';
import { p2ms, p2wsh } from '@scure/btc-signer';
import type { BitcoinNetwork } from '../config/environment';
import { isBitcoinNetwork } from '../config/environment';
import type { BitcoinChain } from '../derivation/bitcoin-keys';
import { BITCOIN_BIP32_VERSIONS, BITCOIN_COIN_TYPE, checkChain, checkIndex } from '../derivation/bitcoin-keys';
import { descriptorChecksum } from '../derivation/descriptor';
import type { BitcoinAccountInfo } from '../derivation/keyring';
import { btcSignerNetwork } from '../signing/bitcoin-psbt';
import { bytesToHex } from '../util/bytes';
import { WalletError } from '../util/errors';

/**
 * One key of a multisig wallet: the master fingerprint (8 lower-case hex characters) of the device or seed that holds
 * it, its account path `m/48'/coin'/account'/2'` and the extended public key there. What `KeyRing.bitcoinMultisigAccount`
 * and `BitBox02MultisigSigner.connect` answer.
 */
export type MultisigKey = BitcoinAccountInfo;

/** An address of a multisig wallet with everything a signer needs of it. All of it is public. */
export interface MultisigAddress {
  chain: BitcoinChain;
  index: number;
  address: string;
  /** The P2WSH output script. */
  script: Uint8Array;
  /** The 2-of-3 script the output commits to, its keys sorted (BIP-67). */
  witnessScript: Uint8Array;
  /** The three public keys in the order of the script, each with the origin of its path. */
  keys: { fingerprint: string; path: string; publicKey: Uint8Array }[];
}

/** How many of the three keys spend. */
export const MULTISIG_THRESHOLD = 2;
const KEY_COUNT = 3;

const HARDENED = 0x80000000;
/** BIP-48 script type 2', native segwit: the last step of every account path, and the child number of every key. */
const SCRIPT_TYPE = 2;
/** The depth of `m/48'/coin'/account'/2'`. */
const ACCOUNT_DEPTH = 4;

/** One key of the descriptor: an origin of any content, the extended key, and its derivation. */
const KEY = String.raw`(?:\[([^\][]*)\])?([1-9A-HJ-NP-Za-km-z]+)(/<0;1>/\*|/0/\*|/1/\*)`;
const DESCRIPTOR = new RegExp(`^wsh\\(sortedmulti\\(2,${KEY},${KEY},${KEY}\\)\\)$`);
/** The origin of KEY-5: a fingerprint and `48h/coinh/accounth/2h`, in any of the ways to write them. */
const ORIGIN = /^([0-9a-fA-F]{8})\/48[hH']\/([01])[hH']\/(0|[1-9]\d{0,9})[hH']\/2[hH']$/;

const notSupported = (options?: { cause: unknown }) =>
  new WalletError(
    'multisig-not-supported',
    'Only a 2-of-3 native segwit multisig can be added: wsh(sortedmulti(2, …))',
    options,
  );

interface Derivation {
  /** The receive (0) and change (1) node of each key, in the order of the wallet's `keys`. */
  chains: readonly (readonly [HDKey, HDKey])[];
  /** The addresses derived so far, by `chain/index`: public data, and deriving one again costs far more. */
  addresses: Map<string, MultisigAddress>;
}

/** What the wallets derive from, out of reach of everyone who is handed one: a signer gets the wallet it signs for. */
const derivations = new WeakMap<MultisigWallet, Derivation>();

/**
 * A 2-of-3 native segwit multisig wallet of own keys, `wsh(sortedmulti(2,…))`: its descriptor in the one form this
 * package writes, its three keys and its addresses. It holds public data only and never changes.
 *
 * The descriptor names the keys in ascending order of the Base58 text of their extended public keys, each fingerprint in
 * lower case, each hardened step with `h`, both chains as `<0;1>`, and ends with its BIP-380 checksum, so the same three
 * keys with the same origins always give the same text. Inside an address the public keys are sorted (BIP-67), whatever
 * the order of the descriptor.
 */
export class MultisigWallet {
  readonly network: BitcoinNetwork;
  /** `wsh(sortedmulti(2,[f1/48h/ch/a1h/2h]K1/<0;1>/*,…))#checksum`: what wallet-api stores, and the wallet sheet. */
  readonly descriptor: string;
  /** The eight characters after the `#`: part of the name on the devices and of every key proof. */
  readonly checksum: string;
  /** The three keys in the order of the descriptor. */
  readonly keys: readonly Readonly<MultisigKey>[];

  /** `keys`: checked, with their nodes. */
  private constructor(network: BitcoinNetwork, keys: { key: MultisigKey; node: HDKey }[]) {
    // By code units: the characters are ASCII, and no locale decides.
    const sorted = [...keys].sort((a, b) => (a.key.xpub < b.key.xpub ? -1 : 1));
    this.network = network;
    this.keys = Object.freeze(sorted.map(({ key }) => Object.freeze(key)));
    const chains = sorted.map(({ node }) => [node.deriveChild(0), node.deriveChild(1)] as const);
    derivations.set(this, { chains, addresses: new Map() });
    const named = this.keys.map(
      ({ fingerprint, path, xpub }) => `[${fingerprint}${path.slice(1).replace(/'/g, 'h')}]${xpub}/<0;1>/*`,
    );
    const body = `wsh(sortedmulti(${MULTISIG_THRESHOLD},${named.join(',')}))`;
    this.checksum = descriptorChecksum(body);
    this.descriptor = `${body}#${this.checksum}`;
    Object.freeze(this);
  }

  /**
   * Reads a descriptor as another coordinator writes it: with `<0;1>/*`, `/0/*` or `/1/*` (the same for the three keys),
   * hardened steps as `h`, `H` or `'`, fingerprints in either case, the keys in any order, with or without its checksum,
   * and with any white space. The answer is the wallet in the form of this package. No error carries the input.
   *
   * `multisig-key-origin-missing`: a descriptor of that form with a key without its origin at `48h/coinh/accounth/2h`, the
   * coin type that of `network`. `multisig-key-repeated`: two keys with one master fingerprint, or one key twice.
   * `multisig-not-supported`: anything else, a wrong checksum, a private key and a key of another network among it.
   */
  static parse(descriptor: string, network: BitcoinNetwork): MultisigWallet {
    if (!isBitcoinNetwork(network)) throw new WalletError('invalid-network', `Unknown Bitcoin network: ${network}`);
    if (typeof descriptor !== 'string') throw notSupported();
    const text = descriptor.replace(/\s+/g, '');
    const hash = text.lastIndexOf('#');
    const body = hash < 0 ? text : text.slice(0, hash);
    const match = DESCRIPTOR.exec(body);
    if (!match) throw notSupported();
    // Of the text as it was given: the checksum covers the way it was written.
    if (hash >= 0 && text.slice(hash + 1) !== descriptorChecksum(body)) throw notSupported();
    if (match[6] !== match[3] || match[9] !== match[3]) throw notSupported();

    // Every key first, then every origin: a text that is no such wallet at all is not asked for an origin.
    const given = [0, 1, 2].map((i) => ({ origin: match[3 * i + 1] as string | undefined, xpub: match[3 * i + 2] }));
    const nodes = given.map(({ xpub }) => accountNode(xpub, network));
    const keys = given.map(({ origin, xpub }, i) => {
      const [, fingerprint, coin, account] = ORIGIN.exec(origin ?? '') ?? [];
      if (fingerprint === undefined || Number(coin) !== BITCOIN_COIN_TYPE[network] || Number(account) >= HARDENED) {
        throw new WalletError(
          'multisig-key-origin-missing',
          `Each key of the wallet needs its origin, for example [fingerprint/48h/${BITCOIN_COIN_TYPE[network]}h/0h/2h]`,
        );
      }
      const node = nodes[i];
      // The node of another path than the origin says: no device finds this key where the origin sends it.
      if (node.depth !== ACCOUNT_DEPTH || node.index !== HARDENED + SCRIPT_TYPE) throw notSupported();
      const path = `m/48'/${coin}'/${account}'/${SCRIPT_TYPE}'`;
      return { key: { fingerprint: fingerprint.toLowerCase(), path, xpub }, node };
    });
    const repeated = (values: string[]) => new Set(values).size !== KEY_COUNT;
    if (
      repeated(keys.map(({ key }) => key.fingerprint)) ||
      repeated(keys.map(({ node }) => bytesToHex(node.publicKey as Uint8Array)))
    ) {
      throw new WalletError('multisig-key-repeated', 'Two keys of this wallet belong to the same device');
    }
    return new MultisigWallet(network, keys);
  }

  /**
   * The wallet of three keys, in any order. `walletKey`: the key of the open DFX Web Wallet
   * (`KeyRing.bitcoinMultisigAccount`) for a wallet it is a part of; a set that does not hold it is
   * `multisig-wallet-key-missing`. The other refusals are those of {@link parse}.
   */
  static create(
    keys: readonly MultisigKey[],
    network: BitcoinNetwork,
    options?: { walletKey?: MultisigKey },
  ): MultisigWallet {
    const { walletKey } = options ?? {};
    if (!Array.isArray(keys) || keys.length !== KEY_COUNT) throw notSupported();
    const named = (keys as readonly MultisigKey[]).map(
      ({ fingerprint, path, xpub }) => `[${fingerprint}${String(path).replace(/^m/, '')}]${xpub}/<0;1>/*`,
    );
    const wallet = MultisigWallet.parse(`wsh(sortedmulti(${MULTISIG_THRESHOLD},${named.join(',')}))`, network);
    if (walletKey && wallet.position(walletKey) < 0) {
      throw new WalletError('multisig-wallet-key-missing', 'The key of this wallet is not one of the three keys');
    }
    return wallet;
  }

  /** The position of `key` in {@link keys}, or -1: the same master fingerprint, path and extended public key. */
  position(key: MultisigKey): number {
    const { fingerprint, path, xpub } = key;
    return this.keys.findIndex((own) => own.fingerprint === fingerprint && own.path === path && own.xpub === xpub);
  }

  /** The address of the receive (0) or change (1) chain at `index`, with its scripts and keys. */
  address(chain: BitcoinChain, index: number): MultisigAddress {
    checkChain(chain);
    checkIndex(index);
    const name = `${chain}/${index}`;
    const { addresses } = derivations.get(this) as Derivation;
    const known = addresses.get(name) ?? this.derive(chain, index);
    addresses.set(name, known);
    // A copy: what a caller does with it never changes the next answer.
    return {
      ...known,
      script: known.script.slice(),
      witnessScript: known.witnessScript.slice(),
      keys: known.keys.map((key) => ({ ...key, publicKey: key.publicKey.slice() })),
    };
  }

  private derive(chain: BitcoinChain, index: number): MultisigAddress {
    const { chains } = derivations.get(this) as Derivation;
    const keys = this.keys
      .map(({ fingerprint, path }, i) => ({
        fingerprint,
        path: `${path}/${chain}/${index}`,
        publicKey: chains[i][chain].deriveChild(index).publicKey as Uint8Array,
      }))
      .sort((a, b) => (bytesToHex(a.publicKey) < bytesToHex(b.publicKey) ? -1 : 1));
    const { script, address, witnessScript } = p2wsh(
      p2ms(
        MULTISIG_THRESHOLD,
        keys.map(({ publicKey }) => publicKey),
      ),
      btcSignerNetwork(this.network),
    );
    return { chain, index, address: address as string, script, witnessScript: witnessScript as Uint8Array, keys };
  }
}

/** The node of an extended public key of `network`. */
function accountNode(xpub: string, network: BitcoinNetwork): HDKey {
  let node: HDKey;
  try {
    node = HDKey.fromExtendedKey(xpub, BITCOIN_BIP32_VERSIONS[network]);
  } catch (cause) {
    throw notSupported({ cause });
  }
  // Without `cause` and without a word about it: whoever pasted a private key hears only that it is not taken.
  if (node.privateKey) {
    node.wipePrivateData();
    throw notSupported();
  }
  return node;
}
