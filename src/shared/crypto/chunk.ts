import { HKDF_INFO } from '../constants.js';
import { toHex, fromHex, type Bytes } from '../encoding.js';
import { hkdf } from './aead.js';

// Deterministic IVs rely on deriving a distinct key per plaintext hash.
const hkdfFromPh = (ph: Bytes, saltRaw: Bytes, info: string, len: number): Promise<Bytes> => hkdf(ph, info, len, saltRaw);

export interface EncryptedChunk {
  ph: string; // hex SHA-256(plaintext) - secret, stored only in encrypted meta
  chunkId: string;
  ciphertext: Bytes; // iv(12) || gcm ciphertext+tag
}

export async function encryptChunk(
  plaintext: Bytes,
  contentKeyRaw: Bytes,
  contentHmacKey: CryptoKey,
): Promise<EncryptedChunk> {
  const ph = new Uint8Array(await crypto.subtle.digest('SHA-256', plaintext));
  const [keyRaw, iv] = await Promise.all([
    hkdfFromPh(ph, contentKeyRaw, HKDF_INFO.chunkKey, 32),
    hkdfFromPh(ph, contentKeyRaw, HKDF_INFO.chunkIv, 12),
  ]);
  const key = await crypto.subtle.importKey('raw', keyRaw, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));

  const ciphertext = new Uint8Array(12 + ct.byteLength);
  ciphertext.set(iv, 0);
  ciphertext.set(ct, 12);

  const chunkId = new Uint8Array(await crypto.subtle.sign('HMAC', contentHmacKey, ph));
  return { ph: toHex(ph), chunkId: toHex(chunkId), ciphertext };
}

export async function decryptChunk(
  ciphertext: Bytes,
  phHex: string,
  contentKeyRaw: Bytes,
): Promise<Bytes> {
  const ph = fromHex(phHex);
  const keyRaw = await hkdfFromPh(ph, contentKeyRaw, HKDF_INFO.chunkKey, 32);
  const key = await crypto.subtle.importKey('raw', keyRaw, 'AES-GCM', false, ['decrypt']);
  const pt = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ciphertext.subarray(0, 12) }, key, ciphertext.subarray(12)),
  );
  const actual = new Uint8Array(await crypto.subtle.digest('SHA-256', pt));
  if (actual.length !== ph.length || actual.some((v, i) => v !== ph[i])) {
    throw new Error('chunk content does not match its hash');
  }
  return pt;
}

export async function chunkIdFromPh(phHex: string, contentHmacKey: CryptoKey): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', contentHmacKey, fromHex(phHex)));
  return toHex(sig);
}
