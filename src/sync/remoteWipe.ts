export async function trashTracked(paths: string[], confirm: (count: number) => Promise<boolean>,
  trash: (path: string) => Promise<boolean>): Promise<number | null> {
  const files = [...new Set(paths.filter(path => !path.includes('\\') &&
    path.split('/').every(part => part && part !== '.' && part !== '..')))];
  if (!await confirm(files.length)) return null;
  let moved = 0;
  for (const path of files) {
    try {
      if (await trash(path)) moved++;
    } catch { /* Leave unavailable files in place. */ }
  }
  return moved;
}

// Forget mounts and indexes so re-login cannot propagate local wipe deletions.
export async function forgetShares(
  mounts: Record<string, string>,
  deleteIndex: (shareId: string) => Promise<void>,
  saveMounts: (mounts: Record<string, string>) => Promise<void>,
): Promise<void> {
  for (const shareId of Object.keys(mounts)) await deleteIndex(shareId);
  await saveMounts({});
}
