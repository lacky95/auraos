/**
 * Icons for markup built in the browser. The `/api/os/icons.svg` sprite only
 * has a curated set (no pin, tag, history, ...), so a component renders the
 * icons its script needs once at SSR into a `<template>` (Icon.astro, any
 * Lucide name), one `<span data-icon="name">` each, and builds from that:
 *
 *   <template id="dock-icons">{NAMES.map((n) => <span data-icon={n}><Icon name={n} /></span>)}</template>
 *   const icon = iconSet('dock-icons');  icon('pin') → '<svg ...>'
 */
export function iconSet(templateId: string): (name: string) => string {
  const cache = new Map<string, string>();
  const tpl = document.getElementById(templateId) as HTMLTemplateElement | null;
  return (name: string) => {
    let svg = cache.get(name);
    if (svg === undefined) {
      svg = tpl?.content.querySelector(`[data-icon="${CSS.escape(name)}"]`)?.innerHTML ?? '';
      if (!svg) console.warn(`[iconSet] ${templateId} has no icon "${name}"`);
      cache.set(name, svg);
    }
    return svg;
  };
}

/** Text for markup: app-supplied names and ids are never HTML. */
export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
