/*
 * The WebAssembly interface of @dfx.swiss/waystone to SHRINCS (draft BIP 363, version 0.2.0): a thin wrapper around
 * the unchanged shrincs-c sources in vendor/shrincs-c. It adds no cryptography; it fixes what Waystone v2 uses.
 *
 * - Key generation, by default with the FXMSS structure {0x00, 0x01} (unbalanced, depth 1). Waystone v2 signs only
 *   on the stateless path, so the stateful tree is never used; the smallest structure keeps key generation cheap.
 *   Another structure is accepted only so that the tests can reproduce the authors' key generation vectors.
 * - Stateless signing only: shrincs_sign with state_ctr NULL, so no signing state exists anywhere.
 * - Verification of any SHRINCS signature (the caller checks the length it expects).
 *
 * The caller (src/shrincs/shrincs.ts) passes every input through `ws_io`, a fixed buffer, and wipes that buffer and
 * the whole stack region (`ws_stack_bytes`, the linker places the stack first) after each call. Nothing is allocated.
 *
 * MIT License, as the vendored sources.
 */
#include "vendor/shrincs-c/shrincs.h"

#include <stddef.h>
#include <stdint.h>

#ifndef WS_STACK_BYTES
#error "WS_STACK_BYTES must match the linker's stack size"
#endif

#define WS_IO_BYTES 16384

static uint8_t ws_io_buffer[WS_IO_BYTES];
static const uint8_t ws_structure[SHRINCS_STRUCTURE_BYTES] = {SHRINCS_SHAPE_UNBALANCED, 1};

#define WS_EXPORT(name) __attribute__((export_name(name)))

WS_EXPORT("ws_io") uint8_t *ws_io(void) { return ws_io_buffer; }
WS_EXPORT("ws_io_bytes") uint32_t ws_io_bytes(void) { return WS_IO_BYTES; }
WS_EXPORT("ws_stack_bytes") uint32_t ws_stack_bytes(void) { return WS_STACK_BYTES; }

/* seckey (82) and pubkey (48) from a 48-byte seed and a 2-byte structure (NULL: Waystone's {0x00, 0x01}; the
 * caller limits other structures to the published test vectors). Returns SHRINCS_OK or an error code. */
WS_EXPORT("ws_keygen")
int32_t ws_keygen(uint8_t *seckey, uint8_t *pubkey, const uint8_t *seed, const uint8_t *structure)
{
    return shrincs_keygen(seckey, pubkey, seed, structure ? structure : ws_structure);
}

/* A stateless signature (5777 bytes) into sig. opt_rand may be NULL (deterministic). Returns its length or an error. */
WS_EXPORT("ws_sign_stateless")
int32_t ws_sign_stateless(uint8_t *sig, const uint8_t *msg, uint32_t msglen, const uint8_t *ctx, uint32_t ctxlen,
                          const uint8_t *seckey, const uint8_t *opt_rand)
{
    size_t siglen = 0;
    int result = shrincs_sign(sig, &siglen, msg, msglen, ctx, ctxlen, seckey, NULL, opt_rand);
    if (result != SHRINCS_OK) return result;
    return (int32_t)siglen;
}

/* 1 if sig is a valid SHRINCS signature of msg under ctx and pubkey, else 0. */
WS_EXPORT("ws_verify")
int32_t ws_verify(const uint8_t *msg, uint32_t msglen, const uint8_t *sig, uint32_t siglen, const uint8_t *ctx,
                  uint32_t ctxlen, const uint8_t *pubkey)
{
    return shrincs_verify(msg, msglen, sig, siglen, ctx, ctxlen, pubkey) ? 1 : 0;
}
