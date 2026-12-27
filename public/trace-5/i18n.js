// Languages of the Trace 5 page. No DOM access, so the tests can import it.
// To add a language: add it here, add content/ui.<code>.json (npm test checks it), and publish
// facts.<code>.json with the data (scripts/check-trace5-data.mjs checks it).

export const LANGUAGES = [
  { code: 'en', label: 'EN', name: 'English' },
  { code: 'pl', label: 'PL', name: 'Polski' },
];
export const DEFAULT_LANGUAGE = 'en';

export const isLanguage = (code) => LANGUAGES.some((l) => l.code === code);

// ?lang= in the address, then the saved choice, then the browser's languages, then English.
export function pickLanguage({ search = '', saved = null, preferred = [] } = {}) {
  const wanted = [new URLSearchParams(search).get('lang'), saved, ...preferred];
  for (const tag of wanted) {
    const code = String(tag || '').toLowerCase().split('-')[0];
    if (isLanguage(code)) return code;
  }
  return DEFAULT_LANGUAGE;
}

export function format(template, params = {}) {
  return template.replace(/\{(\w+)\}/g, (whole, key) => (key in params ? String(params[key]) : whole));
}

// `ui` is one content/ui.<code>.json. t('points', { n: 3 }) picks the plural form from params.n.
export function translator(ui, language) {
  const plural = new Intl.PluralRules(language);
  return (key, params = {}) => {
    const entry = ui[key];
    if (entry === undefined) throw new Error(`No text "${key}" for language "${language}"`);
    return format(typeof entry === 'string' ? entry : (entry[plural.select(params.n)] ?? entry.other), params);
  };
}
