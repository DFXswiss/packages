/* SHRINCS, own C implementation. See shrincs.h for scope and source.
 * Structure follows the specification's algorithm list (impl/shrincs.py at commit 4a01ad5); names in comments refer
 * to it. All multi-byte integers are big-endian, as in the specification.
 * Copyright (c) 2026 21 Fruits. MIT License.
 */
#include "shrincs.h"
#include "sha256.h"

#include <string.h>

/* ---- Parameters (SHRINCS.md, "Parameters") ---- */
#define N 16
#define WOTS_C_CHAIN_BITS 4
#define WOTS_TW_CHAIN_BITS 4
#ifndef SHRINCS_SLH_DSA_128S
#define SPHX_LAYER_COUNT 5
#define SPHX_XMSS_HEIGHT 9
#define SPHX_FORS_HEIGHT 13
#define SPHX_FORS_COUNT 10
#else
/* Test builds only: the stateless part with the FIPS 205 parameter set SLH-DSA-SHA2-128s (h = 63, d = 7, h' = 9,
 * a = 12, k = 14, lg_w = 4, m = 30), to check it against NIST's ACVP vectors (make test-slhdsa). Never a real build:
 * the SHRINCS functions keep their sizes and are not usable in it. */
#define SPHX_LAYER_COUNT 7
#define SPHX_XMSS_HEIGHT 9
#define SPHX_FORS_HEIGHT 12
#define SPHX_FORS_COUNT 14
#endif
#define FXMSS_HEIGHT 255
#define BXMSS_MAX_DEPTH 32
#define FXMSS_INDEX_BITS 32

/* ---- Derived constants ---- */
#define W_MAX 15                                   /* 2^chain_bits - 1, both WOTS variants */
#define WOTS_TW_CHAIN_COUNT1 32                    /* ceil(128 / 4) */
#define WOTS_TW_CHECKSUM_MAX (WOTS_TW_CHAIN_COUNT1 * W_MAX) /* 480, 9 bits */
#define WOTS_TW_CHAIN_COUNT2 3                     /* ceil(9 / 4) */
#define WOTS_TW_CHAIN_COUNT (WOTS_TW_CHAIN_COUNT1 + WOTS_TW_CHAIN_COUNT2)
#define WOTS_TW_CHAINS_SIZE (WOTS_TW_CHAIN_COUNT * N)
#define WOTS_C_CHAIN_COUNT 32
#define WOTS_C_CHAINS_SIZE (WOTS_C_CHAIN_COUNT * N)
#define WOTS_C_CONSTANT_SUM 240                    /* ceil((31*15 + 16 - 2^0) / 2) */
#define SPHX_XMSS_SIGNATURE_SIZE (WOTS_TW_CHAINS_SIZE + N * SPHX_XMSS_HEIGHT)
#define HYPERTREE_SIGNATURE_SIZE (SPHX_LAYER_COUNT * SPHX_XMSS_SIGNATURE_SIZE)
#define FXMSS_SIGNATURE_SIZE_MIN (2 + WOTS_C_CHAINS_SIZE + N)
#define FXMSS_SIGNATURE_SIZE_MAX (2 + WOTS_C_CHAINS_SIZE + N * FXMSS_HEIGHT)
#define SF_SIGNATURE_SIZE_MIN (1 + N + 1 + FXMSS_SIGNATURE_SIZE_MIN)
#define SF_SIGNATURE_SIZE_MAX (1 + N + (FXMSS_INDEX_BITS + 7) / 8 + FXMSS_SIGNATURE_SIZE_MAX)
#define FORS_DIGEST_SIZE ((SPHX_FORS_COUNT * SPHX_FORS_HEIGHT + 7) / 8)   /* 17 = ceil(10*13 / 8) */
#define FORS_SIGNATURE_SIZE (N * SPHX_FORS_COUNT * (SPHX_FORS_HEIGHT + 1))
#define SPHX_TREE_INDEX_BITS (SPHX_XMSS_HEIGHT * (SPHX_LAYER_COUNT - 1)) /* 36 */
#define SPHX_DIGEST_TREE_INDEX_SIZE ((SPHX_TREE_INDEX_BITS + 7) / 8)       /* 5 */
#define SPHX_DIGEST_LEAF_INDEX_SIZE 2
#define SPHX_SIGNATURE_SIZE (N + FORS_SIGNATURE_SIZE + HYPERTREE_SIGNATURE_SIZE)
#define SL_SIGNATURE_SIZE (1 + SPHX_SIGNATURE_SIZE)

#if !defined(SHRINCS_SLH_DSA_128S) && (SL_SIGNATURE_SIZE != SHRINCS_SL_SIG_BYTES || \
    SF_SIGNATURE_SIZE_MIN != SHRINCS_SF_SIG_BYTES_MIN || SF_SIGNATURE_SIZE_MAX != SHRINCS_SF_SIG_BYTES_MAX)
#error "size constants out of sync with shrincs.h"
#endif
#if FORS_DIGEST_SIZE + SPHX_DIGEST_TREE_INDEX_SIZE + SPHX_DIGEST_LEAF_INDEX_SIZE > 32
#error "the message digest must fit one SHA-256 output (one MGF1 block)"
#endif

/* ---- Address types ---- */
enum {
    SL_WOTS_TW_HASH = 0, SL_WOTS_TW_PK = 1, SL_XMSS_TREE = 2, SL_FORS_TREE = 3, SL_FORS_ROOTS = 4,
    SL_WOTS_TW_PRF = 5, SL_FORS_PRF = 6, SF_WOTS_C_HASH = 16, SF_WOTS_C_PK = 17, SF_FXMSS_TREE = 18,
    SF_WOTS_C_PRF = 21, SF_WOTS_C_GRIND = 22,
};

/* ---- Helpers ---- */
/* Best-effort wiping: memset called through a volatile pointer, so that the compiler cannot drop the call. */
static void *(*const volatile wipe_fn)(void *, int, size_t) = memset;

static void wipe(void *p, size_t n)
{
    wipe_fn(p, 0, n);
}

static void be32(uint8_t *o, uint32_t x)
{
    o[0] = (uint8_t)(x >> 24); o[1] = (uint8_t)(x >> 16); o[2] = (uint8_t)(x >> 8); o[3] = (uint8_t)x;
}

static void be64(uint8_t *o, uint64_t x)
{
    for (int i = 0; i < 8; i++) o[i] = (uint8_t)(x >> (56 - 8 * i));
}

static uint64_t rd_be(const uint8_t *p, size_t n)
{
    uint64_t x = 0;
    for (size_t i = 0; i < n; i++) x = (x << 8) | p[i];
    return x;
}

/* Python's `x >> s` for s >= 0 on a 64-bit value: 0 once s reaches the width. */
static uint64_t shr64(uint64_t x, unsigned s) { return s >= 64 ? 0 : x >> s; }

/* Address.pack: height(1) || index(8) || type(1) || word1(4) || word2(4) || word3(4) = 22 bytes */
static void adrs(uint8_t a[22], uint8_t height, uint64_t index, uint8_t type, uint32_t w1, uint32_t w2, uint32_t w3)
{
    a[0] = height;
    be64(a + 1, index);
    a[9] = type;
    be32(a + 10, w1);
    be32(a + 14, w2);
    be32(a + 18, w3);
}

/* base_2b: leading out_len*b bits of x, missing trailing bits read as zero. b <= 16. */
static void base_2b(uint16_t *out, const uint8_t *x, size_t xlen, unsigned b, unsigned out_len)
{
    size_t j = 0;
    unsigned bits = 0;
    uint32_t total = 0;
    for (unsigned o = 0; o < out_len; o++) {
        while (bits < b) {
            total = (total << 8) | (j < xlen ? x[j] : 0);
            j++;
            bits += 8;
        }
        bits -= b;
        out[o] = (uint16_t)(total >> bits);
        total &= (1u << bits) - 1;
    }
}

/* ---- Keyed context: pk_seed || zeros(48) is one SHA-256 block, absorbed once (midstate). ---- */
typedef struct {
    uint8_t pk_seed[N];
    uint8_t sk_seed[N];   /* zero for verification */
    shr_sha256_ctx mid;
} kctx;

static void kctx_init(kctx *k, const uint8_t pk_seed[N], const uint8_t *sk_seed)
{
    uint8_t blk[64] = {0};
    memcpy(k->pk_seed, pk_seed, N);
    if (sk_seed) memcpy(k->sk_seed, sk_seed, N); else memset(k->sk_seed, 0, N);
    memcpy(blk, pk_seed, N);
    shr_sha256_init(&k->mid);
    shr_sha256_update(&k->mid, blk, 64);
}

/* Tweaked hash T_sl, T_sf, T_k, F, H and PRF: sha256(pk_seed || zeros(48) || ADRS || M)[:16] */
/* One-block path: with at most ONE_BLOCK_MAX bytes after the keyed block, message, padding and length fit a single
 * SHA-256 block, so the hash is one compression from the midstate. blk holds the n message bytes; this adds the
 * padding and the length (in bits, including the keyed block). SHRINCS_GENERIC_THASH switches the path off (for
 * comparison); both give the same bytes. */
#define ONE_BLOCK_MAX 55
#if N != 16
#error "shr_sha256_mid16 returns 16 bytes"
#endif

#ifndef SHRINCS_GENERIC_THASH
typedef union { uint8_t b[64]; uint32_t align[16]; } block;      /* aligned, as shr_sha256_mid16 asks */

/* padding and length (in bits, including the keyed block) after n message bytes */
static void pad_block(uint8_t blk[64], size_t n)
{
    uint32_t bits = (uint32_t)(64 + n) * 8;
    blk[n] = 0x80;
    memset(blk + n + 1, 0, 63 - n);
    blk[62] = (uint8_t)(bits >> 8);
    blk[63] = (uint8_t)bits;
}

static void one_block(uint8_t out[N], const kctx *k, uint8_t blk[64], size_t n)
{
    pad_block(blk, n);
    shr_sha256_mid16(out, k->mid.h, blk);
    wipe(blk, 64);                        /* the input may be secret */
}
#endif

#ifdef SHRINCS_FAULT_TEST
/* Test builds only: flip one bit in the output of the n-th tweakable hash after shrincs_fault_arm(n), or of the n-th
 * WOTS+C grinding hash after shrincs_fault_arm_grind(n), to check that shrincs_sign_checked notices a computation
 * fault. The two hooks count separately. Never defined in a real build. */
