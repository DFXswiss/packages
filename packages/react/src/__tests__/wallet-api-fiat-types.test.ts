// The types of the fiat balance in the merged history and the portfolio (wallet-api "DFX history" and "Portfolio"),
// imported through the package root as an app does: a missing export fails the type check of this test.
import type {
  WalletFiatMovement,
  WalletFiatMovementType,
  WalletHistoryKind,
  WalletPortfolioAsset,
  WalletPortfolioFiatAssetId,
  WalletPortfolioSource,
} from '../index';

describe('wallet-api types of the fiat balance through @dfx.swiss/react', () => {
  it('names the payout kind, the fiat movements and the fiat portfolio assets', () => {
    const kind: WalletHistoryKind = 'payout';
    const type: WalletFiatMovementType = 'DepositCredited';
    const movement: WalletFiatMovement = {
      id: 'm1',
      type,
      currency: 'EUR',
      amount: '100.00',
      direction: 'in',
      time: '2026-12-01T00:00:00.000Z',
    };
    const assetId: WalletPortfolioFiatAssetId = 'fiat:CHF';
    const source: WalletPortfolioSource = 'fiat';
    const asset: WalletPortfolioAsset = {
      assetId,
      source,
      balance: '5000',
      value: 50,
      state: 'synced',
      testValue: false,
    };
    expect([kind, movement.type, asset.assetId, asset.source]).toEqual([
      'payout',
      'DepositCredited',
      'fiat:CHF',
      'fiat',
    ]);
  });
});
