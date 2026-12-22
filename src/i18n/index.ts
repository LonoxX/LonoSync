import en from './en';

export type MessageKey = keyof typeof en;
export type Messages = Record<MessageKey, string>;

// The interface is English only; dates follow the language set in Obsidian.
let locale: string | undefined;

export function setLanguage(code: string | null | undefined): void {
  try {
    locale = code?.trim() ? Intl.getCanonicalLocales(code.trim().replace(/_/g, '-'))[0] : undefined;
  } catch {
    locale = undefined;
  }
}

export function dateLocale(): string | undefined {
  return locale;
}

export function t(key: MessageKey, vars?: Record<string, string | number>): string {
  const text = en[key];
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}
