/**
 * The setup bar on the sign-in page (owner, 2026-12-03): the desktop's
 * Limited IP mode bar and its switch to the App Hosts address
 * (AppHostSetupBar.astro, D10, D15, D44) show on arrival at `/login`, so the
 * owner signs in once, on the address the desktop then stays on, instead of
 * signing in on the IP address and again after the desktop's switch.
 *
 * The same decisions (setupBar.ts `planSetupBar`, `shouldAutoSwitch`), made on
 * the server because the sign-in page's CSP runs only its own nonce'd inline
 * scripts (authPageHeaders). The page's script applies the plan only when the
 * browser's own `location.host` and `location.protocol` are the ones it was
 * made for (5.7: the address comes from the browser), and probes the target
 * before it moves, as the desktop does.
 *
 * The switch carries only the sign-in path with the validated `next`
 * (authSurface `loginReturnPath`, checked again on arrival) and the browser's
 * own fragment: never a credential, session or code. The cookie probe of
 * `os.aura.localhost` (D44) stays the desktop's: that address signs in fine.
 */
import type { AuthContext } from '../authSurface.js';
import { loginPath } from '../authSurface.js';
import { edgeView } from '../../../server/host-policy.mjs';
import { isWebKitBrowser, planSetupBar, type SetupBarPlan } from './setupBar.ts';

type Env = Record<string, string | undefined>;

export interface SignInBar {
  /** The `location.host` the plan was made for; the page applies it only there. */
  host: string;
  /** The `location.protocol` the plan was made for. */
  protocol: 'http:' | 'https:';
  /** `href` is the sign-in on the App Hosts address, with `next`; never this host. */
  plan: SetupBarPlan;
  /** The origin the probe fetches (the page's CSP `connect-src` adds exactly this), or null. */
  probeOrigin: string | null;
}

function peer(ctx: AuthContext): string | undefined {
  try { return ctx.clientAddress; } catch { return undefined; }
}

/** The sign-in page's bar for the address the browser asked at, returning to `next` (a `loginReturnPath` result). */
export function signInBar(ctx: AuthContext, next: string | null, env: Env = process.env): SignInBar {
  const edge = edgeView({ peer: peer(ctx), header: (name: string) => ctx.request.headers.get(name) ?? undefined }, env);
  const protocol = edge.scheme === 'https' ? 'https:' : 'http:';
  const plan = planSetupBar({
    host: edge.host,
    protocol,
    pathname: loginPath(next),
    webkit: isWebKitBrowser(ctx.request.headers.get('user-agent') ?? ''),
  });
  if (!plan.show || plan.kind !== 'link') return { host: edge.host, protocol, plan, probeOrigin: null };
  let target: URL;
  let probe: URL;
  try { target = new URL(plan.href); probe = new URL(plan.probeUrl); }
  catch { return { host: edge.host, protocol, plan: { show: true, kind: 'guide', reason: plan.reason }, probeOrigin: null }; }
  // No loop: a switch never points at the address it starts from.
  if (target.host === edge.host || target.origin !== probe.origin) {
    return { host: edge.host, protocol, plan: { show: false }, probeOrigin: null };
  }
  return { host: edge.host, protocol, plan, probeOrigin: probe.origin };
}
