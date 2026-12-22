/**
 * The leaves a request names: a claim by the node id of each, a transfer by the id of the key each is held under.
 * These are the ids a FROST job names its leaf with; which hashes the device signs for them is the FROST rule
 * (`spark-sighash-rule.test.ts`).
 */
import { sparkClaimLeafIds, sparkTransferLeafIds, sparkTransferLeafKeysBound } from '../../index';
import { claimLeaf, transferLeaf } from './fake-signers';

describe('the leaves a request names', () => {
  it('reads the leaves of a claim by node id and those of a transfer by the key they are held under', () => {
    expect(sparkClaimLeafIds({ leaves: [claimLeaf('a'), claimLeaf('b')] })).toEqual(['a', 'b']);
    expect(sparkTransferLeafIds({ leaves: [transferLeaf('a'), transferLeaf('b', 'k')] })).toEqual(['a', 'k']);
    expect(sparkClaimLeafIds({ leaves: [transferLeaf('a', 'k')] })).toEqual(['a']);
    // A claim names its leaves by node id only, whatever else a leaf of it carries.
    const dressed = { ...claimLeaf('c'), signingKey: { derivedFrom: { id: 'key-c' } } };
    expect(sparkClaimLeafIds({ leaves: [dressed] })).toEqual(['c']);
  });

  it('reads nothing from a request or a leaf that is none', () => {
    const malformed = [
      null,
      undefined,
      'x',
      7,
      {},
      { leaves: null },
      { leaves: 'ab' },
      { leaves: { 0: claimLeaf('a') } },
    ];
    for (const request of malformed) {
      expect(sparkClaimLeafIds(request)).toEqual([]);
      expect(sparkTransferLeafIds(request)).toEqual([]);
    }
    const leaves = [null, 'a', {}, { nodeId: null }, { nodeId: {} }, { nodeId: { id: 7 } }, { nodeId: 'a' }];
    expect(sparkClaimLeafIds({ leaves })).toEqual([]);
    const keys = [null, {}, { signingKey: null }, { signingKey: {} }, { signingKey: { derivedFrom: { id: 7 } } }];
    expect(sparkTransferLeafIds({ leaves: keys })).toEqual([]);
    expect(sparkTransferLeafIds({ leaves: [claimLeaf('a')] })).toEqual([]);
  });
});

describe('a transfer binds each leaf to the key of its own node id', () => {
  it('holds when every leaf names the same id as its node and as the source of its key', () => {
    expect(sparkTransferLeafKeysBound({ leaves: [transferLeaf('a')] })).toBe(true);
    expect(sparkTransferLeafKeysBound({ leaves: [transferLeaf('a'), transferLeaf('b')] })).toBe(true);
    // The id of the leaf the receiver gets is another id; it is not compared.
    expect(sparkTransferLeafKeysBound({ leaves: [{ ...transferLeaf('a'), newLeafId: { id: 'x' } }] })).toBe(true);
    // A request without leaves names no leaf that could be bound to another key.
    expect(sparkTransferLeafKeysBound({ leaves: [] })).toBe(true);
    expect(sparkTransferLeafKeysBound(null)).toBe(true);
  });

  it('does not hold for a leaf held under the key of another leaf, or one that names no node or no key', () => {
    expect(sparkTransferLeafKeysBound({ leaves: [transferLeaf('node', 'key')] })).toBe(false);
    expect(sparkTransferLeafKeysBound({ leaves: [transferLeaf('a'), transferLeaf('node', 'key')] })).toBe(false);
    expect(sparkTransferLeafKeysBound({ leaves: [transferLeaf('node', 'key'), transferLeaf('a')] })).toBe(false);
    // The new leaf's id is no node id: a leaf whose key is derived from it is not bound either.
    const toNew = { nodeId: { id: 'a' }, newLeafId: { id: 'b' }, signingKey: { derivedFrom: { id: 'b' } } };
    expect(sparkTransferLeafKeysBound({ leaves: [toNew] })).toBe(false);
    const malformed = [
      null,
      'a',
      {},
      { signingKey: { derivedFrom: { id: 'a' } } },
      { nodeId: { id: 'a' } },
      { nodeId: { id: 'a' }, signingKey: null },
      { nodeId: { id: 'a' }, signingKey: { derivedFrom: 'a' } },
      { nodeId: 'a', signingKey: { derivedFrom: { id: 'a' } } },
      // Two ids that are no text are not the same id either.
      { nodeId: { id: 7 }, signingKey: { derivedFrom: { id: 7 } } },
      { nodeId: {}, signingKey: { derivedFrom: {} } },
    ];
    for (const leaf of malformed) expect(sparkTransferLeafKeysBound({ leaves: [leaf] })).toBe(false);
  });
});
