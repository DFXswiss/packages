/* SHRINCS (stateful FXMSS/WOTS+C + stateless SLH-DSA-style hypertree), own C implementation of the draft
 * specification github.com/SHRINCS/shrincs-bip, commit f6ec72bce4835a4b881a759c464c34c1aeb6d7a8
 * (SHRINCS.md and impl/shrincs.py, CC0-1.0 OR MIT). Research code for the lab, not for production:
 * no state management here (the caller owns the state counter, see README.md), and secrets are
 * wiped only on a best-effort basis. Not thread-safe (see sha256.h).
 * Copyright (c) 2026 21 Fruits. MIT License.
 */
#ifndef SHRINCS_C_SHRINCS_H
#define SHRINCS_C_SHRINCS_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SHRINCS_SEED_BYTES        48
#define SHRINCS_STRUCTURE_BYTES   2
#define SHRINCS_SECKEY_BYTES      82
#define SHRINCS_PUBKEY_BYTES      48
#define SHRINCS_SL_SIG_BYTES      5777   /* stateless signature */
#define SHRINCS_SF_SIG_BYTES_MIN  548    /* stateful signature, leaf at depth 1 */
#define SHRINCS_SF_SIG_BYTES_MAX  4615   /* stateful signature, leaf at depth 255 (4-byte leaf index) */
#define SHRINCS_SIG_BYTES_MAX     SHRINCS_SL_SIG_BYTES
#define SHRINCS_CTX_BYTES_MAX     255

#define SHRINCS_SHAPE_UNBALANCED  0
#define SHRINCS_SHAPE_BALANCED    1
#define SHRINCS_BXMSS_MAX_DEPTH   64

#define SHRINCS_OK                 0
#define SHRINCS_ERR_STRUCTURE     -1   /* unknown shape, depth 0 or balanced depth > 64 */
#define SHRINCS_ERR_GRIND         -2   /* no WOTS+C counter found (practically impossible) */
#define SHRINCS_ERR_ARG           -3   /* ctx longer than 255 bytes */
#define SHRINCS_ERR_CACHE         -4   /* node cache of the wrong size, or not matching the key */
#define SHRINCS_ERR_FAULT         -5   /* shrincs_sign_checked: the two computations differ */
#define SHRINCS_ERR_ABORT         -6   /* the progress callback asked to stop; output wiped */

#define SHRINCS_CACHE_MAX_BXMSS_DEPTH 16   /* the node cache of BXMSS 16 is 2 MB */

/* Key generation from a 48-byte seed and a 2-byte FXMSS structure (shape, depth). The caller must reject depths
 * it cannot afford: a balanced tree of depth d costs 2^d WOTS+C key generations. */
int shrincs_keygen(uint8_t seckey[SHRINCS_SECKEY_BYTES], uint8_t pubkey[SHRINCS_PUBKEY_BYTES],
                   const uint8_t seed[SHRINCS_SEED_BYTES], const uint8_t structure[SHRINCS_STRUCTURE_BYTES]);

void shrincs_pubkey_from_seckey(uint8_t pubkey[SHRINCS_PUBKEY_BYTES], const uint8_t seckey[SHRINCS_SECKEY_BYTES]);

/* Signs on the stateful path when state_ctr is non-NULL and selects a usable leaf, otherwise on the stateless path.
 * sig must ALWAYS hold SHRINCS_SIG_BYTES_MAX bytes: a counter past the last leaf is not an error, it gives a
 * stateless signature of that size. *siglen receives the length; after an error it is 0 and sig may hold a part of
 * a signature. opt_rand may be NULL (deterministic stateless signing); the stateful path ignores it. msg and ctx may
 * be NULL when their length is 0 (also in shrincs_verify).
 * CAUTION: signing two different (message, ctx) pairs with the same key and the same *state_ctr breaks the
 * scheme. The caller must durably store the incremented counter BEFORE calling this function. */
int shrincs_sign(uint8_t *sig, size_t *siglen, const uint8_t *msg, size_t msglen, const uint8_t *ctx,
                 size_t ctxlen, const uint8_t seckey[SHRINCS_SECKEY_BYTES], const uint64_t *state_ctr,
                 const uint8_t opt_rand[16]);

/* Node cache: the specification suggests caching FXMSS nodes; this is one concrete form. All public FXMSS nodes are
 * kept, so that stateful signing reads the authentication path instead of recomputing it (same signatures, far
 * fewer hashes). The nodes are public, so the cache may live in untrusted storage (flash, host); check it with
 * shrincs_cache_check before use.
 * shrincs_cache_bytes: size for a structure (unbalanced depth d: 32*d; balanced: 16*(2^(d+1)-2), up to depth
 * SHRINCS_CACHE_MAX_BXMSS_DEPTH), 0 if not supported. */
