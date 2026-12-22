export type Op = 'create' | 'modify' | 'delete' | 'rename';

export interface CAuth {
  t: 'auth';
  jwt: string;
  deviceId: string;
  deviceLabel?: string;
  hostname?: string;
  platform?: string;
}

export interface CSyncCheck {
  t: 'sync-check';
  lastSeq: number;
}

interface CFileChangeCommon {
  t: 'file-change';
  metaBlob: string | null;
  chunkIds: string[];
  size: number;
  mtimeHint?: number;
  baseRev: number;
}

export interface CFileChangeWrite extends CFileChangeCommon {
  op: 'create' | 'modify' | 'delete';
  pathId: string;
}

export interface CFileChangeRename extends CFileChangeCommon {
  op: 'rename';
  oldPathId: string;
  newPathId: string;
}

export type CFileChange = CFileChangeWrite | CFileChangeRename;

export interface CAck {
  t: 'ack';
  seq: number;
}

export interface CPing {
  t: 'ping';
}

export type ClientMessage = CAuth | CSyncCheck | CFileChange | CAck | CPing;

export interface SAuthOk {
  t: 'auth-ok';
  userId: string;
  serverSeq: number;
}

export interface SAuthFail {
  t: 'auth-fail';
  reason: string;
}

export interface ChangeItem {
  seq: number;
  op: Op;
  pathId?: string;
  oldPathId?: string;
  newPathId?: string;
  rev: number;
  metaBlob: string | null;
  chunkIds: string[];
  size: number;
  deviceId: string;
  authorId?: string | null;
}

export interface SChange extends ChangeItem {
  t: 'change';
}

export interface SSyncBatch {
  t: 'sync-batch';
  fromSeq: number;
  toSeq: number;
  changes: ChangeItem[];
  done: boolean;
}

export interface SCommitted {
  t: 'committed';
  pathId: string;
  rev: number;
  seq: number;
}

export interface SConflict {
  t: 'conflict';
  pathId: string;
  currentRev: number;
  metaBlob: string | null;
  chunkIds: string[];
  size: number;
}

export interface SError {
  t: 'error';
  /** quota-exceeded, too-many-files, meta-too-large, missing-chunks, bad-op, unauthorized, internal or a newer code */
  code: string;
  pathId?: string;
  missing?: string[];
  message?: string;
}

export interface SPong {
  t: 'pong';
}

export interface SWipe {
  t: 'wipe';
  mode: 'logout' | 'data';
}

export type ServerMessage =
  | SAuthOk
  | SAuthFail
  | SChange
  | SSyncBatch
  | SCommitted
  | SConflict
  | SError
  | SPong
  | SWipe;

export interface LoginResponse {
  jwt: string;
  userId: string;
}

export interface RegisterResponse {
  jwt: string;
  userId: string;
}

export interface UsageDevice {
  label: string | null;
  lastSeenAt: number | null;
  createdAt: number;
}

export interface UsageResponse {
  username: string;
  createdAt: number;
  usedBytes: number;
  metaBytes?: number;
  quotaGraceBytes?: number;
  quotaGraceUntil?: number | null;
  quotaBytes: number;
  fileCount: number;
  deviceCount: number;
  chunkCount: number;
  devices: UsageDevice[];
}

export interface DeviceInfo {
  id: string;
  label: string | null;
  hostname: string | null;
  platform: string | null;
  lastIp: string | null;
  lastSeenAt: number | null;
  createdAt: number;
  lastSeq: number;
  online: boolean;
  synced: boolean;
  pendingAction: 'logout' | 'data' | null;
}

export interface DevicesResponse {
  devices: DeviceInfo[];
}

export interface DeletedFile {
  pathId: string;
  deletedAt: number;
  metaBlob: string | null;
  chunkIds: string[];
  size: number;
}

export interface DeletedListResponse {
  files: DeletedFile[];
}

export interface RestoreRequest {
  pathIds: string[];
}

export interface FileVersion {
  rev: number;
  size: number;
  metaBlob: string | null;
  chunkIds: string[];
  deviceId: string | null;
  authorId?: string | null;
  createdAt: number;
}

export interface VersionListResponse {
  versions: FileVersion[];
}

export interface RestoreVersionRequest {
  pathId: string;
  rev: number;
}

export interface VaultInfoResponse {
  encSalt: string | null;
  encCheck: string | null;
  wrappedKey: string | null;
}

export interface RegisterVaultRequest {
  encSalt: string;
  encCheck: string;
  wrappedKey: string;
}
