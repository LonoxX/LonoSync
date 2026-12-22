import { errorText, UserError } from '../ui/format';
import { transientUploadError } from '../transport/storageRetry';
import type { VaultKeys } from '../crypto/keys';
import { unsafeSyncPath } from './safePath';
import { encryptChunk, decryptChunk, chunkIdFromPh } from '../shared/crypto/chunk';
import { encryptMeta, decryptMeta, type FileMeta } from '../shared/crypto/meta';
import { computePathId } from '../shared/crypto/pathid';
import { sha256Hex } from '../crypto/hash';
import { chunkRanges } from '../shared/chunking/fastcdc';
import { merge3 } from './merge';
import { diffLines } from '../ui/linediff';
import { CTYPE } from '../shared/constants';
import { t } from '../i18n';

export type ConflictMode = 'copy' | 'newer' | 'local' | 'remote' | 'merge';

type VerifiedFiles = Map<string, { hash: string; mtime: number; size: number }>;

export interface LogOp {
  kind: 'up' | 'down' | 'del' | 'rename';
  text: string;
  deviceId?: string;
  authorId?: string | null;
}

const GLYPH: Record<LogOp['kind'], string> = { up: '↑', down: '↓', del: '🗑', rename: '↻' };

const te = new TextEncoder();
const td = new TextDecoder();
const MERGEABLE_EXT = new Set(['md', 'txt', 'markdown', 'csv']);
function isMergeable(path: string): boolean {
  const dot = path.lastIndexOf('.');
  return MERGEABLE_EXT.has(dot >= 0 ? path.slice(dot + 1).toLowerCase() : '');
}
import type { Bytes } from '../shared/encoding';
import type { ClientMessage, ServerMessage, ChangeItem, SConflict } from '../shared/protocol';
import { type ApiClient, StorageLimitError } from '../transport/api';
import type { VaultStorage, LocalStore, LocalEntry, LastAuthor } from './ports';

function authorOf(ch: ChangeItem, lines?: [number, number][]): LastAuthor | undefined {
  if (!ch.authorId && !ch.deviceId) return undefined;
  return { userId: ch.authorId, deviceId: ch.deviceId || undefined, at: Date.now(), lines };
}

function changedLineRanges(path: string, before: Bytes, after: Bytes): [number, number][] | undefined {
  if (isBinary(path)) return undefined;
  const rows = diffLines(td.decode(before), td.decode(after));
  if (!rows) return undefined;
  const ranges: [number, number][] = [];
  for (const r of rows) {
    if (r.kind !== 'add' || r.newNo === undefined) continue;
    const last = ranges[ranges.length - 1];
    if (last && r.newNo === last[1] + 1) last[1] = r.newNo;
    else ranges.push([r.newNo, r.newNo]);
  }
  return ranges;
}

export interface EngineDeps {
  keys: VaultKeys;
  api: ApiClient;
  storage: VaultStorage;
  store: LocalStore;
  send: (m: ClientMessage) => void;
  deviceId: string;
  userId?: string;
  log?: (msg: string) => void;
  logOp?: (op: LogOp) => void;
  onAttribution?: () => void;
  onActivity?: () => void;
  onProgress?: (scanned: number, total: number, uploaded: number) => void;
  onLimit?: (message: string) => void;
  onQuotaExceeded?: () => void;
  onWarn?: (msg: string) => void;
}

const RECONCILE_CONCURRENCY = 4;
// Do not exceed the server’s MAX_BULK_IDS.
const BULK_CHUNKS = 32;
const CHUNK_CONCURRENCY = 4;
const UPLOAD_CONCURRENCY = 3;
const PREFETCH_MAX_BYTES = 8 * 1024 * 1024;
const RECONCILE_DELETE_GRACE_MS = 1200;
const sleep = (ms: number): Promise<void> => new Promise((r) => window.setTimeout(r, ms));

const STALL_RETRY_MS = 5_000;

class FetchStalledError extends UserError {
  constructor(cause: unknown) {
    super(t('error.downloadStalled', { error: errorText(cause) }));
    this.name = 'FetchStalledError';
  }
}

function isPermanentFetchError(e: unknown): boolean {
  return /failed \((?!429|408)4\d\d\)/.test(String(e));
}

const TEXT_EXT = new Set([
  'md', 'txt', 'json', 'csv', 'canvas', 'css', 'js', 'ts', 'html', 'xml', 'yml', 'yaml', 'svg', 'base',
]);

function isBinary(path: string): boolean {
  const dot = path.lastIndexOf('.');
  return !TEXT_EXT.has(dot >= 0 ? path.slice(dot + 1).toLowerCase() : '');
}
function concat(parts: Bytes[]): Bytes {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
function conflictName(path: string, device: string): string {
  const iso = new Date().toISOString().replace('T', ' ').replace(/[:.]/g, '-');
  const slash = path.lastIndexOf('/');
  const dot = path.lastIndexOf('.');
  const ext = dot > slash ? path.slice(dot) : '';
  const base = dot > slash ? path.slice(0, dot) : path;
  return `${base} (conflict ${device.slice(0, 8)} ${iso})${ext}`;
}
async function mapLimit<T>(items: T[], limit: number, fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx]);
    }
  });
  await Promise.all(workers);
}

interface Pending {
  path: string;
  chunkHashes: string[];
  contentHash: string;
  op: 'create' | 'modify' | 'delete';
  mtime: number;
  size: number;
  renamedFrom?: string;
}

interface HeldUpload { hash: string; notified: boolean }

export class SyncEngine {
  private uploadPauseUntil = 0;
  private rejected = new Map<string, string>();
  private oversized = new Map<string, string>();
  private pendingCommit = new Map<string, Pending[]>();
  private readonly life = new AbortController();
  private disconnected = true;
  private active = 0;
  private failed = new Set<string>();
  private retryUpload?: (path: string) => void;

