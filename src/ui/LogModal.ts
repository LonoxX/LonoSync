import { App, Modal } from 'obsidian';
import { dateLocale, t } from '../i18n';

export type LogKind = 'up' | 'down' | 'del' | 'rename' | 'conflict' | 'error' | 'skip' | 'info';

export interface LogActor {
  device?: string;
  user?: string;
}

export interface LogEntry {
  ts: number;
  kind: LogKind;
  scope?: string;
  actor?: LogActor;
  text: string;
}

const GLYPH: Partial<Record<LogKind, string>> = {
  up: '↑',
  down: '↓',
  del: '🗑',
  rename: '↻',
};

export function formatEntry(e: LogEntry): string {
  const time = new Date(e.ts).toLocaleTimeString(dateLocale());
  const bracket = bracketText(e);
  const glyph = GLYPH[e.kind];
  return [time, bracket, glyph, e.text].filter(Boolean).join(' ');
}

function bracketText(e: LogEntry): string {
  const who = e.actor?.user ?? e.actor?.device;
  if (e.scope && who) return `[${e.scope} (${who})]`;
  if (e.scope) return `[${e.scope}]`;
  if (who) return `[${who}]`;
  return '';
}

export interface LogSource {
  getEntries: () => LogEntry[];
  subscribe: (cb: (e: LogEntry) => void) => () => void;
  clear: () => void;
  status: () => string;
}

type Filter = 'all' | 'error' | 'skipped' | 'conflict';

function matchesFilter(e: LogEntry, f: Filter): boolean {
  if (f === 'all') return true;
  if (f === 'error') return e.kind === 'error';
  if (f === 'skipped') return e.kind === 'skip';
  return e.kind === 'conflict';
}

const CLASS: Record<LogKind, string> = {
  up: 'lonosync-log-up',
  down: 'lonosync-log-down',
  del: 'lonosync-log-del',
  rename: 'lonosync-log-rename',
  conflict: 'lonosync-log-warn',
  error: 'lonosync-log-err',
  skip: 'lonosync-log-skip',
  info: '',
};

export class LogModal extends Modal {
  private unsub?: () => void;
  private statusTimer = 0;
  private body!: HTMLElement;
  private statusEl!: HTMLElement;
  private filter: Filter = 'all';
  private search = '';

  constructor(
    app: App,
    private source: LogSource,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass('lonosync-log-modal');
    this.titleEl.setText(t('log.title'));

    const bar = this.contentEl.createDiv({ cls: 'lonosync-log-bar' });

    const select = bar.createEl('select', { cls: 'dropdown' });
    (
      [
        ['all', t('log.filter.all')],
        ['error', t('log.filter.error')],
        ['skipped', t('log.filter.skipped')],
        ['conflict', t('log.filter.conflict')],
      ] as const
    ).forEach(([v, label]) => select.createEl('option', { value: v, text: label }));
    select.value = this.filter;
    select.addEventListener('change', () => {
      this.filter = select.value as Filter;
      this.rerender();
    });

    const searchInput = bar.createEl('input', {
      cls: 'lonosync-log-search',
      attr: { type: 'search', placeholder: t('log.search') },
    });
    searchInput.addEventListener('input', () => {
      this.search = searchInput.value.toLowerCase();
      this.rerender();
    });

    this.statusEl = bar.createSpan({ cls: 'lonosync-log-status' });
    const copyBtn = bar.createEl('button', { text: t('log.copy') });
    const clearBtn = bar.createEl('button', { text: t('log.clear') });

    this.body = this.contentEl.createDiv({ cls: 'lonosync-log' });
    this.rerender();

    copyBtn.addEventListener('click', () =>
      void navigator.clipboard?.writeText(this.source.getEntries().map(formatEntry).join('\n')),
    );
    clearBtn.addEventListener('click', () => {
      this.source.clear();
      this.rerender();
    });

    this.unsub = this.source.subscribe((e) => {
      if (this.matches(e)) {
        const atBottom = this.isAtBottom();
        this.appendEntry(e, true);
        if (atBottom) this.scrollToBottom();
      }
      this.refreshStatus();
    });
    this.statusTimer = window.setInterval(() => this.refreshStatus(), 1000);
  }

  onClose(): void {
    this.unsub?.();
    if (this.statusTimer) window.clearInterval(this.statusTimer);
    this.contentEl.empty();
  }

  private matches(e: LogEntry): boolean {
    if (!matchesFilter(e, this.filter)) return false;
    if (this.search && !formatEntry(e).toLowerCase().includes(this.search)) return false;
    return true;
  }

  private rerender(): void {
    this.body.empty();
    const entries = this.source.getEntries().filter((e) => this.matches(e));
    if (entries.length === 0) {
      this.body.createDiv({ cls: 'lonosync-log-line lonosync-log-skip', text: t('log.none') });
    } else {
      for (const e of entries) this.appendEntry(e, false);
    }
    this.scrollToBottom();
    this.refreshStatus();
  }

  private appendEntry(e: LogEntry, isNew: boolean): void {
    const cls = ['lonosync-log-line', CLASS[e.kind]].filter(Boolean);
    if (isNew) cls.push('lonosync-log-new');
    const line = this.body.createDiv({ cls });
    line.createSpan({ cls: 'lonosync-log-time', text: new Date(e.ts).toLocaleTimeString(dateLocale()) });
    const bracket = bracketText(e);
    if (bracket) line.createSpan({ cls: 'lonosync-log-actor', text: ` ${bracket}` });
    const glyph = GLYPH[e.kind];
    if (glyph) line.createSpan({ cls: 'lonosync-log-glyph', text: ` ${glyph}` });
    line.createSpan({ text: ` ${e.text}` });
  }

  private isAtBottom(): boolean {
    return this.body.scrollTop + this.body.clientHeight >= this.body.scrollHeight - 6;
  }
  private scrollToBottom(): void {
    this.body.scrollTop = this.body.scrollHeight;
  }
  private refreshStatus(): void {
    this.statusEl.setText(`${this.source.status()} · ${this.source.getEntries().length}`);
  }
}
