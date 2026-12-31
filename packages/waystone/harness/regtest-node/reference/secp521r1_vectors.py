"""Writes more secp521r1 vectors in the two formats of the draft, made and judged by its reference code (drafts/reference.py).

The published files stay unchanged next to it. These rows compare the point decoding of the node with point_from_bytes on
many X coordinates, and Verify at the ends of the ranges of the secret key, the nonce and the scalar. Published test keys.

    python3 secp521r1_vectors.py POINTS.csv SCHNORR.csv
"""

import csv
import hashlib
import os
import sys

sys.path.insert(1, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'drafts'))
import reference as p521  # noqa: E402

points, schnorr = [], []


def write(path, header, rows):
    with open(path, 'w', newline='') as f:
        writer = csv.writer(f, lineterminator='\n')
        writer.writerow(header)
        writer.writerows([i, *row] for i, row in enumerate(rows))


def number(label):
    return int.from_bytes(hashlib.shake_128(b'waystone secp521r1 vector/' + label.encode()).digest(66), 'big') % 2**521


def point(encoded, comment):
    P = p521.point_from_bytes(encoded)
    points.append([encoded.hex(), *(('', '') if P is None else (p521.int_to_bytes(v, 66).hex() for v in P)), comment])


xs = [*range(64), *range(2**520 - 32, 2**520 + 32), *range(p521.p - 64, p521.p + 1), *(number(f'x {i}') for i in range(200))]
for x in xs:
    for parity in (0, 1):
        point(bytes([8 + 2 * parity + (x >> 520)]) + p521.int_to_bytes(x % 2**520, 65), 'an X coordinate')
for header in range(256):
    point(bytes([header]) + p521.int_to_bytes(p521.G[0] % 2**520, 65), f'header {header}')


def verify(pubkey, message, signature, comment, expected=None):
    result = p521.schnorr_verify(message, pubkey, signature)
    assert expected is None or result == expected, comment
    schnorr.append(['', pubkey.hex(), '', '', message.hex(), signature.hex(), str(result).upper(), comment])


MESSAGE = hashlib.sha256(b'waystone secp521r1 vector').digest()
ends = {'1': 1, '2': 2, 'n - 1': p521.n - 1, 'random': number('scalar') % p521.n}
for d_name, d in ends.items():
    P = p521.point_mul(p521.G, d)
    pubkey = p521.point_to_bytes(P)
    for k_name, k in ends.items():
        R = p521.point_mul(p521.G, k)
        e = p521.int_from_bytes(p521.tagged_hash('secp521r1-schnorr/challenge', p521.point_to_bytes(R) + pubkey + MESSAGE))
        name = f'secret key {d_name}, nonce {k_name}'
        s = (k + e * d) % p521.n
        verify(pubkey, MESSAGE, p521.sig_to_bytes(R, s), name, True)
        verify(pubkey, MESSAGE, p521.sig_to_bytes(p521.point_negate(R), s), name + ', nonce negated', False)
        for other in (0, 1, p521.n - 1):
            verify(pubkey, MESSAGE, p521.sig_to_bytes(R, other), f'{name}, scalar {"n - 1" if other > 1 else other}', False)

write(sys.argv[1], ['index', 'encoded point', 'X', 'Y', 'comment'], points)
write(sys.argv[2], ['index', 'secret key', 'public key', 'cXOF', 'aux_rand', 'message', 'signature', 'verification result', 'comment'], schnorr)
print(f"secp521r1: {len(points)} encodings, {sum(r[1] != '' for r in points)} of them points, and {len(schnorr)} signatures, "
      f"{sum(r[6] == 'TRUE' for r in schnorr)} valid, made with the reference code")
