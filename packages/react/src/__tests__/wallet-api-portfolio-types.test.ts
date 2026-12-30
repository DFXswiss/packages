// The types of the portfolio by asset (wallet-api "Portfolio"), imported through the package root as an app does: a
// missing export fails the type check of this test.
import type { WalletPortfolio, WalletPortfolioAsset, WalletPortfolioHolding, WalletRegistryAsset } from '../index';

describe('wallet-api types of the portfolio by asset through @dfx.swiss/react', () => {
  it('names the asset of a registry entry and the holding that sums its networks', () => {
    const entry: Pick<WalletRegistryAsset, 'id' | 'asset'> = { id: 'Spark:BTC', asset: 'BTC' };
    const onBitcoin: WalletPortfolioAsset = {
      assetId: 'Bitcoin:BTC',
      source: 'chain',
      balance: '150000',
      value: 120,
      state: 'synced',
      testValue: false,
    };
    // One side is zero.
    const onSpark: WalletPortfolioAsset = { ...onBitcoin, assetId: entry.id, source: 'spark', balance: '0', value: 0 };
    const holding: WalletPortfolioHolding = {
      asset: 'BTC',
      symbol: 'BTC',
      name: 'Bitcoin',
      decimals: 8,
      balance: '150000',
      value: 120,
      state: 'synced',
      testValue: false,
      parts: [onBitcoin, onSpark],
    };
    const answer: Pick<WalletPortfolio, 'assets' | 'holdings'> = { assets: holding.parts, holdings: [holding] };
    expect(answer.holdings?.map(({ asset, parts }) => [asset, parts.map((part) => part.assetId)])).toEqual([
      ['BTC', ['Bitcoin:BTC', 'Spark:BTC']],
    ]);
  });
});
