import { emptyTrust, mergeTrust, normalizeTrust, openTrust, sealTrust, type TrustMember, type TrustState } from '../shared/crypto/trustState';
import { fromBase64, toBase64, type Bytes } from '../shared/encoding';
import { errorText } from '../ui/format';
import { t } from '../i18n';


const te = new TextEncoder();
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;
const IDK_INFO = 'obsync:idk:v1';

async function idkKey(vaultKey: Bytes): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', vaultKey, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: te.encode(IDK_INFO) },
    base,
    256,
  );
  return crypto.subtle.importKey('raw', new Uint8Array(bits), { name: 'AES-GCM' }, false, ['decrypt']);
}

function b64urlToBytes(s: string): Bytes {
  return fromBase64(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
}

// Derive our public key locally to prevent server substitution.
export async function unwrapIdentity(wrappedPrivB64: string, vaultKey: Bytes): Promise<{ priv: CryptoKey; pubB64: string }> {
  const buf = fromBase64(wrappedPrivB64);
  const pkcs8 = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.subarray(0, 12) }, await idkKey(vaultKey), buf.subarray(12)),
  );
  const extractable = await crypto.subtle.importKey('pkcs8', pkcs8, ECDH, true, ['deriveBits']);
  const jwk = await crypto.subtle.exportKey('jwk', extractable);
  if (!jwk.x || !jwk.y) throw new Error('identity key without public point');
  const raw = new Uint8Array(65);
  raw[0] = 4;
  raw.set(b64urlToBytes(jwk.x), 1);
  raw.set(b64urlToBytes(jwk.y), 33);
  const priv = await crypto.subtle.importKey('pkcs8', pkcs8, ECDH, false, ['deriveBits']);
  pkcs8.fill(0);
  return { priv, pubB64: toBase64(raw) };
}

// Safety number algorithm and label must match the web client byte for byte.
export async function safetyNumber(pubA: string, pubB: string): Promise<string> {
  const [a, b] = [pubA, pubB].sort();
  const data = new Uint8Array([...te.encode('obsync:safety:v1\0'), ...fromBase64(a), ...fromBase64(b)]);
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  const groups: string[] = [];
  for (let i = 0; i < 6; i++) {
    let n = 0;
    for (let j = 0; j < 5; j++) n = n * 256 + h[i * 5 + j];
    groups.push(String(n % 100000).padStart(5, '0'));
  }
  return groups.join(' ');
}

export interface PinnedKey {
  pubKey: string;
  name: string;
  at: number;
}

export type PinCheck = 'new' | 'same' | 'changed';

export class KeyChangedError extends Error {
  constructor(
    readonly userId: string,
    readonly userName: string,
    readonly pubKey: string,
  ) {
    super(`key of ${userName} changed`);
    this.name = 'KeyChangedError';
  }
}

export const idPin = (userId: string): string => `id:${userId}`;

export const isAccountId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export type ShareOwner = string;

