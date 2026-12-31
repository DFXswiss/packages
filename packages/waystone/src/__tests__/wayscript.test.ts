import { runInNewContext } from 'vm';
import {
  executeWayscript,
  hexToBytes,
  isWayscriptHashType,
  isWayscriptPublicKey,
  loadShrincs,
  parseRawTx,
  signWayscriptInput,
  splitWayscriptSignature,
  WAYSCRIPT_COMPONENTS,
  WAYSCRIPT_KEY_TYPES,
  wayscriptChecksigScript,
  wayscriptKeyType,
  wayscriptPublicKey,
  wayscriptPublicKeyOf,
  wayscriptSigMsg,
  wayscriptSignatureCost,
  type Shrincs,
} from '../index';
import { verifyWayscriptSignature } from '../wayscript/signature';
import { wayscriptSigHash } from '../wayscript/signature-message';
import kat from './fixtures/wayscript-kat.json';
import { notBytes } from './helpers/not-bytes';

const coded = (code: string) => expect.objectContaining({ code });

describe('Wayscript key types', () => {
  it('defines the seven combinations with their sizes and costs', () => {
    expect(WAYSCRIPT_COMPONENTS.map(({ scheme, bit }) => [scheme, bit])).toEqual([
      ['secp256k1', 0x01],
      ['secp521r1', 0x02],
      ['shrincs', 0x40],
    ]);
    const table = WAYSCRIPT_KEY_TYPES.map((entry) => [
      entry.type,
      entry.name,
      entry.publicKeyBytes,
      entry.fixedSignatureBytes,
      entry.fixedCost,
      entry.hasShrincs,
    ]);
    expect(table).toEqual([
      [0x01, 'secp256k1', 33, 64, 50, false],
      [0x02, 'secp521r1', 67, 131, 131, false],
      [0x03, 'secp256k1+secp521r1', 99, 195, 181, false],
      [0x40, 'shrincs', 49, 0, 0, true],
      [0x41, 'secp256k1+shrincs', 81, 64, 50, true],
      [0x42, 'secp521r1+shrincs', 115, 131, 131, true],
      [0x43, 'secp256k1+secp521r1+shrincs', 147, 195, 181, true],
    ]);
    for (const type of [0x00, 0x04, 0x05, 0x44, 0x80, 0xff]) expect(wayscriptKeyType(type)).toBeUndefined();
  });

  it('costs the sum of the components, SHRINCS its own size', () => {
    expect(wayscriptSignatureCost(0x01, 65)).toBe(50);
    expect(wayscriptSignatureCost(0x03, 196)).toBe(181);
    expect(wayscriptSignatureCost(0x40, 5778)).toBe(5777);
    expect(wayscriptSignatureCost(0x43, 5973)).toBe(50 + 131 + 5777);
    expect(wayscriptSignatureCost(0x43, 195 + 548 + 1)).toBe(50 + 131 + 548);
    expect(wayscriptSignatureCost(0x05, 6000)).toBe(0);
  });

  it('builds only public keys a wallet may use', () => {
    const triple = hexToBytes(kat.signing[6].publicKey);
    expect(isWayscriptPublicKey(triple)).toBe(true);
    expect(isWayscriptPublicKey(triple.subarray(1))).toBe(false);
    expect(isWayscriptPublicKey(Uint8Array.of(0x05, ...triple.subarray(1, 33)))).toBe(false);
    expect(isWayscriptPublicKey('key' as unknown as Uint8Array)).toBe(false);
    for (const [, other] of notBytes(triple.length)) expect(isWayscriptPublicKey(other)).toBe(false);
    const offCurve = triple.slice();
    offCurve.fill(0xff, 1, 33);
    expect(isWayscriptPublicKey(offCurve)).toBe(false);
    const badHeader = triple.slice();
    badHeader[33] = 0x10;
    expect(isWayscriptPublicKey(badHeader)).toBe(false);

    const invalid = coded('wayscript-invalid-key');
    expect(() => wayscriptChecksigScript(offCurve)).toThrow(invalid);
    expect(() => wayscriptPublicKey(0x04, {})).toThrow(invalid);
    expect(() => wayscriptPublicKey(0x01, {})).toThrow(invalid);
    expect(() => wayscriptPublicKey(0x01, { secp256k1: new Uint8Array(31) })).toThrow(invalid);
    expect(() => wayscriptPublicKey(0x01, { secp256k1: new Uint8Array(32).fill(0xff) })).toThrow(invalid);
    expect(() => wayscriptPublicKeyOf(0x05, {})).toThrow(invalid);
    expect(() => wayscriptPublicKeyOf(0x03, { secp256k1: new Uint8Array(32).fill(1) })).toThrow(invalid);
    expect(() => wayscriptPublicKeyOf(0x40, {})).toThrow(invalid);
  });

  it('splits a signature by the sizes of its components', () => {
    const hybrid = WAYSCRIPT_KEY_TYPES[2];
    const triple = WAYSCRIPT_KEY_TYPES[6];
    expect(splitWayscriptSignature(hybrid, new Uint8Array(195))?.map((part) => part.length)).toEqual([64, 131]);
    expect(splitWayscriptSignature(hybrid, new Uint8Array(194))).toBeUndefined();
    expect(splitWayscriptSignature(hybrid, new Uint8Array(196))).toBeUndefined();
    expect(splitWayscriptSignature(triple, new Uint8Array(195))?.map((part) => part.length)).toEqual([64, 131, 0]);
    expect(splitWayscriptSignature(triple, new Uint8Array(795))?.map((part) => part.length)).toEqual([64, 131, 600]);
  });
});

