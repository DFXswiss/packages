#!/usr/bin/env python3
"""Known-answer vectors of the Waystone drafts, independent of the TypeScript code of this package.

    wayscript.py generate BIPS SECP521R1 > src/__tests__/fixtures/wayscript-kat.json
    wayscript.py regtest BIPS SECP521R1 > src/__tests__/fixtures/waystone-regtest-kat.json
    wayscript.py judge KAT REFERENCE

BIPS is a checkout of bitcoin/bips at the commit of `WAYSTONE_SPECS.shrincs` (it has bip-0340/reference.py and
bip-0363/impl/shrincs.py), SECP521R1 the directory with the reference.py of the secp521r1 draft. All three files are
checked against their SHA-256 before they are imported. Run it with `python3 -I`.

`generate` builds every case from the text of the drafts: the curve arithmetic, BIP 340, the secp521r1 scheme and SHRINCS
come from the three reference files, everything else (transactions, trees, signature messages, hybrids) from this file.
A verdict is stated where the case is built and is never computed. SHRINCS here is Python; the package and the node patch
run the C implementation, so the two are independent.

`regtest` writes the synthetic spend of the wallet's regtest experiment for one test key of type 0x01.

`judge` runs the interpreter of waystoneinfo/waystone.info (REFERENCE is its harness/regtest-node/reference with the
drafts' reference.py and shrincs.py in REFERENCE/drafts) over every case of a finished file and compares the verdicts.

The keys are public and hold nothing. NOT FOR PRODUCTION: slow and not constant time.
"""
import hashlib
import importlib.util
import json
import os
import sys

FILES = {
    "bip340": "4b1d4ad9e60820df4a6d239733d52b014bc03e4c47afd757a2fe4d3b586d892c",
    "secp521r1": "a8be1df27dc457a2f5acddc636a64ee7d87b15537f73a30f09e95188b1ddc82a",
    "shrincs": "cd481acc116bab3ada824498389e76735ca4a8f0beccfa7ee0fb8ab22228778a",
}
AUX = bytes(32)
CONTEXT = b"bitcoin0"
AMOUNT = 100_000


def load(name, path):
    with open(path, "rb") as handle:
        if hashlib.sha256(handle.read()).hexdigest() != FILES[name]:
            sys.exit(f"{path}: unexpected SHA-256")
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


# ---- Hashes and serialization ----

def sha(data):
    return hashlib.sha256(data).digest()


def tagged(tag, data):
    prefix = sha(tag.encode())
    return sha(prefix + prefix + data)


def le(n, size):
    return n.to_bytes(size, "little")


def size(n):
    if n < 0xFD:
        return bytes([n])
    return b"\xfd" + le(n, 2) if n <= 0xFFFF else b"\xfe" + le(n, 4)


def var(data):
    return size(len(data)) + data


def push(data):
    """The push of a script; numbers are written as opcodes in the cases."""
    if len(data) < 0x4C:
        return bytes([len(data)]) + data
    return (b"\x4c" + bytes([len(data)]) if len(data) < 0x100 else b"\x4d" + le(len(data), 2)) + data


# ---- Trees ----

def leaf_hash(version, script):
    return tagged("TapLeaf", bytes([version]) + var(script))


def branch(a, b):
    return tagged("TapBranch", min(a, b) + max(a, b))


class Leaf:
    def __init__(self, script, version=0xC2):
        self.script, self.version, self.hash = script, version, leaf_hash(version, script)
        self.path, self.root = b"", self.hash

    def control(self):
        return bytes([self.version]) + self.path


def tree(node):
    """(root, leaves) of a Leaf or a (left, right) pair; sets the path and root of every leaf."""
    def walk(entry):
        if isinstance(entry, Leaf):
            entry.path = b""
            return entry.hash, [entry]
        (left, a), (right, b) = walk(entry[0]), walk(entry[1])
        for leaf in a:
            leaf.path += right
        for leaf in b:
            leaf.path += left
        return branch(left, right), a + b
    root, leaves = walk(node)
    for leaf in leaves:
        leaf.root = root
    return root, leaves


def spk(root):
    return b"\x52\x20" + root


def address(root):
    """The bech32m address of witness version 2 for regtest (BIP 173, BIP 350)."""
    letters, hrp = "qpzry9x8gf2tvdw0s3jn54khce6mua7l", "bcrt"
    bits = "".join(f"{byte:08b}" for byte in root) + "0" * (-8 * len(root) % 5)
    values = [2] + [int(bits[at:at + 5], 2) for at in range(0, len(bits), 5)]

    def polymod(data):
        check = 1
        for value in data:
            top, check = check >> 25, (check & 0x1FFFFFF) << 5 ^ value
            for bit, generator in enumerate((0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3)):
                check ^= generator if top >> bit & 1 else 0
        return check
    prefix = [ord(char) >> 5 for char in hrp] + [0] + [ord(char) & 31 for char in hrp]
    check = polymod(prefix + values + [0] * 6) ^ 0x2BC830A3
    return hrp + "1" + "".join(letters[v] for v in values + [check >> 5 * (5 - at) & 31 for at in range(6)])


# ---- Keys ----

COMPONENTS = ((0x01, "secp256k1"), (0x02, "secp521r1"), (0x40, "shrincs"))
KEY_TYPES = (0x01, 0x02, 0x03, 0x40, 0x41, 0x42, 0x43)


class Key:
    """A key of a defined key type. `structure` is the stateful SHRINCS tree, `counter` signs with it."""

    def __init__(self, bips, kind, label="a", structure=b"\x00\x01"):
        seed = lambda scheme: b"dfx.swiss/waystone/kat/v3/" + scheme.encode() + b"/" + label.encode()
        self.r, self.kind, self.secret, self.parts = bips, kind, {}, {}
        for bit, scheme in COMPONENTS:
            if not kind & bit:
                continue
            if bit == 0x01:
                secret = sha(seed(scheme))
                public = bips["bip340"].pubkey_gen(secret)
            elif bit == 0x02:
                wide = hashlib.sha512(seed(scheme) + b"/0").digest() + hashlib.sha512(seed(scheme) + b"/1").digest()
                secret = bips["secp521r1"].scalar_to_bytes(int.from_bytes(wide, "big") % (bips["secp521r1"].n - 1) + 1)
                public = bips["secp521r1"].schnorr_pubkey_gen(secret)
            else:
                secret, public = cached(("keygen", label, structure), lambda: bips["shrincs"].shrincs_keygen(
                    hashlib.sha512(seed(scheme)).digest()[:48], structure))
            self.secret[bit], self.parts[bit] = secret, public
        self.public = bytes([kind]) + b"".join(self.parts.values())

    def components(self, m, counter=None, chain=True):
        """The component signatures over m; without `chain` every component signs m itself, which no verifier accepts."""
        signatures = []
        for bit in self.parts:
            if bit == 0x01:
                signature = self.r["bip340"].schnorr_sign(m, self.secret[bit], AUX)
            elif bit == 0x02:
                signature = self.r["secp521r1"].schnorr_sign(m, self.secret[bit], AUX)
            else:
                signature = cached(("sign", self.secret[bit], m, counter), lambda: self.r["shrincs"].shrincs_sign(
                    m, CONTEXT, self.secret[bit], counter, None))
                assert isinstance(signature, bytes)
            signatures.append(signature)
            if chain:
                m = tagged("TapCombine", m + signature)
        return signatures


CACHE = {}


def cached(key, work):
    if key not in CACHE:
        CACHE[key] = work()
    return CACHE[key]


# ---- Transactions and signature messages ----

