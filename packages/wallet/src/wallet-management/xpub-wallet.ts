import { HARDENED_OFFSET, HDKey } from '@scure/bip32';
import type {
  WalletListEntry,
  WalletReceive,
  WalletReceiveMissing,
  WalletUltraWallet,
} from '@dfx.swiss/core';
import type { BitcoinNetwork } from '../config/environment';
import { WALLET_API_BITCOIN_BLOCKCHAINS } from '../config/wallet-api';
import { BITCOIN_BIP32_VERSIONS, BITCOIN_COIN_TYPE } from '../derivation/bitcoin-keys';
import { descriptorChecksum } from '../derivation/descriptor';
import type { BitcoinAccountKeys } from '../derivation/keyring';
import { importAddress } from '../imported-seed/descriptors';
import type { ImportScriptType } from '../imported-seed/script-types';
import { MultisigWallet } from '../multisig/multisig-wallet';
import { WalletError } from '../util/errors';
import { looksLikePlaintextSecret } from './keys';
import { DESCRIPTOR_SCRIPT_TYPE, OTHER_DESCRIPTOR, SINGLE_KEY, standardExtendedKey } from './recognize';

/** The address to show in Receive, derived on this device, or why the wallet has none now. */
export type WalletReceiveAddress =
  | { address: string; index: number; missing?: never }
  | { missing: WalletReceiveMissing; address?: never; index?: never };

/** The account key of an xpub wallet, read from its account descriptor. */
interface XpubWalletAccount {
  scriptType: ImportScriptType;
  xpub: string;
  /** `<fingerprint>/84h/0h/0h` in lower case, when the descriptor has an origin. */
  origin?: string;
}

/** One address of a wallet's view; the list and the Ultra account name it alike. */
interface AddressRow {
  chain?: 0 | 1 | null;
  index?: number | null;
  used?: boolean;
}

const RECEIVE_MISSING: ReadonlySet<unknown> = new Set<WalletReceiveMissing>(['scanning', 'address-cap', 'sync-error']);
/** What wallet-api stores for a key without a known origin. */
const UNKNOWN_FINGERPRINT = '00000000';
/** The depth of a stored key that names no origin: an account key. */
const ACCOUNT_DEPTH = 3;

/**
 * The account key of a descriptor wallet-api stores. As there, the origin may be any path of any script type, or missing,
 * and the key is at the depth the origin names; the BIP-84 rule of `parseAccountDescriptor` is for what a user adds and,
 * in {@link hardwareCanShowAddress}, for what a device shows. The codes are the ones of `parseAccountDescriptor`.
 */
