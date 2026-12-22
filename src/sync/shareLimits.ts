export interface ShareLimits {
  maxViews: number | null;
  expiresAt: number | null;
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
export const MAX_VIEWS = 1_000_000;
export const MAX_LIFETIME = 365 * DAY;
export const VIEW_CHOICES = ['unlimited', '1', '5', '10', '25', 'custom'] as const;
export const TIME_CHOICES = ['never', '1h', '1d', '7d', '30d', 'date'] as const;
const DURATION: Record<string, number> = { '1h': HOUR, '1d': DAY, '7d': 7 * DAY, '30d': 30 * DAY };

export type LimitProblem = 'views' | 'dateMissing' | 'datePast' | 'dateFar';

export function viewsFrom(choice: string, custom: string): number | null | LimitProblem {
  if (choice === 'unlimited') return null;
  const raw = choice === 'custom' ? custom.trim() : choice;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_VIEWS) return 'views';
  return n;
}

// date comes from <input type="datetime-local"> (local time).
export function expiryFrom(choice: string, date: string, now: number): number | null | LimitProblem {
  if (choice === 'never') return null;
  if (DURATION[choice]) return now + DURATION[choice];
  const ms = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(date) ? new Date(date).getTime() : NaN;
  if (Number.isNaN(ms)) return 'dateMissing';
  if (ms <= now + 60_000) return 'datePast';
  if (ms > now + MAX_LIFETIME) return 'dateFar';
  return ms;
}

export function choicesFor(l: ShareLimits): { views: string; custom: string; time: string; date: string } {
  const preset = l.maxViews === null ? 'unlimited' : (VIEW_CHOICES as readonly string[]).includes(String(l.maxViews)) ? String(l.maxViews) : 'custom';
  return {
    views: preset,
    custom: preset === 'custom' ? String(l.maxViews) : '',
    time: l.expiresAt === null ? 'never' : 'date',
    date: l.expiresAt === null ? '' : localInput(l.expiresAt),
  };
}

export function localInput(ms: number): string {
  return new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export type ShareState = 'active' | 'expired' | 'used';
export function shareState(s: ShareLimits & { viewCount: number }, now: number): ShareState {
  if (s.expiresAt !== null && s.expiresAt <= now) return 'expired';
  if (s.maxViews !== null && s.viewCount >= s.maxViews) return 'used';
  return 'active';
}

export type LimitsRead = ShareLimits | LimitProblem;

// State of the limits form, independent of the UI.
export class LimitsState {
  views: string;
  custom: string;
  time: string;
  date: string;
  private start: { views: string; custom: string; time: string; date: string };
  private saved: ShareLimits;

  constructor(initial: ShareLimits) {
    const c = choicesFor(initial);
    this.views = c.views;
    this.custom = c.custom;
    this.time = c.time;
    this.date = c.date;
    this.start = { ...c };
    this.saved = { ...initial };
  }

  dirty(): boolean {
    const s = this.start;
    return this.views !== s.views || (this.views === 'custom' && this.custom !== s.custom)
      || this.time !== s.time || (this.time === 'date' && this.date !== s.date);
  }

  read(now: number): LimitsRead {
    const maxViews = viewsFrom(this.views, this.custom);
    if (typeof maxViews === 'string') return maxViews;
    // Keep an unchanged date exactly (the field has no seconds).
    if (this.time === 'date' && this.start.time === 'date' && this.date === this.start.date && this.saved.expiresAt !== null) {
      return this.saved.expiresAt > now + 60_000 ? { maxViews, expiresAt: this.saved.expiresAt } : 'datePast';
    }
    const expiresAt = expiryFrom(this.time, this.date, now);
    if (typeof expiresAt === 'string') return expiresAt;
    return { maxViews, expiresAt };
  }

  markSaved(limits: ShareLimits): void {
    this.start = { views: this.views, custom: this.custom, time: this.time, date: this.date };
    this.saved = { ...limits };
  }
}