static unsigned long fault_at, fault_calls, grind_fault_at, grind_calls;
void shrincs_fault_arm(unsigned long n) { fault_at = n; fault_calls = 0; }
unsigned long shrincs_fault_calls(void) { return fault_calls; }
void shrincs_fault_arm_grind(unsigned long n) { grind_fault_at = n; grind_calls = 0; }
unsigned long shrincs_fault_grind_calls(void) { return grind_calls; }
#define FAULT_POINT(out) do { if (++fault_calls == fault_at) (out)[0] ^= 1; } while (0)
#define GRIND_FAULT_POINT(out) do { if (++grind_calls == grind_fault_at) (out)[0] ^= 1; } while (0)
#else
#define FAULT_POINT(out) do { } while (0)
#define GRIND_FAULT_POINT(out) do { } while (0)
#endif

static void thash(uint8_t out[N], const kctx *k, const uint8_t a[22], const uint8_t *m, size_t mlen)
{
#ifndef SHRINCS_GENERIC_THASH
    if (mlen <= ONE_BLOCK_MAX - 22) {
        block blk;
        memcpy(blk.b, a, 22);
        memcpy(blk.b + 22, m, mlen);      /* m may be out: it is copied before out is written */
        one_block(out, k, blk.b, 22 + mlen);
        FAULT_POINT(out);
        return;
    }
#endif
    shr_sha256_ctx c = k->mid;
    uint8_t d[32];
    shr_sha256_update(&c, a, 22);
    shr_sha256_update(&c, m, mlen);
    shr_sha256_final(&c, d);
    memcpy(out, d, N);
    wipe(d, sizeof d);                    /* for the PRF this is a secret chain or FORS value */
    FAULT_POINT(out);
}

static void prf(uint8_t out[N], const kctx *k, const uint8_t a[22])
{
    thash(out, k, a, k->sk_seed, N);
}

/* H_grind: sha256(pk_seed || zeros(48) || ADRS[:10] || digest || zeros(8) || counter(2))[:16] */
static void h_grind(uint8_t out[N], const kctx *k, uint8_t height, uint64_t index, const uint8_t digest[32],
                    uint16_t counter)
{
    uint8_t a[22], tail[10] = {0};
    adrs(a, height, index, SF_WOTS_C_GRIND, 0, 0, 0);
    tail[8] = (uint8_t)(counter >> 8);
    tail[9] = (uint8_t)counter;
#ifndef SHRINCS_GENERIC_THASH
    {
        block blk;                        /* 10 + 32 + 10 = 52 bytes */
        memcpy(blk.b, a, 10);
        memcpy(blk.b + 10, digest, 32);
        memcpy(blk.b + 42, tail, 10);
        one_block(out, k, blk.b, 52);
    }
#else
    uint8_t d[32];
    shr_sha256_ctx c = k->mid;
    shr_sha256_update(&c, a, 10);
    shr_sha256_update(&c, digest, 32);
    shr_sha256_update(&c, tail, 10);
    shr_sha256_final(&c, d);
    memcpy(out, d, N);
#endif
    GRIND_FAULT_POINT(out);
}

/* ---- Message pieces: 0x00 || len(ctx) || ctx || root || message (contextualized / bound message) ---- */
typedef struct {
    const uint8_t *ctx; size_t ctxlen;
    const uint8_t *root;               /* sf_root (stateless) or sl_root (stateful); NULL: none (SLH-DSA test) */
    const uint8_t *msg; size_t msglen;
} bmsg;

static void bmsg_update(shr_sha256_ctx *c, const bmsg *m)
{
    uint8_t hdr[2] = {0, (uint8_t)m->ctxlen};
    shr_sha256_update(c, hdr, 2);
    shr_sha256_update(c, m->ctx, m->ctxlen);
    if (m->root) shr_sha256_update(c, m->root, N);
    shr_sha256_update(c, m->msg, m->msglen);
}

/* HMAC-SHA256 with a key of exactly 64 bytes after padding; message = prefix || bound message. Returns 16 bytes. */
static void hmac16(uint8_t out[N], const uint8_t key64[64], const uint8_t *pre, size_t prelen, const bmsg *m)
{
    uint8_t k[64], inner[32];
    shr_sha256_ctx c;
    for (int i = 0; i < 64; i++) k[i] = key64[i] ^ 0x36;
    shr_sha256_init(&c);
    shr_sha256_update(&c, k, 64);
    shr_sha256_update(&c, pre, prelen);
    bmsg_update(&c, m);
    shr_sha256_final(&c, inner);
    for (int i = 0; i < 64; i++) k[i] = key64[i] ^ 0x5c;
    shr_sha256_init(&c);
    shr_sha256_update(&c, k, 64);
    shr_sha256_update(&c, inner, 32);
    shr_sha256_final(&c, inner);
    memcpy(out, inner, N);
    wipe(k, sizeof k);
    wipe(inner, sizeof inner);
}

/* PRF_msg_sl: hmac_sha256(sk_prf, opt_rand || M)[:16], key zero-padded */
static void prf_msg_sl(uint8_t R[N], const uint8_t sk_prf[N], const uint8_t opt_rand[N], const bmsg *m)
{
    uint8_t key[64] = {0};
    memcpy(key, sk_prf, N);
    hmac16(R, key, opt_rand, N, m);
    wipe(key, sizeof key);
}

/* PRF_msg_sf: hmac_sha256(sk_prf || 0xFF*48, pk_seed || leaf || M)[:16] */
static void prf_msg_sf(uint8_t R[N], const uint8_t sk_prf[N], const uint8_t pk_seed[N], const uint8_t leaf[9],
                       const bmsg *m)
{
    uint8_t key[64], pre[N + 9];
    memcpy(key, sk_prf, N);
    memset(key + N, 0xff, 64 - N);
    memcpy(pre, pk_seed, N);
    memcpy(pre + N, leaf, 9);
    hmac16(R, key, pre, sizeof pre, m);
    wipe(key, sizeof key);
}

/* H_msg_sl: sha256(R || pk_seed || sha256(R || pk_seed || sl_root || M) || zeros(4)) */
static void h_msg_sl(uint8_t out[32], const uint8_t R[N], const uint8_t pk_seed[N], const uint8_t sl_root[N],
                     const bmsg *m)
{
    uint8_t inner[32], z[4] = {0};
    shr_sha256_ctx c;
    shr_sha256_init(&c);
    shr_sha256_update(&c, R, N);
    shr_sha256_update(&c, pk_seed, N);
    shr_sha256_update(&c, sl_root, N);
    bmsg_update(&c, m);
    shr_sha256_final(&c, inner);
    shr_sha256_init(&c);
    shr_sha256_update(&c, R, N);
    shr_sha256_update(&c, pk_seed, N);
    shr_sha256_update(&c, inner, 32);
    shr_sha256_update(&c, z, 4);
    shr_sha256_final(&c, out);
}

/* H_msg_sf: sha256(R || pk_seed || sha256(R || pk_seed || sf_root || leaf || M) || leaf) */
static void h_msg_sf(uint8_t out[32], const uint8_t R[N], const uint8_t pk_seed[N], const uint8_t sf_root[N],
                     const uint8_t leaf[9], const bmsg *m)
{
    uint8_t inner[32];
    shr_sha256_ctx c;
    shr_sha256_init(&c);
    shr_sha256_update(&c, R, N);
    shr_sha256_update(&c, pk_seed, N);
    shr_sha256_update(&c, sf_root, N);
    shr_sha256_update(&c, leaf, 9);
    bmsg_update(&c, m);
    shr_sha256_final(&c, inner);
    shr_sha256_init(&c);
    shr_sha256_update(&c, R, N);
    shr_sha256_update(&c, pk_seed, N);
    shr_sha256_update(&c, inner, 32);
    shr_sha256_update(&c, leaf, 9);
    shr_sha256_final(&c, out);
}

static void leaf_bytes(uint8_t leaf[9], uint8_t height, uint64_t index)
{
    leaf[0] = height;
    be64(leaf + 1, index);
}

/* =========================== WOTS chains (both variants) =========================== */

/* The count chains of one WOTS key: chain i starts from vals + N*i, runs from start[i] (0 if start is NULL) to
 * stop[i] (W_MAX if stop is NULL) with the address (height, index, type, w1, i, j), and its end value replaces
 * vals + N*i. With prf_type nonzero the start values are not read but derived first, chain i's as
 * PRF(height, index, prf_type, prf_w1, i, 0), i.e. a tweaked hash of sk_seed in the same block layout as a chain
 * step with j = 0 (only for chains that start at 0). With the one-block path all chains go to shr_sha256_chains at
 * once, the PRFs as one step before, so that a platform hook can interleave them; fault-test and generic builds
 * keep one tweaked hash per step (the fault hooks count those). */
#define CHAINS_MAX WOTS_TW_CHAIN_COUNT
#if WOTS_C_CHAIN_COUNT > CHAINS_MAX
#error "CHAINS_MAX too small"
#endif
static void chains(uint8_t *vals, const uint16_t *start, const uint16_t *stop, unsigned count, const kctx *k,
                   uint8_t height, uint64_t index, uint8_t type, uint32_t w1, uint8_t prf_type, uint32_t prf_w1)
{
#if !defined(SHRINCS_GENERIC_THASH) && !defined(SHRINCS_FAULT_TEST)
    block b[CHAINS_MAX];
    uint8_t s[CHAINS_MAX] = {0}, e[CHAINS_MAX] = {0};   /* initialised for the compiler's flow analysis */
    for (unsigned i = 0; i < count; i++) {
        uint8_t *p = b[i].b;
        adrs(p, height, index, prf_type ? prf_type : type, prf_type ? prf_w1 : w1, i, 0);
        memcpy(p + 22, prf_type ? k->sk_seed : vals + N * i, N);
        pad_block(p, 22 + N);
        s[i] = 0;
        e[i] = 1;
    }
    if (prf_type) {
        shr_sha256_chains(k->mid.h, b[0].b, count, s, e);     /* the PRFs: one step with j = 0 */
        for (unsigned i = 0; i < count; i++) adrs(b[i].b, height, index, type, w1, i, 0);  /* value stays */
    }
    for (unsigned i = 0; i < count; i++) {
        s[i] = (uint8_t)(start ? start[i] : 0);
        e[i] = (uint8_t)(stop ? stop[i] : W_MAX);
    }
    shr_sha256_chains(k->mid.h, b[0].b, count, s, e);
    for (unsigned i = 0; i < count; i++) memcpy(vals + N * i, b[i].b + 22, N);
    wipe(b, sizeof b[0] * count);         /* chain values may be secret */
#else
    uint8_t a[22];
    for (unsigned i = 0; i < count; i++) {
        unsigned j0 = start ? start[i] : 0, j1 = stop ? stop[i] : W_MAX;
        if (prf_type) {
            adrs(a, height, index, prf_type, prf_w1, i, 0);
            prf(vals + N * i, k, a);
        }
        for (unsigned j = j0; j < j1; j++) {
            adrs(a, height, index, type, w1, i, j);
            thash(vals + N * i, k, a, vals + N * i, N);
        }
    }
#endif
}

