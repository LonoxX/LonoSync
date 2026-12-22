import { App, Modal, Notice, Setting } from 'obsidian';
import { decryptMeta } from '../shared/crypto/meta';
import type { ApiClient } from '../transport/api';
import type { VaultKeys } from '../crypto/keys';
import { dateLocale, t } from '../i18n';
import { humanBytes, errorText } from './format';
import { ConfirmModal } from './ConfirmModal';

interface TrashScope {
  canPurge: boolean;
  isShare: boolean;
  label: string;
  api: ApiClient;
  keys: VaultKeys;
}

export class DeletedFilesModal extends Modal {
  private generation = 0;
  private list!: HTMLElement;
  private select?: HTMLSelectElement;
  private selected = 0;

  constructor(app: App, private scopes: TrashScope[]) {
    super(app);
  }

  async onOpen(): Promise<void> {
    this.titleEl.setText(t('deleted.title'));
    const root = this.contentEl;
    root.empty();
    if (this.scopes.length > 1) {
      new Setting(root).setName(t('deleted.scope')).addDropdown((d) => {
        this.select = d.selectEl;
        this.select.setAttribute('aria-label', t('deleted.scope'));
        this.scopes.forEach(({ label }, i) => d.addOption(String(i), label));
        d.setValue(String(this.selected)).onChange(async (value) => {
          this.selected = Number(value);
          await this.render();
        });
      });
    }
    this.list = root.createDiv({ cls: 'lonosync-trash' });
    await this.render();
  }

  private async render(): Promise<void> {
    const generation = ++this.generation;
    const scope = this.scopes[this.selected];
    const list = this.list;
    list.empty();
    list.setAttribute('aria-busy', 'true');
    list.createEl('p', { cls: 'setting-item-description', attr: { role: 'status' }, text: t('common.loading') });
    try {
      const { files } = await scope.api.listDeleted();
      const items = await Promise.all(files.map(async (file) => {
        let path = file.pathId.slice(0, 10) + '…';
        try {
          if (file.metaBlob) path = (await decryptMeta(file.metaBlob, scope.keys.metaKey)).path;
        } catch { /* Show the identifier when metadata cannot be read. */ }
        return { ...file, path };
      }));
      if (generation !== this.generation) return;
      list.empty();
      list.setAttribute('aria-busy', 'false');
      if (!scope.canPurge) list.createEl('p', { text: t('deleted.ownerOnly') });
      if (!items.length) {
        list.createEl('p', { cls: 'setting-item-description', attr: { role: 'status' }, text: t('deleted.empty') });
        return;
      }

      const change = async (action: 'restore' | 'purge', ids: string[], path?: string) => {
        if (generation !== this.generation || (action === 'purge' && !scope.canPurge)) return;
        if (this.select) this.select.disabled = true;
        list.setAttribute('aria-busy', 'true');
        const pending = ++this.generation;
        list.empty();
        list.createEl('p', { cls: 'setting-item-description', attr: { role: 'status' }, text: t('common.loading') });
        try {
          const count = await scope.api[action](ids);
          new Notice(action === 'restore' && path !== undefined && count === 1
            ? t('notice.restoredFile', { path })
            : t(action === 'restore' ? 'notice.restoredFiles' : 'deleted.purged', { count }));
        } catch (e) {
          new Notice(t('deleted.error', { error: errorText(e) }));
        }
        if (pending === this.generation) {
          if (this.select) this.select.disabled = false;
          await this.render();
        }
      };
      const buttons = (row: Setting, ids: string[], path?: string) => {
        const restore = t(path === undefined ? 'deleted.restoreAll' : 'deleted.restore');
        row.addButton((b) => {
          if (path !== undefined) b.buttonEl.setAttribute('aria-label', restore + ': ' + path);
          b.setButtonText(restore).onClick(() => change('restore', ids, path));
        });
        if (!scope.canPurge) return;
        const title = t(path === undefined ? 'deleted.purgeAll' : 'deleted.purge');
        row.addButton((b) => {
          if (path !== undefined) b.buttonEl.setAttribute('aria-label', title + ': ' + path);
          b.setButtonText(title).setClass('mod-warning').onClick(() => {
            const body = path === undefined
              ? t('deleted.confirmAll', { count: ids.length, scope: scope.label })
              : t('deleted.confirmOne', { path, scope: scope.label });
            new ConfirmModal(this.app, title, scope.isShare ? body + ' ' + t('deleted.allMembers') : body, title, () => change('purge', ids)).open();
          });
        });
      };
      buttons(new Setting(list).setName(t('deleted.count', { count: items.length })), items.map((item) => item.pathId));
      for (const item of items.sort((a, b) => b.deletedAt - a.deletedAt)) {
        const date = new Date(item.deletedAt).toLocaleString(dateLocale());
        buttons(new Setting(list).setName(item.path)
          .setDesc(`${t('deleted.deletedAt', { date })} · ${humanBytes(item.size)}`), [item.pathId], item.path);
      }
    } catch (e) {
      if (generation !== this.generation) return;
      list.empty();
      list.setAttribute('aria-busy', 'false');
      list.createEl('p', { attr: { role: 'alert' }, text: t('deleted.error', { error: errorText(e) }) });
      new Setting(list).addButton((b) => b.setButtonText(t('history.retry')).onClick(() => this.render()));
    }
  }

  onClose(): void {
    this.generation++;
    this.contentEl.empty();
  }
}
