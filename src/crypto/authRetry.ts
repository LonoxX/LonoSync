export const MAX_RELOGINS = 2;

export function authFailAction(streak: number, hasApi: boolean): 'relogin' | 'stop' {
  return streak > MAX_RELOGINS || !hasApi ? 'stop' : 'relogin';
}