/* =========================== WOTS-TW (stateless) =========================== */

static void wots_tw_indexes(uint16_t idx[WOTS_TW_CHAIN_COUNT], const uint8_t msg[N])
{
    unsigned sum = 0, csum;
    base_2b(idx, msg, N, WOTS_TW_CHAIN_BITS, WOTS_TW_CHAIN_COUNT1);
    for (int i = 0; i < WOTS_TW_CHAIN_COUNT1; i++) sum += idx[i];
    csum = WOTS_TW_CHECKSUM_MAX - sum;
    for (int i = 0; i < WOTS_TW_CHAIN_COUNT2; i++)
        idx[WOTS_TW_CHAIN_COUNT - 1 - i] = (uint16_t)((csum >> (WOTS_TW_CHAIN_BITS * i)) & W_MAX);
}

/* ---- Progress callback (optional, see shrincs.h). tick() runs once per one-time public key (WOTS-TW, WOTS+C) and
 * once per 64 FORS leaves, i.e. every few hundred compressions. Once the callback asks to stop, every further key
 * and subtree is skipped (zeros), so the computation unwinds quickly; the public entry points then wipe their output
 * and return SHRINCS_ERR_ABORT. Global state, like the SHA-256 hooks: one computation at a time. ---- */
static shrincs_progress_fn progress_fn;
static void *progress_user;
static volatile int aborted;              /* read by jobs on other cores (shrincs_set_parallel) */

void shrincs_set_progress(shrincs_progress_fn f, void *user)
{
    progress_fn = f;
    progress_user = user;
}

static int tick(void)
{
    if (!aborted && progress_fn && progress_fn(progress_user)) aborted = 1;
    return aborted;
}

#define FORS_TICK_LEAVES 64                /* one tick per 64 FORS leaves */

/* ---- Parallel runner (optional, see shrincs.h) ---- */
static shrincs_parallel_fn parallel_fn;

void shrincs_set_parallel(shrincs_parallel_fn f)
{
    parallel_fn = f;
}

static void run_jobs(shrincs_job_fn job, void *ctx, uint32_t count)
{
    if (parallel_fn) {
        parallel_fn(job, ctx, count);
    } else {
        for (uint32_t i = 0; i < count; i++) job(ctx, i, 1);
    }
}

/* No tick here: the callers tick (only on the calling thread). */
static void wots_tw_pk_gen(uint8_t out[N], const kctx *k, uint8_t layer, uint64_t tree, uint32_t kp)
{
    uint8_t tips[WOTS_TW_CHAINS_SIZE], a[22];
    chains(tips, NULL, NULL, WOTS_TW_CHAIN_COUNT, k, layer, tree, SL_WOTS_TW_HASH, kp, SL_WOTS_TW_PRF, kp);
    adrs(a, layer, tree, SL_WOTS_TW_PK, kp, 0, 0);
    thash(out, k, a, tips, sizeof tips);
}

static void wots_tw_sign(uint8_t sig[WOTS_TW_CHAINS_SIZE], const uint8_t msg[N], const kctx *k, uint8_t layer,
                         uint64_t tree, uint32_t kp)
{
    uint16_t idx[WOTS_TW_CHAIN_COUNT];
    wots_tw_indexes(idx, msg);
    chains(sig, NULL, idx, WOTS_TW_CHAIN_COUNT, k, layer, tree, SL_WOTS_TW_HASH, kp, SL_WOTS_TW_PRF, kp);
}

static void wots_tw_pk_from_sig(uint8_t out[N], const uint8_t *sig, const uint8_t msg[N], const kctx *k,
                                uint8_t layer, uint64_t tree, uint32_t kp)
{
    uint16_t idx[WOTS_TW_CHAIN_COUNT];
    uint8_t tips[WOTS_TW_CHAINS_SIZE], a[22];
    wots_tw_indexes(idx, msg);
    memcpy(tips, sig, sizeof tips);
    chains(tips, idx, NULL, WOTS_TW_CHAIN_COUNT, k, layer, tree, SL_WOTS_TW_HASH, kp, 0, 0);
    adrs(a, layer, tree, SL_WOTS_TW_PK, kp, 0, 0);
    thash(out, k, a, tips, sizeof tips);
}

/* =========================== Leaf batches (stateless) =========================== */

/* The leaves of an XMSS tree (WOTS-TW public keys) or of a FORS tree, computed as independent jobs through the
 * parallel runner, then folded on the calling thread. BATCH_HEIGHT bounds a batch to 2^8 leaves (4 KB of stack). */
#define BATCH_HEIGHT 8
#define GROUP 16                          /* FORS leaves per job; inner nodes per batch of independent hashes */
#if !defined(SHRINCS_GENERIC_THASH) && !defined(SHRINCS_FAULT_TEST)
#define HASH_BATCH 1                      /* independent hashes go to shr_sha256_many together */
#endif

typedef struct {
    const kctx *k;
    uint8_t *out;                         /* leaf i goes to out + N*i */
    uint64_t tree;
    uint32_t first;                       /* index of leaf 0 in its tree */
    uint32_t count;                       /* leaves in the batch */
    uint32_t kp;                          /* FORS: key pair (address word 1) */
    uint8_t layer;
    int fors;
} leaves_ctx;

/* XMSS: job i is leaf i. FORS: job i is the leaves GROUP*i .. GROUP*i + GROUP - 1 (fewer at the end): first the
 * secret values (PRF), then the leaves, each as one batch of independent hashes. */
static void leaf_job(void *p, uint32_t i, int on_main)
{
    const leaves_ctx *c = (const leaves_ctx *)p;
    if (!c->fors) {
        uint8_t *out = c->out + N * i;
        if (on_main) tick();
        if (aborted) { memset(out, 0, N); return; }
        wots_tw_pk_gen(out, c->k, c->layer, c->tree, c->first + i);
        return;
    }
    uint32_t i0 = GROUP * i, n = c->count - i0 < GROUP ? c->count - i0 : GROUP, idx0 = c->first + i0;
    uint8_t *out = c->out + N * i0;
    if (on_main)
        for (uint32_t j = 0; j < n; j++)
            if ((idx0 + j) % FORS_TICK_LEAVES == 0) tick();
    if (aborted || n == 0) { memset(out, 0, N * n); return; }
#ifdef HASH_BATCH
    block b[GROUP];
    uint8_t sk[GROUP * N];
    for (uint32_t j = 0; j < n; j++) {
        adrs(b[j].b, 0, c->tree, SL_FORS_PRF, c->kp, 0, idx0 + j);
        memcpy(b[j].b + 22, c->k->sk_seed, N);
        pad_block(b[j].b, 22 + N);
    }
    shr_sha256_many(sk, c->k->mid.h, b[0].b, n);
    for (uint32_t j = 0; j < n; j++) {
        b[j].b[9] = SL_FORS_TREE;         /* same address apart from the type */
        memcpy(b[j].b + 22, sk + N * j, N);
    }
    shr_sha256_many(out, c->k->mid.h, b[0].b, n);
    wipe(b, sizeof b[0] * n);
    wipe(sk, N * n);
#else
    for (uint32_t j = 0; j < n; j++) {
        uint8_t sk[N], a[22];
        adrs(a, 0, c->tree, SL_FORS_PRF, c->kp, 0, idx0 + j);
        prf(sk, c->k, a);
        adrs(a, 0, c->tree, SL_FORS_TREE, c->kp, 0, idx0 + j);
        thash(out + N * j, c->k, a, sk, N);
        wipe(sk, N);
    }
#endif
}

static uint32_t leaf_jobs(const leaves_ctx *c)
{
    return c->fors ? (c->count + GROUP - 1) / GROUP : c->count;
}

/* Root of the subtree of height h <= BATCH_HEIGHT over the leaves c->first .. c->first + 2^h - 1. With auth, also the
 * authentication path of leaf own (inside the subtree) for the heights 0 .. h-1, at auth + N*j. Inner nodes have
 * the address (layer, tree, type, w1, height, index). */
static void subtree(uint8_t root[N], const leaves_ctx *in, unsigned h, uint8_t type, uint32_t w1, uint32_t own,
                    uint8_t *auth)
{
    uint8_t buf[N << BATCH_HEIGHT], a[22];
    leaves_ctx lc = *in, *c = &lc;
    c->out = buf;
    c->count = 1u << h;
    run_jobs(leaf_job, c, leaf_jobs(c));
    if (aborted) { memset(root, 0, N); if (auth) memset(auth, 0, N * h); return; }
    for (unsigned l = 0; l < h; l++) {
        uint32_t base = c->first >> l, pairs = 1u << (h - l - 1);
        if (auth) memcpy(auth + N * l, buf + N * (((own >> l) - base) ^ 1), N);
#ifdef HASH_BATCH
        /* node i of the next level goes to buf + N*i; a batch reads its children before writing, and later batches
           read from 2*N*i >= N*(i + GROUP), past what was written */
        (void)a;
        for (uint32_t i0 = 0; i0 < pairs; i0 += GROUP) {
            block b[GROUP];
            uint32_t n = pairs - i0 < GROUP ? pairs - i0 : GROUP;
            for (uint32_t j = 0; j < n; j++) {
                adrs(b[j].b, c->layer, c->tree, type, w1, l + 1, (base >> 1) + i0 + j);
                memcpy(b[j].b + 22, buf + 2 * N * (i0 + j), 2 * N);
                pad_block(b[j].b, 22 + 2 * N);
            }
            shr_sha256_many(buf + N * i0, c->k->mid.h, b[0].b, n);
        }
#else
        for (uint32_t i = 0; i < pairs; i++) {
            adrs(a, c->layer, c->tree, type, w1, l + 1, (base >> 1) + i);
            thash(buf + N * i, c->k, a, buf + 2 * N * i, 2 * N);   /* the input is read before out is written */
        }
#endif
    }
    memcpy(root, buf, N);
}

/* =========================== XMSS and hypertree (stateless) =========================== */

