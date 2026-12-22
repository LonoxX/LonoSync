import type { LocalStore, LocalEntry } from './ports';
import { openDb, idbClear, idbGet, idbGetAll, idbPut, idbPutAll, idbDelete } from './idb';

export class IdbLocalStore implements LocalStore {
  private byId = new Map<string, LocalEntry>();
  private byPath = new Map<string, LocalEntry>();
  heldFiles = new Map<string, string>();
  private lastSeq = 0;
  private pending = new Map<string, LocalEntry>();
  private flushScheduled?: Promise<void>;

  private constructor(private db: IDBDatabase) {}

  static async open(name: string): Promise<IdbLocalStore> {
    const db = await openDb(name);
    const store = new IdbLocalStore(db);
    for (const e of await idbGetAll<LocalEntry>(db, 'entries')) {
      store.byId.set(e.pathId, e);
      store.byPath.set(e.path, e);
    }
    store.heldFiles = await idbGet<Map<string, string>>(db, 'meta', 'heldFiles') ?? new Map<string, string>();
    store.lastSeq = (await idbGet<number>(db, 'meta', 'lastSeq')) ?? 0;
    return store;
  }

  private heldWrite?: Promise<void>;

  saveHeldFiles(): Promise<void> {
    this.heldWrite = this.heldFiles.size
      ? idbPut(this.db, 'meta', this.heldFiles, 'heldFiles')
      : idbDelete(this.db, 'meta', 'heldFiles');
    return this.heldWrite;
  }

  getEntry(pathId: string): LocalEntry | undefined {
    return this.byId.get(pathId);
  }
  entryByPath(path: string): LocalEntry | undefined {
    return this.byPath.get(path);
  }
  entries(): LocalEntry[] {
    return [...this.byId.values()];
  }
  async setEntry(e: LocalEntry): Promise<void> {
    const old = this.byId.get(e.pathId);
    if (old && old.path !== e.path) this.byPath.delete(old.path);
    this.byId.set(e.pathId, e);
    this.byPath.set(e.path, e);
    this.pending.set(e.pathId, e);
    return this.scheduleFlush();
  }
  async deleteEntry(pathId: string): Promise<void> {
    const e = this.byId.get(pathId);
    if (e) {
      this.byId.delete(pathId);
      this.byPath.delete(e.path);
    }
    this.pending.delete(pathId); // a queued write for a now-deleted entry must not resurrect it
    await this.flush();
    await idbDelete(this.db, 'entries', pathId);
  }
  getLastSeq(): number {
    return this.lastSeq;
  }
  async setLastSeq(seq: number): Promise<void> {
    this.lastSeq = seq;
    // Flush before persisting lastSeq so crashes cannot leave gaps in the index.
    await this.flush();
    await idbPut(this.db, 'meta', seq, 'lastSeq');
  }

  private scheduleFlush(): Promise<void> {
    this.flushScheduled ??= Promise.resolve().then(() => {
      this.flushScheduled = undefined;
      return this.flush();
    });
    return this.flushScheduled;
  }

  async flush(): Promise<void> {
    if (this.pending.size === 0) return;
    const batch = [...this.pending.values()];
    this.pending.clear();
    try {
      await idbPutAll(this.db, 'entries', batch);
    } catch (e) {
      for (const entry of batch) if (!this.pending.has(entry.pathId)) this.pending.set(entry.pathId, entry);
      throw e;
    }
  }

  getSecret(key: string): Promise<string | undefined> {
    return idbGet<string>(this.db, 'meta', `secret:${key}`);
  }
  async setSecret(key: string, value: string): Promise<void> {
    await idbPut(this.db, 'meta', value, `secret:${key}`);
  }

  isEmpty(): boolean {
    return this.byId.size === 0 && this.lastSeq === 0;
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.flush(), this.heldWrite]);
    this.db.close();
  }

  static deleteDb(name: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error('IndexedDB deletion failed'));
    });
  }

  async clearIndex(): Promise<void> {
    this.pending.clear(); // queued writes must not resurrect entries after the wipe
    this.heldFiles.clear();
    await this.saveHeldFiles();
    await idbClear(this.db, 'entries');
    this.byId.clear();
    this.byPath.clear();
    await this.setLastSeq(0);
  }
}
