import {
  decodeWalletSparkRenewContext,
  decodeWalletSparkSignContext,
  WALLET_SPARK_RENEW_KINDS,
  WALLET_SPARK_RENEW_PARENT_KINDS,
  WALLET_SPARK_SIGN_MAX_ID_LENGTH,
  WALLET_SPARK_SIGN_MAX_LEAVES,
  WALLET_SPARK_SIGN_MAX_TX_HEX,
  WALLET_SPARK_SIGN_PURPOSES,
  type WalletSparkRenewContext,
  type WalletSparkRenewKind,
  type WalletSparkRenewLeaf,
  type WalletSparkSend,
  type WalletSparkSignContext,
  type WalletSparkSignLeaf,
  type WalletSparkSignPurpose,
} from '../index';

/**
 * The context wallet-api hands a device with a request to sign for Spark leaves. The device signs nothing for a
 * context it cannot read, so the decoder is strict: it reads exactly one shape and corrects nothing.
 */

const KEY = `02${'ab'.repeat(32)}`;
const TX = '0300000001' + 'cd'.repeat(60);

function leaf(change: Record<string, unknown> = {}): Record<string, unknown> {
  return { leafId: 'leaf-1', nodeTx: TX, refundSequence: 2000, verifyingKey: KEY, ...change };
}

function context(change: Record<string, unknown> = {}): Record<string, unknown> {
  return { purpose: 'send', leaves: [leaf()], ...change };
}

/** `value` without the field `key`. */
function without(value: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...value };
  delete copy[key];
  return copy;
}

