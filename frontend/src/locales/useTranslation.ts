import { useCallback } from 'react';
import { useTranslation as useI18nTranslation } from 'react-i18next';

export const useTranslation = () => {
  const { t, i18n } = useI18nTranslation();

  // Consumers use t in effect dependencies. Keep it stable between renders,
  // while letting react-i18next replace it when the active language changes.
  const translate = useCallback((key: string, options?: any): string => {
    return t(key, options) as string;
  }, [t]);

  return {
    t: translate,
    i18n,
    changeLanguage: (lng: string) => i18n.changeLanguage(lng),
    currentLanguage: i18n.language,
    translateOption: (text: string, type: 'choice' | 'meta' = 'choice') => {
      const key = type === 'choice' ? `options.choices.${text}` : `options.meta.${text}`;
      const translated = translate(key);
      return translated === key ? text : translated;
    }
  };
};

// Re-export the languages for use in components
export { languages } from './index';
