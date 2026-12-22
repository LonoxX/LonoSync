import { CDC } from '../constants.js';

const GEAR: Uint32Array = (() => {
  const g = new Uint32Array(256);
  let x = 0x9e3779b9 >>> 0;
  for (let i = 0; i < 256; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    g[i] = x >>> 0;
  }
  return g;
})();

const AVG_BITS = Math.round(Math.log2(CDC.avg));
const mask = (bits: number): number => (bits <= 0 ? 0 : ((1 << bits) - 1) >>> 0);
const MASK_S = mask(AVG_BITS + 2);
const MASK_L = mask(AVG_BITS - 2);

export interface ChunkRange {
  start: number;
  end: number;
}

function nextCut(data: Uint8Array, start: number, n: number): number {
  if (n - start <= CDC.min) return n;
  const end = Math.min(start + CDC.max, n);
  const avgPoint = Math.min(start + CDC.avg, end);
  let hash = 0;
  let i = start + CDC.min;
  for (; i < avgPoint; i++) {
    hash = ((hash << 1) + GEAR[data[i]]) >>> 0;
    if ((hash & MASK_S) === 0) return i + 1;
  }
  for (; i < end; i++) {
    hash = ((hash << 1) + GEAR[data[i]]) >>> 0;
    if ((hash & MASK_L) === 0) return i + 1;
  }
  return end;
}

export function chunkRanges(data: Uint8Array): ChunkRange[] {
  const ranges: ChunkRange[] = [];
  let start = 0;
  const n = data.length;
  while (start < n) {
    const end = nextCut(data, start, n);
    ranges.push({ start, end });
    start = end;
  }
  return ranges;
}