static void xmss_node(uint8_t out[N], const kctx *k, uint32_t idx, uint32_t height, uint8_t layer, uint64_t tree)
{
    uint8_t ch[2 * N], a[22];
    if (aborted) { memset(out, 0, N); return; }
    if (height <= BATCH_HEIGHT) {
        leaves_ctx c = { k, NULL, tree, idx << height, 0, 0, layer, 0 };
        subtree(out, &c, height, SL_XMSS_TREE, 0, 0, NULL);
        return;
    }
    xmss_node(ch, k, idx << 1, height - 1, layer, tree);
    xmss_node(ch + N, k, (idx << 1) + 1, height - 1, layer, tree);
    adrs(a, layer, tree, SL_XMSS_TREE, 0, height, idx);
    thash(out, k, a, ch, sizeof ch);
}

/* Top tree cache: every node of the top XMSS tree below its root, N bytes each; (height h, index i) at
 * (2^(SPHX_XMSS_HEIGHT - h) - 2 + i), i.e. ordered by depth as in the balanced FXMSS cache. */
static size_t top_slot(unsigned height, uint32_t index)
{
    return ((size_t)1 << (SPHX_XMSS_HEIGHT - height)) - 2 + index;
}

/* With top (the top tree cache) the authentication path is read instead of recomputed. Only path nodes come from the
 * cache; the value this tree's one-time key signs is always computed by the caller. */
static void xmss_sign(uint8_t sig[SPHX_XMSS_SIGNATURE_SIZE], const uint8_t msg[N], const kctx *k, uint32_t kp,
                      uint8_t layer, uint64_t tree, const uint8_t *top)
{
    uint8_t *auth = sig + WOTS_TW_CHAINS_SIZE;
    wots_tw_sign(sig, msg, k, layer, tree, kp);
    if (top) {
        for (uint32_t j = 0; j < SPHX_XMSS_HEIGHT; j++) memcpy(auth + N * j, top + N * top_slot(j, (kp >> j) ^ 1), N);
        return;
    }
    /* the batch around kp gives the lower path nodes, one batch per higher sibling the others */
    unsigned hb = SPHX_XMSS_HEIGHT < BATCH_HEIGHT ? SPHX_XMSS_HEIGHT : BATCH_HEIGHT;
    uint8_t root[N];
    leaves_ctx c = { k, NULL, tree, (kp >> hb) << hb, 0, 0, layer, 0 };
    subtree(root, &c, hb, SL_XMSS_TREE, 0, kp, auth);
    for (uint32_t j = hb; j < SPHX_XMSS_HEIGHT; j++) xmss_node(auth + N * j, k, (kp >> j) ^ 1, j, layer, tree);
}

static void xmss_pk_from_sig(uint8_t out[N], uint32_t kp, const uint8_t *sig, const uint8_t msg[N], const kctx *k,
                             uint8_t layer, uint64_t tree)
{
    uint8_t node[N], buf[2 * N], a[22];
    wots_tw_pk_from_sig(node, sig, msg, k, layer, tree, kp);
    for (uint32_t h = 0; h < SPHX_XMSS_HEIGHT; h++) {
        const uint8_t *sib = sig + WOTS_TW_CHAINS_SIZE + N * h;
        adrs(a, layer, tree, SL_XMSS_TREE, 0, h + 1, kp >> (h + 1));
        if ((kp >> h) & 1) { memcpy(buf, sib, N); memcpy(buf + N, node, N); }
        else               { memcpy(buf, node, N); memcpy(buf + N, sib, N); }
        thash(node, k, a, buf, sizeof buf);
    }
    memcpy(out, node, N);
}

/* top: the top tree cache or NULL. The top layer has a single tree (tree index 0), the same for every signature. */
static int mid_tree_ok(const uint8_t *tc, const kctx *k, uint32_t t, const uint8_t *top);

/* top: the top tree cache or NULL; mid: the middle cache (shrincs_set_mid_cache) or NULL, used only with top. The
 * root the signature leads to goes to root. 0 if the middle cache's tree fails its check (nothing signed with the
 * top layer's one-time key then), else 1. */
static int hypertree_sign(uint8_t *sig, uint8_t root[N], const uint8_t msg_in[N], const kctx *k, uint64_t tree,
                          uint32_t leaf, const uint8_t *top, const uint8_t *mid)
{
    uint8_t msg[N];
    memcpy(msg, msg_in, N);
    for (uint8_t j = 0; j < SPHX_LAYER_COUNT; j++) {
        uint8_t *ls = sig + (size_t)j * SPHX_XMSS_SIGNATURE_SIZE;
        const uint8_t *cache = NULL;
        if (j == SPHX_LAYER_COUNT - 1) cache = top;
        if (j == SPHX_LAYER_COUNT - 2 && top && mid) {
            cache = mid + SHRINCS_MID_TREE_BYTES * (size_t)tree;
            /* the next layer's one-time key signs this tree's root: check the tree against the top cache first */
            if (!mid_tree_ok(cache, k, (uint32_t)tree, top)) return 0;
        }
        xmss_sign(ls, msg, k, leaf, j, tree, cache);
        xmss_pk_from_sig(msg, leaf, ls, msg, k, j, tree);
        leaf = (uint32_t)(tree & ((1u << SPHX_XMSS_HEIGHT) - 1));
        tree >>= SPHX_XMSS_HEIGHT;
    }
    memcpy(root, msg, N);
    return 1;
}

static int hypertree_verify(const uint8_t msg_in[N], const uint8_t *sig, const kctx *k, uint64_t tree,
                            uint32_t leaf, const uint8_t sl_root[N])
{
    uint8_t msg[N];
    memcpy(msg, msg_in, N);
    for (uint8_t j = 0; j < SPHX_LAYER_COUNT; j++) {
        xmss_pk_from_sig(msg, leaf, sig + (size_t)j * SPHX_XMSS_SIGNATURE_SIZE, msg, k, j, tree);
        leaf = (uint32_t)(tree & ((1u << SPHX_XMSS_HEIGHT) - 1));
        tree >>= SPHX_XMSS_HEIGHT;
    }
    return memcmp(msg, sl_root, N) == 0;
}

/* =========================== FORS (stateless) =========================== */

static void fors_node(uint8_t out[N], const kctx *k, uint32_t idx, uint32_t height, uint64_t tree, uint32_t kp)
{
    uint8_t ch[2 * N], a[22];
    if (aborted) { memset(out, 0, N); return; }
    if (height <= BATCH_HEIGHT) {
        leaves_ctx c = { k, NULL, tree, idx << height, 0, kp, 0, 1 };
        subtree(out, &c, height, SL_FORS_TREE, kp, 0, NULL);
        return;
    }
    fors_node(ch, k, idx << 1, height - 1, tree, kp);
    fors_node(ch + N, k, (idx << 1) + 1, height - 1, tree, kp);
    adrs(a, 0, tree, SL_FORS_TREE, kp, height, idx);
    thash(out, k, a, ch, sizeof ch);
}

static void fors_sign(uint8_t *sig, const uint8_t md[FORS_DIGEST_SIZE], const kctx *k, uint64_t tree, uint32_t kp)
{
    uint16_t is[SPHX_FORS_COUNT];
    uint8_t a[22];
    base_2b(is, md, FORS_DIGEST_SIZE, SPHX_FORS_HEIGHT, SPHX_FORS_COUNT);
    for (uint32_t i = 0; i < SPHX_FORS_COUNT; i++) {
        uint32_t ti = (i << SPHX_FORS_HEIGHT) + is[i];
        adrs(a, 0, tree, SL_FORS_PRF, kp, 0, ti);
        prf(sig, k, a);
        sig += N;
        unsigned hb = SPHX_FORS_HEIGHT < BATCH_HEIGHT ? SPHX_FORS_HEIGHT : BATCH_HEIGHT;
        uint8_t root[N];
        leaves_ctx c = { k, NULL, tree, (ti >> hb) << hb, 0, kp, 0, 1 };
        subtree(root, &c, hb, SL_FORS_TREE, kp, ti, sig);
        for (uint32_t j = hb; j < SPHX_FORS_HEIGHT; j++) fors_node(sig + N * j, k, (ti >> j) ^ 1, j, tree, kp);
        sig += N * SPHX_FORS_HEIGHT;
    }
}

static void fors_pk_from_sig(uint8_t out[N], const uint8_t *sig, const uint8_t md[FORS_DIGEST_SIZE], const kctx *k,
                             uint64_t tree, uint32_t kp)
{
    uint16_t is[SPHX_FORS_COUNT];
    uint8_t roots[SPHX_FORS_COUNT * N], node[N], buf[2 * N], a[22];
    base_2b(is, md, FORS_DIGEST_SIZE, SPHX_FORS_HEIGHT, SPHX_FORS_COUNT);
    for (uint32_t i = 0; i < SPHX_FORS_COUNT; i++) {
        const uint8_t *s = sig + (size_t)i * N * (SPHX_FORS_HEIGHT + 1);
        uint32_t ti = (i << SPHX_FORS_HEIGHT) + is[i];
        adrs(a, 0, tree, SL_FORS_TREE, kp, 0, ti);
        thash(node, k, a, s, N);
        for (uint32_t j = 0; j < SPHX_FORS_HEIGHT; j++) {
            const uint8_t *sib = s + N * (j + 1);
            adrs(a, 0, tree, SL_FORS_TREE, kp, j + 1, ti >> (j + 1));
            if ((ti >> j) & 1) { memcpy(buf, sib, N); memcpy(buf + N, node, N); }
            else               { memcpy(buf, node, N); memcpy(buf + N, sib, N); }
            thash(node, k, a, buf, sizeof buf);
        }
        memcpy(roots + N * i, node, N);
    }
    adrs(a, 0, tree, SL_FORS_ROOTS, kp, 0, 0);
    thash(out, k, a, roots, sizeof roots);
}

/* =========================== SLH-DSA (stateless) =========================== */

static void slh_digest(uint8_t md[FORS_DIGEST_SIZE], uint64_t *tree, uint32_t *leaf, const uint8_t R[N],
                       const uint8_t pk_seed[N], const uint8_t sl_root[N], const bmsg *m)
{
    uint8_t d[32];
    h_msg_sl(d, R, pk_seed, sl_root, m);
    memcpy(md, d, FORS_DIGEST_SIZE);
    *tree = rd_be(d + FORS_DIGEST_SIZE, SPHX_DIGEST_TREE_INDEX_SIZE) & ((1ull << SPHX_TREE_INDEX_BITS) - 1);
    *leaf = (uint32_t)(rd_be(d + FORS_DIGEST_SIZE + SPHX_DIGEST_TREE_INDEX_SIZE, SPHX_DIGEST_LEAF_INDEX_SIZE) &
                       ((1u << SPHX_XMSS_HEIGHT) - 1));
}

