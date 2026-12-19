// node:test of lib/switch.mjs: the switch of wallet-api's loc configuration in the source (TS) and in the build (JS).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, readWaystoneSwitch, setWaystoneSwitch } from '../lib/switch.mjs';

const SCRIPT = fileURLToPath(new URL('../lib/switch.mjs', import.meta.url));
const TS = `export const LocEnvironment = {
  walletFeatures: {
    walletSettings: false, // GET and POST /v1/wallet/settings
    waystoneRegtest: false, // POST /v1/wallet/waystone/regtest/*
  },
};
`;
const JS = 'exports.LocEnvironment={walletFeatures:{walletSettings:!1,waystoneRegtest:!1}};';

test('setWaystoneSwitch sets only the switch, in TS and in built JS', () => {
  const on = setWaystoneSwitch(TS, true);
  assert.equal(on, TS.replace('waystoneRegtest: false', 'waystoneRegtest: true'));
  assert.equal(readWaystoneSwitch(on), true);
  assert.equal(setWaystoneSwitch(on, false), TS);
  assert.equal(readWaystoneSwitch(TS), false);
  const jsOn = setWaystoneSwitch(JS, true);
  assert.equal(jsOn, 'exports.LocEnvironment={walletFeatures:{walletSettings:!1,waystoneRegtest:true}};');
  assert.equal(readWaystoneSwitch(JS), false);
  assert.equal(readWaystoneSwitch(JS.replace('waystoneRegtest:!1', 'waystoneRegtest:!0')), true);
});

test('the switch must be there exactly once', () => {
  assert.throws(() => setWaystoneSwitch('walletSettings: true', true), /found 0 times/);
  assert.throws(() => setWaystoneSwitch(`${TS}${TS}`, true), /found 2 times/);
  assert.throws(() => readWaystoneSwitch('nothing'), /found 0 times/);
  // A longer name that only ends in the switch's name is not the switch.
  assert.throws(() => setWaystoneSwitch('xwaystoneRegtest: true', true), /found 0 times/);
});

test('main writes the file and reports the position', () => {
  const files = new Map([['loc.ts', TS]]);
  const lines = [];
  const io = {
    readFileSync: (file) => files.get(file),
    writeFileSync: (file, text) => files.set(file, text),
    log: (line) => lines.push(line),
  };
  assert.equal(main(['loc.ts', 'on'], io), true);
  assert.equal(readWaystoneSwitch(files.get('loc.ts')), true);
  assert.equal(main(['loc.ts', 'read'], io), true);
  assert.equal(main(['loc.ts', 'off'], io), false);
  assert.equal(files.get('loc.ts'), TS);
  assert.deepEqual(lines, [
    'waystoneRegtest on in loc.ts',
    'waystoneRegtest on in loc.ts',
    'waystoneRegtest off in loc.ts',
  ]);
  assert.throws(() => main([], io), /usage/);
  assert.throws(() => main(['loc.ts', 'maybe'], io), /usage/);
});

test('the script switches a file on disk', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'waystone-switch-')), 'loc.ts');
  writeFileSync(file, TS);
  const out = execFileSync(process.execPath, [SCRIPT, file, 'on'], { encoding: 'utf8' });
  assert.equal(out.trim(), `waystoneRegtest on in ${file}`);
  assert.equal(readWaystoneSwitch(readFileSync(file, 'utf8')), true);
});