class Input:
    def __init__(self, coin, witness=(), sequence=0xFFFFFFFD, script_sig=b""):
        self.coin, self.witness, self.sequence, self.script_sig = coin, list(witness), sequence, script_sig


class Coin:
    """One output of the funding transaction."""

    def __init__(self, vout, script):
        self.vout, self.script = vout, script


class Tx:
    def __init__(self, funding, inputs, outputs, version=2, lock_time=0):
        self.funding, self.inputs, self.outputs, self.version, self.lock_time = funding, inputs, outputs, version, lock_time

    def outpoint(self, entry):
        return self.funding + le(entry.coin.vout, 4)

    def raw(self):
        witness = any(entry.witness for entry in self.inputs)
        out = le(self.version, 4) + (b"\x00\x01" if witness else b"") + size(len(self.inputs))
        for entry in self.inputs:
            out += self.outpoint(entry) + var(entry.script_sig) + le(entry.sequence, 4)
        out += size(len(self.outputs)) + b"".join(map(output, self.outputs))
        if witness:
            for entry in self.inputs:
                out += size(len(entry.witness)) + b"".join(map(var, entry.witness))
        return out + le(self.lock_time, 4)


def output(entry):
    return le(entry[0], 8) + var(entry[1])


def annex(entry):
    """The annex of an input: only P2MR inputs have one here, whatever another input's witness looks like."""
    p2mr = len(entry.coin.script) == 34 and entry.coin.script[:2] == b"\x52\x20"
    return entry.witness[-1] if p2mr and len(entry.witness) >= 2 and entry.witness[-1][:1] == b"\x50" else None


def message(tx, index, leaf, key, hash_type=0x01, codesep=0xFFFFFFFF):
    """`0x01 || msg` of Wayscript. The annexes are read from the witnesses, so those stand before a signature is made."""
    this, everyone, kind = tx.inputs[index], not hash_type & 0x80, hash_type & 3
    own = annex(this)
    out = bytes([0x01, hash_type]) + le(tx.version, 4) + le(tx.lock_time, 4)
    if everyone:
        out += sha(b"".join(map(tx.outpoint, tx.inputs)))
        out += sha(le(AMOUNT, 8) * len(tx.inputs))
        out += sha(b"".join(var(entry.coin.script) for entry in tx.inputs))
        out += sha(b"".join(le(entry.sequence, 4) for entry in tx.inputs))
        out += sha(b"".join(var(annex(entry) or b"") for entry in tx.inputs))
    if kind == 1:
        out += sha(b"".join(map(output, tx.outputs)))
    out += b"\x03" if own else b"\x02"
    if everyone:
        out += le(index, 4)
    else:
        out += tx.outpoint(this) + le(AMOUNT, 8) + var(this.coin.script) + le(this.sequence, 4)
        out += sha(var(own)) if own else b""
    if kind == 3:
        out += sha(output(tx.outputs[index]))
    return out + tagged("TapLeafPath", leaf.hash + leaf.path) + key.public + le(codesep, 4)


def message_bip342(tx, index, leaf, hash_type=0x01):
    """`0x00 || SigMsg || extension` of BIP 341 and BIP 342 with key_version 0, without an annex."""
    out = bytes([0x00, hash_type]) + le(tx.version, 4) + le(tx.lock_time, 4)
    out += sha(b"".join(map(tx.outpoint, tx.inputs))) + sha(le(AMOUNT, 8) * len(tx.inputs))
    out += sha(b"".join(var(entry.coin.script) for entry in tx.inputs))
    out += sha(b"".join(le(entry.sequence, 4) for entry in tx.inputs)) + sha(b"".join(map(output, tx.outputs)))
    return out + b"\x02" + le(index, 4) + leaf.hash + b"\x00" + b"\xff" * 4


def message_key_path(tx, index):
    """`0x00 || SigMsg` of BIP 341 for a key path spend with SIGHASH_DEFAULT."""
    this = tx.inputs[index]
    own = this.witness[-1] if len(this.witness) >= 2 and this.witness[-1][:1] == b"\x50" else None
    out = bytes([0x00, 0x00]) + le(tx.version, 4) + le(tx.lock_time, 4)
    out += sha(b"".join(map(tx.outpoint, tx.inputs))) + sha(le(AMOUNT, 8) * len(tx.inputs))
    out += sha(b"".join(var(entry.coin.script) for entry in tx.inputs))
    out += sha(b"".join(le(entry.sequence, 4) for entry in tx.inputs)) + sha(b"".join(map(output, tx.outputs)))
    return out + (b"\x01" if own else b"\x00") + le(index, 4) + (sha(var(own)) if own else b"")


# ---- The cases ----

SINK = b"\x00\x14" + sha(b"dfx.swiss/waystone/kat/v3/sink")[:20]
OP_1 = b"\x51"
CHECKSIG, CHECKSIGVERIFY, CHECKSIGADD = b"\xac", b"\xad", b"\xba"
LARGE = b"\x01" * 521


def flip(data, position):
    return data[:position] + bytes([data[position] ^ 1]) + data[position + 1:]


class Cases:
    """Collects the coins in a first pass (`dry`, no signature is computed) and the cases in a second."""

    def __init__(self, bips, funding, coins):
        self.bips, self.funding, self.coins, self.cases, self.signing = bips, funding, coins, [], []
        self.dry = funding is None

    def coin(self, script):
        if script not in self.coins:
            assert self.dry
            self.coins[script] = len(self.coins)
        return Coin(self.coins[script], script)

    def key(self, kind, label="a", structure=b"\x00\x01"):
        return Key(self.bips, kind, label, structure)

    def leaf(self, script, version=0xC2):
        """The leaf of a single-leaf output."""
        return tree(Leaf(script, version))[1][0]

    def tx(self, *inputs, outputs=None, version=2, lock_time=0):
        return Tx(self.funding or bytes(32), list(inputs), outputs or [(90_000, SINK)], version, lock_time)

    def spend(self, leaf, witness=(), own_annex=None, **options):
        """An input that spends `leaf` with the elements `witness` below script and control block."""
        tail = [leaf.script, leaf.control()] + ([own_annex] if own_annex is not None else [])
        return Input(self.coin(spk(leaf.root)), list(witness) + tail, **options)

    def sign(self, tx, index, leaf, key, hash_type=0x01, codesep=0xFFFFFFFF, counter=None, m=None, chain=True):
        """The component signatures as a list; `join` makes the witness element of them."""
        if self.dry:
            return [bytes(64) for _ in key.parts]
        if m is None:
            m = tagged("TapSighash", message(tx, index, leaf, key, hash_type, codesep))
        return key.components(m, counter, chain)

    def add(self, group, name, tx, error=None, index=0):
        self.cases.append({
            "group": group, "name": name, "valid": error is None, **({"error": error} if error else {}),
            "inputIndex": index, "tx": tx.raw().hex(),
            "prevouts": [{"amountSats": AMOUNT, "scriptPubKey": entry.coin.script.hex()} for entry in tx.inputs],
        })

    def single(self, group, name, script, witness=(), error=None, **options):
        """A case without signatures: one input that spends a single leaf."""
        self.add(group, name, self.tx(self.spend(self.leaf(script), witness, **options)), error)

    def signed(self, key, hash_type=0x01, script=None, own_annex=None, counter=None, others=(), outputs=None, **options):
        """(tx, leaf, signature parts) of a transaction whose input 0 spends `<key> OP_CHECKSIG` with one signature."""
        leaf = self.leaf(script or push(key.public) + CHECKSIG)
        tx = self.tx(self.spend(leaf, [b""], own_annex), *others, outputs=outputs)
        parts = self.sign(tx, 0, leaf, key, hash_type, counter=counter, **options)
        tx.inputs[0].witness[0] = join(parts, hash_type)
        return tx, leaf, parts


