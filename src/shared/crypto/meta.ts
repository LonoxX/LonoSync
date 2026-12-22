import { seal, open } from './aead.js';

const te = new TextEncoder();
const td = new TextDecoder();

export interface FileMeta {
  path: string;
  mtime: number;
  size: number;
  ctype: number;
  chunkHashes: string[];
}

export function encryptMeta(meta: FileMeta, metaKey: CryptoKey): Promise<string> {
  return encryptJson(meta, metaKey);
}

export function decryptMeta(blobB64: string, metaKey: CryptoKey): Promise<FileMeta> {
  return decryptJson<FileMeta>(blobB64, metaKey);
}

export function encryptJson(obj: unknown, key: CryptoKey): Promise<string> {
  return seal(key, te.encode(JSON.stringify(obj)));
}

export async function decryptJson<T>(blobB64: string, key: CryptoKey): Promise<T> {
  return JSON.parse(td.decode(await open(key, blobB64))) as T;
}

export function sealJson(obj: unknown, key: CryptoKey, aad: string): Promise<string> {
  return seal(key, te.encode(JSON.stringify(obj)), te.encode(aad));
}

export async function openJson<T>(blobB64: string, key: CryptoKey, aad: string): Promise<T> {
  return JSON.parse(td.decode(await open(key, blobB64, te.encode(aad)))) as T;
}

const OWNER_PATH_PREFIX = 'p2.';
const ownerPathAad = (shareId: string): string => {
  if (!shareId || shareId.includes('\0')) throw new Error('invalid share id');
  return `obsync:owner-path:v2\0${shareId}`;
};

export async function sealOwnerPath(path: string, shareId: string, metaKey: CryptoKey): Promise<string> {
  return OWNER_PATH_PREFIX + (await sealJson({ shareId, path }, metaKey, ownerPathAad(shareId)));
}

export async function openOwnerPath(blob: string, shareId: string, metaKey: CryptoKey): Promise<string> {
  if (!blob.startsWith(OWNER_PATH_PREFIX)) throw new Error('owner path blob in old format');
  const d = await openJson<{ shareId?: unknown; path?: unknown }>(blob.slice(OWNER_PATH_PREFIX.length), metaKey, ownerPathAad(shareId));
  if (d.shareId !== shareId || typeof d.path !== 'string') throw new Error('owner path blob of another share');
  return d.path;
}
