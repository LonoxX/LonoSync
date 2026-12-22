import { toBase64, fromBase64, type Bytes } from '../shared/encoding';


const te = new TextEncoder();

export function randomShareKey(): Bytes {
  return crypto.getRandomValues(new Uint8Array(32));
}

export function base64ToUrl(b64: string): string {
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function urlToBase64(url: string): string {
  const b64 = url.replace(/-/g, '+').replace(/_/g, '/');
  return b64 + '='.repeat((4 - (b64.length % 4)) % 4);
}

export async function encryptShare(plaintext: Bytes, keyRaw: Bytes): Promise<string> {
  const key = await crypto.subtle.importKey('raw', keyRaw, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv, 0);
  out.set(ct, 12);
  return toBase64(out);
}

export function encodeSharePayload(obj: unknown): Bytes {
  return te.encode(JSON.stringify(obj));
}

export const shareKeyToBase64 = toBase64;
export const shareKeyFromBase64 = fromBase64;

// Server limit per part is 4 MiB of plaintext plus AES-GCM overhead.
export const SHARE_MEDIA_PART = 4 * 1024 * 1024;

const MEDIA_IV_LABEL = te.encode('obsync-share-media-iv-v1');

// Match web and server on deterministic HMAC IV and ciphertext SHA-256 ID.
export async function encryptShareMediaPart(plaintext: Bytes, keyRaw: Bytes): Promise<{ id: string; bytes: Bytes }> {
  const ivKeyRaw = new Uint8Array(await crypto.subtle.digest('SHA-256', concat(MEDIA_IV_LABEL, keyRaw)));
  const ivKey = await crypto.subtle.importKey('raw', ivKeyRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const iv = new Uint8Array(await crypto.subtle.sign('HMAC', ivKey, plaintext)).subarray(0, 12);
  const key = await crypto.subtle.importKey('raw', keyRaw, { name: 'AES-GCM' }, false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));
  const bytes = concat(iv, ct);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return { id: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join(''), bytes };
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}
