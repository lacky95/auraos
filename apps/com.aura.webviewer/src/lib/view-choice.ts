// Which view the viewer panel shows a cached file in, and the fallback when
// content does not parse. Pure: the parsers are passed in (JSON.parse,
// yaml.parse, an XML check on DOMParser), so the tests run without a DOM.
import type { ContentKind } from './content-types.ts';

export type ViewName = 'rendered' | 'tree' | 'code' | 'raw' | 'page' | 'image' | 'info';

/** The views each kind offers, richest first. RAW is always there for text. */
export function viewsFor(kind: ContentKind): ViewName[] {
  switch (kind) {
    case 'markdown': return ['rendered', 'code', 'raw'];
    case 'json':
    case 'yaml': return ['tree', 'code', 'raw'];
    case 'html': return ['page', 'code', 'raw'];
    case 'xml':
    case 'code':
    case 'text': return ['code', 'raw'];
    case 'image': return ['image'];
    default: return ['info'];
  }
}

export const VIEW_LABEL: Record<ViewName, string> = {
  rendered: 'Rendered', tree: 'Tree', code: 'Code', raw: 'RAW', page: 'Page', image: 'Image', info: 'Info',
};

export interface Parsers {
  json(text: string): unknown;
  yaml(text: string): unknown;
  /** Throws when the XML is not well-formed. */
  xml(text: string): void;
}

export interface Choice {
  view: ViewName;
  /** The parsed value for the tree view. */
  value?: unknown;
  /** Why a simpler view than the one asked for is shown. */
  hint?: string;
}

function firstLine(err: unknown): string {
  return String(err instanceof Error ? err.message : err).split('\n', 1)[0]!.slice(0, 160);
}

/**
 * The view to show `text` of `kind` in, starting at `wanted` (default: the
 * richest). A view that needs a parse falls back one step when the parse
 * fails: tree → code, and code → raw for XML that is not well-formed. The
 * hint says why, in one line.
 */
export function chooseView(kind: ContentKind, text: string, parsers: Parsers, wanted?: ViewName): Choice {
  const views = viewsFor(kind);
  const view = wanted && views.includes(wanted) ? wanted : views[0]!;
  const label = kind === 'json' ? 'JSON' : kind === 'yaml' ? 'YAML' : kind === 'xml' ? 'XML' : kind;
  if (view === 'tree') {
    try {
      const value = kind === 'yaml' ? parsers.yaml(text) : parsers.json(text);
      return { view, value };
    } catch (err) {
      return { view: 'code', hint: `Invalid ${label}: ${firstLine(err)}. Showing it as code.` };
    }
  }
  if (view === 'code' && kind === 'xml') {
    try { parsers.xml(text); } catch (err) {
      return { view: 'raw', hint: `Invalid XML: ${firstLine(err)}. Showing it as raw text.` };
    }
  }
  return { view };
}