/* 1 if the signature leads to sl_root. Without caches the root is not compared (as before: nothing read from
 * storage could have changed it). */
static int slh_dsa_sign(uint8_t *sig, const bmsg *m, const kctx *k, const uint8_t sk_prf[N],
                        const uint8_t sl_root[N], const uint8_t *opt_rand, const uint8_t *top, const uint8_t *mid)
{
    uint8_t md[FORS_DIGEST_SIZE], fpk[N], root[N];
    uint64_t tree;
    uint32_t leaf;
    prf_msg_sl(sig, sk_prf, opt_rand ? opt_rand : k->pk_seed, m);
    slh_digest(md, &tree, &leaf, sig, k->pk_seed, sl_root, m);
    fors_sign(sig + N, md, k, tree, leaf);
    fors_pk_from_sig(fpk, sig + N, md, k, tree, leaf);
    if (!hypertree_sign(sig + N + FORS_SIGNATURE_SIZE, root, fpk, k, tree, leaf, top, mid)) return 0;
    return aborted || !top || memcmp(root, sl_root, N) == 0;
}

/* ---- Top tree cache (our addition, the stateless counterpart of the FXMSS node cache further down): the top layer
 * of the hypertree is one XMSS tree, used by every stateless signature. Its nodes are hashes of WOTS-TW public keys
 * and therefore public. ---- */

#if SHRINCS_TOP_CACHE_BYTES != N * ((2 << SPHX_XMSS_HEIGHT) - 2)
#error "top tree cache size out of sync with shrincs.h"
#endif

/* Recomputes the internal nodes from the leaves in the cache and returns the root in out. With fill (the same cache,
 * writable) it stores them; with fill NULL the stored ones must equal the recomputed ones (returns 0 otherwise). */
static int tree_fold(uint8_t out[N], const uint8_t *cache, uint8_t *fill, const kctx *k, uint8_t layer,
                     uint64_t tree)
{
    uint8_t node[N] = {0};                /* written at the top level; initialised for the compiler's flow analysis */
    for (unsigned h = 1; h <= SPHX_XMSS_HEIGHT; h++) {
        uint32_t cnt = 1u << (SPHX_XMSS_HEIGHT - h);
#ifdef HASH_BATCH
        /* the nodes of a level are independent: GROUP at a time through shr_sha256_many */
        for (uint32_t i0 = 0; i0 < cnt; i0 += GROUP) {
            block b[GROUP];
            uint8_t nodes[GROUP * N];
            uint32_t n = cnt - i0 < GROUP ? cnt - i0 : GROUP;
            for (uint32_t j = 0; j < n; j++) {
                adrs(b[j].b, layer, tree, SL_XMSS_TREE, 0, h, i0 + j);
                memcpy(b[j].b + 22, cache + N * top_slot(h - 1, 2 * (i0 + j)), 2 * N);   /* adjacent children */
                pad_block(b[j].b, 22 + 2 * N);
            }
            shr_sha256_many(nodes, k->mid.h, b[0].b, n);
            for (uint32_t j = 0; j < n; j++) {
                if (h == SPHX_XMSS_HEIGHT) { memcpy(node, nodes, N); break; }
                size_t slot = N * top_slot(h, i0 + j);
                if (fill) memcpy(fill + slot, nodes + N * j, N);
                else if (memcmp(cache + slot, nodes + N * j, N)) return 0;
            }
        }
#else
        uint8_t a[22];
        for (uint32_t i = 0; i < cnt; i++) {
            adrs(a, layer, tree, SL_XMSS_TREE, 0, h, i);
            thash(node, k, a, cache + N * top_slot(h - 1, 2 * i), 2 * N);   /* both children are adjacent */
            if (h < SPHX_XMSS_HEIGHT) {
                size_t slot = N * top_slot(h, i);
                if (fill) memcpy(fill + slot, node, N);
                else if (memcmp(cache + slot, node, N)) return 0;
            }
        }
#endif
    }
    memcpy(out, node, N);
    return 1;
}

int shrincs_top_cache_build(uint8_t cache[SHRINCS_TOP_CACHE_BYTES], const uint8_t seckey[SHRINCS_SECKEY_BYTES])
{
    uint8_t root[N];
    kctx k;
    aborted = 0;
    kctx_init(&k, seckey + 32, seckey);
    leaves_ctx c = { &k, cache + N * top_slot(0, 0), 0, 0, 1u << SPHX_XMSS_HEIGHT, 0, SPHX_LAYER_COUNT - 1, 0 };
    run_jobs(leaf_job, &c, leaf_jobs(&c));    /* the leaves are adjacent in the cache */
    tree_fold(root, cache, cache, &k, SPHX_LAYER_COUNT - 1, 0);
    wipe(&k, sizeof k);
    if (aborted) { wipe(cache, SHRINCS_TOP_CACHE_BYTES); return SHRINCS_ERR_ABORT; }
    return memcmp(root, seckey + 48, N) ? SHRINCS_ERR_CACHE : SHRINCS_OK;
}

int shrincs_top_cache_check(const uint8_t cache[SHRINCS_TOP_CACHE_BYTES], const uint8_t pubkey[SHRINCS_PUBKEY_BYTES])
{
    uint8_t root[N];
    kctx k;
    kctx_init(&k, pubkey, NULL);
    if (!tree_fold(root, cache, NULL, &k, SPHX_LAYER_COUNT - 1, 0)) return 0;
    return memcmp(root, pubkey + 16, N) == 0;
}

/* ---- Middle cache (experiment, 2026-12-13): every tree of the second-highest layer, same layout per tree as the top
 * tree cache. Unlike the top tree cache it feeds a value that a one-time key signs (the tree's root, signed by the
 * top layer), so each tree is checked before that: its nodes against its leaves, and its root against the top
 * layer's one-time public key in the (checked) top tree cache, by signing the root and recovering the key. ---- */
#if SHRINCS_MID_TREE_BYTES != SHRINCS_TOP_CACHE_BYTES || SHRINCS_MID_TREES != (1u << SPHX_XMSS_HEIGHT)
#error "middle cache sizes out of sync with shrincs.h"
#endif
static const uint8_t *mid_cache;

void shrincs_set_mid_cache(const uint8_t *cache)
{
    mid_cache = cache;
}

static int mid_tree_ok(const uint8_t *tc, const kctx *k, uint32_t t, const uint8_t *top)
{
    uint8_t root[N], ws[WOTS_TW_CHAINS_SIZE], pk[N];
    int ok = tree_fold(root, tc, NULL, k, SPHX_LAYER_COUNT - 2, t);
    if (ok) {
        wots_tw_sign(ws, root, k, SPHX_LAYER_COUNT - 1, 0, t);
        wots_tw_pk_from_sig(pk, ws, root, k, SPHX_LAYER_COUNT - 1, 0, t);
        ok = memcmp(pk, top + N * top_slot(0, t), N) == 0;
        wipe(ws, sizeof ws);
    }
    return ok && !aborted;
}

int shrincs_mid_cache_build(uint8_t *cache, const uint8_t seckey[SHRINCS_SECKEY_BYTES], uint32_t first,
                            uint32_t count)
{
    kctx k;
    uint8_t root[N];
    if (first > SHRINCS_MID_TREES || count > SHRINCS_MID_TREES - first) return SHRINCS_ERR_ARG;
    aborted = 0;
    kctx_init(&k, seckey + 32, seckey);
    for (uint32_t t = first; t < first + count && !aborted; t++) {
        uint8_t *tc = cache + SHRINCS_MID_TREE_BYTES * (size_t)t;
        leaves_ctx c = { &k, tc + N * top_slot(0, 0), t, 0, 1u << SPHX_XMSS_HEIGHT, 0, SPHX_LAYER_COUNT - 2, 0 };
        run_jobs(leaf_job, &c, leaf_jobs(&c));
        tree_fold(root, tc, tc, &k, SPHX_LAYER_COUNT - 2, t);
    }
    wipe(&k, sizeof k);
    if (aborted) { wipe(cache + SHRINCS_MID_TREE_BYTES * (size_t)first, SHRINCS_MID_TREE_BYTES * (size_t)count);
                   return SHRINCS_ERR_ABORT; }
    return SHRINCS_OK;
}

int shrincs_mid_cache_check(const uint8_t *cache, const uint8_t seckey[SHRINCS_SECKEY_BYTES],
                            const uint8_t top_cache[SHRINCS_TOP_CACHE_BYTES], uint32_t first, uint32_t count)
{
    kctx k;
    int ok = 1;
    if (first > SHRINCS_MID_TREES || count > SHRINCS_MID_TREES - first) return 0;
    aborted = 0;
    kctx_init(&k, seckey + 32, seckey);
    for (uint32_t t = first; t < first + count && ok; t++)
        ok = mid_tree_ok(cache + SHRINCS_MID_TREE_BYTES * (size_t)t, &k, t, top_cache);
    wipe(&k, sizeof k);
    return ok;
}

static int slh_dsa_verify(const bmsg *m, const uint8_t *sig, size_t siglen, const kctx *k,
                          const uint8_t sl_root[N])
{
    uint8_t md[FORS_DIGEST_SIZE], fpk[N];
    uint64_t tree;
    uint32_t leaf;
    if (siglen != SPHX_SIGNATURE_SIZE) return 0;
    slh_digest(md, &tree, &leaf, sig, k->pk_seed, sl_root, m);
    fors_pk_from_sig(fpk, sig + N, md, k, tree, leaf);
    return hypertree_verify(fpk, sig + N + FORS_SIGNATURE_SIZE, k, tree, leaf, sl_root);
}

/* =========================== WOTS+C and FXMSS (stateful) =========================== */

/* wots_c_map_digest: 1 if counter yields the constant sum, indexes in idx */
static int wots_c_map(uint16_t idx[WOTS_C_CHAIN_COUNT], const kctx *k, const uint8_t digest[32], uint8_t height,
                      uint64_t index, uint16_t counter)
{
    uint8_t h[N];
    unsigned sum = 0;
    h_grind(h, k, height, index, digest, counter);
    base_2b(idx, h, N, WOTS_C_CHAIN_BITS, WOTS_C_CHAIN_COUNT);
    for (int i = 0; i < WOTS_C_CHAIN_COUNT; i++) sum += idx[i];
    return sum == WOTS_C_CONSTANT_SUM;
}

