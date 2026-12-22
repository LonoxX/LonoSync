export function markdownParts(source: string): string[] {
  const parts: string[] = [];
  let start = 0;
  const literal = (a: number, b: number) => {
    parts.push(source.slice(start, a), source.slice(a, b));
    start = b;
  };
  let fence: { at: number; depth: number; run: string } | undefined;
  for (const match of source.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const line = match[0];
    const pos = match.index;
    const prefix = /^(?: {0,3}>[ ]?)*/.exec(line)![0];
    const depth = prefix.split('>').length - 1;
    if (fence && depth < fence.depth) {
      literal(fence.at, pos);
      fence = undefined;
    }
    const run = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(line.slice(prefix.length));
    if (fence) {
      if (depth === fence.depth && run && run[1].startsWith(fence.run) && !run[2].trim()) {
        literal(fence.at, pos + line.length);
        fence = undefined;
      }
      continue;
    }
    if (run && (run[1][0] === '~' || !run[2].includes('`'))) {
      fence = { at: pos, depth, run: run[1] };
      continue;
    }
    const ticks = Array.from(line.matchAll(/`+/g));
    const last = new Map<number, number>();
    const next = new Map<number, number>();
    for (let i = ticks.length - 1; i >= 0; i--) {
      const n = ticks[i][0].length;
      if (last.has(n)) next.set(i, last.get(n)!);
      last.set(n, i);
    }
    for (let i = 0; i < ticks.length; i++) {
      const j = next.get(i);
      if (j === undefined) continue;
      literal(pos + ticks[i].index, pos + ticks[j].index + ticks[j][0].length);
      i = j;
    }
  }
  if (fence) literal(fence.at, source.length);
  parts.push(source.slice(start));
  return parts;
}
