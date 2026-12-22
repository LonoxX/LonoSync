import { normalizePath, TFolder } from 'obsidian';
import type { DataAdapter, FileManager, Vault } from 'obsidian';
import type { VaultStorage } from '../sync/ports';
import type { Bytes } from '../shared/encoding';

export class ObsidianStorage implements VaultStorage {
  private readonly adapter: DataAdapter;

  constructor(
    private vault: Vault,
    private fileManager: Pick<FileManager, 'trashFile'>,
    private isExcluded: (path: string) => boolean,
  ) {
    this.adapter = vault.adapter;
  }

  private static toArrayBuffer(bytes: Bytes): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  async read(path: string): Promise<Bytes> {
    return new Uint8Array(await this.adapter.readBinary(path));
  }

  async write(path: string, bytes: Bytes): Promise<void> {
    const slash = path.lastIndexOf('/');
    if (slash > 0) {
      const dir = path.slice(0, slash);
      if (!(await this.adapter.exists(dir))) await this.adapter.mkdir(dir);
    }
    await this.adapter.writeBinary(path, ObsidianStorage.toArrayBuffer(bytes));
  }

  async remove(path: string): Promise<void> {
    if (await this.adapter.exists(path)) await this.adapter.remove(path);
  }

  async trashLocal(path: string): Promise<boolean> {
    if (typeof this.adapter.trashLocal !== 'function') return false;
    await this.adapter.trashLocal(normalizePath(path));
    return true;
  }

  async exists(path: string): Promise<boolean> {
    return this.adapter.exists(path);
  }

  async removeEmptyDirs(dir: string): Promise<void> {
    let cur = dir.replace(/\/+$/, '');
    while (cur && cur !== '/' && cur !== '.') {
      if (this.isExcluded(cur)) return;
      if (!(await this.adapter.exists(cur))) return;
      const listed = await this.adapter.list(cur);
      if (listed.files.length > 0 || listed.folders.length > 0) return;
      const f = this.vault.getAbstractFileByPath(cur);
      if (f instanceof TFolder) await this.fileManager.trashFile(f);
      else await this.adapter.rmdir(cur, false);
      const slash = cur.lastIndexOf('/');
      cur = slash > 0 ? cur.slice(0, slash) : '';
    }
  }

  async stat(path: string): Promise<{ mtime: number; size: number } | null> {
    const s = await this.adapter.stat(path);
    return s ? { mtime: s.mtime, size: s.size } : null;
  }

  async list(): Promise<string[]> {
    return this.listRecursive('');
  }

  async listWithStat(): Promise<{ path: string; mtime: number; size: number }[]> {
    const out: { path: string; mtime: number; size: number }[] = [];
    for (const f of this.vault.getFiles()) {
      if (this.isExcluded(f.path)) continue;
      out.push({ path: f.path, mtime: f.stat.mtime, size: f.stat.size });
    }
    return out;
  }

  private async listRecursive(dir: string): Promise<string[]> {
    const out: string[] = [];
    const listed = await this.adapter.list(dir);
    for (const f of listed.files) if (!this.isExcluded(f)) out.push(f);
    for (const d of listed.folders) {
      if (this.isExcluded(d)) continue;
      out.push(...(await this.listRecursive(d)));
    }
    return out;
  }
}
