import { Blockchain } from '../definitions/blockchain';

// Every blockchain the packages support. Consumers read this list, so a value comes or goes only on purpose.
const supported = [
  'Arbitrum',
  'Arkade',
  'Base',
  'BinanceSmartChain',
  'Bitcoin',
  'BitcoinRegtest',
  'BitcoinTestnet4',
  'Cardano',
  'Citrea',
  'CitreaTestnet',
  'DeFiChain',
  'Ethereum',
  'Firo',
  'Gnosis',
  'Haqq',
  'InternetComputer',
  'Lightning',
  'Liquid',
  'Monero',
  'Optimism',
  'Plasma',
  'Polygon',
  'Railgun',
  'Sepolia',
  'Solana',
  'Spark',
  'Tron',
  'Zano',
];

describe('Blockchain', () => {
  it('names exactly the supported blockchains', () => {
    expect(Object.values(Blockchain).sort()).toEqual(supported);
  });

  it('names the Bitcoin networks as the DFX API does', () => {
    expect(Blockchain.BITCOIN).toBe('Bitcoin');
    expect(Blockchain.BITCOIN_TESTNET4).toBe('BitcoinTestnet4');
    expect(Blockchain.BITCOIN_REGTEST).toBe('BitcoinRegtest');
  });

  it('has unique values', () => {
    const values = Object.values(Blockchain);
    expect(new Set(values).size).toBe(values.length);
  });
});
