import { createElement, version } from 'react';
import { renderToString } from 'react-dom/server';
import { AuthContextProvider, useAuthContext } from '../contexts/auth.context';

// Runs with the React of the lock file (18) in `npm test` and with React 19 in scripts/check-react-19.sh, which sets
// EXPECTED_REACT_MAJOR. Unlike the hook tests, nothing here mocks React: the provider renders through react-dom.
describe('real React', () => {
  it('runs on the expected React major', () => {
    expect(version.split('.')[0]).toBe(process.env.EXPECTED_REACT_MAJOR ?? '18');
  });

  it('renders a context provider and hands its value to a consumer', () => {
    function Consumer() {
      const { isLoggedIn, isInitialized, session } = useAuthContext();
      return createElement('span', null, `${isLoggedIn}|${isInitialized}|${session === undefined}`);
    }

    expect(renderToString(createElement(AuthContextProvider, null, createElement(Consumer)))).toBe(
      '<span>false|false|true</span>',
    );
  });
});
