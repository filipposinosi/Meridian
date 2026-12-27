import i18n from 'i18next';

/**
 * Locale-aware formatting helpers. They follow the active i18next language so
 * numbers and dates match the rest of the UI (1,000.5 vs 1.000,5).
 */

const currentLocale = (): string => {
  const lng = i18n.resolvedLanguage || i18n.language || 'en';
  try {
    return Intl.getCanonicalLocales(lng)[0] || 'en';
  } catch {
    return 'en';
  }
};

export type FormatNumberOptions = Intl.NumberFormatOptions;

/** Format a number for display. Non-finite / non-numeric input yields `fallback`. */
export function formatNumber(
  n: number | null | undefined,
  opts?: FormatNumberOptions,
  fallback = '–',
): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return fallback;
  try {
    return new Intl.NumberFormat(currentLocale(), opts).format(n);
  } catch {
    return String(n);
  }
}

type DateInput = Date | string | number | null | undefined;

const toDate = (d: DateInput): Date | null => {
  if (d == null || d === '') return null;
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** Format a date. Invalid input yields `fallback`. */
export function formatDate(
  d: DateInput,
  opts: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'short', day: 'numeric' },
  fallback = '–',
): string {
  const date = toDate(d);
  if (!date) return fallback;
  try {
    return new Intl.DateTimeFormat(currentLocale(), opts).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