  private selfWrites = new Map<string, string>();
  private rebuilding: boolean | undefined;
  private historyFailed = false;
  private readonly deletedHeads = new Map<string, { blob?: string | null; rev: number }>();
  private readonly pendingTrash: Map<string, string>;
  private selfDeletes = new Set<string>();
  private pendingDirPrune = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  private reconcilePending = false;
  private autoReconcile = false;
  private conflictMode: ConflictMode = 'copy';
  private excluded?: (path: string) => boolean;
  private uploadBlocked?: (path: string) => boolean;
  private undecryptable = new Set<string>();
  private prefetched = new Map<string, Bytes>();
  private prefetchInFlight = false;
  private stalled = false;
  private recovering = false;
  private stallTimer: ReturnType<typeof window.setTimeout> | undefined;
  private reconcileMinIntervalMs = 0;
  private lastReconcileAt = 0;
  private skipPruneOnce = false;
  private suppressDeletionsUntil = 0;
  private shareMode = false;

  private static DELETE_GUARD_MIN = 10;
  private static DELETE_GUARD_RATIO = 0.5;

  constructor(private d: EngineDeps) {
    this.pendingTrash = d.store?.heldFiles ?? new Map<string, string>();
    const before = this.pendingTrash.size;
    for (const path of this.pendingTrash.keys()) if (d.store.entryByPath(path)) this.pendingTrash.delete(path);
    if (before !== this.pendingTrash.size) void this.saveHeld();
  }

  get heldCount(): number {
    if (!this.excluded) return this.pendingTrash.size;
    let count = 0;
    for (const path of this.pendingTrash.keys()) if (!this.excluded(path)) count++;
    return count;
  }

  heldFiles(prefix = '') {
    return [...this.pendingTrash].filter(([path]) => !this.excluded?.(path)).map(([path, hash]) => ({
      path: prefix + path,
      resolve: async (action: 'upload' | 'trash') => {
        if (this.life.signal.aborted || this.pendingTrash.get(path) !== hash || this.d.store.entryByPath(path) ||
          this.excluded?.(path)) return false;
        if (action === 'trash') {
          const moved = await this.trashKnown(path, hash, true);
          this.changed();
          return moved;
        }
        if (this.disconnected || this.pauseMs || this.uploadBlocked?.(path)) return false;
        const request = { hash, notified: false };
        const sent = await this.onLocalUpsert(path, request);
        return request.notified ? undefined : sent;
      },
    }));
  }

  private async saveHeld(): Promise<void> {
    await this.d.store.saveHeldFiles?.().catch(error => this.d.log?.(t('log.syncError', { error: errorText(error) })));
  }

  private async releaseHeld(path: string): Promise<void> {
    if (this.pendingTrash.delete(path)) await this.saveHeld();
  }

  setRetryUpload(fn: (path: string) => void): void {
    this.retryUpload = fn;
  }

  get pauseMs(): number {
    return Math.max(0, this.uploadPauseUntil - Date.now());
  }

  get activity(): 'failed' | 'pending' | undefined {
    if (this.failed.size || this.rejected.size || this.oversized.size) return 'failed';
    if (this.disconnected || this.active || this.pendingCommit.size || this.reconcilePending || this.stalled) return 'pending';
  }

  changed(): void {
    if (!this.life.signal.aborted) this.d.onActivity?.();
  }

  uploadFailed(path: string, error: unknown): void {
    if (this.life.signal.aborted) return;
    if (!this.failed.has(path)) this.d.log?.(t('log.uploadFailed', { path, error: errorText(error) }));
    this.failed.add(path);
    this.changed();
  }

  forgetUpload(path: string): void {
    this.failed.delete(path);
    this.rejected.delete(path);
    this.oversized.delete(path);
    this.changed();
  }

  disconnect(): void {
    this.disconnected = true;
    this.lastReconcileAt = 0;
    for (const attempts of this.pendingCommit.values()) {
      for (const attempt of attempts) this.failed.add(attempt.path);
    }
    this.pendingCommit.clear();
    this.changed();
  }

  stop(): void {
    this.life.abort();
    this.deletedHeads.clear();
    window.clearTimeout(this.stallTimer);
  }

  // Replies carry only the path ID and arrive in send order.
  private remember(id: string, pending: Pending): boolean {
    if (this.disconnected) {
      this.failed.add(pending.path);
      this.changed();
      return false;
    }
    const attempts = this.pendingCommit.get(id) ?? [];
    attempts.push(pending);
    this.pendingCommit.set(id, attempts);
    this.changed();
    return true;
  }

  private take(id: string): Pending | undefined {
    const attempts = this.pendingCommit.get(id);
    const pending = attempts?.shift();
    if (!attempts?.length) this.pendingCommit.delete(id);
    return pending;
  }

  setConflictMode(m: ConflictMode): void {
    this.conflictMode = m;
  }

  setExcluded(fn: (path: string) => boolean): void {
    this.excluded = fn;
  }

  setUploadBlocked(fn: (path: string) => boolean): void {
    this.uploadBlocked = fn;
  }

  setAutoReconcile(v: boolean): void {
    this.autoReconcile = v;
  }

  skipDeletionsOnNextReconcile(): void {
    this.skipPruneOnce = true;
  }

  suppressDeletionsFor(ms: number): void {
    this.suppressDeletionsUntil = Math.max(this.suppressDeletionsUntil, Date.now() + ms);
  }

  setShareMode(v = true): void {
    this.shareMode = v;
  }

  bootstrap(): void {
    if (this.life.signal.aborted) return;
    this.reconcilePending = true;
    this.changed();
    this.queue = this.queue.then(() => {
      this.stalled = false;
    });
    this.d.send({ t: 'sync-check', lastSeq: this.d.store.getLastSeq() });
  }

  connected(): void {
    this.disconnected = false;
  }

  private onStall(e: unknown): void {
    if (this.life.signal.aborted) return;
    if (!this.stalled) this.d.log?.(t('log.stalled', { error: errorText(e), seconds: STALL_RETRY_MS / 1000 }));
    this.stalled = true;
    this.recovering = true;
    this.prefetched.clear();
    if (this.stallTimer) return;
    this.stallTimer = window.setTimeout(() => {
      this.stallTimer = undefined;
      this.bootstrap();
    }, STALL_RETRY_MS);
  }

  async resync(): Promise<void> {
    await this.d.store.setLastSeq(0);
    this.failed.clear();
    this.rejected.clear();
    this.uploadPauseUntil = 0;
    this.lastReconcileAt = 0;
    this.bootstrap();
  }


