import { t, type MessageKey } from '../i18n';
import { ApiError, AuthError, StorageLimitError } from '../transport/api';

export function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

// UserError text is written for people; everything else is translated or reported generically.
export class UserError extends Error {}

const SERVER_CODES: Record<string, MessageKey> = {
  'old-sign-in': 'error.oldSignIn',
  'username already taken': 'error.server.usernameTaken',
  'invalid or exhausted invite code': 'error.server.invite',
  'registration is disabled on this server': 'error.server.registrationDisabled',
  'username too short (min 3 chars)': 'error.server.usernameShort',
  'password too short (min 8 chars)': 'error.server.passwordShort',
  'invalid username (letters, digits, . _ - / 3-32 chars)': 'error.server.usernameInvalid',
  'invalid credentials': 'error.server.credentials',
  'user not found': 'error.server.userNotFound',
  'user has no published key': 'error.server.noKey',
  'member limit reached': 'error.server.memberLimit',
  'folder share limit reached': 'error.server.shareLimit',
  'not invited': 'error.server.notInvited',
  'share not found': 'error.server.shareNotFound',
  'storage busy': 'error.server.busy',
  'quota-exceeded': 'error.http.413',
  'storage limit reached': 'error.http.413',
  'unknown-scope': 'error.server.unknownScope',
  'missing-chunks': 'error.server.missingChunks',
  'too-many-files': 'error.server.tooManyFiles',
  'meta-too-large': 'error.server.metaTooLarge',
  'media part too large': 'error.server.mediaTooLarge',
  'already a member': 'error.server.alreadyMember',
  'unauthorized': 'error.auth',
  'share expired': 'error.server.shareExpired',
  'view limit reached': 'error.server.viewLimit',
  'invalid limits': 'error.server.invalidLimits',
};

export function serverCodeText(code: string): string | null {
  const key = SERVER_CODES[code];
  return key ? t(key) : null;
}

export function statusText(status: number): string {
  if (status === 401) return t('error.auth');
  const keys: Record<number, MessageKey> = { 403: 'error.http.403', 404: 'error.http.404', 409: 'error.http.409', 413: 'error.http.413', 429: 'error.http.429' };
  if (keys[status]) return t(keys[status]);
  if (status >= 500) return t('error.http.5xx');
  return t('error.http.other');
}

export function errorText(e: unknown): string {
  if (e instanceof UserError || e instanceof StorageLimitError || (e instanceof Error && e.name === 'RotationNeedsConfirmation')) return e.message;
  if (e instanceof AuthError) return t('error.auth');
  if (e instanceof ApiError) return (e.code && serverCodeText(e.code)) || statusText(e.status);
  if (e instanceof Error && e.name === 'KeyChangedError') return t('error.keyChanged', { name: (e as Error & { userName: string }).userName });
  const msg = e instanceof Error ? e.message : String(e);
  const code = serverCodeText(msg);
  if (code) return code;
  const status = /(?:\(|status )(\d{3})\)?/.exec(msg);
  if (status) return statusText(Number(status[1]));
  console.error('[LonoSync]', e);
  if (e instanceof SyntaxError) return t('error.badResponse');
  if (/net::|ERR_|Failed to fetch|NetworkError|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|timed? ?out|offline|socket hang up/i.test(msg)) return t('error.network');
  return t('error.unexpected');
}
