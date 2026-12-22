import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { dateLocale, t } from '../i18n';


export interface BlameInfo {
  who: string;
  at: number;
  lines?: [number, number][];
}

export const setBlame = StateEffect.define<BlameInfo | null>();

const blameField = StateField.define<BlameInfo | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setBlame)) return e.value;
    return value;
  },
});

export function blameLabel(who: string, at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return t('blame.justNow', { who });
  const m = Math.round(s / 60);
  if (m < 60) return t('blame.minutes', { who, count: m });
  const h = Math.round(m / 60);
  if (h < 24) return t('blame.hours', { who, count: h });
  const d = Math.round(h / 24);
  if (d < 30) return t(d === 1 ? 'blame.day' : 'blame.days', { who, count: d });
  return t('blame.date', { who, date: new Date(at).toLocaleDateString(dateLocale()) });
}

class BlameWidget extends WidgetType {
  constructor(private label: string) {
    super();
  }
  eq(other: BlameWidget): boolean {
    return other.label === this.label;
  }
  toDOM(view: EditorView): HTMLElement {
    const el = view.dom.ownerDocument.createElement('span');
    el.className = 'lonosync-blame';
    el.textContent = this.label;
    el.setAttribute('aria-hidden', 'true');
    return el;
  }
  ignoreEvent(): boolean {
    return false;
  }
}

function inChangedRange(info: BlameInfo, lineNo: number): boolean {
  if (!info.lines) return true;
  return info.lines.some(([from, to]) => lineNo >= from && lineNo <= to);
}

function buildDecorations(view: EditorView): DecorationSet {
  const info = view.state.field(blameField, false);
  if (!info) return Decoration.none;
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  if (line.length === 0) return Decoration.none;
  if (!inChangedRange(info, line.number)) return Decoration.none;
  return Decoration.set([
    Decoration.widget({
      widget: new BlameWidget(blameLabel(info.who, info.at)),
      side: 1,
    }).range(line.to),
  ]);
}

export function blameExtension(): Extension {
  return [
    blameField,
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        constructor(view: EditorView) {
          this.decorations = buildDecorations(view);
        }
        update(u: ViewUpdate): void {
          if (u.docChanged || u.selectionSet || u.transactions.some((tr) => tr.effects.some((e) => e.is(setBlame)))) {
            this.decorations = buildDecorations(u.view);
          }
        }
      },
      { decorations: (v) => v.decorations },
    ),
  ];
}
