import type { WalletListAddress, WalletListEntry, WalletReceive, WalletReceiveMissing } from '@dfx.swiss/core';
import type { BitcoinNetwork } from '../config/environment';
import { WALLET_API_BITCOIN_BLOCKCHAINS } from '../config/wallet-api';
import { BITCOIN_COIN_TYPE } from '../derivation/bitcoin-keys';
import type { BitcoinAccountKeys } from '../derivation/keyring';
import { importAddress } from '../imported-seed/descriptors';
import type { ImportScriptType } from '../imported-seed/script-types';
import { WalletError } from '../util/errors';
import { parseAccountDescriptor } from './recognize';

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

const RECEIVE_MISSING: ReadonlySet<unknown> = new Set<WalletReceiveMissing>(['scanning', 'address-cap', 'sync-error']);
/** The origin and the key of a descriptor `parseAccountDescriptor` accepted. */
const ACCOUNT_KEY = /(?:\[([^\]]+)\])?([1-9A-HJ-NP-Za-km-z]+)\/(?:<0;1>|0)\/\*/;
/** What wallet-api stores for a key without a known origin. */
const UNKNOWN_FINGERPRINT = '00000000';

function accountOf(descriptor: string | null, network: BitcoinNetwork): XpubWalletAccount {
  const parsed = parseAccountDescriptor(descriptor as string, network);
  const [, origin, xpub] = ACCOUNT_KEY.exec(parsed.descriptor) as RegExpExecArray;
  return { scriptType: parsed.scriptType, xpub, origin: origin?.replace(/'/g, 'h').toLowerCase() };
}

/**
 * The receive address of a wallet from wallet-api's `receive`, by the one rule for every kind of wallet: `derive` gives
 * the wallet's own chain 0 address of an index on this device, which must be the answered one, and the index must be
 * above every chain 0 index the same answer lists as used. An index further ahead is allowed: another wallet of the
 * account can hold an address in between.
 */
function receiveAddress(
  view: { receive?: WalletReceive | null; receiveMissing?: unknown; addresses: WalletListAddress[] },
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
 * `pkh`) and with or without a key origin. The address is derived here from the wallet's account descriptor and is
 * returned only when wallet-api names the same one (`receive-address-mismatch`) and lists no used address at or above
 * its index (`receive-address-used`); an app shows no other address. Without `receive` it answers `missing`; a reason
 * this package does not know, or none, is `sync-error`. The sync state of the wallet changes nothing.
 */
export function walletReceiveAddress(
  wallet: Pick<WalletListEntry, 'descriptor' | 'addresses' | 'receive' | 'receiveMissing'>,
  bitcoinNetwork: BitcoinNetwork,
): WalletReceiveAddress {
  return receiveAddress(wallet, (index) =>
    importAddress(accountOf(wallet.descriptor, bitcoinNetwork), bitcoinNetwork, 0, index),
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
export function unusedChangeIndexes(wallet: Pick<WalletListEntry, 'addresses'>): number[] {
  return wallet.addresses.flatMap(({ chain, index, used }) =>
    chain === 1 && index !== null && used === false ? [index] : [],
  );
}