  async onLocalUpsert(path: string, manual?: HeldUpload): Promise<boolean> {
    if (this.life.signal.aborted) return false;
    if (this.pauseMs) {
      if (!this.rejected.has(path)) this.retryUpload?.(path);
      return false;
    }
    this.active++;
    this.changed();
    try {
      if (this.disconnected) throw new Error('offline');
      const sent = await this.upload(path, manual);
      this.failed.delete(path);
      return sent;
    } catch (e) {
      if (this.life.signal.aborted || !(await this.d.storage.exists(path).catch(() => true))) return false;
      this.uploadFailed(path, e);
      throw e;
    } finally {
      this.active--;
      this.changed();
    }
  }

  private async upload(path: string, manual?: HeldUpload): Promise<boolean> {
    const bytes = await this.d.storage.read(path);
    const contentHash = await sha256Hex(bytes);
    const existing = this.d.store.entryByPath(path);
    if (manual) {
      if (existing || this.pendingTrash.get(path) !== manual.hash) return false;
    } else {
      if (!existing && this.pendingTrash.get(path) === contentHash) return false;
      await this.releaseHeld(path);
    }
    if (existing && existing.contentHash === contentHash) return false;
    if (this.oversized.get(path) === contentHash) return false;
    this.oversized.delete(path);
    if (this.rejected.get(path) === contentHash) return false;
    this.rejected.delete(path);
    this.logOp({ kind: 'up', text: path, deviceId: this.d.deviceId });

    const chunkIds: string[] = [];
    const chunkHashes: string[] = [];
    const encoded = [];
    for (const r of chunkRanges(bytes)) {
      const enc = await encryptChunk(bytes.subarray(r.start, r.end), this.d.keys.contentKeyRaw, this.d.keys.contentHmacKey);
      encoded.push(enc);
      chunkIds.push(enc.chunkId);
      chunkHashes.push(enc.ph);
    }
    const pathId = await computePathId(path, this.d.keys.pathKey);
    const stat = await this.d.storage.stat(path);
    const mtime = stat?.mtime ?? Date.now();
    const meta: FileMeta = { path, mtime, size: bytes.length, ctype: isBinary(path) ? CTYPE.binary : CTYPE.text, chunkHashes };
    const metaBlob = await encryptMeta(meta, this.d.keys.metaKey);

    if (metaBlob.length > 65536) {
      this.oversized.set(path, contentHash);
      if (manual) manual.notified = !!this.d.onLimit;
      this.d.onLimit?.(t('notice.metaLarge', { path }));
      return false;
    }
    try {
      const needed = await this.missingChunkIds(chunkIds);
      await mapLimit(
        [...new Map(encoded.map((e) => [e.chunkId, e])).values()].filter((e) => needed.has(e.chunkId)),
        UPLOAD_CONCURRENCY,
        async (e) => {
          await this.d.api.putChunk(e.chunkId, e.ciphertext, undefined, this.life.signal);
        },
      );
    } catch (e) {
      if (e instanceof StorageLimitError) {
        this.uploadPauseUntil = Date.now() + 60000;
        this.rejected.set(path, contentHash);
        if (manual) manual.notified = !!this.d.onQuotaExceeded;
        this.d.onQuotaExceeded?.();
        this.d.log?.(t('log.quotaFile', { path }));
        return false;
      }
      throw e;
    }

    if (!(await this.d.storage.exists(path)) || this.life.signal.aborted) return false;
    if (this.pauseMs) {
      this.retryUpload?.(path);
      return false;
    }
    if (manual && (this.pendingTrash.get(path) !== manual.hash || this.d.store.entryByPath(path) ||
      this.excluded?.(path) || this.uploadBlocked?.(path))) return false;
    if (!this.remember(pathId, { path, chunkHashes, contentHash, op: existing ? 'modify' : 'create', mtime, size: bytes.length })) throw new Error('offline');
    this.d.send({ t: 'file-change', op: existing ? 'modify' : 'create', pathId, baseRev: existing?.rev ?? 0, metaBlob, chunkIds, size: bytes.length, mtimeHint: mtime });
    if (manual) await this.releaseHeld(path);
    return true;
  }

  async onLocalDelete(path: string): Promise<void> {
    if (this.life.signal.aborted) return;
    await this.releaseHeld(path);
    this.forgetUpload(path);
    const entry = this.d.store.entryByPath(path);
    if (!entry) return;
    this.logOp({ kind: 'del', text: path, deviceId: this.d.deviceId });
    if (!this.remember(entry.pathId, { path, chunkHashes: [], contentHash: '', op: 'delete', mtime: 0, size: 0 })) return;
    this.d.send({ t: 'file-change', op: 'delete', pathId: entry.pathId, baseRev: entry.rev, metaBlob: null, chunkIds: [], size: 0 });
  }

  async deleteRemoteOnlyUnder(prefix: string): Promise<number> {
    const norm = prefix.replace(/\/+$/, '');
    if (!norm) return 0;
    const doomed = this.d.store.entries().filter((e) => e.path === norm || e.path.startsWith(`${norm}/`));
    for (const e of doomed) await this.onLocalDelete(e.path);
    return doomed.length;
  }

  async onLocalRename(oldPath: string, newPath: string): Promise<void> {
    await this.releaseHeld(oldPath);
    const oldEntry = this.d.store.entryByPath(oldPath);
    if (!oldEntry) {
      await this.onLocalUpsert(newPath);
      return;
    }
    const newPathId = await computePathId(newPath, this.d.keys.pathKey);
    const chunkIds = await Promise.all(oldEntry.chunkHashes.map((ph) => chunkIdFromPh(ph, this.d.keys.contentHmacKey)));
    const stat = await this.d.storage.stat(newPath);
    const mtime = stat?.mtime ?? Date.now();
    const meta: FileMeta = { path: newPath, mtime, size: oldEntry.size, ctype: isBinary(newPath) ? CTYPE.binary : CTYPE.text, chunkHashes: oldEntry.chunkHashes };
    const metaBlob = await encryptMeta(meta, this.d.keys.metaKey);

    if (metaBlob.length > 65536) {
      this.oversized.set(newPath, oldEntry.contentHash);
      this.d.onLimit?.(t('notice.metaLarge', { path: newPath }));
      return;
    }
    if (!(await this.d.storage.exists(newPath)) || this.life.signal.aborted) return;
    if (!this.remember(newPathId, {
      path: newPath,
      chunkHashes: oldEntry.chunkHashes,
      contentHash: oldEntry.contentHash,
      op: 'create',
      mtime,
      size: oldEntry.size,
      renamedFrom: oldEntry.pathId,
    })) throw new Error('offline');
    this.logOp({ kind: 'rename', text: `${oldPath} → ${newPath}`, deviceId: this.d.deviceId });
    this.d.send({ t: 'file-change', op: 'rename', oldPathId: oldEntry.pathId, newPathId, baseRev: this.d.store.getEntry(newPathId)?.rev ?? 0, metaBlob, chunkIds, size: oldEntry.size, mtimeHint: mtime });
    this.forgetUpload(newPath);
  }

