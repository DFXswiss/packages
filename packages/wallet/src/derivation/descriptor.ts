import { sha256 } from '@noble/hashes/sha2';
import { createBase58check } from '@scure/base';
import { WalletError } from '../util/errors';
import type { BitcoinAccountInfo } from './keyring';

/**
 * Public output descriptors of the wallet's BIP-84 Bitcoin account, for a watch-only wallet elsewhere (M-04).
 * They hold the account xpub (tpub on test networks) and the master fingerprint only; nothing here can spend.
 * Hardened steps are written with `h` (BIP-380); every descriptor ends with its BIP-380 checksum.
 */
export interface BitcoinAccountDescriptors {
  /** BIP-389 multipath descriptor for both chains: `wpkh([fp/84h/0h/0h]xpub…/<0;1>/*)#checksum`. */
  multipath: string;
  /** Receive chain only: `wpkh([fp/84h/0h/0h]xpub…/0/*)#checksum`, for wallets that do not read `<0;1>`. */
  receive: string;
  /** Change chain only: `wpkh([fp/84h/0h/0h]xpub…/1/*)#checksum`, for wallets that do not read `<0;1>`. */
  change: string;
}

/** The account accessor of a `KeyRing`; a wiped ring throws `keyring-wiped` from it. */
export interface BitcoinAccountSource {
  bitcoinAccount(): BitcoinAccountInfo;
}

// BIP-380 character set of the descriptor and of the checksum.
const INPUT_CHARSET =
  '0123456789()[],\'/*abcdefgh@:$%{}IJKLMNOPQRSTUVWXYZ&+-.;<=>?!^_|~ijklmnopqrstuvwxyzABCDEFGH`#"\\ ';
const CHECKSUM_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0xf5dee51989n, 0xa9fdca3312n, 0x1bab10e32dn, 0x3706b1677an, 0x644d626ffdn];

// The account paths KeyRing produces: BIP-84 account 0 of coin type 0 (mainnet) or 1 (test networks).
const ACCOUNT_PATH = /^m\/84'\/([01])'\/0'$/;
const FINGERPRINT = /^[0-9a-f]{8}$/;
// A serialized BIP-32 public key (78 bytes plus checksum) is 111 Base58 characters.
const EXTENDED_KEY = /^[xt]pub[1-9A-HJ-NP-Za-km-z]{107}$/;

function polymod(symbols: number[]): bigint {
  let checksum = 1n;
  for (const value of symbols) {
    const top = checksum >> 35n;
    checksum = ((checksum & 0x7ffffffffn) << 5n) ^ BigInt(value);
    GENERATOR.forEach((generator, bit) => {
      if ((top >> BigInt(bit)) & 1n) checksum ^= generator;
    });
  }
  return checksum;
}

/**
 * The 8-character BIP-380 checksum of a descriptor without `#…`. Throws `invalid-descriptor` for a character
 * outside the BIP-380 input set.
 */
export function descriptorChecksum(descriptor: string): string {
  const symbols: number[] = [];
  let groups: number[] = [];
  for (const character of descriptor) {
    const position = INPUT_CHARSET.indexOf(character);
    if (position < 0) throw new WalletError('invalid-descriptor', 'Descriptor contains a character outside BIP-380');
    symbols.push(position & 31);
    groups.push(position >> 5);
    if (groups.length === 3) {
      symbols.push(groups[0] * 9 + groups[1] * 3 + groups[2]);
      groups = [];
    }
  }
  if (groups.length === 1) symbols.push(groups[0]);
  if (groups.length === 2) symbols.push(groups[0] * 3 + groups[1]);
  const checksum = polymod([...symbols, 0, 0, 0, 0, 0, 0, 0, 0]) ^ 1n;
  let result = '';
  for (let index = 0; index < 8; index++) {
    result += CHECKSUM_CHARSET[Number((checksum >> BigInt(5 * (7 - index))) & 31n)];
  }
  return result;
}

