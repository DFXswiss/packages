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
const EXTENDED_KEY = /^[xt]pub[1-9A-HJ-NP-Za-km-z]{100,108}$/;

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

/**
 * The watch-only descriptors of the BIP-84 Bitcoin account of `keys` (a `KeyRing`): the BIP-389 multipath
 * descriptor `<0;1>` and the two single-chain descriptors. Pure and offline; it reads public data only.
 */
export function bitcoinAccountDescriptor(keys: BitcoinAccountSource): BitcoinAccountDescriptors {
  const { path, xpub, fingerprint } = keys.bitcoinAccount();
  const coin = ACCOUNT_PATH.exec(path)?.[1];
  if (coin === undefined) throw new WalletError('invalid-descriptor', 'Unsupported Bitcoin account path');
  if (!FINGERPRINT.test(fingerprint)) throw new WalletError('invalid-descriptor', 'Invalid master fingerprint');
  if (!EXTENDED_KEY.test(xpub) || xpub.startsWith('t') !== (coin === '1')) {
    throw new WalletError('invalid-descriptor', 'Invalid account extended public key');
  }
  const key = `[${fingerprint}/84h/${coin}h/0h]${xpub}`;
  return {
    multipath: withChecksum(`wpkh(${key}/<0;1>/*)`),
    receive: withChecksum(`wpkh(${key}/0/*)`),
    change: withChecksum(`wpkh(${key}/1/*)`),
  };
}
