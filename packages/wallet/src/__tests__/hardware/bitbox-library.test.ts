import { secp256k1 } from '@noble/curves/secp256k1';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { finalizeSignedBitcoinPsbt, signBitcoinPsbt } from '../../index';
import { ACCOUNT, INFO, RING, deviceSignatures, prepareAnswer } from './fixtures';

/**
 * The installed `@bitboxswiss/bitbox-api` itself, not a stand-in. It is an ES module, which this Jest setup cannot load,
 * so it runs unchanged in a Node process of its own.
 */
const LIBRARY = join(__dirname, '../../../../../node_modules/@bitboxswiss/bitbox-api');
const version = (path: string) => JSON.parse(readFileSync(join(LIBRARY, path, 'package.json'), 'utf8')).version;

/** Runs `body`, an async function body with `input` and `load(module)`, and answers what it returns. */
function run<T>(body: string, input: unknown = null): T {
  const script = `
    import { readFileSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const input = JSON.parse(readFileSync(0, 'utf8'));
    const load = (path) => import(pathToFileURL(${JSON.stringify(LIBRARY)} + '/dist/' + path));
    const result = await (async () => { ${body} })();
    process.stdout.write(JSON.stringify(result));`;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
  return JSON.parse(output) as T;
}

describe('@bitboxswiss/bitbox-api', () => {
  it('is the pinned version, on a bitcoinjs-lib without GHSA-8vv3-6qpc-gpw6', () => {
    expect(version('.')).toBe('0.4.0');
    // The library asks for exactly 7.0.1, which has the advisory; the root package.json overrides it (fixed in 7.0.2).
    const [major, minor, patch] = version('node_modules/bitcoinjs-lib').split('.').map(Number);
    expect(major).toBe(7);
    expect(minor > 0 || patch >= 2).toBe(true);
  });

  it('has every function the signer calls', () => {
    const methods = run<string[]>(`
      const library = await load('index.js');
      return [
        typeof library.bitbox02ConnectAuto,
        ...['BitBox', 'PairingBitBox', 'PairedBitBox'].flatMap((name) =>
          Object.getOwnPropertyNames(library[name].prototype).map((method) => name + '.' + method)),
      ];`);
    expect(methods).toEqual(
      expect.arrayContaining([
        'function',
        'BitBox.unlockAndPair',
        'PairingBitBox.getPairingCode',
        'PairingBitBox.waitConfirm',
        'PairedBitBox.version',
        'PairedBitBox.rootFingerprint',
        'PairedBitBox.btcXpub',
        'PairedBitBox.btcAddress',
        'PairedBitBox.btcSignPSBT',
        'PairedBitBox.btcSignMessage',
        'PairedBitBox.close',
      ]),
    );
  });

  it('reads a checked PSBT and answers one with the signatures, from which the same transaction is made', () => {
    const { psbt } = prepareAnswer();
    const signatures = deviceSignatures(psbt).map(({ signature }) =>
      Array.from(secp256k1.Signature.fromDER(signature.subarray(0, -1)).toCompactRawBytes()),
    );
    const signed = run<{ psbt: string; keypaths: number[][]; kinds: string[] }>(
      `
      const { parsePsbt, preparePsbt, addSignatures } = await load('internal/btc/psbt.js');
      const { makeSimpleScriptConfigWithKeypath } = await load('internal/btc/config.js');
      const { BTCScriptConfig_SimpleType } = await load('proto/gen/btc_pb.js');
      const config = makeSimpleScriptConfigWithKeypath(BTCScriptConfig_SimpleType.P2WPKH, input.account);
      const prepared = preparePsbt({ version: '9.29.0' }, input.fingerprint, parsePsbt(input.psbt), config);
      return {
        psbt: addSignatures(prepared, input.signatures.map((signature) => Uint8Array.from(signature))),
        keypaths: prepared.transaction.inputs.map((entry) => entry.keypath),
        kinds: prepared.transaction.outputs.map((output) => output.kind),
      };`,
      { psbt, signatures, fingerprint: INFO.fingerprint, account: [0x80000054, 0x80000001, 0x80000000] },
    );
    expect(signed.keypaths).toEqual([
      [0x80000054, 0x80000001, 0x80000000, 0, 0],
      [0x80000054, 0x80000001, 0x80000000, 0, 1],
    ]);
    // The device shows the recipient and takes the change as its own.
    expect(signed.kinds).toEqual(['external', 'internal']);
    expect(finalizeSignedBitcoinPsbt(ACCOUNT, psbt, signed.psbt).hex).toBe(signBitcoinPsbt(RING, psbt).hex);
  });

  it('keeps the pairing entry of bitbox-api 0.13 in the browser: same name, same form', () => {
    const entry = {
      app_static_privkey: Array.from({ length: 32 }, (_, i) => i),
      device_static_pubkeys: [Array.from({ length: 32 }, (_, i) => 255 - i)],
    };
    const result = run<{ known: boolean; read: string[]; stored: [string, string][] }>(
      `
      const read = [];
      const stored = [];
      globalThis.localStorage = {
        getItem: (key) => { read.push(key); return JSON.stringify(input); },
        setItem: (key, value) => stored.push([key, value]),
      };
      const { defaultNoiseConfig, containsDeviceStaticPubkey } = await load('internal/noise-config.js');
      const config = defaultNoiseConfig();
      const data = config.read();
      config.store(data);
      return {
        known: containsDeviceStaticPubkey(data, Uint8Array.from(input.device_static_pubkeys[0])),
        read,
        stored,
      };`,
      entry,
    );
    // A browser paired with the old library finds its device again, so no new pairing is asked for.
    expect(result.known).toBe(true);
    expect(result.read).toEqual(['bitbox02Config']);
    expect(result.stored).toEqual([['bitbox02Config', JSON.stringify(entry)]]);
  });
});
