import { getLinkpath, type App, type TFile } from 'obsidian';
import { t } from '../i18n';
import type { Bytes } from '../shared/encoding';
import type { ApiClient } from '../transport/api';
import { encryptShareMediaPart, SHARE_MEDIA_PART } from '../crypto/share';
import { UserError } from '../ui/format';

export interface ShareMediaEntry {
  name: string;
  mime: string;
  size: number;
  parts: string[];
}

export type ShareMediaManifest = Record<string, ShareMediaEntry>;

export interface ShareMediaFile {
  link: string;
  file: TFile;
  mime: string;
}

export const SHARE_MEDIA_MAX_FILE = 100 * 1024 * 1024;

const SHAREABLE = ['md', 'excalidraw', 'canvas', 'pdf', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif'];
export function isShareable(file: TFile): boolean {
  return SHAREABLE.includes(file.extension.toLowerCase());
}

export function singleMediaMime(file: TFile) {
  const mime = shareMediaMime(file.extension);
  if (mime && file.stat.size > SHARE_MEDIA_MAX_FILE) throw new UserError(t('error.mediaTooLarge'));
  return mime;
}

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  flac: 'audio/flac',
  '3gp': 'audio/3gpp',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  pdf: 'application/pdf',
};

export function shareMediaMime(ext: string): string | undefined {
  const key = ext.toLowerCase();
  return Object.prototype.hasOwnProperty.call(MIME, key) ? MIME[key] : undefined;
}

export function findShareMedia(app: App, note: TFile, markdown = ''): { files: ShareMediaFile[]; skipped: string[] } {
  const files: ShareMediaFile[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  const links = (app.metadataCache.getFileCache(note)?.embeds ?? []).map(({ link }) => ({ link, key: link }));
  if (/^excalidraw-plugin:/m.test(markdown) || note.name?.toLowerCase().endsWith('.excalidraw.md')) {
    const section = /^#{1,2} Embedded Files[ \t]*\r?\n([\s\S]*?)(?=^#|^%%|$(?![\s\S]))/m.exec(markdown)?.[1] ?? '';
    for (const match of section.matchAll(/^([\w-]+):[ \t]*!?\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/gm)) {
      links.push({ link: match[2], key: 'drawing:' + match[1] });
    }
  }
  for (const embed of links) {
    if (seen.has(embed.key)) continue;
    seen.add(embed.key);
    const dest = app.metadataCache.getFirstLinkpathDest(getLinkpath(embed.link), note.path);
    if (!dest) continue;
    const ext = dest.extension.toLowerCase();
    if (ext === 'md' || ext === 'canvas' || ext === 'base') continue;
    const mime = shareMediaMime(ext);
    if (!mime || dest.stat.size > SHARE_MEDIA_MAX_FILE) {
      skipped.push(dest.name);
      continue;
    }
    files.push({ link: embed.key, file: dest, mime });
  }
  return { files, skipped };
}

async function encryptFile(app: App, file: TFile, keyRaw: Bytes): Promise<{ id: string; bytes: Bytes }[]> {
  const data = new Uint8Array(await app.vault.readBinary(file));
  const count = Math.max(1, Math.ceil(data.byteLength / SHARE_MEDIA_PART));
  const parts: { id: string; bytes: Bytes }[] = [];
  for (let i = 0; i < count; i++) {
    parts.push(await encryptShareMediaPart(data.subarray(i * SHARE_MEDIA_PART, (i + 1) * SHARE_MEDIA_PART), keyRaw));
  }
  return parts;
}

export async function buildShareMediaManifest(app: App, files: ShareMediaFile[], keyRaw: Bytes): Promise<ShareMediaManifest> {
  const manifest: ShareMediaManifest = {};
  const byPath = new Map<string, string[]>();
  for (const { link, file, mime } of files) {
    let parts = byPath.get(file.path);
    if (!parts) {
      parts = (await encryptFile(app, file, keyRaw)).map((p) => p.id);
      byPath.set(file.path, parts);
    }
    manifest[link] = { name: file.name, mime, size: file.stat.size, parts };
  }
  return manifest;
}

export function manifestPartIds(manifest: ShareMediaManifest): string[] {
  return [...new Set(Object.values(manifest).flatMap((m) => m.parts))];
}

export async function uploadShareMedia(
  app: App,
  api: ApiClient,
  token: string,
  files: ShareMediaFile[],
  keyRaw: Bytes,
  manifest: ShareMediaManifest,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  const unique = [...new Map(files.map((f) => [f.file.path, f])).values()];
  let done = 0;
  for (const f of unique) {
    const ids = manifest[f.link]?.parts ?? [];
    const missing = new Set(await api.missingNoteShareMedia(token, ids));
    if (missing.size > 0) {
      for (const part of await encryptFile(app, f.file, keyRaw)) {
        if (missing.has(part.id)) await api.putNoteShareMedia(token, part.id, part.bytes);
      }
    }
    onProgress?.(++done, unique.length);
  }
}
