// EXPERIMENTAL Waystone live harness: sets wallet-api's switch waystoneRegtest in the harness's own copy of the loc
// configuration (src/config/environments/loc.ts before the build, dist/config/environments/loc.js to switch it later).
// It never touches a repository checkout of a person: run-live.sh calls it only on the copy under its state directory.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SWITCH = /(\bwaystoneRegtest\s*:\s*)(true|false|!0|!1)/g;

/** The text with the switch set to `on`; throws unless the text holds the switch exactly once. */
export function setWaystoneSwitch(text, on) {
  const matches = text.match(SWITCH) ?? [];
  if (matches.length !== 1) throw new Error(`waystoneRegtest found ${matches.length} times, expected once`);
  return text.replace(SWITCH, `$1${on ? 'true' : 'false'}`);
}

/** Whether the switch reads on in the text (true, or the minified !0). */
export function readWaystoneSwitch(text) {
  const matches = [...text.matchAll(SWITCH)];
  if (matches.length !== 1) throw new Error(`waystoneRegtest found ${matches.length} times, expected once`);
  return matches[0][2] === 'true' || matches[0][2] === '!0';
}

/** CLI: `node switch.mjs <file> on|off|read`; prints the position after the call. */
export function main(argv, io = { readFileSync, writeFileSync, log: console.log }) {
  const [file, action] = argv;
  if (!file || !['on', 'off', 'read'].includes(action)) throw new Error('usage: switch.mjs <file> on|off|read');
  const text = io.readFileSync(file, 'utf8');
  if (action !== 'read') io.writeFileSync(file, setWaystoneSwitch(text, action === 'on'));
  const position = action === 'read' ? readWaystoneSwitch(text) : action === 'on';
  io.log(`waystoneRegtest ${position ? 'on' : 'off'} in ${file}`);
  return position;
}

// The entry point only; the tests run it as a process (test/switch.test.mjs).
/* node:coverage ignore next 3 */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
