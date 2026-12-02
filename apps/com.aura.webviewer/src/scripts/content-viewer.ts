// The viewer panel for cached files (`file:///…` addresses, MCP set_content):
// special views per content type, always with a switch to RAW. Loaded on
// demand by browser-ux.ts the first time a file is shown, so the web view
// never pays for CodeMirror, marked or the JSON tree.
//
//   markdown  Rendered (marked → DOMPurify) · Code · RAW
//   json/yaml Tree (@andypf/json-viewer)   · Code · RAW
//   html      Page (sandboxed srcdoc frame) · Code · RAW
//   xml, code, text                          Code · RAW
//   image     Image;  anything else: Info (type, size, a link to the file)
//
// Content that does not parse falls back to the next simpler view with a
// one-line hint (lib/view-choice.ts). Text from a file is never inserted as
// HTML except through DOMPurify; HTML pages run in a frame with no access to
// this App Host (sandbox without allow-same-origin).
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { syntaxHighlighting, defaultHighlightStyle, HighlightStyle } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { json as langJson } from '@codemirror/lang-json';
import { yaml as langYaml } from '@codemirror/lang-yaml';
import { xml as langXml } from '@codemirror/lang-xml';
import { markdown as langMarkdown } from '@codemirror/lang-markdown';
import { javascript as langJs } from '@codemirror/lang-javascript';
import { css as langCss } from '@codemirror/lang-css';
import { html as langHtml } from '@codemirror/lang-html';
import { python as langPython } from '@codemirror/lang-python';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { parse as parseYaml } from 'yaml';
import '@andypf/json-viewer';
import { fileAddress, kindOf, pathFromAddress, type ContentKind, type KindInfo } from '../lib/content-types';
import { chooseView, viewsFor, VIEW_LABEL, type ViewName } from '../lib/view-choice';

export interface ViewerHost {
  /** Open an address in this Webviewer (links in rendered markdown). */
  navigate(url: string): void;
}

const PREF_KEY = 'aura.webviewer.view.';
const pref = {
  get(kind: ContentKind): ViewName | undefined {
    try { return (localStorage.getItem(PREF_KEY + kind) as ViewName | null) ?? undefined; } catch { return undefined; }
  },
  set(kind: ContentKind, v: ViewName) {
    try { localStorage.setItem(PREF_KEY + kind, v); } catch { /* storage blocked */ }
  },
};

