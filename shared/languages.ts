// Supported message and roster languages. Adding a language later is a data change here.
export interface LanguageOption {
  code: string;
  name: string;
  short: string;
}

export const SUPPORTED_LANGUAGES: readonly LanguageOption[] = [
  { code: 'en', name: 'English', short: 'EN' },
  { code: 'es', name: 'Spanish', short: 'ES' },
  { code: 'ht', name: 'Haitian Creole', short: 'HT' },
] as const;

export const SUPPORTED_LANGUAGE_CODES = new Set<string>(SUPPORTED_LANGUAGES.map((l) => l.code));