function canon(v: unknown): string {
  if (!v || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(',')}}`;
}

export interface TrustRemote {
  get(): Promise<{ blob: string | null; rev: number }>;
  put(blob: string, rev: number): Promise<number | null>;
}

export class KeyPins {
  private st: TrustState = emptyTrust();
  private loaded = false;
  private remote?: { api: TrustRemote; metaKey: CryptoKey; rev: number };
  private pushing: Promise<void> = Promise.resolve();
  private dirty = false;

  constructor(
    private load: () => Promise<string | undefined>,
    private save: (raw: string) => Promise<void>,
    private log: (s: string) => void = () => {},
  ) {}

  private get pins(): Record<string, PinnedKey> {
    return this.st.keys;
  }

  private async ensure(): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = await this.load();
      if (raw) this.st = normalizeTrust(JSON.parse(raw));
    } catch {
      this.st = emptyTrust();
    }
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    await this.save(JSON.stringify(this.st));
    if (this.remote) {
      this.dirty = true;
      this.pushing = this.pushing.then(() => this.push()).catch((e) => this.log(t('log.trustSyncFailed', { error: errorText(e) })));
    }
  }

  flush(): Promise<void> {
    return this.pushing;
  }

  async attachRemote(api: TrustRemote, metaKey: CryptoKey): Promise<void> {
    await this.ensure();
    const cur = await api.get();
    const theirs = cur.blob ? await openTrust(cur.blob, metaKey) : null;
    if (theirs) {
      this.st = mergeTrust(this.st, theirs);
      await this.save(JSON.stringify(this.st));
    }
    this.remote = { api, metaKey, rev: cur.rev };
    this.dirty = !theirs || canon(mergeTrust(theirs, this.st)) !== canon(theirs);
    this.pushing = this.pushing.then(() => this.push()).catch((e) => this.log(t('log.trustSyncFailed', { error: errorText(e) })));
    await this.pushing;
  }

  async pull(): Promise<void> {
    const r = this.remote;
    if (!r) return;
    await this.pushing;
    const cur = await r.api.get();
    if (!cur.blob || cur.rev === r.rev) return;
    const theirs = await openTrust(cur.blob, r.metaKey);
    this.st = mergeTrust(this.st, theirs);
    r.rev = cur.rev;
    await this.save(JSON.stringify(this.st));
    if (canon(mergeTrust(theirs, this.st)) === canon(theirs)) return;
    this.dirty = true;
    this.pushing = this.pushing.then(() => this.push()).catch((e) => this.log(t('log.trustSyncFailed', { error: errorText(e) })));
  }

  private async push(): Promise<void> {
    const r = this.remote;
    if (!r || !this.dirty) return;
    for (let i = 0; i < 4; i++) {
      this.dirty = false;
      let rev: number | null;
      try {
        rev = await r.api.put(await sealTrust(this.st, r.metaKey), r.rev);
      } catch (e) {
        this.dirty = true;
        throw e;
      }
      if (rev !== null) {
        r.rev = rev;
        if (!this.dirty) return;
        continue;
      }
      const cur = await r.api.get();
      r.rev = cur.rev;
      if (cur.blob) this.st = mergeTrust(this.st, await openTrust(cur.blob, r.metaKey));
      await this.save(JSON.stringify(this.st));
      this.dirty = true;
    }
  }

  async get(userId: string): Promise<PinnedKey | undefined> {
    await this.ensure();
    return this.pins[userId];
  }

  // Check pin ID and case-folded name to catch forged IDs.
  async check(pinId: string, pubKey: string, name?: string): Promise<PinCheck> {
    await this.ensure();
    const p = this.pins[pinId];
    if (p && p.pubKey !== pubKey) return 'changed';
    if (name && Object.values(this.pins).some((q) => q.name && sameName(q.name, name) && q.pubKey !== pubKey)) return 'changed';
    return p ? 'same' : 'new';
  }

  async confirm(pinId: string, name: string, pubKey: string): Promise<void> {
    await this.ensure();
    for (const [k, q] of Object.entries(this.pins)) {
      if (k !== pinId && q.name && sameName(q.name, name) && q.pubKey !== pubKey) q.name = '';
    }
    this.pins[pinId] = { pubKey, name, at: Date.now() };
    await this.persist();
  }

  async require(pinId: string, name: string, pubKey: string): Promise<void> {
    const c = await this.check(pinId, pubKey, name);
    if (c === 'changed') throw new KeyChangedError(pinId, name, pubKey);
    if (c === 'same') return;
    await this.confirm(pinId, name, pubKey);
  }

  async shareOwner(shareId: string): Promise<ShareOwner | undefined> {
    await this.ensure();
    return this.st.shares[shareId];
  }

  async bindShare(shareId: string, owner: ShareOwner): Promise<void> {
    await this.ensure();
    if (this.st.shares[shareId] === owner) return;
    this.st.shares[shareId] = owner;
    await this.persist();
  }

  async expectedGranter(shareId: string, ownPub: string | undefined): Promise<string | undefined> {
    const owner = await this.shareOwner(shareId);
    if (!owner) return undefined;
    if (owner === 'self') return ownPub;
    return this.pins[owner]?.pubKey;
  }

  async members(shareId: string): Promise<Record<string, TrustMember> | undefined> {
    await this.ensure();
    return this.st.members[shareId];
  }

  async authorizeMembers(shareId: string, list: { userId: string; pubKey: string }[]): Promise<void> {
    await this.ensure();
    const m = (this.st.members[shareId] ??= {});
    const at = Date.now();
    for (const { userId, pubKey } of list) m[userId] = { pubKey, at };
    await this.persist();
  }

  async removeMember(shareId: string, userId: string): Promise<void> {
    await this.ensure();
    const m = (this.st.members[shareId] ??= {});
    m[userId] = { pubKey: m[userId]?.pubKey ?? '', at: Date.now(), removed: true };
    await this.persist();
  }

  async epoch(shareId: string): Promise<number | undefined> {
    await this.ensure();
    return this.st.epochs[shareId];
  }

  async noteEpoch(shareId: string, epoch: number): Promise<void> {
    await this.ensure();
    if ((this.st.epochs[shareId] ?? -1) >= epoch) return;
    this.st.epochs[shareId] = epoch;
    await this.persist();
  }
}
