import { argon2id } from 'hash-wasm';
import { ARGON2, HKDF_INFO, ENC_CHECK_PLAINTEXT } from '../shared/constants';
import { toBase64, fromBase64, type Bytes } from '../shared/encoding';

export { vaultKeysFromMaster, randomSalt, randomVaultKey, type VaultKeys } from '../shared/crypto/keys';
import { vaultKeysFromMaster as sharedVaultKeysFromMaster, type VaultKeys as SharedVaultKeys } from '../shared/crypto/keys';

const te = new TextEncoder();
const td = new TextDecoder();

export async function deriveMaster(passphrase: string, salt: Bytes): Promise<Bytes> {
  return (await argon2id({
    password: passphrase,
    salt,
    iterations: ARGON2.iterations,
    parallelism: ARGON2.parallelism,
    memorySize: ARGON2.memorySizeKiB,
    hashLength: ARGON2.hashLength,
    outputType: 'binary',
  })) as Bytes;
}

async function hkdf(master: Bytes, info: string, len = 32): Promise<Bytes> {
  const base = await crypto.subtle.importKey('raw', master, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: te.encode(info) },
    base,
    len * 8,
  );
  return new Uint8Array(bits);
}

export async function deriveVaultKeys(passphrase: string, salt: Bytes): Promise<SharedVaultKeys> {
  return sharedVaultKeysFromMaster(await deriveMaster(passphrase, salt));
}

export async function deriveWrappingKey(password: string, salt: Bytes): Promise<CryptoKey> {
  return wrappingKeyFromMaster(await deriveMaster(password, salt));
}

export async function wrappingKeyFromMaster(master: Bytes): Promise<CryptoKey> {
  const raw = await hkdf(master, HKDF_INFO.wrap);
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

// The login HKDF label must match the web client byte for byte.
export const AUTH_INFO = 'obsync:auth:v1';

export async function authKeyFromMaster(master: Bytes): Promise<string> {
  return toBase64(await hkdf(master, AUTH_INFO));
}

export async function wrapVaultKey(vaultKey: Bytes, wrappingKey: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrappingKey, vaultKey));
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv, 0);
  out.set(ct, 12);
  return toBase64(out);
}

export async function unwrapVaultKey(wrappedB64: string, wrappingKey: CryptoKey): Promise<Bytes> {
  const buf = fromBase64(wrappedB64);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.subarray(0, 12) }, wrappingKey, buf.subarray(12));
  return new Uint8Array(pt);
}

export async function makeEncCheck(metaKey: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, metaKey, te.encode(ENC_CHECK_PLAINTEXT)),
  );
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv, 0);
  out.set(ct, 12);
  return toBase64(out);
}

export async function verifyEncCheck(encCheckB64: string, metaKey: CryptoKey): Promise<boolean> {
  try {
    const buf = fromBase64(encCheckB64);
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: buf.subarray(0, 12) },
      metaKey,
      buf.subarray(12),
    );
    return td.decode(pt) === ENC_CHECK_PLAINTEXT;
  } catch {
    return false;
  }
}