  setReconcileMinInterval(ms: number): void {
    this.reconcileMinIntervalMs = ms;
  }

  async reconcile(onProgress = this.d.onProgress, force = true): Promise<void> {
    this.active++;
    this.changed();
    try {
      await this.scan(onProgress, force);
    } finally {
      this.active--;
      this.changed();
    }
  }

  private async scan(onProgress: EngineDeps['onProgress'], force: boolean): Promise<void> {
    if (!force && !this.rebuilding && Date.now() - this.lastReconcileAt < this.reconcileMinIntervalMs) {
      this.d.log?.(t('log.reconcileSkipped'));
      return;
    }
    if (force) {
      this.rejected.clear();
      this.uploadPauseUntil = 0;
    }
    this.lastReconcileAt = Date.now();
    const fast = !force ? await this.d.storage.listWithStat?.() : undefined;
    const paths = fast ? fast.map((f) => f.path) : await this.d.storage.list();
    const statOf = fast && new Map(fast.map((f) => [f.path, f]));
    const present = new Set(paths);
    let removed = false;
    for (const path of this.pendingTrash.keys()) {
      if (this.excluded?.(path) || this.d.store.entryByPath(path) || (!present.has(path) && !await this.d.storage.exists(path))) {
        this.pendingTrash.delete(path);
        removed = true;
      }
    }
    if (removed) await this.saveHeld();
    const held = this.rebuilding && !this.reconcilePending ? await this.checkDeleted(paths) : new Set<string>();
    if (this.life.signal.aborted) return;
    const total = paths.length;
    this.d.log?.(t('log.reconcileStart', { total }));
    let scanned = 0;
    let uploaded = 0;

    await mapLimit(paths, RECONCILE_CONCURRENCY, async (path) => {
      if (this.life.signal.aborted || this.excluded?.(path) || this.uploadBlocked?.(path)) {
        scanned++;
        onProgress?.(scanned, total, uploaded);
        return;
      }
      const entry = this.d.store.entryByPath(path);
      const st = statOf ? statOf.get(path) : await this.d.storage.stat(path);
      if (!(entry && st && entry.mtime === st.mtime && entry.size === st.size)) {
        try {
          if (!held.has(path) && await this.onLocalUpsert(path)) uploaded++;
        } catch (e) {
          if (transientUploadError(e)) this.retryUpload?.(path);
        }
      } else {
        this.failed.delete(path);
      }
      scanned++;
      onProgress?.(scanned, total, uploaded);
    });

    await this.flushDirPrune();

    // A stale index must not trigger deletions on other devices.
    const tracked = this.d.store.entries().filter((e) => !this.uploadBlocked?.(e.path) && !this.excluded?.(e.path));
    const missing: string[] = [];
    await mapLimit(
      tracked.filter((e) => !present.has(e.path)),
      RECONCILE_CONCURRENCY,
      async (entry) => {
        if (!(await this.d.storage.exists(entry.path))) missing.push(entry.path);
      },
    );
    let deleted = 0;
    const suppressed = this.skipPruneOnce || Date.now() < this.suppressDeletionsUntil;
    if (suppressed) {
      this.skipPruneOnce = false;
      if (missing.length) {
        this.d.log?.(t('log.reconcileSetupPhase', { count: missing.length }));
      }
    } else if (missing.length) {
      await sleep(RECONCILE_DELETE_GRACE_MS);
      const stillMissing: string[] = [];
      await mapLimit(missing, RECONCILE_CONCURRENCY, async (path) => {
        if (!(await this.d.storage.exists(path))) stillMissing.push(path);
      });
      deleted = await this.pruneDeletions(stillMissing, tracked.length, t('log.files'));
    }
    this.d.log?.(t('log.reconcileDone', { uploaded, deleted }));
  }

  async pruneDeletions(missing: string[], trackedTotal: number, label: string): Promise<number> {
    if (missing.length === 0) return 0;
    // Small shares bypass DELETE_GUARD_MIN, so block full-share deletion separately.
    if (this.shareMode && missing.length === trackedTotal && trackedTotal > 0) {
      this.d.log?.(t('log.guardShareAll', { total: trackedTotal, label }));
      return 0;
    }
    if (
      missing.length >= SyncEngine.DELETE_GUARD_MIN &&
      missing.length > trackedTotal * SyncEngine.DELETE_GUARD_RATIO
    ) {
      this.d.log?.(t('log.guardRatio', { missing: missing.length, total: trackedTotal, label }));
      return 0;
    }
    for (const path of missing) await this.onLocalDelete(path);
    return missing.length;
  }


  onServerMessage(m: ServerMessage): Promise<void> {
    // Reconcile may still be running inside the message queue.
    const pending = (m.t === 'committed' || m.t === 'conflict' || m.t === 'error') && m.pathId ? this.take(m.pathId) : undefined;
    this.active++;
    if (m.t === 'committed' && pending && !this.pendingCommit.has(m.pathId)) {
      this.forgetUpload(pending.path);
    }
    if (m.t === 'error') {
      if (pending && !['quota-exceeded', 'too-many-files', 'meta-too-large'].includes(m.code)) {
        this.uploadFailed(pending.path, m.code);
      }
      if (m.code === 'quota-exceeded' || m.code === 'too-many-files') {
        this.uploadPauseUntil = Date.now() + 60000;
        if (pending) this.rejected.set(pending.path, pending.contentHash);
        if (m.code === 'quota-exceeded') this.d.onQuotaExceeded?.();
        else this.d.onLimit?.(t('notice.pathLimit'));
      } else if (m.code === 'meta-too-large' && pending) {
        this.oversized.set(pending.path, pending.contentHash);
        this.d.onLimit?.(t('notice.metaLarge', { path: pending.path }));
      }
    }
    this.changed();
    this.queue = this.queue.then(() => this.handle(m, pending)).catch((e) => this.d.log?.(t('log.syncError', { error: errorText(e) }))).finally(() => {
      this.active--;
      this.changed();
    });
    return this.queue;
  }

