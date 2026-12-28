/**
 * One dock / launcher catalog entry from an app manifest. Pure (no DOM, no
 * events), so the SSR frontmatter and the browser build entries the same way.
 * The live catalog is lib/appCatalog.ts.
 */

export interface CatalogApp {
  id: string;
  name: string;
  /** `icon ?? name[0]`, upper case: the tile glyph everywhere in the shell. */
  glyph: string;
  category: string;
  instanceMode: 'single' | 'multi';
  activityMode: string;
  componentType: string;
  version: string;
  scopeId?: string;
  description?: string;
  enabled: boolean;
}

/** The manifest fields the catalog reads (SSR manifests and `/api/apps` alike). */
export interface CatalogManifest {
  id: string;
  name: string;
  icon?: string;
  category?: string;
  instanceMode?: string;
  activityMode?: string;
  componentType?: string;
  version?: string;
  scopeId?: string;
  description?: string;
}

export function glyphOf(m: { name: string; icon?: string }): string {
  return (m.icon ?? m.name.charAt(0)).toUpperCase();
}

/** One catalog entry from a manifest; null for services (no UI, no tile). */
export function catalogEntry(m: CatalogManifest, enabled: boolean): CatalogApp | null {
  if (m.componentType === 'service') return null;
  return {
    id: m.id,
    name: m.name,
    glyph: glyphOf(m),
    category: m.category ?? 'utility',
    instanceMode: m.instanceMode === 'multi' ? 'multi' : 'single',
    activityMode: m.activityMode ?? 'none',
    componentType: m.componentType ?? 'activity',
    version: m.version ?? '',
    ...(m.scopeId ? { scopeId: m.scopeId } : {}),
    ...(m.description ? { description: m.description } : {}),
    enabled,
  };
}

/** Sorted by name, the launcher's order. */
export function sortCatalog(apps: CatalogApp[]): CatalogApp[] {
  return apps.sort((a, b) => a.name.localeCompare(b.name));
}