def join(parts, hash_type=0x01):
    return b"".join(parts) + bytes([hash_type])


def name_of(kind):
    return "+".join(scheme for bit, scheme in COMPONENTS if kind & bit)


def key_type_cases(c):
    group = "key-types"
    for kind in KEY_TYPES:
        key, label = c.key(kind), f"0x{kind:02x} {name_of(kind)}"
        tx, leaf, parts = c.signed(key)
        c.add(group, f"{label}: valid", tx)
        if not c.dry:
            text = message(tx, 0, leaf, key)
            c.signing.append({
                "keyType": kind, "name": name_of(kind),
                "secretKeys": {scheme: key.secret[bit].hex() for bit, scheme in COMPONENTS if kind & bit},
                "publicKey": key.public.hex(), "script": leaf.script.hex(), "leafHash": leaf.hash.hex(),
                "controlBlock": leaf.control().hex(), "scriptPubKey": spk(leaf.root).hex(),
                "address": address(leaf.root), "sigMsg": text.hex(),
                "sigHash": tagged("TapSighash", text).hex(), "tx": tx.raw().hex(), "signature": join(parts).hex(),
            })
        for position, bit in enumerate(key.parts):
            changed = [flip(part, 40) if at == position else part for at, part in enumerate(parts)]
            tx.inputs[0].witness[0] = join(changed)
            c.add(group, f"{label}: {name_of(bit)} signature changed", tx, "invalid-signature")
        if kind & 0x40:
            tx.inputs[0].witness[0] = join(parts[:-1])
            c.add(group, f"{label}: SHRINCS signature missing", tx, "invalid-signature")
            tx.inputs[0].witness[0] = join(parts + [b"\x00"])
            c.add(group, f"{label}: a byte after the SHRINCS signature", tx, "invalid-signature")
        else:
            tx.inputs[0].witness[0] = join(parts + [b"\x00"])
            c.add(group, f"{label}: signature a byte too long", tx, "signature-size")
        if kind != 0x40:
            tx.inputs[0].witness[0] = join(parts[:-1] + [b""] if kind & 0x40 else parts)[1:]
            c.add(group, f"{label}: signature a byte too short", tx, "signature-size")
        filler = bytes(64 * bool(kind & 0x01) + 131 * bool(kind & 0x02) + 548 * bool(kind & 0x40)) + b"\x01"
        for change, public in (("short", key.public[:-1]), ("long", key.public + b"\x00")):
            c.single(group, f"{label}: public key a byte too {change}", push(public) + CHECKSIG, [filler], "key-data-size")
    c.single(group, "0x01: x-coordinate not on the curve", push(b"\x01" + b"\xff" * 32) + CHECKSIG, [bytes(64) + b"\x01"],
             "invalid-signature")
    c.single(group, "0x02: header byte of a secret key", push(b"\x02\x10" + bytes(65)) + CHECKSIG, [bytes(131) + b"\x01"],
             "invalid-signature")
    for kind, structure, counter, note in (
        (0x40, b"\x00\x01", 0, "unbalanced depth 1, counter 0"),
        (0x40, b"\x00\x03", 2, "unbalanced depth 3, counter 2"),
        (0x40, b"\x01\x03", 5, "balanced depth 3, counter 5"),
        (0x40, b"\x00\xff", 254, "unbalanced depth 255, counter 254, the largest stateful signature"),
        (0x43, b"\x00\x02", 1, "unbalanced depth 2, counter 1"),
    ):
        key = c.key(kind, "stateful", structure)
        tx, _, parts = c.signed(key, counter=counter)
        c.add("stateful", f"0x{kind:02x}: {note}", tx)
        tx.inputs[0].witness[0] = join(parts[:-1] + [parts[-1][:-1]])
        c.add("stateful", f"0x{kind:02x}: {note}, a byte cut off", tx, "invalid-signature")


def unknown_key_type_cases(c):
    group = "unknown-key-types"
    x_only = c.key(0x01).parts[0x01]
    for kind in (0x00, 0x04, 0x05, 0x08, 0x20, 0x44, 0x80, 0xFF):
        c.single(group, f"0x{kind:02x} with 32 bytes of key data", push(bytes([kind]) + x_only) + CHECKSIG, [b"\x00"])
    c.single(group, "0x00 without key data", push(b"\x00") + CHECKSIG, [b"\x00"])
    c.single(group, "a public key of 6000 bytes from the witness", CHECKSIG, [b"\x00", b"\x05" * 6000])
    c.single(group, "a signature of 6000 bytes", push(b"\x05") + CHECKSIG, [bytes(6000)])
    c.single(group, "OP_CHECKSIGVERIFY succeeds", push(b"\x05") + CHECKSIGVERIFY + OP_1, [b"\x00"])
    c.single(group, "OP_CHECKSIGADD counts it", b"\x51" + push(b"\x05") + CHECKSIGADD + b"\x52\x9c", [b"\x00"])
    c.single(group, "a check costs no budget", (b"\x76" + push(b"\x05") + CHECKSIGVERIFY) * 40 + push(b"\x05") + CHECKSIG,
             [b"\x00"])
    c.single(group, "an empty signature fails the check", push(b"\x05") + CHECKSIG, [b""], "eval-false")
    c.single(group, "an empty signature is a result, not a failure", push(b"\x05") + CHECKSIG + b"\x91", [b""])
    c.single(group, "an empty public key fails", b"\x00" + CHECKSIG, [b"\x00"], "empty-public-key")
    c.single(group, "an empty public key fails with an empty signature", b"\x00" + CHECKSIG + b"\x91", [b""],
             "empty-public-key")


def hash_type_cases(c):
    group, key = "hash-types", c.key(0x01)
    other = lambda: c.spend(c.leaf(OP_1))
    pair = [(90_000, SINK), (80_000, SINK)]
    changed = {
        "output 0": [(89_999, SINK), (80_000, SINK)], "output 1": [(90_000, SINK), (79_999, SINK)],
    }
    for hash_type in (0x01, 0x02, 0x03, 0x81, 0x82, 0x83):
        label = f"0x{hash_type:02x}"
        tx, _, _ = c.signed(key, hash_type, others=[other()], outputs=pair)
        c.add(group, f"{label}: valid", tx)
        for what, outputs in changed.items():
            committed = hash_type & 3 == 1 or (hash_type & 3 == 3 and what == "output 0")
            tx.outputs = outputs
            c.add(group, f"{label}: {what} changed after signing", tx, "invalid-signature" if committed else None)
        tx.outputs = pair
        tx.inputs.append(c.spend(c.leaf(b"\x52")))
        c.add(group, f"{label}: an input added after signing", tx, None if hash_type & 0x80 else "invalid-signature")
        tx.inputs.pop()
        tx.inputs[1].sequence = 0
        c.add(group, f"{label}: sequence of the other input changed", tx, None if hash_type & 0x80 else "invalid-signature")
        tx.inputs[0].sequence = 0
        tx.inputs[1].sequence = 0xFFFFFFFD
        c.add(group, f"{label}: own sequence changed", tx, "invalid-signature")
    tx, leaf, parts = c.signed(key)
    for hash_type in (0x00, 0x04, 0x41, 0x80, 0x84, 0xFF):
        tx.inputs[0].witness[0] = join(parts, hash_type)
        c.add(group, f"0x{hash_type:02x} is not allowed", tx, "invalid-hash-type")
    tx.inputs[0].witness[0] = join(parts, 0x02)
    c.add(group, "another hash type than the signed one", tx, "invalid-signature")
    if not c.dry:
        assert parts[0][-1] not in (1, 2, 3, 0x81, 0x82, 0x83)
    tx.inputs[0].witness[0] = parts[0]
    c.add(group, "no hash type byte", tx, "invalid-hash-type")
    m = tagged("TapSighash", message_bip342(tx, 0, leaf))
    tx.inputs[0].witness[0] = join(c.sign(tx, 0, leaf, key, m=m))
    c.add(group, "a signature for the BIP 342 message with key_version 0", tx, "invalid-signature")
    leaf = c.leaf(push(key.public) + CHECKSIG)
    for hash_type in (0x03, 0x83):
        tx = c.tx(other(), c.spend(leaf, [bytes(64) + bytes([hash_type])]))
        c.add(group, f"0x{hash_type:02x} without an output at the input's index", tx, "invalid-hash-type", 1)
    tx = c.tx(other(), c.spend(leaf, [b""]))
    tx.inputs[1].witness[0] = join(c.sign(tx, 1, leaf, key))
    c.add(group, "input 1 signed", tx, None, 1)


