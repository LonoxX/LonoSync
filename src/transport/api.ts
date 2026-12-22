import { t } from '../i18n';
import type { Bytes } from '../shared/encoding';
import type {
  DevicesResponse,
  DeletedListResponse,
  UsageResponse,
  VaultInfoResponse,
  VersionListResponse,
} from '../shared/protocol';

export class StorageLimitError extends Error {
  constructor() {
    super(t('settings.full'));
    this.name = 'StorageLimitError';
  }

  override toString(): string { return this.message; }
}

export class ApiError extends Error {
  constructor(what: string, readonly status: number, readonly code?: string) {
    super(`${what} failed (${String(status)})`);
    this.name = 'ApiError';
  }
}

export function serverCode(r: { json: unknown }): string | undefined {
  try {
    const error = (r.json as { error?: unknown } | undefined)?.error;
    return typeof error === 'string' ? error : undefined;
  } catch {
    return undefined;
  }
}

export class AuthError extends Error {
  constructor(status: number) {
    super(`not authenticated (${String(status)})`);
    this.name = 'AuthError';
  }
}

export interface ApiClient {
  setToken(jwt: string): void;
  vaultInfo(): Promise<VaultInfoResponse>;
  registerVault(encSalt: string, encCheck: string, wrappedKey: string): Promise<void>;
  usage(): Promise<UsageResponse>;
  listDeleted(scope?: string, signal?: AbortSignal): Promise<DeletedListResponse>;
  restore(pathIds: string[], scope?: string): Promise<number>;
  purge(pathIds: string[], scope?: string): Promise<number>;
  listVersions(pathId: string, scope?: string, signal?: AbortSignal): Promise<VersionListResponse>;
  listDevices(): Promise<DevicesResponse>;
  restoreVersion(pathId: string, rev: number, scope?: string): Promise<void>;
  getGlobalExclusions(): Promise<{ blob: string | null; rev: number }>;
  putChunk(chunkId: string, bytes: Bytes, scope?: string, signal?: AbortSignal): Promise<void>;
  getChunk(chunkId: string, scope?: string, signal?: AbortSignal): Promise<Bytes>;
  getChunks(chunkIds: string[], scope?: string, signal?: AbortSignal): Promise<(Bytes | null)[]>;
  missingChunks(chunkIds: string[], scope?: string, signal?: AbortSignal): Promise<string[]>;
  createNoteShare(cipher: string, titleBlob?: string): Promise<{ token: string }>;
  updateNoteShare(token: string, cipher: string, titleBlob: string | undefined, media: string[]): Promise<void>;
  deleteNoteShare(token: string): Promise<void>;
  missingNoteShareMedia(token: string, ids: string[]): Promise<string[]>;
  putNoteShareMedia(token: string, id: string, bytes: Bytes): Promise<void>;
  listNoteShares(): Promise<{ shares: { token: string; titleBlob: string | null; viewCount: number; maxViews: number | null; expiresAt: number | null; createdAt: number; updatedAt: number }[] }>;
  setNoteShareLimits(token: string, limits: { maxViews: number | null; expiresAt: number | null }): Promise<void>;
  getKeypair(): Promise<{ pubKey: string | null; wrappedPrivKey: string | null }>;
  setKeypair(pubKey: string, wrappedPrivKey: string): Promise<void>;
  getUserPubKey(username: string): Promise<{ userId: string; username: string; pubKey: string }>;
  createFolderShare(body: FolderShareCreate): Promise<{ shareId: string }>;
  addFolderShareMember(shareId: string, body: FolderShareGrant): Promise<{ ok: boolean; userId: string }>;
  listMyFolderShares(): Promise<{ shares: MyFolderShare[] }>;
  listFolderShareMembers(shareId: string): Promise<{ members: FolderShareMemberInfo[] }>;
  listIncomingFolderShares(): Promise<{ shares: IncomingFolderShare[] }>;
  acceptFolderShare(shareId: string): Promise<void>;
  revokeFolderShareMember(shareId: string, userId: string): Promise<void>;
  deleteFolderShare(shareId: string): Promise<void>;
  rotateFolderShare(
    shareId: string,
    body: { grants: FolderShareRotationGrant[]; nameBlob?: string; expectedEpoch: number },
  ): Promise<{ ok: boolean; keyEpoch: number }>;
}

export interface FolderShareCreate {
  shareId?: string;
  selfWrappedFolderKey: string;
  ownerPubKey: string;
  titleBlob?: string;
  nameBlob?: string;
  ownerPathBlob?: string;
}
export interface FolderShareGrant {
  username: string;
  wrappedFolderKey: string;
  granterPubKey: string;
}
export interface FolderShareMemberInfo {
  userId: string;
  username: string;
  role: string;
  status: string;
  pubKey: string | null;
}
export interface FolderShareRotationGrant {
  userId: string;
  wrappedFolderKey: string;
  granterPubKey: string;
}
export interface MyFolderShare {
  shareId: string;
  titleBlob: string | null;
  nameBlob: string | null;
  ownerPathBlob: string | null;
  createdAt: number;
  updatedAt: number;
  keyEpoch: number;
  rotationPending: boolean;
  role: string;
  wrappedFolderKey: string | null;
  granterPubKey: string | null;
  members: FolderShareMemberInfo[];
}
export interface IncomingFolderShare {
  shareId: string;
  ownerId: string;
  ownerUsername: string;
  role: string;
  status: string;
  wrappedFolderKey: string;
  granterPubKey: string;
  keyEpoch: number;
  nameBlob: string | null;
}
