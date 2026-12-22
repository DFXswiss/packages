/* SHA-256 (FIPS 180-4), own implementation. See sha256.h.
 * Copyright (c) 2026 21 Fruits. MIT License.
 */
#include "sha256.h"

#include <string.h>

uint64_t shr_sha256_compressions = 0;

static const uint32_t K[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
};

#define ROR(x, n) (((x) >> (n)) | ((x) << (32 - (n))))

/* Best-effort wiping: memset called through a volatile pointer, so that the compiler cannot drop the call. */
static void *(*const volatile wipe_fn)(void *, int, size_t) = memset;

/* Fully unrolled (2026-12-13): the message schedule lives in a ring of 16 words, the state variables rotate by
 * renaming instead of moving, and Ch and Maj use the forms with fewer operations. About a third fewer cycles on the
 * ESP32-P4's second core than the loop it replaces (docs of the internal repo); same results. */
#define S0(x) (ROR(x, 2) ^ ROR(x, 13) ^ ROR(x, 22))
#define S1(x) (ROR(x, 6) ^ ROR(x, 11) ^ ROR(x, 25))
#define s0(x) (ROR(x, 7) ^ ROR(x, 18) ^ ((x) >> 3))
#define s1(x) (ROR(x, 17) ^ ROR(x, 19) ^ ((x) >> 10))
#define CH(x, y, z) ((z) ^ ((x) & ((y) ^ (z))))
#define MAJ(x, y, z) (((x) & (y)) | ((z) & ((x) | (y))))
#define W16(i) (w[(i) & 15] += s1(w[((i) - 2) & 15]) + w[((i) - 7) & 15] + s0(w[((i) - 15) & 15]))
#define RND(a, b, c, d, e, f, g, h, i, wi) do {                       \
        uint32_t t1_ = (h) + S1(e) + CH(e, f, g) + K[i] + (wi);        \
        (d) += t1_;                                                    \
        (h) = t1_ + S0(a) + MAJ(a, b, c);                              \
    } while (0)
#define R8(i, W) do {                                                  \
        RND(a, b, c, d, e, f, g, hh, (i) + 0, W((i) + 0));             \
        RND(hh, a, b, c, d, e, f, g, (i) + 1, W((i) + 1));             \
        RND(g, hh, a, b, c, d, e, f, (i) + 2, W((i) + 2));             \
        RND(f, g, hh, a, b, c, d, e, (i) + 3, W((i) + 3));             \
        RND(e, f, g, hh, a, b, c, d, (i) + 4, W((i) + 4));             \
        RND(d, e, f, g, hh, a, b, c, (i) + 5, W((i) + 5));             \
        RND(c, d, e, f, g, hh, a, b, (i) + 6, W((i) + 6));             \
        RND(b, c, d, e, f, g, hh, a, (i) + 7, W((i) + 7));             \
    } while (0)
#define W0(i) (w[i])

void shr_sha256_compress_sw(uint32_t h[8], const uint8_t blk[64])
{
    uint32_t w[16];
    for (int i = 0; i < 16; i++)
        w[i] = ((uint32_t)blk[4 * i] << 24) | ((uint32_t)blk[4 * i + 1] << 16) |
               ((uint32_t)blk[4 * i + 2] << 8) | (uint32_t)blk[4 * i + 3];
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    R8(0, W0);
    R8(8, W0);
    R8(16, W16);
    R8(24, W16);
    R8(32, W16);
    R8(40, W16);
    R8(48, W16);
    R8(56, W16);
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
    wipe_fn(w, 0, sizeof w);             /* the message schedule holds the block, which may be secret */
}

static shr_sha256_compress_fn compress_fn = shr_sha256_compress_sw;

void shr_sha256_set_compress(shr_sha256_compress_fn f)
{
    compress_fn = f ? f : shr_sha256_compress_sw;
}

static void compress(uint32_t h[8], const uint8_t blk[64])
{
    compress_fn(h, blk);
    shr_sha256_compressions++;
}

static shr_sha256_mid16_fn mid16_fn = NULL;

void shr_sha256_set_mid16(shr_sha256_mid16_fn f)
{
    mid16_fn = f;
}