size_t shrincs_cache_bytes(const uint8_t structure[SHRINCS_STRUCTURE_BYTES]);
int shrincs_cache_build(uint8_t *cache, size_t cachelen, const uint8_t seckey[SHRINCS_SECKEY_BYTES]);
/* 1 if every node in the cache is consistent and the root equals the public key's sf_root, else 0. */
int shrincs_cache_check(const uint8_t *cache, size_t cachelen, const uint8_t structure[SHRINCS_STRUCTURE_BYTES],
                        const uint8_t pubkey[SHRINCS_PUBKEY_BYTES]);
/* As shrincs_sign; cache may be NULL (then cachelen is ignored). A cache that is not NULL must have exactly
 * shrincs_cache_bytes() bytes, otherwise SHRINCS_ERR_CACHE; this includes structures without a cache (size 0).
 * The stateless path does not read the cache.
 * The cache is NOT checked here (only its length): a damaged cache gives an invalid signature and the leaf is spent.
 * Call shrincs_cache_check first, and verify every signature before release. */
int shrincs_sign_cached(uint8_t *sig, size_t *siglen, const uint8_t *msg, size_t msglen, const uint8_t *ctx,
                        size_t ctxlen, const uint8_t seckey[SHRINCS_SECKEY_BYTES], const uint64_t *state_ctr,
                        const uint8_t opt_rand[16], const uint8_t *cache, size_t cachelen);

/* Top tree cache for the stateless path (our addition): the top layer of the hypertree is a single XMSS tree that
 * every stateless signature uses. The cache keeps its 1022 public nodes below the root, so that signing reads that
 * layer's authentication path instead of recomputing it (one of five layers; same signatures). Like the node cache
 * it holds public values only and may live in untrusted storage; check it with shrincs_top_cache_check before use.
 * Only path nodes are taken from it. The values the one-time keys sign are always recomputed, so a wrong cache
 * cannot make a one-time key sign two different values; signing with it compares the resulting root with the
 * public key and returns SHRINCS_ERR_CACHE (output wiped) instead of an invalid signature. */
#define SHRINCS_TOP_CACHE_BYTES 16352
int shrincs_top_cache_build(uint8_t cache[SHRINCS_TOP_CACHE_BYTES], const uint8_t seckey[SHRINCS_SECKEY_BYTES]);
/* 1 if every node in the cache is consistent and the root equals the public key's sl_root, else 0. */
int shrincs_top_cache_check(const uint8_t cache[SHRINCS_TOP_CACHE_BYTES], const uint8_t pubkey[SHRINCS_PUBKEY_BYTES]);
/* Middle cache (experiment, 2026-12-13): all SHRINCS_MID_TREES trees of the second-highest layer of the hypertree,
 * SHRINCS_MID_TREE_BYTES each in the layout of the top tree cache (about 8.4 MB in all), so that stateless signing
 * reads that layer's authentication path as well. The root of such a tree is signed by a one-time key of the top
 * layer, so a wrong cache could make that key sign a wrong value: signing therefore checks the tree it uses (nodes
 * against leaves, root against the top tree cache, about 1350 compressions) and fails with SHRINCS_ERR_CACHE
 * before anything is signed with the top layer; it also compares the resulting root with the public key.
 * shrincs_mid_cache_build fills trees first .. first+count-1 (the cache argument is the whole array; parts may be
 * built separately), shrincs_mid_cache_check checks them against a top tree cache that was checked with
 * shrincs_top_cache_check (1 if all are right). shrincs_set_mid_cache installs the cache for stateless signing with
 * a top tree cache (shrincs_sign_caches, shrincs_sign_checked); NULL (default) turns it off. Global setting. */
#define SHRINCS_MID_TREES 512u
#define SHRINCS_MID_TREE_BYTES 16352u
#define SHRINCS_MID_CACHE_BYTES ((size_t)SHRINCS_MID_TREES * SHRINCS_MID_TREE_BYTES)
int shrincs_mid_cache_build(uint8_t *cache, const uint8_t seckey[SHRINCS_SECKEY_BYTES], uint32_t first,
                            uint32_t count);
int shrincs_mid_cache_check(const uint8_t *cache, const uint8_t seckey[SHRINCS_SECKEY_BYTES],
                            const uint8_t top_cache[SHRINCS_TOP_CACHE_BYTES], uint32_t first, uint32_t count);
void shrincs_set_mid_cache(const uint8_t *cache);

/* As shrincs_sign_cached, with the top tree cache for the stateless path; top_cache may be NULL. The stateful path
 * does not read it. It is NOT checked here. With a top tree cache the signature's root is compared with the public
 * key (SHRINCS_ERR_CACHE, output wiped, if they differ). */
int shrincs_sign_caches(uint8_t *sig, size_t *siglen, const uint8_t *msg, size_t msglen, const uint8_t *ctx,
                        size_t ctxlen, const uint8_t seckey[SHRINCS_SECKEY_BYTES], const uint64_t *state_ctr,
                        const uint8_t opt_rand[16], const uint8_t *cache, size_t cachelen,
                        const uint8_t top_cache[SHRINCS_TOP_CACHE_BYTES]);

