
import { t } from '../i18n';

export interface DiffRow {
  kind: 'ctx' | 'add' | 'del';
  oldNo?: number;
  newNo?: number;
  text: string;
}

const MAX_DIFF_LINES = 4000;
const CONTEXT = 3;

export function diffLines(oldText: string, newText: string): DiffRow[] | null {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) return null;
  const n = a.length;
  const m = b.length;
  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rows.push({ kind: 'ctx', oldNo: i + 1, newNo: j + 1, text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ kind: 'del', oldNo: i + 1, text: a[i] });
      i++;
    } else {
      rows.push({ kind: 'add', newNo: j + 1, text: b[j] });
      j++;
    }
  }
  while (i < n) {
    rows.push({ kind: 'del', oldNo: i + 1, text: a[i] });
    i++;
  }
  while (j < m) {
    rows.push({ kind: 'add', newNo: j + 1, text: b[j] });
    j++;
  }
  return rows;
}

const unchangedLabel = (count: number): string =>
  `⋯ ${t(count === 1 ? 'history.unchangedOne' : 'history.unchanged', { count })}`;

export function renderUnifiedDiff(el: HTMLElement, rows: DiffRow[]): void {
  const anyChange = rows.some((r) => r.kind !== 'ctx');
  if (!anyChange) {
    el.createDiv({ cls: 'lonosync-diff-skip', text: t('history.noDifferences') });
    return;
  }
  const keep = new Array<boolean>(rows.length).fill(false);
  rows.forEach((r, idx) => {
    if (r.kind === 'ctx') return;
    for (let k = Math.max(0, idx - CONTEXT); k <= Math.min(rows.length - 1, idx + CONTEXT); k++) keep[k] = true;
  });

  let idx = 0;
  while (idx < rows.length) {
    if (!keep[idx]) {
      let skip = 0;
      while (idx < rows.length && !keep[idx]) {
        skip++;
        idx++;
      }
      el.createDiv({ cls: 'lonosync-diff-skip', text: unchangedLabel(skip) });
      continue;
    }
    const r = rows[idx];
    const row = el.createDiv({ cls: `lonosync-diff-row lonosync-diff-${r.kind}` });
    row.createSpan({ cls: 'lonosync-diff-num', text: r.oldNo?.toString() ?? '' });
    row.createSpan({ cls: 'lonosync-diff-num', text: r.newNo?.toString() ?? '' });
    row.createSpan({ cls: 'lonosync-diff-sign', text: r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ' ' });
    row.createSpan({ cls: 'lonosync-diff-text', text: r.text === '' ? ' ' : r.text });
    idx++;
  }
}

export function renderSplitDiff(el: HTMLElement, rows: DiffRow[], oldLabel: string): void {
  const table = el.createDiv({ cls: 'lonosync-diff-split' });
  const head = table.createDiv({ cls: 'lonosync-diff-columns' });
  head.createDiv({ text: oldLabel });
  head.createDiv({ text: t('history.currentFile') });
  if (!rows.some((r) => r.kind !== 'ctx')) {
    table.createDiv({ cls: 'lonosync-diff-skip', text: t('history.noDifferences') });
    return;
  }

  const pairs: { old?: DiffRow; current?: DiffRow; context: boolean }[] = [];
  for (let i = 0; i < rows.length;) {
    if (rows[i].kind === 'ctx') {
      pairs.push({ old: rows[i], current: rows[i], context: true });
      i++;
      continue;
    }
    const removed: DiffRow[] = [];
    const added: DiffRow[] = [];
    while (i < rows.length && rows[i].kind !== 'ctx') {
      (rows[i].kind === 'del' ? removed : added).push(rows[i++]);
    }
    for (let k = 0; k < Math.max(removed.length, added.length); k++) {
      pairs.push({ old: removed[k], current: added[k], context: false });
    }
  }
  const keep = new Array<boolean>(pairs.length).fill(false);
  pairs.forEach((pair, idx) => {
    if (pair.context) return;
    for (let k = Math.max(0, idx - CONTEXT); k <= Math.min(pairs.length - 1, idx + CONTEXT); k++) keep[k] = true;
  });
  const cell = (row: HTMLElement, value: DiffRow | undefined, old: boolean): void => {
    const kind = value?.kind ?? 'empty';
    const side = row.createDiv({ cls: `lonosync-diff-cell lonosync-diff-${kind}` });
    side.createSpan({ cls: 'lonosync-diff-num', text: (old ? value?.oldNo : value?.newNo)?.toString() ?? '' });
    side.createSpan({ cls: 'lonosync-diff-sign', text: kind === 'del' ? '−' : kind === 'add' ? '+' : '' });
    side.createSpan({ cls: 'lonosync-diff-text', text: value?.text || '\u00a0' });
  };
  for (let i = 0; i < pairs.length;) {
    if (!keep[i]) {
      let count = 0;
      while (i < pairs.length && !keep[i]) { i++; count++; }
      table.createDiv({ cls: 'lonosync-diff-skip', text: unchangedLabel(count) });
      continue;
    }
    const pair = pairs[i++];
    const row = table.createDiv({ cls: 'lonosync-diff-pair' });
    cell(row, pair.old, true);
    cell(row, pair.current, false);
  }
}
