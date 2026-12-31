"""Writes SHRINCS test vectors, made and judged by the reference code of BIP 363 (drafts/shrincs.py), to a CSV file.

BIP 363 publishes no test vectors. The program waystone-draft-vectors of the node patch reads the file, so that the C code
the node links and the reference code must agree on every row: valid signatures of every size (255 stateful ones and the
stateless one), selected ones with every field changed, cut and extended, and random input. The keys are published test keys.
"""

import csv
import hashlib
import os
import sys

sys.path.insert(1, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'drafts'))
import shrincs  # noqa: E402

rows = []


def data(label, size):
    return hashlib.shake_128(b'waystone shrincs vector/' + label.encode()).digest(size)


def row(pubkey, ctx, message, signature, comment, expected=None):
    result = shrincs.shrincs_verify(message, signature, ctx, pubkey)
    assert expected is None or result == expected, comment
    rows.append([len(rows), pubkey.hex(), ctx.hex(), message.hex(), signature.hex(), str(result).upper(), comment])


def flip(b, at, bit=1):
    b = bytearray(b)
    b[at] ^= bit
    return bytes(b)


def fields(signature):
    """Offsets inside every field: indicator, R, leaf index, counter, chains and path, or R, FORS and every XMSS layer."""
    if signature[0] == 255:
        fors, xmss = 1 + 16, 1 + 16 + shrincs.FORS_SIGNATURE_SIZE
        layers = [xmss + i * shrincs.SPHX_XMSS_SIGNATURE_SIZE for i in range(shrincs.SPHX_LAYER_COUNT)]
        return [0, 1, 16, fors, fors + 16, fors + 15 * 16, xmss - 1, *layers, *(x + shrincs.WOTS_TW_CHAINS_SIZE for x in layers),
                len(signature) - 1]
    index = shrincs.ceildiv(min(255 - signature[0], 32), 8)
    counter = 17 + index
    return [0, 1, 16, *range(17, 17 + index), counter, counter + 1, counter + 2, counter + 1 + shrincs.WOTS_C_CHAINS_SIZE,
            counter + 2 + shrincs.WOTS_C_CHAINS_SIZE, len(signature) - 1]


def attack(pubkey, ctx, message, signature, name):
    row(pubkey, ctx, message, signature, name, True)
    for at in fields(signature):
        for bit in (0x01, 0x80):
            row(pubkey, ctx, message, flip(signature, at, bit), f'{name}; byte {at} changed by {bit}', False)
    row(pubkey, ctx, message, signature[:-1], f'{name}; cut by 1 byte', False)
    row(pubkey, ctx, message, signature[:-16], f'{name}; cut by 16 bytes', False)
    row(pubkey, ctx, message, signature + b'\x00', f'{name}; extended by 1 byte', False)
    row(pubkey, ctx, message, signature + bytes(16), f'{name}; extended by 16 bytes', False)
    row(pubkey, ctx, flip(message, 0) if message else b'\x00', signature, f'{name}; another message', False)
    row(pubkey, ctx + b'x' if len(ctx) < 255 else ctx[:-1], message, signature, f'{name}; another context', False)
    for at, part in ((0, 'pk_seed'), (16, 'sl_root'), (32, 'sf_root')):
        row(flip(pubkey, at), ctx, message, signature, f'{name}; {part} changed', False)
    row(pubkey[:-1], ctx, message, signature, f'{name}; public key cut by 1 byte', False)


CTX = b'bitcoin0'
unbalanced = shrincs.shrincs_keygen(data('unbalanced', 48), bytes([0, 255]))
short = shrincs.shrincs_keygen(data('short', 48), bytes([0, 9]))
balanced = shrincs.shrincs_keygen(data('balanced', 48), bytes([1, 4]))
message = data('message', 32)

# Every leaf depth, so every size of a stateful signature. The changes only around every change of the size of the leaf index
# and at both ends of the tree.
for depth in range(1, 256):
    signature = shrincs.shrincs_sign(message, CTX, unbalanced[0], depth - 1, None)
    test = attack if depth in (1, 2, 8, 9, 16, 17, 24, 25, 31, 32, 33, 254, 255) else lambda *args: row(*args, True)
    test(unbalanced[1], CTX, message, signature, f'unbalanced tree of depth 255, leaf at depth {depth}')
attack(unbalanced[1], CTX, message, shrincs.shrincs_sign(message, CTX, unbalanced[0], 255, None), 'unbalanced tree of depth 255, last leaf')
attack(short[1], CTX, message, shrincs.shrincs_sign(message, CTX, short[0], 9, None), 'unbalanced tree of depth 9, last leaf')
for leaf in (0, 5, 15):
    attack(balanced[1], CTX, message, shrincs.shrincs_sign(message, CTX, balanced[0], leaf, None), f'balanced tree of depth 4, leaf {leaf}')

for ctx, text in ((b'', 'an empty context'), (b'c' * 255, 'a context of 255 bytes')):
    attack(short[1], ctx, message, shrincs.shrincs_sign(message, ctx, short[0], 0, None), 'stateful with ' + text)
row(short[1], b'c' * 256, message, shrincs.shrincs_sign(message, b'c' * 255, short[0], 0, None), 'a context of 256 bytes', False)
for size in (0, 1, 55, 64, 1000):
    text = data('long message', size)
    attack(short[1], CTX, text, shrincs.shrincs_sign(text, CTX, short[0], 1, None), f'stateful, message of {size} bytes')

attack(short[1], CTX, message, shrincs.shrincs_sign(message, CTX, short[0], None, None), 'stateless')
attack(balanced[1], CTX, message, shrincs.shrincs_sign(message, CTX, balanced[0], 16, data('opt_rand', 16)), 'stateless, randomized')
attack(short[1], b'', b'', shrincs.shrincs_sign(b'', b'', short[0], None, None), 'stateless, empty message and context')

# Random bytes with every indicator byte in the length that it requires, and other lengths.
row(short[1], CTX, message, b'', 'empty signature', False)
for indicator in range(256):
    depth = 255 - indicator
    size = 5777 if indicator == 255 else 17 + shrincs.ceildiv(min(depth, 32), 8) + 2 + shrincs.WOTS_C_CHAINS_SIZE + 16 * depth
    row(short[1], CTX, message, bytes([indicator]) + data(f'random {indicator}', size - 1), f'random bytes, indicator {indicator}', False)
for size in (1, 16, 17, 547, 549, 4614, 4616, 5776, 5778):
    row(short[1], CTX, message, b'\xfe' + data(f'size {size}', size - 1), f'random stateful signature of {size} bytes', False)
    row(short[1], CTX, message, b'\xff' + data(f'size {size}', size - 1), f'random stateless signature of {size} bytes', False)

with open(sys.argv[1], 'w', newline='') as f:
    writer = csv.writer(f, lineterminator='\n')
    writer.writerow(['index', 'public key', 'context', 'message', 'signature', 'verification result', 'comment'])
    writer.writerows(rows)
print(f"shrincs: {len(rows)} vectors made with the reference code, {sum(r[5] == 'TRUE' for r in rows)} valid")
