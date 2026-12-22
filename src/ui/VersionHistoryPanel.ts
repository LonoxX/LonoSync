import { App, Notice, Setting, type ButtonComponent } from 'obsidian';
import { dateLocale, t } from '../i18n';
import type { ApiClient } from '../transport/api';
import type { VaultKeys } from '../crypto/keys';
import { decryptMeta, type FileMeta } from '../shared/crypto/meta';
import { decryptChunk, chunkIdFromPh } from '../shared/crypto/chunk';
import { computePathId } from '../shared/crypto/pathid';
import { CTYPE } from '../shared/constants';
import { diffLines, renderSplitDiff } from './linediff';
import { waitForPreview } from './versionPreview';

import { errorText, humanBytes, UserError } from './format';

interface VersionItem {
  rev: number;
  when: number;
  size: number;
  meta: FileMeta | null;
  author?: string;
}

export class VersionHistoryPanel {
  private restorePending = false;
  private previewController?: AbortController;
  private previewRequestId = 0;
  private previewClosed = false;

  constructor(
    private app: App,
    private contentEl: HTMLElement,
    private dismiss: () => void,
    private api: ApiClient,
    private keys: VaultKeys,
    private path: string,
    private onRestored: () => void,
    private resolveAuthor?: (authorId?: string | null, deviceId?: string | null) => string | undefined,
    private localPath: string = path,
    private selectedRevision?: number,
    private onSelectionChanged?: () => void,
  ) {}

  get revision(): number | undefined { return this.selectedRevision; }

  async render(): Promise<void> {
    this.previewClosed = false;
    const { contentEl } = this;
    contentEl.createDiv({ cls: 'lonosync-history-path', text: this.localPath });
    const body = contentEl.createDiv();
    body.createEl('p', { text: t('history.loading'), attr: { role: 'status' } });

    let pathId: string;
    let versions;
    try {
      pathId = await computePathId(this.path, this.keys.pathKey);
      versions = (await this.api.listVersions(pathId)).versions;
    } catch (e) {
      if (this.previewClosed) return;
      body.empty();
      body.createEl('p', { text: t('history.loadFailed', { error: errorText(e) }), attr: { role: 'alert' } });
      return;
    }

    const items: VersionItem[] = await Promise.all(
      versions.map(async (v) => {
        let meta: FileMeta | null = null;
        try {
          if (v.metaBlob) meta = await decryptMeta(v.metaBlob, this.keys.metaKey);
        } catch {
          /* undecryptable → no diff for this row */
        }
        return {
          rev: v.rev,
          when: meta?.mtime || v.createdAt,
          size: meta?.size ?? v.size,
          meta,
          author: this.resolveAuthor?.(v.authorId, v.deviceId),
        };
      }),
    );
    items.sort((a, b) => b.rev - a.rev);

    if (this.previewClosed) return;
    body.empty();
    if (items.length === 0) {
      body.createEl('p', { text: t('history.empty') });
      return;
    }

    const layout = body.createDiv({ cls: 'lonosync-history-layout' });
    const list = layout.createDiv({ cls: 'lonosync-history-list', attr: { 'aria-label': t('history.listLabel') } });
    const detail = layout.createDiv({ cls: 'lonosync-history-detail' });
    let selected: HTMLButtonElement | undefined;
    const initial = items.find((item) => item.rev === this.selectedRevision) ?? items[0];
    for (const it of items) {
      const button = list.createEl('button', { cls: 'lonosync-history-version', attr: { 'aria-pressed': 'false' } });
      button.createSpan({ cls: 'lonosync-history-date', text: new Date(it.when).toLocaleString(dateLocale()) });
      button.createSpan({ cls: 'lonosync-history-meta', text: t('history.versionMeta', { rev: it.rev, size: humanBytes(it.size) }) });
      if (it.author) button.createSpan({ cls: 'lonosync-history-author', text: it.author });
      const select = (): void => {
        selected?.removeClass('is-selected');
        selected?.setAttribute('aria-pressed', 'false');
        selected = button;
        this.selectedRevision = it.rev;
        this.onSelectionChanged?.();
        button.addClass('is-selected');
        button.setAttribute('aria-pressed', 'true');
        void this.showVersion(detail, it, pathId);
      };
      button.addEventListener('click', select);
      if (it === initial) select();
    }
  }

