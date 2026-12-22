import { unsafeSyncPath } from './safePath';
import { getLinkpath, normalizePath, TFile, type App } from 'obsidian';
import { findShareMedia, shareMediaMime, SHARE_MEDIA_MAX_FILE, type ShareMediaFile } from './shareMedia';
import { t } from '../i18n';
import { UserError } from '../ui/format';

export interface CanvasShareNote {
  key: string;
  path: string;
  aliases?: string[];
  title: string;
  markdown: string;
  files: ShareMediaFile[];
}

export interface CanvasShareContent {
  files: ShareMediaFile[];
  notes: CanvasShareNote[];
  skipped: string[];
}

const TEXT_EMBED = /!\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]|!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/g;
const NOT_MEDIA = new Set(['md', 'canvas', 'base']);

interface RawNode {
  type?: unknown;
  file?: unknown;
  text?: unknown;
  background?: unknown;
}

export function canvasNodes(source: string): RawNode[] {
  let raw: unknown;
  try {
    raw = JSON.parse(source || '{}');
  } catch {
    throw new UserError(t('error.canvasInvalidJson'));
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new UserError(t('error.canvasUnknownFormat'));
  const nodes = (raw as { nodes?: unknown }).nodes;
  if (nodes === undefined) return [];
  if (!Array.isArray(nodes)) throw new UserError(t('error.canvasUnknownFormat'));
  return nodes.filter((n): n is RawNode => !!n && typeof n === 'object');
}

export function textCardEmbeds(text: string): string[] {
  const links: string[] = [];
  for (const m of text.matchAll(TEXT_EMBED)) {
    const link = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (link && !/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(link)) links.push(link);
  }
  return links;
}

export async function findCanvasShareContent(app: App, canvasFile: TFile, source: string): Promise<CanvasShareContent> {
  const nodes = canvasNodes(source);
  const files = new Map<string, ShareMediaFile>();
  const notes = new Map<string, CanvasShareNote>();
  const skipped = new Set<string>();

  const resolve = (link: string): TFile | null => {
    let target = link;
    try {
      target = decodeURIComponent(link);
    } catch {
      /* literal percent sign */
    }
    const direct = app.vault.getAbstractFileByPath(normalizePath(target));
    const file = direct instanceof TFile ? direct : app.metadataCache.getFirstLinkpathDest(getLinkpath(target), canvasFile.path);
    return file && !privatePath(file.path) ? file : null;
  };
  const addMedia = (key: string, file: TFile) => {
    if (files.has(key)) return;
    const mime = shareMediaMime(file.extension);
    if (!mime || file.stat.size > SHARE_MEDIA_MAX_FILE) {
      skipped.add(file.name);
      return;
    }
    files.set(key, { link: key, file, mime });
  };

  for (const node of nodes) {
    if (node.type === 'file' && typeof node.file === 'string') {
      const file = resolve(node.file);
      if (!file) {
        skipped.add(node.file.split('/').pop() ?? node.file);
        continue;
      }
      const ext = file.extension.toLowerCase();
      if (ext === 'md') {
        if (notes.has(node.file)) continue;
        const markdown = await app.vault.cachedRead(file);
        const media = findShareMedia(app, file, markdown);
        media.skipped.forEach((s) => skipped.add(s));
        notes.set(node.file, { key: node.file, path: file.path, title: file.basename, markdown, files: media.files });
      } else if (!NOT_MEDIA.has(ext)) {
        addMedia(node.file, file);
      }
    } else if (node.type === 'group' && typeof node.background === 'string' && node.background) {
      const file = resolve(node.background);
      if (file) addMedia(node.background, file);
    } else if (node.type === 'text' && typeof node.text === 'string') {
      for (const link of textCardEmbeds(node.text)) {
        const file = resolve(link);
        if (file && !NOT_MEDIA.has(file.extension.toLowerCase())) addMedia(link, file);
      }
    }
  }
  return { files: [...files.values()], notes: [...notes.values()], skipped: [...skipped] };
}

function privatePath(path: string) {
  return unsafeSyncPath(path) || path.split('/').some(segment => segment.startsWith('.'));
}

export async function embeddedNotes(app: App, source: TFile, skipped: string[] = []): Promise<CanvasShareNote[]> {
  const notes = new Map<string, CanvasShareNote>();
  let remaining = 500000;
  for (const { link } of app.metadataCache.getFileCache(source)?.embeds ?? []) {
    const key = getLinkpath(link).trim();
    if (!key) continue;
    const dest = app.metadataCache.getFirstLinkpathDest(key, source.path);
    if (!dest || dest.path === source.path || dest.extension.toLowerCase() !== 'md') continue;
    const previous = notes.get(dest.path);
    if (previous) {
      if (key !== previous.key && !previous.aliases?.includes(key)) (previous.aliases ??= []).push(key);
      continue;
    }
    if (privatePath(dest.path) || notes.size >= 32 || dest.stat.size > remaining * 3) {
      skipped.push(dest.name);
      continue;
    }
    const markdown = await app.vault.cachedRead(dest);
    if (markdown.length > remaining) { skipped.push(dest.name); continue; }
    remaining -= markdown.length;
    const media = findShareMedia(app, dest, markdown);
    skipped.push(...media.skipped);
    notes.set(dest.path, { key, title: dest.basename, path: dest.path, markdown, files: media.files });
  }
  return [...notes.values()];
}
