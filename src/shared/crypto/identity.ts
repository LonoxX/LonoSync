import { toBase64, fromBase64, type Bytes } from '../encoding.js';
import { hkdf, seal, open } from './aead.js';

const IDK_INFO = 'obsync:idk:v1';
const GRANT_INFO = 'obsync:grant:v2';
const GRANT = /^g2\.(0|[1-9]\d{0,14})\.([A-Za-z0-9+/=]+)$/;
const FOLDER_KEY_LEN = 32;

const te = new TextEncoder();
// Existing identities and WebCrypto compatibility require P-256.
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;

async function idkKey(vaultKey: Bytes): Promise<CryptoKey> {
  const raw = await hkdf(vaultKey, IDK_INFO);
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export interface IdentityKeypair {
  pubKeyB64: string;
  wrappedPrivB64: string;
}

export async function generateIdentity(vaultKey: Bytes): Promise<IdentityKeypair> {
  const kp = (await crypto.subtle.generateKey(ECDH, true, ['deriveBits'])) as CryptoKeyPair;
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const privPkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey));
  return { pubKeyB64: toBase64(pubRaw), wrappedPrivB64: await seal(await idkKey(vaultKey), privPkcs8) };
}

export async function unwrapPrivateKey(wrappedPrivB64: string, vaultKey: Bytes): Promise<CryptoKey> {
  const pkcs8 = await open(await idkKey(vaultKey), wrappedPrivB64);
  return crypto.subtle.importKey('pkcs8', pkcs8, ECDH, false, ['deriveBits']);
}

export interface GrantContext {
  shareId: string;
  granterPub: string;
  recipientPub: string;
}

export interface OpenedGrant {
  key: Bytes;
  epoch: number;
}

// The label binds share, epoch and both parties in HKDF info and AAD.
function grantLabel(ctx: GrantContext, epoch: number): Bytes {
  for (const v of [ctx.shareId, ctx.granterPub, ctx.recipientPub]) {
    if (!v || v.includes('\0')) throw new Error('invalid grant context');
  }
  return te.encode([GRANT_INFO, ctx.shareId, String(epoch), ctx.granterPub, ctx.recipientPub].join('\0'));
}

async function grantKey(ownPriv: CryptoKey, otherPubB64: string, label: Bytes): Promise<CryptoKey> {
  const otherPub = await crypto.subtle.importKey('raw', fromBase64(otherPubB64), ECDH, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: otherPub }, ownPriv, 256));
  return crypto.subtle.importKey('raw', await hkdf(shared, label), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function validEpoch(epoch: number): boolean {
  return Number.isSafeInteger(epoch) && epoch >= 0;
}

function parseGrant(grant: string): { epoch: number; sealed: string } {
  const m = GRANT.exec(grant);
  if (!m) throw new Error('malformed grant');
  return { epoch: Number(m[1]), sealed: m[2] };
}

export function grantEpoch(grant: string): number {
  return parseGrant(grant).epoch;
}

// Wire format: g2.<epoch>.<base64(iv || ct)>.
export async function wrapFolderKeyV2(folderKey: Bytes, granterPriv: CryptoKey, ctx: GrantContext, epoch: number): Promise<string> {
  if (folderKey.length !== FOLDER_KEY_LEN) throw new Error('folder key must be 32 bytes');
  if (!validEpoch(epoch)) throw new Error('invalid epoch');
  const label = grantLabel(ctx, epoch);
  return `g2.${epoch}.${await seal(await grantKey(granterPriv, ctx.recipientPub, label), folderKey, label)}`;
}

// Callers enforce the epoch policy.
export async function openFolderGrant(grant: string, recipientPriv: CryptoKey, ctx: GrantContext): Promise<OpenedGrant> {
  const { epoch, sealed } = parseGrant(grant);
  const label = grantLabel(ctx, epoch);
  const key = await open(await grantKey(recipientPriv, ctx.granterPub, label), sealed, label);
  if (key.length !== FOLDER_KEY_LEN) throw new Error('folder key must be 32 bytes');
  return { key, epoch };
}

export function randomShareId(): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(16))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
