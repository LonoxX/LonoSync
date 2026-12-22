export type ConfigPathKind =
  | 'config'
  | 'foreign'
  | 'none';

function under(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

export function configPathKind(path: string, configDir: string): ConfigPathKind {
  if (under(path, configDir)) return 'config';
  // Other top-level dot files and folders may belong to another config folder, so they never sync.
  if (path.startsWith('.')) return 'foreign';
  return 'none';
}

export type ConfigCategory = 'themes' | 'communityPlugins' | 'corePlugins' | 'hotkeys' | 'appearance' | 'core';

export function configCategory(rel: string, selfId: string): ConfigCategory | null {
  const lower = rel.toLowerCase();
  if (under(lower, `plugins/${selfId.toLowerCase()}`)) return null;
  if (lower === 'workspace.json' || lower === 'workspace-mobile.json' || lower === 'workspace') return null;
  if (under(rel, 'themes') || under(rel, 'snippets')) return 'themes';
  if (under(rel, 'plugins') || rel === 'community-plugins.json') return 'communityPlugins';
  if (rel === 'core-plugins.json' || rel === 'core-plugins-migration.json') return 'corePlugins';
  if (rel === 'hotkeys.json') return 'hotkeys';
  if (rel === 'appearance.json') return 'appearance';
  if (rel === 'app.json') return 'core';
  return null;
}
