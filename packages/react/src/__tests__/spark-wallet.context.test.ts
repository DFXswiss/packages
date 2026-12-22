import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { AuthContextProvider } from '../contexts/auth.context';
import { SparkWalletContextProvider, useSparkWallet, useSparkWalletContext, type SparkWalletSession } from '../index';

// Nothing here mocks React: the provider and the hook render through react-dom (React 18 in `npm test`, React 19 in
// scripts/check-react-19.sh). Effects do not run on the server, so the state is the one the store starts with.
function session(status: 'running' | 'stopped'): SparkWalletSession {
  return {
    sessionState: status === 'running' ? { status, attempt: 0 } : { status, attempt: 0, error: 'locked' },
    on: () => () => undefined,
    state: async () => ({ session: null, wallet: { status: 'idle', errorCode: null, balanceSats: 1, syncedAt: null } }),
    payments: async () => ({ payments: [] }),
    receive: () => Promise.reject(new Error('not used')),
    send: () => Promise.reject(new Error('not used')),
    readSend: () => Promise.reject(new Error('not used')),
    followSend: () => Promise.reject(new Error('not used')),
    renewSend: () => Promise.reject(new Error('not used')),
    sends: () => Promise.resolve({ sends: [] }),
    declineSend: () => Promise.reject(new Error('not used')),
    followReceive: () => Promise.reject(new Error('not used')),
  };
}

describe('SparkWalletContextProvider with real React', () => {
  it('hands the wallet of a session to every consumer below it', () => {
    function Consumer() {
      const wallet = useSparkWalletContext();
      return createElement(
        'span',
        null,
        [wallet.session.status, wallet.session.stopReason, wallet.sending.stage, typeof wallet.send].join('|'),
      );
    }

    const tree = createElement(
      AuthContextProvider,
      null,
      createElement(
        SparkWalletContextProvider,
        {
          session: session('stopped'),
          sessionToken: 'wallet-token',
          refreshMs: 0,
        },
        createElement(Consumer),
        createElement(Consumer),
      ),
    );
    expect(renderToString(tree)).toBe(
      '<span>stopped|locked|idle|function</span><span>stopped|locked|idle|function</span>',
    );
  });

  it('renders a screen that uses the hook itself, and one without a session', () => {
    function Screen(props: { session?: SparkWalletSession }) {
      const wallet = useSparkWallet(props.session, {});
      return createElement('p', null, `${wallet.session.status}:${wallet.balance.sats}:${wallet.receiving.status}`);
    }

    const tree = createElement(
      AuthContextProvider,
      null,
      createElement(Screen, { session: session('running') }),
      createElement(Screen),
    );
    expect(renderToString(tree)).toBe('<p>running:null:idle</p><p>idle:null:idle</p>');
  });
});
