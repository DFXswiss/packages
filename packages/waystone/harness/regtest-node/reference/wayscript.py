"""Independent implementation of the Waystone drafts, written from their texts (see ../../sources.json).

It shares no code with the node patch or with @dfx.swiss/waystone. The curve and the hash-based scheme come from the
drafts' own reference code (drafts/reference.py, drafts/shrincs.py). It builds and judges the cases of the scenario.

NOT FOR PRODUCTION: slow, not constant time, no state management. Every key it handles is a published test key.
"""

import hashlib
import os
import sys

sys.path.insert(1, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'drafts'))
import reference as p521  # noqa: E402  Schnorr signatures for secp521r1
import shrincs  # noqa: E402  BIP 363

tagged_hash = p521.tagged_hash
SHRINCS_CTX = b'bitcoin0'
LEAF_WAYSCRIPT = 0xc2
MAX_ELEMENT = 520
MAX_INITIAL_ELEMENT = 6000


def sha256(b):
    return hashlib.sha256(b).digest()


def sha256d(b):
    return sha256(sha256(b))


# ---- Serialization ----

def compact_size(n):
    if n < 253:
        return bytes([n])
    if n < 2**16:
        return b'\xfd' + n.to_bytes(2, 'little')
    return b'\xfe' + n.to_bytes(4, 'little')


def ser_string(b):
    return compact_size(len(b)) + b


def le(n, size):
    return n.to_bytes(size, 'little')


class TxIn:
    def __init__(self, txid, vout, sequence=0xfffffffd, script_sig=b'', witness=()):
        self.txid, self.vout, self.sequence, self.script_sig = txid, vout, sequence, script_sig
        self.witness = list(witness)

    def outpoint(self):
        return self.txid + le(self.vout, 4)


class TxOut:
    def __init__(self, value, script):
        self.value, self.script = value, script

    def ser(self):
        return le(self.value, 8) + ser_string(self.script)


class Tx:
    def __init__(self, vin, vout, version=2, locktime=0):
        self.vin, self.vout, self.version, self.locktime = vin, vout, version, locktime

    def ser(self, witness=True):
        witness = witness and any(i.witness for i in self.vin)
        out = le(self.version, 4) + (b'\x00\x01' if witness else b'') + compact_size(len(self.vin))
        for i in self.vin:
            out += i.outpoint() + ser_string(i.script_sig) + le(i.sequence, 4)
        out += compact_size(len(self.vout)) + b''.join(o.ser() for o in self.vout)
        if witness:
            out += b''.join(ser_witness(i.witness) for i in self.vin)
        return out + le(self.locktime, 4)

    def txid(self):
        return sha256d(self.ser(False))


def ser_witness(witness):
    return compact_size(len(witness)) + b''.join(ser_string(e) for e in witness)


# ---- secp256k1, BIP 340 ----

K1_P = 2**256 - 2**32 - 977
K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
K1_G = (0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798,
        0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8)


def k1_add(a, b):
    if a is None:
        return b
    if b is None:
        return a
    if a[0] == b[0] and a[1] != b[1]:
        return None
    if a == b:
        lam = 3 * a[0] * a[0] * pow(2 * a[1], -1, K1_P) % K1_P
    else:
        lam = (b[1] - a[1]) * pow(b[0] - a[0], -1, K1_P) % K1_P
    x = (lam * lam - a[0] - b[0]) % K1_P
    return x, (lam * (a[0] - x) - a[1]) % K1_P


def k1_mul(point, k):
    out = None
    while k:
        if k & 1:
            out = k1_add(out, point)
        point = k1_add(point, point)
        k >>= 1
    return out