/* As shrincs_sign_caches, but computes the signature twice and returns it only if both computations agree, else
 * SHRINCS_ERR_FAULT with siglen 0 and sig wiped (SHRINCS_SIG_BYTES_MAX bytes). This is a countermeasure against
 * computation faults, which the specification requires on hardware where faults are a concern: a fault during
 * stateless signing can make a one-time key sign a wrong value, and that signature still verifies. Costs about twice
 * the time of shrincs_sign_caches. Before and after, shrincs_hash_selftest checks the installed hash against known
 * answers, which catches a permanently wrong hash that both computations would repeat. A fault that repeats
 * identically in both computations and spares the known-answer blocks is not detected. The stateful counter is used
 * once: both computations use the same state_ctr, which gives the same signature. */
int shrincs_sign_checked(uint8_t *sig, size_t *siglen, const uint8_t *msg, size_t msglen, const uint8_t *ctx,
                         size_t ctxlen, const uint8_t seckey[SHRINCS_SECKEY_BYTES], const uint64_t *state_ctr,
                         const uint8_t opt_rand[16], const uint8_t *cache, size_t cachelen,
                         const uint8_t top_cache[SHRINCS_TOP_CACHE_BYTES]);

/* Known-answer test of the installed SHA-256 paths (streaming hash and short hash from a midstate, i.e. also a
 * platform's hardware hook). 1 if every answer is right, else 0. 7 compressions. */
int shrincs_hash_selftest(void);

/* Optional progress callback for long computations on a device: stateless signing (about 1.7 million compressions),
 * key generation and building the caches run for seconds there. While one of them runs, f(user) is called about once
 * per one-time public key and per 64 FORS leaves, i.e. every few hundred compressions: enough to feed a watchdog,
 * update a display or let other tasks run. If f returns nonzero, the computation stops early, its output is wiped
 * and the call returns SHRINCS_ERR_ABORT; for a stateful signature the leaf of state_ctr counts as spent, as for any
 * signature that was started. f must not call into this library. NULL (the default) turns it off; outputs are the
 * same with and without a callback. Global setting, like the SHA-256 hooks: one computation at a time. */
typedef int (*shrincs_progress_fn)(void *user);
void shrincs_set_progress(shrincs_progress_fn f, void *user);

/* Optional parallel runner for a device with more than one core. The library hands it independent jobs (the leaves
 * of XMSS and FORS subtrees in stateless signing, key generation and the top tree cache, up to 512 at a time): it
 * must call job(ctx, i, on_main) once for every i in 0 .. count-1, in any order and on any core, with on_main
 * nonzero only on the calling thread, and return when all calls have finished. Jobs hash through sha256.c, so every
 * hook installed there must be safe on each core that runs jobs, and shr_sha256_compressions may then miss a few
 * counts. Only jobs on the calling thread call the progress callback. NULL (the default) runs the jobs in order on the calling thread; the
 * outputs are the same either way. Global setting, like the SHA-256 hooks. */
typedef void (*shrincs_job_fn)(void *ctx, uint32_t i, int on_main);
typedef void (*shrincs_parallel_fn)(shrincs_job_fn job, void *ctx, uint32_t count);
void shrincs_set_parallel(shrincs_parallel_fn f);

#ifdef SHRINCS_SLH_DSA_128S
/* Test builds only (make test-slhdsa): FIPS 205 SLH-DSA-SHA2-128s, pure external interface. */
void shrincs_slhdsa_keygen(uint8_t sk[64], uint8_t pk[32], const uint8_t sk_seed[16], const uint8_t sk_prf[16],
                           const uint8_t pk_seed[16]);
size_t shrincs_slhdsa_sig_bytes(void);
int shrincs_slhdsa_sign(uint8_t *sig, const uint8_t sk[64], const uint8_t *msg, size_t msglen, const uint8_t *ctx,
                        size_t ctxlen, const uint8_t *addrnd);   /* addrnd: 16 bytes, or NULL for deterministic */
int shrincs_slhdsa_verify(const uint8_t pk[32], const uint8_t *msg, size_t msglen, const uint8_t *ctx,
                          size_t ctxlen, const uint8_t *sig, size_t siglen);
#endif

#ifdef SHRINCS_FAULT_TEST
void shrincs_fault_arm(unsigned long n);       /* test builds only: corrupt the n-th tweakable hash (0: none) */
unsigned long shrincs_fault_calls(void);       /* tweakable hashes since the last shrincs_fault_arm */
void shrincs_fault_arm_grind(unsigned long n); /* test builds only: corrupt the n-th WOTS+C grinding hash (0: none) */
unsigned long shrincs_fault_grind_calls(void); /* grinding hashes since the last shrincs_fault_arm_grind */
#endif

/* Returns 1 for a valid signature, 0 otherwise. */
int shrincs_verify(const uint8_t *msg, size_t msglen, const uint8_t *sig, size_t siglen, const uint8_t *ctx,
                   size_t ctxlen, const uint8_t pubkey[SHRINCS_PUBKEY_BYTES]);

#ifdef __cplusplus
}
#endif

#endif
