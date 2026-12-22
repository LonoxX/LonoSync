import { t } from '../i18n';
import { UserError } from './format';

export function waitForPreview<T>(operation: Promise<T>, signal: AbortSignal, timeoutMs = 20_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (complete: () => void): void => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      complete();
    };
    const abort = (): void => finish(() => reject(new UserError(t('error.previewAborted'))));
    const timer = window.setTimeout(() => finish(() => reject(new UserError(t('error.previewTimeout')))), timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    operation.then((value) => finish(() => resolve(value)), (error: unknown) => finish(() => reject(error instanceof Error ? error : new Error(String(error)))));
  });
}
