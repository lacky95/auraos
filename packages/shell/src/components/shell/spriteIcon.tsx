import * as React from 'react';

/**
 * A Lucide icon from the OS sprite (`/api/os/icons.svg`, CURATED_ICONS in
 * @aura/core) for the shell's React islands. Same look as `@aura/ui`'s
 * `<Icon>` (1em, currentColor: the global `.aura-icon` rule), without its
 * full Lucide map: that one import put ~535 KB of minified JS on every boot.
 */
export function SpriteIcon({ name }: { name: string }): React.JSX.Element {
  return <svg className="aura-icon" aria-hidden="true"><use href={`/api/os/icons.svg#lucide-${name}`} /></svg>;
}
