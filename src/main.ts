import { limitNotifier, quotaExceededMessage, quotaWarning } from './quota';
import { App, getLanguage, MarkdownView, Menu, Modal, Notice, Platform, Plugin, PluginSettingTab, Setting, setIcon, TFile, TFolder, normalizePath, type SettingDefinition, type SettingDefinitionItem } from 'obsidian';
import { startBlock } from './sync/startGuard';
import { goneNoteShares } from './sync/noteSharePrune';
import { configCategory, configPathKind, type ConfigCategory } from './sync/configPaths';
import { setLanguage, t } from './i18n';
import { deleteShareIndex } from './sync/shareIndex';
import { vaultStoreName } from './sync/storeNames';
import { isShareable, singleMediaMime } from './sync/shareMedia';
import { registerSnapshot, type BaseSnapshot } from './sync/baseSnapshot';
import { forgetShares, trashTracked } from './sync/remoteWipe';
import { unsafeSyncPath } from './sync/safePath';
import { ObsidianApiClient } from './transport/obsidianApi';
import { AuthError, StorageLimitError } from './transport/api';
import { ObsidianStorage } from './transport/obsidianStorage';
import { WsClient } from './transport/ws';
import { SyncEngine, type ConflictMode, type LogOp } from './sync/engine';
import { IdbLocalStore } from './sync/idbStore';
import { VaultWatcher } from './sync/watcher';
import { RevokedFolders } from './sync/revokedFolders';
import { RotationNeedsConfirmation, ShareManager } from './sync/shareManager';
import { KeyChangedError, KeyPins, idPin, isAccountId } from './crypto/trust';
import type { FolderShareMemberInfo } from './transport/api';
import { normMount } from './sync/mountedStorage';
import { findShareMedia, buildShareMediaManifest, manifestPartIds, uploadShareMedia, type ShareMediaFile, type ShareMediaManifest } from './sync/shareMedia';
import { matchingSnippets, vaultAccent } from './sync/shareSnippets';
import { embeddedNotes, findCanvasShareContent } from './sync/canvasShare';
import { defaultSaverMode, tuningFor, type Tuning } from './tuning';
import { errorText, UserError } from './ui/format';
import { ApiError } from './transport/api';
import { RegisterModal } from './ui/RegisterModal';
import { LogModal, type LogEntry, type LogKind } from './ui/LogModal';
import { blameExtension, setBlame, type BlameInfo } from './ui/blameExtension';
import type { EditorView } from '@codemirror/view';
import { ConfirmModal, openSnippetDialog } from './ui/ConfirmModal';
import { DeletedFilesModal } from './ui/DeletedFilesModal';
import { VersionHistoryModal } from './ui/VersionHistoryModal';
import { VersionHistoryView, HISTORY_VIEW_TYPE, openHistoryWindow, type HistoryContext } from './ui/VersionHistoryView';
import {
  randomSalt,
  randomVaultKey,
  vaultKeysFromMaster,
  deriveMaster,
  wrappingKeyFromMaster,
  authKeyFromMaster,
  wrapVaultKey,
  unwrapVaultKey,
  makeEncCheck,
  verifyEncCheck,
  type VaultKeys,
} from './crypto/keys';
import { authFailAction } from './crypto/authRetry';
import { decryptJson, encryptJson } from './shared/crypto/meta';
import { generateIdentity } from './shared/crypto/identity';
import {
  randomShareKey,
  base64ToUrl,
  encryptShare,
  encodeSharePayload,
  shareKeyToBase64,
  shareKeyFromBase64,
} from './crypto/share';
import { buildLimitsForm, limitsText, problemLine, renderNoteShareList, type NoteShareHost } from './ui/noteShares';
import { buildNoteShareList, type NoteShareItem } from './sync/noteShareList';
import type { ShareLimits } from './sync/shareLimits';
import { fromBase64, toBase64 } from './shared/encoding';
import type { ServerMessage, UsageResponse } from './shared/protocol';
import type { Bytes } from './shared/encoding';

