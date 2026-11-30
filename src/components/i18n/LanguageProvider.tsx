'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { DomTranslator } from '@/lib/i18n/dom-translator';
import { LANGUAGE_BY_CODE, SOURCE_LANGUAGE, matchLanguage } from '@/lib/i18n/languages';

const STORAGE_KEY = 'lang';

interface LanguageContextValue {
  /** null until the saved/browser language has been read on the client. */
  language: string | null;
  setLanguage: (code: string) => void;
  translating: boolean;
}

const LanguageContext = createContext<LanguageContextValue | undefined>(undefined);

export function useLanguage() {
  const ctx = useContext(LanguageContext);
  if (!ctx) throw new Error('useLanguage must be used within a LanguageProvider');
  return ctx;
}

/**
 * Translates the whole site into the visitor's language. Picks the saved choice, else the browser language,
 * else English. Runs after hydration so server and client HTML match.
 */
export function LanguageProvider({ children }: { children: React.ReactNode }) {
  const [language, setLanguageState] = useState<string | null>(null);
  const [translating, setTranslating] = useState(false);
  const translator = useRef<DomTranslator | null>(null);

  useEffect(() => {
    const t = new DomTranslator({ onBusy: setTranslating });
    translator.current = t;

    let initial: string = SOURCE_LANGUAGE;
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved && LANGUAGE_BY_CODE.has(saved)) initial = saved;
      else initial = navigator.languages?.map(matchLanguage).find(Boolean) ?? matchLanguage(navigator.language) ?? SOURCE_LANGUAGE;
    } catch {
      /* storage blocked */
    }
    setLanguageState(initial);
    t.setLanguage(initial);

    return () => {
      t.destroy();
      translator.current = null;
    };
  }, []);

  const setLanguage = useCallback((code: string) => {
    if (!LANGUAGE_BY_CODE.has(code)) return;
    setLanguageState(code);
    try {
      localStorage.setItem(STORAGE_KEY, code);
    } catch {
      /* storage blocked */
    }
    translator.current?.setLanguage(code);
  }, []);

  return <LanguageContext.Provider value={{ language, setLanguage, translating }}>{children}</LanguageContext.Provider>;
}