def hybrid_cases(c):
    group = "hybrids"
    a, b = c.key(0x03), c.key(0x03, "b")
    b.secret[0x01], b.parts[0x01] = a.secret[0x01], a.parts[0x01]
    b.public = b"\x03" + b"".join(b.parts.values())
    leaf = c.leaf(push(a.public) + CHECKSIGVERIFY + push(b.public) + CHECKSIG)
    tx = c.tx(c.spend(leaf, [b"", b""]))
    first, second = (join(c.sign(tx, 0, leaf, key)) for key in (a, b))
    tx.inputs[0].witness[:2] = [second, first]
    c.add(group, "two keys that share the secp256k1 component: valid", tx)
    tx.inputs[0].witness[:2] = [first, first]
    c.add(group, "two keys that share the secp256k1 component: the first key's signature twice", tx, "invalid-signature")
    tx.inputs[0].witness[:2] = [second, second]
    c.add(group, "two keys that share the secp256k1 component: the second key's signature twice", tx, "invalid-signature")
    for kind in (0x03, 0x41, 0x42, 0x43):
        key, label = c.key(kind), f"0x{kind:02x}"
        tx, leaf, parts = c.signed(key)
        tx.inputs[0].witness[0] = join(parts[::-1])
        c.add(group, f"{label}: component signatures in reverse order", tx, "invalid-signature")
        parts = c.sign(tx, 0, leaf, key, chain=False)
        tx.inputs[0].witness[0] = join(parts)
        c.add(group, f"{label}: every component signs m itself", tx, "invalid-signature")
        reverse = c.key(kind)
        reverse.public = bytes([kind]) + b"".join(list(key.parts.values())[::-1])
        tx, leaf, parts = c.signed(reverse)
        c.add(group, f"{label}: component keys in reverse order", tx, "invalid-signature")
        tx.inputs[0].witness[0] = join(parts[::-1])
        c.add(group, f"{label}: component keys and signatures in reverse order", tx, "invalid-signature")
    full, lower = c.key(0x43), c.key(0x03)
    leaf = c.leaf(push(lower.public) + CHECKSIG)
    tx = c.tx(c.spend(leaf, [b""]))
    tx.inputs[0].witness[0] = join(c.sign(tx, 0, leaf, full)[:2])
    c.add(group, "0x03: the first two signatures of a 0x43 key with the same components", tx, "invalid-signature")


def merkle_path_cases(c):
    group, key = "merkle-path", c.key(0x01)
    script = push(key.public) + CHECKSIG
    _, (shallow, deep, _) = tree((Leaf(script), (Leaf(script), Leaf(OP_1))))
    for hash_type in (0x01, 0x81):
        label, signed = f"0x{hash_type:02x}", {}
        for name, leaf in (("depth 1", shallow), ("depth 2", deep)):
            tx = c.tx(c.spend(leaf, [b""]))
            signed[name] = join(c.sign(tx, 0, leaf, key, hash_type), hash_type)
            tx.inputs[0].witness[0] = signed[name]
            c.add(group, f"{label}: the same leaf at {name}", tx)
        for name, leaf, source in (("depth 1", shallow, "depth 2"), ("depth 2", deep, "depth 1")):
            tx = c.tx(c.spend(leaf, [signed[source]]))
            c.add(group, f"{label}: the leaf at {name} with the signature for {source}", tx, "invalid-signature")


def annex_cases(c):
    group, key = "annexes", c.key(0x01)
    one, two, tag = b"\x50" + b"one", b"\x50" + b"two", b"\x50"
    plain = c.leaf(OP_1)
    undefined = c.leaf(OP_1, 0xC0)
    for hash_type in (0x01, 0x02, 0x03, 0x81, 0x82, 0x83):
        label, free = f"0x{hash_type:02x}", hash_type & 0x80
        for what, before, after in (
            ("added to", None, one), ("removed from", one, None), ("changed on", one, two), ("0x50 added to", None, tag),
        ):
            tx, _, _ = c.signed(key, hash_type, others=[c.spend(plain, (), before)])
            if what == "changed on":
                c.add(group, f"{label}: another input with an annex", tx)
            tx.inputs[1] = c.spend(plain, (), after)
            c.add(group, f"{label}: an annex {what} another input", tx, None if free else "invalid-signature")
        for what, before, after in (
            ("added", None, one), ("removed", one, None), ("changed", one, two), ("0x50 added", None, tag),
            ("0x50 removed", tag, None),
        ):
            tx, leaf, parts = c.signed(key, hash_type, own_annex=before)
            if before:
                c.add(group, f"{label}: own annex {before.hex()}{' to be changed' if after else ''}", tx)
            tx.inputs[0] = c.spend(leaf, [join(parts, hash_type)], after)
            c.add(group, f"{label}: own annex {what} after signing", tx, "invalid-signature")
    tx, _, _ = c.signed(key, others=[c.spend(undefined)])
    tx.inputs[1] = c.spend(undefined, (), one)
    c.add(group, "an annex added to an input of an undefined leaf version", tx, "invalid-signature")
    tx, _, _ = c.signed(key, others=[c.spend(undefined, (), one)])
    c.add(group, "an annex of an input of an undefined leaf version", tx)

    taproot = sha(b"dfx.swiss/waystone/kat/v3/taproot")
    p2tr = c.coin(b"\x51\x20" + c.bips["bip340"].pubkey_gen(taproot))
    # Not zero bytes: an all-zero program leaves a false stack top, which fails the input before any witness rule.
    v3 = b"\x53\x20" + sha(b"dfx.swiss/waystone/kat/v3/segwit-v3")
    for what, make in (
        ("P2TR", lambda tail: Input(p2tr, [bytes(64)] + tail)),
        ("P2A", lambda tail: Input(c.coin(b"\x51\x02\x4e\x73"), [b"\x01"] * bool(tail) + tail)),
        ("SegWit version 3", lambda tail: Input(c.coin(v3), [b"\x01"] * bool(tail) + tail)),
    ):
        tx, _, _ = c.signed(key, others=[make([])])
        for note, tail in (("without", []), ("with", [one])):
            tx.inputs[1] = make(tail)
            if what == "P2TR" and not c.dry:
                m = tagged("TapSighash", message_key_path(tx, 1))
                tx.inputs[1].witness[0] = c.bips["bip340"].schnorr_sign(m, taproot, AUX)
            c.add(group, f"a {what} input {note} a last witness element that starts with 0x50, the same signature", tx)


