import { markdownParts } from './markdownParts';
import type { App, TFile } from 'obsidian';

export function usedSelector(selector: string, classes: Set<string>, callouts: Set<string>): boolean {
  for (const m of selector.matchAll(/\.([a-zA-Z_][\w-]*)|\[data-callout\s*=\s*["']?([\w-]+)["']?\s*\]/g)) {
    if (m[1] ? classes.has(m[1]) : callouts.has(m[2].toLowerCase())) return true;
  }
  return false;
}

const properties = new Set((
  'display flex-direction flex-wrap justify-content align-items align-content gap row-gap column-gap grid-template-columns ' +
  'padding padding-inline padding-block padding-left padding-right padding-top padding-bottom margin margin-inline margin-block ' +
  'margin-left margin-right margin-top margin-bottom color background-color font-weight font-style font-family font-size ' +
  'text-align line-height border border-radius border-width border-style border-color border-left border-right border-top border-bottom'
).split(' '));
const keywords = new Set((
  'flex inline-flex grid block inline inline-block row column wrap nowrap center stretch start end flex-start flex-end ' +
  'space-around space-between space-evenly auto solid dotted dashed double normal bold italic left right ' +
  'sans-serif serif monospace system-ui currentcolor transparent red green blue black white gray orange purple teal'
).split(' '));
const variable = /^var\(--(background-primary|background-secondary|background-modifier-border|text-normal|text-muted|text-accent|interactive-accent|font-text|font-mono)\)$/;

function serialize(rule: CSSStyleRule, classes: Set<string>, callouts: Set<string>) {
  if (!/^(?:[\w. >,-]|\[data-callout\s*=\s*(?:"[\w-]+"|'[\w-]+'|[\w-]+)\s*\])+$/.test(rule.selectorText)) return '';
  const selectors = rule.selectorText.split(',').map(s => s.trim()).filter(s => usedSelector(s, classes, callouts));
  if (!selectors.length) return '';
  const kept = new Set<string>();
  const probe = createSpan().style;
  for (const property of properties) {
    const value = rule.style.getPropertyValue(property).trim();
    if (!value || rule.style.getPropertyPriority(property)) continue;
    const parts = value.match(/rgba?\([\d.,% ]{1,40}\)|[^\s]+/g) ?? [];
    if (!(/^repeat\([1-6],\s*1fr\)$/.test(value) || (parts.length <= 8 && parts.every(p =>
      keywords.has(p.toLowerCase()) || variable.test(p) || /^rgba?\([\d.,% ]{1,40}\)$/.test(p) ||
      /^#[a-f\d]{3,8}$/i.test(p) || /^\d{1,3}(?:\.\d+)?(?:px|rem|em|fr|%)?$/.test(p))))) continue;
    probe.setProperty(property, value);
    for (let i = 0; i < probe.length; i++) {
      const name = probe.item(i);
      if (probe.getPropertyValue(name) === rule.style.getPropertyValue(name)) kept.add(name);
    }
    probe.removeProperty(property);
  }
  for (let i = rule.style.length - 1; i >= 0; i--) {
    const name = rule.style.item(i);
    if (!kept.has(name) || rule.style.getPropertyPriority(name)) rule.style.removeProperty(name);
  }
  return rule.style.length ? selectors.join(',') + '{' + rule.style.cssText + '}' : '';
}

export async function matchingSnippets(app: App, file: TFile, markdown: string) {
  const front = app.metadataCache.getFileCache(file)?.frontmatter;
  const classes = new Set<string>(
    ([front?.cssclasses, front?.cssclass] as unknown[])
      .flatMap((v): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/[,\s]+/) : []))
      .filter(Boolean),
  );
  const callouts = new Set(Array.from(markdownParts(markdown).map((part, i) => i % 2 ? part.replace(/[^\n]/g, " ") : part).join("").matchAll(/^[ \t>]*>\s*\[!([\w-]+)/gm), m => m[1].toLowerCase()));
  const matches: { name: string; css: string }[] = [];
  if (!classes.size && !callouts.size) return matches;
  const { adapter, configDir } = app.vault;
  const path = configDir + '/appearance.json';
  if (!(await adapter.exists(path))) return matches;
  let enabled: unknown;
  try { enabled = (JSON.parse(await adapter.read(path)) as { enabledCssSnippets?: unknown } | null)?.enabledCssSnippets; } catch { return matches; }
  if (!Array.isArray(enabled)) return matches;
  let left = 64000;
  for (const name of new Set(enabled)) {
    if (typeof name !== 'string' || !/^[\p{L}\p{N}_ -]{1,128}$/u.test(name)) continue;
    const path = configDir + '/snippets/' + name + '.css';
    const stat = await adapter.stat(path);
    if (stat?.type !== "file" || stat.size > 256000) continue;
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(await adapter.read(path));
    const css = Array.from(sheet.cssRules)
      .map(rule => rule instanceof CSSStyleRule ? serialize(rule, classes, callouts) : '').filter(Boolean).join('\n');
    if (!css || css.length > left) continue;
    matches.push({ name, css });
    left -= css.length;
    if (matches.length === 64) break;
  }
  return matches;
}

export function vaultAccent(): string | undefined {
  const value = getComputedStyle(activeDocument.body).getPropertyValue('--interactive-accent').trim();
  if (!CSS.supports('color', value)) return;
  const ctx = createEl('canvas').getContext('2d');
  if (!ctx) return;
  ctx.fillStyle = value;
  return /^#[0-9a-f]{6}$/i.test(ctx.fillStyle) ? ctx.fillStyle : undefined;
}
