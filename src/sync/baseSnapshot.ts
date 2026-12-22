import { BasesView, FileView, Notice, requireApiVersion, type Plugin, type TFile } from 'obsidian';
import { t } from '../i18n';

export interface BaseSnapshot { columns: string[]; rows: string[][] }

export function registerSnapshot(plugin: Plugin, share: (file: TFile, snapshot: BaseSnapshot) => void): void {
  if (!requireApiVersion('1.10.0')) return;
  const type = 'lonosync-snapshot';
  plugin.registerBasesView(type, {
    name: 'LonoSync', icon: 'share-2',
    factory(controller, container) {
      class Snapshot extends BasesView {
        type = type;
        constructor() { super(controller); }
        onDataUpdated() {
          container.empty();
          const fields = this.config.getOrder();
          if (!fields.length || fields.length > 32 || this.data.data.length > 500) {
            container.createEl('p', { text: t('base.limits') });
            return;
          }
          const columns = fields.map(field => this.config.getDisplayName(field));
          const rows = this.data.data.map(entry => fields.map(field => entry.getValue(field)?.toString() ?? ''));
          const button = container.createEl('button', { text: t('base.shareButton') });
          button.onclick = () => {
            const view = this.app.workspace.getActiveViewOfType(FileView);
            if (!view || view.file?.extension.toLowerCase() !== 'base' || !view.containerEl.contains(container)) {
              new Notice(t('notice.baseOwnTab'));
              return;
            }
            share(view.file, { columns, rows });
          };
          const table = container.createEl('table');
          const header = table.createEl('thead').createEl('tr');
          for (const text of columns) header.createEl('th', { text });
          const body = table.createEl('tbody');
          for (const row of rows) {
            const tr = body.createEl('tr');
            for (const text of row) tr.createEl('td', { text });
          }
        }
      }
      return new Snapshot();
    },
  });
}
