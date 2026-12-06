import { createContext, PropsWithChildren, useContext, useEffect, useMemo, useState } from 'react';
import { Language } from '../definitions/language';
import { useLanguage } from '../hooks/language.hook';
import type { JSX } from 'react';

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
    // eslint-disable-next-line no-console
    getLanguages().then(setLanguages).catch(console.error); // TODO: (Krysh) add real error handling
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const context: LanguageInterface = useMemo(() => ({ languages: languages?.filter((l) => l.enable) }), [languages]);

  return <LanguageContext.Provider value={context}>{props.children}</LanguageContext.Provider>;
}
