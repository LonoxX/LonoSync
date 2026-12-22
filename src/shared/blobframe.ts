import type { Bytes } from './encoding.js';

export const FRAME_NOT_FOUND = 0xffffffff;
// Sentinels have no payload. Refetch FRAME_OMITTED items individually after budget exhaustion.
export const FRAME_OMITTED = 0xfffffffe;
const FRAME_MAX_LEN = 0xfffffffd;

export function decodeChunkFrames(body: Bytes, expected: number): (Bytes | null)[] {
  const out: (Bytes | null)[] = [];
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let off = 0;
  for (let i = 0; i < expected; i++) {
    if (off + 4 > body.length) throw new Error(`bulk frame truncated at #${i} (header)`);
    const len = view.getUint32(off, false);
    off += 4;
    if (len === FRAME_NOT_FOUND || len === FRAME_OMITTED) {
      out.push(null);
      continue;
    }
    if (len > FRAME_MAX_LEN || off + len > body.length) throw new Error(`bulk frame truncated at #${i} (body)`);
    out.push(body.subarray(off, off + len));
    off += len;
  }
  return out;
}