export function canonicalServer(url: string): string {
  const raw = url.trim();
  try {
    const u = new URL(raw);
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch {
    return raw.replace(/\/+$/, '').toLowerCase();
  }
}

interface LonoSyncSettings {
  reviewPending: boolean;
  serverUrl: string;
  username: string;
  password: string;
  deviceId: string;
  deviceLabel: string;
  syncImages: boolean;
  syncAudio: boolean;
  syncVideos: boolean;
  syncPdfs: boolean;
  syncOther: boolean;
  excludedFolders: string[];
  conflictMode: ConflictMode;
  uploadDebounceMs: number;
  receiveOnly: boolean;
  uploadWhitelist: string[];
  shareExclusions: Record<string, string[]>;
  saverMode: boolean;
  showBlame: boolean;
  cfgCore: boolean;
  cfgAppearance: boolean;
  cfgThemes: boolean;
  cfgHotkeys: boolean;
  cfgCorePlugins: boolean;
  cfgCommunityPlugins: boolean;
}

const DEFAULT_SETTINGS: LonoSyncSettings = {
  reviewPending: false,
  serverUrl: '',
  username: '',
  password: '',
  deviceId: '',
  deviceLabel: '',
  syncImages: true,
  syncAudio: true,
  syncVideos: true,
  syncPdfs: true,
  syncOther: true,
  excludedFolders: [],
  conflictMode: 'copy',
  uploadDebounceMs: 2500,
  receiveOnly: false,
  uploadWhitelist: [],
  shareExclusions: {},
  saverMode: defaultSaverMode(),
  showBlame: false,
  cfgCore: false,
  cfgAppearance: false,
  cfgThemes: false,
  cfgHotkeys: false,
  cfgCorePlugins: false,
  cfgCommunityPlugins: false,
};

const IMAGE_EXT = new Set(['bmp', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'avif']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', '3gp', 'flac', 'ogg', 'oga', 'opus']);
const VIDEO_EXT = new Set(['mp4', 'webm', 'ogv', 'mov', 'mkv']);
const NOTE_EXT = new Set(['md', 'canvas', 'txt', 'base']);

// Keep the share key in device-local storage, outside the synced vault.
interface NoteShareEntry {
  token: string;
  key: string;
  sharedAt: number;
  notes?: string[];
}

const SHARE_CIPHER_MAX = 6 * 1024 * 1024;

interface PersistedData {
  settings: Omit<LonoSyncSettings, 'password' | 'deviceId' | 'deviceLabel'>;
}

type Status = 'locked' | 'connecting' | 'synced' | 'offline' | 'error';

const STATUS_ICON: Record<Status, string> = {
  locked: 'lock',
  connecting: 'refresh-cw',
  synced: 'check',
  offline: 'cloud-off',
  error: 'alert-triangle',
};
const statusLabel = (s: Status): string => t(`status.${s}`);

export default class LonoSyncPlugin extends Plugin {
  settings: LonoSyncSettings = { ...DEFAULT_SETTINGS };
  private store?: IdbLocalStore;
  private ws?: WsClient;
  private engine?: SyncEngine;
  private storage?: ObsidianStorage;
  api?: ObsidianApiClient;
  lastUsage?: UsageResponse;
  private keys?: VaultKeys;
  private vaultKey?: Bytes;
  private settingsTab?: LonoSyncSettingTab;
  private lastHeldLabel = '';
  private statusEl?: HTMLElement;
  private statusIconEl?: HTMLElement;
  private statusTextEl?: HTMLElement;
  private ribbonEl?: HTMLElement;
  private status: Status = 'locked';
  private logEntries: LogEntry[] = [];
  private logListeners = new Set<(e: LogEntry) => void>();
  private userId = '';
  private deviceNames = new Map<string, string>();
  private userNames = new Map<string, string>();
  private statusText = 'LonoSync: locked';
  private globalExclusions: string[] = [];
  private statusIcon = STATUS_ICON[this.status];
  private progressText?: string;
  private lastProgressAt = 0;
  private readonly quotaNoticeAt = new Map<string, number>();
  private readonly notifyLimit = limitNotifier(message => new Notice(message));
  private configTimer?: number;
  private exclusionsTimer?: number;
  private watcher?: VaultWatcher;
  private noteShares: Record<string, NoteShareEntry> = {};
  private revokedFolders = new RevokedFolders(async data => {
    await this.store?.setSecret('revokedFolders', data);
  });
  private shareMounts: Record<string, string> = {};
  private shareManager?: ShareManager;
  private jwt = '';
  get signedIn(): boolean {
    return this.jwt !== '';
  }
  private reloginInFlight = false;
  private masterMemo?: { password: string; salt: string; master: Bytes };
  ready: Promise<void> = Promise.resolve();
  storeReady = false;
  private authFailStreak = 0;

  get running(): boolean {
    return !!this.engine;
  }

  async onload(): Promise<void> {
    setLanguage(getLanguage());
    const raw = (await this.loadData()) as { settings?: Partial<LonoSyncSettings> } | null;
    this.settings = { ...DEFAULT_SETTINGS, ...(raw?.settings ?? {}) };

    this.ready = this.initStore(Boolean(raw?.settings));

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('lonosync-status', 'mod-clickable');
    this.statusEl.setAttribute('aria-label', 'LonoSync');
    this.statusIconEl = this.statusEl.createSpan({ cls: 'lonosync-status-icon' });
    this.statusTextEl = this.statusEl.createSpan({ cls: 'lonosync-status-text' });
    this.registerDomEvent(this.statusEl, 'click', (e) => this.showStatusMenu(e));
    this.revokedFolders.listen(this.app.vault, ref => this.registerEvent(ref));
    this.registerEvent(this.app.vault.on('rename', (f, oldPath) => this.shareManager?.handleVaultRename(f, oldPath)));
    if (Platform.isMobile) {
      this.ribbonEl = this.addRibbonIcon(STATUS_ICON[this.status], 'LonoSync', (e) => this.showStatusMenu(e));
    }
    this.addRibbonIcon('share-2', t('noteShares.ribbon'), () => new NoteSharesModal(this.app, this).open());
    this.setStatus('locked');

    this.registerView(HISTORY_VIEW_TYPE, (leaf) => new VersionHistoryView(leaf, (path) => this.historyContext(path)));
    registerSnapshot(this, (file, snapshot) => void this.shareNote(file, snapshot));
    this.settingsTab = new LonoSyncSettingTab(this.app, this);
    this.addSettingTab(this.settingsTab);
    this.registerEditorExtension(blameExtension());
    this.registerEvent(this.app.workspace.on('file-open', (f) => this.refreshBlame(f?.path)));
    this.registerDomEvent(activeDocument, 'visibilitychange', () => {
      if (activeDocument.visibilityState === 'visible') this.ws?.nudge();
    });
    this.addCommand({ id: 'register', name: t('cmd.register'), callback: () => this.promptRegister() });
    this.addCommand({
      id: 'unlock',
      name: t('cmd.start'),
      checkCallback: (checking) => {
        if (this.running) return false;
        if (!checking) void this.startSync();
        return true;
      },
    });
    this.addCommand({
      id: 'lock',
      name: t('cmd.stop'),
      checkCallback: (checking) => {
        if (!this.running) return false;
        if (!checking) this.stopSync();
        return true;
      },
    });
    this.addCommand({ id: 'upload-vault', name: t('cmd.uploadVault'), callback: () => void this.fullUpload() });
    this.addCommand({ id: 'resync', name: t('cmd.resync'), callback: () => void this.resync() });
    this.addCommand({
      id: 'reset-local-state',
      name: t('cmd.resetLocalState'),
      callback: () => this.confirmResetLocalState(),
    });
    this.addCommand({ id: 'show-log', name: t('cmd.showLog'), callback: () => this.showLog() });
    this.addCommand({ id: 'deleted-files', name: t('cmd.deletedFiles'), callback: () => this.showDeletedFiles() });
    this.addCommand({ id: 'open-settings', name: t('cmd.openSettings'), callback: () => this.openSettings() });
    this.addCommand({
      id: 'version-history',
      name: t('cmd.versionHistory'),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) this.showVersionHistory(file.path);
        return true;
      },
    });
    this.addCommand({
      id: 'upload-active-file',
      name: t('cmd.uploadActiveFile'),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.engine) return false;
        if (!checking) void this.uploadPath(file.path);
        return true;
      },
    });
    this.addCommand({
      id: 'share-note',
      name: t('cmd.shareNote'),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !isShareable(file) || !this.running) return false;
        if (!checking) void this.shareNote(file);
        return true;
      },
    });
    this.addCommand({
      id: 'manage-note-shares',
      name: t('cmd.manageNoteShares'),
      callback: () => new NoteSharesModal(this.app, this).open(),
    });
    this.addCommand({
      id: 'manage-folder-shares',
      name: t('cmd.manageFolderShares'),
      callback: () => new SharedFoldersModal(this.app, this).open(),
    });

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (!this.engine) return;
        if (file instanceof TFile) {
          menu.addItem((i) =>
            i.setTitle(t('fileMenu.uploadFile')).setIcon('upload').onClick(() => void this.uploadPath(file.path)),
          );
          if (isShareable(file)) {
            const shared = !!this.noteShares[file.path];
            menu.addItem((i) =>
              i
                .setTitle(shared ? t('fileMenu.updateShare') : t('fileMenu.shareNote'))
                .setIcon('share-2')
                .onClick(() => void this.shareNote(file)),
            );
            if (shared) {
              menu.addItem((i) =>
                i.setTitle(t('fileMenu.copyLink')).setIcon('link').onClick(() => void this.copyShareLink(file.path)),
              );
              menu.addItem((i) =>
                i
                  .setTitle(t('fileMenu.unshare'))
                  .setIcon('trash-2')
                  .onClick(() => void this.revokeNoteShare(file.path)),
              );
            }
          }
        } else if (file instanceof TFolder) {
          menu.addItem((i) =>
            i.setTitle(t('fileMenu.uploadFolder')).setIcon('upload').onClick(() => void this.uploadFolder(file.path)),
          );
          menu.addItem((i) =>
            i
              .setTitle(t('fileMenu.shareFolder'))
              .setIcon('users')
              .onClick(() =>
                new TextPromptModal(this.app, {
                  title: t('shareFolder.title', { name: file.name }),
                  desc: t('shareFolder.desc'),
                  placeholder: t('common.usernamePlaceholder'),
                  cta: t('shareFolder.cta'),
                  onSubmit: (username) => void this.shareFolderWithUser(file.path, username),
                }).open(),
              ),
          );
          menu.addItem((i) =>
            i
              .setTitle(t('fileMenu.allowUploads'))
              .setIcon('list-plus')
              .onClick(() => void this.addToUploadWhitelist(file.path)),
          );
        }
      }),
    );

    this.app.workspace.onLayoutReady(() => {
      void this.ready.then(() => {
        this.revokedFolders.prune(this.app.vault);
        if (this.settings.serverUrl.trim() && this.settings.username && this.settings.password) {
          return this.startSync();
        }
      });
    });
  }

  onunload(): void {
    this.stopSync();
    void this.store?.close();
  }

  private async initStore(hasSettings: boolean): Promise<void> {
    const appId = (this.app as unknown as { appId?: string }).appId;
    const storeKey = vaultStoreName(appId, this.app.vault.getName());
    const store = await IdbLocalStore.open(storeKey);
    this.store = store;

    // Syncing the device ID would make multiple devices share one identity.
    let deviceId = await store.getSecret('deviceId');
    if (deviceId && !hasSettings) this.settings.reviewPending = true;
    if (!deviceId) {
      deviceId = crypto.randomUUID();
      await store.setSecret('deviceId', deviceId);
    }
    this.settings.deviceId = deviceId;
    this.settings.deviceLabel = (await store.getSecret('deviceLabel')) ?? '';
    this.settings.password = (await store.getSecret('password')) ?? '';
    this.noteShares = await this.loadNoteShares();
    this.shareMounts = await this.loadShareMounts();
    this.revokedFolders.load(await store.getSecret('revokedFolders'));
    await this.persist();
    this.storeReady = true;
  }

  promptRegister(): void {
    const serverUrl = this.settings.serverUrl?.trim();
    if (!serverUrl) {
      new Notice(t('notice.needServerUrl'));
      return;
    }
    new RegisterModal(this.app, serverUrl, async (username, password, token) => {
      try {
        const api = new ObsidianApiClient(serverUrl.replace(/\/+$/, ''));
        if (password.length < 8) throw new UserError(t('error.passwordTooShort'));
        const salt = toBase64(randomSalt());
        await api.registerWithKey(username, await authKeyFromMaster(await this.masterFor(password, salt)), salt, token || undefined);
        this.settings.username = username;
        await this.setPassword(password);
        await this.persist();
        new Notice(t('notice.accountCreated', { name: username }));
        void this.startSync();
      } catch (e) {
        new Notice(t('notice.registerFailed', { error: errorText(e) }));
      }
    }).open();
  }

  private get configDir(): string {
    return this.app.vault.configDir;
  }

  private isExcluded(path: string): boolean {
    if (unsafeSyncPath(path)) return true;
    const kind = configPathKind(path, this.configDir);
    if (kind === 'config') return !this.configAllows(path);
    if (kind === 'foreign') return true;
    if (path.includes('/.trash/')) return true;
    if (this.revokedFolders.excludes(path, folder => !!this.app.vault.getFolderByPath(folder))) return true;
    for (const m of Object.values(this.shareMounts)) {
      const mount = normMount(m);
      if (mount && (path === mount || path.startsWith(`${mount}/`))) return true;
    }
    for (const f of this.settings.excludedFolders) {
      const folder = f.replace(/\/+$/, '');
      if (folder && (path === folder || path.startsWith(`${folder}/`))) return true;
    }
    for (const f of this.globalExclusions) {
      const folder = f.replace(/\/+$/, '');
      if (folder && (path === folder || path.startsWith(`${folder}/`))) return true;
    }
    return !this.shouldSyncByType(path);
  }

  async refreshGlobalExclusions(): Promise<void> {
    if (!this.api || !this.keys) return;
    try {
      const { blob } = await this.api.getGlobalExclusions();
      const folders = blob ? (await decryptJson<{ folders: string[] }>(blob, this.keys.metaKey)).folders : [];
      const prev = this.globalExclusions;
      this.globalExclusions = folders;
      if (this.running && prev.some((f) => !folders.includes(f))) void this.resync();
    } catch (e) {
      this.logLine(t('log.globalExclusionsFailed', { error: errorText(e) }));
    }
  }

  private isWhitelisted(path: string): boolean {
    for (const f of this.settings.uploadWhitelist) {
      const folder = f.replace(/\/+$/, '');
      if (folder && (path === folder || path.startsWith(`${folder}/`))) return true;
    }
    return false;
  }

  private isUploadBlocked(path: string): boolean {
    return this.settings.receiveOnly && !this.isWhitelisted(path);
  }

  private shouldSyncByType(path: string): boolean {
    const dot = path.lastIndexOf('.');
    const ext = dot >= 0 ? path.slice(dot + 1).toLowerCase() : '';
    if (NOTE_EXT.has(ext)) return true;
    if (IMAGE_EXT.has(ext)) return this.settings.syncImages;
    if (AUDIO_EXT.has(ext)) return this.settings.syncAudio;
    if (VIDEO_EXT.has(ext)) return this.settings.syncVideos;
    if (ext === 'pdf') return this.settings.syncPdfs;
    return this.settings.syncOther;
  }

  private anyConfigOn(): boolean {
    const s = this.settings;
    return s.cfgCore || s.cfgAppearance || s.cfgThemes || s.cfgHotkeys || s.cfgCorePlugins || s.cfgCommunityPlugins;
  }

  private configAllows(path: string): boolean {
    if (path === this.configDir) return this.anyConfigOn();
    if (!path.startsWith(`${this.configDir}/`)) return false;
    const category = configCategory(path.slice(this.configDir.length + 1), this.manifest.id);
    if (category === null) return false;
    const s = this.settings;
    const toggles: Record<ConfigCategory, boolean> = {
      themes: s.cfgThemes,
      communityPlugins: s.cfgCommunityPlugins,
      corePlugins: s.cfgCorePlugins,
      hotkeys: s.cfgHotkeys,
      appearance: s.cfgAppearance,
      core: s.cfgCore,
    };
    return toggles[category];
  }

  private async scanConfigFiles(): Promise<string[]> {
    const adapter = this.app.vault.adapter;
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let listed;
      try {
        listed = await adapter.list(dir);
      } catch {
        return;
      }
      for (const f of listed.files) if (this.configAllows(f)) out.push(f);
      for (const d of listed.folders) if (this.configAllows(d)) await walk(d);
    };
    if (await adapter.exists(this.configDir)) await walk(this.configDir);
    return out;
  }

  async syncConfig(): Promise<void> {
    if (!this.engine || !this.storage || !this.store || !this.anyConfigOn()) return;
    try {
      const files = await this.scanConfigFiles();
      const present = new Set(files);
      for (const p of files) {
        const entry = this.store.entryByPath(p);
        if (entry) {
          const st = await this.app.vault.adapter.stat(p);
          if (st && st.mtime === entry.mtime && st.size === entry.size) continue;
        }
        await this.engine.onLocalUpsert(p);
      }
      const configEntries = this.store.entries().filter((e) => e.path.startsWith(`${this.configDir}/`));
      const missing: string[] = [];
      for (const e of configEntries) {
        if (!present.has(e.path) && !(await this.app.vault.adapter.exists(e.path))) missing.push(e.path);
      }
      await this.engine.pruneDeletions(missing, configEntries.length, t('log.configFiles'));
    } catch (err) {
      this.logLine(t('log.configSyncError', { error: errorText(err) }));
    }
  }

  get tuning(): Tuning {
    return tuningFor(this.settings.saverMode);
  }

  private startConfigPoll(): void {
    if (this.configTimer !== undefined) return;
    const tuning = this.tuning;
    this.configTimer = window.setInterval(() => {
      if (this.anyConfigOn()) void this.syncConfig();
    }, tuning.configPollMs);
    this.registerInterval(this.configTimer);
    this.exclusionsTimer = window.setInterval(() => {
      void this.refreshGlobalExclusions();
    }, tuning.exclusionsPollMs);
    this.registerInterval(this.exclusionsTimer);
  }

  private starting = false;

  async startSync(fromSettings = false): Promise<void> {
    if (this.starting) return;
    this.starting = true;
    try {
      await this.startSyncOnce(fromSettings);
    } finally {
      this.starting = false;
    }
  }

  private async startSyncOnce(fromSettings: boolean): Promise<void> {
    await this.ready;
    if (this.wiping) return;
    const block = startBlock(this.settings.reviewPending, fromSettings);
    if (block) {
      new Notice(t(block), 12000);
      return;
    }
    if (this.engine) {
      new Notice(t('notice.alreadyRunning'));
      return;
    }
    const { serverUrl, username, password } = this.settings;
    if (!serverUrl.trim() || !username || !password) {
      new Notice(t('notice.needCredentials'));
      return;
    }
    if (this.settings.reviewPending) {
      this.settings.reviewPending = false;
      await this.persist();
    }
    const t0 = Date.now();
    const timing: string[] = [];
    const mark = (label: string, since: number): void => {
      timing.push(`${label} ${String(Date.now() - since)} ms`);
    };
    try {
      this.setStatus('connecting');
      this.logLine(t('log.starting'));
      const api = new ObsidianApiClient(serverUrl.replace(/\/+$/, ''));
      this.api = api;
      const session = await this.readSessionCache(username);
      const fromSession = session !== undefined;
      if (session) {
        api.setToken(session.jwt);
        this.jwt = session.jwt;
        this.userId = session.userId;
      } else {
        await this.login(api, username, password);
      }
      this.authFailStreak = 0;
      mark(fromSession ? t('timing.loginCached') : t('timing.login'), t0);

      const tInfo = Date.now();
      let info;
      try {
        info = await api.vaultInfo();
      } catch (e) {
        if (!(fromSession && e instanceof AuthError)) throw e;
        this.logLine(t('log.sessionExpired'));
        await this.clearSessionCache();
        await this.login(api, username, password);
        info = await api.vaultInfo();
      }
      mark(t('timing.vaultInfo'), tInfo);

      // Resolve mounts before pulling so personal tombstones cannot erase shared files.
      let authOk = false;
      let localReady = false;
      const pending: ServerMessage[] = [];
      const maybeBootstrap = (): void => {
        const engine = this.engine;
        if (!authOk || !localReady || !engine) return;
        engine.connected();
        engine.bootstrap();
        this.setStatus('synced');
        for (const m of pending.splice(0)) void engine.onServerMessage(m);
      };
      const ws = new WsClient({
        url: this.deriveWsUrl(this.settings.serverUrl),
        onOpen: () =>
          ws.send({
            t: 'auth',
            jwt: this.jwt,
            deviceId: this.settings.deviceId,
            deviceLabel: this.settings.deviceLabel || undefined,
            hostname: this.deviceHostname(),
            platform: this.devicePlatform(),
          }),
        onMessage: (m: ServerMessage) => {
          if (m.t === 'auth-ok') {
            this.authFailStreak = 0;
            this.setStatus('connecting');
            this.logLine(t('log.connected'));
            authOk = true;
            maybeBootstrap();
            return;
          }
          if (m.t === 'auth-fail') {
            void this.handleAuthFail();
            return;
          }
          if (m.t === 'wipe') {
            if (this.ws === ws && localReady && (m.mode === 'data' || m.mode === 'logout')) {
              void this.handleWipe(m.mode).catch(e => new Notice(errorText(e)));
            }
            return;
          }
          if ((m as { t: string }).t === 'shares-changed') {
            void this.shareManager?.refreshAndStart();
            return;
          }
          if (!localReady || !this.engine) {
            pending.push(m);
            return;
          }
          void this.engine.onServerMessage(m);
        },
        onClose: () => {
          authOk = false;
          if (this.ws !== ws) return;
          this.engine?.disconnect();
          this.setStatus('offline');
          this.logLine(t('log.disconnected'));
        },
        log: (s) => this.logLine(s),
      });
      this.ws = ws;


      const tKeys = Date.now();
      let keys: VaultKeys;
      let vaultKey: Bytes;
      let keyFromCache = false;
      if (!info.encSalt || !info.wrappedKey) {
        const encSalt = info.encSalt ?? toBase64(randomSalt());
        const wrappingKey = await wrappingKeyFromMaster(await this.masterFor(password, encSalt));
        vaultKey = randomVaultKey();
        keys = await vaultKeysFromMaster(vaultKey);
        const wrapped = await wrapVaultKey(vaultKey, wrappingKey);
        await api.registerVault(encSalt, await makeEncCheck(keys.metaKey), wrapped);
        await this.writeVaultKeyCache(encSalt, wrapped, vaultKey);
        this.logLine(t('log.vaultInitialized'));
      } else {
        const cached = await this.readVaultKeyCache(info.encSalt, info.wrappedKey);
        let fromCache = cached !== undefined;
        keyFromCache = fromCache;
        if (cached) {
          vaultKey = cached;
        } else {
          const wrappingKey = await wrappingKeyFromMaster(await this.masterFor(password, info.encSalt));
          try {
            vaultKey = await unwrapVaultKey(info.wrappedKey, wrappingKey);
          } catch {
            new Notice(t('notice.keyDecryptFailed'));
            this.abortStartSocket();
            this.setStatus('error');
            return;
          }
        }
        keys = await vaultKeysFromMaster(vaultKey);
        if (!info.encCheck) {
          new Notice(t('notice.keyCheckFailed'));
          this.abortStartSocket();
          this.setStatus('error');
          return;
        }
        if (!(await verifyEncCheck(info.encCheck, keys.metaKey))) {
          if (!fromCache) {
            new Notice(t('notice.keyCheckFailed'));
            this.abortStartSocket();
            this.setStatus('error');
            return;
          }
          this.logLine(t('log.cachedKeyInvalid'));
          await this.clearVaultKeyCache();
          fromCache = false;
          keyFromCache = false;
          const wrappingKey = await wrappingKeyFromMaster(await this.masterFor(password, info.encSalt));
          try {
            vaultKey = await unwrapVaultKey(info.wrappedKey, wrappingKey);
          } catch {
            new Notice(t('notice.keyDecryptFailed'));
            this.abortStartSocket();
            this.setStatus('error');
            return;
          }
          keys = await vaultKeysFromMaster(vaultKey);
          if (!(await verifyEncCheck(info.encCheck, keys.metaKey))) {
            new Notice(t('notice.keyCheckFailed'));
            this.abortStartSocket();
            this.setStatus('error');
            return;
          }
        }
        if (!fromCache) await this.writeVaultKeyCache(info.encSalt, info.wrappedKey, vaultKey);
      }

      this.keys = keys;
      this.vaultKey = vaultKey;
      mark(keyFromCache ? t('timing.keysCached') : t('timing.keys'), tKeys);
      const tReady = Date.now();
      const keypairP = this.ensureKeypair(api, vaultKey);
      const exclusionsP = this.refreshGlobalExclusions();
      void this.refreshDeviceNames();
      const storage = new ObsidianStorage(this.app.vault, this.app.fileManager, (p) => this.isExcluded(p));
      this.storage = storage;
      const store = this.store;
      if (!store) {
        new Notice(t('notice.storeNotReady'));
        this.abortStartSocket();
        this.setStatus('error');
        return;
      }

      const engine = new SyncEngine({
        keys,
        api,
        storage,
        store,
        deviceId: this.settings.deviceId,
        userId: this.userId,
        send: (m) => this.ws?.send(m),
        log: (s) => this.logLine(s),
        logOp: (op) => this.logOp(op),
        onAttribution: () => this.refreshBlame(),
        onProgress: (scanned, total, uploaded) => this.reportProgress(scanned, total, uploaded),
        onLimit: this.notifyLimit,
        onActivity: () => this.refreshActivity(),
        onQuotaExceeded: () => this.notifyQuotaExceeded(),
        onWarn: (msg) => new Notice(t('notice.warn', { message: msg }), 8000),
      });
      this.engine = engine;
      engine.setAutoReconcile(true);
      engine.setReconcileMinInterval(this.tuning.reconcileMinIntervalMs);
      engine.setConflictMode(this.settings.conflictMode);
      engine.setExcluded((p) => this.isExcluded(p));
      engine.setUploadBlocked((p) => this.isUploadBlocked(p));

      const watcher = new VaultWatcher(
        this.app.vault,
        storage,
        engine,
        (e) => this.registerEvent(e),
        (p) => this.isExcluded(p),
        (p) => this.isUploadBlocked(p),
        this.settings.uploadDebounceMs,
      );
      const pins = new KeyPins(
        async () => (await this.store?.getSecret('keyPins')) || undefined,
        async (raw) => {
          await this.store?.setSecret('keyPins', raw);
        },
        (s) => this.logLine(s),
      );
      const trustP = pins
        .attachRemote({ get: () => api.getTrust(), put: (b, r) => api.putTrust(b, r) }, keys.metaKey)
        .catch((e) => this.logLine(t('log.trustSyncFailed', { error: errorText(e) })));
      void this.refreshUsage().then((usage) => {
        if (this.api !== api || !usage) return;
        const warning = quotaWarning(usage);
        if (warning) new Notice(warning, 15000);
      });
      this.shareManager = new ShareManager({
        app: this.app,
        api,
        getJwt: () => this.jwt,
        userId: this.userId,
        deviceId: this.settings.deviceId,
        vaultKey,
        metaKey: keys.metaKey,
        wsUrl: this.deriveWsUrl(this.settings.serverUrl),
        conflictMode: this.settings.conflictMode,
        debounceMs: this.settings.uploadDebounceMs,
        shareStaggerMs: this.tuning.shareStaggerMs,
        log: (s) => this.logLine(s),
        logOp: (op, scope) => this.logOp(op, scope),
        loadShareMembers: (id) => this.refreshShareMembers(id),
        onAttribution: () => this.refreshBlame(),
        onLimit: this.notifyLimit,
        onActivity: () => this.refreshActivity(),
        onQuotaExceeded: mount => this.notifyQuotaExceeded(mount),
        notify: (s, ms) => new Notice(s, ms),
        register: (e) => this.registerEvent(e),
        shareExclusions: (id) => this.settings.shareExclusions[id] ?? [],
        mounts: this.shareMounts,
        revokedFolders: this.revokedFolders,
        persistMounts: () => this.saveShareMounts(),
        onFolderShared: (shareId, mount) => this.cleanupPersonalCopies(mount),
        pins,
      });
      const mgr = this.shareManager;
      const [keypair, , mine] = await Promise.all([keypairP, exclusionsP, trustP.then(() => mgr.discoverMounts())]);
      if (this.ws !== ws) return;

      watcher.start();
      this.watcher = watcher;
      this.startConfigPoll();
      localReady = true;
      maybeBootstrap();
      await this.shareManager.start(keypair, mine);
      if (this.ws !== ws) return;
      ws.connect();

      mark(t('timing.setup'), tReady);
      this.logLine(t('log.startTiming', { timing: timing.join(' · '), seconds: ((Date.now() - t0) / 1000).toFixed(1) }));
      new Notice(t('notice.syncStarted'));
    } catch (e) {
      console.error('[LonoSync] start failed', e);
      new Notice(t('notice.error', { error: errorText(e) }));
      this.setStatus('error');
      this.ws?.close();
      this.ws = undefined;
    }
  }

  private abortStartSocket(): void {
    this.ws?.close();
    this.ws = undefined;
  }

  stopSync(): void {
    this.masterMemo = undefined;
    if (this.configTimer !== undefined) {
      window.clearInterval(this.configTimer);
      this.configTimer = undefined;
    }
    if (this.exclusionsTimer !== undefined) {
      window.clearInterval(this.exclusionsTimer);
      this.exclusionsTimer = undefined;
    }
    this.watcher?.stop();
    if (!this.watcher) this.engine?.stop();
    this.watcher = undefined;
    this.shareManager?.stop();
    this.shareManager = undefined;
    this.ws?.close();
    this.ws = undefined;
    this.engine = undefined;
    this.storage = undefined;
    this.api = undefined;
    this.jwt = '';
    this.keys = undefined;
    this.vaultKey = undefined;
    this.lastUsage = undefined;
    this.lastNoteShares = undefined;
    this.noteSharesInFlight = undefined;
    this.setStatus('locked');
  }

  private cleanupPersonalCopies(mount: string): void {
    window.setTimeout(() => {
      const engine = this.engine;
      if (!engine) return;
      void engine
        .deleteRemoteOnlyUnder(mount)
        .then((n) => {
          if (n > 0) {
            this.logLine(t('log.cleanupDone', { mount, count: n }));
            new Notice(t('notice.cleanupDone', { mount }));
          }
        })
        .catch((e) => this.logLine(t('log.cleanupFailed', { mount, error: errorText(e) })));
    }, 8000);
  }

  private async login(api: ObsidianApiClient, username: string, password: string): Promise<void> {
    const { jwt, userId } = await this.loginRequest(api, username, password);
    this.jwt = jwt;
    this.userId = userId;
    await this.writeSessionCache(username, jwt, userId);
    this.logLine(t('log.loginOk', { name: username }));
  }

  private async loginRequest(api: ObsidianApiClient, username: string, password: string): Promise<{ jwt: string; userId: string }> {
    const pre = await api.prelogin(username);
    // Only the derived key leaves the device, never the password.
    if (pre.version !== 2 || !pre.salt) throw new UserError(t('error.oldSignIn'));
    return api.loginWithKey(username, await authKeyFromMaster(await this.masterFor(password, pre.salt)));
  }

  private async masterFor(password: string, saltB64: string): Promise<Bytes> {
    const m = this.masterMemo;
    if (m && m.password === password && m.salt === saltB64) return m.master;
    const master = await deriveMaster(password, fromBase64(saltB64));
    this.masterMemo = { password, salt: saltB64, master };
    return master;
  }

  private async handleAuthFail(): Promise<void> {
    if (this.reloginInFlight) return;
    this.authFailStreak++;
    if (authFailAction(this.authFailStreak, !!this.api) === 'stop' || !this.api) {
      this.stopSync();
      new Notice(t('notice.authFailed'));
      this.setStatus('error');
      this.logLine(t('log.authFailedFinal'));
      return;
    }
    this.reloginInFlight = true;
    try {
      await this.login(this.api, this.settings.username, this.settings.password);
      this.logLine(t('log.reloginOk'));
    } catch (e) {
      new Notice(t('notice.reloginFailed'));
      this.setStatus('error');
      this.logLine(t('log.reloginFailed', { error: errorText(e) }));
    } finally {
      this.reloginInFlight = false;
    }
  }

  private async ensureKeypair(
    api: ObsidianApiClient,
    vaultKey: Bytes,
  ): Promise<{ pubKey: string | null; wrappedPrivKey: string | null } | undefined> {
    try {
      const existing = await api.getKeypair();
      if (existing.pubKey) return existing;
      const { pubKeyB64, wrappedPrivB64 } = await generateIdentity(vaultKey);
      await api.setKeypair(pubKeyB64, wrappedPrivB64);
      const stored = await api.getKeypair();
      if (stored.wrappedPrivKey && stored.wrappedPrivKey !== wrappedPrivB64) return stored;
      this.logLine(t('log.keypairCreated'));
      return { pubKey: pubKeyB64, wrappedPrivKey: wrappedPrivB64 };
    } catch (e) {
      new Notice(t('notice.keypairFailed'), 8000);
      this.logLine(t('log.keypairFailed', { error: errorText(e) }));
      return undefined;
    }
  }

  async fullUpload(): Promise<void> {
    if (!this.engine) {
      new Notice(t('notice.startSyncFirst'));
      return;
    }
    new Notice(t('notice.reconciling'));
    await this.engine.reconcile();
    this.refreshActivity();
    new Notice(t('notice.reconcileDone'));
  }

  async resync(): Promise<void> {
    if (!this.engine) {
      new Notice(t('notice.startSyncFirst'));
      return;
    }
    new Notice(t('notice.resyncing'));
    this.logLine(t('log.resync'));
    await Promise.all([this.engine.resync(), this.shareManager?.resyncAll()]);
  }

  confirmResetLocalState(): void {
    new ConfirmModal(
      this.app,
      t('reset.title'),
      t('reset.body'),
      t('settings.resetButton'),
      () => void this.resetLocalState(),
    ).open();
  }

  async resetLocalState(): Promise<void> {
    if (!this.store) return;
    const wasRunning = this.running;
    if (wasRunning) this.stopSync();
    await this.store.clearIndex();
    this.logLine(t('log.resetDone'));
    new Notice(t('notice.resetDone'));
    if (wasRunning) await this.startSync();
  }

  private notifyQuotaExceeded(mount?: string): void {
    const now = Date.now();
    const key = mount ?? '';
    if (now - (this.quotaNoticeAt.get(key) ?? 0) < 30000) return;
    this.quotaNoticeAt.set(key, now);
    new Notice(quotaExceededMessage(mount));
    this.logLine(t('log.quotaExceeded'));
  }

  async uploadPath(path: string): Promise<void> {
    if (!this.engine) {
      new Notice(t('notice.startSyncFirst'));
      return;
    }
    if (this.isExcluded(path)) {
      new Notice(t('notice.pathExcluded'));
      return;
    }
    if (await this.engine.onLocalUpsert(path)) new Notice(t('notice.uploadedPath', { path }));
  }

  async uploadFolder(folder: string): Promise<void> {
    if (!this.engine) {
      new Notice(t('notice.startSyncFirst'));
      return;
    }
    const prefix = `${folder.replace(/\/+$/, '')}/`;
    const files = this.app.vault.getFiles().filter((f) => f.path.startsWith(prefix));
    let n = 0;
    for (const f of files) {
      if (this.isExcluded(f.path)) continue;
      if (await this.engine.onLocalUpsert(f.path)) n++;
    }
    new Notice(t('notice.uploadedFolder', { count: n, folder }));
  }

  async addToUploadWhitelist(folder: string): Promise<void> {
    const f = folder.replace(/\/+$/, '');
    if (!f || this.settings.uploadWhitelist.includes(f)) return;
    this.settings.uploadWhitelist.push(f);
    await this.persist();
    new Notice(t('notice.whitelistAdded', { folder: f }));
    if (this.running) void this.fullUpload();
  }

  private deviceHostname(): string | undefined {
    if (!Platform.isDesktopApp) return undefined;
    try {
      const req = (window as unknown as { require?: (m: string) => unknown }).require;
      const os = req?.('os') as { hostname?: () => string } | undefined;
      return os?.hostname?.() || undefined;
    } catch {
      return undefined;
    }
  }

  private devicePlatform(): string {
    if (Platform.isAndroidApp) return 'Android';
    if (Platform.isIosApp) return 'iOS';
    if (Platform.isMobile) return 'Mobile';
    if (Platform.isMacOS) return 'macOS Desktop';
    if (Platform.isWin) return 'Windows Desktop';
    if (Platform.isLinux) return 'Linux Desktop';
    return 'Desktop';
  }

  private wiping = false;

  async handleWipe(mode: 'logout' | 'data'): Promise<void> {
    if (this.wiping || !this.store || !this.storage) return;
    this.wiping = true;
    try {
      const store = this.store;
      const paths = [...store.entries().map(e => e.path), ...(this.shareManager?.trackedFiles() ?? [])];
      const mounts = { ...this.shareMounts };
      this.stopSync();
      await this.setPassword('');
      await this.persist();
      new Notice(t('notice.signedOut'));
      if (mode !== 'data') return;
      const moved = await trashTracked(paths, count => new Promise(resolve => {
        new ConfirmModal(this.app, t('wipe.title'), t('wipe.body', { count }),
          t('wipe.trash'), () => resolve(true), () => resolve(false)).open();
      }), async path => {
        const file = this.app.vault.getAbstractFileByPath(path);
        if (!(file instanceof TFile) || file.path !== path) return false;
        return await this.app.fileManager.trashFile(file);
      });
      if (moved === null) return;
      this.noteShares = {};
      await this.saveNoteShares();
      await forgetShares(mounts, (shareId) => deleteShareIndex(shareId, this.settings.deviceId), async (next) => {
        this.shareMounts = next;
        await store.setSecret('shareMounts', JSON.stringify(next));
      });
      await store.clearIndex();
      new Notice(t('wipe.moved', { count: moved }));
    } finally {
      this.wiping = false;
    }
  }


  private async loadNoteShares(): Promise<Record<string, NoteShareEntry>> {
    const raw = await this.store?.getSecret('noteShares');
    if (!raw) return {};
    try {
      return JSON.parse(raw) as Record<string, NoteShareEntry>;
    } catch {
      return {};
    }
  }

  private async saveNoteShares(): Promise<void> {
    await this.store?.setSecret('noteShares', JSON.stringify(this.noteShares));
  }

  private async loadShareMounts(): Promise<Record<string, string>> {
    const raw = await this.store?.getSecret('shareMounts');
    if (!raw) return {};
    try {
      return JSON.parse(raw) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private async saveShareMounts(): Promise<void> {
    await this.store?.setSecret('shareMounts', JSON.stringify(this.shareMounts));
  }

  get shares(): ShareManager | undefined {
    return this.shareManager;
  }

  async shareFolderWithUser(folderPath: string, username: string): Promise<void> {
    const mgr = this.shareManager;
    if (!mgr || !mgr.isReady()) {
      new Notice(t('notice.startSyncFirst'));
      return;
    }
    const name = username.trim();
    if (!name) return;
    try {
      const mount = normMount(folderPath);
      let shareId = Object.entries(this.shareMounts).find(([, m]) => normMount(m) === mount)?.[0];
      if (!shareId) shareId = await mgr.shareFolder(folderPath);
      const id = shareId;
      await withKeyCheck(this.app, mgr, () => mgr.addMember(id, name), () => {
        new Notice(t('notice.folderShared', { folder: folderPath, name }));
      });
    } catch (e) {
      new Notice(t('notice.error', { error: errorText(e) }));
    }
  }

  private buildShareLink(token: string, keyRaw: Bytes): string {
    const base = this.settings.serverUrl.replace(/\/+$/, '');
    return `${base}/s/${token}#${base64ToUrl(shareKeyToBase64(keyRaw))}`;
  }

  private async copyToClipboard(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // The modal still allows manual copying.
    }
  }

  async shareNote(file: TFile, snapshot?: BaseSnapshot, onChanged?: () => void): Promise<void> {
    if (!this.api || !this.running) {
      new Notice(t('notice.startSyncFirst'));
      return;
    }
    if (snapshot && !(await new Promise<boolean>((resolve) => new ConfirmModal(
      this.app, t('base.shareTitle'), t('base.shareBody', { rows: snapshot.rows.length }), t('base.shareConfirm'),
      () => resolve(true), () => resolve(false),
    ).open()))) return;
    const ext = file.extension.toLowerCase();
    if (!snapshot && ext === 'base') {
      new Notice(t('notice.shareBaseHint'));
      return;
    }
    if (!snapshot && !isShareable(file)) {
      new Notice(t('notice.shareWrongType'));
      return;
    }
    try {
      const api = this.api;
      const onServer = this.noteShares[file.path] ? await this.refreshNoteShares(api) : [];
      const existing = this.noteShares[file.path];
      const keyRaw = existing ? shareKeyFromBase64(existing.key) : randomShareKey();
      const mime = singleMediaMime(file);
      const markdown = snapshot ? '' : mime ? '![[attachment]]' : await this.app.vault.read(file);
      const canvas = ext === 'canvas' ? await findCanvasShareContent(this.app, file, markdown) : null;
      const skippedEmbeds: string[] = [];
      const readingNote = ext === 'md' && !/\.excalidraw\.md$/i.test(file.name);
      const included = canvas?.notes ?? (readingNote ? await embeddedNotes(this.app, file, skippedEmbeds) : []);
      const fresh = included.map(n => n.path).filter(path => !existing?.notes?.includes(path));
      if (fresh.length && !(await this.confirmSharedNotes(fresh))) return;
      let snippets: string[] = [];
      if (readingNote) {
        try {
          const matches = await matchingSnippets(this.app, file, markdown);
          if (matches.length) {
            const decision = await openSnippetDialog(this.app, matches);
            if (decision === 'cancel') return;
            if (decision === 'include') snippets = matches.map(m => m.css);
          }
        } catch {
          new Notice(t('notice.snippetsUnreadable'));
        }
      }
      const { files: mediaFiles, skipped } = canvas ?? (mime
        ? { files: [{ file, mime, link: 'attachment' }], skipped: [] }
        : snapshot ? { files: [], skipped: [] } : findShareMedia(this.app, file, markdown));
      const format = ext === 'excalidraw' || ext === 'canvas' ? { format: ext } : {};
      const accent = vaultAccent();
      const basePayload = {
        title: file.basename, ...format, markdown, mtime: file.stat.mtime,
        ...(snapshot ? { snapshot } : {}),
        ...(accent ? { accent } : {}),
        ...(snippets.length ? { snippets } : {}),
      };
      const titleBlob = this.keys
        ? await encryptJson(
            { title: file.basename, path: file.path, key: base64ToUrl(shareKeyToBase64(keyRaw)) },
            this.keys.metaKey,
          )
        : undefined;
      const groups: { files: ShareMediaFile[]; manifest: ShareMediaManifest }[] = [];
      const fileCount = mediaFiles.length + included.reduce((sum, n) => sum + n.files.length, 0);
      const progress = fileCount > 0 ? new Notice(t('notice.encryptingMedia', { count: fileCount }), 0) : null;

      let token: string;
      try {
        const media = await buildShareMediaManifest(this.app, mediaFiles, keyRaw);
        groups.push({ files: mediaFiles, manifest: media });
        const notes = Object.create(null) as Record<string, { title: string; markdown: string; media?: ShareMediaManifest }>;
        const notesTextOnly = Object.create(null) as Record<string, { title: string; markdown: string }>;
        for (const n of included) {
          const manifest = await buildShareMediaManifest(this.app, n.files, keyRaw);
          groups.push({ files: n.files, manifest });
          notesTextOnly[n.key] = { ...(n.aliases && { aliases: n.aliases }), title: n.title, markdown: n.markdown };
          notes[n.key] = n.files.length > 0 ? { ...notesTextOnly[n.key], media: manifest } : notesTextOnly[n.key];
        }
        const mediaIds = [...new Set(groups.flatMap((g) => manifestPartIds(g.manifest)))];
        const hasMedia = fileCount > 0;
        const withNotes = included.length ? { notes } : {};
        const cipher = await encryptShare(
          encodeSharePayload({ ...basePayload, ...(mediaFiles.length > 0 ? { media } : {}), ...withNotes }),
          keyRaw,
        );
        if (cipher.length > SHARE_CIPHER_MAX) {
          throw new UserError(canvas ? t('error.canvasTooLarge') : t('error.noteTooLarge'));
        }
        const textPayload = included.length ? { ...basePayload, notes: notesTextOnly } : basePayload;
        const upload = async (shareToken: string) => {
          const total = groups.reduce((sum, g) => sum + new Set(g.files.map((f) => f.file.path)).size, 0);
          let offset = 0;
          for (const g of groups) {
            await uploadShareMedia(this.app, api, shareToken, g.files, keyRaw, g.manifest, (done) =>
              progress?.setMessage(t('notice.uploadingMedia', { done: offset + done, total })),
            );
            offset += new Set(g.files.map((f) => f.file.path)).size;
          }
        };
        const notePaths = included.map(n => n.path);
        if (existing) {
          token = existing.token;
          // Parts first, then the snapshot that references them - the viewer never sees a gap.
          await upload(token);
          await api.updateNoteShare(token, cipher, titleBlob, mediaIds);
          this.noteShares[file.path] = { ...existing, notes: notePaths };
          await this.saveNoteShares();
          new Notice(t('notice.shareUpdated'));
        } else {
          const textOnly = await encryptShare(encodeSharePayload(textPayload), keyRaw);
          ({ token } = await api.createNoteShare(hasMedia ? textOnly : cipher, titleBlob));
          this.noteShares[file.path] = { token, key: shareKeyToBase64(keyRaw), sharedAt: Date.now(), notes: notePaths };
          await this.saveNoteShares();
          if (hasMedia) {
            await upload(token);
            await api.updateNoteShare(token, cipher, titleBlob, mediaIds);
          }
          new Notice(t('notice.shareCreated'));
        }
      } finally {
        progress?.hide();
      }
      skipped.push(...skippedEmbeds);
      if (skipped.length > 0) {
        new Notice(t('notice.mediaSkipped', { files: skipped.join(', ') }), 10000);
      }
      const link = this.buildShareLink(token, keyRaw);
      await this.copyToClipboard(link);
      const limits = existing ? onServer.find((s) => s.token === token) ?? null : { maxViews: null, expiresAt: null, viewCount: 0 };
      onChanged?.();
      new ShareLinkModal(this.app, this, link, !!existing, token, limits, onChanged, () => {
        void this.revokeNoteShare(file.path).then((ok) => { if (ok) onChanged?.(); });
      }).open();
    } catch (e) {
      if (e instanceof StorageLimitError) {
        new Notice(t('notice.shareQuota'));
        return;
      }
      new Notice(t('notice.shareFailed', { error: errorText(e) }));
    }
  }

  private confirmSharedNotes(paths: string[]): Promise<boolean> {
    const shown = paths.slice(0, 8).join(', ');
    const more = paths.length > 8 ? t('embeds.more', { count: paths.length - 8 }) : '';
    return new Promise((resolve) => {
      new ConfirmModal(
        this.app,
        t('embeds.title'),
        t('embeds.body', { notes: shown, more }),
        t('embeds.confirm'),
        () => resolve(true),
        () => resolve(false),
      ).open();
    });
  }

  // Forget shares removed in the web app, otherwise sharing again fails with 404.
  async refreshNoteShares(api: ObsidianApiClient): Promise<(ShareLimits & { token: string; viewCount: number })[]> {
    const knownBefore = new Set(Object.values(this.noteShares).map((m) => m.token));
    const { shares } = await api.listNoteShares();
    const gone = goneNoteShares(this.noteShares, knownBefore, shares);
    if (gone.length > 0) {
      for (const path of gone) delete this.noteShares[path];
      await this.saveNoteShares();
    }
    return shares;
  }

  lastNoteShares?: NoteShareItem[];

  canListNoteShares(): boolean {
    return !!this.api && !!this.keys;
  }

  private noteSharesInFlight?: Promise<NoteShareItem[]>;

  listAllNoteShares(): Promise<NoteShareItem[]> {
    if (!this.noteSharesInFlight) {
      const run = this.loadNoteShareList().finally(() => {
        if (this.noteSharesInFlight === run) this.noteSharesInFlight = undefined;
      });
      this.noteSharesInFlight = run;
    }
    return this.noteSharesInFlight;
  }

  private async loadNoteShareList(): Promise<NoteShareItem[]> {
    const api = this.api;
    const keys = this.keys;
    if (!api || !keys) return [];
    const knownBefore = new Set(Object.values(this.noteShares).map((m) => m.token));
    const { shares } = await api.listNoteShares();
    const gone = new Set(goneNoteShares(this.noteShares, knownBefore, shares));
    const local = Object.fromEntries(Object.entries(this.noteShares).filter(([path]) => !gone.has(path)));
    const { items, adopt } = await buildNoteShareList({
      shares,
      local,
      knownBefore,
      decrypt: (blob) => decryptJson<unknown>(blob, keys.metaKey),
      inVault: (path) => this.app.vault.getAbstractFileByPath(path) instanceof TFile,
      now: Date.now(),
    });
    // Stopped or signed out during the request: write nothing back.
    if (this.api !== api || this.keys !== keys) return [];
    let changed = false;
    for (const path of gone) {
      if (this.noteShares[path] && !shares.some((s) => s.token === this.noteShares[path].token)) {
        delete this.noteShares[path];
        changed = true;
      }
    }
    for (const [path, entry] of Object.entries(adopt)) {
      if (this.noteShares[path]) continue;
      this.noteShares[path] = entry;
      changed = true;
    }
    if (changed) await this.saveNoteShares();
    this.lastNoteShares = items;
    return items;
  }

  shareLink(item: NoteShareItem): string | null {
    if (!item.linkKey) return null;
    return `${this.settings.serverUrl.replace(/\/+$/, '')}/s/${item.token}#${item.linkKey}`;
  }

  async setNoteShareLimits(token: string, limits: ShareLimits): Promise<void> {
    if (!this.api) throw new UserError(t('error.syncStopped'));
    await this.api.setNoteShareLimits(token, limits);
    this.lastNoteShares = this.lastNoteShares?.map((s) => (s.token === token ? { ...s, ...limits } : s));
  }

  async copyLink(link: string): Promise<void> {
    await this.copyToClipboard(link);
    new Notice(t('notice.linkCopied'));
  }

  async revokeNoteShareToken(token: string): Promise<boolean> {
    const path = Object.keys(this.noteShares).find((p) => this.noteShares[p].token === token);
    if (path) return this.revokeNoteShare(path);
    if (!this.api) {
      new Notice(t('notice.startSyncFirst'));
      return false;
    }
    try {
      await this.api.deleteNoteShare(token);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) {
        new Notice(t('notice.revokeFailed', { error: errorText(e) }));
        return false;
      }
    }
    this.forgetListed(token);
    new Notice(t('notice.unshared'));
    return true;
  }

  async copyShareLink(path: string): Promise<void> {
    const m = this.noteShares[path];
    if (!m) {
      new Notice(t('notice.notShared'));
      return;
    }
    await this.copyToClipboard(this.buildShareLink(m.token, shareKeyFromBase64(m.key)));
    new Notice(t('notice.linkCopied'));
  }

  async revokeNoteShare(path: string): Promise<boolean> {
    const m = this.noteShares[path];
    if (!m) return false;
    if (!this.api) {
      new Notice(t('notice.startSyncFirst'));
      return false;
    }
    try {
      await this.api.deleteNoteShare(m.token);
    } catch (e) {
      // Already removed in the web app: forget it locally too.
      if (!(e instanceof ApiError && e.status === 404)) {
        new Notice(t('notice.revokeFailed', { error: errorText(e) }));
        return false;
      }
    }
    if (this.noteShares[path] === m) delete this.noteShares[path];
    await this.saveNoteShares();
    this.forgetListed(m.token);
    new Notice(t('notice.unshared'));
    return true;
  }

  private forgetListed(token: string): void {
    this.lastNoteShares = this.lastNoteShares?.filter((s) => s.token !== token);
  }

  async updateShareByPath(path: string, onChanged?: () => void): Promise<void> {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f instanceof TFile) await this.shareNote(f, undefined, onChanged);
    else new Notice(t('notice.noteNotFound'));
  }

  private reportProgress(scanned: number, total: number, uploaded: number): void {
    const now = Date.now();
    if (scanned === total || now - this.lastProgressAt > 250) {
      this.lastProgressAt = now;
      this.progressText = scanned < total ? t('status.progress', { scanned, total, uploaded }) : undefined;
      this.refreshActivity();
    }
    if (total > 0 && (scanned === total || scanned % 200 === 0)) {
      this.logLine(t('log.reconcileProgress', { scanned, total, uploaded }));
    }
  }

  private deriveWsUrl(httpUrl: string): string {
    return `${httpUrl.replace(/\/+$/, '').replace(/^http/, 'ws')}/ws`;
  }

  get heldLabel(): string {
    const count = (this.engine?.heldCount ?? 0) + (this.shareManager?.heldCount ?? 0);
    return count ? t(count === 1 ? 'held.one' : 'held.many', { count }) : '';
  }

  showHeld(onClose?: () => void): void {
    const modal = new Modal(this.app);
    const busy = new Set<string>();
    let closed = false;
    modal.contentEl.addClass('lonosync-held');
    modal.onClose = () => {
      closed = true;
      onClose?.();
    };
    const render = () => {
      if (closed) return;
      modal.contentEl.empty();
      if (!this.heldLabel) return modal.close();
      modal.setTitle(this.heldLabel);
      const files = [...(this.engine?.heldFiles() ?? []), ...(this.shareManager?.heldFiles() ?? [])];
      const order = new Intl.Collator(undefined, { numeric: true });
      for (const file of files.sort((a, b) => order.compare(a.path, b.path))) {
        const row = new Setting(modal.contentEl).setName(file.path);
        for (const action of ['upload', 'trash'] as const) {
          row.addButton(b => b.setButtonText(t(`held.${action}`)).onClick(async () => {
            if (closed || busy.has(file.path)) return;
            busy.add(file.path);
            row.setDisabled(true);
            try {
              if (await file.resolve(action) === false) new Notice(t('held.failed'));
            } catch (error) {
              new Notice(errorText(error));
            }
            busy.delete(file.path);
            render();
          }));
        }
        row.setDisabled(busy.has(file.path));
      }
    };
    modal.open();
    render();
  }

  private refreshActivity(): void {
    this.setStatus(this.status);
  }

  private setStatus(s: Status): void {
    this.status = s;
    const states = [this.watcher?.activity ?? this.engine?.activity, this.shareManager?.activity];
    const activity = s === 'synced' ? states.includes('failed') ? 'failed' : states.includes('pending') ? 'pending' : undefined : undefined;
    const held = this.heldLabel;
    if (held !== this.lastHeldLabel) {
      this.lastHeldLabel = held;
      this.settingsTab?.refresh();
    }
    const icon = held || activity === 'failed' ? 'alert-triangle' : activity ? 'refresh-cw' : STATUS_ICON[s];
    if (s !== 'synced') this.progressText = undefined;
    const normal = activity === 'pending' && this.progressText ? this.progressText : activity ? t(`status.${activity}`) : statusLabel(s);
    const label = held ? s === 'synced' && !activity ? held : normal + ' · ' + held : normal;
    if (this.statusText === label && this.statusIcon === icon) return;
    this.statusIcon = icon;
    if (this.statusIconEl) setIcon(this.statusIconEl, icon);
    this.setStatusBar(label);
    if (this.ribbonEl) {
      setIcon(this.ribbonEl, icon);
      this.ribbonEl.setAttribute('aria-label', `LonoSync: ${label}`);
    }
  }

  private setStatusBar(text: string): void {
    this.statusText = text;
    this.statusTextEl?.setText(text);
  }

  private showStatusMenu(e: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((i) => i.setTitle(`LonoSync - ${this.statusText}`).setIcon(this.statusIcon).setDisabled(true));
    menu.addSeparator();
    if (this.heldLabel) menu.addItem(i => i.setTitle(this.heldLabel).setIcon('alert-triangle').onClick(() => this.showHeld()));
    if (this.running) {
      menu.addItem((i) => i.setTitle(t('statusMenu.stop')).setIcon('pause').onClick(() => this.stopSync()));
      menu.addItem((i) => i.setTitle(t('statusMenu.syncNow')).setIcon('refresh-cw').onClick(() => void this.fullUpload()));
      menu.addItem((i) => i.setTitle(t('statusMenu.fullResync')).setIcon('rotate-ccw').onClick(() => void this.resync()));
    } else {
      menu.addItem((i) => i.setTitle(t('statusMenu.start')).setIcon('play').onClick(() => void this.startSync()));
    }
    menu.addItem((i) => i.setTitle(t('statusMenu.log')).setIcon('scroll-text').onClick(() => this.showLog()));
    menu.addItem((i) => i.setTitle(t('noteShares.title')).setIcon('share-2').onClick(() => new NoteSharesModal(this.app, this).open()));
    menu.addItem((i) => i.setTitle(t('folderShares.title')).setIcon('folder-sync').onClick(() => new SharedFoldersModal(this.app, this).open()));
    if (this.running) {
      const active = this.app.workspace.getActiveFile();
      if (active) {
        menu.addItem((i) =>
          i
            .setTitle(t('statusMenu.history'))
            .setIcon('history')
            .onClick(() => this.showVersionHistory(active.path)),
        );
      }
      menu.addItem((i) => i.setTitle(t('statusMenu.deleted')).setIcon('trash-2').onClick(() => this.showDeletedFiles()));
    }
    menu.addSeparator();
    menu.addItem((i) => i.setTitle(t('statusMenu.settings')).setIcon('settings').onClick(() => this.openSettings()));
    menu.showAtMouseEvent(e);
  }

  private openSettings(): void {
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }

  async refreshUsage(): Promise<UsageResponse | undefined> {
    if (!this.api) return undefined;
    try {
      const api = this.api;
      const usage = await api.usage();
      if (this.api === api) this.lastUsage = usage;
    } catch (e) {
      this.logLine(t('log.usageFailed', { error: errorText(e) }));
    }
    return this.lastUsage;
  }

  private logLine(msg: string, scope?: string): void {
    this.pushLog({ ts: Date.now(), kind: classifyText(msg), scope, text: msg });
  }

  logOp(op: LogOp, scope?: string): void {
    const user = op.authorId && op.authorId !== this.userId ? this.userNames.get(op.authorId) : undefined;
    const device = this.deviceNames.get(op.deviceId ?? '');
    const actor = user || device ? { user, device } : undefined;
    this.pushLog({ ts: Date.now(), kind: op.kind, scope, actor, text: op.text });
  }

  private pushLog(entry: LogEntry): void {
    this.logEntries.push(entry);
    if (this.logEntries.length > 500) this.logEntries.shift();
    for (const cb of this.logListeners) cb(entry);
  }

  private async refreshDeviceNames(): Promise<void> {
    if (!this.api) return;
    try {
      for (const d of (await this.api.listDevices()).devices) {
        const name = d.label || d.hostname || d.platform;
        if (name) this.deviceNames.set(d.id, d.id === this.settings.deviceId ? t('blame.thisDevice', { name }) : name);
      }
    } catch {
      // Missing names must not block sync.
    }
  }

  refreshBlame(path?: string): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const cm = (view?.editor as unknown as { cm?: EditorView } | undefined)?.cm;
    if (!cm) return;
    const active = this.app.workspace.getActiveFile()?.path;
    if (path && path !== active) return;
    const info = this.settings.showBlame && active ? this.blameFor(active) : null;
    cm.dispatch({ effects: setBlame.of(info) });
  }

  private blameFor(path: string): BlameInfo | null {
    const entry = this.shareManager?.entryForVaultPath(path) ?? this.store?.entryByPath(path);
    const a = entry?.lastAuthor;
    if (!a) return null;
    if (a.deviceId && a.deviceId === this.settings.deviceId) return null;
    const who =
      (a.userId && a.userId !== this.userId ? this.userNames.get(a.userId) : undefined) ??
      this.deviceNames.get(a.deviceId ?? '') ??
      (a.userId === this.userId ? t('blame.otherDevice') : undefined);
    return who ? { who, at: a.at, lines: a.lines } : null;
  }

  async refreshShareMembers(shareId: string): Promise<void> {
    if (!this.api) return;
    try {
      for (const m of (await this.api.listFolderShareMembers(shareId)).members) {
        this.userNames.set(m.userId, m.username);
      }
    } catch {
      // Fall back to user IDs.
    }
  }

  showLog(): void {
    new LogModal(this.app, {
      getEntries: () => this.logEntries,
      subscribe: (cb) => {
        this.logListeners.add(cb);
        return () => this.logListeners.delete(cb);
      },
      clear: () => {
        this.logEntries = [];
      },
      status: () => this.statusText,
    }).open();
  }

  showDeletedFiles(): void {
    if (!this.api || !this.keys) {
      new Notice(t('notice.startSyncFirst'));
      return;
    }
    new DeletedFilesModal(this.app, [
      { label: t('deleted.personal'), canPurge: true, isShare: false, api: this.api, keys: this.keys },
      ...(this.shareManager?.trashScopes() ?? []),
    ]).open();
  }

  private historyContext(path: string): HistoryContext | undefined {
    if (!this.api || !this.keys) return undefined;
    const share = this.shareManager?.contextForVaultPath(path);
    return {
      api: share?.api ?? this.api,
      keys: share?.keys ?? this.keys,
      path: share?.rel ?? path,
      resolveAuthor: (authorId, deviceId) => this.displayNameFor(authorId, deviceId),
    };
  }

  showVersionHistory(path: string): void {
    const context = this.historyContext(path);
    if (!context) {
      new Notice(t('notice.startSyncFirst'));
      return;
    }
    new VersionHistoryModal(this.app, context.api, context.keys, context.path, () => {}, context.resolveAuthor,
      path, (revision) => openHistoryWindow(this.app, path, revision),
    ).open();
  }

  private displayNameFor(authorId?: string | null, deviceId?: string | null): string | undefined {
    if (authorId && authorId !== this.userId) return this.userNames.get(authorId);
    const device = this.deviceNames.get(deviceId ?? '');
    if (device) return device;
    return authorId === this.userId ? t('blame.you') : undefined;
  }

  applyConflictMode(): void {
    this.engine?.setConflictMode(this.settings.conflictMode);
    this.shareManager?.setConflictMode(this.settings.conflictMode);
  }

  private async readVaultKeyCache(encSalt: string, wrappedKey: string): Promise<Bytes | undefined> {
    try {
      const raw = await this.store?.getSecret('vaultKeyCache');
      if (!raw) return undefined;
      const c = JSON.parse(raw) as { encSalt?: string; wrappedKey?: string; vaultKey?: string };
      if (c.encSalt !== encSalt || c.wrappedKey !== wrappedKey || !c.vaultKey) return undefined;
      return fromBase64(c.vaultKey);
    } catch {
      return undefined;
    }
  }

  private async writeVaultKeyCache(encSalt: string, wrappedKey: string, vaultKey: Bytes): Promise<void> {
    try {
      await this.store?.setSecret(
        'vaultKeyCache',
        JSON.stringify({ encSalt, wrappedKey, vaultKey: toBase64(vaultKey) }),
      );
    } catch {
      // A cache miss only costs another Argon2 run.
    }
  }

  async clearVaultKeyCache(): Promise<void> {
    try {
      await this.store?.setSecret('vaultKeyCache', '');
    } catch {
      // Cache cleanup is best effort.
    }
  }

  private async readSessionCache(username: string): Promise<{ jwt: string; userId: string } | undefined> {
    try {
      const raw = await this.store?.getSecret('session');
      if (!raw) return undefined;
      const c = JSON.parse(raw) as { server?: string; username?: string; jwt?: string; userId?: string };
      if (c.server !== canonicalServer(this.settings.serverUrl) || c.username !== username || !c.jwt || !c.userId) return undefined;
      return { jwt: c.jwt, userId: c.userId };
    } catch {
      return undefined;
    }
  }

  private async writeSessionCache(username: string, jwt: string, userId: string): Promise<void> {
    try {
      await this.store?.setSecret('session', JSON.stringify({ server: canonicalServer(this.settings.serverUrl), username, jwt, userId }));
    } catch {
      // A cache miss only costs another login.
    }
  }

  async clearSessionCache(): Promise<void> {
    try {
      await this.store?.setSecret('session', '');
    } catch {
      // Session cache cleanup is best effort.
    }
  }

  async setPassword(value: string): Promise<void> {
    this.masterMemo = undefined;
    this.settings.password = value;
    await this.store?.setSecret('password', value);
    await this.clearVaultKeyCache();
    await this.clearSessionCache();
  }

  async persist(): Promise<void> {
    const { password, deviceId, deviceLabel, ...rest } = this.settings;
    void password;
    void deviceId;
    void deviceLabel;
    await this.saveData({ settings: rest } satisfies PersistedData);
  }

  async setDeviceLabel(value: string): Promise<void> {
    this.settings.deviceLabel = value;
    await this.store?.setSecret('deviceLabel', value);
  }
}

