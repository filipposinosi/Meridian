import type { Subject } from '../types';

export function formatDate(s: Subject, t: any): { display: string; full: string } {
  const ts = (s.modified_at || s.created_at);
  if (!ts) return { display: '', full: '' };
  try {
    const nowSec = Date.now() / 1000;
    let diffDays = Math.floor((nowSec - ts) / 86400);
    if (diffDays < 0) diffDays = 0;
    const fullDate = new Date(ts * 1000).toISOString().slice(0, 10);
    if (diffDays <= 30) {
      return { display: diffDays === 0 ? t('subjects.today') : t('subjects.days', { count: diffDays }), full: fullDate };
    }
    const months = Math.floor(diffDays / 30);
    const remDays = diffDays % 30;
    if (months < 12) {
      const disp = remDays ? `${t('subjects.months', { count: months })} ${t('subjects.days', { count: remDays })}` : t('subjects.months', { count: months });
      return { display: disp, full: fullDate };
    }
    const years = Math.floor(months / 12);
    const remMonths = months % 12;
    const disp = remMonths ? `${t('subjects.years', { count: years })} ${t('subjects.months', { count: remMonths })}` : t('subjects.years', { count: years });
    return { display: disp, full: fullDate };
  } catch {
    return { display: '', full: '' };
  }
}
