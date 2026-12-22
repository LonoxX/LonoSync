// Changing normalization changes existing path IDs.
export function normalizePath(path: string): string {
  let p = path.normalize('NFC').replace(/\\/g, '/');
  p = p.replace(/^\/+/, '');
  return p;
}
