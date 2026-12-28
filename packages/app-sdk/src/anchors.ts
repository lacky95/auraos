/**
 * Shell anchor ids: the public names of places in the shell's own UI that
 * floating UI can point at (owner, 2026-12-23: anchor ids are a public,
 * documented contract; referencing one needs no extra permission).
 *
 * The ids are semantic: `shell.clock` is the clock wherever a layout puts it,
 * and stays the same id when the element behind it is rebuilt. An anchor can
 * exist and still not be visible right now (a closed panel, a part the top bar
 * drops when it narrows, a route without it): consumers handle that.
 *
 * The list holds only anchors the shell really registers; the shell keeps a
 * copy (packages/shell/src/lib/presentation/anchors.ts SHELL_ANCHOR_IDS) and a
 * test that the two are equal and that each id is registered by its
 * component. New ids are added here and there together.
 *
 * Data only, no runtime: safe to import in the browser and on the server.
 */

export const SHELL_ANCHORS = [
  { id: 'shell.statusbar', description: 'The top status bar.' },
  { id: 'shell.about', description: 'The AuraOS name at the left of the status bar, which opens About.' },
  { id: 'shell.workspace-bar', description: 'The workspace controls in the status bar: selector, number strip, tools and layout selector.' },
  { id: 'shell.clock', description: 'The clock in the status bar.' },
  { id: 'shell.zoom', description: 'The page zoom level in the status bar, which resets the zoom (wide screens only).' },
  { id: 'shell.settings', description: 'The Viewport settings button in the status bar (wide screens only).' },
  { id: 'shell.user-menu', description: 'The user menu button in the top bar.' },
  { id: 'shell.dock', description: 'The Dock at the bottom of the screen.' },
  { id: 'shell.launcher', description: 'The launcher button in the Dock.' },
  { id: 'shell.dock.apps', description: 'The running apps in the Dock.' },
  { id: 'shell.launcher.panel', description: 'The launcher panel (visible while the launcher is open).' },
  { id: 'shell.launcher.search', description: 'The search field in the launcher panel.' },
  { id: 'shell.process-manager', description: 'The Process Manager button.' },
  { id: 'shell.process-manager.panel', description: 'The Process Manager panel (visible while it is open).' },
  { id: 'shell.notifications', description: 'The notification button in the Dock.' },
  { id: 'shell.notification-center', description: 'The notification list (visible while it is open).' },
  { id: 'shell.keyboard', description: 'The on-screen keyboard button in the Dock.' },
  { id: 'shell.desktop', description: 'The desktop area where app windows are shown.' },
] as const;

export type ShellAnchor = typeof SHELL_ANCHORS[number];
export type ShellAnchorId = ShellAnchor['id'];

const IDS: ReadonlySet<string> = new Set(SHELL_ANCHORS.map((a) => a.id));

/** True when `id` is one of the public shell anchor ids. */
export function isShellAnchorId(id: unknown): id is ShellAnchorId {
  return typeof id === 'string' && IDS.has(id);
}
