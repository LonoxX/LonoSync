import { transientUploadError } from '../transport/storageRetry';
import { TFile, type EventRef, type TAbstractFile, type Vault } from 'obsidian';
import type { SyncEngine } from './engine';
import type { VaultStorage } from './ports';
import { sha256Hex } from '../crypto/hash';

interface Job {
  attempts: number;
  renameFrom?: string;
  modified?: boolean;
}

export class VaultWatcher {
  private stopped = false;
  private jobs = new Map<string, Job>();
  private ready = new Set<string>();
  private running = new Set<string>();
  private pauseTimer?: number;
  private timers = new Map<string, number>();
  private deleteTimers = new Map<string, number>();
  private static MAX_ATTEMPTS = 7;
  private static MAX_UPLOADS = 4;
  private refs: EventRef[] = [];
  // Atomic saves can emit a transient delete.
  private static DELETE_GRACE_MS = 1200;
  private static RETRY_MS = 15_000;
  private static RETRY_MAX_MS = 5 * 60_000;

  constructor(
    private vault: Vault,
    private storage: VaultStorage,
    private engine: SyncEngine,
    private register: (e: EventRef) => void,
    private isExcluded: (path: string) => boolean,
    private isUploadBlocked: (path: string) => boolean = () => false,
    private debounceMs = 2500,
    private mapPath?: (vaultPath: string) => string | null,
    private isScopeIntact?: () => Promise<boolean>,
    prefix = '',
  ) {
    engine.setRetryUpload((rel) => {
      const path = prefix + rel;
      if (!this.jobs.has(path) || this.running.has(path)) this.schedule(path, engine.pauseMs ? 0 : 15_000);
    });
  }

  get activity(): 'failed' | 'pending' | undefined {
    if (this.engine.activity === 'failed') return 'failed';
    if (this.jobs.size || this.running.size || this.deleteTimers.size) return 'pending';
    return this.engine.activity;
  }

  private mapped(vaultPath: string): string | null {
    if (this.mapPath) return this.mapPath(vaultPath);
    return this.isExcluded(vaultPath) ? null : vaultPath;
  }

  start(): void {
    this.stopped = false;
    const track = (ref: EventRef): void => {
      this.refs.push(ref);
      this.register(ref);
    };
    track(this.vault.on('create', (f) => this.onUpsert(f)));
    track(this.vault.on('modify', (f) => this.onUpsert(f)));
    track(this.vault.on('delete', (f) => void this.onDelete(f.path)));
    track(this.vault.on('rename', (f, oldPath) => this.onRename(f, oldPath)));
  }

  stop(): void {
    this.stopped = true;
    this.engine.stop();
    window.clearTimeout(this.pauseTimer);
    this.pauseTimer = undefined;
    for (const ref of this.refs) this.vault.offref(ref);
    this.refs = [];
    for (const timer of this.timers.values()) window.clearTimeout(timer);
    this.timers.clear();
    for (const timer of this.deleteTimers.values()) window.clearTimeout(timer);
    this.deleteTimers.clear();
    this.jobs.clear();
    this.ready.clear();
  }

  private onUpsert(f: TAbstractFile): void {
    if (!(f instanceof TFile)) return;
    const rel = this.mapped(f.path);
    if (rel === null) return;
    const dt = this.deleteTimers.get(rel);
    if (dt) {
      window.clearTimeout(dt);
      this.deleteTimers.delete(rel);
    }
    const rename = this.jobs.get(f.path);
    if (rename?.renameFrom !== undefined && !this.running.has(f.path)) {
      rename.modified = true;
      return;
    }
    this.schedule(f.path);
  }

  private cancel(path: string): void {
    window.clearTimeout(this.timers.get(path));
    this.timers.delete(path);
    this.jobs.delete(path);
    this.ready.delete(path);
  }

  private schedule(path: string, delay = this.debounceMs, job: Job = { attempts: 0 }): void {
    if (this.stopped) return;
    this.cancel(path);
    this.jobs.set(path, job);
    const pause = this.engine.pauseMs;
    if (pause && delay <= pause) {
      this.ready.add(path);
      this.drain();
      this.engine.changed();
      return;
    }
    this.timers.set(path, window.setTimeout(() => {
      this.timers.delete(path);
      this.ready.add(path);
      this.drain();
    }, delay));
    this.engine.changed();
  }

