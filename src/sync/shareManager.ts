import { TFolder, type App, type EventRef, type TAbstractFile } from 'obsidian';
import type { Bytes } from '../shared/encoding';
import type { ClientMessage, ServerMessage } from '../shared/protocol';
import { SyncEngine, type ConflictMode, type LogOp } from './engine';
import type { IdbLocalStore } from './idbStore';
import { VaultWatcher } from './watcher';
import { MountedStorage, normMount, shareRelative, shareExcluded } from './mountedStorage';
import { WsClient } from '../transport/ws';
import { ObsidianApiClient } from '../transport/obsidianApi';
import { ScopedApiClient } from '../transport/scopedApi';
import { ApiError, type IncomingFolderShare, type MyFolderShare } from '../transport/api';
import type { LocalEntry } from './ports';
import { vaultKeysFromMaster, randomVaultKey, type VaultKeys } from '../crypto/keys';
import { grantEpoch, openFolderGrant, randomShareId, wrapFolderKeyV2 } from '../shared/crypto/identity';
import { openOwnerPath, sealOwnerPath } from '../shared/crypto/meta';
import { KeyChangedError, idPin, isAccountId, safetyNumber, unwrapIdentity, type KeyPins, type PinCheck } from '../crypto/trust';
import type { FolderShareMemberInfo } from '../transport/api';
import { encryptJson, decryptJson } from '../shared/crypto/meta';
import { sha256Hex } from '../crypto/hash';
import { t } from '../i18n';
import type { RevokedFolders } from './revokedFolders';
import { deleteShareIndex, folderFingerprint, openShareIndex } from './shareIndex';
import { treeHasFiles } from './mountTarget';
import { unsafeSyncPath } from './safePath';
import { configPathKind } from './configPaths';
import { UserError, errorText } from '../ui/format';

// Deletion suppression must outlast the last bootstrap retry (20 s).
const SHARE_SETTLE_MS = 30_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => window.setTimeout(r, ms));

export interface ShareManagerDeps {
  app: App;
  api: ObsidianApiClient;
  getJwt: () => string;
  userId: string;
  deviceId: string;
  vaultKey: Bytes;
  metaKey: CryptoKey;
  wsUrl: string;
  conflictMode: ConflictMode;
  debounceMs: number;
  shareStaggerMs: number;
  log: (s: string, scope?: string) => void;
  logOp: (op: LogOp, scope: string) => void;
  loadShareMembers: (shareId: string) => Promise<void>;
  onAttribution?: () => void;
  onLimit: (message: string) => void;
  onActivity?: () => void;
  onQuotaExceeded?: (mount?: string) => void;
  notify: (s: string, timeoutMs?: number) => void;
  register: (e: EventRef) => void;
  shareExclusions: (shareId: string) => string[];
  revokedFolders: RevokedFolders;
  mounts: Record<string, string>;
  persistMounts: () => Promise<void>;
  onFolderShared?: (shareId: string, mount: string) => void;
  pins: KeyPins;
}

interface ShareRuntime {
  isOwner: boolean;
  ws: WsClient;
  watcher: VaultWatcher;
  engine: SyncEngine;
  store: IdbLocalStore;
  api: ScopedApiClient;
  keys: VaultKeys;
  mountPath: string;
  wrappedFolderKey: string;
  granterPubKey: string;
  keyFp: string;
  rebootstrapTimers: number[];
}

async function aesKey(raw: Bytes): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export class RotationNeedsConfirmation extends Error {
  constructor(
    readonly shareId: string,
    readonly members: FolderShareMemberInfo[],
  ) {
    super(t('notice.rotationNeedsConfirm'));
    this.name = 'RotationNeedsConfirmation';
  }
}

class GrantRejected extends Error {}

export class ShareManager {
  private engines = new Map<string, ShareRuntime>();
  private labels = new Map<string, string>();
  private priv?: CryptoKey;
  private ownPub?: string;
  private notifiedKeyChange = new Set<string>();
  private started = false;
  private notifiedUnmounted = new Set<string>();
  private accepting = new Set<string>();
  private refreshRunning: Promise<void> | null = null;
  private refreshAgain = false;
  private generations = new Map<string, symbol>();
  private rotating = new Set<string>();
  private blockedRotations = new Set<string>();
  private trustPulledAt = 0;

  constructor(private d: ShareManagerDeps) {}

  setConflictMode(mode: ConflictMode): void {
    this.d.conflictMode = mode;
    for (const { engine } of this.engines.values()) engine.setConflictMode(mode);
  }

  async resyncAll(): Promise<void> {
    await Promise.all(Array.from(this.engines.values(), ({ engine }) => engine.resync()));
  }

  activeMountPrefixes(): string[] {
    return Object.values(this.d.mounts).map(normMount).filter(Boolean);
  }

  // Resolve mounts before the personal pull to exclude shared paths.
  async discoverMounts(): Promise<{ shares: MyFolderShare[] } | undefined> {
    try {
      const mine = await this.d.api.listMyFolderShares();
      let changed = false;
      for (const s of mine.shares) {
        if (!s.ownerPathBlob) continue;
        const bound = await this.d.pins.shareOwner(s.shareId);
        if ((bound && bound !== 'self') || (bound === 'self' && this.d.mounts[s.shareId])) continue;
        const path = await this.ownerMount(s.shareId, s.ownerPathBlob);
        if (!path) continue;
        await this.d.pins.bindShare(s.shareId, 'self');
        if (!this.d.mounts[s.shareId]) {
          this.d.mounts[s.shareId] = path;
          changed = true;
        }
      }
      if (changed) await this.d.persistMounts();
      return mine;
    } catch (e) {
      this.d.log(t('log.share.mountDiscoveryFailed', { error: errorText(e) }));
      return undefined;
    }
  }

