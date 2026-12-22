import { sha256Hex } from '../crypto/hash';
import type { LocalEntry, VaultStorage } from './ports';
import { idbGetAll, idbGet, openDb } from './idb';
import { IdbLocalStore } from './idbStore';
import { legacyShareStoreName, shareStoreName } from './storeNames';

async function existingDb(name: string): Promise<IDBDatabase | undefined> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    let absent = false;
    req.onupgradeneeded = () => {
      absent = true;
      req.transaction?.abort();
    };
    req.onerror = () => absent ? resolve(undefined) : reject(req.error ?? new Error('IndexedDB open failed'));
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

export async function folderFingerprint(shareId: string, deviceId: string): Promise<string | undefined> {
  for (const name of [shareStoreName(shareId, deviceId), legacyShareStoreName(shareId)]) {
    const db = await existingDb(name);
    if (!db) continue;
    try {
      const fp = await idbGet<string>(db, 'meta', 'secret:folderKeyFp');
      if (fp) return fp;
    } finally {
      db.close();
    }
  }
}

function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Share index migration aborted'));
  });
}

async function migrate(source: IDBDatabase, name: string, storage: VaultStorage): Promise<boolean> {
  const snapshot = await idbGetAll<LocalEntry>(source, 'entries');
  if (!snapshot.length) return false;
  try {
    const listed = await storage.listWithStat?.();
    const stats = listed && new Map(listed.map(file => [file.path, file]));
    let anchor: LocalEntry | undefined;
    let newer = 0;
    let verified = false;
    for (const entry of snapshot) {
      const stat = stats ? stats.get(entry.path) : await storage.stat(entry.path);
      if (!stat) continue;
      if (stat.mtime > entry.mtime) {
        newer++;
        continue;
      }
      if (stat.size !== entry.size) return false;
      if (stat.mtime < entry.mtime) {
        if (await sha256Hex(await storage.read(entry.path)) !== entry.contentHash) return false;
        verified = true;
      }
      if (!anchor || entry.size < anchor.size) anchor = entry;
    }
    // Equal timestamps can occur in two vaults. Verify the smallest unchanged file.
    if (!verified && anchor) {
      if (await sha256Hex(await storage.read(anchor.path)) !== anchor.contentHash) return false;
    } else if (!verified && newer !== snapshot.length) return false;
  } catch {
    return false;
  }

  // IndexedDB cannot span databases. Persist the winner before copying so only it can retry.
  const claim = source.transaction(['entries', 'meta'], 'readwrite', { durability: 'strict' });
  const meta = claim.objectStore('meta');
  const owner = meta.get('migrationTarget');
  const entries = claim.objectStore('entries').getAll();
  const keys = meta.getAllKeys();
  const values = meta.getAll();
  let unchanged = false;
  entries.onsuccess = () => {
    unchanged = snapshot.length === entries.result.length && snapshot.every((before, i) => {
      const after = entries.result[i] as LocalEntry;
      return before.pathId === after.pathId && before.path === after.path && before.rev === after.rev &&
        before.contentHash === after.contentHash && before.size === after.size && before.mtime === after.mtime;
    });
    if (!unchanged) return;
    if (!owner.result) meta.put(name, 'migrationTarget');
  };
  await committed(claim);
  if (!unchanged || (owner.result && owner.result !== name)) return false;

  const target = await openDb(name);
  try {
    const copy = target.transaction(['entries', 'meta'], 'readwrite', { durability: 'strict' });
    const files = copy.objectStore('entries');
    const data = copy.objectStore('meta');
    const count = files.count();
    const metadata = data.count();
    metadata.onsuccess = () => {
      // A restart after commit must never roll back a populated device index.
      if (count.result || metadata.result) return;
      for (const entry of entries.result) files.put(entry);
      keys.result.forEach((key, i) => {
        if (key !== 'migrationTarget') data.put(values.result[i], key);
      });
    };
    await committed(copy);
  } finally {
    target.close();
  }
  return true;
}

export async function openShareIndex(shareId: string, deviceId: string, storage: VaultStorage): Promise<IdbLocalStore> {
  const name = shareStoreName(shareId, deviceId);
  const old = legacyShareStoreName(shareId);
  const current = await IdbLocalStore.open(name);
  if (!current.isEmpty() || await current.getSecret('legacyChecked')) return current;
  await current.close();
  const source = await existingDb(old);
  if (source) {
    // A concurrent wipe must wait until the target transaction finishes.
    source.onversionchange = null;
    let claimed: boolean;
    try {
      claimed = await migrate(source, name, storage);
    } finally {
      source.close();
    }
    if (claimed) await IdbLocalStore.deleteDb(old);
  }
  const result = await IdbLocalStore.open(name);
  if (source && result.isEmpty()) await result.setSecret('legacyChecked', '1');
  return result;
}

export async function deleteShareIndex(shareId: string, deviceId: string): Promise<void> {
  await IdbLocalStore.deleteDb(legacyShareStoreName(shareId));
  await IdbLocalStore.deleteDb(shareStoreName(shareId, deviceId));
}