  private async handle(m: ServerMessage, p?: Pending): Promise<void> {
    switch (m.t) {
      case 'committed': {
        if (p) {
          if (p.op === 'delete') {
            await this.d.store.deleteEntry(m.pathId);
          } else {
            await this.storeEntry({
              pathId: m.pathId,
              path: p.path,
              rev: m.rev,
              chunkHashes: p.chunkHashes,
              contentHash: p.contentHash,
              mtime: p.mtime,
              size: p.size,
              lastAuthor: { userId: this.d.userId, deviceId: this.d.deviceId, at: Date.now() },
            });
            this.d.onAttribution?.();
            if (p.renamedFrom) await this.d.store.deleteEntry(p.renamedFrom);
          }
        }
        if (!this.recovering) await this.advanceSeq(m.seq);
        break;
      }
      case 'change':
        if (this.stalled || this.recovering) break;
        try {
          await this.applyChange(m);
        } catch (e) {
          if (!(e instanceof FetchStalledError)) throw e;
          await this.flushDirPrune();
          this.onStall(e);
          break;
        }
        await this.flushDirPrune();
        await this.advanceSeq(m.seq);
        break;
      case 'sync-batch':
        if (this.stalled) break;
        try {
          this.rebuilding ??= m.fromSeq === 0 && this.d.store.getLastSeq() === 0 && !this.d.store.entries().length;
          this.historyFailed = false;
          const stale = this.rebuilding ? await this.findStale(m.changes) : undefined;
          for (let i = 0; i < m.changes.length; i++) {
            if (this.life.signal.aborted) return;
            this.prefetchAhead(m.changes, i + 1);
            await this.applyChange(m.changes[i], stale);
          }
        } catch (e) {
          if (!(e instanceof FetchStalledError)) throw e;
          await this.flushDirPrune();
          this.onStall(e);
          break;
        }
        this.prefetched.clear();
        await this.flushDirPrune();
        await this.advanceSeq(m.toSeq);
        if (m.done) this.recovering = false;
        if (m.done) {
          const reconcile = this.reconcilePending && this.autoReconcile;
          this.reconcilePending = false;
          try {
            if (reconcile) await this.reconcile(undefined, false);
            else if (this.rebuilding && this.deletedHeads.size) await this.checkDeleted(await this.d.storage.list());
          } finally {
            this.rebuilding = false;
            this.deletedHeads.clear();
          }
        }
        break;
      case 'conflict':
        await this.onConflict(m, p);
        break;
      case 'error':
        this.d.log?.(t('log.serverError', { error: errorText(m.code) }));
        break;
    }
  }

  private markDirPrune(path: string): void {
    const slash = path.lastIndexOf('/');
    if (slash > 0) this.pendingDirPrune.add(path.slice(0, slash));
  }

  private async flushDirPrune(): Promise<void> {
    if (this.pendingDirPrune.size === 0) return;
    const dirs = [...this.pendingDirPrune].sort((a, b) => b.split('/').length - a.split('/').length);
    this.pendingDirPrune.clear();
    for (const dir of dirs) {
      this.selfDeletes.add(dir);
      try {
        await this.d.storage.removeEmptyDirs?.(dir);
      } catch {
        // An empty directory must not block sync.
      }
    }
  }

  private async removeFromRemote(path: string): Promise<void> {
    if (this.shareMode && this.d.storage.trash) {
      try {
        if (await this.d.storage.trash(path)) return;
      } catch {
        /* trash failed → fall back to remove */
      }
    }
    await this.d.storage.remove(path);
  }

  private async matchesHistory(path: string, id: string, bytes: Bytes, head?: FileMeta, rev = Infinity): Promise<boolean> {
    const hashes = await Promise.all(chunkRanges(bytes).map(r => sha256Hex(bytes.subarray(r.start, r.end))));
    const matches = (meta: FileMeta) => meta.path === path && meta.size === bytes.length &&
      Array.isArray(meta.chunkHashes) && meta.chunkHashes.length === hashes.length &&
      hashes.every((hash, i) => meta.chunkHashes[i] === hash);
    if (head && matches(head)) return true;
    if (rev <= 1) return false;
    this.life.signal.throwIfAborted();
    if (this.historyFailed) throw new Error('Version history unavailable');
    const { versions } = await this.d.api.listVersions(id, undefined, this.life.signal).catch(error => {
      this.historyFailed = true;
      throw error;
    });
    for (const version of versions) {
      this.life.signal.throwIfAborted();
      if (!version.metaBlob || version.rev >= rev) continue;
      const meta = await decryptMeta(version.metaBlob, this.d.keys.metaKey).catch(() => undefined);
      if (meta && matches(meta)) return true;
    }
    return false;
  }

  private async findStale(changes: ChangeItem[]): Promise<VerifiedFiles> {
    const stale: VerifiedFiles = new Map();
    await mapLimit(changes, RECONCILE_CONCURRENCY, async ch => {
      const id = ch.op === 'rename' ? ch.newPathId : ch.pathId;
      if (this.life.signal.aborted || this.historyFailed || ch.rev <= 1 || !id || ch.op === 'delete' || !ch.metaBlob || this.d.store.getEntry(id)) return;
      try {
        const meta = await decryptMeta(ch.metaBlob, this.d.keys.metaKey);
        const path = meta.path;
        if (unsafeSyncPath(path) || this.excluded?.(path)) return;
        if (await computePathId(path, this.d.keys.pathKey) !== id) return;
        const stat = await this.d.storage.stat(path);
        if (!stat || this.life.signal.aborted) return;
        const bytes = await this.d.storage.read(path);
        if (await this.matchesHistory(path, id, bytes, meta, ch.rev)) {
          stale.set(id, { ...stat, hash: await sha256Hex(bytes) });
        }
      } catch (error) {
        if (!this.life.signal.aborted) this.d.log?.(t('log.syncError', { error: errorText(error) }));
      }
    });
    return stale;
  }