  private async showVersion(detail: HTMLElement, it: VersionItem, pathId: string): Promise<void> {
    this.previewController?.abort();
    const controller = new AbortController();
    this.previewController = controller;
    const request = ++this.previewRequestId;
    detail.empty();
    const header = detail.createDiv({ cls: 'lonosync-history-toolbar' });
    const heading = header.createDiv();
    heading.createEl('h3', { text: t('history.version', { rev: it.rev }) });
    heading.createDiv({ cls: 'lonosync-history-meta', text: t('history.compareCurrent') });
    const confirmation = detail.createDiv({ cls: 'lonosync-history-restore', attr: { hidden: '' } });
    new Setting(header).addButton((b) => b.setButtonText(t('history.restore')).onClick(() => {
      if (!this.restorePending) this.confirmRestore(confirmation, it, pathId);
    }));
    const box = detail.createDiv({ cls: 'lonosync-diff', attr: { 'aria-label': t('history.compareLabel', { rev: it.rev }), 'aria-busy': 'true', tabindex: '0' } });
    const finish = (): void => box.setAttribute('aria-busy', 'false');
    if (!it.meta || it.meta.ctype === CTYPE.binary) {
      box.createDiv({ cls: 'lonosync-diff-skip', text: !it.meta ? t('history.noPreview') : t('history.binary') });
      finish();
      return;
    }
    const progress = box.createDiv({ cls: 'lonosync-diff-skip', text: t('history.loadingVersion'), attr: { role: 'status' } });
    try {
      const [oldText, newText] = await waitForPreview(Promise.all([
        this.reconstructText(it.meta, controller.signal, (loaded, total) => {
          progress.setText(t('history.loadingParts', { loaded, total }));
        }),
        this.currentText(controller.signal),
      ]), controller.signal, 30_000);
      if (this.previewClosed || request !== this.previewRequestId) return;
      box.empty();
      const rows = diffLines(oldText, newText);
      if (!rows) {
        box.createDiv({ cls: 'lonosync-diff-skip', text: t('history.tooLarge') });
        finish();
        return;
      }
      const added = rows.filter((row) => row.kind === 'add').length;
      const removed = rows.filter((row) => row.kind === 'del').length;
      const legend = box.createDiv({ cls: 'lonosync-diff-head' });
      legend.createSpan({ cls: 'lonosync-diff-removed', text: t('history.removed', { count: removed }) });
      legend.createSpan({ cls: 'lonosync-diff-added', text: t('history.added', { count: added }) });
      renderSplitDiff(box, rows, t('history.version', { rev: it.rev }));
      finish();
    } catch (e) {
      if (this.previewClosed || request !== this.previewRequestId) return;
      controller.abort();
      box.empty();
      box.createDiv({ cls: 'lonosync-diff-skip', text: t('history.compareFailed', { error: errorText(e) }), attr: { role: 'alert' } });
      const retry = box.createEl('button', { text: t('history.retry') });
      retry.addEventListener('click', () => void this.showVersion(detail, it, pathId));
      finish();
    }
  }

  private confirmRestore(container: HTMLElement, it: VersionItem, pathId: string): void {
    container.empty();
    container.hidden = false;
    container.setAttribute('role', 'group');
    container.setAttribute('aria-label', t('history.confirmTitle', { rev: it.rev }));
    container.createEl('h4', { text: t('history.confirmTitle', { rev: it.rev }) });
    container.createEl('p', { text: t('history.confirmBody', { path: this.localPath }) });
    const error = container.createDiv({ attr: { role: 'alert' } });
    let cancel: ButtonComponent;
    new Setting(container)
      .addButton((b) => {
        cancel = b;
        b.setButtonText(t('common.cancel')).onClick(() => { container.hidden = true; });
      })
      .addButton((b) => b.setButtonText(t('history.restore')).setClass('mod-warning').onClick(async () => {
        if (this.restorePending) return;
        this.restorePending = true;
        cancel.setDisabled(true);
        b.setDisabled(true).setButtonText(t('history.restoring'));
        error.empty();
        try {
          await this.api.restoreVersion(pathId, it.rev);
          new Notice(t('notice.restoredVersion', { rev: it.rev }));
          this.dismiss();
          this.onRestored();
        } catch (e) {
          this.restorePending = false;
          cancel.setDisabled(false);
          error.setText(t('history.restoreFailed', { error: errorText(e) }));
          b.setDisabled(false).setButtonText(t('history.restore'));
        }
      }));
  }

  private async reconstructText(meta: FileMeta, signal: AbortSignal, progress: (loaded: number, total: number) => void): Promise<string> {
    const parts: Uint8Array[] = [];
    let total = 0;
    for (const ph of meta.chunkHashes) {
      if (signal.aborted) throw new UserError(t('error.previewAborted'));
      const id = await chunkIdFromPh(ph, this.keys.contentHmacKey);
      const bytes = await waitForPreview(this.api.getChunk(id), signal);
      const part = await waitForPreview(decryptChunk(bytes, ph, this.keys.contentKeyRaw), signal);
      parts.push(part);
      total += part.length;
      progress(parts.length, meta.chunkHashes.length);
    }
    const buf = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      buf.set(p, off);
      off += p.length;
    }
    return new TextDecoder().decode(buf);
  }

  private async currentText(signal: AbortSignal): Promise<string> {
    const file = this.app.vault.getFileByPath(this.localPath);
    if (file) return waitForPreview(this.app.vault.read(file), signal);
    try {
      return await waitForPreview(this.app.vault.adapter.read(this.localPath), signal);
    } catch (error) {
      if (signal.aborted) throw error;
      // A missing file is empty; other read failures must not look like deletions.
      if (!await waitForPreview(this.app.vault.adapter.exists(this.localPath), signal)) return '';
      throw error;
    }
  }

  destroy(): void {
    this.previewClosed = true;
    this.previewController?.abort();
    ++this.previewRequestId;
    this.contentEl.empty();
  }
}

