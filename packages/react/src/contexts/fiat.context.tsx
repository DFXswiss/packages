import { createContext, PropsWithChildren, useContext, useEffect, useMemo, useState, type JSX } from 'react';
import { Fiat } from '../definitions/fiat';
import { useFiat } from '../hooks/fiat.hook';
import { retryLoad } from '../load-retry';

interface FiatInterface {
  currencies?: Fiat[];
}

const FiatContext = createContext<FiatInterface>(undefined as any);

export function useFiatContext(): FiatInterface {
  return useContext(FiatContext);
}

export function FiatContextProvider(props: PropsWithChildren): JSX.Element {
  const [currencies, setCurrencies] = useState<Fiat[]>();
  const { getCurrencies } = useFiat();

  useEffect(() => {
    // The list is loaded once per mount. An attempt that fails with a network error or a 5xx (a restart of the API)
    // is repeated a bounded number of times; the error that ends the load is logged, and the unmount ends it.
    return retryLoad(getCurrencies, {
      onData: setCurrencies,
      // eslint-disable-next-line no-console
      onError: console.error,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const context: FiatInterface = useMemo(
    () => ({
      currencies: currencies?.filter(
        (c) => c.buyable || c.sellable || c.cardBuyable || c.cardSellable || c.instantBuyable || c.instantSellable,
      ),
    }),
    [currencies],
  );

  return <FiatContext.Provider value={context}>{props.children}</FiatContext.Provider>;
}
