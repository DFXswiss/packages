/* SHA-256 (FIPS 180-4), own implementation for the SHRINCS port (HMAC-SHA256 is in shrincs.c).
 * Portable C99, no dependencies. Not constant-time with respect to message length (lengths are public).
 * Not thread-safe: the compression counter and the pointer to the compression function below are global. Use one
 * thread at a time, and do not switch the compression function while a hash is running elsewhere.
 * Copyright (c) 2026 21 Fruits. MIT License.
 */
#ifndef SHRINCS_C_SHA256_H
#define SHRINCS_C_SHA256_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    uint32_t h[8];
    uint64_t bytes;     /* total bytes absorbed */
    uint8_t buf[64];
    size_t fill;        /* bytes in buf */
} shr_sha256_ctx;

void shr_sha256_init(shr_sha256_ctx *c);
void shr_sha256_update(shr_sha256_ctx *c, const uint8_t *data, size_t len);   /* data may be NULL if len is 0 */
void shr_sha256_final(shr_sha256_ctx *c, uint8_t out[32]);
void shr_sha256(uint8_t out[32], const uint8_t *data, size_t len);

/* Number of SHA-256 compression function calls since start (for cost measurement). */
extern uint64_t shr_sha256_compressions;

/* The compression function: state h[0..7] as host integers, one 64-byte block (any alignment).
 * Default is the portable software version. A platform may install another one (e.g. the SHA peripheral of the
 * ESP32-P4); NULL restores the software version. */
typedef void (*shr_sha256_compress_fn)(uint32_t h[8], const uint8_t blk[64]);
void shr_sha256_set_compress(shr_sha256_compress_fn f);
void shr_sha256_compress_sw(uint32_t h[8], const uint8_t blk[64]);

/* Short hash from a midstate, the hot path of SHRINCS (every tweaked hash with a short input): out receives the first
 * 16 bytes of the SHA-256 state after compressing blk into a copy of mid. The caller has put the padding and the
 * length into blk, and blk is aligned for 32-bit access. Counts as one compression. The default uses the
 * compression function above; a platform may install its own version (e.g. direct access to a SHA peripheral), NULL
 * restores the default. */
typedef void (*shr_sha256_mid16_fn)(uint8_t out[16], const uint32_t mid[8], const uint8_t blk[64]);
void shr_sha256_set_mid16(shr_sha256_mid16_fn f);
void shr_sha256_mid16(uint8_t out[16], const uint32_t mid[8], const uint8_t blk[64]);

/* Hash chains from one midstate, the hot loop of WOTS: count independent chains, chain c in the 64-byte block
 * blk + 64 * c (aligned for 32-bit access, padding and length in place as for shr_sha256_mid16), whose bytes 22..37
 * hold the chain value. For j = start[c] .. stop[c] - 1 (stop[c] <= 255): bytes 18..21 := j big-endian, then
 * bytes 22..37 := shr_sha256_mid16(mid, block). Afterwards bytes 22..37 hold the end value; bytes 18..21 are
 * unspecified. All other bytes of a block stay as they were. Counts as one compression per step. The default runs
 * the chains one after the other through shr_sha256_mid16; a platform may install its own version (e.g. two chains
 * interleaved on a SHA peripheral), NULL restores the default. The blocks may be secret: the caller wipes them. */
typedef void (*shr_sha256_chains_fn)(const uint32_t mid[8], uint8_t *blk, size_t count, const uint8_t *start,
                                     const uint8_t *stop);
void shr_sha256_set_chains(shr_sha256_chains_fn f);
void shr_sha256_chains(const uint32_t mid[8], uint8_t *blk, size_t count, const uint8_t *start, const uint8_t *stop);

/* Independent short hashes from one midstate: out + 16 * i receives shr_sha256_mid16(mid, blk + 64 * i) for
 * i < count (blocks aligned for 32-bit access, padding and length in place). Counts as one compression each. The
 * default hashes them one after the other; a platform may install its own version (e.g. pipelined on a SHA
 * peripheral), NULL restores the default. The blocks may be secret: the caller wipes them. */
typedef void (*shr_sha256_many_fn)(uint8_t *out, const uint32_t mid[8], const uint8_t *blk, size_t count);
void shr_sha256_set_many(shr_sha256_many_fn f);
void shr_sha256_many(uint8_t *out, const uint32_t mid[8], const uint8_t *blk, size_t count);

#ifdef __cplusplus
}
#endif

#endif
