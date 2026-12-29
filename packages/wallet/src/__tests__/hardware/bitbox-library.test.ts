import { secp256k1 } from '@noble/curves/secp256k1';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
import { BitBox02Signer } from '../../hardware/bitbox';
import { BitcoinSend, finalizeSignedBitcoinPsbt, signBitcoinPsbt } from '../../index';
import {
  ACCOUNT,
  BITBOX_LIBRARY_ERRORS,
  GATE,
  INFO,
  NOW,
  RING,
  SEND_PARAMS,
  deviceSignatures,
  fakeWalletApi,
  hostilePsbts,
  ownChangeAnswer,
  prepareAnswer,
  signContext,
} from './fixtures';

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

  it('has no error code the signer was not tested with', () => {
    const codes = run<string[]>(`
      const errors = await load('internal/errors.js');
      const names = Object.keys(errors).filter((name) => name.startsWith('CODE_'));
      // As they leave the library.
      return names.map((name) => errors.toPublicError(errors.makeError(errors[name], 'x')).code);`);
    expect(codes.sort()).toEqual(Object.keys(BITBOX_LIBRARY_ERRORS).sort());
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

  describe('a PSBT with derivations no check looked at', () => {
    /** What the library asks the device for: the paths of the inputs, and of the outputs it shows no screen for. */
    const asked = (psbt: string) =>
      run<{ inputs: number[][]; outputs: (number[] | null)[] }>(
        `
        const { parsePsbt, preparePsbt } = await load('internal/btc/psbt.js');
        const { makeSimpleScriptConfigWithKeypath } = await load('internal/btc/config.js');
        const { BTCScriptConfig_SimpleType } = await load('proto/gen/btc_pb.js');
        const config = makeSimpleScriptConfigWithKeypath(BTCScriptConfig_SimpleType.P2WPKH, input.account);
        const { transaction } = preparePsbt({ version: '9.29.0' }, input.fingerprint, parsePsbt(input.psbt), config);
        return {
          inputs: transaction.inputs.map(({ keypath }) => keypath.slice(3)),
          outputs: transaction.outputs.map((output) => (output.kind === 'internal' ? output.keypath.slice(3) : null)),
        };`,
        { psbt, fingerprint: INFO.fingerprint, account: [0x80000054, 0x80000001, 0x80000000] },
      );
    const CHECKED = {
      inputs: [
        [0, 0],
        [0, 1],
      ],
      outputs: [null, [1, 0]],
    };
    const hostile = hostilePsbts();

    /** A connected signer and every PSBT it handed to the library. */
    const connected = async () => {
      const btcSignPSBT = jest.fn(async (_coin: string, _psbt: string) => 'signed');
      const paired = {
        version: () => '9.29.0',
        rootFingerprint: async () => INFO.fingerprint,
        btcXpub: async () => INFO.xpub,
        btcSignPSBT,
        close: () => undefined,
      };
      const pairing = { getPairingCode: () => undefined, waitConfirm: async () => paired };
      const bitbox02ConnectAuto = async () => ({ unlockAndPair: async () => pairing });
      const bitbox = new BitBox02Signer({
        bitcoinNetwork: 'regtest',
        gate: GATE,
        imports: { bitbox: async () => ({ bitbox02ConnectAuto }) },
      });
      await bitbox.connect();
      return { bitbox, handed: () => btcSignPSBT.mock.calls.map(([, psbt]) => asked(psbt)) };
    };

    it.each(hostile)('asks the device for exactly what was checked: $name', async ({ psbt }) => {
      const { bitbox, handed } = await connected();
      await bitbox.signPsbt(psbt, signContext(prepareAnswer().psbt));
      expect(handed()).toEqual([CHECKED]);
    });

    it.each([
      ['the public account', ACCOUNT],
      ['the key ring', RING],
    ])('never hides the recipient of a payment as change, with %s as the account', async (_name, account) => {
      for (const named of [false, true]) {
        const { bitbox, handed } = await connected();
        const prepare = ownChangeAnswer(named);
        const { api } = fakeWalletApi(prepare);
        const send = new BitcoinSend({ api, account, signer: bitbox, now: NOW });
        const params = { ...SEND_PARAMS, destination: prepare.destination, amount: 'max' as const };
        const error = await send.send(params, () => true).catch((caught: unknown) => caught);
        expect(handed()).toEqual([]);
        expect(error).toMatchObject({ code: named ? 'prepare-mismatch' : 'missing-derivation' });
      }
      // Any other payment has its recipient on the screen, and only the change is taken for the device's own.
      const { bitbox, handed } = await connected();
      const { api } = fakeWalletApi(prepareAnswer());
      const send = new BitcoinSend({ api, account, signer: bitbox, now: NOW });
      // The stand-in signs nothing.
      await expect(send.send(SEND_PARAMS, () => true)).rejects.toMatchObject({ code: 'signed-psbt-mismatch' });
      expect(handed()).toEqual([CHECKED]);
    });

    it('would ask for something else with the PSBT as it came', () => {
      const [change, input, recipient] = hostile.map(({ psbt }) => psbt);
      expect(asked(change)).toEqual({ ...CHECKED, outputs: [null, [1, 9]] });
      expect(asked(input)).toEqual({
        ...CHECKED,
        inputs: [
          [0, 9],
          [0, 1],
        ],
      });
      // The payment itself would have no screen.
      expect(asked(recipient)).toEqual({
        ...CHECKED,
        outputs: [
          [1, 9],
          [1, 0],
        ],
      });
    });
  });

  describe('the handle of a connection', () => {
    const source = readFileSync(join(__dirname, '../../hardware/bitbox-hid.ts'), 'utf8');
    const compilerOptions = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 };
    const code = ts.transpileModule(source, { compilerOptions }).outputText;
    /** A page with one BitBox02 that speaks the library's framing; `answer(payload)` is what it says, if anything. */
    const PAGE = `
      const { BitBoxHid } = await import('data:text/javascript,' + encodeURIComponent(input.code));
      const { bitbox02ConnectAuto } = await load('index.js');
      const INFO = [7, ...new TextEncoder().encode('v9.29.0'), 0, 1, 0, 1];
      const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
      const listeners = new Set();
      const unplugged = new Set();
      let answer;
      const device = {
        vendorId: 0x03eb,
        productId: 0x2403,
        productName: 'BitBox02',
        opened: false,
        async open() {
          if (this.opened) throw new Error('The device is already open.');
          this.opened = true;
        },
        async close() { this.opened = false; },
        addEventListener: (type, listener) => listeners.add(listener),
        removeEventListener: (type, listener) => listeners.delete(listener),
        async sendReport(id, report) {
          const said = answer(report.slice(7, 7 + report[6]));
          if (!said) return;
          const packet = new Uint8Array(64);
          packet.set([0xff, 0, 0xff, 0, report[4], 0, said.length, ...said]);
          for (const listener of [...listeners]) listener({ data: new DataView(packet.buffer) });
        },
      };
      const hid = {
        getDevices: async () => [device],
        addEventListener: (type, listener) => unplugged.add(listener),
        removeEventListener: (type, listener) => unplugged.delete(listener),
      };
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { hid } });
      globalThis.localStorage = { getItem: () => null, setItem: () => undefined };`;

    it.each([
      ['stays open with the view of this package', true],
      ['is closed by the abandoned call without it', false],
    ])('the next connection after one given up before its pairing %s', (_name, view) => {
      const result = run<{ whileUsed: boolean; abandoned: string; afterwards: boolean }>(
        `${PAGE}
        const NOTREADY = [1];
        const NACK = [3];
        // The device waits for its password. A new connection forgets the request of the one before.
        let unlocking = false;
        answer = ([op]) => {
          if (op === 0x69) { unlocking = false; return INFO; }
          if (op === 0) unlocking = true;
          return unlocking ? NOTREADY : NACK;
        };
        const connect = (own) => (own ? own.connect(() => bitbox02ConnectAuto()) : bitbox02ConnectAuto());
        const first = input.view ? new BitBoxHid(() => undefined) : undefined;
        const unpaired = await connect(first);
        const abandoned = unpaired.unlockAndPair().then(() => 'paired', ({ code }) => code);
        await turn();
        if (first) await first.release();
        else await device.close();
        const second = input.view ? new BitBoxHid(() => undefined) : undefined;
        await connect(second);
        const whileUsed = device.opened;
        return { whileUsed, abandoned: await abandoned, afterwards: (await turn(), device.opened) };`,
        { code, view },
      );
      expect(result.whileUsed).toBe(true);
      expect(result.abandoned).not.toBe('paired');
      expect(result.afterwards).toBe(view);
    });

    it.each([
      ['v6.9.0', { code: 'version', message: 'firmware version >=7.0.0 required' }],
      // Old enough for the signer to refuse, not for the library to connect.
      ['v9.28.0', null],
    ])('says while it connects that firmware %s is too old for it, or connects', (firmware, refusal) => {
      const result = run<{ refusal: unknown; closed: number; opened: boolean }>(
        `${PAGE}
        const said = new TextEncoder().encode(input.firmware);
        answer = ([op]) => (op === 0x69 ? [said.length, ...said, 0, 1, 0, 1] : undefined);
        let closed = 0;
        const own = new BitBoxHid(() => closed++);
        const refusal = await own.connect(() => bitbox02ConnectAuto(() => closed++)).then(
          () => null,
          ({ code, message }) => ({ code, message }),
        );
        await own.release();
        return { refusal, closed, opened: device.opened };`,
        { code, firmware },
      );
      expect(result).toEqual({ refusal, closed: 0, opened: false });
    });

    it('reports an unplug while the first answer is still on its way, which the library does not', () => {
      const result = run<{ lost: number; library: number; listeners: number }>(
        `${PAGE}
        answer = () => undefined;
        let lost = 0;
        let library = 0;
        const own = new BitBoxHid(() => lost++);
        own.connect(() => bitbox02ConnectAuto(() => library++)).catch(() => undefined);
        await turn();
        for (const listener of [...unplugged]) listener({ device });
        await own.release();
        await turn();
        return { lost, library, listeners: listeners.size + unplugged.size };`,
        { code },
      );
      expect(result).toEqual({ lost: 1, library: 0, listeners: 0 });
    });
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
