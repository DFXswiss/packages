import {
  isWalletEnv,
  LOCAL_DEV_HOST,
  RP_IDS,
  rpIdFor,
  SIGN_MESSAGE_PREFIX,
  WALLET_ENVS,
  WALLET_NETWORKS,
  WalletEnv,
} from '../config/environment';

describe('environment', () => {
  it('lists exactly the DFX environments', () => {
    expect([...WALLET_ENVS]).toEqual(['prd', 'dev', 'stg', 'loc']);
    expect(WALLET_ENVS.every(isWalletEnv)).toBe(true);
    for (const value of ['PRD', 'beta', '', undefined, null, 1]) expect(isWalletEnv(value)).toBe(false);
  });

  it('pins the RP IDs to the app hosts of the environments', () => {
    expect(RP_IDS).toEqual({
      prd: 'app.dfx.swiss',
      dev: 'dev-app.dfx.swiss',
      stg: 'stg-app.dfx.swiss',
      loc: 'localhost',
    });
  });

  it('keeps every non-production RP ID outside the production RP scope', () => {
    // A page may run a ceremony for its own host or any registrable parent of it. A test host below the PRD RP ID
    // could therefore request `rpId: app.dfx.swiss`, read the PRF output of a PRD passkey and derive the PRD seed.
    // So no non-production RP ID may equal the PRD one, sit below it, or sit above it.
    const nonProduction = WALLET_ENVS.filter((env) => env !== 'prd');
    expect(nonProduction).toEqual(['dev', 'stg', 'loc']);
    for (const env of nonProduction) {
      expect(RP_IDS[env]).not.toBe(RP_IDS.prd);
      expect(RP_IDS[env].endsWith('.app.dfx.swiss')).toBe(false);
      expect(RP_IDS[env].endsWith(`.${RP_IDS.prd}`)).toBe(false);
      expect(RP_IDS.prd.endsWith(`.${RP_IDS[env]}`)).toBe(false);
    }
  });

  it('uses the login message prefix of the DFX API', () => {
    // Same expression as the API: environment === PRD ? '' : `[${environment}]_` (src/config/config.ts:410).
    for (const env of WALLET_ENVS) {
      expect(SIGN_MESSAGE_PREFIX[env]).toBe(env === 'prd' ? '' : `[${env}]_`);
    }
    expect(SIGN_MESSAGE_PREFIX).toEqual({ prd: '', dev: '[dev]_', stg: '[stg]_', loc: '[loc]_' });
  });

  it('uses mainnets on PRD, test networks on DEV, STG and LOC, and Spark mainnet everywhere', () => {
    expect(WALLET_NETWORKS).toEqual({
      prd: { bitcoin: 'mainnet', spark: 'mainnet', evm: 'mainnet' },
      dev: { bitcoin: 'testnet4', spark: 'mainnet', evm: 'testnet' },
      stg: { bitcoin: 'testnet4', spark: 'mainnet', evm: 'testnet' },
      loc: { bitcoin: 'testnet4', spark: 'mainnet', evm: 'testnet' },
    });
  });

  it('cannot be changed at runtime', () => {
    expect(Object.isFrozen(WALLET_ENVS)).toBe(true);
    expect(Object.isFrozen(RP_IDS)).toBe(true);
    expect(Object.isFrozen(SIGN_MESSAGE_PREFIX)).toBe(true);
    expect(Object.isFrozen(WALLET_NETWORKS)).toBe(true);
    for (const env of WALLET_ENVS) expect(Object.isFrozen(WALLET_NETWORKS[env])).toBe(true);

    expect(() => {
      (RP_IDS as Record<WalletEnv, string>).prd = 'dfx.swiss';
    }).toThrow(TypeError);
    expect(RP_IDS.prd).toBe('app.dfx.swiss');
  });

  it('uses localhost as RP ID only for a DEV or STG build served from localhost', () => {
    expect(LOCAL_DEV_HOST).toBe('localhost');
    expect(rpIdFor('stg', 'localhost')).toBe('localhost');
    expect(rpIdFor('dev', 'localhost')).toBe('localhost');
    expect(rpIdFor('loc', 'localhost')).toBe('localhost');
    expect(rpIdFor('prd', 'localhost')).toBe('app.dfx.swiss');
    for (const env of WALLET_ENVS) {
      expect(rpIdFor(env, RP_IDS[env])).toBe(RP_IDS[env]);
      expect(rpIdFor(env, undefined)).toBe(RP_IDS[env]);
      expect(rpIdFor(env, '127.0.0.1')).toBe(RP_IDS[env]);
      expect(rpIdFor(env, 'wallet.localhost')).toBe(RP_IDS[env]);
    }
  });
});
