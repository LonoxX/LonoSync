import { App, Modal, Setting } from 'obsidian';
import { t } from '../i18n';

export class RegisterModal extends Modal {
  private username = '';
  private password = '';
  private token = '';

  constructor(
    app: App,
    private serverUrl: string,
    private onSubmit: (username: string, password: string, token: string) => void | Promise<void>,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    this.titleEl.setText(t('register.title'));
    contentEl.createEl('p', { text: t('register.server', { url: this.serverUrl }), cls: 'setting-item-description' });

    new Setting(contentEl).setName(t('settings.username')).addText((c) =>
      c.onChange((v) => (this.username = v.trim())),
    );
    new Setting(contentEl).setName(t('settings.password')).setDesc(t('register.passwordDesc')).addText((c) => {
      c.inputEl.type = 'password';
      c.onChange((v) => (this.password = v));
    });
    new Setting(contentEl)
      .setName(t('register.invite'))
      .setDesc(t('register.inviteDesc'))
      .addText((c) => c.onChange((v) => (this.token = v.trim())));

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(t('register.submit'))
        .setCta()
        .onClick(() => this.submit()),
    );
  }

  private submit(): void {
    if (!this.username || !this.password) return;
    const { username, password, token } = this;
    this.close();
    void this.onSubmit(username, password, token);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