/* word 1 of the WOTS+C PRF address (chain i in word 2, 0 in word 3) */
static uint32_t wots_c_prf_w1(int balanced, uint8_t depth)
{
    return ((uint32_t)(balanced ? 1 : 0) << 24) + ((uint32_t)depth << 16);
}

static void wots_c_pk_gen(uint8_t out[N], const kctx *k, uint8_t height, uint64_t index, int balanced, uint8_t depth)
{
    uint8_t tips[WOTS_C_CHAINS_SIZE], a[22];
    if (tick()) { memset(out, 0, N); return; }
    chains(tips, NULL, NULL, WOTS_C_CHAIN_COUNT, k, height, index, SF_WOTS_C_HASH, 0, SF_WOTS_C_PRF,
           wots_c_prf_w1(balanced, depth));
    adrs(a, height, index, SF_WOTS_C_PK, 0, 0, 0);
    thash(out, k, a, tips, sizeof tips);
}

static int wots_c_sign(uint8_t *sig, const uint8_t digest[32], const kctx *k, uint8_t height, uint64_t index,
                       int balanced, uint8_t depth)
{
    uint16_t idx[WOTS_C_CHAIN_COUNT];
    uint32_t ctr;
    for (ctr = 0; ctr < 0x10000; ctr++)
        if (wots_c_map(idx, k, digest, height, index, (uint16_t)ctr)) break;
    if (ctr == 0x10000) return SHRINCS_ERR_GRIND;
    sig[0] = (uint8_t)(ctr >> 8);
    sig[1] = (uint8_t)ctr;
    chains(sig + 2, NULL, idx, WOTS_C_CHAIN_COUNT, k, height, index, SF_WOTS_C_HASH, 0, SF_WOTS_C_PRF,
           wots_c_prf_w1(balanced, depth));
    return SHRINCS_OK;
}

/* 1 and the recovered key in out, or 0 if the counter is invalid */
static int wots_c_pk_from_sig(uint8_t out[N], const uint8_t *sig, const uint8_t digest[32], const kctx *k,
                              uint8_t height, uint64_t index)
{
    uint16_t idx[WOTS_C_CHAIN_COUNT];
    uint8_t tips[WOTS_C_CHAINS_SIZE], a[22];
    uint16_t ctr = (uint16_t)((sig[0] << 8) | sig[1]);
    if (!wots_c_map(idx, k, digest, height, index, ctr)) return 0;
    memcpy(tips, sig + 2, sizeof tips);
    chains(tips, idx, NULL, WOTS_C_CHAIN_COUNT, k, height, index, SF_WOTS_C_HASH, 0, 0, 0);
    adrs(a, height, index, SF_WOTS_C_PK, 0, 0, 0);
    thash(out, k, a, tips, sizeof tips);
    return 1;
}

/* fxmss_node without recursion (the specification's version recurses up to the tree depth, 255 for UXMSS 255).
 * Unbalanced: below a spine node (index 0) every right child (index 1) is a leaf and the spine ends in a leaf at
 * the tree depth, so the subtree is folded bottom-up along the spine. Balanced: classic treehash over the leaves of
 * the subtree with a stack of at most depth+1 nodes. */
static void fxmss_node(uint8_t out[N], const kctx *k, uint64_t index, uint8_t height, int balanced, uint8_t depth)
{
    unsigned node_depth = FXMSS_HEIGHT - height;
    uint8_t buf[2 * N], a[22];
    if (aborted) { memset(out, 0, N); return; }
    if (node_depth == depth || (!balanced && index == 1)) {
        wots_c_pk_gen(out, k, height, index, balanced, depth);
        return;
    }
    if (!balanced) {
        /* here index == 0 and node_depth < depth */
        unsigned d = depth;
        wots_c_pk_gen(buf, k, (uint8_t)(FXMSS_HEIGHT - d), 0, 0, depth);            /* spine leaf */
        for (; d > node_depth; d--) {
            wots_c_pk_gen(buf + N, k, (uint8_t)(FXMSS_HEIGHT - d), 1, 0, depth);    /* right leaf at depth d */
            adrs(a, (uint8_t)(FXMSS_HEIGHT - d + 1), 0, SF_FXMSS_TREE, 0, 0, 0);   /* spine node at depth d-1 */
            thash(buf, k, a, buf, sizeof buf);
        }
        memcpy(out, buf, N);
        return;
    }
    {
        unsigned levels = depth - node_depth;                  /* 1..BXMSS_MAX_DEPTH */
        uint8_t stack[BXMSS_MAX_DEPTH + 1][N];
        uint8_t sh[BXMSS_MAX_DEPTH + 1];                       /* height above the leaves */
        unsigned top = 0;
        uint64_t first = levels >= 64 ? 0 : index << levels;  /* the guards stay for a wider FXMSS_INDEX_BITS */
        uint64_t count_minus_1 = levels >= 64 ? UINT64_MAX : (1ull << levels) - 1;
        uint8_t leaf_height = (uint8_t)(FXMSS_HEIGHT - depth);
        for (uint64_t i = 0;; i++) {
            uint64_t li = first + i;
            wots_c_pk_gen(stack[top], k, leaf_height, li, 1, depth);
            sh[top++] = 0;
            while (top >= 2 && sh[top - 1] == sh[top - 2]) {
                unsigned h = sh[top - 1] + 1u;                 /* parent height above the leaves */
                memcpy(buf, stack[top - 2], N);
                memcpy(buf + N, stack[top - 1], N);
                adrs(a, (uint8_t)(leaf_height + h), shr64(li, h), SF_FXMSS_TREE, 0, 0, 0);
                thash(stack[top - 2], k, a, buf, sizeof buf);
                sh[top - 2] = (uint8_t)h;
                top--;
            }
            if (i == count_minus_1) break;
        }
        memcpy(out, stack[0], N);
    }
}

static int check_structure(const uint8_t s[2]);

/* ---- Public node cache (one concrete form of the caching the specification suggests): every FXMSS node below
 * the root, so that signing reads the authentication path instead of recomputing it. The nodes are hashes of WOTS+C
 * public keys and therefore public; the cache may live in untrusted storage, shrincs_cache_check() validates it
 * against the key.
 * Layout, N bytes per node: unbalanced: (depth j = 1..d, index 0 or 1) at (2(j-1) + index);
 * balanced: (depth j = 1..d, index i) at (2^j - 2 + i). */

static size_t cache_slot(int balanced, unsigned depth, uint64_t index)
{
    return balanced ? (size_t)((1ull << depth) - 2 + index) : (size_t)(2 * (depth - 1) + index);
}

size_t shrincs_cache_bytes(const uint8_t structure[SHRINCS_STRUCTURE_BYTES])
{
    unsigned d = structure[1];
    if (structure[0] == SHRINCS_SHAPE_UNBALANCED) return (size_t)2 * d * N;
    if (structure[0] == SHRINCS_SHAPE_BALANCED && d <= SHRINCS_CACHE_MAX_BXMSS_DEPTH)
        return (size_t)((2ull << d) - 2) * N;
    return 0;
}

/* Recomputes the internal nodes from the leaves in the cache and returns the root in out. With fill (the same cache,
 * writable) it stores them; with fill NULL it only reads, and the internal nodes already stored must equal the
 * recomputed ones (returns 0 otherwise). */
static int cache_fold(uint8_t out[N], const uint8_t *cache, uint8_t *fill, const kctx *k, int balanced, unsigned d)
{
    uint8_t buf[2 * N], a[22], node[N] = {0};   /* initialised for the compiler's flow analysis */
    if (!balanced) {
        memcpy(node, cache + N * cache_slot(0, d, 0), N);               /* spine leaf at depth d */
        for (unsigned j = d; j >= 1; j--) {
            memcpy(buf, node, N);
            memcpy(buf + N, cache + N * cache_slot(0, j, 1), N);         /* right leaf at depth j */
            adrs(a, (uint8_t)(FXMSS_HEIGHT - j + 1), 0, SF_FXMSS_TREE, 0, 0, 0);
            thash(node, k, a, buf, sizeof buf);                         /* spine node at depth j-1 */
            if (j - 1 >= 1) {
                size_t slot = N * cache_slot(0, j - 1, 0);
                if (fill) memcpy(fill + slot, node, N);
                else if (memcmp(cache + slot, node, N)) return 0;
            }
        }
        memcpy(out, node, N);
        return 1;
    }
    for (unsigned j = d; j >= 1; j--) {
        uint64_t count = 1ull << (j - 1);                               /* nodes at depth j-1 */
        for (uint64_t i = 0; i < count; i++) {
            memcpy(buf, cache + N * cache_slot(1, j, 2 * i), 2 * N);    /* both children are adjacent */
            adrs(a, (uint8_t)(FXMSS_HEIGHT - j + 1), i, SF_FXMSS_TREE, 0, 0, 0);
            thash(node, k, a, buf, sizeof buf);
            if (j - 1 >= 1) {
                size_t slot = N * cache_slot(1, j - 1, i);
                if (fill) memcpy(fill + slot, node, N);
                else if (memcmp(cache + slot, node, N)) return 0;
            }
        }
    }
    memcpy(out, node, N);
    return 1;
}

int shrincs_cache_build(uint8_t *cache, size_t cachelen, const uint8_t seckey[SHRINCS_SECKEY_BYTES])
{
    const uint8_t *structure = seckey + 64, *sf_root = seckey + 66;
    int balanced = structure[0] == SHRINCS_SHAPE_BALANCED;
    unsigned d = structure[1];
    size_t need = check_structure(structure) ? shrincs_cache_bytes(structure) : 0;
    uint8_t root[N];
    kctx k;
    if (d == 0 || need == 0 || cachelen != need) return SHRINCS_ERR_CACHE;
    aborted = 0;
    kctx_init(&k, seckey + 32, seckey);
    if (!balanced) {
        for (unsigned j = 1; j <= d; j++)
            wots_c_pk_gen(cache + N * cache_slot(0, j, 1), &k, (uint8_t)(FXMSS_HEIGHT - j), 1, 0, (uint8_t)d);
        wots_c_pk_gen(cache + N * cache_slot(0, d, 0), &k, (uint8_t)(FXMSS_HEIGHT - d), 0, 0, (uint8_t)d);
    } else {
        for (uint64_t i = 0; i < (1ull << d); i++)
            wots_c_pk_gen(cache + N * cache_slot(1, d, i), &k, (uint8_t)(FXMSS_HEIGHT - d), i, 1, (uint8_t)d);
    }
    cache_fold(root, cache, cache, &k, balanced, d);
    wipe(&k, sizeof k);
    if (aborted) { wipe(cache, cachelen); return SHRINCS_ERR_ABORT; }
    return memcmp(root, sf_root, N) ? SHRINCS_ERR_CACHE : SHRINCS_OK;
}

