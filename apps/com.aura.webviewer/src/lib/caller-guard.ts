// Who may call the Webviewer's server: only the shell (its proxy, its App Host
// gateway, an interface-grant call it relays), this container itself, and the
// kernel's lifecycle calls. Its MCP opens addresses and app windows on the
// owner's desktop, stores, serves and deletes cached content; bookmarks,
// history and the page channel are the owner's browsing data. The shell
// decides who may reach the app (the owner, an `interface.use` grant), so a
// direct call over the app network (`aura-net`, open between apps in alpha,
// D58) from another app's container must not get past it: it is refused here
// with the same `shell-only` answer as the Console's and the Terminal's
// servers (app-sdk shell-peer).
//
// The check is the address one (`fromShell`): the shell signs relay claims
// (D89 B4) only for owner-agent apps, so there is no claim to verify here.
// /api/lifecycle/* carries its own guard (the lifecycle token) and the
// kernel's health probe.
export const LIFECYCLE_PREFIX = '/api/lifecycle/';

export interface CallerGuardDeps {
  /** Whether the TCP peer is the shell or this container (app-sdk shell-peer `fromShell`). */
  fromShell(peer: string | null | undefined): Promise<boolean>;
}

/** Whether to serve a call to `pathname` from `peer` (its socket address, undefined if unknown). */
export async function servesCaller(pathname: string, peer: string | null | undefined, deps: CallerGuardDeps): Promise<boolean> {
  if (pathname.startsWith(LIFECYCLE_PREFIX)) return true;
  try {
    return await deps.fromShell(peer);
  } catch {
    return false;
  }
}