void shr_sha256_mid16(uint8_t out[16], const uint32_t mid[8], const uint8_t blk[64])
{
    shr_sha256_compressions++;
    if (mid16_fn) {
        mid16_fn(out, mid, blk);
    } else {
        uint32_t h[8];
        memcpy(h, mid, sizeof h);
        compress_fn(h, blk);
        for (int i = 0; i < 4; i++) {
            out[4 * i] = (uint8_t)(h[i] >> 24);
            out[4 * i + 1] = (uint8_t)(h[i] >> 16);
            out[4 * i + 2] = (uint8_t)(h[i] >> 8);
            out[4 * i + 3] = (uint8_t)h[i];
        }
        wipe_fn(h, 0, sizeof h);
    }
}

static shr_sha256_chains_fn chains_fn = NULL;

void shr_sha256_set_chains(shr_sha256_chains_fn f)
{
    chains_fn = f;
}

void shr_sha256_chains(const uint32_t mid[8], uint8_t *blk, size_t count, const uint8_t *start, const uint8_t *stop)
{
    if (chains_fn) {
        for (size_t c = 0; c < count; c++)
            if (stop[c] > start[c]) shr_sha256_compressions += (uint64_t)(stop[c] - start[c]);
        chains_fn(mid, blk, count, start, stop);
        return;
    }
    for (size_t c = 0; c < count; c++) {
        uint8_t *b = blk + 64 * c;
        for (unsigned j = start[c]; j < stop[c]; j++) {
            uint8_t out[16];
            b[18] = 0; b[19] = 0; b[20] = 0; b[21] = (uint8_t)j;
            shr_sha256_mid16(out, mid, b);
            memcpy(b + 22, out, 16);
            wipe_fn(out, 0, sizeof out);
        }
    }
}

static shr_sha256_many_fn many_fn = NULL;

void shr_sha256_set_many(shr_sha256_many_fn f)
{
    many_fn = f;
}

void shr_sha256_many(uint8_t *out, const uint32_t mid[8], const uint8_t *blk, size_t count)
{
    if (many_fn) {
        shr_sha256_compressions += count;
        many_fn(out, mid, blk, count);
        return;
    }
    for (size_t i = 0; i < count; i++) shr_sha256_mid16(out + 16 * i, mid, blk + 64 * i);
}

void shr_sha256_init(shr_sha256_ctx *c)
{
    static const uint32_t iv[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                                   0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
    memcpy(c->h, iv, sizeof iv);
    c->bytes = 0;
    c->fill = 0;
}

void shr_sha256_update(shr_sha256_ctx *c, const uint8_t *data, size_t len)
{
    if (len == 0) return;                /* nothing to absorb; data may then be NULL */
    c->bytes += len;
    if (c->fill) {
        size_t n = 64 - c->fill;
        if (n > len) n = len;
        memcpy(c->buf + c->fill, data, n);
        c->fill += n; data += n; len -= n;
        if (c->fill < 64) return;
        compress(c->h, c->buf);
        c->fill = 0;
    }
    while (len >= 64) {
        compress(c->h, data);
        data += 64; len -= 64;
    }
    if (len) {
        memcpy(c->buf, data, len);
        c->fill = len;
    }
}

void shr_sha256_final(shr_sha256_ctx *c, uint8_t out[32])
{
    uint64_t bits = c->bytes * 8;
    uint8_t pad[72] = {0x80};
    size_t padlen = (c->fill < 56) ? 56 - c->fill : 120 - c->fill;
    uint8_t lenb[8];
    for (int i = 0; i < 8; i++) lenb[i] = (uint8_t)(bits >> (56 - 8 * i));
    shr_sha256_update(c, pad, padlen);
    shr_sha256_update(c, lenb, 8);
    for (int i = 0; i < 8; i++) {
        out[4 * i] = (uint8_t)(c->h[i] >> 24);
        out[4 * i + 1] = (uint8_t)(c->h[i] >> 16);
        out[4 * i + 2] = (uint8_t)(c->h[i] >> 8);
        out[4 * i + 3] = (uint8_t)c->h[i];
    }
    wipe_fn(c, 0, sizeof *c);
}

void shr_sha256(uint8_t out[32], const uint8_t *data, size_t len)
{
    shr_sha256_ctx c;
    shr_sha256_init(&c);
    shr_sha256_update(&c, data, len);
    shr_sha256_final(&c, out);
}
