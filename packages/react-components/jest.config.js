const path = require('path');

// The workspace root holds React 17 for Storybook, which hoisted libraries such as react-hook-form would resolve.
// Every import of React and React DOM therefore goes to the copy this package resolves (React 18 from the lock file).
const dir = (pkg) => path.dirname(require.resolve(`${pkg}/package.json`, { paths: [__dirname] }));
const REACT = dir('react');
const REACT_DOM = dir('react-dom');

// Component tests render into jsdom. No coverage gate here (CONTRIBUTING.md, "Tests"): the gate covers core, react
// and wallet; a file under test in this package is still expected to be covered completely by its test.
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'jsdom',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts?(x)'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }],
  },
  moduleNameMapper: {
    '^react$': REACT,
    '^react/(.*)$': `${REACT}/$1`,
    '^react-dom$': REACT_DOM,
    '^react-dom/(.*)$': `${REACT_DOM}/$1`,
  },
  coverageReporters: ['text', 'text-summary'],
};
