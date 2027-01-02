import { createContext, PropsWithChildren, useContext, useEffect, useMemo, useState, type JSX } from 'react';
import { Language } from '../definitions/language';
import { useLanguage } from '../hooks/language.hook';
import { retryLoad } from '../load-retry';

interface LanguageInterface {
  languages?: Language[];
}

const LanguageContext = createContext<LanguageInterface>(undefined as any);

export function useLanguageContext(): LanguageInterface {
  return useContext(LanguageContext);
}

export function LanguageContextProvider(props: PropsWithChildren): JSX.Element {
  const [languages, setLanguages] = useState<Language[]>();
  const { getLanguages } = useLanguage();

  useEffect(() => {
    // The list is loaded once per mount. An attempt that fails with a network error or a 5xx (a restart of the API)
    // is repeated a bounded number of times; the error that ends the load is logged, and the unmount ends it.
    return retryLoad(getLanguages, {
      onData: setLanguages,
      // eslint-disable-next-line no-console
      onError: console.error,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const context: LanguageInterface = useMemo(() => ({ languages: languages?.filter((l) => l.enable) }), [languages]);

  return <LanguageContext.Provider value={context}>{props.children}</LanguageContext.Provider>;
}
