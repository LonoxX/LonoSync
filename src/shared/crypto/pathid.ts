import { normalizePath } from '../normalize.js';
import { toHex } from '../encoding.js';

const te = new TextEncoder();

export async function computePathId(path: string, pathKey: CryptoKey): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', pathKey, te.encode(normalizePath(path))));
  return toHex(sig);
}
