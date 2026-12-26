module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  // tsconfig.test.json sets isolatedModules, so ts-jest only transpiles each file; the `test` script type-checks the
  // sources and tests once with `tsc -p tsconfig.test.json --noEmit --isolatedModules false` before Jest runs.
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }],
  },
  moduleNameMapper: {
    '^@noble/curves/secp256k1$': '@noble/curves/secp256k1.js',
  },
};
