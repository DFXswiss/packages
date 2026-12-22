#!/usr/bin/env python3
"""Cross-checks every SHRINCS value of waystone-v2-triple-kat.json with the pinned BIP 363 reference.

    git clone https://github.com/SHRINCS/bips && git -C bips checkout 19e39029f73ff8a1b096ec67798d8d9675955406
    python3 -I packages/waystone/scripts/kat/shrincs-crosscheck.py bips/bip-0363/impl \
        packages/waystone/src/__tests__/fixtures/waystone-v2-triple-kat.json

For each identity: key generation from the seed with the structure {0x00, 0x01} gives the same secret and public key.
For each signed spend: every input's SHRINCS signature is the reference's deterministic stateless signature of
sighash || BIP-340 signature || secp521r1 signature with the context DFX/Waystone/v2, and the reference verifies it.
For each negative case: the reference refuses its SHRINCS part where the case changes it. Exits 1 on any difference.
"""
import hashlib
import json
import sys

sys.path.insert(0, sys.argv[1])
import shrincs as R  # noqa: E402

kat = json.load(open(sys.argv[2]))
CTX = kat["contract"]["shrincsContext"].encode()
STRUCT = bytes.fromhex(kat["contract"]["shrincsStructure"])
failures = []


def check(ok, what):
    print(("ok   " if ok else "FAIL ") + what)
    if not ok:
        failures.append(what)


def varint(b, i):
    n = b[i]
    if n < 0xFD:
        return n, i + 1
    size = {0xFD: 2, 0xFE: 4, 0xFF: 8}[n]
    return int.from_bytes(b[i + 1:i + 1 + size], "little"), i + 1 + size


def witnesses(raw):
    """The witness stacks of a segwit transaction."""
    i = 4
    assert raw[i] == 0 and raw[i + 1] == 1, "not a segwit serialization"
    i += 2
    n_in, i = varint(raw, i)
    for _ in range(n_in):
        i += 36
        script_len, i = varint(raw, i)
        i += script_len + 4
    n_out, i = varint(raw, i)
    for _ in range(n_out):
        i += 8
        script_len, i = varint(raw, i)
        i += script_len
    stacks = []
    for _ in range(n_in):
        count, i = varint(raw, i)
        stack = []
        for _ in range(count):
            size, i = varint(raw, i)
            stack.append(raw[i:i + size])
            i += size
        stacks.append(stack)
    return stacks


identities = {}
for ident in kat["identities"]:
    sk, pk = R.shrincs_keygen(bytes.fromhex(ident["shrincsSeed"]), STRUCT)
    check(sk.hex() == ident["shrincsSecretKey"] and pk.hex() == ident["publicKey"]["shrincs"],
          f"identity {ident['index']}: SHRINCS key generation")
    identities[ident["index"]] = (sk, pk)

sk, pk = identities[0]
for spend in kat["spends"]:
    if "signedTx" not in spend:
        continue
    raw = bytes.fromhex(spend["signedTx"])
    check(hashlib.sha256(raw).hexdigest() == spend["signedTxSha256"], f"{spend['inputs']} inputs: signedTxSha256")
    for index, stack in enumerate(witnesses(raw)):
        sig = stack[0]
        message = bytes.fromhex(spend["sigHashes"][index]) + sig[:64] + sig[64:195]
        shrincs_sig = sig[195:195 + 5777]
        check(len(sig) == 5973 and sig[-1] == 1 and shrincs_sig[0] == 0xFF, f"{spend['inputs']} inputs, input {index}: layout")
        check(R.shrincs_verify(message, shrincs_sig, CTX, pk), f"{spend['inputs']} inputs, input {index}: reference verifies")
        check(R.shrincs_sign(message, CTX, sk, None, None) == shrincs_sig,
              f"{spend['inputs']} inputs, input {index}: reference signs the same bytes")

one = kat["spends"][0]
for case in kat["negatives"]:
    sig = bytes.fromhex(case["witness"][0])
    if len(sig) != 5973:
        continue
    message = bytes.fromhex(one["sigHashes"][0]) + sig[:64] + sig[64:195]
    accepted = R.shrincs_verify(message, sig[195:-1], CTX, pk)
    # These cases change the SHRINCS part or what it must sign; the others change only another part.
    shrincs_cases = ("SHRINCS", "secp256k1 signature tampered", "secp521r1 signature tampered")
    if case["name"].startswith(shrincs_cases):
        check(not accepted, f"negative '{case['name']}': reference refuses the SHRINCS part")

print(f"{len(failures)} failure(s)")
sys.exit(1 if failures else 0)
