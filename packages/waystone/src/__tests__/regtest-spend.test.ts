import { readFileSync } from 'fs';
import { join } from 'path';
import {
  WAYSTONE_REGTEST_OUTPUT_SATS,
  WAYSTONE_REGTEST_PREVOUT_SATS,
  bytesToHex,
  checkP2mrInput,
  hexToBytes,
  isWaystoneError,
  serializeRawTx,
  waystoneRegtestSpend,
  WaystoneError,
} from '../index';
import { equalBytes } from '../bytes';
import kat from './fixtures/waystone-regtest-kat.json';

describe('synthetic regtest spend', () => {
  it('is the known-answer vector of the BIP-340 and BIP-360 reference implementations', () => {
    const spend = waystoneRegtestSpend(hexToBytes(kat.publicKey));
    expect(bytesToHex(spend.tree.merkleRoot)).toBe(kat.merkleRoot);
    expect(spend.address).toBe(kat.address);
    expect(bytesToHex(spend.scriptPubKey)).toBe(kat.scriptPubKey);
    expect(bytesToHex(serializeRawTx(spend.tx))).toBe(kat.unsignedTx);
    expect(bytesToHex(spend.sigHash)).toBe(kat.sigHash);
    expect(spend.tree.leaves.map((leaf) => bytesToHex(leaf.controlBlock))).toEqual(
      kat.leaves.map((leaf) => leaf.controlBlock),
    );
    expect(spend.prevouts).toEqual([{ amount: WAYSTONE_REGTEST_PREVOUT_SATS, script: spend.scriptPubKey }]);
    expect(spend.tx.outputs[0].amount).toBe(WAYSTONE_REGTEST_OUTPUT_SATS);

    const leaf = spend.tree.leaves[0];
    const witness = [hexToBytes(kat.signatureAuxZero), leaf.script, leaf.controlBlock];
    const signed = { ...spend.tx, inputs: [{ ...spend.tx.inputs[0], witness }] };
    expect(checkP2mrInput(signed, 0, spend.prevouts)).toMatchObject({ valid: true });
  });
});

describe('package boundary', () => {
  it('depends on no other DFX package and on no React', () => {
    const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
    const names = ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies'].flatMap((field) =>
      Object.keys(manifest[field] ?? {}),
    );
    expect(names.filter((name) => name.startsWith('@dfx.swiss/') || name.startsWith('react'))).toEqual([]);
  });

  it('compares bytes by length and content', () => {
    expect(equalBytes(Uint8Array.of(1, 2), Uint8Array.of(1, 2))).toBe(true);
    expect(equalBytes(Uint8Array.of(1, 2), Uint8Array.of(1, 3))).toBe(false);
    expect(equalBytes(Uint8Array.of(1), Uint8Array.of(1, 2))).toBe(false);
  });

  it('throws its own error type', () => {
    const error = new WaystoneError('p2mr-empty-tree', undefined, { cause: 'x' });
    expect(error.message).toBe('p2mr-empty-tree');
    expect(error.name).toBe('WaystoneError');
    expect(isWaystoneError(error)).toBe(true);
    expect(isWaystoneError(error, 'p2mr-empty-tree')).toBe(true);
    expect(isWaystoneError(error, 'other')).toBe(false);
    expect(isWaystoneError(new Error('x'))).toBe(false);
  });
});
