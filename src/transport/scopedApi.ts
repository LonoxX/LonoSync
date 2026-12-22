import type { Bytes } from '../shared/encoding';
import type {
  DeletedListResponse,
  UsageResponse,
  VaultInfoResponse,
  VersionListResponse,
} from '../shared/protocol';
import {
  type ApiClient,
  type FolderShareCreate,
  type FolderShareGrant,
  type MyFolderShare,
  type IncomingFolderShare,
} from './api';

export class ScopedApiClient implements ApiClient {
  constructor(
    private inner: ApiClient,
    private scope: string,
  ) {}

  putChunk(chunkId: string, bytes: Bytes, scope?: string, signal?: AbortSignal): Promise<void> {
    return this.inner.putChunk(chunkId, bytes, scope ?? this.scope, signal);
  }
  getChunk(chunkId: string, scope?: string, signal?: AbortSignal): Promise<Bytes> {
    return this.inner.getChunk(chunkId, scope ?? this.scope, signal);
  }
  getChunks(chunkIds: string[], scope?: string, signal?: AbortSignal): Promise<(Bytes | null)[]> {
    return this.inner.getChunks(chunkIds, scope ?? this.scope, signal);
  }
  missingChunks(chunkIds: string[], scope?: string, signal?: AbortSignal): Promise<string[]> {
    return this.inner.missingChunks(chunkIds, scope ?? this.scope, signal);
  }

  setToken(jwt: string): void {
    this.inner.setToken(jwt);
  }
  vaultInfo(): Promise<VaultInfoResponse> {
    return this.inner.vaultInfo();
  }
  registerVault(a: string, b: string, c: string): Promise<void> {
    return this.inner.registerVault(a, b, c);
  }
  usage(): Promise<UsageResponse> {
    return this.inner.usage();
  }
  listDeleted(scope?: string, signal?: AbortSignal): Promise<DeletedListResponse> {
    return this.inner.listDeleted(scope || this.scope, signal);
  }
  restore(pathIds: string[], scope?: string): Promise<number> {
    return this.inner.restore(pathIds, scope || this.scope);
  }
  purge(pathIds: string[], scope?: string): Promise<number> {
    return this.inner.purge(pathIds, scope || this.scope);
  }
  listVersions(pathId: string, scope?: string, signal?: AbortSignal): Promise<VersionListResponse> {
    return this.inner.listVersions(pathId, scope ?? this.scope, signal);
  }
  listDevices(): ReturnType<ApiClient['listDevices']> {
    return this.inner.listDevices();
  }
  restoreVersion(pathId: string, rev: number, scope?: string): Promise<void> {
    return this.inner.restoreVersion(pathId, rev, scope ?? this.scope);
  }
  getGlobalExclusions(): Promise<{ blob: string | null; rev: number }> {
    return this.inner.getGlobalExclusions();
  }
  createNoteShare(cipher: string, titleBlob?: string): Promise<{ token: string }> {
    return this.inner.createNoteShare(cipher, titleBlob);
  }
  updateNoteShare(token: string, cipher: string, titleBlob: string | undefined, media: string[]): Promise<void> {
    return this.inner.updateNoteShare(token, cipher, titleBlob, media);
  }
  missingNoteShareMedia(token: string, ids: string[]): Promise<string[]> {
    return this.inner.missingNoteShareMedia(token, ids);
  }
  putNoteShareMedia(token: string, id: string, bytes: Bytes): Promise<void> {
    return this.inner.putNoteShareMedia(token, id, bytes);
  }
  deleteNoteShare(token: string): Promise<void> {
    return this.inner.deleteNoteShare(token);
  }
  setNoteShareLimits(...a: Parameters<ApiClient['setNoteShareLimits']>): ReturnType<ApiClient['setNoteShareLimits']> {
    return this.inner.setNoteShareLimits(...a);
  }

  listNoteShares(): ReturnType<ApiClient['listNoteShares']> {
    return this.inner.listNoteShares();
  }
  getKeypair(): Promise<{ pubKey: string | null; wrappedPrivKey: string | null }> {
    return this.inner.getKeypair();
  }
  setKeypair(pubKey: string, wrappedPrivKey: string): Promise<void> {
    return this.inner.setKeypair(pubKey, wrappedPrivKey);
  }
  getUserPubKey(username: string): Promise<{ userId: string; username: string; pubKey: string }> {
    return this.inner.getUserPubKey(username);
  }
  createFolderShare(body: FolderShareCreate): Promise<{ shareId: string }> {
    return this.inner.createFolderShare(body);
  }
  addFolderShareMember(shareId: string, body: FolderShareGrant): Promise<{ ok: boolean; userId: string }> {
    return this.inner.addFolderShareMember(shareId, body);
  }
  listMyFolderShares(): Promise<{ shares: MyFolderShare[] }> {
    return this.inner.listMyFolderShares();
  }
  listFolderShareMembers(shareId: string): ReturnType<ApiClient['listFolderShareMembers']> {
    return this.inner.listFolderShareMembers(shareId);
  }
  listIncomingFolderShares(): Promise<{ shares: IncomingFolderShare[] }> {
    return this.inner.listIncomingFolderShares();
  }
  acceptFolderShare(shareId: string): Promise<void> {
    return this.inner.acceptFolderShare(shareId);
  }
  revokeFolderShareMember(shareId: string, userId: string): Promise<void> {
    return this.inner.revokeFolderShareMember(shareId, userId);
  }
  deleteFolderShare(shareId: string): Promise<void> {
    return this.inner.deleteFolderShare(shareId);
  }
  rotateFolderShare(shareId: string, body: Parameters<ApiClient['rotateFolderShare']>[1]): ReturnType<ApiClient['rotateFolderShare']> {
    return this.inner.rotateFolderShare(shareId, body);
  }
}
