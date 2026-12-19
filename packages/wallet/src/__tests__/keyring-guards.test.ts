import { HDKey } from '@scure/bip32';
import { KeyRing, findBitcoinKeyByHash, withPrivateKey } from '../derivation/keyring';
import { WalletError } from '../util/errors';
import fixture from './fixtures/derivation-v1.json';

/** The guards of the key ring that only a broken BIP-32 library or a bad caller reaches. */

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError);
    return (error as WalletError).code;
  }
  throw new Error('expected a WalletError');
}

const ring = () => KeyRing.fromMnemonic(fixture.vectors[0].mnemonic, { bitcoinNetwork: 'testnet4' });

afterEach(() => jest.restoreAllMocks());

describe('findBitcoinKeyByHash', () => {
  it.each([0, -1, 1.5, 10_001, Number.NaN])('refuses the address scan %p', (scan) => {
    expect(codeOf(() => findBitcoinKeyByHash(ring(), new Uint8Array(20), scan))).toBe('invalid-derivation-path');
  });

  it('answers undefined for a key hash that is not 20 bytes, without deriving', () => {
    const keys = ring();
    const derive = jest.spyOn(keys, 'bitcoinAddress');
    expect(findBitcoinKeyByHash(keys, new Uint8Array(32), 1)).toBeUndefined();
    expect(derive).not.toHaveBeenCalled();
  });

  it('accepts the smallest scan and finds nothing for a foreign key hash', () => {
    expect(findBitcoinKeyByHash(ring(), new Uint8Array(20), 1)).toBeUndefined();
  });
});

describe('a derived node without key material', () => {
  it('withPrivateKey refuses a node without a private key and calls nothing', () => {
    const keys = ring();
    jest
      .spyOn(HDKey.prototype, 'derive')
      .mockReturnValueOnce({ privateKey: null, wipePrivateData: () => undefined } as unknown as HDKey);
    const use = jest.fn();
    expect(codeOf(() => withPrivateKey(keys, { family: 'spark' }, use))).toBe('key-unavailable');
    expect(use).not.toHaveBeenCalled();
  });

  it('sparkIdentity refuses a node without a public key', () => {
    const keys = ring();
    jest
      .spyOn(HDKey.prototype, 'derive')
      .mockReturnValueOnce({ publicKey: null, wipePrivateData: () => undefined } as unknown as HDKey);
    expect(codeOf(() => keys.sparkIdentity())).toBe('key-unavailable');
  });
});
