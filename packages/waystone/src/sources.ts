/**
 * The sources this package implements, and what it does not do. waystoneinfo/waystone.info alone defines the Waystone
 * standard (https://waystone.info/standard/, for machines `harness/sources.json` of that repository); the commits here
 * are a copy. `__tests__/fixtures/waystone.info/manifest.json` names the commit of waystone.info they were copied from,
 * and `__tests__/waystone-info.test.ts` compares them. Nothing here claims consensus, relay or broadcast support: the
 * drafts are not active on any Bitcoin network, and the coins of the test network have no value.
 */

/**
 * The drafts of the standard at the commits this package implements: a copy of `drafts` in `harness/sources.json` of
 * waystoneinfo/waystone.info. None of them is active on any Bitcoin network. The SHA-256 values are those of the files
 * at that commit.
 */
export const WAYSTONE_SPECS = Object.freeze({
  wayscript: Object.freeze({
    repository: 'BitcoinWaystone/bips',
    commit: '411ae09456b249a0410ce0a06d2600cd4137f228',
    path: 'bip-wayscript.md',
  }),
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
 * The SHRINCS implementation, vendored unchanged in `shrincs/vendor/shrincs-c`: the one the node of waystone.info embeds
 * (`node.shrincsCommit` in `harness/sources.json`, compared by the same test). Compared with `bip-0363/impl/shrincs.py` at
 * the commit above on 2026-12-30: keys, stateful signatures (structures of depth 1 to 5) and stateless signatures are
 * byte-identical, and both accept and refuse the same signatures, valid and altered, also of unbalanced structures up to
 * depth 255.
 *
 * `shrincs.h` names 64 as the greatest balanced depth (`SHRINCS_BXMSS_MAX_DEPTH` and the comment of
 * `SHRINCS_ERR_STRUCTURE`). That constant is stale and unused: `shrincs.c` enforces the 32 of BIP 363
 * (`BXMSS_MAX_DEPTH`). The file stays as upstream has it, so that its hash and the node's copy stay the same.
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

/** The proposal the drafts grew out of (post 1 of the thread). The drafts, not the post, define the rules. */
export const WAYSTONE_PROPOSAL_URL = 'https://delvingbitcoin.org/t/waystone-bitcoin-cryptography-upgrade-proposal/3789';

/** What this package does not do although the drafts describe it, or although a reader could expect it. */
export type WaystoneUnsupportedPart = 'consensus' | 'statefulSigning';

export interface WaystoneUnsupported {
  part: WaystoneUnsupportedPart;
  reason: string;
}

/** Why each part is missing. */
export const WAYSTONE_UNSUPPORTED: readonly WaystoneUnsupported[] = Object.freeze([
  Object.freeze({
    part: 'consensus' as const,
    reason:
      'The drafts are not active on any Bitcoin network: a P2MR output there can be spent by anyone. Only the patched ' +
      'nodes of the DFX test network enforce the rules, and its coins have no value.',
  }),
  Object.freeze({
    part: 'statefulSigning' as const,
    reason:
      'Stateful SHRINCS signatures are verified but never made: a state counter must not be used twice, and a wallet ' +
      'that runs on several devices cannot guarantee that. Every SHRINCS signature of this package is stateless.',
  }),
]);
