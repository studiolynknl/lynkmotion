import { create } from 'zustand';
import { en, type Strings } from './en.ts';
import { nl } from './nl.ts';

export type Lang = 'nl' | 'en';
export type { Strings };
export { nl, en };

const KEY = 'lynk.lang';
const tables: Record<Lang, Strings> = { nl, en };

function readLang(): Lang {
  try {
    const v = globalThis.localStorage?.getItem(KEY);
    if (v === 'nl' || v === 'en') return v;
  } catch { /* storage unavailable */ }
  return 'nl';
}

const useLang = create<{ lang: Lang }>(() => ({ lang: readLang() }));

export function getLang(): Lang { return useLang.getState().lang; }

export function setLang(lang: Lang): void {
  try { globalThis.localStorage?.setItem(KEY, lang); } catch { /* storage unavailable */ }
  useLang.setState({ lang });
}

/** The current table, for code outside React render. */
export function t(): Strings { return tables[useLang.getState().lang]; }

/** The current table, re-rendering the component when the language changes. */
export function useStrings(): Strings { return tables[useLang((s) => s.lang)]; }
