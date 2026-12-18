/**
 * The primary sources the Waystone regtest experiment follows, pinned to the exact commit that was read, and the parts
 * of the proposal it deliberately does not implement. Nothing here claims consensus, relay or broadcast support: a
 * P2MR output (SegWit version 2) is not standard on any released Bitcoin node, and Waystone is a proposal without a
 * specification of its own.
 */

/** BIP-360 (Pay-to-Merkle-Root), the output type the Waystone proposal builds on. */
export const P2MR_SPEC = Object.freeze({
  bip: 360,
  version: '0.13.0',
  repository: 'bitcoin/bips',
  commit: '01b72c1d9261c9c8fef2708387824180c217ee4f',
});

/** The Waystone proposal (post 1 of the thread), read on 2026-12-18. It is a proposal, not a specification. */
export const WAYSTONE_PROPOSAL_URL = 'https://delvingbitcoin.org/t/waystone-bitcoin-cryptography-upgrade-proposal/3789';

/** A part of the Waystone proposal the experiment refuses instead of guessing it. */
export type WaystoneUnsupportedPart = 'waystoneLeafType' | 'secp521r1Schnorr' | 'shrincs' | 'hybridKeys' | 'consensus';

export interface WaystoneUnsupported {
  part: WaystoneUnsupportedPart;
  reason: string;
}

/**
 * Why each part is not implemented. A part moves out of this list only with a pinned specification and independent
 * test vectors, never by an implementation of our own design.
 */
export const WAYSTONE_UNSUPPORTED: readonly WaystoneUnsupported[] = Object.freeze([
  Object.freeze({
    part: 'waystoneLeafType' as const,
    reason:
      'The proposal names one new leaf type with a key-type prefix byte, but no leaf version number, no prefix values ' +
      'and no test vectors. The CHECKSIGMUX draft it cites (pqc-workgroup/CHECKSIGMUX@81bcdb21) defines no scheme flag. ' +
      'Only the experimental offline demo shows such a leaf, with assumed values.',
  }),
  Object.freeze({
    part: 'secp521r1Schnorr' as const,
    reason:
      'No specification with test vectors exists. The only implementation (an experimental library) uses 132-byte ' +
      'signatures, while the proposal states 131 bytes.',
  }),
  Object.freeze({
    part: 'shrincs' as const,
    reason:
      'SHRINCS (BIP-363) is an open draft (bitcoin/bips#2407) and its use inside a Waystone leaf is not specified.',
  }),
  Object.freeze({
    part: 'hybridKeys' as const,
    reason:
      'The encoding of hybrid keys and signatures, and the order in which they cover each other, is not specified.',
  }),
  Object.freeze({
    part: 'consensus' as const,
    reason:
      'Neither P2MR nor Waystone is active on any Bitcoin network. Regtest nodes do not enforce these rules; nothing ' +
      'is broadcast and the spent output is synthetic.',
  }),
]);
