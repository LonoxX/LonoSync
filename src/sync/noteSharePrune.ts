// Only shares known before the request may be dropped;
// one created meanwhile is not in the response yet.
export function goneNoteShares(local: Record<string, { token: string }>, knownBefore: ReadonlySet<string>, onServer: unknown): string[] {
  if (!Array.isArray(onServer)) return [];
  const alive = new Set(onServer.map((s) => (s as { token?: unknown } | null)?.token).filter((tok): tok is string => typeof tok === 'string'));
  return Object.keys(local).filter((path) => knownBefore.has(local[path].token) && !alive.has(local[path].token));
}