int shrincs_cache_check(const uint8_t *cache, size_t cachelen, const uint8_t structure[SHRINCS_STRUCTURE_BYTES],
                        const uint8_t pubkey[SHRINCS_PUBKEY_BYTES])
{
    uint8_t root[N];
    kctx k;
    int balanced = structure[0] == SHRINCS_SHAPE_BALANCED;
    size_t need = check_structure(structure) ? shrincs_cache_bytes(structure) : 0;
    if (structure[1] == 0 || need == 0 || cachelen != need) return 0;
    kctx_init(&k, pubkey, NULL);
    if (!cache_fold(root, cache, NULL, &k, balanced, structure[1])) return 0;
    return memcmp(root, pubkey + 32, N) == 0;
}

static int fxmss_sign(uint8_t *sig, const uint8_t digest[32], const kctx *k, uint64_t leaf_index,
                      uint8_t leaf_height, int balanced, uint8_t depth, const uint8_t *cache)
{
    unsigned leaf_depth = FXMSS_HEIGHT - leaf_height;
    int r = wots_c_sign(sig, digest, k, leaf_height, leaf_index, balanced, depth);
    if (r != SHRINCS_OK) return r;
    for (unsigned level = 0; level < leaf_depth; level++) {
        uint8_t *out = sig + 2 + WOTS_C_CHAINS_SIZE + N * level;
        uint64_t sib = shr64(leaf_index, level) ^ 1;
        if (cache)
            memcpy(out, cache + N * cache_slot(balanced, leaf_depth - level, sib), N);
        else
            fxmss_node(out, k, sib, (uint8_t)(leaf_height + level), balanced, depth);
    }
    return SHRINCS_OK;
}

static int fxmss_pk_from_sig(uint8_t out[N], uint64_t leaf_index, uint8_t leaf_height, const uint8_t *sig,
                             const uint8_t digest[32], const kctx *k)
{
    unsigned leaf_depth = FXMSS_HEIGHT - leaf_height;
    uint8_t node[N], buf[2 * N], a[22];
    if (!wots_c_pk_from_sig(node, sig, digest, k, leaf_height, leaf_index)) return 0;
    for (unsigned level = 0; level < leaf_depth; level++) {
        uint64_t anc = shr64(leaf_index, level);
        const uint8_t *sib = sig + 2 + WOTS_C_CHAINS_SIZE + N * level;
        adrs(a, (uint8_t)(leaf_height + level + 1), anc >> 1, SF_FXMSS_TREE, 0, 0, 0);
        if (anc & 1) { memcpy(buf, sib, N); memcpy(buf + N, node, N); }
        else         { memcpy(buf, node, N); memcpy(buf + N, sib, N); }
        thash(node, k, a, buf, sizeof buf);
    }
    memcpy(out, node, N);
    return 1;
}

/* =========================== SHRINCS =========================== */

static int check_structure(const uint8_t s[2])
{
    if (s[0] != SHRINCS_SHAPE_UNBALANCED && s[0] != SHRINCS_SHAPE_BALANCED) return 0;
    if (s[0] == SHRINCS_SHAPE_BALANCED && s[1] > BXMSS_MAX_DEPTH) return 0;
    if (s[1] == 0) return 0;   /* a depth-zero tree has no stateful signatures; the specification forbids it */
    return 1;
}

int shrincs_keygen(uint8_t seckey[SHRINCS_SECKEY_BYTES], uint8_t pubkey[SHRINCS_PUBKEY_BYTES],
                   const uint8_t seed[SHRINCS_SEED_BYTES], const uint8_t structure[SHRINCS_STRUCTURE_BYTES])
{
    kctx k;
    uint8_t sl_root[N], sf_root[N];
    if (!check_structure(structure)) return SHRINCS_ERR_STRUCTURE;
    aborted = 0;
    kctx_init(&k, seed + 32, seed);
    xmss_node(sl_root, &k, 0, SPHX_XMSS_HEIGHT, SPHX_LAYER_COUNT - 1, 0);
    fxmss_node(sf_root, &k, 0, FXMSS_HEIGHT, structure[0] == SHRINCS_SHAPE_BALANCED, structure[1]);
    if (aborted) {
        wipe(&k, sizeof k);
        wipe(seckey, SHRINCS_SECKEY_BYTES);
        wipe(pubkey, SHRINCS_PUBKEY_BYTES);
        return SHRINCS_ERR_ABORT;
    }
    memcpy(seckey, seed, 48);          /* sk_seed || sk_prf || pk_seed */
    memcpy(seckey + 48, sl_root, N);
    memcpy(seckey + 64, structure, 2);
    memcpy(seckey + 66, sf_root, N);
    shrincs_pubkey_from_seckey(pubkey, seckey);
    wipe(&k, sizeof k);
    return SHRINCS_OK;
}

void shrincs_pubkey_from_seckey(uint8_t pubkey[SHRINCS_PUBKEY_BYTES], const uint8_t seckey[SHRINCS_SECKEY_BYTES])
{
    memcpy(pubkey, seckey + 32, 32);   /* pk_seed || sl_root */
    memcpy(pubkey + 32, seckey + 66, N);
}

/* shrincs_sf_leaf_select: 1 and (index, height), or 0 for the stateless path */
static int leaf_select(uint64_t *index, uint8_t *height, const uint8_t s[2], const uint64_t *ctr)
{
    uint8_t depth = s[1];
    if (!ctr || depth == 0) return 0;
    if (s[0] == SHRINCS_SHAPE_UNBALANCED) {
        if (*ctr == depth) { *index = 0; *height = (uint8_t)(FXMSS_HEIGHT - depth); return 1; }
        if (*ctr < depth)  { *index = 1; *height = (uint8_t)(FXMSS_HEIGHT - 1 - *ctr); return 1; }
        return 0;
    }
    if (*ctr < (1ull << depth)) {                       /* depth <= BXMSS_MAX_DEPTH = 32 */
        *index = *ctr;
        *height = (uint8_t)(FXMSS_HEIGHT - depth);
        return 1;
    }
    return 0;
}

static size_t index_size(unsigned leaf_depth)
{
    unsigned bits = leaf_depth < FXMSS_INDEX_BITS ? leaf_depth : FXMSS_INDEX_BITS;
    return (bits + 7) / 8;
}

int shrincs_sign(uint8_t *sig, size_t *siglen, const uint8_t *msg, size_t msglen, const uint8_t *ctx,
                 size_t ctxlen, const uint8_t seckey[SHRINCS_SECKEY_BYTES], const uint64_t *state_ctr,
                 const uint8_t opt_rand[16])
{
    return shrincs_sign_caches(sig, siglen, msg, msglen, ctx, ctxlen, seckey, state_ctr, opt_rand, NULL, 0, NULL);
}

int shrincs_sign_cached(uint8_t *sig, size_t *siglen, const uint8_t *msg, size_t msglen, const uint8_t *ctx,
                        size_t ctxlen, const uint8_t seckey[SHRINCS_SECKEY_BYTES], const uint64_t *state_ctr,
                        const uint8_t opt_rand[16], const uint8_t *cache, size_t cachelen)
{
    return shrincs_sign_caches(sig, siglen, msg, msglen, ctx, ctxlen, seckey, state_ctr, opt_rand, cache, cachelen,
                               NULL);
}

int shrincs_sign_caches(uint8_t *sig, size_t *siglen, const uint8_t *msg, size_t msglen, const uint8_t *ctx,
                        size_t ctxlen, const uint8_t seckey[SHRINCS_SECKEY_BYTES], const uint64_t *state_ctr,
                        const uint8_t opt_rand[16], const uint8_t *cache, size_t cachelen,
                        const uint8_t top_cache[SHRINCS_TOP_CACHE_BYTES])
{
    const uint8_t *sk_prf = seckey + 16, *pk_seed = seckey + 32, *sl_root = seckey + 48;
    const uint8_t *structure = seckey + 64, *sf_root = seckey + 66;
    kctx k;
    bmsg m;
    uint64_t leaf_index;
    uint8_t leaf_height, leaf[9], R[N], digest[32];
    int r;

    *siglen = 0;                                /* stays 0 unless a complete signature is written */
    if (ctxlen > SHRINCS_CTX_BYTES_MAX) return SHRINCS_ERR_ARG;
    if (!check_structure(structure)) return SHRINCS_ERR_STRUCTURE;
    /* a cache must have exactly the size of its structure; structures without a cache (size 0) take none */
    if (cache && (cachelen == 0 || cachelen != shrincs_cache_bytes(structure))) return SHRINCS_ERR_CACHE;
    m.ctx = ctx; m.ctxlen = ctxlen; m.msg = msg; m.msglen = msglen;
    aborted = 0;
    kctx_init(&k, pk_seed, seckey);

    if (!leaf_select(&leaf_index, &leaf_height, structure, state_ctr)) {
        m.root = sf_root;                       /* bind the stateless signature to the stateful keypair */
        sig[0] = FXMSS_HEIGHT;
        int ok = slh_dsa_sign(sig + 1, &m, &k, sk_prf, sl_root, opt_rand, top_cache, mid_cache);
        wipe(&k, sizeof k);
        if (aborted) { wipe(sig, SHRINCS_SL_SIG_BYTES); return SHRINCS_ERR_ABORT; }
        if (!ok) { wipe(sig, SHRINCS_SL_SIG_BYTES); return SHRINCS_ERR_CACHE; }
        *siglen = SHRINCS_SL_SIG_BYTES;
        return SHRINCS_OK;
    }

    m.root = sl_root;                           /* bind the stateful signature to the stateless keypair */
    leaf_bytes(leaf, leaf_height, leaf_index);
    prf_msg_sf(R, sk_prf, pk_seed, leaf, &m);
    h_msg_sf(digest, R, pk_seed, sf_root, leaf, &m);
    {
        unsigned leaf_depth = FXMSS_HEIGHT - leaf_height;
        size_t isz = index_size(leaf_depth);
        sig[0] = leaf_height;
        memcpy(sig + 1, R, N);
        for (size_t i = 0; i < isz; i++) sig[1 + N + i] = (uint8_t)(leaf_index >> (8 * (isz - 1 - i)));
        r = fxmss_sign(sig + 1 + N + isz, digest, &k, leaf_index, leaf_height, structure[0] == SHRINCS_SHAPE_BALANCED,
                       structure[1], cache);
        if (r == SHRINCS_OK && aborted) {
            wipe(sig, 1 + N + isz + 2 + WOTS_C_CHAINS_SIZE + (size_t)N * leaf_depth);
            r = SHRINCS_ERR_ABORT;
        }
        if (r == SHRINCS_OK) *siglen = 1 + N + isz + 2 + WOTS_C_CHAINS_SIZE + (size_t)N * leaf_depth;
    }
    wipe(&k, sizeof k);
    return r;
}