function classifyText(msg: string): LogKind {
  if (/conflict/i.test(msg)) return 'conflict';
  if (/skip|too large|excluded|invalid path/i.test(msg)) return 'skip';
  if (/failed|connection lost|error|could not|⚠️/i.test(msg)) return 'error';
  return 'info';
}

function humanBytes(n: number): string {
  if (!n || n <= 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), u.length - 1);
  const v = n / Math.pow(1024, i);
  return `${i === 0 || v >= 100 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

class LonoSyncSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private plugin: LonoSyncPlugin,
  ) {
    super(app, plugin);
    void plugin.ready.then(() => this.update());
  }

  getControlValue(key: string): unknown {
    const s = this.plugin.settings as unknown as Record<string, unknown>;
    if (key === 'uploadDebounceSeconds') return this.plugin.settings.uploadDebounceMs / 1000;
    return s[key];
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    const p = this.plugin;
    const s = p.settings as unknown as Record<string, unknown>;
    if (key === 'serverUrl') {
      const before = canonicalServer(p.settings.serverUrl);
      p.settings.serverUrl = String(value).trim();
      await p.persist();
      // A token or key of one server never goes to another.
      if (canonicalServer(p.settings.serverUrl) !== before) {
        await p.clearSessionCache();
        await p.clearVaultKeyCache();
      }
      return;
    }
    if (key === 'deviceLabel') return p.setDeviceLabel(String(value).trim());
    if (key === 'uploadDebounceSeconds') s.uploadDebounceMs = Math.round(Number(value) * 1000);
    else s[key] = typeof value === 'string' ? value.trim() : value;
    await p.persist();
    if (key === 'conflictMode') p.applyConflictMode();
    if (key === 'showBlame') p.refreshBlame();
    if (key === 'receiveOnly') this.refreshDomState();
    if (value === true && RESYNC_KEYS.has(key) && p.running) void p.resync();
  }

  // Rebuild after changes that alter rows, not only values.
  refresh(): void {
    this.update();
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const p = this.plugin;
    const setup = (): boolean => !p.running && !p.signedIn;
    const toggle = (key: string, name: string, desc: string): SettingDefinition => ({ name, desc, control: { type: 'toggle', key } });
    const button = (name: string, label: string, onClick: () => void, desc?: () => string): SettingDefinition => ({
      name,
      desc: desc?.(),
      render: (s) => {
        if (desc) s.setDesc(desc());
        s.addButton((b) => b.setButtonText(label).onClick(onClick));
      },
    });
    const folders = (list: string[], empty: string): string => (list.length ? list.join(', ') : empty);

    return [
      {
        type: 'group',
        heading: t('settings.connection'),
        items: [
          {
            name: t('settings.setupIntro'),
            searchable: false,
            visible: setup,
            render: (s) => {
              s.settingEl.empty();
              s.settingEl.createEl('p', { cls: 'lonosync-setup-intro', text: t('settings.setupIntro') });
            },
          },
          {
            name: setup() ? t('settings.setupServer') : t('settings.server'),
            control: { type: 'text', key: 'serverUrl', placeholder: 'https://sync.example.com' },
          },
          { name: t('settings.username'), control: { type: 'text', key: 'username' } },
          {
            name: t('settings.password'),
            desc: t('settings.passwordDesc'),
            render: (s) => {
              s.addText((c) => {
                c.inputEl.type = 'password';
                c.setValue(p.settings.password).onChange(async (v) => {
                  await p.setPassword(v);
                });
              });
            },
          },
          button(t('settings.account'), t('settings.createAccount'), () => p.promptRegister(), () => t('settings.accountDesc')),
        ],
      },
      {
        type: 'group',
        heading: t('settings.sync'),
        items: [
          {
            name: t('notice.reviewOptions'),
            searchable: false,
            visible: () => p.settings.reviewPending,
            render: (s) => {
              s.settingEl.empty();
              s.settingEl.createEl('strong', { text: t('notice.reviewOptions') });
            },
          },
          {
            name: t('settings.syncStatus'),
            render: (s) => {
              s.setDesc(p.running ? t('settings.connected') : t('settings.stopped'));
              if (p.running) {
                s.addButton((b) => b.setButtonText(t('settings.syncNow')).onClick(() => void p.fullUpload()));
                s.addButton((b) =>
                  b.setButtonText(t('settings.stop')).onClick(() => {
                    p.stopSync();
                    this.refresh();
                  }),
                );
              } else {
                s.addButton((b) =>
                  b
                    .setButtonText(t('settings.start'))
                    .setCta()
                    .onClick(async () => {
                      await p.startSync(true);
                      window.setTimeout(() => this.refresh(), 500);
                    }),
                );
              }
            },
          },
          { name: t('settings.deviceName'), desc: t('settings.deviceNameDesc'), control: { type: 'text', key: 'deviceLabel' } },
          {
            name: t('settings.conflict'),
            desc: t('settings.conflictDesc'),
            control: {
              type: 'dropdown',
              key: 'conflictMode',
              options: {
                copy: t('settings.conflict.copy'),
                merge: t('settings.conflict.merge'),
                newer: t('settings.conflict.newer'),
                local: t('settings.conflict.local'),
                remote: t('settings.conflict.remote'),
              },
            },
          },
          {
            name: t('settings.debounce'),
            desc: t('settings.debounceHint'),
            control: { type: 'slider', key: 'uploadDebounceSeconds', min: 0.5, max: 10, step: 0.5, displayFormat: (v) => `${v} s` },
          },
          ...(p.heldLabel ? [button(p.heldLabel, t('common.manage'), () => p.showHeld(() => this.refresh()))] : []),
          button(t('settings.log'), t('common.show'), () => p.showLog()),
          button(t('folderShares.title'), t('common.manage'), () => new SharedFoldersModal(this.app, p).open()),
          button(t('settings.deleted'), t('common.show'), () => p.showDeletedFiles()),
        ],
      },
      {
        type: 'group',
        heading: t('settings.storage'),
        items: [
          {
            name: t('settings.usage'),
            render: (s) => {
              const fill = s.controlEl
                .createDiv({ cls: 'lonosync-usage' })
                .createDiv({ cls: 'lonosync-usage-track' })
                .createDiv({ cls: 'lonosync-usage-fill' });
              const show = (u?: UsageResponse): void => {
                if (!u) {
                  s.setDesc(p.running ? t('common.loading') : t('settings.usageLater'));
                  fill.setCssProps({ '--lonosync-usage': '0%' });
                  return;
                }
                const details = [u.metaBytes == null ? '' : t('settings.metadata', { size: humanBytes(u.metaBytes) }),
                  quotaWarning(u), t('settings.trashSpace')].filter(Boolean).join(' ');
                if (u.quotaBytes > 0) {
                  s.setDesc(t('settings.usageOf', { used: humanBytes(u.usedBytes), quota: humanBytes(u.quotaBytes) }) + '. ' + details);
                  fill.setCssProps({ '--lonosync-usage': `${Math.min(100, Math.round((u.usedBytes / u.quotaBytes) * 100))}%` });
                } else {
                  s.setDesc(t('settings.usageUsed', { used: humanBytes(u.usedBytes) }) + '. ' + details);
                  fill.setCssProps({ '--lonosync-usage': u.usedBytes > 0 ? '8%' : '0%' });
                }
              };
              show(p.lastUsage);
              if (p.running) void p.refreshUsage().then(show);
            },
          },
        ],
      },
      {
        type: 'group',
        heading: t('noteShares.title'),
        extraButtons: [(b) => b.setIcon('refresh-cw').setTooltip(t('noteShares.refresh')).onClick(() => this.refresh())],
        items: [
          {
            name: t('noteShares.title'),
            desc: t('noteShares.settingsDesc'),
            render: (s) => {
              s.setName('');
              s.setDesc(t('noteShares.settingsDesc'));
              s.settingEl.addClass('lonosync-note-share-row');
              const list = s.settingEl.createDiv({ cls: 'lonosync-note-share-list' });
              void renderNoteShareList(list, p);
              return () => list.remove();
            },
          },
        ],
      },
      {
        type: 'group',
        heading: t('settings.maintenance'),
        items: [
          {
            name: t('settings.reset'),
            desc: t('settings.resetDesc'),
            render: (s) => {
              s.addButton((b) =>
                b
                  .setButtonText(t('settings.resetButton'))
                  .setClass('mod-warning')
                  .onClick(() => p.confirmResetLocalState()),
              );
            },
          },
        ],
      },
      {
        type: 'group',
        heading: t('settings.selective'),
        items: [
          button(
            t('settings.excluded'),
            t('common.manage'),
            () =>
              new FoldersModal(
                this.app,
                p,
                {
                  title: t('settings.excluded'),
                  list: p.settings.excludedFolders,
                  emptyText: t('settings.excludedEmpty'),
                  placeholder: t('settings.excludedPlaceholder'),
                  onMutate: (action) => {
                    if (action === 'remove' && p.running) void p.resync();
                  },
                },
                () => this.refresh(),
              ).open(),
            () => folders(p.settings.excludedFolders, t('settings.excludedNone')),
          ),
          toggle('saverMode', t('settings.saver'), t('settings.saverDesc')),
          toggle('showBlame', t('settings.blame'), t('settings.blameDesc')),
          toggle('receiveOnly', t('settings.receiveOnly'), t('settings.receiveOnlyDesc')),
          {
            ...button(
              t('settings.whitelist'),
              t('common.manage'),
              () =>
                new FoldersModal(
                  this.app,
                  p,
                  {
                    title: t('settings.whitelist'),
                    list: p.settings.uploadWhitelist,
                    emptyText: t('settings.whitelistEmpty'),
                    placeholder: t('settings.whitelistPlaceholder'),
                    onMutate: (action) => {
                      if (action === 'add' && p.running) void p.fullUpload();
                    },
                  },
                  () => this.refresh(),
                ).open(),
              () => folders(p.settings.uploadWhitelist, t('settings.whitelistDesc')),
            ),
            visible: () => p.settings.receiveOnly,
          },
          toggle('syncImages', t('settings.syncImages'), 'bmp, png, jpg, jpeg, gif, svg, webp, avif'),
          toggle('syncAudio', t('settings.syncAudio'), 'mp3, wav, m4a, 3gp, flac, ogg, oga, opus'),
          toggle('syncVideos', t('settings.syncVideos'), 'mp4, webm, ogv, mov, mkv'),
          toggle('syncPdfs', t('settings.syncPdfs'), 'pdf'),
          toggle('syncOther', t('settings.syncOther'), t('settings.syncOtherDesc')),
        ],
      },
      {
        type: 'group',
        heading: t('settings.config'),
        items: [
          {
            name: t('settings.configDesc'),
            searchable: false,
            render: (s) => {
              s.setName('');
              s.setDesc(t('settings.configDesc'));
            },
          },
          toggle('cfgCore', t('settings.cfgCore'), 'app.json'),
          toggle('cfgAppearance', t('settings.cfgAppearance'), 'appearance.json'),
          toggle('cfgThemes', t('settings.cfgThemes'), 'themes/, snippets/'),
          toggle('cfgHotkeys', t('settings.cfgHotkeys'), 'hotkeys.json'),
          toggle('cfgCorePlugins', t('settings.cfgCorePlugins'), 'core-plugins.json'),
          toggle('cfgCommunityPlugins', t('settings.cfgCommunityPlugins'), t('settings.cfgCommunityPluginsDesc')),
        ],
      },
    ];
  }
}

const RESYNC_KEYS = new Set(['syncImages', 'syncAudio', 'syncVideos', 'syncPdfs', 'syncOther', 'cfgCore', 'cfgAppearance', 'cfgThemes', 'cfgHotkeys', 'cfgCorePlugins', 'cfgCommunityPlugins']);

interface FoldersModalOpts {
  title: string;
  list: string[];
  emptyText: string;
  placeholder: string;
  note?: string;
  onMutate?: (action: 'add' | 'remove') => void;
}

class FoldersModal extends Modal {
  constructor(
    app: App,
    private plugin: LonoSyncPlugin,
    private opts: FoldersModalOpts,
    private onChange: () => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(this.opts.title);
    const { contentEl } = this;
    if (this.opts.note) contentEl.createEl('p', { text: this.opts.note, cls: 'setting-item-description' });
    const arr = this.opts.list;
    const list = contentEl.createDiv();

    const renderList = (): void => {
      list.empty();
      if (arr.length === 0) {
        list.createEl('p', { text: this.opts.emptyText, cls: 'setting-item-description' });
      }
      arr.forEach((f, idx) => {
        new Setting(list).setName(f).addExtraButton((b) =>
          b
            .setIcon('trash')
            .setTooltip(t('common.remove'))
            .onClick(async () => {
              arr.splice(idx, 1);
              await this.plugin.persist();
              this.opts.onMutate?.('remove');
              renderList();
              this.onChange();
            }),
        );
      });
    };
    renderList();

    let value = '';
    new Setting(contentEl)
      .setName(t('folders.add'))
      .addText((c) => c.setPlaceholder(this.opts.placeholder).onChange((v) => (value = v.trim() ? normalizePath(v.trim()).replace(/^\/+|\/+$/g, '') : '')))
      .addButton((b) =>
        b
          .setButtonText(t('common.add'))
          .setCta()
          .onClick(async () => {
            if (value && !arr.includes(value)) {
              arr.push(value);
              await this.plugin.persist();
              this.opts.onMutate?.('add');
              value = '';
              renderList();
              this.onChange();
            }
          }),
      );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class ShareLinkModal extends Modal {
  constructor(
    app: App,
    private host: NoteShareHost,
    private link: string,
    private isUpdate: boolean,
    private token: string,
    private limits: (ShareLimits & { viewCount: number }) | null,
    private onChanged: (() => void) | undefined,
    private onRevoke: () => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    this.titleEl.setText(this.isUpdate ? t('shareLink.updated') : t('shareLink.created'));
    contentEl.createEl('p', {
      text: t('shareLink.desc'),
      cls: 'setting-item-description',
    });
    const input = contentEl.createEl('input', { cls: 'lonosync-share-link' });
    input.type = 'text';
    input.value = this.link;
    input.readOnly = true;
    input.addClass('lonosync-full-width');
    input.addEventListener('focus', () => input.select());
    new Setting(contentEl)
      .setClass('lonosync-wrap-buttons')
      .addButton((b) =>
        b
          .setButtonText(t('shareLink.copy'))
          .setCta()
          .onClick(async () => {
            try {
              await navigator.clipboard.writeText(this.link);
              new Notice(t('notice.linkCopied'));
            } catch {
              input.focus();
              input.select();
            }
          }),
      )
      .addButton((b) => b.setButtonText(t('shareLink.open')).onClick(() => window.open(this.link, '_blank')))
      .addButton((b) =>
        b
          .setButtonText(t('shareLink.unshare'))
          .setClass('mod-warning')
          .onClick(() => {
            this.form = undefined;
            this.close();
            this.onRevoke();
          }),
      );
    const limits = this.limits;
    if (!limits) return;
    new Setting(contentEl).setName(t('noteShares.limits')).setHeading();
    const state = contentEl.createEl('p', { cls: 'setting-item-description', text: limitsText(limits, Date.now()) });
    const form = buildLimitsForm(contentEl, limits);
    this.form = form;
    const problem = problemLine(contentEl);
    new Setting(contentEl).addButton((b) => b.setButtonText(t('limits.save')).onClick(async () => {
      problem.hide();
      const next = form.read();
      if (typeof next === 'string') return problem.show(next);
      b.setDisabled(true);
      this.saving = true;
      try {
        await this.host.setNoteShareLimits(this.token, next);
        form.markSaved(next);
        state.setText(limitsText({ ...next, viewCount: limits.viewCount }, Date.now()));
        new Notice(t('limits.saved'));
        this.onChanged?.();
      } catch (e) {
        problem.show(t('limits.saveFailed', { error: errorText(e) }));
      } finally {
        this.saving = false;
        b.setDisabled(false);
      }
    }));
  }

  private form?: ReturnType<typeof buildLimitsForm>;
  private saving = false;

  // Do not silently drop changed but unsaved limits on close.
  private saveOnClose(): void {
    const form = this.form;
    if (!form?.dirty() || this.saving) return;
    const next = form.read();
    if (typeof next === 'string') {
      new Notice(t('limits.notSaved', { error: next }), 10000);
      return;
    }
    void this.host.setNoteShareLimits(this.token, next).then(
      () => { new Notice(t('limits.saved')); this.onChanged?.(); },
      (e: unknown) => new Notice(t('limits.notSaved', { error: errorText(e) }), 10000),
    );
  }

  onClose(): void {
    this.saveOnClose();
    this.contentEl.empty();
  }
}

class NoteSharesModal extends Modal {
  constructor(
    app: App,
    private plugin: LonoSyncPlugin,
  ) {
    super(app);
  }

  async onOpen(): Promise<void> {
    this.titleEl.setText(t('noteShares.title'));
    await renderNoteShareList(this.contentEl, this.plugin);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class TextPromptModal extends Modal {
  private value: string;
  constructor(
    app: App,
    private o: { title: string; desc?: string; placeholder?: string; initial?: string; cta?: string; onSubmit: (value: string) => void | Promise<void> },
  ) {
    super(app);
    this.value = o.initial ?? '';
  }

  onOpen(): void {
    this.titleEl.setText(this.o.title);
    const { contentEl } = this;
    if (this.o.desc) contentEl.createEl('p', { text: this.o.desc, cls: 'setting-item-description' });
    const submit = (): void => {
      const v = this.value.trim();
      if (!v) return;
      this.close();
      void this.o.onSubmit(v);
    };
    new Setting(contentEl).addText((c) => {
      c.setPlaceholder(this.o.placeholder ?? '').setValue(this.value).onChange((v) => (this.value = v));
      c.inputEl.addClass('lonosync-full-width');
      c.inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') submit();
      });
      window.setTimeout(() => c.inputEl.focus(), 0);
    });
    new Setting(contentEl)
      .addButton((b) => b.setButtonText(t('common.cancel')).onClick(() => this.close()))
      .addButton((b) => b.setButtonText(this.o.cta ?? t('common.ok')).setCta().onClick(submit));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

async function withKeyCheck(app: App, mgr: ShareManager, action: () => Promise<void>, done: () => void | Promise<void>): Promise<void> {
  try {
    await action();
    await done();
  } catch (e) {
    if (!(e instanceof KeyChangedError)) throw e;
    new SafetyNumberModal(app, mgr, e.userId, e.userName, e.pubKey, async () => {
      await action();
      await done();
    }).open();
  }
}

class SafetyNumberModal extends Modal {
  constructor(
    app: App,
    private mgr: ShareManager,
    private pinId: string,
    private name: string,
    private pubKey: string,
    private afterConfirm: () => void | Promise<void>,
    private accept?: () => Promise<void>,
    private confirmed = false,
  ) {
    super(app);
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    this.titleEl.setText(t('keys.title', { name: this.name }));
    const st = await this.mgr.keyStatus(this.pinId, this.pubKey, this.name);
    if (!st) {
      contentEl.createEl('p', { text: t('folderShares.needSync') });
      return;
    }
    if (st.state === 'changed') {
      contentEl.createEl('p', { text: t('keys.changed', { name: this.name }), cls: 'mod-warning' });
    }
    contentEl.createEl('p', { text: t('keys.explain', { name: this.name }), cls: 'setting-item-description' });
    contentEl.createEl('pre', { text: st.number, cls: 'lonosync-safety-number' });
    const row = new Setting(contentEl).addButton((b) => b.setButtonText(t('common.close')).onClick(() => this.close()));
    if (st.state === 'new') contentEl.createEl('p', { text: t('keys.new', { name: this.name }), cls: 'setting-item-description' });
    if (st.state !== 'same' || (this.accept && !this.confirmed)) {
      row.addButton((b) =>
        b
          .setButtonText(st.state === 'changed' ? t('keys.accept') : t('keys.acceptNew'))
          .setClass(st.state === 'changed' ? 'mod-warning' : 'mod-cta')
          .onClick(async () => {
            this.close();
            try {
              if (this.accept) await this.accept();
              else await this.mgr.confirmKey(this.pinId, this.name, this.pubKey);
              await this.afterConfirm();
            } catch (e) {
              new Notice(t('notice.error', { error: errorText(e) }));
            }
          }),
      );
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class RotationConfirmModal extends Modal {
  constructor(
    app: App,
    private mgr: ShareManager,
    private shareId: string,
    private members: FolderShareMemberInfo[],
    private done: () => void | Promise<void>,
  ) {
    super(app);
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    this.titleEl.setText(t('rotation.title'));
    contentEl.createEl('p', { text: t('rotation.explain'), cls: 'setting-item-description' });
    for (const m of this.members) {
      const st = m.pubKey ? await this.mgr.keyStatus(idPin(m.userId), m.pubKey, m.username) : null;
      const row = new Setting(contentEl).setName(m.username).setDesc(st ? `${t('keys.safetyNumber')}: ${st.number}` : t('error.memberNoKey', { name: m.username }));
      if (st?.state === 'changed') row.descEl.createDiv({ text: t('keys.changed', { name: m.username }), cls: 'mod-warning' });
    }
    new Setting(contentEl)
      .addButton((b) => b.setButtonText(t('common.close')).onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(t('rotation.confirm'))
          .setClass('mod-warning')
          .onClick(async () => {
            this.close();
            try {
              await this.mgr.rotateShareKey(this.shareId, { confirmed: this.members });
            } catch (e) {
              new Notice(t('notice.error', { error: errorText(e) }));
            }
            await this.done();
          }),
      );
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class SharedFoldersModal extends Modal {
  constructor(
    app: App,
    private plugin: LonoSyncPlugin,
  ) {
    super(app);
  }

  async onOpen(): Promise<void> {
    this.titleEl.setText(t('folderShares.title'));
    await this.render();
  }

  private async render(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    const mgr = this.plugin.shares;
    const api = this.plugin.api;
    if (!mgr || !mgr.isReady() || !api) {
      contentEl.createEl('p', {
        text: t('folderShares.needSync'),
        cls: 'setting-item-description',
      });
      return;
    }

    let mine: Awaited<ReturnType<typeof api.listMyFolderShares>>['shares'] = [];
    let incoming: Awaited<ReturnType<typeof api.listIncomingFolderShares>>['shares'] = [];
    try {
      [{ shares: mine }, { shares: incoming }] = await Promise.all([
        api.listMyFolderShares(),
        api.listIncomingFolderShares(),
      ]);
    } catch (e) {
      contentEl.createEl('p', { text: t('folderShares.loadFailed', { error: errorText(e) }), cls: 'setting-item-description' });
      return;
    }

    new Setting(contentEl).setName(t('folderShares.mine')).setHeading();
    if (mine.length === 0) {
      contentEl.createEl('p', { text: t('folderShares.mineEmpty'), cls: 'setting-item-description' });
    }
    for (const s of mine) {
      const name =
        (s.wrappedFolderKey && s.granterPubKey
          ? await mgr.readShareName(s.shareId, s.wrappedFolderKey, s.granterPubKey, s.nameBlob)
          : null) ?? s.shareId.slice(0, 8);
      const others = s.members.filter((m) => m.role !== 'owner');
      const memberDesc = others.length
        ? others.map((m) => (m.status === 'invited' ? t('folderShares.memberInvited', { name: m.username }) : m.username)).join(', ')
        : t('folderShares.nobody');
      const row = new Setting(contentEl).setName(name).setDesc(t('folderShares.members', { members: memberDesc }));
      if (s.rotationPending) {
        row.addButton((b) =>
          b
            .setButtonText(t('rotation.pending'))
            .setClass('mod-warning')
            .onClick(async () => {
              const open = await mgr.unconfirmedMembers(s);
              if (open.length) new RotationConfirmModal(this.app, mgr, s.shareId, open, () => this.render()).open();
              else {
                try {
                  await mgr.rotateShareKey(s.shareId);
                } catch (e) {
                  new Notice(t('notice.error', { error: errorText(e) }));
                }
                await this.render();
              }
            }),
        );
      }
      row.addExtraButton((b) =>
        b
          .setIcon('user-plus')
          .setTooltip(t('folderShares.addPerson'))
          .onClick(() =>
            new TextPromptModal(this.app, {
              title: t('folderShares.addTitle', { name }),
              placeholder: t('common.usernamePlaceholder'),
              cta: t('common.add'),
              onSubmit: async (username) => {
                try {
                  await withKeyCheck(this.app, mgr, () => mgr.addMember(s.shareId, username), async () => {
                    new Notice(t('notice.sharedWith', { name: username }));
                    await this.render();
                  });
                } catch (e) {
                  new Notice(t('notice.error', { error: errorText(e) }));
                }
              },
            }).open(),
          ),
      );
      row.addExtraButton((b) =>
        b
          .setIcon('settings-2')
          .setTooltip(t('folderShares.exclusions'))
          .onClick(() => this.openExclusions(s.shareId, name)),
      );
      row.addExtraButton((b) =>
        b
          .setIcon('trash')
          .setTooltip(t('folderShares.delete'))
          .onClick(() =>
            new ConfirmModal(
              this.app,
              t('folderShares.delete'),
              t('folderShares.deleteBody', { name }),
              t('folderShares.deleteCta'),
              async () => {
                try {
                  await mgr.deleteShare(s.shareId);
                  await this.render();
                } catch (e) {
                  new Notice(t('notice.error', { error: errorText(e) }));
                }
              },
            ).open(),
          ),
      );
      for (const m of others) {
        const confirmed = await mgr.memberConfirmed(s.shareId, m.userId, m.pubKey);
        new Setting(contentEl)
          .setClass('lonosync-share-member')
          .setName(`↳ ${m.username}`)
          .setDesc((m.status === 'invited' ? t('folderShares.invited') : t('folderShares.member')) + (confirmed ? '' : ` · ${t('folderShares.unconfirmed')}`))
          .addExtraButton((b) =>
            b
              .setIcon('shield-check')
              .setTooltip(t('keys.safetyNumber'))
              .setDisabled(!m.pubKey)
              .onClick(() => {
                if (m.pubKey) {
                  new SafetyNumberModal(this.app, mgr, idPin(m.userId), m.username, m.pubKey, () => this.render(), () => mgr.confirmMember(s.shareId, m), confirmed).open();
                }
              }),
          )
          .addExtraButton((b) =>
            b
              .setIcon('user-minus')
              .setTooltip(t('folderShares.revoke'))
              .onClick(() =>
                new ConfirmModal(
                  this.app,
                  t('folderShares.revoke'),
                  t('folderShares.revokeBody', { user: m.username, name }),
                  t('folderShares.revoke'),
                  async () => {
                    try {
                      await mgr.revokeMember(s.shareId, m.userId);
                      await this.render();
                    } catch (e) {
                      if (e instanceof RotationNeedsConfirmation) {
                        await this.render();
                        new RotationConfirmModal(this.app, mgr, s.shareId, e.members, () => this.render()).open();
                      } else new Notice(t('notice.error', { error: errorText(e) }));
                    }
                  },
                ).open(),
              ),
          );
      }
    }

    new Setting(contentEl).setName(t('folderShares.incoming')).setHeading();
    if (incoming.length === 0) {
      contentEl.createEl('p', { text: t('folderShares.incomingEmpty'), cls: 'setting-item-description' });
    }
    for (const s of incoming) {
      if (!isAccountId(s.ownerId)) {
        new Setting(contentEl).setName(s.shareId.slice(0, 8)).setDesc(t('error.shareOwnerUnknown'));
        continue;
      }
      const name = (await mgr.readShareName(s.shareId, s.wrappedFolderKey, s.granterPubKey, s.nameBlob, s)) ?? s.shareId.slice(0, 8);
      const ownerPin = await mgr.ownerPin(s);
      const mounted = s.status === 'accepted' && mgr.isMounted(s.shareId);
      const row = new Setting(contentEl)
        .setName(name)
        .setDesc(
          t(
            mounted ? 'folderShares.fromMounted' : s.status === 'accepted' ? 'folderShares.fromAcceptedNotMounted' : 'folderShares.fromInvitation',
            { owner: s.ownerUsername },
          ),
        );
      row.addExtraButton((b) =>
        b
          .setIcon('shield-check')
          .setTooltip(t('keys.safetyNumber'))
          .onClick(() => new SafetyNumberModal(this.app, mgr, ownerPin, s.ownerUsername, s.granterPubKey, () => this.render()).open()),
      );
      if (mounted) {
        row.addExtraButton((b) =>
          b
            .setIcon('settings-2')
            .setTooltip(t('folderShares.exclusions'))
            .onClick(() => this.openExclusions(s.shareId, name)),
        );
        row.addButton((b) =>
          b
            .setButtonText(t('folderShares.leave'))
            .setClass('mod-warning')
            .onClick(async () => {
              try {
                await mgr.leaveShare(s.shareId);
                await this.render();
              } catch (e) {
                new Notice(t('notice.error', { error: errorText(e) }));
              }
            }),
        );
      } else {
        row.addButton((b) =>
          b
            .setButtonText(t(s.status === 'accepted' ? 'folderShares.mount' : 'folderShares.accept'))
            .setCta()
            .onClick(() =>
              new TextPromptModal(this.app, {
                title: t(s.status === 'accepted' ? 'folderShares.mountTitle' : 'folderShares.acceptTitle', { name }),
                desc: t('folderShares.acceptDesc'),
                placeholder: t('folderShares.acceptPlaceholder'),
                initial: name,
                cta: t(s.status === 'accepted' ? 'folderShares.mount' : 'folderShares.accept'),
                onSubmit: async (mount) => {
                  try {
                    await withKeyCheck(this.app, mgr, () => mgr.acceptShare(s.shareId, mount), async () => {
                      new Notice(t('notice.shareMounted', { name, mount }));
                      await this.render();
                    });
                  } catch (e) {
                    new Notice(t('notice.error', { error: errorText(e) }));
                    await this.render();
                  }
                },
              }).open(),
            ),
        );
        if (s.status === 'accepted') {
          row.addButton((b) =>
            b
              .setButtonText(t('folderShares.leave'))
              .setClass('mod-warning')
              .onClick(async () => {
                try {
                  await mgr.leaveShare(s.shareId);
                } catch (e) {
                  new Notice(t('notice.error', { error: errorText(e) }));
                }
                await this.render();
              }),
          );
        }
      }
    }
  }

  private openExclusions(shareId: string, name: string): void {
    const mgr = this.plugin.shares;
    const map = this.plugin.settings.shareExclusions;
    if (!map[shareId]) map[shareId] = [];
    new FoldersModal(
      this.app,
      this.plugin,
      {
        title: t('folderShares.exclusionsTitle', { name }),
        list: map[shareId],
        emptyText: t('folderShares.exclusionsEmpty'),
        placeholder: t('folderShares.exclusionsPlaceholder'),
        note: t('folderShares.exclusionsNote'),
        onMutate: () => void mgr?.applyExclusions(shareId),
      },
      () => {},
    ).open();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
