import type { UsageResponse } from './shared/protocol';
import { dateLocale, t } from './i18n';

export function quotaExceededMessage(mount?: string): string {
  return mount ? t('notice.shareQuotaExceeded', { mount }) : t('notice.quotaExceeded');
}

export function quotaWarning(u: Pick<UsageResponse, 'quotaBytes' | 'usedBytes' | 'quotaGraceUntil' | 'quotaGraceBytes'>): string {
  if (!u.quotaBytes || u.usedBytes < u.quotaBytes) return '';
  if (u.quotaGraceUntil && u.quotaGraceUntil > Date.now() && u.usedBytes < u.quotaBytes + (u.quotaGraceBytes ?? 0))
    return t('settings.grace', { date: new Date(u.quotaGraceUntil).toLocaleString(dateLocale()) });
  return t('settings.full');
}

export function limitNotifier(notify: (message: string) => void, now = Date.now) {
  let next = 0;
  return (message: string) => {
    const time = now();
    if (time < next) return;
    next = time + 30000;
    notify(message);
  };
}
