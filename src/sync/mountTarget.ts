export type ListDir = (dir: string) => Promise<{ files: string[]; folders: string[] }>;

export async function treeHasFiles(list: ListDir, dir: string): Promise<boolean> {
  const l = await list(dir);
  if (l.files.length > 0) return true;
  for (const sub of l.folders) if (await treeHasFiles(list, sub)) return true;
  return false;
}
