#!/usr/bin/env python3
"""Computes the known-answer vectors of WAYSTONE_TRIPLE_V2 (src/__tests__/fixtures/waystone-triple-v2.json) without
the package: BIP-39 seeds (PBKDF2), HKDF-SHA-512, the reduction of mapHashToField, public keys by plain affine
arithmetic on secp256k1 and P-521, SHRINCS key generation with the pinned BIP 363 reference, and by the Waystone drafts
the public key of key type 0x43 (the secp521r1 key with its header byte), its single Wayscript leaf, the P2MR root and
the bech32m regtest address.

    python3 -I packages/wallet/scripts/waystone-triple-v2-kat.py <bips checkout at 19e39029>/bip-0363/impl > \
        packages/wallet/src/__tests__/fixtures/waystone-triple-v2.json

Test keys of public BIP-39 test mnemonics only.
"""
import hashlib
import hmac
import json
import sys
import unicodedata

sys.path.insert(0, sys.argv[1])
import shrincs as R  # noqa: E402

MNEMONICS = [
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    "legal winner thank year wave sausage worth useful legal winner thank yellow",
    "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong",
]
SALT = b"dfx.swiss/waystone-triple/hkdf/v2"
INFO = {
    "secp256k1": b"regtest|secp256k1+secp521r1+shrincs|secp256k1|0",
    "secp521r1": b"regtest|secp256k1+secp521r1+shrincs|secp521r1|0",
    "shrincs": b"regtest|secp256k1+secp521r1+shrincs|shrincs-seed|0",
}
LENGTH = {"secp256k1": 64, "secp521r1": 128, "shrincs": 48}

K1 = dict(p=2**256 - 2**32 - 977, a=0, n=0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141,
          g=(0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798,
             0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8))
P521 = dict(p=2**521 - 1, a=-3,
            n=2**521 - 0x5AE79787C40D069948033FEB708F65A2FC44A36477663B851449048E16EC79BF7,
            g=(0x00C6858E06B70404E9CD9E3ECB662395B4429C648139053FB521F828AF606B4D3DBAA14B5E77EFE75928FE1DC127A2FFA8DE3348B3C1856A429BF97E7E31C2E5BD66,
               0x011839296A789A3BC0045C8A5FB42C7D1BD998F54449579B446817AFBD17273E662C97EE72995EF42640C550B9013FAD0761353C7086A272C24088BE94769FD16650))


def ec_mul(curve, k):
    p, a = curve["p"], curve["a"]

    def add(P, Q):
        if P is None:
            return Q
        if Q is None:
            return P
        if P[0] == Q[0] and (P[1] + Q[1]) % p == 0:
            return None
        if P == Q:
            m = (3 * P[0] * P[0] + a) * pow(2 * P[1], -1, p) % p
        else:
            m = (Q[1] - P[1]) * pow(Q[0] - P[0], -1, p) % p
        x = (m * m - P[0] - Q[0]) % p
        return x, (m * (P[0] - x) - P[1]) % p

    result, addend = None, curve["g"]
    while k:
        if k & 1:
            result = add(result, addend)
        addend = add(addend, addend)
        k >>= 1
    return result


def hkdf_sha512(ikm, salt, info, length):
    prk = hmac.new(salt, ikm, hashlib.sha512).digest()
    out, block, counter = b"", b"", 1
    while len(out) < length:
        block = hmac.new(prk, block + info + bytes([counter]), hashlib.sha512).digest()
        out += block
        counter += 1
    return out[:length]


def tagged(tag, data):
    t = hashlib.sha256(tag.encode()).digest()
    return hashlib.sha256(t + t + data).digest()


CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"


def bech32m(hrp, witver, program):
    def polymod(values):
        gen = [0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3]
        chk = 1
        for v in values:
            b = chk >> 25
            chk = (chk & 0x1FFFFFF) << 5 ^ v
            for i in range(5):
                chk ^= gen[i] if (b >> i) & 1 else 0
        return chk

    acc, bits, data = 0, 0, [witver]
    for byte in program:
        acc = (acc << 8) | byte
        bits += 8
        while bits >= 5:
            bits -= 5
            data.append((acc >> bits) & 31)
    if bits:
        data.append((acc << (5 - bits)) & 31)
    expanded = [ord(c) >> 5 for c in hrp] + [0] + [ord(c) & 31 for c in hrp]
    mod = polymod(expanded + data + [0] * 6) ^ 0x2BC830A3
    checksum = [(mod >> 5 * (5 - i)) & 31 for i in range(6)]
    return hrp + "1" + "".join(CHARSET[d] for d in data + checksum)


for curve in (K1, P521):
    assert ec_mul(curve, curve["n"]) is None and ec_mul(curve, curve["n"] - 1) is not None, "group order"

vectors = []
for mnemonic in MNEMONICS:
    seed = hashlib.pbkdf2_hmac("sha512", unicodedata.normalize("NFKD", mnemonic).encode(), b"mnemonic", 2048)
    okm = {key: hkdf_sha512(seed, SALT, INFO[key], LENGTH[key]) for key in INFO}
    k1 = int.from_bytes(okm["secp256k1"], "big") % (K1["n"] - 1) + 1
    p521 = int.from_bytes(okm["secp521r1"], "big") % (P521["n"] - 1) + 1
    shrincs_sk, shrincs_pk = R.shrincs_keygen(okm["shrincs"], bytes([0, 1]))
    k1_x = ec_mul(K1, k1)[0].to_bytes(32, "big")
    x, y = ec_mul(P521, p521)
    # The point encoding of the secp521r1 draft: bit 3 for a point, bit 1 the parity of Y, bit 0 bit 520 of X.
    p521_pk = bytes([0x08 | (y & 1) << 1 | x >> 520]) + (x % 2**520).to_bytes(65, "big")
    public_key = bytes([0x43]) + k1_x + p521_pk + shrincs_pk
    script = bytes([0x4C, len(public_key)]) + public_key + bytes([0xAC])
    root = tagged("TapLeaf", bytes([0xC2, len(script)]) + script)
    vectors.append({
        "mnemonic": mnemonic,
        "seed": seed.hex(),
        "secp256k1SecretKey": k1.to_bytes(32, "big").hex(),
        "secp521r1SecretKey": p521.to_bytes(66, "big").hex(),
        "shrincsSeed": okm["shrincs"].hex(),
        "shrincsSecretKey": shrincs_sk.hex(),
        "publicKey": public_key.hex(),
        "leafScript": script.hex(),
        "scriptPubKey": "5220" + root.hex(),
        "address": bech32m("bcrt", 2, root),
    })

print(json.dumps({
    "comment": "Known-answer vectors of WAYSTONE_TRIPLE_V2 (stable Waystone test keys). Computed independently of the "
               "package by packages/wallet/scripts/waystone-triple-v2-kat.py (Python hashlib/hmac, plain curve "
               "arithmetic, the pinned BIP 363 reference bitcoin/bips@19e39029 for SHRINCS). Test keys of public BIP-39 "
               "test mnemonics only. Never change a secret: a new version of the derivation comes beside this one. "
               "publicKey, leafScript, scriptPubKey and address follow the encodings of the Waystone drafts.",
    "version": "waystone-triple/v2",
    "hkdfSalt": SALT.decode(),
    "hkdfInfo": {key: value.decode() for key, value in INFO.items()},
    "vectors": vectors,
}, indent=2))
