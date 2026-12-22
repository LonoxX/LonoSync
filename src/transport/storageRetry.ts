import { serverCode } from './api';
import { t } from '../i18n';
import { UserError } from '../ui/format';

type Wait = (ms: number, signal?: AbortSignal) => Promise<void>;

const sleep: Wait = (ms, signal) => new Promise<void>((resolve) => {
  const finish = (): void => {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', finish);
    resolve();
  };
  const timer = window.setTimeout(finish, ms);
  signal?.addEventListener('abort', finish, { once: true });
});

export function transientUploadError(error: unknown): boolean {
  const message = String(error);
  const status = /failed \((\d{3})\)/.exec(message)?.[1];
  if (status) return /^(408|429|5\d\d)$/.test(status);
  return /net::|network|failed to fetch|fetch failed|timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|offline/i.test(message);
}

function retryAfterMs(headers: Record<string, string> | undefined, attempt: number): number {
  const raw = Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === 'retry-after')?.[1].trim();
  const seconds = raw ? Number(raw) : NaN;
  const ms = Number.isFinite(seconds) ? seconds * 1000 : 2000 * 2 ** attempt;
  return Math.min(Math.max(ms, 1000), 60_000) + Math.floor(Math.random() * 2000);
}

async function attempt<T>(send: () => PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  let timer: number | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      send(),
      new Promise<never>((_, reject) => {
        abort = () => reject(new DOMException('Aborted', 'AbortError'));
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        timer = window.setTimeout(() => reject(new UserError(t('error.timeout', { seconds: 45 }))), 45_000);
      }),
    ]);
  } finally {
    if (abort) signal?.removeEventListener('abort', abort);
    window.clearTimeout(timer);
  }
}

export async function storageRetry<T extends { status: number; headers?: Record<string, string> }>(
  send: () => PromiseLike<T>, wait: Wait = sleep, signal?: AbortSignal, download = false, history = false,
): Promise<T> {
  let conflicts = 0;
  let limited = 0;
  for (;;) {
    signal?.throwIfAborted();
    let response: T;
    try {
      response = download ? await attempt(send, signal) : await send();
    } catch (error) {
      if (!history || signal?.aborted || limited >= 2 || !transientUploadError(error)) throw error;
      await wait(retryAfterMs(undefined, limited++), signal);
      continue;
    }
    signal?.throwIfAborted();
    if ((response.status === 429 || (history && response.status === 503)) && limited < (history ? 2 : 8)) {
      await wait(retryAfterMs(response.headers, limited++), signal);
      continue;
    }
    if (response.status !== 409 || conflicts === 2 || ('json' in response && serverCode(response) === 'key epoch changed')) return response;
    await wait(150 * 2 ** conflicts++, signal);
  }
}