const parsers = {
  json: (t: string) => JSON.parse(t),
  yaml: (t: string) => parseYaml(t),
  xml: (t: string) => {
    const doc = new DOMParser().parseFromString(t, 'application/xml');
    const err = doc.getElementsByTagName('parsererror')[0];
    if (err) throw new Error((err.textContent || 'not well-formed').replace(/\s+/g, ' ').trim());
  },
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** `files/<path>`, each segment encoded: the cached file on this App Host. */
const fileUrl = (path: string) => 'files/' + path.split('/').map(encodeURIComponent).join('/');

function isDark(): boolean {
  const bg = getComputedStyle(document.body).backgroundColor;
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(bg);
  if (!m) return true;
  const [r, g, b] = [m[1], m[2], m[3]].map(Number) as [number, number, number];
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.5;
}

// Follows the Aura theme through its CSS variables; dark/light picks the token colours.
function cmTheme(dark: boolean): Extension[] {
  const base = EditorView.theme({
    '&': { height: '100%', backgroundColor: 'var(--aura-color-bg, #0a0a0a)', color: 'var(--aura-color-text, #ccffcc)', fontSize: '13px' },
    '.cm-scroller': { fontFamily: "var(--aura-font-mono, 'IBM Plex Mono', ui-monospace, monospace)" },
    '.cm-gutters': { backgroundColor: 'var(--aura-color-surface, #111)', color: 'var(--aura-color-text-dim, #557755)', border: 'none' },
    '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'transparent' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: 'var(--aura-color-border, #2a3a2a) !important' },
    '.cm-cursor': { display: 'none' },
  }, { dark });
  const darkTokens = HighlightStyle.define([
    { tag: [tags.keyword, tags.operatorKeyword], color: '#c792ea' },
    { tag: [tags.string, tags.special(tags.string)], color: '#c3e88d' },
    { tag: [tags.number, tags.bool, tags.null, tags.atom], color: '#f78c6c' },
    { tag: [tags.propertyName, tags.attributeName], color: '#82aaff' },
    { tag: [tags.tagName, tags.typeName, tags.className], color: '#ffcb6b' },
    { tag: [tags.comment, tags.meta], color: '#676e95', fontStyle: 'italic' },
    { tag: [tags.heading], color: '#89ddff', fontWeight: 'bold' },
    { tag: [tags.link, tags.url], color: '#89ddff', textDecoration: 'underline' },
    { tag: [tags.emphasis], fontStyle: 'italic' },
    { tag: [tags.strong], fontWeight: 'bold' },
  ]);
  return [base, syntaxHighlighting(dark ? darkTokens : defaultHighlightStyle)];
}

function language(info: KindInfo): Extension[] {
  switch (info.lang) {
    case 'json': return [langJson()];
    case 'yaml': return [langYaml()];
    case 'xml': return [langXml()];
    case 'markdown': return [langMarkdown()];
    case 'javascript': return [langJs({ typescript: true, jsx: true })];
    case 'css': return [langCss()];
    case 'html': return [langHtml()];
    case 'python': return [langPython()];
    default: return [];
  }
}

/** Resolve a link in a markdown file: web addresses stay, anything else is a file next to it. */
function resolveLink(href: string, path: string): string | null {
  if (/^https?:\/\//i.test(href) || /^file:/i.test(href)) return href;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('#')) return null;
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
  const target = href.startsWith('/') ? href : '/' + dir + href;
  const parts: string[] = [];
  for (const seg of target.split(/[?#]/, 1)[0]!.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop(); else parts.push(seg);
  }
  return parts.length ? 'file:///' + parts.join('/') : null;
}

export class ContentViewer {
  private seq = 0;
  private editor: EditorView | null = null;

  constructor(private readonly root: HTMLElement, private readonly host: ViewerHost) {}

  /** Show the cached file `address` names. Resolves the page title. */
  async show(address: string): Promise<string> {
    const seq = ++this.seq;
    const path = pathFromAddress(address);
    this.clear();
    if (!path) {
      this.message('Not a cached file address', address);
      return address;
    }
    let res: Response;
    try {
      res = await fetch(fileUrl(path), { cache: 'no-store' });
    } catch (err) {
      if (seq === this.seq) this.message('The Webviewer did not answer', String(err));
      return path;
    }
    if (seq !== this.seq) return path;
    if (!res.ok) {
      this.message(res.status === 404 ? `No cached file ${path}` : `Cannot read ${path}`, await res.text().catch(() => ''));
      return path;
    }
    const type = (res.headers.get('content-type') || 'application/octet-stream');
    const info = kindOf(type);
    const size = Number(res.headers.get('content-length') || 0);
    const text = info.kind === 'image' || info.kind === 'other' ? '' : await res.text();
    if (seq !== this.seq) return path;
    this.render(path, type, size, info, text, pref.get(info.kind));
    return path.split('/').pop() || path;
  }

  clear() {
    this.editor?.destroy();
    this.editor = null;
    this.root.replaceChildren();
  }

  private message(title: string, detail: string) {
    const box = el('div', 'cv-message');
    box.append(el('strong', undefined, title));
    if (detail) box.append(el('span', undefined, detail.slice(0, 300)));
    this.root.append(box);
  }

  private render(path: string, type: string, size: number, info: KindInfo, text: string, wanted?: ViewName, userPicked = false) {
    this.clear();
    const choice = chooseView(info.kind, text, parsers, wanted);
    const bar = el('div', 'cv-bar');
    const tabs = el('div', 'cv-tabs');
    tabs.setAttribute('role', 'tablist');
    for (const v of viewsFor(info.kind)) {
      const b = el('button', 'cv-tab', VIEW_LABEL[v]);
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(v === choice.view));
      b.addEventListener('click', () => {
        pref.set(info.kind, v);
        this.render(path, type, size, info, text, v, true);
      });
      tabs.append(b);
    }
    const meta = el('span', 'cv-meta', `${path} · ${type.split(';')[0]} · ${formatSize(size || text.length)}`);
    bar.append(tabs, meta);
    const hint = el('div', 'cv-hint');
    hint.setAttribute('role', 'status');
    hint.hidden = true;
    const body = el('div', 'cv-body');
    this.root.append(bar, hint, body);
    const setHint = (h?: string) => { hint.textContent = h ?? ''; hint.hidden = !h; };
    // A fallback the parser forced is said; one the user picked on purpose is not.
    setHint(choice.hint && !(userPicked && choice.view === wanted) ? choice.hint : undefined);
    for (const t of tabs.children) {
      (t as HTMLElement).setAttribute('aria-selected', String((t as HTMLElement).textContent === VIEW_LABEL[choice.view]));
    }
    try {
      this.paint(body, choice.view, path, info, text, choice.value);
    } catch (err) {
      // A view that throws while drawing falls back to RAW, which cannot.
      body.replaceChildren();
      this.editor?.destroy();
      this.editor = null;
      setHint(`${VIEW_LABEL[choice.view]} view failed: ${String(err instanceof Error ? err.message : err).slice(0, 160)}. Showing raw text.`);
      this.paint(body, 'raw', path, info, text);
      for (const t of tabs.children) (t as HTMLElement).setAttribute('aria-selected', String((t as HTMLElement).textContent === 'RAW'));
    }
  }

  private paint(body: HTMLElement, view: ViewName, path: string, info: KindInfo, text: string, value?: unknown) {
    const dark = isDark();
    switch (view) {
      case 'rendered': {
        const html = marked.parse(text, { async: false, gfm: true }) as string;
        const doc = el('article', 'cv-markdown');
        doc.replaceChildren(DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, RETURN_DOM_FRAGMENT: true }));
        for (const img of doc.querySelectorAll('img')) {
          const target = resolveLink(img.getAttribute('src') || '', path);
          const p = target && pathFromAddress(target);
          if (p) img.setAttribute('src', fileUrl(p)); else if (!/^https?:/i.test(img.getAttribute('src') || '')) img.remove();
        }
        doc.addEventListener('click', (e) => {
          const a = (e.target as HTMLElement).closest('a');
          const href = a?.getAttribute('href');
          if (!href) return;
          e.preventDefault();
          if (href.startsWith('#')) { doc.querySelector(`[id="${CSS.escape(href.slice(1))}"]`)?.scrollIntoView(); return; }
          const target = resolveLink(href, path);
          if (target) this.host.navigate(target);
        });
        body.append(doc);
        return;
      }
      case 'tree': {
        const viewer = document.createElement('andypf-json-viewer') as HTMLElement & Record<string, unknown>;
        // Set as properties: a string `data` attribute would be fetched as a URL.
        viewer.indent = 2;
        viewer.expanded = 2;
        viewer.theme = dark ? 'default-dark' : 'default-light';
        viewer.showDataTypes = true;
        viewer.showToolbar = true;
        viewer.showSize = true;
        viewer.showCopy = true;
        viewer.expandIconType = 'arrow';
        viewer.data = (value === undefined ? null : value) as unknown;
        viewer.className = 'cv-tree';
        body.append(viewer);
        return;
      }
      case 'code': {
        const lang = info.kind === 'text' ? {} as KindInfo : info;
        this.editor = new EditorView({
          parent: body,
          state: EditorState.create({
            doc: text,
            extensions: [basicSetup, EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.lineWrapping, ...cmTheme(dark), ...language(lang)],
          }),
        });
        return;
      }
      case 'raw': {
        body.append(el('pre', 'cv-raw', text));
        return;
      }
      case 'page': {
        const frame = el('iframe', 'cv-page');
        // srcdoc + sandbox without allow-same-origin: an opaque origin that
        // can run its scripts but never reach this App Host or the desktop.
        frame.setAttribute('sandbox', 'allow-scripts allow-popups allow-forms allow-modals');
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.title = path;
        frame.srcdoc = text;
        body.append(frame);
        return;
      }
      case 'image': {
        const img = el('img', 'cv-image');
        img.alt = path;
        img.src = fileUrl(path);
        body.append(img);
        return;
      }
      default: {
        const box = el('div', 'cv-message');
        box.append(el('strong', undefined, 'No view for this content type yet'));
        const a = el('a', undefined, 'Open the file itself');
        a.href = fileUrl(path);
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        box.append(el('span', undefined, `${fileAddress(path)} — PDF and other formats come later.`), a);
        body.append(box);
      }
    }
  }
}

function formatSize(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}