describe('Wayscript signature message and signing', () => {
  const entry = kat.signing[0];
  const tx = parseRawTx(hexToBytes(entry.tx));
  tx.inputs[0].witness = [];
  const input = {
    tx,
    inputIndex: 0,
    prevouts: [{ amount: 100_000n, script: hexToBytes(entry.scriptPubKey) }],
    hashType: 0x01,
    leafHash: hexToBytes(entry.leafHash),
    controlBlock: hexToBytes(entry.controlBlock),
    publicKey: hexToBytes(entry.publicKey),
  };
  const annex = Uint8Array.of(0x50, 1);
  let shrincs: Shrincs;
  beforeAll(async () => {
    shrincs = await loadShrincs();
  });

  it('refuses what has no message', () => {
    expect(() => wayscriptSigMsg({ ...input, hashType: 0x00 })).toThrow(coded('wayscript-invalid-hash-type'));
    expect(() => wayscriptSigMsg({ ...input, prevouts: [] })).toThrow(coded('p2mr-invalid-prevouts'));
    for (const inputIndex of [-1, 1, 0.5]) {
      expect(() => wayscriptSigMsg({ ...input, inputIndex })).toThrow(coded('p2mr-invalid-input-index'));
    }
    expect(isWayscriptHashType(0x03, tx, 0)).toBe(true);
    expect(isWayscriptHashType(0x03, tx, 1)).toBe(false);
  });

  it('takes the annexes a signer announces like those of the witnesses', () => {
    const announced = wayscriptSigMsg({ ...input, annexes: [annex] });
    const witness = [new Uint8Array(65), hexToBytes(entry.script), input.controlBlock, annex];
    expect(wayscriptSigMsg({ ...input, tx: { ...tx, inputs: [{ ...tx.inputs[0], witness }] } })).toEqual(announced);
    expect(wayscriptSigMsg({ ...input, annexes: [undefined] })).toEqual(wayscriptSigMsg(input));
    const invalid = coded('wayscript-invalid-annex');
    expect(() => wayscriptSigMsg({ ...input, annexes: [Uint8Array.of(0x51)] })).toThrow(invalid);
    expect(() => wayscriptSigMsg({ ...input, annexes: [annex, annex] })).toThrow(invalid);
    const taproot = [{ amount: 1n, script: hexToBytes(`5120${'11'.repeat(32)}`) }];
    expect(() => wayscriptSigMsg({ ...input, prevouts: taproot, annexes: [annex] })).toThrow(invalid);
  });

  it('refuses keys that do not fit the public key', () => {
    const invalid = coded('wayscript-invalid-key');
    const keys = { secp256k1: hexToBytes(entry.secretKeys.secp256k1 as string) };
    expect(signWayscriptInput({ ...input, keys, shrincs })).toHaveLength(65);
    expect(() => signWayscriptInput({ ...input, keys: {}, shrincs })).toThrow(invalid);
    expect(() => signWayscriptInput({ ...input, publicKey: Uint8Array.of(0x04), keys, shrincs })).toThrow(invalid);
    expect(() => signWayscriptInput({ ...input, publicKey: Uint8Array.of(0x01), keys, shrincs })).toThrow(invalid);
  });

  it('refuses to sign with what only looks like a byte array, and verifies nothing of it', () => {
    const triple = kat.signing[6];
    const { secp256k1, secp521r1, shrincs: stateless } = triple.secretKeys;
    const keys = {
      secp256k1: hexToBytes(secp256k1 as string),
      secp521r1: hexToBytes(secp521r1 as string),
      shrincs: hexToBytes(stateless as string),
    };
    const own = { ...input, publicKey: hexToBytes(triple.publicKey) };
    const invalid = coded('wayscript-invalid-key');
    for (const scheme of ['secp256k1', 'secp521r1', 'shrincs'] as const) {
      for (const [, other] of notBytes(keys[scheme].length)) {
        expect(() => signWayscriptInput({ ...own, keys: { ...keys, [scheme]: other }, shrincs })).toThrow(invalid);
      }
    }
    for (const [, other] of notBytes(own.publicKey.length)) {
      expect(() => signWayscriptInput({ ...own, publicKey: other, keys, shrincs })).toThrow(invalid);
    }
    for (const [, other] of notBytes(32)) {
      const aux = coded('wayscript-invalid-aux');
      expect(() => signWayscriptInput({ ...own, keys, shrincs, auxRand: other })).toThrow(aux);
      expect(() => signWayscriptInput({ ...own, leafHash: other, keys, shrincs })).toThrow();
    }

    const keyType = WAYSCRIPT_KEY_TYPES[6];
    const message = wayscriptSigHash(own);
    const signature = signWayscriptInput({ ...own, keys, shrincs });
    const parts = splitWayscriptSignature(keyType, signature.subarray(0, -1)) as Uint8Array[];
    const verify = (publicKey: Uint8Array, signatures: Uint8Array[], m: Uint8Array) =>
      verifyWayscriptSignature(keyType, publicKey, signatures, m, shrincs);
    expect(verify(own.publicKey, parts, message)).toBe(true);
    const foreign = (bytes: Uint8Array) => (runInNewContext('Uint8Array') as Uint8ArrayConstructor).from(bytes);
    expect(verify(foreign(own.publicKey), parts.map(foreign), foreign(message))).toBe(true);
    for (const [, other] of notBytes(own.publicKey.length)) expect(verify(other, parts, message)).toBe(false);
    for (const [, other] of notBytes(32)) expect(verify(own.publicKey, parts, other)).toBe(false);
    parts.forEach((part, index) => {
      for (const [, other] of [...notBytes(part.length), ['a cut one', part.subarray(1)] as const]) {
        expect(verify(own.publicKey, Object.assign([...parts], { [index]: other }), message)).toBe(false);
      }
    });
    expect(verify(own.publicKey.subarray(1), parts, message)).toBe(false);
    expect(verify(own.publicKey, parts.slice(1), message)).toBe(false);
  });

  it.each(kat.signing.filter((item) => item.secretKeys.shrincs))(
    'signs nothing for key type $name with a SHRINCS key whose root was altered',
    (item) => {
      const part = (hex: string | undefined) => (hex === undefined ? undefined : hexToBytes(hex));
      const { secp256k1, secp521r1 } = item.secretKeys;
      const altered = hexToBytes(item.secretKeys.shrincs as string);
      altered[48] ^= 1;
      const keys = { secp256k1: part(secp256k1), secp521r1: part(secp521r1), shrincs: altered };
      expect(() => signWayscriptInput({ ...input, publicKey: hexToBytes(item.publicKey), keys, shrincs })).toThrow(
        coded('shrincs-invalid-key'),
      );
    },
  );

  it('keeps the state of nested conditions: only a branch whose conditions are all true runs', () => {
    const run = (script: string) =>
      executeWayscript({
        tx: { ...tx, inputs: [{ ...tx.inputs[0], witness: [] }] },
        inputIndex: 0,
        prevouts: input.prevouts,
        script: hexToBytes(script),
        stack: [],
        leafHash: input.leafHash,
        controlBlock: input.controlBlock,
        shrincs,
      });
    // 1 IF 0 IF RETURN ELSE 0 NOTIF 7 ELSE RETURN ENDIF ENDIF ELSE RETURN ENDIF
    expect(run('516300636a67006457676a6868676a68')).toBeUndefined();
    // 0 IF 1 IF RETURN ELSE RETURN ENDIF ELSE 1 ENDIF: neither branch of the inner condition runs.
    expect(run('006351636a676a68675168')).toBeUndefined();
    // OP_ELSE twice toggles twice.
    expect(run('5163516700675168')).toBe('clean-stack');
    expect(run('0063676a6768')).toBe('op-return');
  });
});
