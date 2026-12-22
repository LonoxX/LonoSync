import { App, Modal, Setting } from 'obsidian';
import { t } from '../i18n';

export class ConfirmModal extends Modal {
  constructor(
    app: App,
    private titleText: string,
    private bodyText: string,
    private confirmText: string,
    private onConfirm: () => void | Promise<void>,
    private onCancel?: () => void,
    private alternative?: { label: string; select: () => void },
  ) {
    super(app);
  }

  private confirmed = false;

  onOpen(): void {
    const { contentEl } = this;
    this.titleEl.setText(this.titleText);
    contentEl.createEl('p', { text: this.bodyText });
    const actions = new Setting(contentEl).addButton((b) => b.setButtonText(t('common.cancel')).onClick(() => this.close()));
    const choose = (callback: () => void | Promise<void>) => {
      this.confirmed = true;
      this.close();
      void callback();
    };
    const alternative = this.alternative;
    if (alternative) actions.addButton((b) => b.setButtonText(alternative.label).onClick(() => choose(alternative.select)));
    actions.addButton((b) => {
      b.setButtonText(this.confirmText).onClick(() => choose(this.onConfirm));
      if (alternative) b.setCta();
      else b.setClass('mod-warning');
    });
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.confirmed) this.onCancel?.();
  }
}

export function openSnippetDialog(app: App, matches: { name: string }[]): Promise<'include' | 'omit' | 'cancel'> {
  return new Promise((resolve) =>
    new ConfirmModal(
      app,
      t('snippets.title'),
      t('snippets.body', { names: matches.map((m) => m.name).join(', ') }),
      t('snippets.include'),
      () => resolve('include'),
      () => resolve('cancel'),
      { label: t('snippets.omit'), select: () => resolve('omit') },
    ).open(),
  );
}
