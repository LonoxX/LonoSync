// Changing KDF parameters or labels breaks access to existing vaults.

// Mobile requests cap chunks at 4 MiB.
export const CDC = {
  min: 256 * 1024,
  avg: 1024 * 1024,
  max: 4 * 1024 * 1024,
} as const;

export const ARGON2 = {
  iterations: 3,
  parallelism: 1,
  memorySizeKiB: 64 * 1024,
  hashLength: 32,
} as const;

export const HKDF_INFO = {
  path: 'obsync:path:v1',
  content: 'obsync:content:v1',
  meta: 'obsync:meta:v1',
  chunkKey: 'obsync:chunkkey:v1',
  chunkIv: 'obsync:chunkiv:v1',
  wrap: 'obsync:wrap:v1',
} as const;

export const ENC_CHECK_PLAINTEXT = 'obsync-keycheck-v1';

export const ENC_SALT_BYTES = 16;

export const CTYPE = { text: 0, binary: 1 } as const;
