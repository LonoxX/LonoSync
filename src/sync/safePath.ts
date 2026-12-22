function hasControlChar(path: string): boolean {
  for (let i = 0; i < path.length; i++) if (path.charCodeAt(i) < 0x20) return true;
  return false;
}

// Reject backslashes, traversal and controls before normalizePath rewrites them.
export function unsafeSyncPath(path: string): boolean {
  if (typeof path !== 'string' || path.length === 0) return true;
  if (path.includes('\\') || hasControlChar(path)) return true;
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return true;
  return path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}