  private drain(): void {
    if (this.stopped || !this.ready.size) return;
    const pause = this.engine.pauseMs;
    if (pause) {
      this.pauseTimer ??= window.setTimeout(() => {
        this.pauseTimer = undefined;
        this.drain();
      }, pause);
      return;
    }
    for (const path of this.ready) {
      if (this.stopped || this.running.size >= VaultWatcher.MAX_UPLOADS) return;
      if (this.running.has(path)) continue;
      this.ready.delete(path);
      const job = this.jobs.get(path);
      if (!job) continue;
      this.running.add(path);
      void this.flush(path, job).finally(() => {
        this.running.delete(path);
        if (this.jobs.get(path) === job && !this.timers.has(path) && !this.ready.has(path)) this.jobs.delete(path);
        this.engine.changed();
        this.drain();
      });
    }
  }

  private async flush(path: string, job: Job): Promise<void> {
    const rel = this.mapped(path);
    const current = (): boolean => !this.stopped && this.jobs.get(path) === job;
    if (rel === null || this.isUploadBlocked(rel)) return;
    try {
      if (job.renameFrom !== undefined) {
        await this.engine.onLocalRename(job.renameFrom, rel);
        if (job.modified && current()) this.schedule(path);
        return;
      }
      const hash = await sha256Hex(await this.storage.read(rel));
      if (!current() || this.engine.consumeSelfWrite(rel, hash)) return;
      await this.engine.onLocalUpsert(rel);
    } catch (e) {
      if (!current()) return;
      const exists = await this.storage.exists(rel).catch(() => true);
      if (!current()) return;
      if (!exists) {
        this.engine.forgetUpload(rel);
        return;
      }
      this.engine.uploadFailed(rel, e);
      if (!transientUploadError(e) || ++job.attempts >= VaultWatcher.MAX_ATTEMPTS) return;
      const delay = VaultWatcher.RETRY_MS * 2 ** (job.attempts - 1);
      this.schedule(path, Math.min(delay + Math.floor(Math.random() * 2000), VaultWatcher.RETRY_MAX_MS), job);
    }
  }

  private onDelete(path: string): void {
    this.cancel(path);
    const rel = this.mapped(path);
    if (rel === null) {
      this.engine.consumeSelfDelete(path);
      return;
    }
    this.engine.forgetUpload(rel);
    if (this.engine.consumeSelfDelete(rel)) return;
    if (this.isUploadBlocked(rel)) return;
    const prev = this.deleteTimers.get(rel);
    if (prev) window.clearTimeout(prev);
    this.deleteTimers.set(
      rel,
      window.setTimeout(() => void this.confirmDelete(rel), VaultWatcher.DELETE_GRACE_MS),
    );
    this.engine.changed();
  }

  private async confirmDelete(rel: string): Promise<void> {
    const timer = this.deleteTimers.get(rel);
    try {
      await this.checkDelete(rel);
    } finally {
      if (this.deleteTimers.get(rel) === timer) this.deleteTimers.delete(rel);
      this.engine.changed();
    }
  }

  private async checkDelete(rel: string): Promise<void> {
    try {
      if (await this.storage.exists(rel)) return;
    } catch {
      /* couldn't stat → fall through and treat as deleted */
    }
    if (this.isScopeIntact && !(await this.isScopeIntact().catch(() => false))) return;
    if (this.stopped || this.engine.consumeSelfDelete(rel)) return;
    await this.engine.onLocalDelete(rel);
  }

  private onRename(f: TAbstractFile, oldPath: string): void {
    if (!(f instanceof TFile)) return;
    const previous = this.jobs.get(oldPath);
    this.cancel(oldPath);
    const relOld = this.mapped(oldPath);
    const relNew = this.mapped(f.path);
    if (relOld !== null) this.engine.forgetUpload(relOld);
    if (relOld !== null && this.engine.consumeSelfDelete(relOld)) return;
    if (relNew !== null && this.isUploadBlocked(relNew)) return;
    if (relOld !== null && relNew !== null) {
      this.schedule(f.path, 0, { attempts: 0, renameFrom: previous?.renameFrom ?? relOld, modified: !!previous });
    } else if (relOld !== null) {
      // A mount rename can look like every file moved out of scope.
      const prev = this.deleteTimers.get(relOld);
      if (prev) window.clearTimeout(prev);
      this.deleteTimers.set(
        relOld,
        window.setTimeout(() => void this.confirmDelete(relOld), VaultWatcher.DELETE_GRACE_MS),
      );
      this.engine.changed();
    } else if (relNew !== null) {
      this.schedule(f.path);
    }
  }
}