def output_cases(c):
    group = "p2mr"
    for version in (0x00, 0x51, 0xC0, 0xC1, 0xC3, 0xFF):
        leaf = c.leaf(b"\x6a", version)
        c.add(group, f"leaf version 0x{version:02x} is undefined and succeeds without execution", c.tx(c.spend(leaf)))
    leaf = c.leaf(b"\x6a", 0xC0)
    c.add(group, "leaf version 0xc0 has no element size limit", c.tx(c.spend(leaf, [bytes(7000)])))
    leaf = c.leaf(b"\x6a", 0x50)
    c.add(group, "leaf version 0x50 with an annex", c.tx(c.spend(leaf, (), b"\x50")))
    c.add(group, "a control block 0x50 without an annex is read as the annex", c.tx(c.spend(leaf)),
          "fewer-than-two-witness-elements")
    c.single(group, "a leaf version 0xc2 leaf of OP_1", OP_1)
    leaf = c.leaf(OP_1)
    coin = c.coin(spk(leaf.root))
    for name, witness, error in (
        ("no witness", [], "fewer-than-two-witness-elements"),
        ("one witness element", [OP_1], "fewer-than-two-witness-elements"),
        ("one witness element and an annex", [OP_1, b"\x50"], "fewer-than-two-witness-elements"),
        ("an empty control block", [OP_1, b""], "invalid-control-block-size"),
        ("a control block of 2 bytes", [OP_1, b"\xc2\x00"], "invalid-control-block-size"),
        ("a control block of 34 bytes", [OP_1, b"\xc2" + bytes(33)], "invalid-control-block-size"),
        ("a control block of 129 hashes", [OP_1, b"\xc2" + bytes(32 * 129)], "invalid-control-block-size"),
        ("another script", [b"\x52", b"\xc2"], "witness-program-mismatch"),
        ("another leaf version", [OP_1, b"\xc0"], "witness-program-mismatch"),
        ("the parity bit of a taproot control block", [OP_1, b"\xc3"], "witness-program-mismatch"),
        ("a Merkle path of a single leaf", [OP_1, b"\xc2" + bytes(32)], "witness-program-mismatch"),
    ):
        c.add(group, name, c.tx(Input(coin, witness)), error)
    node, siblings = leaf.hash, b""
    for depth in range(128):
        sibling = sha(b"sibling" + bytes([depth]))
        node, siblings = branch(node, sibling), siblings + sibling
    c.add(group, "a leaf at depth 128", c.tx(Input(c.coin(spk(node)), [OP_1, b"\xc2" + siblings])))
    c.add(group, "a leaf at depth 128 with one hash changed",
          c.tx(Input(c.coin(spk(node)), [OP_1, b"\xc2" + flip(siblings, 2000)])), "witness-program-mismatch")
    c.add("bip141", "a scriptSig that is not empty", c.tx(c.spend(leaf, script_sig=OP_1)), "script-sig-not-empty")


def budget_cases(c):
    """The budget is the size of the serialized witness. An annex pads it to the exact cost of the checks and one below."""
    group = "budget"
    for kind, cost, checks in ((0x01, 50, 3), (0x02, 131, 3), (0x03, 181, 3)):
        key = c.key(kind)
        script = push(key.public) + (b"\x6e" + CHECKSIGVERIFY) * (checks - 1) + CHECKSIG
        leaf = c.leaf(script)
        body = {0x01: 64, 0x02: 131, 0x03: 195}[kind] + 1
        bare = 1 + 1 + body + len(size(len(script))) + len(script) + 2
        for name, total, error in (("equal to", cost * checks, None), ("one below", cost * checks - 1, "signature-budget")):
            pad = total - bare - 1
            assert 0 < pad < 0xFD
            tx = c.tx(c.spend(leaf, [b""], b"\x50" + bytes(pad - 1)))
            tx.inputs[0].witness[0] = join(c.sign(tx, 0, leaf, key))
            if not c.dry:
                witness = tx.inputs[0].witness
                assert sum(map(len, map(var, witness))) + 1 == total
            c.add(group, f"0x{kind:02x}: a budget {name} the cost of {checks} checks", tx, error)
    key = c.key(0x01)
    script = b"\x6e" + CHECKSIGVERIFY
    for name, checks, error in (("two", 2, None), ("three, which the 50 extra units of BIP 342 would allow", 3, "signature-budget")):
        tx, _, _ = c.signed(key, script=push(key.public) + script * (checks - 1) + CHECKSIG)
        c.add(group, f"0x01: {name} checks without an annex", tx, error)
    c.single(group, "empty signatures cost nothing",
             push(key.public) + (b"\x76\x00\x7c" + CHECKSIG + b"\x91\x69") * 20 + b"\x75\x51")


def signature_opcode_cases(c):
    group = "signature-opcodes"
    keys = [c.key(0x01), c.key(0x02), c.key(0x40)]
    script = b"\x00" + b"".join(push(key.public) + CHECKSIGADD for key in keys) + b"\x52\x9c"
    leaf = c.leaf(script)
    for name, used, error in (
        ("two of three signatures", (0, 2), None), ("the other two", (1, 2), None), ("one", (1,), "eval-false"),
        ("three", (0, 1, 2), "eval-false"),
    ):
        tx = c.tx(c.spend(leaf, [b""] * 3))
        tx.inputs[0].witness[:3] = [
            join(c.sign(tx, 0, leaf, keys[at])) if at in used else b"" for at in (2, 1, 0)
        ]
        c.add(group, f"OP_CHECKSIGADD over three key types, two needed: {name}", tx, error)
    tx = c.tx(c.spend(leaf, [b""] * 3))
    tx.inputs[0].witness[:3] = [b"", join(c.sign(tx, 0, leaf, keys[0])), b""]
    c.add(group, "OP_CHECKSIGADD with another key's signature", tx, "signature-size")
    key = keys[0]
    add = push(key.public) + CHECKSIGADD
    c.single(group, "OP_CHECKSIGADD needs three elements", b"\x00" + add, [], "stack-underflow")
    c.single(group, "OP_CHECKSIGADD with a count of 5 bytes", push(bytes(5)) + add, [b""], "number-size")
    c.single(group, "OP_CHECKSIG needs two elements", push(key.public) + CHECKSIG, [], "stack-underflow")
    c.single(group, "OP_CHECKSIGVERIFY with an empty signature", push(key.public) + CHECKSIGVERIFY + OP_1, [b""],
             "verify-failed")
    c.single(group, "OP_CHECKMULTISIG is disabled", b"\x00\x00\x00\xae", [], "disabled-multisig")
    c.single(group, "OP_CHECKMULTISIGVERIFY is disabled", b"\x00\x00\x00\xaf\x51", [], "disabled-multisig")
    c.single(group, "OP_CHECKMULTISIG in a branch that is not executed", b"\x00\x63\xae\x68\x51")
    script = b"\x51\xab\x75" + push(key.public) + CHECKSIG
    for name, codesep, error in (("signed", 1, None), ("not signed", 0xFFFFFFFF, "invalid-signature")):
        leaf = c.leaf(script)
        tx = c.tx(c.spend(leaf, [b""]))
        tx.inputs[0].witness[0] = join(c.sign(tx, 0, leaf, key, codesep=codesep))
        c.add(group, f"OP_CODESEPARATOR at opcode position 1, {name}", tx, error)


