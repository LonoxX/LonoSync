import { toBase64, fromBase64, type Bytes } from '../encoding.js';

const te = new TextEncoder();

export async function hkdf(ikm: Bytes, info: string | Bytes, len = 32, salt: Bytes = new Uint8Array(0)): Promise<Bytes> {
  const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: typeof info === 'string' ? te.encode(info) : info },
    base,
    len * 8,
  );
  return new Uint8Array(bits);
}

// Wire format: base64(iv(12) || AES-GCM ciphertext+tag).
export async function seal(key: CryptoKey, plaintext: Bytes, aad?: Bytes): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const params: AesGcmParams = aad ? { name: 'AES-GCM', iv, additionalData: aad } : { name: 'AES-GCM', iv };
  const ct = new Uint8Array(await crypto.subtle.encrypt(params, key, plaintext));
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv, 0);
  out.set(ct, 12);
  return toBase64(out);
}

export async function open(key: CryptoKey, b64: string, aad?: Bytes): Promise<Bytes> {
  const buf = fromBase64(b64);
  const iv = buf.subarray(0, 12);
  const params: AesGcmParams = aad ? { name: 'AES-GCM', iv, additionalData: aad } : { name: 'AES-GCM', iv };
  return new Uint8Array(await crypto.subtle.decrypt(params, key, buf.subarray(12)));
}
