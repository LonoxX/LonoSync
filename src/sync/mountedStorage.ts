import { TFile, TFolder, normalizePath, type DataAdapter, type FileManager, type Vault } from 'obsidian';
import { unsafeSyncPath } from './safePath';
import type { VaultStorage } from './ports';
import type { Bytes } from '../shared/encoding';

export function normMount(mountPath: string): string {
  return mountPath.replace(/^\/+|\/+$/g, '');
}

export function shareRelative(vaultPath: string, mountPath: string): string | null {
  const prefix = normMount(mountPath);
  if (!prefix) return vaultPath || null;
  if (vaultPath === prefix) return null;
  return vaultPath.startsWith(`${prefix}/`) ? vaultPath.slice(prefix.length + 1) : null;
}

export function shareExcluded(rel: string, custom: readonly string[]): boolean {
  if (unsafeSyncPath(rel)) return true;
  if (rel.split('/').some((seg) => seg.startsWith('.'))) return true;
  return custom.some((c) => rel === c || rel.startsWith(`${c}/`));
}

export class MountedStorage implements VaultStorage {
  private readonly prefix: string;
  private readonly adapter: DataAdapter;

  constructor(
    private vault: Vault,
    private fileManager: Pick<FileManager, 'trashFile'>,
    mountPath: string,
    private isExcluded: (vaultPath: string) => boolean = () => false,
  ) {
    this.prefix = normMount(mountPath);
    this.adapter = vault.adapter;
  }

  private abs(rel: string): string {
    return this.prefix ? `${this.prefix}/${rel}` : rel;
  }

  private static toArrayBuffer(bytes: Bytes): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  async ensureFolder(rel = ''): Promise<void> {
    const full = normalizePath(this.abs(rel));
    if (!full || full === '/') return;
    await this.ensureFolderPath(full);
  }

  private async ensureFolderPath(dir: string): Promise<void> {
    const parts = dir.split('/').filter(Boolean);
    let cur = '';
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      if (this.vault.getAbstractFileByPath(cur)) continue;
      if (await this.adapter.exists(cur)) continue;
      try {
        await this.vault.createFolder(cur);
      } catch {
        /* concurrent create / already exists - fine */
      }
    }
  }

  async read(rel: string): Promise<Bytes> {
    return new Uint8Array(await this.adapter.readBinary(this.abs(rel)));
  }

  async write(rel: string, bytes: Bytes): Promise<void> {
    const full = normalizePath(this.abs(rel));
    const slash = full.lastIndexOf('/');
    if (slash > 0) await this.ensureFolderPath(full.slice(0, slash));
    const data = MountedStorage.toArrayBuffer(bytes);
    const existing = this.vault.getAbstractFileByPath(full);
    if (existing instanceof TFile) {
      await this.vault.modifyBinary(existing, data);
      return;
    }
    if (await this.adapter.exists(full)) {
      await this.adapter.writeBinary(full, data);
      return;
    }
    await this.vault.createBinary(full, data);
  }

  async remove(rel: string): Promise<void> {
    const full = normalizePath(this.abs(rel));
    const f = this.vault.getAbstractFileByPath(full);
    if (f && (await this.fileManager.trashFile(f))) return;
    if (await this.adapter.exists(full)) await this.adapter.remove(full);
  }

  async trash(rel: string): Promise<boolean> {
    const full = normalizePath(this.abs(rel));
    const f = this.vault.getAbstractFileByPath(full);
    if (f) return this.fileManager.trashFile(f);
    if (!(await this.adapter.exists(full))) return true;
    try {
      if (typeof this.adapter.trashLocal === 'function') {
        await this.adapter.trashLocal(full);
        return true;
      }
      if (typeof this.adapter.trashSystem === 'function') return await this.adapter.trashSystem(full);
    } catch {
      /* fall through → caller hard-removes */
    }
    return false;
  }

  async trashLocal(path: string): Promise<boolean> {
    await this.adapter.trashLocal(normalizePath(this.abs(path)));
    return true;
  }

  async exists(rel: string): Promise<boolean> {
    return this.adapter.exists(this.abs(rel));
  }

  async removeEmptyDirs(rel: string): Promise<void> {
    const stop = this.prefix;
    let cur = normalizePath(this.abs(rel)).replace(/\/+$/, '');
    while (cur && cur !== '/' && cur !== '.' && cur !== stop) {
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

  async stat(rel: string): Promise<{ mtime: number; size: number } | null> {
    const s = await this.adapter.stat(this.abs(rel));
    return s ? { mtime: s.mtime, size: s.size } : null;
  }

  async listWithStat(): Promise<{ path: string; mtime: number; size: number }[]> {
    const out: { path: string; mtime: number; size: number }[] = [];
    for (const f of this.vault.getFiles()) {
      const rel = shareRelative(f.path, this.prefix);
      if (rel === null || this.isExcluded(f.path)) continue;
      out.push({ path: rel, mtime: f.stat.mtime, size: f.stat.size });
    }
    return out;
  }

  async list(): Promise<string[]> {
    const out: string[] = [];
    await this.listRecursive(this.prefix, out);
    return out;
  }

  private async listRecursive(dir: string, out: string[]): Promise<void> {
    if (dir && !(await this.adapter.exists(dir))) return;
    const listed = await this.adapter.list(dir);
    for (const f of listed.files) {
      if (this.isExcluded(f)) continue;
      const rel = this.prefix ? f.slice(this.prefix.length + 1) : f;
      out.push(rel);
    }
    for (const d of listed.folders) {
      if (this.isExcluded(d)) continue;
      await this.listRecursive(d, out);
    }
  }
}
