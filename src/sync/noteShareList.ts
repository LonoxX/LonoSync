import { fromBase64 } from '../shared/encoding';
import { base64ToUrl, urlToBase64 } from '../crypto/share';
import { shareState, type ShareLimits } from './shareLimits';

export interface ServerNoteShare extends ShareLimits {
  token: string;
  titleBlob: string | null;
  viewCount: number;
  createdAt: number;
}

export interface LocalNoteShare {
  token: string;
  key: string;
}

export interface NoteShareItem extends ShareLimits {
  token: string;
  title: string | null;
  path: string | null;
  linkKey: string | null;
  viewCount: number;
  createdAt: number;
  inVault: boolean;
  // This entry is the share stored locally for its path.
  current: boolean;
}

export function shareKeyFromUrl(key: unknown): string | null {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(key)) return null;
  try {
    const b64 = urlToBase64(key);
    return fromBase64(b64).byteLength === 32 ? b64 : null;
  } catch {
    return null;
  }
}

// Builds the list from the server response. Only active shares from other devices are adopted,
// whose note exists here and that were unknown before the request (otherwise a share that was
// just revoked would come back).
export async function buildNoteShareList(o: {
  shares: unknown;
  local: Record<string, LocalNoteShare>;
  knownBefore: ReadonlySet<string>;
  decrypt: (blob: string) => Promise<unknown>;
  inVault: (path: string) => boolean;
  now: number;
}): Promise<{ items: NoteShareItem[]; adopt: Record<string, LocalNoteShare & { sharedAt: number }> }> {
  const rows = Array.isArray(o.shares) ? (o.shares as ServerNoteShare[]).filter((s) => s && typeof s.token === 'string') : [];
  const byToken = new Map(Object.entries(o.local).map(([path, m]) => [m.token, { path, key: m.key }]));
  const adopt: Record<string, LocalNoteShare & { sharedAt: number }> = {};
  const items: NoteShareItem[] = [];
  for (const s of rows) {
    let meta: Record<string, unknown> = {};
    if (typeof s.titleBlob === 'string') {
      try {
        const dec = await o.decrypt(s.titleBlob);
        if (dec && typeof dec === 'object' && !Array.isArray(dec)) meta = dec as Record<string, unknown>;
      } catch {
        meta = {};
      }
    }
    const mine = byToken.get(s.token);
    const path = (typeof meta.path === 'string' && meta.path) || mine?.path || null;
    const keyB64 = shareKeyFromUrl(meta.key) ?? mine?.key ?? null;
    const limits = { maxViews: s.maxViews ?? null, expiresAt: s.expiresAt ?? null };
    const inVault = !!path && o.inVault(path);
    if (path && keyB64 && inVault && !o.local[path] && !o.knownBefore.has(s.token)
      && shareState({ ...limits, viewCount: s.viewCount }, o.now) === 'active'
      && (!adopt[path] || adopt[path].sharedAt < s.createdAt)) {
      adopt[path] = { token: s.token, key: keyB64, sharedAt: s.createdAt };
    }
    const title = (typeof meta.title === 'string' && meta.title) || (path ? (path.split('/').pop() ?? path) : null);
    items.push({
      token: s.token, title, path, linkKey: keyB64 ? base64ToUrl(keyB64) : null,
      viewCount: s.viewCount, createdAt: s.createdAt, inVault, current: false, ...limits,
    });
  }
  for (const it of items) it.current = !!it.path && (o.local[it.path] ?? adopt[it.path])?.token === it.token;
  items.sort((a, b) => b.createdAt - a.createdAt);
  return { items, adopt };
}