/* Known-answer test of the installed SHA-256 paths: the streaming hash (compression function) and the short hash
 * from a midstate (shr_sha256_mid16, the hot path, possibly a hardware hook). Reference digests from Python's
 * hashlib. A permanent defect of the hash, which shrincs_sign_checked's second computation would repeat identically,
 * makes this fail; costs 7 compressions. Returns 1 if every answer is right. */
static void kat_pattern(uint8_t *p, size_t n, unsigned a, unsigned b)
{
    for (size_t i = 0; i < n; i++) p[i] = (uint8_t)((i * a + b) & 0xff);
}

static int kat_mid16(const uint32_t mid[8], const uint8_t *m, size_t n, size_t prefix, const uint8_t want[16])
{
    union { uint8_t b[64]; uint32_t w[16]; } blk;
    uint8_t out[16];
    uint32_t bits = (uint32_t)(prefix + n) * 8;
    memset(blk.b, 0, sizeof blk.b);
    memcpy(blk.b, m, n);
    blk.b[n] = 0x80;
    blk.b[62] = (uint8_t)(bits >> 8);
    blk.b[63] = (uint8_t)bits;
    shr_sha256_mid16(out, mid, blk.b);
    return memcmp(out, want, sizeof out) == 0;
}

int shrincs_hash_selftest(void)
{
    static const uint8_t abc[16] = {0xba, 0x78, 0x16, 0xbf, 0x8f, 0x01, 0xcf, 0xea, 0x41, 0x41, 0x40, 0xde, 0x5d, 0xae, 0x22, 0x23};
    static const uint8_t m38[16] = {0x14, 0xab, 0xb3, 0xb5, 0xe6, 0xc4, 0xe3, 0x0f, 0x55, 0x05, 0xb9, 0x0e, 0x36, 0x2a, 0x8b, 0xb9};
    static const uint8_t m55[16] = {0x76, 0x6f, 0x70, 0xda, 0x28, 0x04, 0x42, 0x3d, 0x79, 0x68, 0x73, 0x0b, 0xb5, 0xda, 0xcc, 0x28};
    static const uint8_t s120[32] = {0x17, 0x23, 0x6e, 0x54, 0x99, 0x73, 0x3a, 0x2f, 0x08, 0x88, 0xcd, 0x8a, 0x6b, 0x8d, 0x16, 0x58, 0x60, 0xbe, 0xfb, 0x89, 0xa0, 0x62, 0xe4, 0x4e, 0x84, 0x66, 0xde, 0x3f, 0x41, 0xde, 0x0f, 0x70};
    uint8_t buf[120], d[32];
    shr_sha256_ctx c;
    int ok = 1;
    kat_pattern(buf, 120, 11, 2);                      /* streaming: two blocks */
    shr_sha256(d, buf, 120);
    ok &= memcmp(d, s120, 32) == 0;
    shr_sha256_init(&c);                               /* short hash from the initial state: SHA-256("abc") */
    ok &= kat_mid16(c.h, (const uint8_t *)"abc", 3, 0, abc);
    kat_pattern(buf, 64, 7, 1);                        /* short hash from a midstate, as SHRINCS uses it */
    shr_sha256_update(&c, buf, 64);
    kat_pattern(buf, 38, 13, 5);
    ok &= kat_mid16(c.h, buf, 38, 64, m38);
    kat_pattern(buf, 55, 3, 9);
    ok &= kat_mid16(c.h, buf, 55, 64, m55);
    return ok;
}

/* Fault countermeasure: the whole signature is computed twice and released only if both computations give the same
 * bytes. A transient fault in either computation (a glitched hash, a flipped register) then gives an error instead
 * of a signature whose one-time keys signed a wrong value. Only digests of the two results are kept, so no second
 * signature buffer is needed. A known-answer test of the hash before and after (shrincs_hash_selftest) catches a
 * hash that is permanently wrong, which both computations would repeat identically. */
int shrincs_sign_checked(uint8_t *sig, size_t *siglen, const uint8_t *msg, size_t msglen, const uint8_t *ctx,
                         size_t ctxlen, const uint8_t seckey[SHRINCS_SECKEY_BYTES], const uint64_t *state_ctr,
                         const uint8_t opt_rand[16], const uint8_t *cache, size_t cachelen,
                         const uint8_t top_cache[SHRINCS_TOP_CACHE_BYTES])
{
    uint8_t d1[32], d2[32];
    size_t len1;
    int r;
    *siglen = 0;
    if (!shrincs_hash_selftest()) return SHRINCS_ERR_FAULT;
    r = shrincs_sign_caches(sig, siglen, msg, msglen, ctx, ctxlen, seckey, state_ctr, opt_rand, cache, cachelen,
                                top_cache);
    if (r != SHRINCS_OK) return r;
    len1 = *siglen;
    shr_sha256(d1, sig, len1);
    r = shrincs_sign_caches(sig, siglen, msg, msglen, ctx, ctxlen, seckey, state_ctr, opt_rand, cache, cachelen,
                            top_cache);
    if (r == SHRINCS_ERR_ABORT) return r;      /* sig wiped and siglen 0 by shrincs_sign_caches */
    if (r == SHRINCS_OK) shr_sha256(d2, sig, *siglen);
    if (r != SHRINCS_OK || *siglen != len1 || memcmp(d1, d2, sizeof d1) != 0 || !shrincs_hash_selftest()) {
        wipe(sig, SHRINCS_SIG_BYTES_MAX);
        *siglen = 0;
        return SHRINCS_ERR_FAULT;
    }
    return SHRINCS_OK;
}

int shrincs_verify(const uint8_t *msg, size_t msglen, const uint8_t *sig, size_t siglen, const uint8_t *ctx,
                   size_t ctxlen, const uint8_t pubkey[SHRINCS_PUBKEY_BYTES])
{
    const uint8_t *pk_seed = pubkey, *sl_root = pubkey + 16, *sf_root = pubkey + 32;
    kctx k;
    bmsg m;
    if (ctxlen > SHRINCS_CTX_BYTES_MAX || siglen == 0) return 0;
    m.ctx = ctx; m.ctxlen = ctxlen; m.msg = msg; m.msglen = msglen;
    kctx_init(&k, pk_seed, NULL);

    if (sig[0] == FXMSS_HEIGHT) {
        m.root = sf_root;
        return slh_dsa_verify(&m, sig + 1, siglen - 1, &k, sl_root);
    }
    {
        uint8_t leaf_height = sig[0], leaf[9], digest[32], root[N];
        unsigned leaf_depth = FXMSS_HEIGHT - leaf_height;
        size_t isz = index_size(leaf_depth);
        uint64_t leaf_index;
        if (siglen < SF_SIGNATURE_SIZE_MIN || siglen > SF_SIGNATURE_SIZE_MAX) return 0;
        leaf_index = rd_be(sig + 1 + N, isz);
        if (leaf_depth < FXMSS_INDEX_BITS && leaf_index >= (1ull << leaf_depth)) return 0;
        if (siglen - (1 + N + isz) != 2 + WOTS_C_CHAINS_SIZE + (size_t)N * leaf_depth) return 0;
        m.root = sl_root;
        leaf_bytes(leaf, leaf_height, leaf_index);
        h_msg_sf(digest, sig + 1, pk_seed, sf_root, leaf, &m);
        if (!fxmss_pk_from_sig(root, leaf_index, leaf_height, sig + 1 + N + isz, digest, &k)) return 0;
        return memcmp(root, sf_root, N) == 0;
    }
}

#ifdef SHRINCS_SLH_DSA_128S
/* Test builds only: FIPS 205 slh_keygen_internal, slh_sign and slh_verify (pure, external interface, Algorithms 18,
 * 22 and 24) with the parameter set above. sk = sk_seed || sk_prf || pk_seed || pk_root, pk = pk_seed || pk_root. */
void shrincs_slhdsa_keygen(uint8_t sk[4 * N], uint8_t pk[2 * N], const uint8_t sk_seed[N], const uint8_t sk_prf[N],
                           const uint8_t pk_seed[N])
{
    kctx k;
    kctx_init(&k, pk_seed, sk_seed);
    memcpy(sk, sk_seed, N);
    memcpy(sk + N, sk_prf, N);
    memcpy(sk + 2 * N, pk_seed, N);
    xmss_node(sk + 3 * N, &k, 0, SPHX_XMSS_HEIGHT, SPHX_LAYER_COUNT - 1, 0);
    memcpy(pk, sk + 2 * N, 2 * N);
    wipe(&k, sizeof k);
}

size_t shrincs_slhdsa_sig_bytes(void) { return SPHX_SIGNATURE_SIZE; }

int shrincs_slhdsa_sign(uint8_t *sig, const uint8_t sk[4 * N], const uint8_t *msg, size_t msglen, const uint8_t *ctx,
                        size_t ctxlen, const uint8_t *addrnd)
{
    kctx k;
    bmsg m;
    if (ctxlen > SHRINCS_CTX_BYTES_MAX) return SHRINCS_ERR_ARG;
    m.ctx = ctx; m.ctxlen = ctxlen; m.root = NULL; m.msg = msg; m.msglen = msglen;
    kctx_init(&k, sk + 2 * N, sk);
    (void)slh_dsa_sign(sig, &m, &k, sk + N, sk + 3 * N, addrnd, NULL, NULL);
    wipe(&k, sizeof k);
    return SHRINCS_OK;
}

int shrincs_slhdsa_verify(const uint8_t pk[2 * N], const uint8_t *msg, size_t msglen, const uint8_t *ctx,
                          size_t ctxlen, const uint8_t *sig, size_t siglen)
{
    kctx k;
    bmsg m;
    if (ctxlen > SHRINCS_CTX_BYTES_MAX) return 0;
    m.ctx = ctx; m.ctxlen = ctxlen; m.root = NULL; m.msg = msg; m.msglen = msglen;
    kctx_init(&k, pk, NULL);
    return slh_dsa_verify(&m, sig, siglen, &k, pk + N);
}
#endif
