import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { en } from './en';
import { it } from './it';
import { es } from './es';
import { zh } from './zh';
import { pt } from './pt';

// Define available languages
export const languages = {
  en: { name: 'English', code: 'EN' },
  it: { name: 'Italiano', code: 'IT' },
  es: { name: 'Español', code: 'ES' },
  zh: { name: '中文', code: 'ZH' },
  pt: { name: 'Português', code: 'PT' }
};

// One-time migration of the language key from the pre-rename app name.
// Keeps users' saved language after the app rename to Meridian.
try {
  const legacyLang = localStorage.getItem('tractkit-language'); // legacy key, pre-rename
  if (legacyLang !== null) {
    if (localStorage.getItem('meridian-language') === null) {
      localStorage.setItem('meridian-language', legacyLang);
    }
    localStorage.removeItem('tractkit-language'); // legacy key, pre-rename
  }
} catch {
  // storage unavailable (private mode, blocked site data): fall back to detection
}

// Saved choice first, then the browser language; unsupported codes fall back to English.
const detectLanguage = (): string => {
  let saved: string | null = null;
  try { saved = localStorage.getItem('meridian-language'); } catch { /* storage unavailable */ }
  const code = (saved ?? globalThis.navigator?.language ?? '').split('-')[0].toLowerCase();
  return code in languages ? code : 'en';
};

i18n.on('languageChanged', (lng) => {
  try { localStorage.setItem('meridian-language', lng); } catch { /* storage unavailable */ }
});

// Initialize i18next
i18n
  .use(initReactI18next)
  .init({
    debug: process.env.NODE_ENV === 'development',
    
    // Language settings
    fallbackLng: 'en',
    supportedLngs: Object.keys(languages),
    
    lng: detectLanguage(),

    // Translation resources
    resources: {
      en: {
        translation: en
      },
      it: {
        translation: it
      },
      es: {
        translation: es
      },
      zh: {
        translation: zh
      },
      pt: {
        translation: pt
      }
    },

    // Interpolation settings
    interpolation: {
      escapeValue: false // React already escapes values
    },

    // Pluralization
    pluralSeparator: '_',
    contextSeparator: '_',
    
    // Configure keySeparator
    keySeparator: '.',
    nsSeparator: false,

    // React specific settings
    react: {
      useSuspense: false // Disable suspense to avoid loading states
    }
  });

export default i18n;