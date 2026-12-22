import { errorText } from './format';
import { App, Modal, Notice, Platform } from 'obsidian';
import type { ApiClient } from '../transport/api';
import type { VaultKeys } from '../crypto/keys';
import { VersionHistoryPanel } from './VersionHistoryPanel';
import { t } from '../i18n';

export class VersionHistoryModal extends Modal {
  private historyPanel?: VersionHistoryPanel;

  constructor(
    app: App,
    private api: ApiClient,
    private keys: VaultKeys,
    private path: string,
    private onRestored: () => void,
    private resolveAuthor?: (authorId?: string | null, deviceId?: string | null) => string | undefined,
    private localPath: string = path,
    private openWindow?: (revision?: number) => Promise<void>,
  ) { super(app); }

  async onOpen(): Promise<void> {
    this.modalEl.addClass('lonosync-history-modal');
    this.titleEl.setText(t('history.title'));
    if (!Platform.isMobile && this.openWindow) {
      const actions = this.contentEl.createDiv({ cls: 'lonosync-history-window-actions' });
      const button = actions.createEl('button', { text: t('history.openWindow') });
      button.addEventListener('click', () => void (async () => {
        button.disabled = true;
        const restoreSelection = this.shouldRestoreSelection;
        this.shouldRestoreSelection = false;
        try {
          await this.openWindow!(this.historyPanel?.revision);
          this.close();
        } catch (error) {
          new Notice(t('notice.windowFailed', { error: errorText(error) }));
          this.shouldRestoreSelection = restoreSelection;
          button.disabled = false;
        }
      })());
    }
    const body = this.contentEl.createDiv();
    this.historyPanel = new VersionHistoryPanel(this.app, body, () => this.close(), this.api, this.keys,
      this.path, this.onRestored, this.resolveAuthor, this.localPath);
    await this.historyPanel.render();
  }

  onClose(): void {
    this.historyPanel?.destroy();
    this.contentEl.empty();
  }
}