function accountOf(descriptor: string | null, network: BitcoinNetwork): XpubWalletAccount {
  const text = typeof descriptor === 'string' ? descriptor.trim() : '';
  if (looksLikePlaintextSecret(text)) {
    throw new WalletError('plaintext-secret-refused', 'This descriptor holds a private key');
  }
  const invalid = () => new WalletError('invalid-descriptor', 'This is no account descriptor');
  const hash = text.indexOf('#');
  const body = hash < 0 ? text : text.slice(0, hash);
  const match = SINGLE_KEY.exec(body);
  if (!match) {
    if (!OTHER_DESCRIPTOR.test(body)) throw invalid();
    throw new WalletError('descriptor-not-supported', 'This is no descriptor of a single key');
  }
  if (hash >= 0 && text.slice(hash + 1) !== descriptorChecksum(body)) {
    throw new WalletError('descriptor-checksum', 'The descriptor does not match its checksum');
  }
  const origin = (match[2] ?? match[4])?.slice(1, -1).replace(/'/g, 'h').toLowerCase();
  const steps = origin?.split('/').slice(1);
  if (steps?.some((step) => parseInt(step, 10) >= HARDENED_OFFSET)) throw invalid();
  const { xpub, depth } = accountKey((match[3] ?? match[5]) as string, network, invalid);
  if (depth !== (steps?.length ?? ACCOUNT_DEPTH)) throw invalid();
  return { scriptType: DESCRIPTOR_SCRIPT_TYPE[match[1] ?? 'sh'], xpub, origin };
}

function accountKey(key: string, network: BitcoinNetwork, invalid: () => WalletError): { xpub: string; depth: number } {
  let xpub: string;
  try {
    xpub = standardExtendedKey(key);
  } catch {
    throw invalid();
  }
  const read = (of: BitcoinNetwork) => {
    try {
      return { xpub, depth: HDKey.fromExtendedKey(xpub, BITCOIN_BIP32_VERSIONS[of]).depth };
    } catch {
      return undefined;
    }
  };
  const found = read(network);
  if (found) return found;
  if (!read(network === 'mainnet' ? 'testnet4' : 'mainnet')) throw invalid();
  throw new WalletError('extended-key-wrong-network', 'The key of the descriptor belongs to another network');
}

/**
 * The receive address of a wallet from wallet-api's `receive`, by the one rule for every kind of wallet: `derive` gives
 * the wallet's own chain 0 address of an index on this device, which must be the answered one, and the index must be
 * above every chain 0 index the same answer lists as used. An index further ahead is allowed: another wallet of the
 * account can hold an address in between.
 */
function receiveAddress(
  view: { receive?: WalletReceive | null; receiveMissing?: unknown; addresses: AddressRow[] },
  derive: (index: number) => string,
): WalletReceiveAddress {
  const { receive, receiveMissing } = view;
  if (!receive) {
    return { missing: RECEIVE_MISSING.has(receiveMissing) ? (receiveMissing as WalletReceiveMissing) : 'sync-error' };
  }
  const { index, address } = receive;
  if (derive(index) !== address) {
    throw new WalletError('receive-address-mismatch', 'The receive address is not an address of this wallet');
  }
  const used = view.addresses.some((row) => row.chain === 0 && row.used === true && !(Number(row.index) < index));
  if (used) throw new WalletError('receive-address-used', 'The receive address was used already');
  return { address, index };
}

/**
 * The receive address of an xpub wallet of the wallet list, for each of its script types (`wpkh`, `tr`, `sh-wpkh`,
 * `pkh`), with any key origin or none, and of a multisig wallet of the Ultra account view (`MultisigWallet`). The address
 * is derived here from the wallet's descriptor and is
 * returned only when wallet-api names the same one (`receive-address-mismatch`) and lists no used address at or above
 * its index (`receive-address-used`); an app shows no other address. Without `receive` it answers `missing`; a reason
 * this package does not know, or none, is `sync-error`. The sync state of the wallet changes nothing.
 */
export function walletReceiveAddress(
  wallet: Pick<WalletListEntry | WalletUltraWallet, 'descriptor' | 'addresses' | 'receive' | 'receiveMissing'>,
  bitcoinNetwork: BitcoinNetwork,
): WalletReceiveAddress {
  const { descriptor } = wallet;
  return receiveAddress(wallet, (index) =>
    descriptor?.startsWith('wsh(')
      ? MultisigWallet.parse(descriptor, bitcoinNetwork).address(0, index).address
      : importAddress(accountOf(descriptor, bitcoinNetwork), bitcoinNetwork, 0, index),
  );
}

/**
 * Whether a hardware signer of this package can show the wallet's addresses: its account descriptor is `wpkh` with the
 * BIP-84 origin of the network and a known master fingerprint (not the placeholder `00000000`). `false` for every other
 * wallet, also one whose descriptor cannot be read.
 */
export function hardwareCanShowAddress(
  wallet: Pick<WalletListEntry, 'descriptor'>,
  bitcoinNetwork: BitcoinNetwork,
): boolean {
  let account: XpubWalletAccount;
  try {
    account = accountOf(wallet.descriptor, bitcoinNetwork);
  } catch {
    return false;
  }
  const match = /^([0-9a-f]{8})\/84h\/(\d+)h\/\d+h$/.exec(account.origin ?? '');
  return (
    account.scriptType === 'wpkh' &&
    match !== null &&
    match[1] !== UNKNOWN_FINGERPRINT &&
    Number(match[2]) === BITCOIN_COIN_TYPE[bitcoinNetwork]
  );
}

/** Refuses a wallet of the list that is not the account of `keys` (`account-mismatch`): another device, or network. */
export function checkWalletOfAccount(
  wallet: Pick<WalletListEntry, 'descriptor' | 'blockchains'>,
  keys: BitcoinAccountKeys,
): void {
  const network = keys.bitcoinNetwork;
  const { xpub, fingerprint, path } = keys.bitcoinAccount();
  if (wallet.blockchains.includes(WALLET_API_BITCOIN_BLOCKCHAINS[network])) {
    const account = accountOf(wallet.descriptor, network);
    const origin = `${fingerprint}${path.slice(1)}`.replace(/'/g, 'h');
    if (account.scriptType === 'wpkh' && account.xpub === xpub && account.origin === origin) return;
  }
  throw new WalletError('account-mismatch', 'The wallet is not the account of the connected signer');
}

/** The change (chain 1) indexes the wallet lists as unused: the only ones its payments may take. */
export function unusedChangeIndexes({ addresses }: { addresses: AddressRow[] }): number[] {
  return addresses.flatMap(({ chain, index, used }) =>
    chain === 1 && typeof index === 'number' && used === false ? [index] : [],
  );
}