def k1_lift_x(x):
    if x >= K1_P:
        return None
    c = (pow(x, 3, K1_P) + 7) % K1_P
    y = pow(c, (K1_P + 1) // 4, K1_P)
    if y * y % K1_P != c:
        return None
    return x, y if y % 2 == 0 else K1_P - y


def k1_pubkey(sk):
    return k1_mul(K1_G, int.from_bytes(sk, 'big'))[0].to_bytes(32, 'big')


def k1_sign(m, sk, aux=bytes(32)):
    d = int.from_bytes(sk, 'big')
    P = k1_mul(K1_G, d)
    d = d if P[1] % 2 == 0 else K1_N - d
    px = P[0].to_bytes(32, 'big')
    t = p521.xor_bytes(d.to_bytes(32, 'big'), tagged_hash('BIP0340/aux', aux))
    k = int.from_bytes(tagged_hash('BIP0340/nonce', t + px + m), 'big') % K1_N
    R = k1_mul(K1_G, k)
    k = k if R[1] % 2 == 0 else K1_N - k
    rx = R[0].to_bytes(32, 'big')
    e = int.from_bytes(tagged_hash('BIP0340/challenge', rx + px + m), 'big') % K1_N
    return rx + ((k + e * d) % K1_N).to_bytes(32, 'big')


def k1_verify(m, pk, sig):
    P = k1_lift_x(int.from_bytes(pk, 'big'))
    r, s = int.from_bytes(sig[:32], 'big'), int.from_bytes(sig[32:], 'big')
    if P is None or r >= K1_P or s >= K1_N:
        return False
    e = int.from_bytes(tagged_hash('BIP0340/challenge', sig[:32] + pk + m), 'big') % K1_N
    R = k1_add(k1_mul(K1_G, s), k1_mul(P, K1_N - e))
    return R is not None and R[1] % 2 == 0 and R[0] == r


# ---- Key types ----

# bit: (name, key size, signature size or None for variable)
COMPONENTS = ((0x01, 'secp256k1', 32, 64), (0x02, 'secp521r1', 66, 131), (0x40, 'shrincs', 48, None))
FIXED_COST = {0x01: 50, 0x02: 131}


def components_of(t):
    """The components of key type t in component order, or None for an unknown key type."""
    if t == 0 or t & ~0x43:
        return None
    return [c for c in COMPONENTS if t & c[0]]


def component_verify(bit, m, pk, sig):
    if bit == 0x01:
        return k1_verify(m, pk, sig)
    if bit == 0x02:
        return p521.schnorr_verify(m, pk, sig)
    return shrincs.shrincs_verify(m, sig, SHRINCS_CTX, pk)


def combine(m, sig):
    return tagged_hash('TapCombine', m + sig)


# ---- P2MR ----

def tapleaf(version, script):
    return tagged_hash('TapLeaf', bytes([version]) + ser_string(script))


def tapbranch(a, b):
    return tagged_hash('TapBranch', a + b if a < b else b + a)


def tree_helper(tree):
    """([((version, script), path)], root) of a (version, script) leaf or a [left, right] list."""
    if isinstance(tree, tuple):
        return [(tree, b'')], tapleaf(*tree)
    left, lh = tree_helper(tree[0])
    right, rh = tree_helper(tree[1])
    return [(leaf, c + rh) for leaf, c in left] + [(leaf, c + lh) for leaf, c in right], tapbranch(lh, rh)


def is_p2mr(spk):
    return len(spk) == 34 and spk[:2] == b'\x52\x20'


def annex_of(spk, witness):
    if is_p2mr(spk) and len(witness) >= 2 and witness[-1][:1] == b'\x50':
        return witness[-1]
    return None


# ---- Signature message ----

def signature_message(tx, index, prevouts, hash_type, pubkey, leaf_hash, merkle_path, codesep=0xffffffff, deviate=()):
    """The 32-byte message m. `deviate` names deliberate errors, for signatures that must not verify."""
    acp, kind = hash_type & 0x80, hash_type & 3
    annex = annex_of(prevouts[index].script, tx.vin[index].witness)
    msg = bytes([hash_type]) + le(tx.version, 4) + le(tx.locktime, 4)
    if not acp:
        msg += sha256(b''.join(i.outpoint() for i in tx.vin))
        msg += sha256(b''.join(le(o.value, 8) for o in prevouts))
        msg += sha256(b''.join(ser_string(o.script) for o in prevouts))
        msg += sha256(b''.join(le(i.sequence, 4) for i in tx.vin))
        if 'no-sha-annexes' not in deviate:
            msg += sha256(b''.join(ser_string(annex_of(o.script, i.witness) or b'') for i, o in zip(tx.vin, prevouts)))
    if kind not in (2, 3):
        msg += sha256(b''.join(o.ser() for o in tx.vout))
    msg += bytes([2 + (annex is not None)])
    if acp:
        i = tx.vin[index]
        msg += i.outpoint() + le(prevouts[index].value, 8) + ser_string(prevouts[index].script) + le(i.sequence, 4)
        if annex is not None:
            msg += sha256(ser_string(annex))
    else:
        msg += le(index, 4)
        if 'no-sha-annexes' in deviate and annex is not None:
            msg += sha256(ser_string(annex))
    if kind == 3 and index < len(tx.vout):
        msg += sha256(tx.vout[index].ser())
    msg += leaf_hash if 'tapleaf-hash' in deviate else tagged_hash('TapLeafPath', leaf_hash + merkle_path)
    if 'key-version' in deviate:
        msg += b'\x00'
    elif 'key-type-only' in deviate:
        msg += pubkey[:1]
    elif 'length-prefix' in deviate:
        msg += ser_string(pubkey)
    else:
        msg += pubkey
    msg += le(codesep, 4)
    return tagged_hash('TapSighash', (b'\x00' if 'epoch-0' in deviate else b'\x01') + msg)


BIP342_MESSAGE = ('epoch-0', 'no-sha-annexes', 'tapleaf-hash', 'key-version')


# ---- Script interpreter (BIP 342 from opcode decoding, with the changes of Wayscript) ----

class Fail(Exception):
    """Script failure; the argument is the reason."""


OP = dict(
    PUSHDATA1=0x4c, PUSHDATA2=0x4d, PUSHDATA4=0x4e, NEGATE1=0x4f, RESERVED=0x50, NOP=0x61, IF=0x63, NOTIF=0x64, ELSE=0x67,
    ENDIF=0x68, VERIFY=0x69, RETURN=0x6a, TOALTSTACK=0x6b, FROMALTSTACK=0x6c, DROP2=0x6d, DUP2=0x6e, DUP3=0x6f, OVER2=0x70,
    ROT2=0x71, SWAP2=0x72, IFDUP=0x73, DEPTH=0x74, DROP=0x75, DUP=0x76, NIP=0x77, OVER=0x78, PICK=0x79, ROLL=0x7a, ROT=0x7b,
    SWAP=0x7c, TUCK=0x7d, CAT=0x7e, SIZE=0x82, EQUAL=0x87, EQUALVERIFY=0x88, ADD1=0x8b, SUB1=0x8c, NEGATE=0x8f, ABS=0x90,
    NOT=0x91, NOTEQUAL0=0x92, ADD=0x93, SUB=0x94, BOOLAND=0x9a, BOOLOR=0x9b, NUMEQUAL=0x9c, NUMEQUALVERIFY=0x9d,
    NUMNOTEQUAL=0x9e, LESSTHAN=0x9f, GREATERTHAN=0xa0, LESSTHANOREQUAL=0xa1, GREATERTHANOREQUAL=0xa2, MIN=0xa3, MAX=0xa4,
    WITHIN=0xa5, RIPEMD160=0xa6, SHA1=0xa7, SHA256=0xa8, HASH160=0xa9, HASH256=0xaa, CODESEPARATOR=0xab, CHECKSIG=0xac,
    CHECKSIGVERIFY=0xad, CHECKMULTISIG=0xae, CHECKMULTISIGVERIFY=0xaf, NOP1=0xb0, CHECKLOCKTIMEVERIFY=0xb1,
    CHECKSEQUENCEVERIFY=0xb2, CHECKSIGADD=0xba)
NAME = {v: k for k, v in OP.items()}


def is_op_success(op):
    return op in (80, 98) or 126 <= op <= 129 or 131 <= op <= 134 or 137 <= op <= 138 or 141 <= op <= 142 or \
        149 <= op <= 153 or 187 <= op <= 254


def decode(script):
    """[(opcode, pushed data or None)]; an OP_SUCCESSx ends it with ('success', None)."""
    ops, i = [], 0
    while i < len(script):
        op = script[i]
        i += 1
        if op <= 0x4e:
            if op < 0x4c:
                size = op
            else:
                width = 1 << (op - 0x4c)
                if i + width > len(script):
                    return ops, 'bad_opcode'
                size = int.from_bytes(script[i:i + width], 'little')
                i += width
            if i + size > len(script):
                return ops, 'bad_opcode'
            ops.append((op, script[i:i + size]))
            i += size
        else:
            if is_op_success(op):
                return ops, 'success'
            ops.append((op, None))
    return ops, None


def num(b, size=4):
    if len(b) > size:
        raise Fail('scriptnum')
    if not b:
        return 0
    n = int.from_bytes(b, 'little')
    top = 1 << (8 * len(b) - 1)
    return -(n - top) if n & top else n


def enc(n):
    if n == 0:
        return b''
    a = abs(n)
    out = a.to_bytes((a.bit_length() + 7) // 8, 'little')
    if out[-1] & 0x80:
        out += b'\x00'
    return out[:-1] + bytes([out[-1] | 0x80]) if n < 0 else out


def truth(b):
    return any(b[:-1]) or (len(b) > 0 and b[-1] not in (0, 0x80))


BOOL = {True: b'\x01', False: b''}
UNARY = {'ADD1': lambda a: a + 1, 'SUB1': lambda a: a - 1, 'NEGATE': lambda a: -a, 'ABS': abs, 'NOT': lambda a: int(a == 0),
         'NOTEQUAL0': lambda a: int(a != 0)}
BINARY = {'ADD': lambda a, b: a + b, 'SUB': lambda a, b: a - b, 'BOOLAND': lambda a, b: int(a != 0 and b != 0),
          'BOOLOR': lambda a, b: int(a != 0 or b != 0), 'NUMEQUAL': lambda a, b: int(a == b),
          'NUMEQUALVERIFY': lambda a, b: int(a == b), 'NUMNOTEQUAL': lambda a, b: int(a != b),
          'LESSTHAN': lambda a, b: int(a < b), 'GREATERTHAN': lambda a, b: int(a > b),
          'LESSTHANOREQUAL': lambda a, b: int(a <= b), 'GREATERTHANOREQUAL': lambda a, b: int(a >= b), 'MIN': min, 'MAX': max}
HASHES = {'SHA1': lambda b: hashlib.sha1(b).digest(), 'SHA256': sha256, 'HASH256': sha256d}
# Stack positions (1 = top) an opcode reads or copies, from the table of the draft; opcodes that only move are absent.
READS = {'TUCK': (1,), 'OVER': (2,), 'OVER2': (3, 4), 'PICK': (1,), 'ROLL': (1,), 'IF': (1,), 'NOTIF': (1,), 'VERIFY': (1,),
         'IFDUP': (1,), 'DUP': (1,), 'DUP2': (1, 2), 'DUP3': (1, 2, 3), 'EQUAL': (1, 2), 'EQUALVERIFY': (1, 2),
         'WITHIN': (1, 2, 3), 'CHECKLOCKTIMEVERIFY': (1,), 'CHECKSEQUENCEVERIFY': (1,), 'RIPEMD160': (1,), 'HASH160': (1,),
         **{k: (1,) for k in UNARY}, **{k: (1, 2) for k in BINARY}, **{k: (1,) for k in HASHES}}
MINIMUM = {'DROP2': 2, 'NIP': 2, 'SWAP': 2, 'SWAP2': 4, 'ROT': 3, 'ROT2': 6, 'TOALTSTACK': 1, 'DROP': 1, 'SIZE': 1, 'TUCK': 2,
           'OVER': 2, 'OVER2': 4, 'PICK': 2, 'ROLL': 2, 'CHECKSIG': 2, 'CHECKSIGVERIFY': 2, 'CHECKSIGADD': 3}


class Context:
    def __init__(self, tx, index, prevouts, leaf_hash, merkle_path):
        self.tx, self.index, self.prevouts, self.leaf_hash, self.merkle_path = tx, index, prevouts, leaf_hash, merkle_path
        self.budget = len(ser_witness(tx.vin[index].witness))
        self.codesep = 0xffffffff


def check_signature(ctx, pubkey, sig):
    """Steps 1 to 4 of the signature opcodes; True for a successful check."""
    if not pubkey:
        raise Fail('pubkey_empty')
    t, key_data = pubkey[0], pubkey[1:]
    comps = components_of(t)
    if not sig:
        return False
    if comps is None:
        return True
    fixed = sum(c[3] or 0 for c in comps)
    cost = sum(FIXED_COST.get(c[0], 0) for c in comps)
    if t & 0x40:
        cost += len(sig) - 1 - fixed
    ctx.budget -= cost
    if ctx.budget < 0:
        raise Fail('budget')
    if len(key_data) != sum(c[2] for c in comps):
        raise Fail('key_data_size')
    hash_type, body = sig[-1], sig[:-1]
    if hash_type not in (1, 2, 3, 0x81, 0x82, 0x83) or (hash_type & 3 == 3 and ctx.index >= len(ctx.tx.vout)):
        raise Fail('hash_type')
    m = signature_message(ctx.tx, ctx.index, ctx.prevouts, hash_type, pubkey, ctx.leaf_hash, ctx.merkle_path, ctx.codesep)
    if len(body) < fixed or (not t & 0x40 and len(body) > fixed):
        raise Fail('sig_size')
    for bit, name, key_size, sig_size in comps:
        pk, key_data = key_data[:key_size], key_data[key_size:]
        part, body = (body, b'') if sig_size is None else (body[:sig_size], body[sig_size:])
        if not component_verify(bit, m, pk, part):
            raise Fail('sig_' + name)
        m = combine(m, part)
    return True


def execute(ctx, script, stack):
    ops, end = decode(script)
    if end == 'success':
        return
    if end:
        raise Fail(end)
    if len(stack) > 1000:
        raise Fail('stack_size')
    if any(len(e) > MAX_INITIAL_ELEMENT for e in stack):
        raise Fail('push_size')
    alt, conds = [], []

    def need(n):
        if len(stack) < n:
            raise Fail('stack_op')

    for position, (op, data) in enumerate(ops):
        running = all(conds)
        if data is not None:
            if len(data) > MAX_ELEMENT:
                raise Fail('push_size')
            if running:
                stack.append(data)
            if len(stack) + len(alt) > 1000:
                raise Fail('stack_size')
            continue
        if op == 0x4f or 0x51 <= op <= 0x60:
            if running:
                stack.append(enc(op - 0x50))
            if len(stack) + len(alt) > 1000:
                raise Fail('stack_size')
            continue
        name = NAME.get(op, 'NOP' if 0xb3 <= op <= 0xb9 else None)
        if not 0x63 <= op <= 0x68 and not running:  # OP_IF to OP_ENDIF count in a skipped branch too
            continue
        if name in ('IF', 'NOTIF'):
            value = False
            if running:
                need(1)
                if len(stack[-1]) > MAX_ELEMENT:
                    raise Fail('large_element')
                top = stack.pop()
                if top not in (b'', b'\x01'):
                    raise Fail('minimalif')
                value = (top == b'\x01') == (name == 'IF')
            conds.append(value)
            continue
        if name == 'ELSE':
            if not conds:
                raise Fail('unbalanced')
            conds[-1] = not conds[-1]
            continue
        if name == 'ENDIF':
            if not conds:
                raise Fail('unbalanced')
            conds.pop()
            continue
        if name is None:
            raise Fail('bad_opcode')
        need(max(MINIMUM.get(name, 0), *READS.get(name, (0,)), 0))
        if any(len(stack[-i]) > MAX_ELEMENT for i in READS.get(name, ())):
            raise Fail('large_element')
        if name in ('NOP', 'NOP1'):
            pass
        elif name == 'VERIFY':
            if not truth(stack[-1]):
                raise Fail('verify')
            stack.pop()
        elif name == 'RETURN':
            raise Fail('op_return')
        elif name == 'TOALTSTACK':
            alt.append(stack.pop())
        elif name == 'FROMALTSTACK':
            if not alt:
                raise Fail('altstack_op')
            stack.append(alt.pop())
        elif name == 'DROP2':
            del stack[-2:]
        elif name == 'DUP2':
            stack += stack[-2:]
        elif name == 'DUP3':
            stack += stack[-3:]
        elif name == 'OVER2':
            stack += stack[-4:-2]
        elif name == 'ROT2':
            stack[-6:] = stack[-4:] + stack[-6:-4]
        elif name == 'SWAP2':
            stack[-4:] = stack[-2:] + stack[-4:-2]
        elif name == 'IFDUP':
            if truth(stack[-1]):
                stack.append(stack[-1])
        elif name == 'DEPTH':
            stack.append(enc(len(stack)))
        elif name == 'DROP':
            stack.pop()
        elif name == 'DUP':
            stack.append(stack[-1])
        elif name == 'NIP':
            del stack[-2]
        elif name == 'OVER':
            stack.append(stack[-2])
        elif name in ('PICK', 'ROLL'):
            n = num(stack.pop())
            if n < 0 or n >= len(stack):
                raise Fail('stack_op')
            if name == 'PICK':
                if len(stack[-1 - n]) > MAX_ELEMENT:
                    raise Fail('large_element')
                stack.append(stack[-1 - n])
            else:
                stack.append(stack.pop(-1 - n))
        elif name == 'ROT':
            stack[-3:] = stack[-2:] + stack[-3:-2]
        elif name == 'SWAP':
            stack[-2:] = [stack[-1], stack[-2]]
        elif name == 'TUCK':
            stack.insert(-2, stack[-1])
        elif name == 'SIZE':
            stack.append(enc(len(stack[-1])))
        elif name in ('EQUAL', 'EQUALVERIFY'):
            equal = stack.pop() == stack.pop()
            if name == 'EQUAL':
                stack.append(BOOL[equal])
            elif not equal:
                raise Fail('equalverify')
        elif name in UNARY:
            stack.append(enc(int(UNARY[name](num(stack.pop())))))
        elif name in BINARY:
            b, a = stack.pop(), stack.pop()
            result = BINARY[name](num(a), num(b))
            if name == 'NUMEQUALVERIFY':
                if not result:
                    raise Fail('numequalverify')
            else:
                stack.append(enc(result))
        elif name == 'WITHIN':
            hi, lo, value = num(stack[-1]), num(stack[-2]), num(stack[-3])
            stack[-3:] = [BOOL[lo <= value < hi]]
        elif name in HASHES:
            stack.append(HASHES[name](stack.pop()))
        elif name == 'CODESEPARATOR':
            ctx.codesep = position
        elif name in ('CHECKSIG', 'CHECKSIGVERIFY'):
            pubkey, sig = stack.pop(), stack.pop()
            ok = check_signature(ctx, pubkey, sig)
            if name == 'CHECKSIG':
                stack.append(BOOL[ok])
            elif not ok:
                raise Fail('checksigverify')
        elif name == 'CHECKSIGADD':
            pubkey, count, sig = stack.pop(), num(stack.pop()), stack.pop()
            stack.append(enc(count + check_signature(ctx, pubkey, sig)))
        elif name in ('CHECKMULTISIG', 'CHECKMULTISIGVERIFY'):
            raise Fail('checkmultisig')
        elif name == 'CHECKLOCKTIMEVERIFY':
            n = num(stack[-1], 5)
            if n < 0:
                raise Fail('negative_locktime')
            t = ctx.tx.locktime
            if (n < 500000000) != (t < 500000000) or n > t or ctx.tx.vin[ctx.index].sequence == 0xffffffff:
                raise Fail('locktime')
        else:
            raise NotImplementedError(name)
        if len(stack) + len(alt) > 1000:
            raise Fail('stack_size')
    if conds:
        raise Fail('unbalanced')
    if len(stack) != 1:
        raise Fail('cleanstack')
    if not truth(stack[0]):
        raise Fail('eval_false')


def judge(tx, index, prevouts):
    """'valid', or the reason why input `index`, which spends a P2MR output, is invalid."""
    stack = list(tx.vin[index].witness)
    program = prevouts[index].script[2:]
    assert is_p2mr(prevouts[index].script)
    try:
        if annex_of(prevouts[index].script, stack) is not None:
            stack.pop()
        if not stack:
            raise Fail('witness_empty')
        if len(stack) < 2:
            raise Fail('program_mismatch')
        control, script = stack.pop(), stack.pop()
        if len(control) % 32 != 1 or len(control) > 1 + 32 * 128:
            raise Fail('control_size')
        k = leaf_hash = tapleaf(control[0], script)
        for j in range(1, len(control), 32):
            k = tapbranch(k, control[j:j + 32])
        if k != program:
            raise Fail('program_mismatch')
        if control[0] == LEAF_WAYSCRIPT:
            execute(Context(tx, index, prevouts, leaf_hash, control[1:]), script, stack)
        return 'valid'
    except Fail as failure:
        return failure.args[0]