  private async checkDeleted(paths: string[]): Promise<Set<string>> {
    const held = new Set<string>();
    const candidates = paths.filter(path => !this.d.store.entryByPath(path) && !this.excluded?.(path) &&
      !this.uploadBlocked?.(path) && !this.rejected.has(path) && !this.oversized.has(path));
    const signal = this.life.signal;
    if (!candidates.length || signal.aborted) return held;
    if (this.d.api.listDeleted) {
      try {
        const { files } = await this.d.api.listDeleted(undefined, signal);
        if (signal.aborted) return held;
        for (const file of files) {
          const marker = this.deletedHeads.get(file.pathId);
          this.deletedHeads.set(file.pathId, { blob: file.metaBlob ?? marker?.blob, rev: marker?.rev ?? Infinity });
        }
      } catch (error) {
        this.d.log?.(t('log.syncError', { error: errorText(error) }));
      }
    }
    const known = new Map<string, string>();
    await mapLimit(candidates, RECONCILE_CONCURRENCY, async path => {
      if (signal.aborted || !this.deletedHeads.size) return;
      try {
        const id = await computePathId(path, this.d.keys.pathKey);
        const marker = this.deletedHeads.get(id);
        if (!marker || signal.aborted) return;
        const head = marker.blob ? await decryptMeta(marker.blob, this.d.keys.metaKey).catch(() => undefined) : undefined;
        if (this.life.signal.aborted) return;
        const bytes = await this.d.storage.read(path);
        if (await this.matchesHistory(path, id, bytes, head, marker.rev)) {
          known.set(path, await sha256Hex(bytes));
          held.add(path);
        }
      } catch (error) {
        held.add(path);
        this.d.log?.(t('log.syncError', { error: path + ': ' + errorText(error) }));
      }
    });
    if (signal.aborted) return held;
    const total = paths.length;
    const guarded = known.size > 0 && ((this.shareMode && known.size === total) ||
      (known.size >= SyncEngine.DELETE_GUARD_MIN && known.size > total * SyncEngine.DELETE_GUARD_RATIO));
    if (guarded) {
      const warning = t('log.trashGuard', { count: known.size, total });
      this.d.log?.(warning);
      this.d.onWarn?.(warning);
    }
    let added = false;
    for (const [path, hash] of known) {
      if (signal.aborted) break;
      if (this.d.store.entryByPath(path) || this.pendingTrash.get(path) === hash) continue;
      if (!guarded && await this.trashKnown(path, hash)) continue;
      this.pendingTrash.set(path, hash);
      added = true;
      this.d.log?.(t('log.trashHeld', { path }));
    }
    if (added) await this.saveHeld();
    return held;
  }

  private async trashKnown(path: string, hash: string, manual = false): Promise<boolean> {
    const storage = this.d.storage;
    try {
      if (await sha256Hex(await storage.read(path)) !== hash) return false;
      if (this.life.signal.aborted || this.d.store.entryByPath(path)) return false;
      if (this.excluded?.(path) || (manual && this.pendingTrash.get(path) !== hash)) return false;
      this.selfDeletes.add(path);
      const moved = await storage.trashLocal?.(path);
      if (moved) {
        this.logOp({ kind: 'del', text: path + ' (.trash)' });
        await this.releaseHeld(path);
        if (!manual) this.markDirPrune(path);
        return true;
      }
    } catch {
      // A failed move must never fall back to permanent deletion.
    }
    this.selfDeletes.delete(path);
    return false;
  }

  private async storeEntry(entry: LocalEntry): Promise<void> {
    await this.d.store.setEntry(entry);
    await this.releaseHeld(entry.path);
  }

  private async applyChange(ch: ChangeItem, stale?: VerifiedFiles): Promise<void> {
    if (ch.op === 'rename') {
      if (ch.oldPathId) {
        const oldEntry = this.d.store.getEntry(ch.oldPathId);
        if (oldEntry) {
          // An excluded path stays untouched on disk.
          if (!this.excluded?.(oldEntry.path)) {
            this.selfDeletes.add(oldEntry.path);
            if (await this.d.storage.exists(oldEntry.path)) await this.removeFromRemote(oldEntry.path);
            this.markDirPrune(oldEntry.path);
          }
          await this.d.store.deleteEntry(ch.oldPathId);
        }
      }
      if (ch.newPathId) await this.writeFromChange(ch.newPathId, ch, stale);
      return;
    }

    if (ch.op === 'delete') {
      const pathId = ch.pathId;
      if (!pathId) return;
      const entry = this.d.store.getEntry(pathId);
      if (!entry) {
        if (this.rebuilding && stale) this.deletedHeads.set(pathId, { blob: ch.metaBlob, rev: ch.rev });
        return;
      }
      if (entry && this.excluded?.(entry.path)) return;
      if (entry && (await this.d.storage.exists(entry.path))) {
        const localNow = await sha256Hex(await this.d.storage.read(entry.path));
        if (localNow !== entry.contentHash) {
          await this.d.store.deleteEntry(pathId);
          this.d.log?.(t('log.keptLocalEdit', { path: entry.path }));
          await this.onLocalUpsert(entry.path);
          return;
        }
        this.selfDeletes.add(entry.path);
        await this.removeFromRemote(entry.path);
        this.markDirPrune(entry.path);
      }
      if (entry) this.logOp({ kind: 'del', text: `${entry.path} (remote)`, deviceId: ch.deviceId, authorId: ch.authorId });
      await this.d.store.deleteEntry(pathId);
      if (entry) this.forgetUpload(entry.path);
      return;
    }

    if (ch.pathId) await this.writeFromChange(ch.pathId, ch, stale);
  }

  private logUndecryptable(pathId: string, e: unknown): void {
    if (this.undecryptable.has(pathId)) return;
    if (this.undecryptable.size === 0) {
      this.d.onWarn?.(
        this.shareMode
          ? t('warn.undecryptableShare')
          : t('warn.undecryptable'),
      );
    }
    this.undecryptable.add(pathId);
    const where = this.shareMode
      ? t('log.undecryptableShare')
      : t('log.undecryptable');
    this.d.log?.(t('log.undecryptableDetail', { where, id: pathId.slice(0, 8), error: errorText(e) }));
  }

  private logOp(op: LogOp): void {
    if (this.d.logOp) this.d.logOp(op);
    else this.d.log?.(`${GLYPH[op.kind]} ${op.text}`);
  }

