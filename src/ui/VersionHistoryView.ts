import { ItemView, Platform, type App, type WorkspaceLeaf, type ViewStateResult } from 'obsidian';
import type { ApiClient } from '../transport/api';
import type { VaultKeys } from '../crypto/keys';
import { VersionHistoryPanel } from './VersionHistoryPanel';
import { t } from '../i18n';

export const HISTORY_VIEW_TYPE = 'lonosync-version-history';
export interface HistoryContext {
  api: ApiClient;
  keys: VaultKeys;
  path: string;
  resolveAuthor: (authorId?: string | null, deviceId?: string | null) => string | undefined;
}

export class VersionHistoryView extends ItemView {
  private historyPanel?: VersionHistoryPanel;
  private historyPath = '';
  private historyRevision?: number;
  private historyClosed = false;

  constructor(leaf: WorkspaceLeaf, private resolveContext: (path: string) => HistoryContext | undefined) {
    super(leaf);
  }

  getViewType(): string { return HISTORY_VIEW_TYPE; }
  getDisplayText(): string { return this.historyPath ? t('history.viewTitle', { name: this.historyPath.split('/').pop() ?? '' }) : t('history.title'); }
  getIcon(): string { return 'history'; }

  async onOpen(): Promise<void> {
    this.historyClosed = false;
    this.contentEl.addClass('lonosync-history-view');
  }

  getState(): Record<string, unknown> {
    return { path: this.historyPath, revision: this.historyPanel?.revision ?? this.historyRevision };
  }

  async setState(state: Record<string, unknown>, result: ViewStateResult): Promise<void> {
    this.historyPath = typeof state.path === 'string' ? state.path : '';
    this.historyRevision = typeof state.revision === 'number' && Number.isSafeInteger(state.revision) ? state.revision : undefined;
    await this.renderHistory();
    await super.setState(state, result);
  }

  private async renderHistory(): Promise<void> {
    if (this.historyClosed) return;
    this.historyPanel?.destroy();
    this.historyPanel = undefined;
    this.contentEl.empty();
    if (!this.historyPath) {
      this.contentEl.createEl('p', { text: t('history.noFile') });
      return;
    }
    const context = this.resolveContext(this.historyPath);
    if (!context) {
      this.contentEl.createEl('p', { text: t('history.needSync') });
      const retry = this.contentEl.createEl('button', { text: t('history.load') });
      retry.addEventListener('click', () => void this.renderHistory());
      return;
    }
    this.historyPanel = new VersionHistoryPanel(this.app, this.contentEl, () => {
      if (!this.historyClosed) void this.renderHistory();
    }, context.api, context.keys, context.path, () => {}, context.resolveAuthor, this.historyPath,
    this.historyRevision, () => {
      this.historyRevision = this.historyPanel?.revision;
      this.app.workspace.requestSaveLayout();
    });
    await this.historyPanel.render();
  }

  async onClose(): Promise<void> {
    this.historyClosed = true;
    this.historyPanel?.destroy();
    this.contentEl.empty();
  }
}

export async function openHistoryWindow(app: App, path: string, revision?: number): Promise<void> {
  if (Platform.isMobile) return;
  const leaf = app.workspace.openPopoutLeaf({ size: { width: 1200, height: 850 } });
  try {
    await leaf.setViewState({ type: HISTORY_VIEW_TYPE, active: true, state: { path, revision } });
    await app.workspace.revealLeaf(leaf);
  } catch (error) {
    leaf.detach();
    throw error;
  }
}
