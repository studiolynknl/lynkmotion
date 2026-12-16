/**
 * The start screen's language as the page has it before the studio's string tables load: they set the
 * page's `lang` from their own storage when they start, and the start screen's language comes from main.
 * Imported first by settings.tsx, so its value is read before that happens.
 */
export const pageLang = document.documentElement.lang;
