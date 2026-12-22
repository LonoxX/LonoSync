import { storageRetry } from './storageRetry';
import { requestUrl } from 'obsidian';
import {
  type ApiClient,
  ApiError,
  AuthError,
  serverCode,
  StorageLimitError,
  type FolderShareCreate,
  type FolderShareGrant,
  type MyFolderShare,
  type FolderShareMemberInfo,
  type IncomingFolderShare,
} from './api';
import { decodeChunkFrames } from '../shared/blobframe';
import { type Bytes } from '../shared/encoding';
import type {
  DevicesResponse,
  DeletedListResponse,
  UsageResponse,
  VaultInfoResponse,
  VersionListResponse,
} from '../shared/protocol';
import { t, type MessageKey } from '../i18n';
import { UserError } from '../ui/format';
import type { ShareLimits } from '../sync/shareLimits';

export interface NoteShareRow extends ShareLimits {
  token: string;
  titleBlob: string | null;
  viewCount: number;
  createdAt: number;
  updatedAt: number;
}

export class ObsidianApiClient implements ApiClient {
  private token = '';

  constructor(private baseUrl: string) {}

  setToken(t: string): void {
    this.token = t;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return this.token ? { Authorization: `Bearer ${this.token}`, ...extra } : extra;
  }

  private static toArrayBuffer(bytes: Bytes): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  async prelogin(username: string): Promise<{ version: number; salt: string | null }> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/prelogin`,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username }),
      throw: false,
    });
    if (r.status >= 400) throw new ApiError('prelogin', r.status, serverCode(r));
    return r.json as { version: number; salt: string | null };
  }

  async loginWithKey(username: string, authKey: string): Promise<{ jwt: string; userId: string }> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/login`,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, authKey }),
      throw: false,
    });
    if (r.status >= 400) throw new ApiError('login', r.status, serverCode(r));
    const j = r.json as { jwt: string; userId: string };
    this.token = j.jwt;
    return j;
  }

  async registerWithKey(username: string, authKey: string, encSalt: string, token?: string): Promise<{ jwt: string; userId: string }> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/register`,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, authKey, encSalt, token }),
      throw: false,
    });
    if (r.status >= 400) {
      throw new ApiError('register', r.status, serverCode(r));
    }
    const j = r.json as { jwt: string; userId: string };
    this.token = j.jwt;
    return j;
  }

  async vaultInfo(): Promise<VaultInfoResponse> {
    const r = await requestUrl({ url: `${this.baseUrl}/api/vault-info`, headers: this.headers(), throw: false });
    if (r.status === 401 || r.status === 403) throw new AuthError(r.status);
    if (r.status >= 400) throw new ApiError('vault-info', r.status, serverCode(r));
    return r.json as VaultInfoResponse;
  }

  async registerVault(encSalt: string, encCheck: string, wrappedKey: string): Promise<void> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/register-vault`,
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ encSalt, encCheck, wrappedKey }),
      throw: false,
    });
    if (r.status >= 400) throw new ApiError('register-vault', r.status, serverCode(r));
  }

  async usage(): Promise<UsageResponse> {
    const r = await requestUrl({ url: `${this.baseUrl}/api/usage`, headers: this.headers(), throw: false });
    if (r.status >= 400) throw new ApiError('usage', r.status, serverCode(r));
    return r.json as UsageResponse;
  }

  async getGlobalExclusions(): Promise<{ blob: string | null; rev: number }> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/settings/global-exclusions`,
      headers: this.headers(),
      throw: false,
    });
    if (r.status >= 400) throw new ApiError('global-exclusions', r.status, serverCode(r));
    return r.json as { blob: string | null; rev: number };
  }

  private checkTrashStatus(status: number): void {
    if (status === 401) throw new UserError(t('deleted.session'));
    if (status === 403) throw new UserError(t('deleted.denied'));
    if (status === 413) throw new StorageLimitError();
    if (status >= 400) throw new ApiError('trash', status);
  }

  async listDeleted(scope?: string, signal?: AbortSignal): Promise<DeletedListResponse> {
    const r = await storageRetry(() => requestUrl({ url: `${this.baseUrl}/api/deleted${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`, headers: this.headers(), throw: false }), undefined, signal, true, true);
    this.checkTrashStatus(r.status);
    return r.json as DeletedListResponse;
  }

  async restore(pathIds: string[], scope?: string): Promise<number> {
    return this.changeDeletedBatches('restore', pathIds, scope);
  }

  async purge(pathIds: string[], scope?: string): Promise<number> {
    return this.changeDeletedBatches('purge', pathIds, scope);
  }

  private async changeDeletedBatches(action: 'restore' | 'purge', pathIds: string[], scope?: string): Promise<number> {
    const size = action === 'restore' ? 1_000 : 10_000;
    let count = 0;
    for (let i = 0; i < pathIds.length; i += size) {
      count += await this.changeDeleted(action, pathIds.slice(i, i + size), scope);
    }
    return count;
  }

  private async changeDeleted(action: 'restore' | 'purge', pathIds: string[], scope?: string): Promise<number> {
    const query = scope ? `?scope=${encodeURIComponent(scope)}` : '';
    const r = await requestUrl({
      url: `${this.baseUrl}/api/${action}${query}`,
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ pathIds }),
      throw: false,
    });
    this.checkTrashStatus(r.status);
    const result = r.json as { restored: number; purged: number };
    return action === 'restore' ? result.restored : result.purged;
  }

  async listVersions(pathId: string, scope?: string, signal?: AbortSignal): Promise<VersionListResponse> {
    const q = scope ? `?scope=${encodeURIComponent(scope)}` : '';
    const r = await storageRetry(() => requestUrl({ url: `${this.baseUrl}/api/versions/${pathId}${q}`, headers: this.headers(), throw: false }), undefined, signal, true, true);
    if (r.status >= 400) throw new ApiError('versions', r.status, serverCode(r));
    return r.json as VersionListResponse;
  }

  async listDevices(): Promise<DevicesResponse> {
    const r = await requestUrl({ url: `${this.baseUrl}/api/devices`, headers: this.headers(), throw: false });
    if (r.status >= 400) throw new ApiError('devices', r.status, serverCode(r));
    return r.json as DevicesResponse;
  }

  async restoreVersion(pathId: string, rev: number, scope?: string): Promise<void> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/restore-version${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`,
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ pathId, rev }),
      throw: false,
    });
    if (r.status === 413) throw new StorageLimitError();
    if (r.status >= 400) throw new ApiError('restore-version', r.status, serverCode(r));
  }

  async putChunk(chunkId: string, bytes: Bytes, scope?: string, signal?: AbortSignal): Promise<void> {
    const r = await storageRetry(() => requestUrl({
      url: `${this.baseUrl}/api/blob/${chunkId}${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`,
      method: 'PUT',
      headers: this.headers({ 'content-type': 'application/octet-stream' }),
      body: ObsidianApiClient.toArrayBuffer(bytes),
      throw: false,
    }), undefined, signal);
    if (r.status === 413) throw new StorageLimitError();
    if (r.status >= 400) throw new ApiError('putChunk', r.status, serverCode(r));
  }

  async getChunk(chunkId: string, scope?: string, signal?: AbortSignal): Promise<Bytes> {
    const r = await storageRetry(() => requestUrl({
      url: `${this.baseUrl}/api/blob/${chunkId}${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`,
      headers: this.headers(),
      throw: false,
    }), undefined, signal, true);
    if (r.status >= 400) throw new ApiError('getChunk', r.status, serverCode(r));
    return new Uint8Array(r.arrayBuffer);
  }

  async getChunks(chunkIds: string[], scope?: string, signal?: AbortSignal): Promise<(Bytes | null)[]> {
    if (chunkIds.length === 0) return [];
    const r = await storageRetry(() => requestUrl({
      url: `${this.baseUrl}/api/blobs${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`,
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ ids: chunkIds }),
      throw: false,
    }), undefined, signal, true);
    if (r.status >= 400) throw new ApiError('getChunks', r.status, serverCode(r));
    return decodeChunkFrames(new Uint8Array(r.arrayBuffer), chunkIds.length);
  }

  async missingChunks(chunkIds: string[], scope?: string, signal?: AbortSignal): Promise<string[]> {
    if (chunkIds.length === 0) return [];
    const r = await storageRetry(() => requestUrl({
      url: `${this.baseUrl}/api/blobs/have${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`,
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ ids: chunkIds }),
      throw: false,
    }), undefined, signal);
    if (r.status >= 400) throw new ApiError('missingChunks', r.status, serverCode(r));
    return (r.json as { missing: string[] }).missing;
  }

  async createNoteShare(cipher: string, titleBlob?: string): Promise<{ token: string }> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/shares/note`,
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ cipher, titleBlob }),
      throw: false,
    });
    if (r.status === 413) throw new StorageLimitError();
    if (r.status >= 400) throw new ApiError('createNoteShare', r.status, serverCode(r));
    return r.json as { token: string };
  }

  async updateNoteShare(token: string, cipher: string, titleBlob: string | undefined, media: string[]): Promise<void> {
    const r = await storageRetry(() => requestUrl({
      url: `${this.baseUrl}/api/shares/note/${encodeURIComponent(token)}`,
      method: 'PUT',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ cipher, titleBlob, media }),
      throw: false,
    }));
    if (r.status === 413) throw new StorageLimitError();
    if (r.status >= 400) throw new ApiError('updateNoteShare', r.status, serverCode(r));
  }

  async missingNoteShareMedia(token: string, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const r = await requestUrl({
      url: `${this.baseUrl}/api/shares/note/${encodeURIComponent(token)}/media/missing`,
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ ids }),
      throw: false,
    });
    if (r.status >= 400) throw new ApiError('missingNoteShareMedia', r.status, serverCode(r));
    return (r.json as { missing: string[] }).missing;
  }

  async putNoteShareMedia(token: string, id: string, bytes: Bytes): Promise<void> {
    const r = await storageRetry(() => requestUrl({
      url: `${this.baseUrl}/api/shares/note/${encodeURIComponent(token)}/media/${id}`,
      method: 'PUT',
      headers: this.headers({ 'content-type': 'application/octet-stream' }),
      body: ObsidianApiClient.toArrayBuffer(bytes),
      throw: false,
    }));
    if (r.status === 413 && serverCode(r) !== 'media part too large') throw new StorageLimitError();
    if (r.status >= 400) throw new ApiError('putNoteShareMedia', r.status, serverCode(r));
  }

  async deleteNoteShare(token: string): Promise<void> {
    const r = await storageRetry(() => requestUrl({
      url: `${this.baseUrl}/api/shares/note/${encodeURIComponent(token)}`,
      method: 'DELETE',
      headers: this.headers(),
      throw: false,
    }));
    if (r.status >= 400) throw new ApiError('deleteNoteShare', r.status, serverCode(r));
  }

  async listNoteShares(): Promise<{ shares: NoteShareRow[] }> {
    const r = await requestUrl({ url: `${this.baseUrl}/api/shares/notes`, headers: this.headers(), throw: false });
    if (r.status >= 400) throw new ApiError('listNoteShares', r.status, serverCode(r));
    const raw = (r.json as { shares?: unknown } | null)?.shares;
    const shares = Array.isArray(raw) ? raw as NoteShareRow[] : [];
    return { shares: shares.map((s) => ({ ...s, maxViews: s.maxViews ?? null, expiresAt: s.expiresAt ?? null })) };
  }

  async setNoteShareLimits(token: string, limits: ShareLimits): Promise<void> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/shares/note/${encodeURIComponent(token)}/limits`,
      method: 'PATCH',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify(limits),
      throw: false,
    });
    if (r.status >= 400) throw new ApiError('setNoteShareLimits', r.status, serverCode(r));
  }

  async getKeypair(): Promise<{ pubKey: string | null; wrappedPrivKey: string | null }> {
    const r = await requestUrl({ url: `${this.baseUrl}/api/keypair`, headers: this.headers(), throw: false });
    if (r.status >= 400) throw new ApiError('getKeypair', r.status, serverCode(r));
    return r.json as { pubKey: string | null; wrappedPrivKey: string | null };
  }

  async setKeypair(pubKey: string, wrappedPrivKey: string): Promise<void> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/keypair`,
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ pubKey, wrappedPrivKey }),
      throw: false,
    });
    if (r.status >= 400 && r.status !== 409) throw new ApiError('setKeypair', r.status, serverCode(r));
  }

  async getUserPubKey(username: string): Promise<{ userId: string; username: string; pubKey: string }> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/users/${encodeURIComponent(username)}/pubkey`,
      headers: this.headers(),
      throw: false,
    });
    if (r.status === 404) throw new UserError(t('error.userNoKey', { name: username }));
    if (r.status >= 400) throw new ApiError('getUserPubKey', r.status, serverCode(r));
    return r.json as { userId: string; username: string; pubKey: string };
  }

  async createFolderShare(body: FolderShareCreate): Promise<{ shareId: string }> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/folder-shares`,
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify(body),
      throw: false,
    });
    if (r.status === 413) throw new StorageLimitError();
    if (r.status >= 400) throw new ApiError('createFolderShare', r.status, serverCode(r));
    return r.json as { shareId: string };
  }

  async addFolderShareMember(shareId: string, body: FolderShareGrant): Promise<{ ok: boolean; userId: string }> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/folder-shares/${encodeURIComponent(shareId)}/members`,
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify(body),
      throw: false,
    });
    if (r.status === 413) throw new StorageLimitError();
    if (r.status >= 400) {
      const code = serverCode(r);
      const map: Record<string, MessageKey> = {
        'share not found': 'error.addMember.shareNotFound',
        'user not found': 'error.addMember.userNotFound',
        'only the owner can add members': 'error.addMember.ownerOnly',
        'owner is already a member': 'error.addMember.self',
        'already a member': 'error.addMember.alreadyMember',
      };
      const key = code ? map[code] : undefined;
      if (key) throw new UserError(t(key));
      throw new ApiError('addMember', r.status, code);
    }
    return r.json as { ok: boolean; userId: string };
  }

  async rotateFolderShare(
    shareId: string,
    body: { grants: { userId: string; wrappedFolderKey: string; granterPubKey: string }[]; nameBlob?: string; expectedEpoch: number },
  ): Promise<{ ok: boolean; keyEpoch: number }> {
    const r = await storageRetry(() => requestUrl({
      url: `${this.baseUrl}/api/folder-shares/${encodeURIComponent(shareId)}/rotate`,
      method: 'POST',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify(body),
      throw: false,
    }));
    if (r.status === 413) throw new StorageLimitError();
    if (r.status >= 400) throw new ApiError('rotateFolderShare', r.status, serverCode(r));
    return r.json as { ok: boolean; keyEpoch: number };
  }

  async regrantFolderShare(
    shareId: string,
    body: { grants: { userId: string; wrappedFolderKey: string; granterPubKey: string }[]; expectedEpoch: number },
  ): Promise<void> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/folder-shares/${encodeURIComponent(shareId)}/grants`,
      method: 'PUT',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify(body),
      throw: false,
    });
    if (r.status === 413) throw new StorageLimitError();
    if (r.status >= 400) throw new ApiError('regrantFolderShare', r.status, serverCode(r));
  }

  async getTrust(): Promise<{ blob: string | null; rev: number }> {
    const r = await requestUrl({ url: `${this.baseUrl}/api/settings/trust`, headers: this.headers(), throw: false });
    if (r.status >= 400) throw new ApiError('trust', r.status, serverCode(r));
    return r.json as { blob: string | null; rev: number };
  }

  async putTrust(blob: string, rev: number): Promise<number | null> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/settings/trust`,
      method: 'PUT',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ blob, rev }),
      throw: false,
    });
    if (r.status === 409) return null;
    if (r.status === 413) throw new StorageLimitError();
    if (r.status >= 400) throw new ApiError('trust', r.status, serverCode(r));
    return (r.json as { rev: number }).rev;
  }

  async updateFolderShare(shareId: string, body: { ownerPathBlob?: string; titleBlob?: string }): Promise<void> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/folder-shares/${encodeURIComponent(shareId)}`,
      method: 'PATCH',
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify(body),
      throw: false,
    });
    if (r.status === 413) throw new StorageLimitError();
    if (r.status >= 400) throw new ApiError('updateFolderShare', r.status, serverCode(r));
  }

  async listMyFolderShares(): Promise<{ shares: MyFolderShare[] }> {
    const r = await requestUrl({ url: `${this.baseUrl}/api/folder-shares/mine`, headers: this.headers(), throw: false });
    if (r.status >= 400) throw new ApiError('listMyFolderShares', r.status, serverCode(r));
    return r.json as { shares: MyFolderShare[] };
  }

  async listFolderShareMembers(shareId: string): Promise<{ members: FolderShareMemberInfo[] }> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/folder-shares/${encodeURIComponent(shareId)}/members`,
      headers: this.headers(),
      throw: false,
    });
    if (r.status >= 400) throw new ApiError('listFolderShareMembers', r.status, serverCode(r));
    return r.json as { members: FolderShareMemberInfo[] };
  }

  async listIncomingFolderShares(): Promise<{ shares: IncomingFolderShare[] }> {
    const r = await requestUrl({ url: `${this.baseUrl}/api/folder-shares/incoming`, headers: this.headers(), throw: false });
    if (r.status >= 400) throw new ApiError('listIncomingFolderShares', r.status, serverCode(r));
    return r.json as { shares: IncomingFolderShare[] };
  }

  async acceptFolderShare(shareId: string): Promise<void> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/folder-shares/${encodeURIComponent(shareId)}/accept`,
      method: 'POST',
      headers: this.headers(),
      throw: false,
    });
    if (r.status === 404) throw new UserError(t('error.inviteGone'));
    if (r.status >= 400) throw new ApiError('acceptFolderShare', r.status, serverCode(r));
  }

  async revokeFolderShareMember(shareId: string, userId: string): Promise<void> {
    const r = await requestUrl({
      url: `${this.baseUrl}/api/folder-shares/${encodeURIComponent(shareId)}/members/${encodeURIComponent(userId)}`,
      method: 'DELETE',
      headers: this.headers(),
      throw: false,
    });
    if (r.status >= 400) throw new ApiError('revokeFolderShareMember', r.status, serverCode(r));
  }

  async deleteFolderShare(shareId: string): Promise<void> {
    const r = await storageRetry(() => requestUrl({
      url: `${this.baseUrl}/api/folder-shares/${encodeURIComponent(shareId)}`,
      method: 'DELETE',
      headers: this.headers(),
      throw: false,
    }));
    if (r.status >= 400) throw new ApiError('deleteFolderShare', r.status, serverCode(r));
  }
}
