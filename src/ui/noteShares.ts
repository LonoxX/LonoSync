import { App, Modal, Notice, Setting } from 'obsidian';
import { dateLocale, t, type MessageKey } from '../i18n';
import { errorText } from './format';
import {
  LimitsState, localInput, MAX_LIFETIME, shareState, TIME_CHOICES, VIEW_CHOICES, type ShareLimits,
} from '../sync/shareLimits';
import type { NoteShareItem } from '../sync/noteShareList';

export interface NoteShareHost {
  app: App;
  lastNoteShares?: NoteShareItem[];
  canListNoteShares(): boolean;
  listAllNoteShares(): Promise<NoteShareItem[]>;
  shareLink(item: NoteShareItem): string | null;
  setNoteShareLimits(token: string, limits: ShareLimits): Promise<void>;
  copyLink(link: string): Promise<void>;
  updateShareByPath(path: string, onChanged?: () => void): Promise<void>;
  revokeNoteShareToken(token: string): Promise<boolean>;
}

function when(ms: number): string {
  return new Date(ms).toLocaleString(dateLocale(), { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function limitsText(s: ShareLimits & { viewCount: number }, now: number): string {
  const count = s.maxViews === 1 ? t('limits.countOfOne', { count: s.viewCount })
    : s.maxViews !== null ? t('limits.countOf', { count: s.viewCount, max: s.maxViews })
    : s.viewCount === 1 ? t('limits.countOne') : t('limits.count', { count: s.viewCount });
  const state = shareState(s, now);
  if (state === 'expired') return `${count} · ${t('limits.expiredAt', { date: when(s.expiresAt!) })}`;
  if (state === 'used') return `${count} · ${t('limits.used')}`;
  return s.expiresAt !== null ? `${count} · ${t('limits.until', { date: when(s.expiresAt) })}` : count;
}

export interface LimitsForm {
  read(): ShareLimits | string;
  dirty(): boolean;
  markSaved(limits: ShareLimits): void;
}

export function buildLimitsForm(el: HTMLElement, initial: ShareLimits): LimitsForm {
  const st = new LimitsState(initial);
  new Setting(el).setName(t('limits.views')).setDesc(t('limits.viewsDesc')).addDropdown((d) => {
    for (const v of VIEW_CHOICES) d.addOption(v, t(`limits.view.${v}` as MessageKey));
    d.setValue(st.views).onChange((v) => {
      st.views = v;
      customRow.settingEl.toggleClass('lonosync-hidden', v !== 'custom');
    });
  });
  const customRow = new Setting(el).setName(t('limits.customName')).addText((x) => {
    x.inputEl.inputMode = 'numeric';
    x.inputEl.setAttr('aria-label', t('limits.customName'));
    x.setPlaceholder(t('limits.customPlaceholder')).setValue(st.custom).onChange((v) => { st.custom = v; });
  });
  customRow.settingEl.addClass('lonosync-limits-number');
  customRow.settingEl.toggleClass('lonosync-hidden', st.views !== 'custom');
  let dateInput: HTMLInputElement | undefined;
  new Setting(el).setName(t('limits.time')).setDesc(t('limits.timeDesc')).addDropdown((d) => {
    for (const v of TIME_CHOICES) d.addOption(v, t(`limits.time.${v}` as MessageKey));
    d.setValue(st.time).onChange((v) => {
      st.time = v;
      if (v === 'date' && dateInput && !dateInput.value) dateInput.value = st.date = localInput(Date.now() + 7 * 86_400_000);
      dateRow.settingEl.toggleClass('lonosync-hidden', v !== 'date');
    });
  });
  const dateRow = new Setting(el).setName(t('limits.dateName')).addText((x) => {
    dateInput = x.inputEl;
    x.inputEl.type = 'datetime-local';
    x.inputEl.setAttr('aria-label', t('limits.dateName'));
    x.inputEl.min = localInput(Date.now());
    x.inputEl.max = localInput(Date.now() + MAX_LIFETIME);
    x.setValue(st.date).onChange((v) => { st.date = v; });
  });
  dateRow.settingEl.toggleClass('lonosync-hidden', st.time !== 'date');
  el.createEl('p', { text: t('limits.hint'), cls: 'setting-item-description' });
  return {
    dirty: () => st.dirty(),
    markSaved: (limits) => st.markSaved(limits),
    read: () => {
      const r = st.read(Date.now());
      return typeof r === 'string' ? t(`limits.problem.${r}` as MessageKey) : r;
    },
  };
}

export function problemLine(el: HTMLElement): { show(text: string): void; hide(): void } {
  const p = el.createEl('p', { cls: 'mod-warning lonosync-hidden', attr: { role: 'alert' } });
  return {
    show: (text) => { p.setText(text); p.removeClass('lonosync-hidden'); },
    hide: () => p.addClass('lonosync-hidden'),
  };
}

export class LimitsModal extends Modal {
  constructor(app: App, private host: NoteShareHost, private share: NoteShareItem, private onSaved: () => void) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t('limits.title', { name: this.share.title ?? t('noteShares.untitled') }));
    this.contentEl.createEl('p', { cls: 'setting-item-description', text: limitsText(this.share, Date.now()) });
    const form = buildLimitsForm(this.contentEl, this.share);
    const problem = problemLine(this.contentEl);
    new Setting(this.contentEl).addButton((b) => b.setButtonText(t('limits.save')).setCta().onClick(async () => {
      problem.hide();
      const limits = form.read();
      if (typeof limits === 'string') return problem.show(limits);
      b.setDisabled(true);
      try {
        await this.host.setNoteShareLimits(this.share.token, limits);
        new Notice(t('limits.saved'));
        this.close();
        this.onSaved();
      } catch (e) {
        problem.show(t('limits.saveFailed', { error: errorText(e) }));
        b.setDisabled(false);
      }
    }));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

const generation = new WeakMap<HTMLElement, number>();

// Shared list for the dialog and the settings.
export async function renderNoteShareList(el: HTMLElement, host: NoteShareHost): Promise<void> {
  const run = (generation.get(el) ?? 0) + 1;
  generation.set(el, run);
  const rerender = () => void renderNoteShareList(el, host);
  el.addClass('lonosync-note-shares');
  if (!host.canListNoteShares()) {
    el.empty();
    el.createEl('p', { text: t('noteShares.offline'), cls: 'setting-item-description' });
    return;
  }
  if (host.lastNoteShares) draw(el, host, host.lastNoteShares, rerender);
  else {
    el.empty();
    el.createEl('p', { text: t('common.loading'), cls: 'setting-item-description' });
  }
  let shares: NoteShareItem[];
  try {
    shares = await host.listAllNoteShares();
  } catch (e) {
    if (generation.get(el) !== run || !el.isConnected) return;
    el.empty();
    el.createEl('p', { text: t('noteShares.loadFailed', { error: errorText(e) }), cls: 'setting-item-description mod-warning', attr: { role: 'alert' } });
    new Setting(el).addButton((b) => b.setButtonText(t('noteShares.refresh')).onClick(rerender));
    return;
  }
  if (generation.get(el) !== run || !el.isConnected) return;
  draw(el, host, shares, rerender);
}

function draw(el: HTMLElement, host: NoteShareHost, shares: NoteShareItem[], rerender: () => void): void {
  el.empty();
  if (shares.length === 0) {
    el.createEl('p', { text: t('noteShares.empty'), cls: 'setting-item-description' });
    return;
  }
  const now = Date.now();
  for (const s of shares) {
    const lines = [s.path ? `${s.path}${s.inVault ? '' : ` · ${t('noteShares.missing')}`}` : null, limitsText(s, now)];
    const setting = new Setting(el).setName(s.title ?? t('noteShares.untitled')).setDesc(lines.filter(Boolean).join('\n'));
    setting.descEl.addClass('lonosync-pre-line');
    if (shareState(s, now) !== 'active') setting.descEl.addClass('mod-warning');
    const link = host.shareLink(s);
    if (link) setting.addExtraButton((b) => b.setIcon('link').setTooltip(t('shareLink.copy')).onClick(() => void host.copyLink(link)));
    setting.addExtraButton((b) => b.setIcon('timer').setTooltip(t('noteShares.limits')).onClick(() => new LimitsModal(host.app, host, s, rerender).open()));
    const path = s.path;
    if (path && s.inVault && s.current) {
      setting.addExtraButton((b) => b.setIcon('refresh-cw').setTooltip(t('noteShares.update')).onClick(async () => {
        b.setDisabled(true);
        try {
          await host.updateShareByPath(path, rerender);
        } finally {
          b.setDisabled(false);
        }
      }));
    }
    setting.addExtraButton((b) => b.setIcon('trash').setTooltip(t('shareLink.unshare')).onClick(async () => {
      b.setDisabled(true);
      if (await host.revokeNoteShareToken(s.token)) rerender();
      else b.setDisabled(false);
    }));
  }
}