  async start(
    kp?: { pubKey: string | null; wrappedPrivKey: string | null },
    mine?: { shares: MyFolderShare[] },
  ): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      const keypair = kp ?? (await this.d.api.getKeypair());
      if (!keypair.wrappedPrivKey) {
        this.d.log(t('log.share.noIdentity'));
        return;
      }
      const id = await unwrapIdentity(keypair.wrappedPrivKey, this.d.vaultKey);
      this.priv = id.priv;
      this.ownPub = id.pubB64;
      if (keypair.pubKey && keypair.pubKey !== id.pubB64) {
        this.d.log(t('log.share.ownKeyMismatch'));
        this.d.notify(t('notice.ownKeyMismatch'), 15000);
      }
      await this.refreshAndStart(mine);
    } catch (e) {
      this.d.log(t('log.share.startFailed', { error: errorText(e) }));
    }
  }

  trackedFiles(): string[] {
    return [...this.engines.values()].flatMap(r => r.store.entries().map(e => r.mountPath + '/' + e.path));
  }

  stop(): void {
    for (const id of [...this.engines.keys()]) this.stopShare(id);
    this.priv = undefined;
    this.ownPub = undefined;
    this.notifiedKeyChange.clear();
    this.started = false;
    this.notifiedUnmounted.clear();
  }

  async refreshAndStart(preloadedMine?: { shares: MyFolderShare[] }): Promise<void> {
    if (this.refreshRunning) {
      this.refreshAgain = true;
      return this.refreshRunning;
    }
    this.refreshRunning = (async () => {
      try {
        do {
          this.refreshAgain = false;
          await this.refreshOnce(preloadedMine);
          preloadedMine = undefined;
        } while (this.refreshAgain);
      } finally {
        this.refreshRunning = null;
      }
    })();
    return this.refreshRunning;
  }

  private async refreshOnce(preloadedMine?: { shares: MyFolderShare[] }): Promise<void> {
    if (!this.priv) return;
    const snapshot = new Map(this.generations);
    const stale = (id: string) => this.rotating.has(id) || snapshot.get(id) !== this.generations.get(id);
    await this.pullTrust(false);
    const [mine, incoming] = await Promise.all([
      preloadedMine ?? this.d.api.listMyFolderShares(),
      this.d.api.listIncomingFolderShares(),
    ]);

    let started = 0;
    const stagger = async (): Promise<void> => {
      if (this.d.shareStaggerMs > 0 && started++ > 0) await sleep(this.d.shareStaggerMs);
    };

    const refused = new Set<string>();
    for (const s of mine.shares) {
      if (stale(s.shareId)) continue;
      if (!s.wrappedFolderKey || !s.granterPubKey || !(await this.ownShareOk(s))) {
        refused.add(s.shareId);
        continue;
      }
      let mount = this.d.mounts[s.shareId];
      if (!mount && s.ownerPathBlob) mount = (await this.ownerMount(s.shareId, s.ownerPathBlob)) ?? '';
      if (!mount) continue;
      this.d.mounts[s.shareId] = mount;
      if (!this.engines.has(s.shareId)) await stagger();
      if (stale(s.shareId)) continue;
      if (s.rotationPending) void this.rotateShareKey(s.shareId).catch((e) => this.rotationFailed(s.shareId, e));
      else await this.startShare(s.shareId, mount, s.wrappedFolderKey, s.granterPubKey, true, s.nameBlob);
    }

    const fresh: string[] = [];
    for (const s of incoming.shares) {
      if (s.status !== 'accepted' || this.accepting.has(s.shareId)) continue;
      const mount = this.d.mounts[s.shareId];
      if (!mount) {
        if (!this.notifiedUnmounted.has(s.shareId)) {
          this.notifiedUnmounted.add(s.shareId);
          fresh.push(s.shareId);
        }
        continue;
      }
      if (!(await this.incomingOk(s))) continue;
      if (!this.engines.has(s.shareId)) await stagger();
      if (stale(s.shareId)) continue;
      await this.startShare(s.shareId, mount, s.wrappedFolderKey, s.granterPubKey, false, s.nameBlob);
    }
    if (fresh.length > 0) {
      this.d.notify(t('notice.sharesNotMounted', { count: fresh.length }), 10000);
    }

    // Missing server entries only detach mounts. Never wipe local files.
    const valid = new Set<string>([...mine.shares.map((s) => s.shareId).filter((id) => !refused.has(id)), ...incoming.shares.map((s) => s.shareId)]);
    for (const shareId of Object.keys(this.d.mounts)) {
      if (!valid.has(shareId) && !stale(shareId)) await this.forgetShare(shareId);
    }
    await this.d.persistMounts();
  }

  private async mountLooksStale(shareId: string, store: IdbLocalStore, storage: MountedStorage): Promise<boolean> {
    try {
      if (store.isEmpty()) return true;
      const onDisk = await storage.list();
      return onDisk.length < store.entries().length;
    } catch (e) {
      this.d.log(t('log.share.stateCheckFailed', { id: shareId.slice(0, 6), error: errorText(e) }));
      return true;
    }
  }

  entryForVaultPath(vaultPath: string): LocalEntry | undefined {
    return this.contextForVaultPath(vaultPath)?.entry;
  }

  trashScopes() {
    return Array.from(this.engines.values(), ({ mountPath, api, keys, isOwner }) => ({
      label: t('deleted.shared', { path: mountPath }), api, keys, canPurge: isOwner, isShare: true,
    }));
  }

  contextForVaultPath(
    vaultPath: string,
  ): { shareId: string; rel: string; api: ScopedApiClient; keys: VaultKeys; entry?: LocalEntry } | undefined {
    for (const [shareId, runtime] of this.engines) {
      const rel = shareRelative(vaultPath, this.d.mounts[shareId] ?? '');
      if (rel === null) continue;
      return { shareId, rel, api: runtime.api, keys: runtime.keys, entry: runtime.store.entryByPath(rel) };
    }
    return undefined;
  }

  private async shareLabel(shareId: string, folderKey: Bytes, nameBlob?: string | null): Promise<string> {
    const cached = this.labels.get(shareId);
    if (cached) return cached;
    let label = shareId.slice(0, 6);
    if (nameBlob) {
      try {
        const { name } = await decryptJson<{ name: string }>(nameBlob, await aesKey(folderKey));
        if (name) label = name;
      } catch {
        /* foreign/rotated key → keep the id */
      }
    }
    this.labels.set(shareId, label);
    return label;
  }

  private async forgetShare(shareId: string): Promise<void> {
    const mount = this.d.mounts[shareId];
    this.stopShare(shareId);
    await deleteShareIndex(shareId, this.d.deviceId);
    delete this.d.mounts[shareId];
    await this.d.persistMounts();
    this.d.log(t('log.share.noAccess', { id: shareId.slice(0, 6), mount: mount ?? '' }));
  }

  private async startShare(
    shareId: string,
    mountPath: string,
    wrappedFolderKey: string,
    granterPubKey: string,
    isOwner: boolean,
    nameBlob?: string | null,
  ): Promise<void> {
    const generation = this.generations.get(shareId);
    const running = this.engines.get(shareId);
    if (running) {
      if (running.wrappedFolderKey === wrappedFolderKey || await this.adoptGrant(running, shareId, wrappedFolderKey, granterPubKey)) return;
      if (this.engines.get(shareId) !== running) return;
      this.stopShare(shareId);
    }
    if (!this.priv) return;
    if (!granterPubKey || granterPubKey !== (await this.d.pins.expectedGranter(shareId, this.ownPub))) {
      this.d.log(t('log.share.untrustedGrant', { id: shareId.slice(0, 6) }));
      return;
    }
    const mount = normMount(mountPath);
    if (!mount) {
      this.d.log(t('log.share.emptyMount', { id: shareId }));
      return;
    }
    let folderKey: Bytes;
    try {
      folderKey = (await this.openGrant(shareId, wrappedFolderKey, granterPubKey)).key;
    } catch (e) {
      this.d.log(t('log.share.untrustedGrant', { id: shareId.slice(0, 6) }) + ` (${errorText(e)})`);
      return;
    }
    const keys = await vaultKeysFromMaster(folderKey);
    const short = await this.shareLabel(shareId, folderKey, nameBlob);
    void this.d.loadShareMembers(shareId);
    if (generation !== this.generations.get(shareId)) return;
    const custom = this.d.shareExclusions(shareId);
    const relEx = (rel: string): boolean => shareExcluded(rel, custom);
    const vaultEx = (vp: string): boolean => {
      const rel = shareRelative(vp, mount);
      return rel !== null && relEx(rel);
    };
    const storage = new MountedStorage(this.d.app.vault, this.d.app.fileManager, mount, vaultEx);
    let store = await openShareIndex(shareId, this.d.deviceId, storage);
    const keyFp = (await sha256Hex(folderKey)).slice(0, 16);
    try {
      const prevFp = await store.getSecret('folderKeyFp');
      if (prevFp && prevFp !== keyFp) {
        this.d.log(t('log.share.keyRotatedReset', { id: short }));
        await store.close();
        await deleteShareIndex(shareId, this.d.deviceId);
        store = await openShareIndex(shareId, this.d.deviceId, storage);
      }
      await store.setSecret('folderKeyFp', keyFp);
    } catch (e) {
      await store.close().catch(() => {});
      throw e;
    }
    if (generation !== this.generations.get(shareId) || !this.priv || this.engines.has(shareId)) {
      await store.close();
      return;
    }
    const api = new ScopedApiClient(this.d.api, shareId);

    const holder: { ws?: WsClient } = {};
    let didInitialPull = false;
    const engine = new SyncEngine({
      keys,
      api,
      storage,
      store,
      deviceId: this.d.deviceId,
      send: (m) => holder.ws?.send(m),
      onActivity: this.d.onActivity,
      onWarn: message => this.d.notify(t('notice.warn', { message }), 8000),
      onQuotaExceeded: () => this.d.onQuotaExceeded?.(isOwner ? undefined : mount),
      onLimit: this.d.onLimit,
      log: (s) => this.d.log(`[${t('log.share.scope', { id: short })}] ${s}`),
      logOp: (op) => this.d.logOp(op, t('log.share.scope', { id: short })),
      onAttribution: () => this.d.onAttribution?.(),
    });
    engine.setAutoReconcile(true);
    engine.setConflictMode(this.d.conflictMode);
    engine.setExcluded(relEx);
    engine.setShareMode(true);
    engine.suppressDeletionsFor(SHARE_SETTLE_MS);

    const ws = new WsClient({
      url: this.d.wsUrl,
      onOpen: () =>
        ws.send({
          t: 'auth',
          jwt: this.d.getJwt(),
          deviceId: this.d.deviceId,
          scope: shareId,
        } as unknown as ClientMessage),
      onMessage: (m: ServerMessage) => {
        if ((m as { t: string }).t === 'share-revoked') {
          void this.handleRevoked(shareId);
          return;
        }
        if ((m as { t: string }).t === 'share-rotated') {
          if (!this.rotating.has(shareId)) void this.handleRotated(shareId);
          return;
        }
        if (m.t === 'auth-ok') {
          engine.connected();
          this.d.log(t('log.share.connected', { id: short }));
          if (!didInitialPull) {
            didInitialPull = true;
            void this.mountLooksStale(shareId, store, storage).then((stale) => {
              if (stale) {
                this.d.log(t('log.share.incomplete', { id: short }));
                void engine.resync();
              } else {
                engine.bootstrap();
              }
            });
          } else {
            engine.bootstrap();
          }
        } else if (m.t === 'auth-fail') {
          const reason = (m as { reason?: string }).reason ?? '';
          if (reason.includes('member')) {
            this.d.log(t('log.share.revoked', { id: short }));
            this.stopShare(shareId);
          } else {
            this.d.log(t('log.share.tokenExpired', { id: short }));
          }
        } else if (m.t === 'wipe') {
          /* device wipes target the personal vault, not shares */
        } else {
          void engine.onServerMessage(m);
        }
      },
      onClose: () => engine.disconnect(),
      log: (s) => this.d.log(`[${t('log.share.scope', { id: short })} ws] ${s}`),
    });
    holder.ws = ws;

    void storage.ensureFolder();

    const mapPath = (vaultPath: string): string | null => {
      const rel = shareRelative(vaultPath, mount);
      return rel !== null && !relEx(rel) ? rel : null;
    };
    const watcher = new VaultWatcher(
      this.d.app.vault,
      storage,
      engine,
      this.d.register,
      () => false,
      () => false,
      this.d.debounceMs,
      mapPath,
      // A moved mount must not propagate as individual deletions.
      async () => {
        const intact = await this.d.app.vault.adapter.exists(mount);
        if (!intact) this.d.log(`[${t('log.share.scope', { id: short })}] ${t('log.share.mountMissing', { mount })}`);
        return intact;
      },
      mount + '/',
    );
    watcher.start();
    ws.connect();
    const rebootstrapTimers = [3000, 8000, 20000].map((ms) =>
      window.setTimeout(() => {
        if (this.engines.has(shareId) && ws.connected) engine.bootstrap();
      }, ms),
    );
    rebootstrapTimers.push(window.setTimeout(() => void this.purgeExcluded(shareId), 6000));
    this.engines.set(shareId, {
      isOwner,
      ws,
      watcher,
      engine,
      store,
      api,
      keys,
      mountPath: mount,
      wrappedFolderKey,
      granterPubKey,
      keyFp,
      rebootstrapTimers,
    });
    if (engine.heldCount) this.d.onActivity?.();
  }

  private async adoptGrant(r: ShareRuntime, shareId: string, wrapped: string, granterPubKey: string): Promise<boolean> {
    try {
      const { key } = await this.openGrant(shareId, wrapped, granterPubKey);
      if ((await sha256Hex(key)).slice(0, 16) !== r.keyFp) return false;
      r.wrappedFolderKey = wrapped;
      r.granterPubKey = granterPubKey;
    } catch (e) {
      this.d.log(t('log.share.untrustedGrant', { id: shareId.slice(0, 6) }) + ` (${errorText(e)})`);
    }
    return true;
  }

  async purgeExcluded(shareId: string): Promise<number> {
    const r = this.engines.get(shareId);
    if (!r || !r.ws.connected) return 0;
    const custom = this.d.shareExclusions(shareId);
    const doomed = r.store.entries().filter((e) => shareExcluded(e.path, custom));
    for (const e of doomed) await r.engine.onLocalDelete(e.path);
    if (doomed.length) {
      this.d.log(t('log.share.excludedRemoved', { id: shareId.slice(0, 6), count: doomed.length }));
    }
    return doomed.length;
  }

  async applyExclusions(shareId: string): Promise<void> {
    const r = this.engines.get(shareId);
    if (!r) return;
    const { mountPath, wrappedFolderKey, granterPubKey } = r;
    this.stopShare(shareId);
    await this.startShare(shareId, mountPath, wrappedFolderKey, granterPubKey, r.isOwner);
  }

  handleVaultRename(f: TAbstractFile, oldPath: string): void {
    if (!(f instanceof TFolder)) return;
    const oldNorm = normMount(oldPath);
    const newNorm = normMount(f.path);
    if (!oldNorm || !newNorm || oldNorm === newNorm) return;

    const moved: Array<{ shareId: string; newMount: string }> = [];
    for (const [shareId, m] of Object.entries(this.d.mounts)) {
      const mount = normMount(m);
      if (!mount) continue;
      if (mount === oldNorm) moved.push({ shareId, newMount: newNorm });
      else if (mount.startsWith(`${oldNorm}/`)) moved.push({ shareId, newMount: `${newNorm}${mount.slice(oldNorm.length)}` });
    }
    if (moved.length === 0) return;

    // Remap and stop watchers before any await to prevent deletes on child renames.
    const restarts: Array<{ shareId: string; newMount: string; isOwner: boolean; wrappedFolderKey: string; granterPubKey: string }> = [];
    for (const { shareId, newMount } of moved) {
      this.d.mounts[shareId] = newMount;
      const r = this.engines.get(shareId);
      if (r) restarts.push({ isOwner: r.isOwner, shareId, newMount, wrappedFolderKey: r.wrappedFolderKey, granterPubKey: r.granterPubKey });
      this.stopShare(shareId);
      this.d.log(t('log.share.mountRenamed', { id: shareId.slice(0, 6), mount: newMount }));
    }

    void (async () => {
      await this.d.persistMounts();
      for (const { shareId, newMount, wrappedFolderKey, granterPubKey, isOwner } of restarts) {
        await this.startShare(shareId, newMount, wrappedFolderKey, granterPubKey, isOwner);
        try {
          if (!isOwner) continue;
          const ownerPathBlob = await sealOwnerPath(newMount, shareId, this.d.metaKey);
          await this.d.api.updateFolderShare(shareId, { ownerPathBlob });
        } catch {
          // The local rename stands even when offline.
        }
      }
    })();
  }

  get heldCount(): number {
    let count = 0;
    for (const { engine } of this.engines.values()) count += engine.heldCount;
    return count;
  }

  heldFiles() {
    return [...this.engines.values()].flatMap(r => r.engine.heldFiles(r.mountPath + '/'));
  }

  get activity(): 'failed' | 'pending' | undefined {
    const states = [...this.engines.values()].map((r) => r.watcher.activity);
    return states.includes('failed') ? 'failed' : states.includes('pending') ? 'pending' : undefined;
  }

  private stopShare(shareId: string): void {
    const r = this.engines.get(shareId);
    if (!r) return;
    for (const timer of r.rebootstrapTimers) window.clearTimeout(timer);
    r.engine.stop();
    r.ws.close();
    r.watcher.stop();
    void r.store.close();
    this.engines.delete(shareId);
    this.d.onActivity?.();
  }

  async handleRevoked(shareId: string): Promise<void> {
    let confirmedGone = false;
    try {
      const [mine, incoming] = await Promise.all([
        this.d.api.listMyFolderShares(),
        this.d.api.listIncomingFolderShares(),
      ]);
      const stillOwner = mine.shares.some((s) => s.shareId === shareId);
      const stillMember = incoming.shares.some((s) => s.shareId === shareId);
      confirmedGone = !stillOwner && !stillMember;
      if (!confirmedGone) {
        this.d.log(t('log.share.stillMember', { id: shareId.slice(0, 6) }));
        return;
      }
    } catch {
      this.d.log(t('log.share.statusUnknown', { id: shareId.slice(0, 6) }));
      return;
    }

    const mount = this.d.mounts[shareId];
    this.stopShare(shareId);
    // Our own folder never goes to the trash on a server's word; only syncing stops.
    if ((await this.d.pins.shareOwner(shareId)) === 'self') {
      await deleteShareIndex(shareId, this.d.deviceId);
      delete this.d.mounts[shareId];
      await this.d.persistMounts();
      this.d.log(t('log.share.noAccess', { id: shareId.slice(0, 6), mount: mount ?? '' }));
      return;
    }
    if (mount) {
      // Keep the personal sync exclusion across refreshes and restarts until removal succeeds.
      await this.d.revokedFolders.block(shareId, normMount(mount));
      delete this.d.mounts[shareId];
      await this.d.persistMounts();
      if (!(await this.wipeMount(mount))) {
        this.d.notify(t('notice.revokedFolderLeft', { mount }), 20000);
        await deleteShareIndex(shareId, this.d.deviceId);
        return;
      }
      await this.d.revokedFolders.release(normMount(mount));
    }
    await deleteShareIndex(shareId, this.d.deviceId);
    delete this.d.mounts[shareId];
    await this.d.persistMounts();
    this.d.notify(t('notice.shareAccessRevoked', { mount: mount ?? shareId }));
  }

  private async wipeMount(mount: string): Promise<boolean> {
    const norm = normMount(mount);
    if (!norm) return false;
    const folder = this.d.app.vault.getFolderByPath(norm);
    if (!folder) return true;
    try {
      const moved = await this.d.app.fileManager.trashFile(folder).then(() => true, () => false);
      // Use the vault trash only after the preferred trash failed.
      if (!moved) await this.d.app.vault.trash(folder, false);
      if (this.d.app.vault.getFolderByPath(norm)) return false;
      this.d.log(t('log.share.trashed', { mount: norm }));
      return true;
    } catch (e) {
      this.d.log(t('log.share.trashFailed', { mount: norm, error: errorText(e) }));
      return false;
    }
  }

  async shareFolder(folderPath: string): Promise<string> {
    if (!this.priv) throw new UserError(t('error.identityNotReady'));
    const mount = normMount(folderPath);
    if (!mount) throw new UserError(t('error.cannotShareRoot'));
    if (this.findShareForMount(mount)) throw new UserError(t('error.alreadyShared'));
    const ownerPub = this.ownPub;
    if (!ownerPub) throw new UserError(t('error.identityNotReady'));

    const folderKey = randomVaultKey();
    const name = mount.split('/').pop() || mount;
    const wanted = randomShareId();
    const selfWrap = await wrapFolderKeyV2(folderKey, this.priv, { shareId: wanted, granterPub: ownerPub, recipientPub: ownerPub }, 0);
    const titleBlob = await encryptJson({ name }, this.d.metaKey);
    const ownerPathBlob = await sealOwnerPath(mount, wanted, this.d.metaKey);
    const nameBlob = await encryptJson({ name }, await aesKey(folderKey));

    const { shareId } = await this.d.api.createFolderShare({
      shareId: wanted,
      selfWrappedFolderKey: selfWrap,
      ownerPubKey: ownerPub,
      titleBlob,
      nameBlob,
      ownerPathBlob,
    });
    if (shareId !== wanted) {
      await this.d.api.deleteFolderShare(shareId).catch(() => {});
      throw new UserError(t('error.shareIdMismatch'));
    }
    this.d.mounts[shareId] = mount;
    await this.d.persistMounts();
    await this.d.pins.bindShare(shareId, 'self');
    await this.d.pins.authorizeMembers(shareId, []);
    await this.startShare(shareId, mount, selfWrap, ownerPub, true);
    this.d.onFolderShared?.(shareId, mount);
    return shareId;
  }

  private async ownKey(s: MyFolderShare): Promise<{ key: Bytes; epoch: number }> {
    const ownerPub = this.ownPub;
    if (!s.wrappedFolderKey || !s.granterPubKey) throw new UserError(t('error.shareNotFound'));
    if (!ownerPub || s.granterPubKey !== ownerPub) throw new UserError(t('error.untrustedGrant'));
    const g = await this.openGrant(s.shareId, s.wrappedFolderKey, s.granterPubKey);
    return { key: g.key, epoch: g.epoch };
  }

  async addMember(shareId: string, username: string): Promise<void> {
    if (!this.priv || !this.ownPub) throw new UserError(t('error.identityNotReady'));
    const mine = await this.d.api.listMyFolderShares();
    const s = mine.shares.find((x) => x.shareId === shareId);
    if (!s) throw new UserError(t('error.shareNotFound'));
    const { key, epoch } = await this.ownKey(s);
    const target = await this.d.api.getUserPubKey(username);
    if (!isAccountId(target.userId) || typeof target.username !== 'string' || target.username.toLowerCase() !== username.toLowerCase()) {
      throw new UserError(t('error.untrustedGrant'));
    }
    await this.d.pins.require(idPin(target.userId), target.username, target.pubKey);
    const wrapped = await wrapFolderKeyV2(key, this.priv, { shareId, granterPub: this.ownPub, recipientPub: target.pubKey }, epoch);
    await this.d.api.addFolderShareMember(shareId, { username, wrappedFolderKey: wrapped, granterPubKey: this.ownPub });
    await this.d.pins.authorizeMembers(shareId, [{ userId: target.userId, pubKey: target.pubKey }]);
  }

  async revokeMember(shareId: string, userId: string): Promise<void> {
    await this.d.api.revokeFolderShareMember(shareId, userId);
    await this.d.pins.removeMember(shareId, userId);
    try {
      await this.rotateShareKey(shareId, { removed: userId });
    } catch (e) {
      if (e instanceof RotationNeedsConfirmation) throw e;
      this.d.notify(e instanceof KeyChangedError ? t('notice.memberKeyChanged', { name: e.userName }) : t('notice.rotationFailed'));
      this.d.log(t('log.share.rotationOfFailed', { id: shareId.slice(0, 6), error: errorText(e) }));
    }
  }

  async memberConfirmed(shareId: string, userId: string, pubKey: string | null): Promise<boolean> {
    const a = (await this.d.pins.members(shareId))?.[userId];
    return !!pubKey && !!a && !a.removed && a.pubKey === pubKey && (await this.d.pins.check(idPin(userId), pubKey)) === 'same';
  }

  async unconfirmedMembers(s: MyFolderShare): Promise<FolderShareMemberInfo[]> {
    const out: FolderShareMemberInfo[] = [];
    for (const m of s.members) {
      if (m.userId === this.d.userId) continue;
      if (!(await this.memberConfirmed(s.shareId, m.userId, m.pubKey))) out.push(m);
    }
    return out;
  }

  async confirmMember(shareId: string, m: FolderShareMemberInfo): Promise<void> {
    if (!m.pubKey || !isAccountId(m.userId)) throw new UserError(t('error.untrustedGrant'));
    await this.d.pins.confirm(idPin(m.userId), m.username, m.pubKey);
    await this.d.pins.authorizeMembers(shareId, [{ userId: m.userId, pubKey: m.pubKey }]);
    this.notifiedKeyChange.clear();
    const s = (await this.d.api.listMyFolderShares()).shares.find((x) => x.shareId === shareId);
    if (!s || s.rotationPending || !this.priv || !this.ownPub) return;
    const { key, epoch } = await this.ownKey(s);
    const wrappedFolderKey = await wrapFolderKeyV2(key, this.priv, { shareId, granterPub: this.ownPub, recipientPub: m.pubKey }, epoch);
    try {
      await this.d.api.regrantFolderShare(shareId, { grants: [{ userId: m.userId, wrappedFolderKey, granterPubKey: this.ownPub }], expectedEpoch: s.keyEpoch });
    } catch (e) {
      this.d.log(t('log.share.regrantFailed', { id: shareId.slice(0, 6), error: errorText(e) }));
    }
  }

  private rotationFailed(shareId: string, e: unknown): void {
    if (e instanceof RotationNeedsConfirmation) {
      if (this.blockedRotations.has(shareId)) return;
      this.blockedRotations.add(shareId);
      this.d.notify(t('notice.rotationNeedsConfirm'), 20000);
      this.d.log(t('log.share.rotationBlocked', { id: shareId.slice(0, 6), names: e.members.map((m) => m.username).join(', ') }));
      return;
    }
    this.d.notify(t('notice.rotationFailed'));
    this.d.log(t('log.share.rotationFailed', { error: errorText(e) }));
  }

  async rotateShareKey(shareId: string, opts: { removed?: string; confirmed?: FolderShareMemberInfo[] } = {}): Promise<void> {
    if (!this.priv) throw new UserError(t('error.identityNotReady'));
    if (this.rotating.has(shareId)) return;
    this.rotating.add(shareId);
    this.generations.set(shareId, Symbol());
    let restore = this.engines.get(shareId);
    this.stopShare(shareId);
    let expected: number | undefined;
    try {
      await this.pullTrust(true);
      for (;;) {
        const mine = await this.d.api.listMyFolderShares();
        const s = mine.shares.find((x) => x.shareId === shareId);
        if (!s?.wrappedFolderKey || !s.granterPubKey) throw new UserError(t('error.shareNotFoundOwner'));
        if (expected !== undefined && s.keyEpoch <= expected) throw new UserError(t('error.untrustedGrant'));
        if (expected !== undefined && grantEpoch(s.wrappedFolderKey) !== s.keyEpoch) throw new UserError(t('error.untrustedGrant'));
        if (!(await this.ownShareOk(s))) throw new UserError(t('error.untrustedGrant'));
        const mount = this.d.mounts[shareId];
        if (!s.rotationPending) {
          restore = undefined;
          this.blockedRotations.delete(shareId);
          if (mount) await this.startShare(shareId, mount, s.wrappedFolderKey, s.granterPubKey, true, s.nameBlob);
          return;
        }
        let rotated;
        try {
          rotated = await this.rotatePending(s, opts);
        } catch (e) {
          if (!(e instanceof ApiError && e.status === 409 && e.code === 'key epoch changed')) throw e;
          restore = undefined;
          expected = s.keyEpoch;
          continue;
        }
        restore = undefined;
        this.blockedRotations.delete(shareId);
        await this.d.pins.noteEpoch(shareId, rotated.epoch);
        await deleteShareIndex(shareId, this.d.deviceId);
        const path = this.d.mounts[shareId];
        if (path && rotated.grant) await this.startShare(shareId, path, rotated.grant, s.granterPubKey, true);
        this.d.log(t('log.share.rotated', { id: shareId.slice(0, 6), epoch: rotated.epoch }));
        return;
      }
    } catch (e) {
      const mount = this.d.mounts[shareId];
      if (restore && mount && this.priv) await this.startShare(shareId, mount, restore.wrappedFolderKey, restore.granterPubKey, true);
      throw e;
    } finally {
      this.generations.set(shareId, Symbol());
      this.rotating.delete(shareId);
    }
  }

  private async rotatePending(
    s: MyFolderShare,
    opts: { removed?: string; confirmed?: FolderShareMemberInfo[] },
  ): Promise<{ epoch: number; grant?: string }> {
    const { shareId } = s;
    const ownerPub = this.ownPub;
    if (!ownerPub || !this.priv) throw new UserError(t('error.identityNotReady'));
    const { key: oldKey, epoch } = await this.ownKey(s);

    const unconfirmed: FolderShareMemberInfo[] = [];
    const authorized = (await this.d.pins.members(shareId)) ?? {};
    for (const m of s.members) {
      // Rotate only for owner-approved members, excluding extra owners and removed accounts.
      if (m.userId === this.d.userId) continue;
      if (m.role === 'owner' || m.userId === opts.removed || authorized[m.userId]?.removed) throw new UserError(t('error.untrustedGrant'));
      if (!isAccountId(m.userId) || typeof m.username !== 'string' || !m.username) throw new UserError(t('error.untrustedGrant'));
      if (!m.pubKey) throw new UserError(t('error.memberNoKey', { name: m.username }));
      if (await this.memberConfirmed(shareId, m.userId, m.pubKey)) continue;
      const ok = opts.confirmed?.some((c) => c.userId === m.userId && c.pubKey === m.pubKey);
      if (!ok) unconfirmed.push(m);
    }
    if (unconfirmed.length) throw new RotationNeedsConfirmation(shareId, unconfirmed);
    for (const c of opts.confirmed ?? []) {
      const m = s.members.find((x) => x.userId === c.userId && x.pubKey === c.pubKey);
      if (!m?.pubKey) continue;
      await this.d.pins.confirm(idPin(m.userId), m.username, m.pubKey);
      await this.d.pins.authorizeMembers(shareId, [{ userId: m.userId, pubKey: m.pubKey }]);
    }

    let name: string | null = null;
    if (s.nameBlob) {
      try {
        name = (await decryptJson<{ name: string }>(s.nameBlob, await aesKey(oldKey))).name;
      } catch {
        /* unreadable old nameBlob - the server keeps the existing one */
      }
    }

    const newKey = randomVaultKey();
    const newEpoch = Math.max(epoch, s.keyEpoch ?? 0) + 1;
    const grants: { userId: string; wrappedFolderKey: string; granterPubKey: string }[] = [];
    for (const m of s.members) {
      // Ignore the server’s copy of our key to prevent substitution.
      const recipientPub = m.userId === this.d.userId ? ownerPub : (m.pubKey as string);
      grants.push({
        userId: m.userId,
        wrappedFolderKey: await wrapFolderKeyV2(newKey, this.priv, { shareId, granterPub: ownerPub, recipientPub }, newEpoch),
        granterPubKey: ownerPub,
      });
    }
    const nameBlob = name ? await encryptJson({ name }, await aesKey(newKey)) : undefined;

    this.d.notify(t('notice.rotating'));
    await this.d.api.rotateFolderShare(shareId, { grants, nameBlob, expectedEpoch: s.keyEpoch });
    return { epoch: newEpoch, grant: grants.find(g => g.userId === this.d.userId)?.wrappedFolderKey };
  }

  private async handleRotated(shareId: string): Promise<void> {
    this.generations.set(shareId, Symbol());
    this.stopShare(shareId);
    try {
      await this.refreshAndStart();
      if (!this.rotating.has(shareId)) {
        const message = this.engines.has(shareId) ? 'log.share.remounted' : 'log.share.noAccessAfterRotation';
        this.d.log(t(message, { id: shareId.slice(0, 6) }));
      }
    } catch (e) {
      this.d.notify(t('notice.rotationFailed'));
      this.d.log(t('log.share.remountFailed', { id: shareId.slice(0, 6), error: errorText(e) }));
    }
  }

  async deleteShare(shareId: string): Promise<void> {
    await this.d.api.deleteFolderShare(shareId);
    this.stopShare(shareId);
    await deleteShareIndex(shareId, this.d.deviceId);
    delete this.d.mounts[shareId];
    await this.d.persistMounts();
  }


  isMounted(shareId: string): boolean {
    return !!this.d.mounts[shareId];
  }

  async acceptShare(shareId: string, mountPath: string): Promise<void> {
    if (!this.priv) throw new UserError(t('error.identityNotReady'));
    const mount = normMount(mountPath);
    if (!mount) throw new UserError(t('error.chooseSubfolder'));
    if (
      unsafeSyncPath(mount) ||
      mount.split('/').some((seg) => seg.startsWith('.')) ||
      configPathKind(mount, this.d.app.vault.configDir) !== 'none'
    )
      throw new UserError(t('error.mountInvalid'));
    if (this.d.mounts[shareId] || this.accepting.has(shareId)) throw new UserError(t('error.alreadyMounted'));
    this.accepting.add(shareId);
    try {
      if (this.findShareForMount(mount, true)) throw new UserError(t('error.mountTaken'));
      const adapter = this.d.app.vault.adapter;
      const segs = mount.split('/');
      for (let i = 1; i < segs.length; i++) {
        const parent = segs.slice(0, i).join('/');
        if ((await adapter.exists(parent)) && (await adapter.stat(parent))?.type !== 'folder') throw new UserError(t('error.mountExists'));
      }
      if (await adapter.exists(mount)) {
        const st = await adapter.stat(mount);
        if (st?.type !== 'folder') throw new UserError(t('error.mountExists'));
        if (await treeHasFiles((dir) => adapter.list(dir), mount)) throw new UserError(t('error.mountExists'));
      }

      const before = (await this.d.api.listIncomingFolderShares()).shares.find((x) => x.shareId === shareId);
      if (!before) throw new UserError(t('error.shareNotFound'));
      const pid = await this.ownerPin(before);
      const bound = await this.d.pins.shareOwner(shareId);
      if (bound && bound !== pid) throw new UserError(t('error.shareOwnerChanged'));
      await this.usableGrant(shareId, before.wrappedFolderKey, before.granterPubKey);
      await this.d.pins.require(pid, before.ownerUsername, before.granterPubKey);
      if (before.status !== 'accepted') await this.d.api.acceptFolderShare(shareId);
      const incoming = await this.d.api.listIncomingFolderShares();
      const s = incoming.shares.find((x) => x.shareId === shareId);
      if (!s) throw new UserError(t('error.shareNotFound'));
      if ((await this.ownerPin(s)) !== pid || s.granterPubKey !== before.granterPubKey) throw new UserError(t('error.shareOwnerChanged'));
      await this.usableGrant(shareId, s.wrappedFolderKey, s.granterPubKey);
      await this.d.pins.bindShare(shareId, pid);
      try {
        this.d.mounts[shareId] = mount;
        await this.d.persistMounts();
        await this.startShare(shareId, mount, s.wrappedFolderKey, s.granterPubKey, false, s.nameBlob);
      } catch (e) {
        this.stopShare(shareId);
        delete this.d.mounts[shareId];
        await this.d.persistMounts().catch(() => {});
        throw e;
      }
    } finally {
      this.accepting.delete(shareId);
    }
  }

  async leaveShare(shareId: string): Promise<void> {
    await this.d.api.revokeFolderShareMember(shareId, this.d.userId);
    this.stopShare(shareId);
    await deleteShareIndex(shareId, this.d.deviceId);
    delete this.d.mounts[shareId];
    await this.d.persistMounts();
  }

  // Only bound v2 grants count, and never an epoch older than one already seen.
  private async checkGrant(shareId: string, wrapped: string, granterPub: string): Promise<{ key: Bytes; epoch: number }> {
    if (!this.priv || !this.ownPub) throw new UserError(t('error.identityNotReady'));
    try {
      grantEpoch(wrapped);
    } catch {
      throw new GrantRejected('old grant format');
    }
    const g = await openFolderGrant(wrapped, this.priv, { shareId, granterPub, recipientPub: this.ownPub });
    const seen = await this.d.pins.epoch(shareId);
    if (seen !== undefined && g.epoch < seen) throw new GrantRejected(`grant epoch ${g.epoch} < ${seen}`);
    return { key: g.key, epoch: g.epoch };
  }

  private async openGrant(shareId: string, wrapped: string, granterPub: string): Promise<{ key: Bytes; epoch: number }> {
    const g = await this.checkGrant(shareId, wrapped, granterPub);
    await this.d.pins.noteEpoch(shareId, g.epoch);
    return g;
  }

  private async ownShareOk(s: Pick<MyFolderShare, 'shareId' | 'wrappedFolderKey' | 'granterPubKey'>): Promise<boolean> {
    const bound = await this.d.pins.shareOwner(s.shareId);
    let ok = !!s.wrappedFolderKey && s.granterPubKey === this.ownPub && (!bound || bound === 'self');
    if (ok) {
      try {
        await this.openGrant(s.shareId, s.wrappedFolderKey as string, s.granterPubKey as string);
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      this.d.log(t('log.share.untrustedGrant', { id: s.shareId.slice(0, 6) }));
      return false;
    }
    if (!bound) await this.d.pins.bindShare(s.shareId, 'self');
    return true;
  }

  // Pin one owner per share. An unbound share must match the stored folderKeyFp.
  private async incomingOk(s: IncomingFolderShare): Promise<boolean> {
    if (!isAccountId(s.ownerId)) {
      if (!this.notifiedKeyChange.has(s.shareId)) {
        this.notifiedKeyChange.add(s.shareId);
        this.d.notify(t('error.shareOwnerUnknown'), 15000);
      }
      return false;
    }
    try {
      const pid = await this.ownerPin(s);
      const bound = await this.d.pins.shareOwner(s.shareId);
      if (bound === 'self' || (bound && bound !== pid)) {
        this.reportKeyProblem(s);
        return false;
      }
      if (!bound && !(await this.sameFolderKeyAsBefore(s.shareId, s.wrappedFolderKey, s.granterPubKey))) {
        this.reportKeyProblem(s);
        return false;
      }
      await this.d.pins.require(pid, s.ownerUsername, s.granterPubKey);
      await this.openGrant(s.shareId, s.wrappedFolderKey, s.granterPubKey);
      if (!bound) await this.d.pins.bindShare(s.shareId, pid);
      return true;
    } catch (e) {
      this.reportKeyProblem(s, e instanceof GrantRejected);
      return false;
    }
  }

  private async ownerMount(shareId: string, blob: string): Promise<string | undefined> {
    let path: string;
    try {
      path = await openOwnerPath(blob, shareId, this.d.metaKey);
    } catch {
      return undefined;
    }
    const mount = normMount(path);
    const other = mount ? this.findShareForMount(mount, true) : undefined;
    if (
      !mount ||
      unsafeSyncPath(mount) ||
      mount.split('/').some((seg) => seg.startsWith('.')) ||
      configPathKind(mount, this.d.app.vault.configDir) !== 'none' ||
      (other !== undefined && other !== shareId)
    ) {
      this.d.log(t('log.share.ownerPathRejected', { id: shareId.slice(0, 6) }));
      return undefined;
    }
    return mount;
  }

  private async usableGrant(shareId: string, wrapped: string, granterPub: string): Promise<void> {
    try {
      await this.checkGrant(shareId, wrapped, granterPub);
    } catch {
      throw new UserError(t('error.untrustedGrant'));
    }
  }

  async ownerPin(s: Pick<IncomingFolderShare, 'ownerId' | 'ownerUsername'>): Promise<string> {
    if (!isAccountId(s.ownerId)) throw new UserError(t('error.shareOwnerUnknown'));
    return idPin(s.ownerId);
  }

  private async sameFolderKeyAsBefore(shareId: string, wrappedFolderKey: string, granterPubKey: string): Promise<boolean> {
    // An incoming share is never granted with our own key; that would be one of ours replayed.
    if (!this.priv || granterPubKey === this.ownPub) return false;
    let fp: string;
    try {
      const g = await this.checkGrant(shareId, wrappedFolderKey, granterPubKey);
      fp = (await sha256Hex(g.key)).slice(0, 16);
    } catch {
      return false;
    }
    return (await folderFingerprint(shareId, this.d.deviceId)) === fp;
  }

  private reportKeyProblem(s: IncomingFolderShare, staleGrant = false): void {
    if (this.notifiedKeyChange.has(s.shareId)) return;
    this.notifiedKeyChange.add(s.shareId);
    if (staleGrant) {
      this.d.notify(t('notice.staleGrant', { name: s.ownerUsername }), 15000);
      this.d.log(t('log.share.untrustedGrant', { id: s.shareId.slice(0, 6) }));
      return;
    }
    this.d.notify(t('notice.ownerKeyChanged', { name: s.ownerUsername }), 15000);
    this.d.log(t('log.share.ownerKeyChanged', { id: s.shareId.slice(0, 6), name: s.ownerUsername }));
  }

  private async pullTrust(force: boolean): Promise<void> {
    const now = Date.now();
    if (!force && now - this.trustPulledAt < 60_000) return;
    this.trustPulledAt = now;
    try {
      await this.d.pins.pull();
    } catch (e) {
      if (force) throw e;
      this.d.log(t('log.trustSyncFailed', { error: errorText(e) }));
    }
  }

  async keyStatus(pinId: string, pubKey: string, name: string): Promise<{ number: string; state: PinCheck } | null> {
    if (!this.ownPub) return null;
    return { number: await safetyNumber(this.ownPub, pubKey), state: await this.d.pins.check(pinId, pubKey, name) };
  }

  async confirmKey(pinId: string, name: string, pubKey: string): Promise<void> {
    await this.d.pins.confirm(pinId, name, pubKey);
    this.notifiedKeyChange.clear();
    await this.refreshAndStart();
  }

  async readShareName(
    shareId: string,
    wrappedFolderKey: string,
    granterPubKey: string,
    nameBlob: string | null,
    incoming?: Pick<IncomingFolderShare, 'ownerId' | 'ownerUsername'>,
  ): Promise<string | null> {
    const bound = await this.d.pins.shareOwner(shareId);
    if (!incoming) {
      if (granterPubKey !== this.ownPub || (bound && bound !== 'self')) return null;
    } else {
      const pid = await this.ownerPin(incoming);
      if (bound === 'self' || (bound && bound !== pid)) return null;
      if ((await this.d.pins.check(pid, granterPubKey, incoming.ownerUsername)) === 'changed') return null;
    }
    if (!this.priv || !this.ownPub || !nameBlob) return null;
    try {
      const folderKey = (await this.checkGrant(shareId, wrappedFolderKey, granterPubKey)).key;
      return (await decryptJson<{ name: string }>(nameBlob, await aesKey(folderKey))).name;
    } catch {
      return null;
    }
  }

  private findShareForMount(mount: string, overlap = false): string | undefined {
    const norm = normMount(mount);
    return Object.entries(this.d.mounts).find(([, m]) => {
      const o = normMount(m);
      if (o === norm) return true;
      if (!overlap) return false;
      const a = norm.toLowerCase();
      const b = o.toLowerCase();
      return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
    })?.[0];
  }

  isReady(): boolean {
    return !!this.priv;
  }
}
