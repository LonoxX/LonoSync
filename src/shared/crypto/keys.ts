import { ENC_SALT_BYTES, HKDF_INFO } from '../constants.js';
import type { Bytes } from '../encoding.js';
import { hkdf } from './aead.js';

export interface VaultKeys {
  pathKey: CryptoKey;
  contentKeyRaw: Bytes;
  contentHmacKey: CryptoKey;
  metaKey: CryptoKey;
}

export async function vaultKeysFromMaster(master: Bytes): Promise<VaultKeys> {
  const [pathRaw, contentRaw, metaRaw] = await Promise.all([
    hkdf(master, HKDF_INFO.path),
    hkdf(master, HKDF_INFO.content),
    hkdf(master, HKDF_INFO.meta),
  ]);
  const [pathKey, contentHmacKey, metaKey] = await Promise.all([
    crypto.subtle.importKey('raw', pathRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    crypto.subtle.importKey('raw', contentRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    crypto.subtle.importKey('raw', metaRaw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
  ]);
  return { pathKey, contentKeyRaw: contentRaw, contentHmacKey, metaKey };
}

export function randomSalt(bytes = ENC_SALT_BYTES): Bytes {
  return crypto.getRandomValues(new Uint8Array(bytes));
}

export function randomVaultKey(): Bytes {
  return crypto.getRandomValues(new Uint8Array(32));
}
