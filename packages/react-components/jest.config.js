const path = require('path');

// The workspace root holds React 17 for Storybook, which hoisted libraries such as react-hook-form would resolve.
// Every import of React and React DOM therefore goes to the copy this package resolves (React 18 from the lock file).
const dir = (pkg) => path.dirname(require.resolve(`${pkg}/package.json`, { paths: [__dirname] }));
const REACT = dir('react');
const REACT_DOM = dir('react-dom');

// Component tests render into jsdom. They run on the Jest 27 that react-scripts already installs (hoisted to the
// root), with babel-jest, so the tests add no package to the lock file; the `test` script type-checks them with
// tsc first (tsconfig.test.json). No coverage gate here (CONTRIBUTING.md, "Tests"): the gate covers core, react and
// wallet; a file under test in this package is still expected to be covered completely by its test.
module.exports = {
  testEnvironment: 'jsdom',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts?(x)'],
  transform: {
    '^.+\\.tsx?$': [
      'babel-jest',
      {
        babelrc: false,
        configFile: false,
        presets: [
          ['@babel/preset-env', { targets: { node: 'current' } }],
          ['@babel/preset-react', { runtime: 'automatic' }],
          '@babel/preset-typescript',
        ],
      },
    ],
  },
  moduleNameMapper: {
    '^react$': REACT,
    '^react/(.*)$': `${REACT}/$1`,
    '^react-dom$': REACT_DOM,
    '^react-dom/(.*)$': `${REACT_DOM}/$1`,
  },
  coverageReporters: ['text', 'text-summary'],
};
