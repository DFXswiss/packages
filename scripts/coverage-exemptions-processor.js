// Jest `testResultsProcessor` of core, react and wallet (CONTRIBUTING.md, "Coverage gate").
//
// The exemption lists in `packages/<name>/coverage-exemptions.js` may only shrink: a file leaves its list as soon as
// its tests cover it fully. This processor fails a coverage run when a listed file already reaches 100 % statements,
// branches, functions and lines, and names the entries to remove. It runs after the coverage reporter, so it sees the
// same numbers as the coverage table. Without coverage (`npx jest <file>`) there is no coverage map and it does nothing.
// A run over a subset of the tests only lowers coverage, so it never reports a file that the full run would keep.
const fs = require('fs');
const path = require('path');

// Jest reports real paths; resolve the checkout the same way so that a symlinked checkout still matches.
const PACKAGES = fs.realpathSync(path.join(__dirname, '..', 'packages'));
const METRICS = ['statements', 'branches', 'functions', 'lines'];

/** Absolute path of every listed exemption, mapped to `packages/<name>/coverage-exemptions.js: <entry>`. */
function listedExemptions() {
  const listed = new Map();
  for (const name of fs.readdirSync(PACKAGES)) {
    const file = path.join(PACKAGES, name, 'coverage-exemptions.js');
    if (!fs.existsSync(file)) continue;
    for (const entry of require(file)) {
      listed.set(path.join(PACKAGES, name, entry), `packages/${name}/coverage-exemptions.js: ${entry}`);
    }
  }
  return listed;
}

/** The listed exemptions whose file is fully covered in `coverageMap`. */
function fullyCoveredExemptions(coverageMap) {
  const listed = listedExemptions();
  return coverageMap
    .files()
    .filter((file) => listed.has(file))
    .filter((file) => {
      const summary = coverageMap.fileCoverageFor(file).toSummary();
      return METRICS.every((metric) => summary[metric].pct === 100);
    })
    .map((file) => listed.get(file))
    .sort();
}

module.exports = (results) => {
  if (!results.coverageMap) return results;
  const covered = fullyCoveredExemptions(results.coverageMap);
  if (covered.length) {
    process.stderr.write(
      `\nCoverage gate: these files reach 100 % on every metric and must be removed from their exemption list:\n` +
        covered.map((entry) => `  ${entry}\n`).join(''),
    );
    results.success = false;
  }
  return results;
};

module.exports.fullyCoveredExemptions = fullyCoveredExemptions;
