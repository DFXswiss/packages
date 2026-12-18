// Coverage gate (CONTRIBUTING.md): 100 % on every metric from the first commit. `npm test` runs `jest --coverage`;
// a plain `npx jest <file>` skips coverage and the gate. The package has no coverage exemptions.
const FULL = { statements: 100, branches: 100, functions: 100, lines: 100 };

module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  // tsconfig.test.json sets isolatedModules, so ts-jest only transpiles; `npm run build` type-checks.
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }],
  },
  // `index.ts` only re-exports.
  collectCoverageFrom: ['src/**/*.ts', '!src/**/__tests__/**', '!src/index.ts'],
  coverageReporters: ['text', 'text-summary'],
  coverageThreshold: { global: FULL },
};
