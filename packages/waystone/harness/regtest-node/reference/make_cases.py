"""Writes ../../fixtures/wayscript-cases.json and ../../fixtures/spends.json, or checks them with --check.

Every case is one transaction, what the drafts say about it, and why. The expectation is written down by hand next to the
case; wayscript.py, an implementation of its own, must reach the same verdict here, and the node in ../scenario.mjs.
Everything is deterministic: keys come from public labels, and all coins are outputs of one fixed coinbase of block 1.

NOT FOR PRODUCTION. These are published test keys, and the drafts are not active on any Bitcoin network.
"""

import hashlib
import json
import os
import sys

import wayscript as w
from wayscript import OP, Tx, TxIn, TxOut, compact_size, le, sha256, shrincs, p521

FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'fixtures')
COIN_VALUE = 100_000
FEE = 1_000
C2 = b'\xc2'
ALL, NONE, SINGLE, ACP = 1, 2, 3, 0x80
P2A = bytes.fromhex('51024e73')

# What the node answers for each reason of wayscript.py.
NODE_ERRORS = {
    'witness_empty': 'Witness program was passed an empty witness',
    'program_mismatch': 'Witness program hash mismatch',
    'control_size': 'Invalid Taproot control block size',
    'pubkey_empty': 'Empty public key in tapscript',
    'budget': 'Too much signature validation relative to witness weight',
    'key_data_size': 'Wayscript public key has a wrong length for its key type',
    'hash_type': 'Invalid Wayscript signature hash type',
    'sig_size': 'Wayscript signature has a wrong length for its key type',
    'sig_secp256k1': 'Invalid secp256k1 component signature',
    'sig_secp521r1': 'Invalid secp521r1 component signature',
    'sig_shrincs': 'Invalid SHRINCS component signature',
    'large_element': 'Opcode reads or copies an element larger than 520 bytes in Wayscript',
    'push_size': 'Push value size limit exceeded',
    'stack_size': 'Stack size limit exceeded',
    'bad_opcode': 'Opcode missing or not understood',
    'minimalif': 'OP_IF/NOTIF argument must be minimal in tapscript',
    'checkmultisig': 'OP_CHECKMULTISIG(VERIFY) is not available in tapscript',
    'checksigverify': 'Script failed an OP_CHECKSIGVERIFY operation',
    'scriptnum': 'Script number overflowed or is non-minimally encoded',
    'cleanstack': 'Stack size must be exactly one after execution',
    'eval_false': 'Script evaluated without error but finished with a false/empty top stack element',
    'op_return': 'OP_RETURN was encountered',
}