  private async writeFromChange(pathId: string, ch: ChangeItem, stale?: VerifiedFiles): Promise<void> {
    this.deletedHeads.delete(pathId);
    let meta: FileMeta;
    try {
      meta = await decryptMeta(ch.metaBlob as string, this.d.keys.metaKey);
    } catch (e) {
      this.logUndecryptable(pathId, e);
      return;
    }
    if (unsafeSyncPath(meta.path)) {
      this.d.log?.(t('log.unsafeIncoming', { path: JSON.stringify(meta.path) }));
      return;
    }
    if (this.excluded?.(meta.path)) {
      this.d.log?.(t('log.excludedIncoming', { path: meta.path }));
      return;
    }

    // Verify pathId against the decrypted path to prevent aliasing.
    if ((await computePathId(meta.path, this.d.keys.pathKey)) !== pathId) {
      const known = this.d.store.entryByPath(meta.path);
      if ((known && known.pathId !== pathId) || (!this.d.store.getEntry(pathId) && (await this.d.storage.exists(meta.path)))) {
        this.d.log?.(t('log.pathIdMismatch', { path: meta.path }));
        return;
      }
    }

    const existing = this.d.store.getEntry(pathId);
    if (existing && existing.rev >= ch.rev && (await this.d.storage.exists(meta.path))) {
      const st = await this.d.storage.stat(meta.path);
      if (st && st.mtime === existing.mtime && st.size === existing.size) return;
    }

    let bytes: Bytes;
    try {
      // Verify chunk IDs against encrypted meta.chunkHashes to detect server truncation.
      if (!Array.isArray(meta.chunkHashes) || !meta.chunkHashes.every((h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h))) {
        throw new Error('meta without chunk hashes');
      }
      const chunkIds = await Promise.all(meta.chunkHashes.map((ph) => chunkIdFromPh(ph, this.d.keys.contentHmacKey)));
      if (chunkIds.length !== ch.chunkIds.length || chunkIds.some((id, i) => id !== ch.chunkIds[i])) {
        throw new Error('chunk list does not match the file meta');
      }
      const ciphers = await this.fetchChunks(chunkIds);
      const parts = await Promise.all(
        ciphers.map((cipher, i) => decryptChunk(cipher, meta.chunkHashes[i], this.d.keys.contentKeyRaw)),
      );
      bytes = concat(parts);
      if (typeof meta.size === 'number' && bytes.length !== meta.size) throw new Error('file size does not match the file meta');
    } catch (e) {
      if (e instanceof FetchStalledError) throw e;
      this.logUndecryptable(pathId, e);
      return;
    }
    const incomingHash = await sha256Hex(bytes);

    let changedLines: [number, number][] | undefined;

    const checked = existing ? undefined : stale?.get(pathId);
    if (checked?.hash === incomingHash) {
      const current = await this.d.storage.stat(meta.path);
      if (current && current.mtime === checked.mtime && current.size === checked.size) {
        await this.indexEntry(pathId, meta, ch.rev, incomingHash, authorOf(ch), current);
        return;
      }
    }
    // Re-read before overwriting, as the user may have edited during the history request.
    const known = existing?.contentHash ?? checked?.hash;
    if (await this.d.storage.exists(meta.path)) {
      const localBytes = await this.d.storage.read(meta.path);
      const localNow = await sha256Hex(localBytes);
      if (localNow === incomingHash) {
        await this.indexEntry(pathId, meta, ch.rev, incomingHash, authorOf(ch));
        return;
      }
      changedLines = changedLineRanges(meta.path, localBytes, bytes);
      if (localNow !== known) {
        const action = await this.resolveConflict(pathId, meta, ch, bytes, localBytes, existing?.chunkHashes);
        if (action === 'done') return;
      }
    }

    this.selfWrites.set(meta.path, incomingHash);
    await this.d.storage.write(meta.path, bytes);
    await this.indexEntry(pathId, meta, ch.rev, incomingHash, authorOf(ch, changedLines));
    this.logOp({ kind: 'down', text: meta.path, deviceId: ch.deviceId, authorId: ch.authorId });
  }

  private async resolveConflict(
    pathId: string,
    meta: FileMeta,
    ch: ChangeItem,
    remoteBytes: Bytes,
    localBytes: Bytes,
    baseChunkHashes?: string[],
  ): Promise<'done' | 'write-remote'> {
    switch (this.conflictMode) {
      case 'remote':
        this.d.log?.(t('log.conflictServer', { path: meta.path }));
        return 'write-remote';
      case 'local':
        await this.keepLocal(pathId, meta, ch.rev, remoteBytes);
        return 'done';
      case 'newer': {
        const st = await this.d.storage.stat(meta.path);
        if ((st?.mtime ?? 0) > meta.mtime) {
          await this.keepLocal(pathId, meta, ch.rev, remoteBytes);
          return 'done';
        }
        this.d.log?.(t('log.conflictNewer', { path: meta.path }));
        return 'write-remote';
      }
      case 'merge': {
        if (baseChunkHashes && isMergeable(meta.path)) {
          const base = await this.reconstructBase(baseChunkHashes);
          if (base) {
            const merged = merge3(td.decode(base), td.decode(localBytes), td.decode(remoteBytes));
            if (merged.clean) {
              const mergedBytes = te.encode(merged.text);
              const existing = this.d.store.getEntry(pathId);
              if (existing) await this.storeEntry({ ...existing, rev: ch.rev });
              this.selfWrites.set(meta.path, await sha256Hex(mergedBytes));
              await this.d.storage.write(meta.path, mergedBytes);
              await this.onLocalUpsert(meta.path);
              this.d.log?.(t('log.conflictMerged', { path: meta.path }));
              return 'done';
            }
          }
        }
        return this.conflictCopy(meta, localBytes);
      }
      case 'copy':
      default:
        return this.conflictCopy(meta, localBytes);
    }
  }

  private async conflictCopy(meta: FileMeta, localBytes: Bytes): Promise<'write-remote'> {
    const copyPath = conflictName(meta.path, this.d.deviceId);
    await this.d.storage.write(copyPath, localBytes);
    this.d.log?.(t('log.conflictCopy', { path: meta.path, copy: copyPath }));
    this.d.onWarn?.(t('warn.conflictCopy', { path: meta.path, copy: copyPath }));
    void this.onLocalUpsert(copyPath).catch((e) => {
      if (transientUploadError(e)) this.retryUpload?.(copyPath);
    });
    return 'write-remote';
  }

