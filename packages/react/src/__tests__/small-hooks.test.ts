const mockCall = jest.fn();

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useCallback: (fn: unknown) => fn,
  useMemo: (factory: () => unknown) => factory(),
}));

jest.mock('../hooks/api.hook', () => ({ useApi: () => ({ call: mockCall }) }));

import { useBank } from '../hooks/bank.hook';
import { useChain } from '../hooks/chain.hook';
import { useCountry } from '../hooks/country.hook';
import { useLanguage } from '../hooks/language.hook';
import { useSettings } from '../hooks/settings.hook';

beforeEach(() => {
  mockCall.mockReset().mockResolvedValue('result');
});

describe('small API hooks', () => {
  it('loads the info banner', async () => {
    await expect(useSettings().getInfoBanner()).resolves.toBe('result');
    expect(mockCall).toHaveBeenCalledWith({ url: 'setting/infoBanner', method: 'GET' });
  });

  it('loads the chain classification without a token', async () => {
    await expect(useChain().list()).resolves.toBe('result');
    expect(mockCall).toHaveBeenCalledWith({ url: 'walletData/chains', method: 'GET', token: false });
  });

  it('loads the countries', async () => {
    await expect(useCountry().getCountries()).resolves.toBe('result');
    expect(mockCall).toHaveBeenCalledWith({ url: 'country', method: 'GET' });
  });

  it('loads the banks and checks a receive IBAN', async () => {
    const bank = useBank();
    await expect(bank.getBanks()).resolves.toBe('result');
    expect(mockCall).toHaveBeenLastCalledWith({ url: 'bank', method: 'GET' });

    await expect(bank.checkReceiveIban('CH93')).resolves.toBe('result');
    expect(mockCall).toHaveBeenLastCalledWith({ url: 'bank/receiveIban', method: 'PUT', data: { iban: 'CH93' } });
  });

  it('loads the languages and picks English as default', async () => {
    const language = useLanguage();
    await expect(language.getLanguages()).resolves.toBe('result');
    expect(mockCall).toHaveBeenCalledWith({ url: 'language', method: 'GET' });

    const english = { symbol: 'EN' } as never;
    const german = { symbol: 'DE' } as never;
    expect(language.getDefaultLanguage([german, english])).toBe(english);
    expect(language.getDefaultLanguage([german])).toBeUndefined();
    expect(language.getDefaultLanguage()).toBeUndefined();
  });
});