def label(text, size=32):
    return b''.join(sha256(b'waystone regtest test key/%d/' % i + text.encode()) for i in range((size + 31) // 32))[:size]


def script(*items):
    """A script of opcode names, opcode numbers and pushed byte strings."""
    out = b''
    for item in items:
        if isinstance(item, str):
            out += bytes([OP[item]])
        elif isinstance(item, int):
            out += bytes([item])
        elif len(item) <= 75:
            out += bytes([len(item)]) + item
        elif len(item) <= 255:
            out += b'\x4c' + bytes([len(item)]) + item
        else:
            out += b'\x4d' + le(len(item), 2) + item
    return out


ONE = 0x51


class Key:
    """A key of key type `t`. Cases name SHRINCS counters more than once, which no signer with a real key may ever do."""

    cache = {}

    def __init__(self, t, name='a', structure=(0, 255), first=None):
        self.t, self.counter = t, 0
        self.k1 = first.k1 if first else label('secp256k1/' + name)
        self.p5 = p521.scalar_to_bytes(int.from_bytes(label('secp521r1/' + name, 66), 'big') % 2**520)
        public = {}
        if t & 1:
            public[1] = w.k1_pubkey(self.k1)
        if t & 2:
            public[2] = p521.schnorr_pubkey_gen(self.p5)
        if t & 0x40:
            at = ('shrincs', name, structure)
            if at not in Key.cache:
                Key.cache[at] = shrincs.shrincs_keygen(label('shrincs/' + name, 48), bytes(structure))
            self.sh, public[0x40] = Key.cache[at]
        self.parts = [public[bit] for bit in sorted(public)]
        self.pub = bytes([t]) + b''.join(self.parts)

    def component(self, bit, m, stateless=False, counter=None, ctx=w.SHRINCS_CTX):
        if bit == 1:
            return w.k1_sign(m, self.k1)
        if bit == 2:
            return p521.schnorr_sign(m, self.p5, bytes(32))
        if stateless:
            counter = None
        elif counter is None:
            counter, self.counter = self.counter, self.counter + 1
        return shrincs.shrincs_sign(m, ctx, self.sh, counter, None)

    def sign(self, m, chain=True, swap_combine=False, last=None, **how):
        """The component signatures in order. `last` replaces the message of the last component by that of an earlier one."""
        out, messages = [], [m]
        bits = [c[0] for c in w.components_of(self.t)]
        for bit in bits:
            m = messages[last] if last is not None and bit == bits[-1] else messages[-1]
            out.append(self.component(bit, m, **how))
            if not chain:
                messages.append(messages[0])
            elif swap_combine:
                messages.append(w.tagged_hash('TapCombine', out[-1] + m))
            else:
                messages.append(w.combine(m, out[-1]))
        return out


class Tree:
    """A P2MR output of a script tree; leaf(i) is (script, control block)."""

    def __init__(self, tree):
        self.leaves, root = w.tree_helper(tree)
        self.spk = b'\x52\x20' + root

    def leaf(self, i=0):
        (version, code), path = self.leaves[i]
        return code, bytes([version]) + path


def single(code, version=0xc2):
    return Tree((version, code))


class Coin:
    def __init__(self, spk, value=COIN_VALUE):
        self.spk, self.value, self.vout = spk, value, None


coins, cases = [], []
funding = {}


def coin(spk, value=COIN_VALUE):
    c = Coin(spk, value)
    c.vout = len(coins)
    coins.append(c)
    return c


def case(id, group, rule, expect, build, node=None):
    """`build` runs after the funding transaction is fixed and returns (tx, coins spent, index of the input that decides)."""
    cases.append(dict(id=id, group=group, rule=rule, expect=expect, build=build, node=node))


def new_tx(spent, outputs=None, **how):
    total = sum(c.value for c in spent)
    if outputs is None:
        outputs = [TxOut(total - FEE, b'\x51\x20' + label('output'))]
    return Tx([TxIn(funding['txid'], c.vout) for c in spent], outputs, **how)


def prevouts_of(spent):
    return [TxOut(c.value, c.spk) for c in spent]


def message(tx, i, spent, key, hash_type, codesep=0xffffffff, deviate=(), leaf=None):
    """m for input i, whose witness already holds script, control block and any annex."""
    stack = tx.vin[i].witness
    if w.annex_of(spent[i].spk, stack) is not None:
        stack = stack[:-1]
    code, control = leaf or stack[-2:]
    return w.signature_message(tx, i, prevouts_of(spent), hash_type, key.pub, w.tapleaf(control[0], code), control[1:],
                               codesep, deviate)


def sign(tx, i, spent, key, hash_type=ALL, edit=None, codesep=0xffffffff, deviate=(), leaf=None, **how):
    body = key.sign(message(tx, i, spent, key, hash_type, codesep, deviate, leaf), **how)
    if edit:
        body = edit(body) or body
    return b''.join(body) + bytes([hash_type])


def checksig(key):
    return script(key.pub, 'CHECKSIG')


def signed(key, code=None, annex=None, hash_type=ALL, finish=None, outputs=None, **how):
    """A builder: one input, `key` signs, the script is `<key> OP_CHECKSIG`. `finish` changes the signed transaction."""
    tree = single(code or checksig(key))
    spent = [coin(tree.spk)]

    def build():
        tx = new_tx(spent, outputs)
        tx.vin[0].witness = [b'', *tree.leaf()] + ([annex] if annex is not None else [])
        tx.vin[0].witness[0] = sign(tx, 0, spent, key, hash_type, **how)
        if finish:
            finish(tx)
        return tx, spent, 0
    return build


def unsigned(tree, stack, leaf=0, annex=None, witness=None):
    """A builder: one input with a fixed initial stack, or a fixed whole witness."""
    spent = [coin(tree.spk)]

    def build():
        tx = new_tx(spent)
        tx.vin[0].witness = [*stack, *tree.leaf(leaf)] + ([annex] if annex is not None else []) if witness is None else witness
        return tx, spent, 0
    return build


def flip(b, at=-1, bit=1):
    b = bytearray(b)
    b[at] ^= bit
    return bytes(b)


def edit_part(i, change):
    def edit(parts):
        parts[i] = change(parts[i])
    return edit


NAMES = {0x01: 'secp256k1', 0x02: 'secp521r1', 0x03: 'secp256k1 + secp521r1', 0x40: 'SHRINCS', 0x41: 'secp256k1 + SHRINCS',
         0x42: 'secp521r1 + SHRINCS', 0x43: 'secp256k1 + secp521r1 + SHRINCS'}
REASON = {1: 'sig_secp256k1', 2: 'sig_secp521r1', 0x40: 'sig_shrincs'}
KEYS = {t: Key(t) for t in NAMES}
K1, P5, H3, SH, H41, H42, H43 = (KEYS[t] for t in (1, 2, 3, 0x40, 0x41, 0x42, 0x43))
STATEFUL = {'counter': 0}


def key_types():
    for t, name in NAMES.items():
        key = KEYS[t]
        case(f'type-{t:02x}', 'key types', f'key type 0x{t:02x} ({name}) with a valid signature', 'valid', signed(key))
        if t & 0x40:
            case(f'type-{t:02x}-stateless', 'key types', f'key type 0x{t:02x} ({name}) with a stateless SHRINCS signature',
                 'valid', signed(key, stateless=True))
        bits = [c[0] for c in w.components_of(t)]
        for i, bit in enumerate(bits):
            part = {1: 'secp256k1', 2: 'secp521r1', 0x40: 'SHRINCS'}[bit]
            case(f'type-{t:02x}-tampered-{part.lower()}', 'components',
                 f'key type 0x{t:02x}: one bit of the {part} signature changed', REASON[bit],
                 signed(key, edit=edit_part(i, flip)))
        if len(bits) > 1:
            for i, bit in enumerate(bits):
                # The component after a changed one signs the changed bytes, so exactly one component is wrong.
                other = Key(t, 'b')

                def replaced(key=key, other=other, i=i, bits=bits):
                    tree = single(checksig(key))
                    spent = [coin(tree.spk)]

                    def build():
                        tx = new_tx(spent)
                        tx.vin[0].witness = [b'', *tree.leaf()]
                        m, out = message(tx, 0, spent, key, ALL), []
                        for j, b in enumerate(bits):
                            out.append((other if i == j else key).component(b, m))
                            m = w.combine(m, out[-1])
                        tx.vin[0].witness[0] = b''.join(out) + b'\x01'
                        return tx, spent, 0
                    return build
                case(f'type-{t:02x}-foreign-{i + 1}', 'components',
                     f'key type 0x{t:02x}: component {i + 1} is by another key, the others are right', REASON[bit], replaced())
            case(f'type-{t:02x}-unchained', 'combining',
                 f'key type 0x{t:02x}: every component signs m itself, not the TapCombine hash', REASON[bits[1]],
                 signed(key, chain=False))
            case(f'type-{t:02x}-combine-swapped', 'combining',
                 f'key type 0x{t:02x}: the message of the next component is hash(sig || m), not hash(m || sig)', REASON[bits[1]],
                 signed(key, swap_combine=True))
    case('type-43-skipped-link', 'combining', 'key type 0x43: SHRINCS signs m2, not m3', 'sig_shrincs', signed(H43, last=1))
    swapped = Key(3)
    swapped.pub = b'\x03' + swapped.parts[1] + swapped.parts[0]
    case('order-key-parts', 'component order', 'key type 0x03 with the component keys in the other order', 'sig_secp256k1',
         signed(swapped))
    case('order-signature-parts', 'component order', 'key type 0x03 with the component signatures in the other order',
         'sig_secp256k1', signed(H3, edit=lambda s: s[::-1]))
    case('order-both-parts', 'component order', 'key type 0x03 with keys and signatures in the other order', 'sig_secp256k1',
         signed(swapped, edit=lambda s: s[::-1]))
    case('order-shrincs-first', 'component order', 'key type 0x43 with the SHRINCS signature first', 'sig_secp256k1',
         signed(H43, edit=lambda s: [s[2], s[0], s[1]]))
    case('order-combined-secp521r1-first', 'component order', 'key type 0x03 signed in the order secp521r1, secp256k1',
         'sig_secp256k1', _signed_backwards())


def _signed_backwards():
    tree = single(checksig(H3))
    spent = [coin(tree.spk)]

    def build():
        tx = new_tx(spent)
        tx.vin[0].witness = [b'', *tree.leaf()]
        m = message(tx, 0, spent, H3, ALL)
        second = H3.component(2, m)
        first = H3.component(1, w.combine(m, second))
        tx.vin[0].witness[0] = first + second + b'\x01'
        return tx, spent, 0
    return build


def out_spk(n):
    return b'\x51\x20' + label('output %d' % n)


def hash_types():
    names = {1: 'ALL', 2: 'NONE', 3: 'SINGLE'}
    two = lambda: [TxOut(50_000, out_spk(0)), TxOut(48_000, out_spk(1))]  # noqa: E731
    for base, name in names.items():
        for acp in (0, ACP):
            ht = base | acp
            text = f'SIGHASH_{name}' + ('|ANYONECANPAY' if acp else '')
            case(f'hash-type-{ht:02x}', 'hash types', f'0x{ht:02x} ({text})', 'valid', signed(H3, hash_type=ht))

            def output(n, value=1):
                def finish(tx):
                    tx.vout[n].value -= value
                return finish
            case(f'hash-type-{ht:02x}-same-output', 'hash types', f'{text}: the output with the index of the input changes',
                 'valid' if base == NONE else 'sig_secp256k1', signed(K1, hash_type=ht, outputs=two(), finish=output(0)))
            case(f'hash-type-{ht:02x}-other-output', 'hash types', f'{text}: another output changes',
                 'sig_secp256k1' if base == ALL else 'valid', signed(K1, hash_type=ht, outputs=two(), finish=output(1)))
            case(f'hash-type-{ht:02x}-more-inputs', 'hash types', f'{text}: another input is added after signing',
                 'valid' if acp else 'sig_secp256k1', _more_inputs(ht))
    for ht in (0x00, 0x04, 0x42, 0x80, 0x84, 0xff):
        case(f'hash-type-{ht:02x}-invalid', 'hash types', f'0x{ht:02x} is no hash type', 'hash_type',
             signed(K1, finish=lambda tx, ht=ht: tx.vin[0].witness.__setitem__(0, tx.vin[0].witness[0][:-1] + bytes([ht]))))

    def no_byte(tx):
        tx.vin[0].witness[0] = tx.vin[0].witness[0][:-1]
    case('hash-type-missing', 'hash types', 'key type 0x01: 64-byte signature without a hash type byte, as BIP 341 allows',
         'hash_type', signed(K1, finish=no_byte))
    case('hash-type-changed', 'hash types', 'the hash type byte is another valid one than the signed one', 'sig_secp256k1',
         signed(K1, finish=lambda tx: tx.vin[0].witness.__setitem__(0, tx.vin[0].witness[0][:-1] + b'\x02')))
    for ht in (SINGLE, SINGLE | ACP):
        case(f'hash-type-{ht:02x}-no-output', 'hash types', 'SIGHASH_SINGLE in an input without an output of the same index',
             'hash_type', _single_without_output(ht))


def anyone(name='', version=0xc2):
    """An output whose leaf checks no signature. `name` makes the script unique."""
    return single(script(label('leaf ' + name, 8), 'DROP', ONE), version)


def _more_inputs(ht):
    tree, more = single(checksig(K1)), anyone()
    spent = [coin(tree.spk), coin(more.spk)]

    def build():
        tx = new_tx(spent[:1])
        tx.vin[0].witness = [b'', *tree.leaf()]
        tx.vin[0].witness[0] = sign(tx, 0, spent[:1], K1, ht)
        tx.vin.append(TxIn(funding['txid'], spent[1].vout, witness=more.leaf()))
        return tx, spent, 0
    return build


def _single_without_output(ht):
    tree, more = single(checksig(K1)), anyone()
    spent = [coin(more.spk), coin(tree.spk)]

    def build():
        tx = new_tx(spent)
        tx.vin[0].witness = list(more.leaf())
        tx.vin[1].witness = [b'', *tree.leaf()]
        m = w.sha256(b'there is no message')
        tx.vin[1].witness[0] = b''.join(K1.sign(m)) + bytes([ht])
        return tx, spent, 1
    return build


def signature_message():
    single_changes = (
        ('epoch-0', 'epoch 0x00 of BIP 341, everything else as in Wayscript'),
        ('no-sha-annexes', 'without sha_annexes'),
        ('tapleaf-hash', 'the leaf hash of BIP 342 instead of leaf_path_hash'),
        ('key-version', 'the key version byte 0x00 of BIP 342 instead of the public key'),
        ('key-type-only', 'only the key type instead of the public key'),
        ('length-prefix', 'the public key with a length prefix'))
    case('message-bip342', 'signature message', 'key type 0x01 signed over the BIP 342 message with key_version 0x00',
         'sig_secp256k1', signed(K1, deviate=w.BIP342_MESSAGE))
    for name, text in single_changes:
        case('message-' + name, 'signature message', 'signed over ' + text, 'sig_secp256k1', signed(K1, deviate=(name,)))

    def change(id, text, finish):
        case('message-changed-' + id, 'signature message', f'{text} changes after signing', 'sig_secp256k1',
             signed(K1, finish=finish))
    change('version', 'nVersion', lambda tx: setattr(tx, 'version', 1))
    change('locktime', 'nLockTime', lambda tx: setattr(tx, 'locktime', 1))
    change('sequence', 'nSequence', lambda tx: setattr(tx.vin[0], 'sequence', 0))
    case('codeseparator', 'signature message', 'codesep_pos is the opcode position of the last executed OP_CODESEPARATOR', 'valid',
         signed(H3, code=script(ONE, 'DROP', 'CODESEPARATOR', H3.pub, 'CHECKSIG'), codesep=2))
    case('codeseparator-ignored', 'signature message', 'signed without the executed OP_CODESEPARATOR', 'sig_secp256k1',
         signed(H3, code=script(ONE, 'DROP', 'CODESEPARATOR', H3.pub, 'CHECKSIG')))
    case('codeseparator-not-executed', 'signature message', 'an OP_CODESEPARATOR in a branch that is not executed does not count',
         'valid', signed(H3, code=script(0x00, 'IF', 'CODESEPARATOR', 'ENDIF', H3.pub, 'CHECKSIG')))


def shared_components():
    a, b = Key(3, 'a'), Key(3, 'c', first=Key(1, 'a'))
    assert a.parts[0] == b.parts[0] and a.pub != b.pub
    code = script(a.pub, 'CHECKSIGVERIFY', b.pub, 'CHECKSIG')

    def two(edit=None, deviate=()):
        tree = single(code)
        spent = [coin(tree.spk)]

        def build():
            tx = new_tx(spent)
            tx.vin[0].witness = [b'', b'', *tree.leaf()]
            sigs = [sign(tx, 0, spent, key, deviate=deviate) for key in (b, a)]
            tx.vin[0].witness[:2] = edit(tx, spent, *sigs) if edit else sigs
            return tx, spent, 0
        return build
    rule = 'one input checks two keys of type 0x03 that share their secp256k1 component key'
    case('shared-component', 'shared components', rule, 'valid', two())
    case('shared-component-reused', 'shared components', rule + '; the signature for the first is also given for the second',
         'sig_secp256k1', two(lambda tx, spent, sb, sa: [sa, sa]))

    def graft(tx, spent, sb, sa):
        m = message(tx, 0, spent, b, ALL)
        return [sa[:64] + b.component(2, w.combine(m, sa[:64])) + b'\x01', sa]
    case('shared-component-grafted', 'shared components',
         rule + '; the secp256k1 component made for the first is reused in a new signature for the second', 'sig_secp256k1',
         two(graft))
    case('shared-component-key-type-message', 'shared components', rule + '; both sign a message with only the key type',
         'sig_secp256k1', two(deviate=('key-type-only',)))


def same_leaf_twice():
    leaf = (0xc2, checksig(K1))
    tree = Tree([leaf, [leaf, (0xc2, script(ONE))]])
    shallow, deep = tree.leaf(0), tree.leaf(1)
    assert shallow[0] == deep[0] and len(shallow[1]) == 33 and len(deep[1]) == 65

    def at(use, signed_for):
        spent = [coin(tree.spk)]

        def build():
            tx = new_tx(spent)
            tx.vin[0].witness = [b'', *use]
            tx.vin[0].witness[0] = sign(tx, 0, spent, K1, leaf=signed_for)
            return tx, spent, 0
        return build
    for name, use, other in (('shallow', shallow, deep), ('deep', deep, shallow)):
        case(f'same-leaf-{name}', 'Merkle path', f'one leaf at two depths of the tree, spent at the {name} one', 'valid', at(use, use))
        case(f'same-leaf-{name}-other-path', 'Merkle path',
             f'one leaf at two depths, spent at the {name} one with a signature for the other path', 'sig_secp256k1', at(use, other))


ANNEX = b'\x50annex'


def annexes():
    changes = (('added', None, ANNEX), ('removed', ANNEX, None), ('changed', ANNEX, b'\x50Annex'), ('single-byte-added', None, b'\x50'),
               ('single-byte-removed', b'\x50', None))

    def with_annex(leaf, annex):
        return [*leaf] + ([annex] if annex is not None else [])

    def other(before, after, ht, version=0xc2, key=K1):
        tree, second = single(checksig(key)), anyone('annex', version)
        spent = [coin(tree.spk), coin(second.spk)]

        def build():
            tx = new_tx(spent)
            tx.vin[0].witness = [b'', *tree.leaf()]
            tx.vin[1].witness = with_annex(second.leaf(), before)
            tx.vin[0].witness[0] = sign(tx, 0, spent, key, ht)
            tx.vin[1].witness = with_annex(second.leaf(), after)
            return tx, spent, 0
        return build

    def own(before, after, ht):
        return signed(K1, annex=before, hash_type=ht,
                      finish=lambda tx: tx.vin[0].witness.__setitem__(slice(1, None), with_annex(tx.vin[0].witness[1:3], after)))
    case('annex-other-input', 'annex', 'another P2MR input has an annex when the signature is made', 'valid',
         other(ANNEX, ANNEX, ALL, key=H43))
    case('annex-own', 'annex', 'the signed input has an annex', 'valid', signed(H43, annex=ANNEX))
    case('annex-own-acp', 'annex', 'the signed input has an annex, SIGHASH_ALL|ANYONECANPAY', 'valid',
         signed(H3, annex=ANNEX, hash_type=ALL | ACP))
    case('annex-own-single-byte', 'annex', 'the annex of the signed input is the single byte 0x50', 'valid', signed(K1, annex=b'\x50'))
    case('annex-own-6001', 'annex', 'an annex longer than 6000 bytes is no element of the initial stack', 'valid',
         signed(K1, annex=b'\x50' + bytes(6000)))
    for name, before, after in changes:
        what = {'added': 'added', 'removed': 'removed', 'changed': 'changed', 'single-byte-added': 'added as the single byte 0x50',
                'single-byte-removed': 'removed, which was the single byte 0x50'}[name]
        for ht, text in ((ALL, 'SIGHASH_ALL'), (ALL | ACP, 'SIGHASH_ALL|ANYONECANPAY')):
            acp = '-acp' if ht & ACP else ''
            case(f'annex-other-input-{name}{acp}', 'annex', f'{text}: the annex of another P2MR input is {what} after signing',
                 'valid' if ht & ACP else 'sig_secp256k1', other(before, after, ht))
            case(f'annex-own-{name}{acp}', 'annex', f'{text}: the annex of the signed input is {what} after signing',
                 'sig_secp256k1', own(before, after, ht))
    case('annex-other-leaf-version', 'annex', 'another P2MR input with an undefined leaf version has an annex', 'valid',
         other(ANNEX, ANNEX, ALL, 0xc0))
    case('annex-other-leaf-version-changed', 'annex',
         'the annex of another P2MR input with an undefined leaf version changes after signing', 'sig_secp256k1',
         other(ANNEX, b'\x50Annex', ALL, 0xc0))


def other_outputs():
    """Inputs of other output types never contribute an annex. Each case adds an element that looks like one after signing."""
    internal = w.k1_lift_x(int.from_bytes(w.k1_pubkey(label('taproot internal key')), 'big'))
    code = script(ONE)
    leaf_hash = w.tapleaf(0xc0, code)
    x = internal[0].to_bytes(32, 'big')
    output = w.k1_add(internal, w.k1_mul(w.K1_G, int.from_bytes(w.tagged_hash('TapTweak', x + leaf_hash), 'big')))
    taproot = b'\x51\x20' + output[0].to_bytes(32, 'big')
    control = bytes([0xc0 | output[1] & 1]) + x
    p2mr = anyone('wrapped').spk
    p2sh = b'\xa9\x14' + hashlib.new('ripemd160', sha256(p2mr)).digest() + b'\x87'
    # The programs without rules are not zero: a scriptPubKey that ends in a false value is unspendable since ever.
    kinds = (
        ('p2tr', 'P2TR (script path, a real BIP 341 annex)', taproot, b'', [code, control]),
        ('p2a', 'P2A', P2A, b'', []),
        ('v2-20-bytes', 'a witness v2 output with a 20-byte program', b'\x52\x14' + b'\x01' * 20, b'', [b'x']),
        ('v3', 'a witness v3 output', b'\x53\x20' + b'\x01' * 32, b'', [b'x']),
        ('p2sh-p2mr', 'a P2SH output that wraps a P2MR scriptPubKey', p2sh, script(p2mr), [b'x']))
    for name, text, spk, script_sig, stack in kinds:
        def build_for(spk=spk, script_sig=script_sig, stack=stack):
            tree = single(checksig(K1))
            spent = [coin(tree.spk), coin(spk)]

            def build():
                tx = new_tx(spent)
                tx.vin[0].witness = [b'', *tree.leaf()]
                tx.vin[1].script_sig, tx.vin[1].witness = script_sig, list(stack)
                tx.vin[0].witness[0] = sign(tx, 0, spent, K1)
                tx.vin[1].witness.append(ANNEX)
                return tx, spent, 0
            return build
        case('annex-' + name, 'annex', f'the last witness element of an input that spends {text} starts with 0x50', 'valid', build_for())


def unknown_key_types():
    for t in (0x00, 0x04, 0x05, 0x44, 0x80, 0xc1, 0xff):
        key = bytes([t]) + label('unknown', 32)
        case(f'unknown-type-{t:02x}', 'unknown key types', f'key type 0x{t:02x} is unknown: a signature that is not empty passes',
             'valid', unsigned(single(script(key, 'CHECKSIG')), [b'\x00']))
    key = b'\x05' + label('unknown', 32)
    case('unknown-type-key-only', 'unknown key types', 'the public key is the single byte 0x00', 'valid',
         unsigned(single(script(b'\x00', 'CHECKSIG')), [b'any']))
    case('unknown-type-empty-signature', 'unknown key types', 'an empty signature is a failed check for an unknown key type as well',
         'eval_false', unsigned(single(script(key, 'CHECKSIG')), [b'']))
    case('unknown-type-empty-signature-verify', 'unknown key types', 'the same with OP_CHECKSIGVERIFY', 'checksigverify',
         unsigned(single(script(key, 'CHECKSIGVERIFY', ONE)), [b'']))
    case('unknown-type-free', 'unknown key types', '300 checks of an unknown key type cost nothing', 'valid',
         unsigned(single(script(key, *(['DUP2', 'CHECKSIGVERIFY'] * 299), 'CHECKSIG')), [b'\x01']))
    case('unknown-type-large-signature', 'unknown key types', 'a signature opcode may consume a large element for an unknown key type',
         'valid', unsigned(single(script(key, 'CHECKSIG')), [bytes(6000)]))
    case('unknown-type-checksigadd', 'unknown key types', 'OP_CHECKSIGADD counts a signature for an unknown key type', 'valid',
         unsigned(single(script(ONE, key, 'CHECKSIGADD', 0x52, 'NUMEQUAL')), [b'\x01']))
    bare = w.k1_pubkey(label('secp256k1/a'))
    if w.components_of(bare[0]) is not None:
        raise AssertionError('choose another label')
    case('key-without-type', 'unknown key types', 'a BIP 340 key without its key type byte: anyone can satisfy the check', 'valid',
         unsigned(single(script(bare, 'CHECKSIG')), [b'\x01']))


def leaf_versions():
    for version in (0x00, 0x01, 0x51, 0xc0, 0xc1, 0xc3, 0xc4, 0xfe, 0xff):
        case(f'leaf-version-{version:02x}', 'leaf versions', f'leaf version 0x{version:02x} is undefined: the script is not executed',
             'valid', unsigned(single(script('RETURN'), version), []))
    case('leaf-version-c2-executed', 'leaf versions', 'the same script in a leaf of version 0xc2', 'op_return',
         unsigned(single(script('RETURN')), []))
    case('leaf-version-large-stack', 'leaf versions', 'no stack limits apply to an undefined leaf version', 'valid',
         unsigned(single(script('RETURN'), 0xc0), [bytes(7000)] + [b''] * 1001))
    case('leaf-version-wrong-path', 'leaf versions', 'the Merkle proof is checked for an undefined leaf version', 'program_mismatch',
         unsigned(single(script(ONE), 0xc0), [], witness=[script(ONE), b'\xc0' + bytes(32)]))
    case('leaf-version-odd', 'leaf versions', 'the whole control byte is the leaf version: 0xc3 does not open a leaf 0xc2',
         'program_mismatch', unsigned(single(script(ONE)), [], witness=[script(ONE), b'\xc3']))


def structure():
    tree = Tree([(0xc2, script(ONE)), [(0xc2, script(0x52)), (0xc0, script('RETURN'))]])
    for i, text in enumerate(('depth 1, Wayscript', 'depth 2, Wayscript', 'depth 2, undefined leaf version')):
        case(f'tree-leaf-{i}', 'P2MR structure', f'a tree of three leaves, leaf {i} ({text})', 'valid', unsigned(tree, [], i))
    code, control = tree.leaf(1)
    case('path-tampered', 'P2MR structure', 'one bit of the Merkle path changed', 'program_mismatch',
         unsigned(tree, [], witness=[code, flip(control)]))
    case('path-swapped', 'P2MR structure', 'the nodes of the Merkle path in the other order', 'program_mismatch',
         unsigned(tree, [], witness=[code, control[:1] + control[33:] + control[1:33]]))
    case('path-short', 'P2MR structure', 'the last node of the Merkle path is missing', 'program_mismatch',
         unsigned(tree, [], witness=[code, control[:33]]))
    case('script-tampered', 'P2MR structure', 'another script than the one in the tree', 'program_mismatch',
         unsigned(tree, [], witness=[script(0x53), control]))

    def deep(depth):
        leaf, k = script(ONE), w.tapleaf(0xc2, script(ONE))
        path = b''.join(label('node %d' % i) for i in range(depth))
        for i in range(depth):
            k = w.tapbranch(k, path[32 * i:32 * i + 32])
        out = Tree((0xc2, leaf))
        out.spk = b'\x52\x20' + k
        return unsigned(out, [], witness=[leaf, C2 + path])
    case('path-128', 'P2MR structure', 'a Merkle path of 128 nodes', 'valid', deep(128))
    case('path-129', 'P2MR structure', 'a Merkle path of 129 nodes', 'control_size', deep(129))
    one = single(script(ONE))
    leaf = script(ONE)
    for name, text, witness, reason in (
            ('witness-none', 'no witness', [], 'witness_empty'),
            ('witness-one-element', 'a witness of one element', [leaf], 'program_mismatch'),
            ('witness-only-0x50', 'a single element that starts with 0x50 is no annex', [ANNEX], 'program_mismatch'),
            ('witness-annex-and-one', 'one element remains without the annex', [leaf, ANNEX], 'program_mismatch'),
            ('control-empty', 'an empty control block', [leaf, b''], 'control_size'),
            ('control-32', 'a control block of 32 bytes', [leaf, C2 + bytes(31)], 'control_size'),
            ('control-34', 'a control block of 34 bytes', [leaf, C2 + bytes(33)], 'control_size'),
            ('control-taproot', 'a taproot control block with an internal key', [leaf, C2 + bytes(32)], 'program_mismatch')):
        case(name, 'P2MR structure', text, reason, unsigned(one, [], witness=witness))


def tapscript_rules():
    group = 'BIP 342 rules'
    case('op-success', group, 'OP_SUCCESS ends validation, whatever the stack holds', 'valid',
         unsigned(single(script(0xbb, 'RETURN')), [bytes(6001)] + [b''] * 1001))
    case('op-success-0x50', group, 'opcode 80 is an OP_SUCCESS, also in a branch that is not executed', 'valid',
         unsigned(single(script(0x00, 'IF', 0x50, 'ENDIF')), []))
    case('op-success-before-bad-push', group, 'OP_SUCCESS before an incomplete push', 'valid', unsigned(single(b'\xbb\x4c'), []))
    case('bad-push-before-op-success', group, 'an incomplete push before OP_SUCCESS is reached', 'bad_opcode',
         unsigned(single(b'\x51\x05\xbb'), []))
    case('minimal-if', group, 'OP_IF needs an empty element or 0x01', 'minimalif',
         unsigned(single(script('IF', ONE, 'ELSE', ONE, 'ENDIF')), [b'\x02']))
    case('checkmultisig', group, 'OP_CHECKMULTISIG is disabled', 'checkmultisig',
         unsigned(single(script(0x00, 0x00, 0x00, 'CHECKMULTISIG')), []))
    case('stack-1000', group, 'an initial stack of 1000 elements', 'valid',
         unsigned(single(script(*(['DROP2'] * 499), 'DROP')), [b'\x01'] + [b''] * 999))
    case('stack-1001', group, 'an initial stack of 1001 elements', 'stack_size',
         unsigned(single(script(*(['DROP2'] * 500))), [b'\x01'] + [b''] * 1000))
    case('script-large', group, 'no limit for the script size or the number of opcodes', 'valid',
         unsigned(single(script(*(['NOP'] * 10_001), ONE)), []))
    case('clean-stack', group, 'more than one element at the end', 'cleanstack', unsigned(single(script(ONE, ONE)), []))


def pad(build_with_annex, target):
    """The annex length for which the budget (the size of the witness) minus the cost is `target`."""
    for size in range(1, 6000):
        if build_with_annex(size) == target:
            return size
    raise AssertionError('the boundary cannot be reached')


def budget():
    group = 'signature budget'

    def witness_size(elements):
        return len(compact_size(len(elements))) + sum(len(compact_size(e)) + e for e in elements)
    # The same signature is checked n times.
    for t, n in ((0x01, 10), (0x02, 6), (0x03, 5)):
        key = KEYS[t]
        cost = {1: 50, 2: 131, 3: 181}[t]
        code = script(key.pub, *(['DUP2', 'CHECKSIGVERIFY'] * (n - 1)), 'CHECKSIG')
        sig = {1: 65, 2: 132, 3: 196}[t]
        size = pad(lambda annex: witness_size([sig, len(code), 1, annex]) - n * cost, 0)
        text = f'{n} checks of key type 0x{t:02x} at a cost of {cost} each'
        case(f'budget-{t:02x}-exact', group, f'{text}, a witness of exactly {n * cost} bytes', 'valid',
             signed(key, code, annex=b'\x50' * size))
        case(f'budget-{t:02x}-short', group, f'{text}, a witness one byte smaller', 'budget',
             signed(key, code, annex=b'\x50' * (size - 1)))
    # A SHRINCS signature costs its own size: the checks of the other key have only the rest of the witness.
    for t, extra in ((0x40, 0), (0x43, 181)):
        key, n = KEYS[t], 12
        code = script(K1.pub, *(['DUP2', 'CHECKSIGVERIFY'] * (n - 1)), 'CHECKSIGVERIFY', key.pub, 'CHECKSIG')
        sig, fixed = 5777 + (195 if t == 0x43 else 0) + 1, extra + 5777
        size = pad(lambda annex: witness_size([sig, 65, len(code), 1, annex]) - fixed - n * 50, 0)

        def build_for(size, key=key, code=code):
            tree = single(code)
            spent = [coin(tree.spk)]

            def build():
                tx = new_tx(spent)
                tx.vin[0].witness = [b'', b'', *tree.leaf(), b'\x50' * size]
                tx.vin[0].witness[0] = sign(tx, 0, spent, key, stateless=True)
                tx.vin[0].witness[1] = sign(tx, 0, spent, K1)
                return tx, spent, 0
            return build
        text = f'{n} secp256k1 checks before a stateless signature of key type 0x{t:02x}'
        case(f'budget-{t:02x}-exact', group, f'{text}, exactly enough budget', 'valid', build_for(size))
        case(f'budget-{t:02x}-short', group, f'{text}, one byte too little', 'budget', build_for(size - 1))
    code = script(0x00, H43.pub, *(['DUP2', 'CHECKSIG', 'DROP'] * 200), 'DROP2', ONE)
    case('budget-empty-signature', group, '200 checks of an empty signature cost nothing', 'valid', unsigned(single(code), []))
    case('budget-before-key-length', group, 'the budget is checked before the length of the key', 'budget',
         unsigned(single(script(b'\x02short', 'CHECKSIG')), [b'\x01']))


def large_elements():
    group = 'large elements'
    big, limit = b'\x01' * 521, b'\x01' * 520
    # name, items of the script after which exactly one true element remains, and the initial stack
    moves = (
        ('drop', ['DROP', ONE], [big]), ('2drop', ['DROP2', ONE], [big, big]), ('nip', ['NIP'], [big, b'\x01']),
        ('swap', ['SWAP', 'DROP'], [big, b'\x01']), ('2swap', ['SWAP2', 'DROP2', 'DROP'], [big, big, b'\x01', b'\x01']),
        ('rot', ['ROT', 'DROP2'], [b'\x01', big, big]), ('2rot', ['ROT2', 'DROP2', 'DROP2', 'DROP'], [big, big, big, big, b'\x01', b'\x01']),
        ('altstack', ['TOALTSTACK', 'FROMALTSTACK', 'DROP', ONE], [big]), ('depth', ['DEPTH', 'NIP'], [big]),
        ('size', ['SIZE', 'NIP', b'\x09\x02', 'NUMEQUAL'], [big]), ('roll', [ONE, 'ROLL', 'DROP'], [big, b'\x01']),
        ('tuck', ['TUCK', 'DROP2'], [big, b'\x01']), ('over', ['OVER', 'NIP', 'NIP'], [b'\x01', big]),
        ('2over', ['OVER2', 'DROP2', 'DROP2', 'DROP'], [b'\x01', b'\x01', big, big]),
        ('pick', [ONE, 'PICK', 'NIP', 'NIP'], [b'\x01', big]))
    for name, items, stack in moves:
        case(f'large-{name}-allowed', group, f'OP_{name.upper()} moves, removes or measures a large element' if name not in
             ('tuck', 'over', '2over', 'pick') else f'OP_{name.upper()} copies a small element next to a large one', 'valid',
             unsigned(single(script(*items)), stack))
    touch = (
        ('tuck', ['TUCK'], [b'\x01', big]), ('over', ['OVER'], [big, b'\x01']), ('2over-third', ['OVER2'], [b'', big, b'', b'']),
        ('2over-fourth', ['OVER2'], [big, b'', b'', b'']), ('pick', [ONE, 'PICK'], [big, b'\x01']), ('pick-n', ['PICK'], [b'\x01', big]),
        ('roll-n', ['ROLL'], [b'\x01', big]), ('dup', ['DUP'], [big]), ('2dup', ['DUP2'], [big, b'']), ('3dup', ['DUP3'], [big, b'', b'']),
        ('ifdup', ['IFDUP'], [big]), ('ifdup-false', ['IFDUP'], [bytes(521)]), ('if', ['IF', 'ENDIF'], [big]),
        ('notif', ['NOTIF', 'ENDIF'], [bytes(521)]), ('verify', ['VERIFY', ONE], [big]), ('equal', ['EQUAL'], [big, big]),
        ('equal-second', ['EQUAL'], [big, b'']), ('equalverify', ['EQUALVERIFY', ONE], [big, big]), ('1add', ['ADD1'], [big]),
        ('not', ['NOT'], [big]), ('add', ['ADD'], [big, b'\x01']), ('boolor', ['BOOLOR'], [b'\x01', big]),
        ('within', ['WITHIN'], [big, b'', b'\x01']), ('ripemd160', ['RIPEMD160'], [big]), ('sha1', ['SHA1'], [big]),
        ('sha256', ['SHA256'], [big]), ('hash160', ['HASH160'], [big]), ('hash256', ['HASH256'], [big]),
        ('checklocktimeverify', ['CHECKLOCKTIMEVERIFY'], [big]), ('checksequenceverify', ['CHECKSEQUENCEVERIFY'], [big]))
    for name, items, stack in touch:
        case(f'large-{name}-refused', group, f'OP_{name.split("-")[0].upper()} reads or copies a large element', 'large_element',
             unsigned(single(script(*items)), stack))
    case('large-520-dup', group, 'an element of 520 bytes is not large: OP_DUP', 'valid', unsigned(single(script('DUP', 'DROP')), [limit]))
    case('large-520-sha256', group, 'an element of 520 bytes is not large: OP_SHA256', 'valid', unsigned(single(script('SHA256')), [limit]))
    case('large-not-executed', group, 'an opcode in a branch that is not executed reads nothing', 'valid',
         unsigned(single(script(0x00, 'IF', 'DUP', 'SHA256', 'ENDIF')), [big]))
    case('large-result', group, 'the final check may read a large element, a true one', 'valid', unsigned(single(script('NOP')), [big]))
    case('large-result-false', group, 'the final check may read a large element, a false one', 'eval_false',
         unsigned(single(script('NOP')), [bytes(521)]))
    case('large-6000', group, 'an element of 6000 bytes', 'valid', unsigned(single(script('NOP')), [b'\x01' * 6000]))
    case('large-6001', group, 'an element of 6001 bytes', 'push_size', unsigned(single(script('DROP', ONE)), [bytes(6001)]))
    case('push-520', group, 'a push of 520 bytes in the script', 'valid', unsigned(single(script(limit)), []))
    case('push-521', group, 'a push of 521 bytes in the script', 'push_size', unsigned(single(script(big)), []))
    case('large-count', group, 'OP_CHECKSIGADD reads its counter as a number of at most 4 bytes', 'scriptnum',
         unsigned(single(script(K1.pub, 'CHECKSIGADD')), [b'', bytes(521)]))
    case('large-key', group, 'a large element as the public key of an unknown key type', 'valid',
         unsigned(single(script('CHECKSIG')), [b'\x01', b'\x04' * 521]))


def multisig():
    group = 'threshold'
    keys = (K1, P5, H43)
    code = script(K1.pub, 'CHECKSIG', P5.pub, 'CHECKSIGADD', H43.pub, 'CHECKSIGADD', 0x52, 'NUMEQUAL')

    def build_for(who, spoil=False):
        tree = single(code)
        spent = [coin(tree.spk)]

        def build():
            tx = new_tx(spent)
            tx.vin[0].witness = [b'', b'', b'', *tree.leaf()]
            for i, key in enumerate(keys):
                if i in who:
                    tx.vin[0].witness[2 - i] = sign(tx, 0, spent, key, edit=edit_part(0, flip) if spoil and i == who[-1] else None)
            return tx, spent, 0
        return build
    for who in ((0, 1), (0, 2), (1, 2)):
        case('threshold-' + ''.join(str(i + 1) for i in who), group,
             f'2 of 3 keys of the types 0x01, 0x02 and 0x43 with OP_CHECKSIGADD, keys {who[0] + 1} and {who[1] + 1} sign', 'valid',
             build_for(who))
    case('threshold-one', group, '2 of 3 keys, only one signature', 'eval_false', build_for((0,)))
    case('threshold-three', group, 'exactly 2 of 3 keys, three signatures', 'eval_false', build_for((0, 1, 2)))
    case('threshold-invalid', group, '2 of 3 keys, one signature is invalid', 'sig_secp521r1', build_for((0, 1), True))


def shrincs_cases():
    group = 'SHRINCS'
    for name, ctx in (('empty', b''), ('bitcoin1', b'bitcoin1')):
        case(f'shrincs-context-{name}', group, f'signed with the context {ctx.decode()!r} instead of \'bitcoin0\'', 'sig_shrincs',
             signed(SH, ctx=ctx))
    case('shrincs-depth-1', group, 'the first leaf of an unbalanced tree: 548 bytes, the shortest signature', 'valid', signed(SH, counter=0))
    case('shrincs-depth-255', group, 'a leaf at depth 255: 4615 bytes, the longest stateful signature', 'valid', signed(SH, counter=254))
    case('shrincs-last-leaf', group, 'the last leaf, whose index is 0', 'valid', signed(SH, counter=255))
    balanced = Key(0x41, 'balanced', (1, 3))
    for counter in (0, 7):
        case(f'shrincs-balanced-{counter}', group, f'leaf {counter} of a balanced tree of depth 3', 'valid', signed(balanced, counter=counter))
    case('shrincs-exhausted', group, 'after the last leaf the signature is stateless', 'valid', signed(balanced, counter=8))
    case('shrincs-empty', group, 'key type 0x41 without any SHRINCS signature', 'sig_shrincs', signed(H41, edit=edit_part(1, lambda s: b'')))
    for name, text, counter in (('stateful', 'a stateful', 1), ('stateless', 'a stateless', None)):
        how = {'stateless': True} if counter is None else {'counter': counter}
        case(f'shrincs-{name}-short', group, text + ' signature without its last byte', 'sig_shrincs',
             signed(SH, edit=edit_part(0, lambda s: s[:-1]), **how))
        case(f'shrincs-{name}-long', group, text + ' signature with one more byte', 'sig_shrincs',
             signed(SH, edit=edit_part(0, lambda s: s + b'\x00'), **how))
        case(f'shrincs-{name}-indicator', group, text + ' signature with the indicator byte of the other kind', 'sig_shrincs',
             signed(SH, edit=edit_part(0, lambda s, x=counter is None: (b'\xfe' if x else b'\xff') + s[1:]), **how))
    case('shrincs-other-half', group, 'a stateful signature of a key with another stateless root', 'sig_shrincs', _other_root())


def _other_root():
    key = Key(0x40)
    key.pub = key.pub[:17] + flip(key.pub[17:33]) + key.pub[33:]
    return signed(key, counter=2)


def secp521r1_cases():
    group = 'secp521r1'

    def header(change):
        return edit_part(0, lambda s: bytes([change(s[0])]) + s[1:])
    for name, text, change in (
            ('type', 'without the bit that marks a scalar', lambda h: h & ~16), ('reserved', 'with a reserved header bit', lambda h: h | 32),
            ('parity', 'with the other parity of R', lambda h: h ^ 2), ('scalar-bit', 'with bit 520 of the scalar changed', lambda h: h ^ 4)):
        case(f'secp521r1-header-{name}', group, 'a signature ' + text, 'sig_secp521r1', signed(P5, edit=header(change)))

    def scalar(change):
        def edit(parts):
            sig = parts[0]
            s = (sig[0] >> 2 & 1) << 520 | int.from_bytes(sig[66:], 'big')
            s = change(s)
            parts[0] = bytes([sig[0] & ~4 | (s >> 520) << 2]) + sig[1:66] + (s % 2**520).to_bytes(65, 'big')
        return edit
    case('secp521r1-scalar-negated', group, 'the scalar is n - s', 'sig_secp521r1', signed(P5, edit=scalar(lambda s: p521.n - s)))
    case('secp521r1-scalar-order', group, 'the scalar is n', 'sig_secp521r1', signed(P5, edit=scalar(lambda s: p521.n)))
    for name, text, change in (
            ('parity', 'the public key with the other parity', lambda k: k[:1] + bytes([k[1] ^ 2]) + k[2:]),
            ('sec1', 'the public key with a SEC 1 header byte', lambda k: k[:1] + b'\x02' + k[2:]),
            ('not-on-curve', 'a public key that is no point', lambda k: b'\x02\x08' + bytes(64) + b'\x03')):
        key = Key(2)
        key.pub = change(key.pub)
        case(f'secp521r1-key-{name}', group, text, 'sig_secp521r1', signed(key))


def key_and_signature_sizes():
    group = 'key and signature sizes'
    for t, change, text in ((0x01, lambda p: p[:-1], 'one byte short'), (0x01, lambda p: p + b'\x00', 'one byte long'),
                            (0x03, lambda p: p[:33], 'only the first component'), (0x43, lambda p: p[:-1], 'one byte short')):
        key = Key(t)
        key.pub = change(key.pub)
        case(f'key-size-{t:02x}-{len(key.pub)}', group, f'key type 0x{t:02x} with key data {text}', 'key_data_size', signed(key))
        case(f'key-size-{t:02x}-{len(key.pub)}-empty-signature', group,
             f'key type 0x{t:02x} with key data {text} and an empty signature: a failed check, no failure', 'valid',
             unsigned(single(script(key.pub, 'CHECKSIG', 'NOT')), [b'']))
    case('key-empty', group, 'an empty public key', 'pubkey_empty', unsigned(single(script(0x00, 'CHECKSIG')), [b'\x01']))
    case('key-empty-signature-empty', group, 'an empty public key fails also with an empty signature', 'pubkey_empty',
         unsigned(single(script(0x00, 'CHECKSIG', 'NOT')), [b'']))
    for t in (0x01, 0x02, 0x03):
        case(f'signature-size-{t:02x}-short', group, f'key type 0x{t:02x}, signature one byte short', 'sig_size',
             signed(KEYS[t], edit=lambda s: [b''.join(s)[:-1]]))
        case(f'signature-size-{t:02x}-long', group, f'key type 0x{t:02x}, signature one byte long', 'sig_size',
             signed(KEYS[t], edit=lambda s: s + [b'\x00']))
    case('signature-size-43-short', group, 'key type 0x43, shorter than the fixed components, whose SHRINCS cost is negative', 'sig_size',
         signed(H43, edit=lambda s: [s[0]]))
    case('signature-only-hash-type', group, 'key type 0x01, only the hash type byte', 'sig_size', unsigned(single(checksig(K1)), [b'\x01'], annex=bytes([0x50] * 20)))
    for key, name in ((K1, 'sig_secp256k1'), (P5, 'sig_secp521r1'), (SH, 'sig_shrincs')):
        case(f'invalid-under-not-{key.t:02x}', group, f'key type 0x{key.t:02x}: an invalid signature that is not empty fails the script',
             name, signed(key, code=script(key.pub, 'CHECKSIG', 'NOT'), edit=edit_part(0, flip)))
        case(f'empty-under-not-{key.t:02x}', group, f'key type 0x{key.t:02x}: an empty signature is a failed check', 'valid',
             unsigned(single(script(key.pub, 'CHECKSIG', 'NOT')), [b'']))
    case('empty-signature-verify', group, 'OP_CHECKSIGVERIFY fails for an empty signature', 'checksigverify',
         unsigned(single(script(K1.pub, 'CHECKSIGVERIFY', ONE)), [b'']))


def spends():
    """Payments with 1, 2 and 8 inputs of key type 0x43 and a stateless signature each, as a wallet makes them."""
    out = []
    key = H43
    tree = single(checksig(key))
    for n in (1, 2, 8):
        spent = [coin(tree.spk) for _ in range(n)]

        def build(n=n, spent=spent):
            tx = new_tx(spent, [TxOut(10_000, single(checksig(Key(0x43, 'b'))).spk), TxOut(n * COIN_VALUE - 10_000 - FEE, tree.spk)])
            for i in tx.vin:
                i.witness = [b'', *tree.leaf()]
            for i in range(n):
                tx.vin[i].witness[0] = sign(tx, i, spent, key, stateless=True)
            return tx, spent, 0
        case(f'payment-{n}', 'payments', f'a payment with {n} input(s) of key type 0x43 and a stateless signature each', 'valid', build)
        out.append((n, build, spent))
    return out


def make_spends(payments, built):
    def weight(tx):
        return 3 * len(tx.ser(False)) + len(tx.ser())
    out = {'network': 'DFX test network v3', 'rulesVersion': 3, 'keyType': 0x43, 'publicKey': H43.pub.hex(), 'spends': [], 'negatives': []}
    for n, _, spent in payments:
        tx = built[f'payment-{n}']
        raw = tx.ser()
        out['spends'].append({
            'inputs': n, 'unsignedTx': tx.ser(False).hex(),
            'prevouts': [{'amountSats': c.value, 'scriptPubKey': c.spk.hex()} for c in spent], 'feeSats': FEE,
            'sigHashes': [message(tx, i, spent, H43, ALL).hex() for i in range(n)], 'signedTxBytes': len(raw),
            'weight': weight(tx), 'vsize': (weight(tx) + 3) // 4, 'signedTxSha256': sha256(raw).hex(), 'signedTx': raw.hex()})
    # Other witnesses for the payment with one input, each invalid.
    n, _, spent = payments[0]
    sig, code, control = built['payment-1'].vin[0].witness
    for name, witness, reason in (
            ('secp256k1 signature tampered', [flip(sig, 63), code, control], 'sig_secp256k1'),
            ('secp521r1 signature tampered', [flip(sig, 194), code, control], 'sig_secp521r1'),
            ('SHRINCS signature tampered', [flip(sig, -2), code, control], 'sig_shrincs'),
            ('SHRINCS indicator byte not stateless', [sig[:195] + b'\xfe' + sig[196:], code, control], 'sig_shrincs'),
            ('hash type 0x00', [sig[:-1] + b'\x00', code, control], 'hash_type'),
            ('hash type SIGHASH_ALL|ANYONECANPAY (0x81), signed as 0x01', [sig[:-1] + b'\x81', code, control], 'sig_secp256k1'),
            ('signature one byte short', [sig[:-2] + sig[-1:], code, control], 'sig_shrincs'),
            ('signature one byte long', [sig[:-1] + b'\x00' + sig[-1:], code, control], 'sig_shrincs'),
            ('secp256k1 signature only', [sig[:64] + b'\x01', code, control], 'sig_size'),
            ('secp256k1 and secp521r1 signatures only', [sig[:195] + b'\x01', code, control], 'sig_shrincs'),
            ('empty signature', [b'', code, control], 'eval_false'),
            ('annex added', [sig, code, control, ANNEX], 'sig_secp256k1'),
            ('control byte 0xc3', [sig, code, b'\xc3'], 'program_mismatch'),
            ('Merkle path added', [sig, code, control + bytes(32)], 'program_mismatch'),
            ('another script', [sig, checksig(Key(0x43, 'b')), control], 'program_mismatch'),
            ('no witness', [], 'witness_empty')):
        tx = built['payment-1']
        kept, tx.vin[0].witness = tx.vin[0].witness, witness
        verdict = w.judge(tx, 0, prevouts_of(spent))
        tx.vin[0].witness = kept
        assert verdict == reason, (name, verdict, reason)
        out['negatives'].append({'name': name, 'witness': [e.hex() for e in witness], 'error': reason})
    return out


def main():
    key_types()
    hash_types()
    signature_message()
    shared_components()
    same_leaf_twice()
    annexes()
    other_outputs()
    unknown_key_types()
    leaf_versions()
    structure()
    tapscript_rules()
    budget()
    large_elements()
    multisig()
    shrincs_cases()
    secp521r1_cases()
    key_and_signature_sizes()
    payments = spends()
    assert len({c['id'] for c in cases}) == len(cases), 'case ids are not unique'

    # Block 1 pays every coin. No commitment to witness data: the block has none.
    coinbase = Tx([TxIn(bytes(32), 0xffffffff, 0xffffffff, script(ONE, b'waystone cases'))], [TxOut(c.value, c.spk) for c in coins])
    funding['txid'] = coinbase.txid()

    out, built, taken = [], {}, set()
    for c in cases:
        tx, spent, index = c['build']()
        built[c['id']] = tx
        prevouts = prevouts_of(spent)
        verdicts = [w.judge(tx, i, prevouts) if w.is_p2mr(p.script) else 'valid' for i, p in enumerate(prevouts)]
        bad = [i for i, v in enumerate(verdicts) if v != 'valid']
        assert bad in ([], [index]), (c['id'], verdicts)
        assert verdicts[index] == c['expect'], f"{c['id']}: expected {c['expect']}, wayscript.py says {verdicts[index]}"
        out.append({'id': c['id'], 'group': c['group'], 'rule': c['rule'], 'expect': c['expect'], 'input': index,
                    'txid': tx.txid()[::-1].hex(), 'tx': tx.ser().hex(),
                    'prevouts': [{'amountSats': p.value, 'scriptPubKey': p.script.hex()} for p in prevouts]})
    used = {c['expect'] for c in out} - {'valid'}
    cases_json = {
        'about': 'Test transactions for the Waystone drafts. Published test keys, no real coins, not Bitcoin consensus. '
                 'Made by regtest-node/reference/make_cases.py; do not edit.',
        'network': 'DFX test network v3', 'rulesVersion': 3,
        'nodeErrors': {k: v for k, v in NODE_ERRORS.items() if k in used},
        'funding': {'height': 1, 'txid': coinbase.txid()[::-1].hex(), 'tx': coinbase.ser().hex()}, 'cases': out}
    assert used <= set(NODE_ERRORS)

    files = {'wayscript-cases.json': cases_json, 'spends.json': make_spends(payments, built)}
    for name, content in files.items():
        lines = json.dumps(content, indent=1, ensure_ascii=True) + '\n'
        path = os.path.join(FIXTURES, name)
        if sys.argv[1:] == ['--check']:
            with open(path) as f:
                assert f.read() == lines, f'{name} is not what make_cases.py makes'
        else:
            with open(path, 'w') as f:
                f.write(lines)
    print(f"{len(out)} cases, {sum(c['expect'] == 'valid' for c in out)} valid, {len(used)} reasons for a refusal, {len(coins)} coins")


if __name__ == '__main__':
    main()
