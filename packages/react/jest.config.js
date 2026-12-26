const fs = require('fs');
const path = require('path');
const exemptions = require('./coverage-exemptions');

// Coverage gate (CONTRIBUTING.md): 100 % on every metric. `npm test` runs `jest --coverage`, so the gate holds
// in CI and locally; a plain `npx jest <file>` skips coverage and the gate.
const FULL = { statements: 100, branches: 100, functions: 100, lines: 100 };
// Exempt files keep their own threshold group so that they are reported but not counted in `global`.
const REPORTED_ONLY = { statements: 0, branches: 0, functions: 0, lines: 0 };

// An exemption must name an existing source file; fail with a clear message instead of a Jest "not found".
const missing = exemptions.filter((file) => !fs.existsSync(path.join(__dirname, file)));
if (missing.length) throw new Error(`coverage-exemptions.js names missing files: ${missing.join(', ')}`);

module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  // tsconfig.test.json sets isolatedModules, so ts-jest only transpiles each file; the `test` script type-checks the
  // sources and tests once with `tsc -p tsconfig.test.json --noEmit --isolatedModules false` before Jest runs.
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }],
  },
  // Workspace package ships ESM dist; map to TS source so ts-jest can compile it.
  moduleNameMapper: {
    '^@dfx.swiss/core$': '<rootDir>/../core/src/index.ts',
  },
  // Every source file counts, also files no test imports. Excluded are the modules that only re-export
  // @dfx.swiss/core (gated in that package): `index.ts`, `definitions/`, `utils.ts` and `validations.ts`.
  collectCoverageFrom: [
    'src/**/*.{ts,tsx}',
    '!src/**/__tests__/**',
    '!src/index.ts',
    '!src/definitions/**',
    '!src/utils.ts',
    '!src/validations.ts',
  ],
  coverageReporters: ['text', 'text-summary'],
  coverageThreshold: {
    global: FULL,
    ...Object.fromEntries(exemptions.map((file) => [path.join(__dirname, file), REPORTED_ONLY])),
  },
  // Fails the coverage run while an exempt file already reaches 100 % on every metric: the list only shrinks.
  testResultsProcessor: path.join(__dirname, '../../scripts/coverage-exemptions-processor.js'),
};