describe('decodeWalletSparkSignContext', () => {
  it('reads a context with every field in its form, for each purpose', () => {
    const purposes: WalletSparkSignPurpose[] = ['send', 'swap', 'claim'];
    expect([...WALLET_SPARK_SIGN_PURPOSES]).toEqual(purposes);
    for (const purpose of purposes) {
      const expected: WalletSparkSignContext = {
        purpose,
        leaves: [{ leafId: 'leaf-1', nodeTx: TX, refundSequence: 2000, verifyingKey: KEY }],
      };
      expect(decodeWalletSparkSignContext(context({ purpose }))).toEqual(expected);
    }
  });

  it('reads a leaf with and without a direct transaction, and several leaves in their order', () => {
    const withDirect: WalletSparkSignLeaf = {
      leafId: 'leaf-2',
      nodeTx: TX,
      directTx: `${TX}ef`,
      refundSequence: 0,
      verifyingKey: `03${'01'.repeat(32)}`,
    };
    const decoded = decodeWalletSparkSignContext(context({ leaves: [leaf(), withDirect] }));
    expect(decoded?.leaves).toEqual([
      { leafId: 'leaf-1', nodeTx: TX, refundSequence: 2000, verifyingKey: KEY },
      withDirect,
    ]);
    expect(Object.keys(decoded?.leaves[0] as object)).toEqual(['leafId', 'nodeTx', 'refundSequence', 'verifyingKey']);
    expect(Object.keys(decoded?.leaves[1] as object)).toEqual([
      'leafId',
      'nodeTx',
      'directTx',
      'refundSequence',
      'verifyingKey',
    ]);
  });

  it('answers a copy: a later change of what it read changes nothing', () => {
    const input = context();
    const decoded = decodeWalletSparkSignContext(input) as WalletSparkSignContext;
    (input.leaves as Record<string, unknown>[])[0].nodeTx = 'ff';
    (input.leaves as unknown[]).push(leaf({ leafId: 'late' }));
    input.purpose = 'swap';
    expect(decoded).toEqual({
      purpose: 'send',
      leaves: [{ leafId: 'leaf-1', nodeTx: TX, refundSequence: 2000, verifyingKey: KEY }],
    });
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['a text', JSON.stringify(context())],
    ['a list', [context()]],
    ['an unknown purpose', context({ purpose: 'renew' })],
    ['a purpose in another case', context({ purpose: 'Send' })],
    ['a purpose from the prototype of an object', context({ purpose: 'constructor' })],
    ['no purpose', without(context(), 'purpose')],
    ['no leaves', without(context(), 'leaves')],
    ['an empty list of leaves', context({ leaves: [] })],
    ['leaves that are no list', context({ leaves: { 0: leaf() } })],
    ['an unknown field', context({ note: 'x' })],
    ['a leaf that is no object', context({ leaves: ['leaf-1'] })],
    ['a leaf that is a list', context({ leaves: [[leaf()]] })],
    ['a leaf that is null', context({ leaves: [null] })],
    ['the same leaf twice', context({ leaves: [leaf(), leaf()] })],
    ['the same leaf id twice with other data', context({ leaves: [leaf(), leaf({ refundSequence: 1900 })] })],
  ])('reads nothing from %s', (_label, value) => {
    expect(decodeWalletSparkSignContext(value)).toBeUndefined();
  });

  it.each([
    ['without an id', without(leaf(), 'leafId')],
    ['with an empty id', leaf({ leafId: '' })],
    ['with a number as id', leaf({ leafId: 7 })],
    ['without a node transaction', without(leaf(), 'nodeTx')],
    ['with an empty node transaction', leaf({ nodeTx: '' })],
    ['with a node transaction in upper case', leaf({ nodeTx: TX.toUpperCase() })],
    ['with a node transaction of half a byte', leaf({ nodeTx: `${TX}a` })],
    ['with a node transaction that is no hex', leaf({ nodeTx: `${TX}zz` })],
    ['with a node transaction with a prefix', leaf({ nodeTx: `0x${TX}` })],
    ['with a node transaction as bytes', leaf({ nodeTx: [3, 0, 0, 0] })],
    ['with a direct transaction that is no hex', leaf({ directTx: 'xy' })],
    ['with a direct transaction of null', leaf({ directTx: null })],
    ['with a direct transaction that is named and undefined', leaf({ directTx: undefined })],
    ['with an empty direct transaction', leaf({ directTx: '' })],
    ['without a sequence', without(leaf(), 'refundSequence')],
    ['with a sequence as text', leaf({ refundSequence: '2000' })],
    ['with a negative sequence', leaf({ refundSequence: -1 })],
    ['with a sequence of more than 32 bits', leaf({ refundSequence: 0x100000000 })],
    ['with a sequence that is no whole number', leaf({ refundSequence: 2000.5 })],
    ['with a sequence that is no number at all', leaf({ refundSequence: NaN })],
    ['without a verifying key', without(leaf(), 'verifyingKey')],
    ['with an x-only verifying key', leaf({ verifyingKey: 'ab'.repeat(32) })],
    ['with an uncompressed verifying key', leaf({ verifyingKey: `04${'ab'.repeat(64)}` })],
    ['with a verifying key in upper case', leaf({ verifyingKey: KEY.toUpperCase() })],
    ['with a verifying key of one byte more', leaf({ verifyingKey: `${KEY}00` })],
    ['with a verifying key as bytes', leaf({ verifyingKey: [2, 171] })],
    ['with an unknown field', leaf({ value: 1000 })],
    ['with the refund transaction of an older form', leaf({ refundTx: TX })],
  ])('reads nothing from a context with a leaf %s, also next to a good leaf', (_label, bad) => {
    expect(decodeWalletSparkSignContext(context({ leaves: [bad] }))).toBeUndefined();
    expect(decodeWalletSparkSignContext(context({ leaves: [leaf({ leafId: 'good' }), bad] }))).toBeUndefined();
    expect(decodeWalletSparkSignContext(context({ leaves: [bad, leaf({ leafId: 'good' })] }))).toBeUndefined();
  });

  it('reads only an object of its own fields: no list that carries them, and no fields of a prototype', () => {
    expect(decodeWalletSparkSignContext(Object.assign([], context()))).toBeUndefined();
    expect(decodeWalletSparkSignContext(Object.create(context()))).toBeUndefined();
    expect(decodeWalletSparkSignContext(context({ leaves: [Object.assign([], leaf())] }))).toBeUndefined();
    expect(decodeWalletSparkSignContext(context({ leaves: [Object.create(leaf())] }))).toBeUndefined();
    // A leaf that owns all fields but one, which its prototype has.
    const partly = Object.assign(Object.create({ verifyingKey: KEY }), without(leaf(), 'verifyingKey'));
    expect(decodeWalletSparkSignContext(context({ leaves: [partly] }))).toBeUndefined();
  });

  it('reads a verifying key only as a compressed key: 33 bytes that begin with 02 or 03', () => {
    const one = (verifyingKey: string) => decodeWalletSparkSignContext(context({ leaves: [leaf({ verifyingKey })] }));
    expect(one(`02${'ab'.repeat(32)}`)).toBeDefined();
    expect(one(`03${'ab'.repeat(32)}`)).toBeDefined();
    for (const first of ['00', '01', '04', '05', '0a', '12', 'ff']) {
      expect(one(`${first}${'ab'.repeat(32)}`)).toBeUndefined();
    }
  });

  it('reads the largest sequence, the longest id and the longest transaction, and nothing beyond them', () => {
    expect(WALLET_SPARK_SIGN_MAX_ID_LENGTH).toBe(128);
    expect(WALLET_SPARK_SIGN_MAX_TX_HEX).toBe(8192);
    const one = (change: Record<string, unknown>) => decodeWalletSparkSignContext(context({ leaves: [leaf(change)] }));
    expect(one({ refundSequence: 0xffffffff })?.leaves[0].refundSequence).toBe(0xffffffff);
    expect(one({ leafId: 'x'.repeat(128) })).toBeDefined();
    expect(one({ leafId: 'x'.repeat(129) })).toBeUndefined();
    expect(one({ nodeTx: 'ab'.repeat(4096) })).toBeDefined();
    expect(one({ nodeTx: 'ab'.repeat(4097) })).toBeUndefined();
    expect(one({ directTx: 'ab'.repeat(4096) })).toBeDefined();
    expect(one({ directTx: 'ab'.repeat(4097) })).toBeUndefined();
    expect(one({ nodeTx: 'ab' })).toBeDefined();
  });

  it(`reads at most ${WALLET_SPARK_SIGN_MAX_LEAVES} leaves`, () => {
    expect(WALLET_SPARK_SIGN_MAX_LEAVES).toBe(48);
    const leaves = (count: number) => Array.from({ length: count }, (_, index) => leaf({ leafId: `leaf-${index}` }));
    expect(decodeWalletSparkSignContext(context({ leaves: leaves(48) }))?.leaves).toHaveLength(48);
    expect(decodeWalletSparkSignContext(context({ leaves: leaves(49) }))).toBeUndefined();
  });

  it('is what a send carries next to its package', () => {
    const send: Pick<WalletSparkSend, 'package' | 'signContext'> = { package: {}, signContext: context() };
    expect(decodeWalletSparkSignContext(send.signContext)?.purpose).toBe('send');
    const before: Pick<WalletSparkSend, 'package' | 'signContext'> = { package: {} };
    expect(decodeWalletSparkSignContext(before.signContext)).toBeUndefined();
  });
});

