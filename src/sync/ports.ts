import type { Bytes } from '../shared/encoding';

export interface VaultStorage {
  read(path: string): Promise<Bytes>;
  write(path: string, bytes: Bytes): Promise<void>;
  remove(path: string): Promise<void>;
  trashLocal?(path: string): Promise<boolean>;
  trash?(path: string): Promise<boolean>;
  exists(path: string): Promise<boolean>;
  removeEmptyDirs?(dir: string): Promise<void>;
  list(): Promise<string[]>;
  stat(path: string): Promise<{ mtime: number; size: number } | null>;
  listWithStat?(): Promise<{ path: string; mtime: number; size: number }[]>;
}

export interface LastAuthor {
  userId?: string | null;
  deviceId?: string;
  at: number;
  lines?: [number, number][];
}

export interface LocalEntry {
  pathId: string;
  path: string;
  rev: number;
  chunkHashes: string[];
  contentHash: string;
  mtime: number;
  size: number;
  lastAuthor?: LastAuthor;
}

export interface Snapshot {
  lastSeq: number;
  entries: LocalEntry[];
}

export interface LocalStore {
  readonly heldFiles?: Map<string, string>;
  saveHeldFiles?(): Promise<void>;
  getEntry(pathId: string): LocalEntry | undefined;
  entryByPath(path: string): LocalEntry | undefined;
  entries(): LocalEntry[];
  setEntry(e: LocalEntry): Promise<void>;
  deleteEntry(pathId: string): Promise<void>;
  getLastSeq(): number;
  setLastSeq(seq: number): Promise<void>;
}
