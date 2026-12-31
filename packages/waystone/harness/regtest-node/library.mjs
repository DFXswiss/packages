// Checks every case of ../fixtures/wayscript-cases.json with a built @dfx.swiss/waystone: its verdict on each input, and the
// rule it names for each refusal, must be the ones the node has. DRAFT rules, not Bitcoin consensus.
//
//   node library.mjs PACKAGE     PACKAGE is the directory packages/waystone of DFXswiss/packages after `npm run build`
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { LIBRARY_ERRORS } from './library-errors.mjs';

if (!process.argv[2]) throw new Error('usage: node library.mjs PACKAGE');
const library = createRequire(import.meta.url)(resolve(process.argv[2]));
const { cases } = JSON.parse(readFileSync(new URL('../fixtures/wayscript-cases.json', import.meta.url), 'utf8'));
const shrincs = await library.loadShrincs();

const failures = [];
for (const c of cases) {
  const tx = library.parseRawTx(library.hexToBytes(c.tx));
  if (library.bytesToHex(library.serializeRawTx(tx)) !== c.tx) failures.push(`${c.id}: the library serializes another transaction`);
  const prevouts = c.prevouts.map(({ amountSats, scriptPubKey }) => ({ amount: BigInt(amountSats), script: library.hexToBytes(scriptPubKey) }));
  prevouts.forEach((_, index) => {
    const check = library.checkP2mrInput(tx, index, prevouts, shrincs);
    // An output that is no P2MR output is not a matter of these rules; the library says so, the node lets it pass.
    const answer = check.valid || check.error === 'not-p2mr-output' ? 'valid' : check.error;
    const expect = index === c.input ? c.expect : 'valid';
    const agrees = expect === 'valid' ? answer === 'valid' : LIBRARY_ERRORS[answer]?.includes(expect);
    if (!agrees) failures.push(`${c.id} (${c.rule}), input ${index}: expected ${expect}, the library says ${answer}`);
  });
}
if (failures.length > 0) {
  console.error(`${failures.length} differences:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`== library: ${cases.length} cases as expected`);
