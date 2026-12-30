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

/**
 * The drafts that define Waystone, each pinned to the exact commit this package implements. They are drafts: none of them
 * is active on any Bitcoin network. `SHA-256` values are those of the files at that commit.
 */
export const WAYSTONE_SPECS = Object.freeze({
  /** Leaf version 0xc2: execution, key types, signature message, signature budget, large stack elements. */
  wayscript: Object.freeze({
    repository: 'BitcoinWaystone/bips',
    commit: '411ae09456b249a0410ce0a06d2600cd4137f228',
    path: 'bip-wayscript.md',
  }),
  /** Pay-to-Merkle-Root: SegWit version 2 outputs, control blocks, leaf versions, annex. */
  waystone: Object.freeze({
    repository: 'BitcoinWaystone/bips',
    commit: 'e656aaba7c9838165a531de302e754f3c4307cac',
    path: 'bip-waystone.md',
  }),
  /** Schnorr signatures for secp521r1, with its reference implementation and test vectors. */
  secp521r1: Object.freeze({
    repository: 'BitcoinWaystone/bips',
    commit: '32ad551193791e36c4aad572d3f42951129798d9',
    path: 'bip-schnorr-secp521r1.md',
    files: Object.freeze({
      'reference.py': 'a8be1df27dc457a2f5acddc636a64ee7d87b15537f73a30f09e95188b1ddc82a',
      'test-vectors.csv': '267485e0d764665fefdad9537921c5f97eefc82226266f02aa3417e874b0f2ae',
      'point-test-vectors.csv': 'dbaa44680b2885bdead66eca6523fb558846c9c3dc2f733807a969ba90b227be',
    }),
  }),
  /** SHRINCS, BIP 363 version 0.2.0 (draft). */
  shrincs: Object.freeze({
    repository: 'bitcoin/bips',
    commit: '19e39029f73ff8a1b096ec67798d8d9675955406',
    path: 'bip-0363.md',
  }),
});

/**
 * The SHRINCS implementation, vendored unchanged in `shrincs/vendor/shrincs-c`; a node that runs these rules embeds the
 * same files. Compared with `bip-0363/impl/shrincs.py` at the commit pinned above on 2026-12-30: keys, stateful signatures
 * (structures of depth 1 to 5) and stateless signatures are byte-identical, and both accept and refuse the same
 * signatures, valid and altered, also of unbalanced structures up to depth 255.
 */
export const SHRINCS_C_SOURCE = Object.freeze({
  repository: '21Fruits/shrincs-c',
  commit: '34992dc17533c29c7f61d58eebd37ee740e4ab3a',
  license: 'MIT',
  /** SHA-256 of every vendored file. */
  files: Object.freeze({
    LICENSE: '28d25e0b49e69ace9d56fd9d54e11de5fd4fa3e75eabc7399ca059778ba00512',
    'sha256.c': '3f078b4a5f11d376f66edf5af92c53546601acf69e5247b3456adaa9948cf1d8',
    'sha256.h': 'dc4bf6829c67ff94c942d8801d5123e53d4c7e9f65f2d884a18ceb1c490defcf',
    'shrincs.c': '7c3386c242922196e376435c30366aed97676f3bbc6129cfb7260eb4396bce91',
    'shrincs.h': '64a1f919ce0c40412b83c955639f21f92da813cfecf5fcab94ed39e7c6b6a1f3',
  }),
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