function withChecksum(descriptor: string): string {
  return `${descriptor}#${descriptorChecksum(descriptor)}`;
}

const base58check = createBase58check(sha256);

// BIP-32 public versions per coin type: xpub on mainnet, tpub on test networks.
const PUBLIC_VERSION: Readonly<Record<string, number>> = Object.freeze({ '0': 0x0488b21e, '1': 0x043587cf });

interface CheckedAccount {
  coin: string;
  xpub: string;
  fingerprint: string;
  /** The 78 serialized key bytes behind `xpub`, its Base58 checksum verified. */
  payload: Uint8Array;
}

// Both exports read the account through here, so neither turns a corrupted key into a descriptor or a zpub.
function checkedAccount(keys: BitcoinAccountSource): CheckedAccount {
  const { path, xpub, fingerprint } = keys.bitcoinAccount();
  const coin = ACCOUNT_PATH.exec(path)?.[1];
  if (coin === undefined) throw new WalletError('invalid-descriptor', 'Unsupported Bitcoin account path');
  if (!FINGERPRINT.test(fingerprint)) throw new WalletError('invalid-descriptor', 'Invalid master fingerprint');
  if (!EXTENDED_KEY.test(xpub) || xpub.startsWith('t') !== (coin === '1')) {
    throw new WalletError('invalid-descriptor', 'Invalid account extended public key');
  }
  let payload: Uint8Array;
  try {
    payload = base58check.decode(xpub);
  } catch (cause) {
    throw new WalletError('invalid-descriptor', 'Invalid account extended public key', { cause });
  }
  // BIP-32 serialization: version (xpub or tpub of this coin type), depth 3, child number 0' (account 0). A
  // 111-character key starting with xpub or tpub always decodes to the 78 bytes of a serialized key.
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (view.getUint32(0) !== PUBLIC_VERSION[coin] || payload[4] !== 3 || view.getUint32(9) !== 0x80000000) {
    throw new WalletError('invalid-descriptor', 'Invalid account extended public key');
  }
  return { coin, xpub, fingerprint, payload };
}

/**
 * The watch-only descriptors of the BIP-84 Bitcoin account of `keys` (a `KeyRing`): the BIP-389 multipath
 * descriptor `<0;1>` and the two single-chain descriptors. Pure and offline; it reads public data only.
 */
export function bitcoinAccountDescriptor(keys: BitcoinAccountSource): BitcoinAccountDescriptors {
  const { coin, xpub, fingerprint } = checkedAccount(keys);
  const key = `[${fingerprint}/84h/${coin}h/0h]${xpub}`;
  return {
    multipath: withChecksum(`wpkh(${key}/<0;1>/*)`),
    receive: withChecksum(`wpkh(${key}/0/*)`),
    change: withChecksum(`wpkh(${key}/1/*)`),
  };
}

// SLIP-132 versions of a BIP-84 (P2WPKH) account public key: zpub on mainnet, vpub on test networks.
const SEGWIT_VERSION: Readonly<Record<string, number>> = Object.freeze({ '0': 0x04b24746, '1': 0x045f1cf6 });

/**
 * The account public key of `keys` in the SLIP-132 form that names the script type: `zpub…` on mainnet, `vpub…` on
 * test networks. Wallets such as Electrum and BlueWallet read a plain `xpub` as a legacy (P2PKH) account and then show
 * other addresses; with this form they derive the same native SegWit addresses as the descriptors. Same key bytes,
 * only the 4-byte version differs. Pure and offline.
 */
export function bitcoinSegwitAccountKey(keys: BitcoinAccountSource): string {
  const { coin, payload } = checkedAccount(keys);
  const version = SEGWIT_VERSION[coin];
  const reencoded = Uint8Array.from(payload);
  reencoded.set([version >>> 24, (version >>> 16) & 0xff, (version >>> 8) & 0xff, version & 0xff], 0);
  return base58check.encode(reencoded);
}
