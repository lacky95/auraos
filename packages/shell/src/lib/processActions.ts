/**
 * Stop and kill an app instance from the launcher and dock menus: the same
 * routes the process manager uses. Stop is the graceful lifecycle stop
 * (onPause, onStop, onDestroy, then SIGTERM); kill ends it at once, no hooks.
 */
export type ProcessAction = 'stop' | 'kill';

/** Resolves to null on success, else a short message for the menu. */
export async function runProcessAction(instanceId: string, action: ProcessAction): Promise<string | null> {
  try {
    const res = await fetch(`/api/instances/${encodeURIComponent(instanceId)}/${action}`, { method: 'POST' });
    if (res.ok) return null;
    const body = await res.json().catch(() => null) as { message?: string; error?: string } | null;
    return body?.message ?? body?.error ?? `HTTP ${res.status}`;
  } catch (err) {
    return (err as Error).message || 'network error';
  }
}

/** The process manager's short state names. */
export function processStateLabel(state: string): string {
  switch (state) {
    case 'resumed': return 'RUN';
    case 'paused': case 'pausing': return 'PSE';
    case 'creating': case 'created': case 'starting': case 'started': case 'resuming': return 'BOOT';
    case 'stopping': case 'stopped': return 'STOP';
    case 'destroying': return 'TERM';
    case 'destroyed': return 'OFF';
    case 'error': case 'crashed': return 'ERR';
    default: return state.toUpperCase() || '?';
  }
}