  private async keepLocal(pathId: string, meta: FileMeta, serverRev: number, remoteBytes: Bytes): Promise<void> {
    const { path } = meta;
    const existing = this.d.store.getEntry(pathId);
    if (existing) await this.storeEntry({ ...existing, rev: serverRev });
    else await this.storeEntry({
      pathId, path, rev: serverRev, chunkHashes: meta.chunkHashes,
      contentHash: await sha256Hex(remoteBytes), size: meta.size, mtime: -1,
    });
    this.d.log?.(t('log.conflictLocal', { path }));
    await this.onLocalUpsert(path);
  }

  private async reconstructBase(chunkHashes: string[]): Promise<Bytes | null> {
    try {
      const chunkIds = await Promise.all(chunkHashes.map((ph) => chunkIdFromPh(ph, this.d.keys.contentHmacKey)));
      const ciphers = await this.fetchChunks(chunkIds);
      const parts = await Promise.all(
        ciphers.map((c, i) => decryptChunk(c, chunkHashes[i], this.d.keys.contentKeyRaw)),
      );
      return concat(parts);
    } catch {
      return null;
    }
  }


  private async fetchChunks(chunkIds: string[]): Promise<Bytes[]> {
    const out = new Array<Bytes | undefined>(chunkIds.length);
    const wanted: number[] = [];
    for (let i = 0; i < chunkIds.length; i++) {
      const hit = this.prefetched.get(chunkIds[i]);
      if (hit) out[i] = hit;
      else wanted.push(i);
    }

    for (let b = 0; b < wanted.length; b += BULK_CHUNKS) {
      const slice = wanted.slice(b, b + BULK_CHUNKS);
      const ids = slice.map((i) => chunkIds[i]);
      let got: (Bytes | null)[];
      try {
        got = await this.d.api.getChunks(ids, undefined, this.life.signal);
      } catch (e) {
        if (!isPermanentFetchError(e)) throw new FetchStalledError(e);
        throw e;
      }
      await mapLimit(
        slice.map((idx, k) => ({ idx, k })),
        CHUNK_CONCURRENCY,
        async ({ idx, k }) => {
          if (got[k]) {
            out[idx] = got[k];
            return;
          }
          try {
            out[idx] = await this.d.api.getChunk(chunkIds[idx], undefined, this.life.signal);
          } catch (e) {
            if (!isPermanentFetchError(e)) throw new FetchStalledError(e);
            throw e;
          }
        },
      );
    }

    for (const id of chunkIds) this.prefetched.delete(id);
    return out.map((b, i) => {
      if (!b) throw new Error(`chunk ${chunkIds[i].slice(0, 8)}… unavailable`);
      return b;
    });
  }

  private async missingChunkIds(chunkIds: string[]): Promise<Set<string>> {
    const missing = new Set<string>();
    for (let i = 0; i < chunkIds.length; i += BULK_CHUNKS) {
      const slice = chunkIds.slice(i, i + BULK_CHUNKS);
      for (const id of await this.d.api.missingChunks(slice, undefined, this.life.signal)) missing.add(id);
    }
    return missing;
  }

  private prefetchAhead(changes: ChangeItem[], from: number): void {
    if (this.prefetchInFlight) return;
    const ids: string[] = [];
    let budget = PREFETCH_MAX_BYTES;
    for (let i = from; i < changes.length && budget > 0 && ids.length < BULK_CHUNKS; i++) {
      const ch = changes[i];
      if (ch.op === 'delete') continue;
      for (const id of ch.chunkIds) {
        if (this.prefetched.has(id) || ids.includes(id)) continue;
        ids.push(id);
      }
      budget -= ch.size;
    }
    if (ids.length === 0) return;
    this.prefetchInFlight = true;
    void this.d.api.getChunks(ids, undefined, this.life.signal)
      .then((got) => {
        for (let i = 0; i < ids.length; i++) {
          const b = got[i];
          if (b) this.prefetched.set(ids[i], b);
        }
      })
      .catch(() => {
      })
      .finally(() => {
        this.prefetchInFlight = false;
      });
  }

  private async indexEntry(
    pathId: string,
    meta: FileMeta,
    rev: number,
    contentHash: string,
    lastAuthor?: LastAuthor,
    verifiedStat?: { mtime: number; size: number },
  ): Promise<void> {
    const st = verifiedStat ?? await this.d.storage.stat(meta.path);
    await this.storeEntry({
      pathId,
      path: meta.path,
      rev,
      chunkHashes: meta.chunkHashes,
      contentHash,
      mtime: st?.mtime ?? meta.mtime,
      size: st?.size ?? meta.size,
      lastAuthor: lastAuthor ?? this.d.store.getEntry(pathId)?.lastAuthor,
    });
    this.forgetUpload(meta.path);
    if (lastAuthor) this.d.onAttribution?.();
  }

  private async onConflict(m: SConflict, pending?: Pending): Promise<void> {
    if (m.currentRev === 0 && !m.metaBlob) {
      const stale = this.d.store.getEntry(m.pathId);
      if (stale && stale.rev > 0) await this.d.store.deleteEntry(m.pathId);
      if (pending && pending.op !== 'delete' && stale && stale.rev > 0 && (await this.d.storage.exists(pending.path))) {
        this.d.log?.(t('log.reupload', { path: pending.path }));
        await this.onLocalUpsert(pending.path);
      }
      return;
    }
    await this.writeFromChange(m.pathId, {
      seq: this.d.store.getLastSeq(),
      op: 'modify',
      pathId: m.pathId,
      rev: m.currentRev,
      metaBlob: m.metaBlob,
      chunkIds: m.chunkIds,
      size: m.size,
      deviceId: '',
    });
  }

  private async advanceSeq(seq: number): Promise<void> {
    if (seq > this.d.store.getLastSeq()) {
      await this.d.store.setLastSeq(seq);
      this.d.send({ t: 'ack', seq });
    }
  }


  consumeSelfWrite(path: string, contentHash: string): boolean {
    if (this.selfWrites.get(path) === contentHash) {
      this.selfWrites.delete(path);
      return true;
    }
    return false;
  }
  consumeSelfDelete(path: string): boolean {
    return this.selfDeletes.delete(path);
  }
}