def large_element_cases(c):
    group, small = "large-elements", b"\x01"
    c.single(group, "an initial element of 6000 bytes", b"\x75\x51", [bytes(6000)])
    c.single(group, "an initial element of 6001 bytes", b"\x75\x51", [bytes(6001)], "element-size")
    c.single(group, "an initial element of 520 bytes is copied", b"\x76\x6d\x51", [bytes(520)])
    c.single(group, "a push of 520 bytes", push(bytes(520)) + b"\x75\x51")
    c.single(group, "a push of 521 bytes", push(bytes(521)) + b"\x75\x51", [], "push-size")
    c.single(group, "a push of 521 bytes that is not executed", b"\x00\x63" + push(bytes(521)) + b"\x68\x51", [], "push-size")
    c.single(group, "the final element", b"\x61", [LARGE])
    c.single(group, "a final element of 521 zero bytes", b"\x61", [bytes(521)], "eval-false")
    c.single(group, "an opcode that is not executed", b"\x00\x63\x76\x68\x75\x51", [LARGE])
    # Opcodes that only move or remove elements: every operand is large.
    for name, code, count in (
        ("OP_DROP", b"\x75", 1), ("OP_2DROP", b"\x6d", 2), ("OP_NIP", b"\x77\x75", 2), ("OP_SWAP", b"\x7c\x6d", 2),
        ("OP_2SWAP", b"\x72\x6d\x6d", 4), ("OP_ROT", b"\x7b\x6d\x75", 3), ("OP_2ROT", b"\x71\x6d\x6d\x6d", 6),
        ("OP_TOALTSTACK and OP_FROMALTSTACK", b"\x6b\x6c\x75", 1), ("OP_DEPTH", b"\x74\x6d", 1),
        ("OP_SIZE", b"\x82\x02\x09\x02\x88\x75", 1),
    ):
        c.single(group, f"{name} moves or removes, reads none", code + b"\x51", [LARGE] * count)
    c.single(group, "OP_ROLL moves the n-th", b"\x51\x7a\x6d\x51", [LARGE, LARGE])
    c.single(group, "OP_ROLL reads n", b"\x7a\x51", [small, LARGE], "large-element")
    c.single(group, "OP_PICK reads n", b"\x79\x51", [small, LARGE], "large-element")
    c.single(group, "OP_PICK copies the n-th", b"\x51\x79\x51", [LARGE, small], "large-element")
    c.single(group, "OP_PICK beside large elements", b"\x51\x79\x6d\x6d\x51", [LARGE, small, LARGE])
    # Opcodes that copy some operands: the stack from the bottom, L large.
    for name, code, count, copied in (("OP_TUCK", 0x7D, 2, (1,)), ("OP_OVER", 0x78, 2, (2,)), ("OP_2OVER", 0x70, 4, (3, 4))):
        rest = [LARGE if count - at not in copied else small for at in range(count)]
        after = count + len(copied)
        c.single(group, f"{name} beside large elements", bytes([code]) + b"\x6d" * (after // 2) + b"\x75" * (after % 2) + b"\x51", rest)
        for position in copied:
            stack = [LARGE if count - at == position else small for at in range(count)]
            c.single(group, f"{name} copies element {position} from the top", bytes([code]) + b"\x51", stack, "large-element")
    # Every other opcode with operands, a large one at each position.
    for name, code, count in (
        ("OP_IF", 0x63, 1), ("OP_NOTIF", 0x64, 1), ("OP_VERIFY", 0x69, 1), ("OP_2DUP", 0x6E, 2), ("OP_3DUP", 0x6F, 3),
        ("OP_IFDUP", 0x73, 1), ("OP_DUP", 0x76, 1), ("OP_EQUAL", 0x87, 2), ("OP_EQUALVERIFY", 0x88, 2), ("OP_1ADD", 0x8B, 1),
        ("OP_1SUB", 0x8C, 1), ("OP_NEGATE", 0x8F, 1), ("OP_ABS", 0x90, 1), ("OP_NOT", 0x91, 1), ("OP_0NOTEQUAL", 0x92, 1),
        ("OP_ADD", 0x93, 2), ("OP_SUB", 0x94, 2), ("OP_BOOLAND", 0x9A, 2), ("OP_BOOLOR", 0x9B, 2), ("OP_NUMEQUAL", 0x9C, 2),
        ("OP_NUMEQUALVERIFY", 0x9D, 2), ("OP_NUMNOTEQUAL", 0x9E, 2), ("OP_LESSTHAN", 0x9F, 2), ("OP_GREATERTHAN", 0xA0, 2),
        ("OP_LESSTHANOREQUAL", 0xA1, 2), ("OP_GREATERTHANOREQUAL", 0xA2, 2), ("OP_MIN", 0xA3, 2), ("OP_MAX", 0xA4, 2),
        ("OP_WITHIN", 0xA5, 3), ("OP_RIPEMD160", 0xA6, 1), ("OP_SHA1", 0xA7, 1), ("OP_SHA256", 0xA8, 1), ("OP_HASH160", 0xA9, 1),
        ("OP_HASH256", 0xAA, 1), ("OP_CHECKLOCKTIMEVERIFY", 0xB1, 1), ("OP_CHECKSEQUENCEVERIFY", 0xB2, 1),
    ):
        for position in range(1, count + 1):
            stack = [LARGE if count - at == position else small for at in range(count)]
            c.single(group, f"{name} reads element {position} from the top", bytes([code]) + b"\x51", stack, "large-element")


def script_cases(c):
    """Execution that BIP 342 defines and Wayscript keeps."""
    group = "script"
    for name, script, witness, error in (
        ("OP_SUCCESS80", b"\x6a\x50", [], None),
        ("OP_SUCCESS254 before a push that is cut off", b"\xfe\x4c", [], None),
        ("an OP_SUCCESSx ignores the element size limit", b"\x62", [bytes(6001)], None),
        ("a push that is cut off before an OP_SUCCESSx", b"\x05\x50", [], "bad-opcode"),
        ("OP_PUSHDATA2 without a length", b"\x4d\x01", [], "bad-opcode"),
        ("OP_PUSHDATA4", b"\x4e\x01\x00\x00\x00\x01", [], None),
        ("opcode 0xff", b"\x51\xff", [], "bad-opcode"),
        ("opcode 0xff that is not executed", b"\x00\x63\xff\x68\x51", [], None),
        ("OP_VERIF that is not executed", b"\x00\x63\x65\x68\x51", [], "bad-opcode"),
        ("OP_IF, OP_ELSE and OP_ENDIF", b"\x63\x52\x67\x53\x68\x53\x9c", [b""], None),
        ("OP_NOTIF", b"\x64\x52\x67\x53\x68\x52\x9c", [b""], None),
        ("nested conditions", b"\x00\x63\x51\x63\x6a\x67\x6a\x68\x6a\x67\x51\x68", [], None),
        ("OP_IF without a condition", b"\x63\x68\x51", [], "unbalanced-conditional"),
        ("OP_IF with a condition of 0x02", b"\x63\x68\x51", [b"\x02"], "minimal-if"),
        ("OP_IF without OP_ENDIF", b"\x51\x51\x63", [], "unbalanced-conditional"),
        ("OP_ENDIF without OP_IF", b"\x51\x68", [], "unbalanced-conditional"),
        ("OP_ELSE without OP_IF", b"\x51\x67", [], "unbalanced-conditional"),
        ("OP_VERIFY of false", b"\x00\x69\x51", [], "verify-failed"),
        ("OP_VERIFY of true", b"\x51\x69\x51", [], None),
        ("OP_RETURN", b"\x51\x6a", [], "op-return"),
        ("an empty script", b"", [OP_1], None),
        ("an empty final stack", b"\x61", [], "clean-stack"),
        ("two elements on the final stack", b"\x51\x51", [], "clean-stack"),
        ("negative zero is false", b"\x61", [b"\x00\x80"], "eval-false"),
        ("OP_FROMALTSTACK of an empty stack", b"\x6c", [], "stack-underflow"),
        ("1000 elements", b"\x6d" * 499 + b"\x75", [OP_1] * 1000, None),
        ("1001 elements", b"\x6d" * 500, [OP_1] * 1001, "stack-size"),
        ("1001 elements after a push", b"\x51" + b"\x6d" * 500, [OP_1] * 1000, "stack-size"),
        ("OP_PICK and OP_ROLL", b"\x53\x54\x55\x52\x79\x53\x88\x52\x7a\x53\x88\x6d\x51", [], None),
        ("OP_PICK beyond the stack", b"\x51\x51\x79", [], "stack-underflow"),
        ("OP_ROLL with a negative n", b"\x51\x4f\x7a", [], "stack-underflow"),
        ("OP_DUP, OP_IFDUP, OP_TUCK, OP_OVER", b"\x52\x76\x88\x51\x73\x88\x00\x73\x91\x69"
         b"\x52\x53\x7d\x53\x88\x52\x88\x53\x88\x52\x53\x78\x52\x88\x53\x88\x52\x9c", [], None),
        ("OP_2DUP, OP_3DUP, OP_2OVER", b"\x51\x52\x6e\x52\x88\x51\x88\x53\x6f\x53\x88\x52\x88\x51\x88"
         b"\x54\x70\x52\x88\x51\x88\x54\x88\x53\x88\x52\x88\x51\x9c", [], None),
        ("the hashes", b"".join(b"\x76" + bytes([code]) + push(digest) + b"\x88" for code, digest in HASHED) + b"\x75\x51",
         [b"waystone"], None),
        ("OP_SHA256 of another value", b"\xa8" + push(sha(b"a")) + b"\x87", [b"b"], "eval-false"),
        ("OP_EQUALVERIFY of two values", b"\x51\x52\x88\x51", [], "verify-failed"),
        ("a number of 5 bytes", b"\x8b", [bytes(5)], "number-size"),
        ("a sum of 5 bytes is a result", b"\x76\x93\x05\xfe\xff\xff\xff\x00\x87", [b"\xff\xff\xff\x7f"], None),
        ("OP_NUMEQUALVERIFY of two numbers", b"\x51\x52\x9d\x51", [], "verify-failed"),
        ("OP_NOP and OP_NOP1 to OP_NOP10", b"\x51\x61\xb0\xb3\xb4\xb5\xb6\xb7\xb8\xb9", [], None),
    ):
        c.single(group, name, script, witness, error)
    number = lambda n: b"\x00" if n == 0 else bytes([0x50 + n]) if -1 <= n <= 16 else push(
        le(abs(n), 2)[:1 if abs(n) < 128 else 2][:-1] + bytes([le(abs(n), 2)[0 if abs(n) < 128 else 1] | (0x80 if n < 0 else 0)]))
    unary = {0x8B: ((-1, 0), (127, 128), (300, 301)), 0x8C: ((0, -1), (-127, -128)), 0x8F: ((5, -5), (-300, 300)),
             0x90: ((-5, 5), (5, 5)), 0x91: ((0, 1), (1, 0), (2, 0)), 0x92: ((0, 0), (-3, 1))}
    script = b"".join(number(a) + bytes([code]) + number(r) + b"\x87\x69" for code, rows in unary.items() for a, r in rows)
    c.single(group, "the arithmetic opcodes with one operand", script + OP_1)
    binary = {0x93: ((2, 3, 5), (-2, 1, -1)), 0x94: ((2, 5, -3),), 0x9A: ((1, 2, 1), (0, 1, 0), (1, 0, 0)),
              0x9B: ((0, 0, 0), (0, 3, 1), (3, 0, 1)), 0x9C: ((4, 4, 1), (4, 5, 0)), 0x9E: ((4, 4, 0), (4, 5, 1)),
              0x9F: ((1, 2, 1), (2, 2, 0)), 0xA0: ((2, 1, 1), (2, 2, 0)), 0xA1: ((2, 2, 1), (3, 2, 0)),
              0xA2: ((2, 2, 1), (1, 2, 0)), 0xA3: ((-1, 2, -1), (3, 2, 2)), 0xA4: ((-1, 2, 2), (3, 2, 3))}
    script = b"".join(number(a) + number(b) + bytes([code]) + number(r) + b"\x87\x69"
                      for code, rows in binary.items() for a, b, r in rows)
    c.single(group, "the arithmetic opcodes with two operands", script + b"\x54\x54\x9d" + OP_1)
    script = b"".join(number(v) + number(lo) + number(hi) + b"\xa5" + number(r) + b"\x87\x69"
                      for v, lo, hi, r in ((1, 1, 3, 1), (3, 1, 3, 0), (0, 1, 3, 0)))
    c.single(group, "OP_WITHIN", script + OP_1)
    c.single(group, "stack movement", b"\x7b" + push(b"a") + b"\x88\x7c" + push(b"b") + b"\x88" + push(b"c") + b"\x87",
             [b"a", b"b", b"c"])
    six = [b"a", b"b", b"c", b"d", b"e", b"f"]
    order = lambda text: b"".join(push(bytes([byte])) + b"\x88" for byte in reversed(text[1:])) + push(text[:1]) + b"\x87"
    c.single(group, "OP_2ROT", b"\x71" + order(b"cdefab"), six)
    c.single(group, "OP_2SWAP", b"\x72" + order(b"cdab"), six[:4])
    c.single(group, "OP_NIP", b"\x77" + order(b"b"), six[:2])
    c.single(group, "OP_DEPTH, OP_TOALTSTACK and OP_FROMALTSTACK", b"\x6b\x74\x51\x9d\x6c" + order(b"ab"), six[:2])

    leaf = lambda n, code: c.leaf((n if isinstance(n, bytes) else push(n)) + code + b"\x75\x51")
    for name, n, lock_time, sequence, error in (
        ("OP_CHECKLOCKTIMEVERIFY of a reached height", b"\x5a", 10, 0xFFFFFFFD, None),
        ("OP_CHECKLOCKTIMEVERIFY of a later height", b"\x5b", 10, 0xFFFFFFFD, "unsatisfied-locktime"),
        ("OP_CHECKLOCKTIMEVERIFY of a time against a height", push(le(500_000_000, 4)), 10, 0xFFFFFFFD, "unsatisfied-locktime"),
        ("OP_CHECKLOCKTIMEVERIFY of a final input", b"\x5a", 10, 0xFFFFFFFF, "unsatisfied-locktime"),
        ("OP_CHECKLOCKTIMEVERIFY of a negative number", b"\x4f", 10, 0xFFFFFFFD, "negative-locktime"),
        ("OP_CHECKLOCKTIMEVERIFY of 6 bytes", push(bytes(6)), 10, 0xFFFFFFFD, "number-size"),
    ):
        c.add(group, name, c.tx(c.spend(leaf(n, b"\xb1"), sequence=sequence), lock_time=lock_time), error)
    for name, n, sequence, version, error in (
        ("OP_CHECKSEQUENCEVERIFY of a reached depth", b"\x55", 5, 2, None),
        ("OP_CHECKSEQUENCEVERIFY of a later depth", b"\x56", 5, 2, "unsatisfied-locktime"),
        ("OP_CHECKSEQUENCEVERIFY in a version 1 transaction", b"\x55", 5, 1, "unsatisfied-locktime"),
        ("OP_CHECKSEQUENCEVERIFY with the disable flag of the input", b"\x55", 0xFFFFFFFD, 2, "unsatisfied-locktime"),
        ("OP_CHECKSEQUENCEVERIFY of a time against a depth", push(le(1 << 22 | 1, 3)), 5, 2, "unsatisfied-locktime"),
        ("OP_CHECKSEQUENCEVERIFY of a negative number", b"\x4f", 5, 2, "negative-locktime"),
        ("OP_CHECKSEQUENCEVERIFY with the disable flag of the operand", push(le(1 << 31, 5)), 5, 1, None),
    ):
        c.add(group, name, c.tx(c.spend(leaf(n, b"\xb2"), sequence=sequence), version=version), error)


def ripemd(data):
    return hashlib.new("ripemd160", data).digest()


HASHED = [(0xA6, ripemd(b"waystone")), (0xA7, hashlib.sha1(b"waystone").digest()), (0xA8, sha(b"waystone")),
          (0xA9, ripemd(sha(b"waystone"))), (0xAA, sha(sha(b"waystone")))]


def wallet_cases(c):
    """The form of the DFX wallet: every input `[signature, script, c2]` with key type 0x43 and SIGHASH_ALL."""
    a, b = (c.leaf(push(key.public) + CHECKSIG) for key in (c.key(0x43), c.key(0x43, "b")))
    tx = c.tx(c.spend(a, [b""]), c.spend(b, [b""]), outputs=[(50_000, SINK), (140_000, spk(a.root))])
    signatures = [join(c.sign(tx, index, leaf, c.key(0x43, label))) for index, leaf, label in ((0, a, "a"), (1, b, "b"))]
    for index in (0, 1):
        tx.inputs[index].witness[0] = signatures[index]
    for index in (0, 1):
        c.add("wallet", f"input {index} of a payment with change", tx, None, index)
    # Input 1 stays valid: a node names whichever failing input it checks first.
    tx.inputs[0].witness[0] = signatures[1]
    c.add("wallet", "input 0 with the signature of input 1", tx, "invalid-signature")


GROUPS = (key_type_cases, unknown_key_type_cases, hash_type_cases, hybrid_cases, merkle_path_cases, annex_cases, output_cases,
          budget_cases, signature_opcode_cases, large_element_cases, script_cases, wallet_cases)


def funding_transaction(coins):
    """The coinbase of block 1 with one output per spent script."""
    out = le(2, 4) + b"\x01" + bytes(32) + b"\xff" * 4 + var(b"\x51\x00") + b"\xff" * 4
    return out + size(len(coins)) + b"".join(output((AMOUNT, script)) for script in coins) + bytes(4)


def references(bips_directory, secp521r1_directory):
    return {
        "bip340": load("bip340", os.path.join(bips_directory, "bip-0340", "reference.py")),
        "secp521r1": load("secp521r1", os.path.join(secp521r1_directory, "reference.py")),
        "shrincs": load("shrincs", os.path.join(bips_directory, "bip-0363", "impl", "shrincs.py")),
    }


def regtest(bips):
    """The synthetic spend of `waystoneRegtestSpend`: a coin on no chain, two leaves, an OP_RETURN marker."""
    key = Key(bips, 0x01, "regtest")
    checksig = push(key.public) + CHECKSIG
    root, leaves = tree((Leaf(checksig), Leaf(bytes.fromhex("029000b275") + checksig)))
    marker = b"dfx-waystone-regtest-experiment"
    funding = sha(b"dfx.swiss/waystone-regtest/synthetic-prevout/v1" + root)
    tx = Tx(funding, [Input(Coin(0, spk(root)))], [(99_000, spk(root)), (0, b"\x6a" + push(marker))])
    text = message(tx, 0, leaves[0], key)
    print(json.dumps({
        "description": "Known-answer vector of the Waystone regtest experiment, generated by scripts/kat/wayscript.py, "
                       "independent of the TypeScript code. Do not edit by hand. The key is public and holds nothing.",
        "secretKey": key.secret[0x01].hex(), "publicKey": key.public.hex(),
        "leaves": [{"leafVersion": leaf.version, "script": leaf.script.hex(), "leafHash": leaf.hash.hex(),
                    "controlBlock": leaf.control().hex()} for leaf in leaves],
        "merkleRoot": root.hex(), "scriptPubKey": spk(root).hex(), "address": address(root), "unsignedTx": tx.raw().hex(),
        "sigMsg": text.hex(), "sigHash": tagged("TapSighash", text).hex(),
        "signatureAuxZero": join(key.components(tagged("TapSighash", text))).hex(),
    }, indent=2))


def generate(bips):
    coins = {}
    dry = Cases(bips, None, coins)
    for group in GROUPS:
        group(dry)
    funding = funding_transaction(coins)
    c = Cases(bips, sha(sha(funding)), coins)
    for group in GROUPS:
        group(c)
    names = [(case["group"], case["name"]) for case in c.cases]
    doubles = {name for name in names if names.count(name) > 1}
    assert not doubles, doubles
    head = {
        "description": "Known-answer vectors of the Waystone drafts, generated by packages/waystone/scripts/kat/wayscript.py "
                       "(format: packages/waystone/README.md). Do not edit by hand. The keys are public; the coins do not exist.",
        "funding": {"height": 1, "tx": funding.hex()},
    }
    line = lambda entry: json.dumps(entry, separators=(",", ":"))
    print("{")
    for key, value in head.items():
        print(f'"{key}":{line(value)},')
    for key, rows, end in (("signing", c.signing, ","), ("cases", c.cases, "")):
        print(f'"{key}":[\n' + ",\n".join(map(line, rows)) + "\n]" + end)
    print("}")


# ---- The second implementation ----

def judge(kat, reference):
    sys.path.insert(0, reference)
    import wayscript as W
    with open(kat, encoding="utf-8") as handle:
        cases = json.load(handle)["cases"]

    def parse(raw):
        at = 0

        def take(n):
            nonlocal at
            at += n
            return raw[at - n:at]

        def number(n):
            return int.from_bytes(take(n), "little")

        def count():
            first = number(1)
            return first if first < 0xFD else number({0xFD: 2, 0xFE: 4}[first])
        version = number(4)
        segwit = raw[4] == 0
        if segwit:
            take(2)
        inputs = [W.TxIn(take(32), number(4), script_sig=take(count()), sequence=number(4)) for _ in range(count())]
        outputs = [W.TxOut(number(8), take(count())) for _ in range(count())]
        for entry in inputs if segwit else []:
            entry.witness = [take(count()) for _ in range(count())]
        tx = W.Tx(inputs, outputs, version, number(4))
        assert at == len(raw) and tx.ser() == raw
        return tx

    differences, agreed, skipped = 0, 0, []
    for case in cases:
        if case["group"] == "bip141":
            skipped.append(case["name"])
            continue
        prevouts = [W.TxOut(entry["amountSats"], bytes.fromhex(entry["scriptPubKey"])) for entry in case["prevouts"]]
        try:
            verdict = W.judge(parse(bytes.fromhex(case["tx"])), case["inputIndex"], prevouts)
        except NotImplementedError as missing:
            skipped.append(f'{case["name"]} ({missing} is not implemented there)')
            continue
        if (verdict == "valid") == case["valid"]:
            agreed += 1
        else:
            differences += 1
            print(f'DIFFERENT {case["group"]}: {case["name"]}: stated {case.get("error", "valid")}, judged {verdict}')
    print(f"{agreed} agree, {differences} differ, {len(skipped)} not judged")
    for name in skipped:
        print(f"not judged: {name}")
    return differences


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "generate":
        generate(references(sys.argv[2], sys.argv[3]))
    elif len(sys.argv) == 4 and sys.argv[1] == "regtest":
        regtest(references(sys.argv[2], sys.argv[3]))
    elif len(sys.argv) == 4 and sys.argv[1] == "judge":
        sys.exit(1 if judge(sys.argv[2], sys.argv[3]) else 0)
    else:
        sys.exit(__doc__)