/**
 * The context of a renewal travels on a `signFrost` sign request. It names for every leaf the kind of the renewal and,
 * for the kinds that build on it, the parent's node transaction. The decoder is as strict as the other one.
 */
describe('decodeWalletSparkRenewContext', () => {
  const PARENT = '0300000001' + 'ee'.repeat(60);

  /** A leaf of a renewal of `kind`, with the parent's node transaction where the kind builds on it. */
  function renewLeaf(kind: WalletSparkRenewKind, change: Record<string, unknown> = {}): Record<string, unknown> {
    const parent = kind === 'refund' || kind === 'node' ? { parentNodeTx: PARENT } : {};
    return { ...leaf(), kind, ...parent, ...change };
  }

  function renewal(change: Record<string, unknown> = {}): Record<string, unknown> {
    return { purpose: 'renew', leaves: [renewLeaf('refund')], ...change };
  }

  it('names the four kinds of the SDK, and the two that build on the parent', () => {
    const kinds: WalletSparkRenewKind[] = ['refund', 'node', 'zero', 'decrement'];
    expect([...WALLET_SPARK_RENEW_KINDS]).toEqual(kinds);
    expect([...WALLET_SPARK_RENEW_PARENT_KINDS]).toEqual(['refund', 'node']);
  });

  it.each(['refund', 'node'] as const)('reads a leaf of the kind %s with the parent node transaction', (kind) => {
    const expected: WalletSparkRenewContext = {
      purpose: 'renew',
      leaves: [{ leafId: 'leaf-1', nodeTx: TX, refundSequence: 2000, verifyingKey: KEY, kind, parentNodeTx: PARENT }],
    };
    expect(decodeWalletSparkRenewContext(renewal({ leaves: [renewLeaf(kind)] }))).toEqual(expected);
    // Without the parent there is nothing to build the new node transaction on.
    expect(
      decodeWalletSparkRenewContext(renewal({ leaves: [without(renewLeaf(kind), 'parentNodeTx')] })),
    ).toBeUndefined();
  });

  it.each(['zero', 'decrement'] as const)('reads a leaf of the kind %s without a parent, and none with one', (kind) => {
    const expected: WalletSparkRenewLeaf = {
      leafId: 'leaf-1',
      nodeTx: TX,
      refundSequence: 2000,
      verifyingKey: KEY,
      kind,
    };
    expect(decodeWalletSparkRenewContext(renewal({ leaves: [renewLeaf(kind)] }))?.leaves).toEqual([expected]);
    expect(
      Object.keys(decodeWalletSparkRenewContext(renewal({ leaves: [renewLeaf(kind)] }))?.leaves[0] as object),
    ).toEqual(['leafId', 'nodeTx', 'refundSequence', 'verifyingKey', 'kind']);
    // A field the kind does not use is not ignored: the context is unreadable.
    expect(
      decodeWalletSparkRenewContext(renewal({ leaves: [renewLeaf(kind, { parentNodeTx: PARENT })] })),
    ).toBeUndefined();
  });

  it('reads the direct transaction of a leaf, and several leaves of different kinds in their order', () => {
    const leaves = [
      renewLeaf('decrement', { directTx: `${TX}ef` }),
      renewLeaf('refund', { leafId: 'leaf-2' }),
      renewLeaf('zero', { leafId: 'leaf-3' }),
      renewLeaf('node', { leafId: 'leaf-4', directTx: TX }),
    ];
    const decoded = decodeWalletSparkRenewContext(renewal({ leaves }));
    expect(decoded?.leaves.map((item) => [item.leafId, item.kind, item.directTx, item.parentNodeTx])).toEqual([
      ['leaf-1', 'decrement', `${TX}ef`, undefined],
      ['leaf-2', 'refund', undefined, PARENT],
      ['leaf-3', 'zero', undefined, undefined],
      ['leaf-4', 'node', TX, PARENT],
    ]);
  });

  it('answers a copy: a later change of what it read changes nothing', () => {
    const input = renewal();
    const decoded = decodeWalletSparkRenewContext(input) as WalletSparkRenewContext;
    (input.leaves as Record<string, unknown>[])[0].parentNodeTx = 'ff';
    (input.leaves as Record<string, unknown>[])[0].kind = 'zero';
    (input.leaves as unknown[]).push(renewLeaf('zero', { leafId: 'late' }));
    expect(decoded.leaves).toEqual([
      { leafId: 'leaf-1', nodeTx: TX, refundSequence: 2000, verifyingKey: KEY, kind: 'refund', parentNodeTx: PARENT },
    ]);
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['a text', JSON.stringify(renewal())],
    ['a list', [renewal()]],
    ['the purpose of a send', renewal({ purpose: 'send' })],
    ['the purpose of a swap', renewal({ purpose: 'swap' })],
    ['the purpose of a claim', renewal({ purpose: 'claim' })],
    ['a purpose in another case', renewal({ purpose: 'Renew' })],
    ['no purpose', without(renewal(), 'purpose')],
    ['no leaves', without(renewal(), 'leaves')],
    ['an empty list of leaves', renewal({ leaves: [] })],
    ['leaves that are no list', renewal({ leaves: { 0: renewLeaf('zero') } })],
    ['an unknown field', renewal({ kind: 'refund' })],
    ['a leaf that is no object', renewal({ leaves: ['leaf-1'] })],
    ['a leaf that is a list', renewal({ leaves: [[renewLeaf('zero')]] })],
    ['a leaf that is null', renewal({ leaves: [null] })],
    ['the same leaf twice', renewal({ leaves: [renewLeaf('zero'), renewLeaf('zero')] })],
    ['the same leaf in two kinds', renewal({ leaves: [renewLeaf('zero'), renewLeaf('decrement')] })],
  ])('reads nothing from %s', (_label, value) => {
    expect(decodeWalletSparkRenewContext(value)).toBeUndefined();
  });

  it.each([
    ['without a kind', leaf()],
    ['with a kind that is undefined', { ...leaf(), kind: undefined }],
    ['with an unknown kind', renewLeaf('refund', { kind: 'swap' })],
    ['with a kind in another case', renewLeaf('refund', { kind: 'Refund' })],
    ['with a kind from the prototype of an object', renewLeaf('refund', { kind: 'constructor' })],
    ['with a kind as a number', renewLeaf('refund', { kind: 0 })],
    ['with a parent that is no hex', renewLeaf('refund', { parentNodeTx: 'xy' })],
    ['with a parent in upper case', renewLeaf('node', { parentNodeTx: PARENT.toUpperCase() })],
    ['with an empty parent', renewLeaf('node', { parentNodeTx: '' })],
    ['with a parent of null', renewLeaf('refund', { parentNodeTx: null })],
    ['with a parent that is named and undefined', renewLeaf('refund', { parentNodeTx: undefined })],
    ['with a parent that is too long', renewLeaf('refund', { parentNodeTx: 'ab'.repeat(4097) })],
    ['of a kind without a parent, with one that is undefined', renewLeaf('zero', { parentNodeTx: undefined })],
    ['without a node transaction', without(renewLeaf('zero'), 'nodeTx')],
    ['without a sequence', without(renewLeaf('decrement'), 'refundSequence')],
    ['without a verifying key', without(renewLeaf('refund'), 'verifyingKey')],
    ['with a verifying key in upper case', renewLeaf('refund', { verifyingKey: KEY.toUpperCase() })],
    ['with an unknown field', renewLeaf('refund', { value: 1000 })],
    ['with the refund transaction', renewLeaf('decrement', { refundTx: TX })],
  ])('reads nothing from a context with a leaf %s, also next to a good leaf', (_label, bad) => {
    const good = renewLeaf('zero', { leafId: 'good' });
    expect(decodeWalletSparkRenewContext(renewal({ leaves: [bad] }))).toBeUndefined();
    expect(decodeWalletSparkRenewContext(renewal({ leaves: [good, bad] }))).toBeUndefined();
    expect(decodeWalletSparkRenewContext(renewal({ leaves: [bad, good] }))).toBeUndefined();
  });

  it('reads only an object of its own fields: no list that carries them, and no fields of a prototype', () => {
    expect(decodeWalletSparkRenewContext(Object.assign([], renewal()))).toBeUndefined();
    expect(decodeWalletSparkRenewContext(Object.create(renewal()))).toBeUndefined();
    expect(decodeWalletSparkRenewContext(renewal({ leaves: [Object.create(renewLeaf('zero'))] }))).toBeUndefined();
    // A leaf that owns all fields but its kind, which its prototype has.
    const partly = Object.assign(Object.create({ kind: 'zero' }), leaf());
    expect(decodeWalletSparkRenewContext(renewal({ leaves: [partly] }))).toBeUndefined();
  });

  it(`reads at most ${WALLET_SPARK_SIGN_MAX_LEAVES} leaves, and the longest parent`, () => {
    const leaves = (count: number) =>
      Array.from({ length: count }, (_, index) => renewLeaf('zero', { leafId: `leaf-${index}` }));
    expect(decodeWalletSparkRenewContext(renewal({ leaves: leaves(48) }))?.leaves).toHaveLength(48);
    expect(decodeWalletSparkRenewContext(renewal({ leaves: leaves(49) }))).toBeUndefined();
    const longest = renewLeaf('refund', { parentNodeTx: 'ab'.repeat(4096) });
    expect(decodeWalletSparkRenewContext(renewal({ leaves: [longest] }))).toBeDefined();
  });

  it('is no context of a send, a swap or a claim, and none of them is one of a renewal', () => {
    expect(decodeWalletSparkSignContext(renewal())).toBeUndefined();
    expect(decodeWalletSparkSignContext(renewal({ leaves: [renewLeaf('zero')] }))).toBeUndefined();
    for (const purpose of WALLET_SPARK_SIGN_PURPOSES) {
      expect(decodeWalletSparkRenewContext(context({ purpose }))).toBeUndefined();
      // The leaves of a renewal under the purpose of a payment are read by neither decoder.
      expect(decodeWalletSparkSignContext(renewal({ purpose }))).toBeUndefined();
      expect(decodeWalletSparkRenewContext(renewal({ purpose }))).toBeUndefined();
    }
  });
});
