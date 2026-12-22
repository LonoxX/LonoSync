// Keep obsync-* DB names across plugin renames to preserve device ID, index and share keys.
export function vaultStoreName(appId: string | undefined, vaultName: string): string {
  return `obsync-${appId || vaultName}`;
}

export function legacyShareStoreName(shareId: string): string {
  return `obsync-share-${shareId}`;
}

export function shareStoreName(shareId: string, deviceId: string): string {
  return `obsync-share-${deviceId}:${shareId}`;
}
