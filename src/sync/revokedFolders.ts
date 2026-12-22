import { TFolder, type EventRef, type Vault } from 'obsidian';
import { normMount } from './mountedStorage';

export class RevokedFolders {
  private entries = new Map<string, string>();

  constructor(private save: (data: string) => Promise<void>) {}

  listen(vault: Vault, register: (ref: EventRef) => void): void {
    register(vault.on('delete', f => {
      if (f instanceof TFolder) void this.release(normMount(f.path));
    }));
    register(vault.on('rename', (f, oldPath) => {
      if (f instanceof TFolder) void this.release(normMount(oldPath));
    }));
  }

  prune(vault: Vault): void {
    for (const path of this.entries.values()) {
      if (!vault.getFolderByPath(path)) void this.release(path);
    }
  }

  load(raw: string | undefined): void {
    this.entries = new Map<string, string>(JSON.parse(raw ?? '[]') as [string, string][]);
  }

  async block(shareId: string, path: string): Promise<void> {
    this.entries.set(shareId, path);
    await this.save(JSON.stringify([...this.entries]));
  }

  async release(path: string): Promise<void> {
    let changed = false;
    for (const [id, folder] of this.entries) {
      if (folder === path || folder.startsWith(path + '/')) {
        this.entries.delete(id);
        changed = true;
      }
    }
    if (changed) await this.save(JSON.stringify([...this.entries]));
  }

  excludes(path: string, exists: (folder: string) => boolean): boolean {
    for (const folder of this.entries.values()) {
      if (path !== folder && !path.startsWith(folder + '/')) continue;
      if (exists(folder)) return true;
      void this.release(folder);
    }
    return false;
  }
}
