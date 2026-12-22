import { sealJson, openJson } from './meta.js';

export interface TrustPin {
  pubKey: string;
  name: string;
  at: number;
}

export interface TrustMember {
  pubKey: string;
  at: number;
  removed?: boolean;
}

export interface TrustState {
  v: 1;
  keys: Record<string, TrustPin>;
  shares: Record<string, string>;
  members: Record<string, Record<string, TrustMember>>;
  epochs: Record<string, number>;
}

const TRUST_AAD = 'obsync:trust:v1';

export function emptyTrust(): TrustState {
  return { v: 1, keys: {}, shares: {}, members: {}, epochs: {} };
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const isPin = (p: unknown): p is TrustPin => typeof obj(p).pubKey === 'string' && typeof obj(p).name === 'string' && typeof obj(p).at === 'number';
const isMember = (m: unknown): m is TrustMember => typeof obj(m).pubKey === 'string' && typeof obj(m).at === 'number';

export function normalizeTrust(raw: unknown): TrustState {
  const r = obj(raw);
  const t = emptyTrust();
  for (const [k, p] of Object.entries(obj(r.keys))) if (isPin(p)) t.keys[k] = { pubKey: p.pubKey, name: p.name, at: p.at };
  for (const [k, o] of Object.entries(obj(r.shares))) if (typeof o === 'string') t.shares[k] = o;
  for (const [s, ms] of Object.entries(obj(r.members))) {
    const out: Record<string, TrustMember> = {};
    for (const [u, m] of Object.entries(obj(ms))) if (isMember(m)) out[u] = m.removed ? { pubKey: m.pubKey, at: m.at, removed: true } : { pubKey: m.pubKey, at: m.at };
    t.members[s] = out;
  }
  for (const [s, e] of Object.entries(obj(r.epochs))) if (Number.isSafeInteger(e) && (e as number) >= 0) t.epochs[s] = e as number;
  return t;
}

// Epochs never decrease and removal wins ties.
export function mergeTrust(local: TrustState, remote: TrustState): TrustState {
  const out = normalizeTrust(local);
  for (const [k, p] of Object.entries(remote.keys)) {
    const q = out.keys[k];
    if (!q || (q.pubKey !== p.pubKey && p.at > q.at)) out.keys[k] = { ...p };
  }
  for (const [k, o] of Object.entries(remote.shares)) if (!(k in out.shares)) out.shares[k] = o;
  for (const [s, ms] of Object.entries(remote.members)) {
    const mine = (out.members[s] ??= {});
    for (const [u, m] of Object.entries(ms)) {
      const q = mine[u];
      if (!q || m.at > q.at || (m.at === q.at && m.removed && !q.removed)) mine[u] = { ...m };
    }
  }
  for (const [s, e] of Object.entries(remote.epochs)) out.epochs[s] = Math.max(out.epochs[s] ?? 0, e);
  return out;
}

export function sealTrust(state: TrustState, metaKey: CryptoKey): Promise<string> {
  return sealJson(state, metaKey, TRUST_AAD);
}

export async function openTrust(blob: string, metaKey: CryptoKey): Promise<TrustState> {
  return normalizeTrust(await openJson<unknown>(blob, metaKey, TRUST_AAD));
}
