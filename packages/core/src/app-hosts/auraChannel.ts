/**
 * AuraChannel: every postMessage type exchanged between the shell, apps and
 * embedded apps, with who may send it to whom. Pure, with no imports.
 *
 * The source is packages/core/src/app-hosts/auraChannel.ts. The SDK carries a
 * byte-identical copy at packages/app-sdk/src/auraChannel.ts, because an app
 * can install @aura/app-sdk without @aura/core. core's aura-channel test fails
 * if the two differ, or if the code uses a message type missing here.
 *
 * A sender class is a claim the RECEIVER must verify from `event.origin` and
 * `event.source`, never from the payload.
 */

export const AURA_CHANNEL_VERSION = 1;

export type AuraChannelEndpoint =
  /** The desktop document, at the shell's exact origin. */
  | 'shell'
  /** An app document in a window the shell created. */
  | 'app'
  /** A frame nested inside an app document (e.g. the Browser's engine frame). */
  | 'app-subframe'
  /** An app displaying another app's session through an embed grant (D25). */
  | 'embed-host'
  /** The app displayed by an embed host. */
  | 'embedded-app'
  /**
   * A script the native WebView injects into nested frames. These messages
   * carry only `source: 'host'`, which any frame can forge, so a receiver must
   * treat them as unauthenticated hints.
   */
  | 'native-host';

export interface AuraChannelRoute {
  from: AuraChannelEndpoint;
  to: AuraChannelEndpoint;
}

const route = (from: AuraChannelEndpoint, to: AuraChannelEndpoint): AuraChannelRoute => ({ from, to });

const TO_SHELL = [route('app', 'shell')] as const;
const TO_APP = [route('shell', 'app')] as const;
/** The UI-integration messages an embed host may forward (5.16). */
const TO_APP_AND_EMBED = [route('shell', 'app'), route('embed-host', 'embedded-app')] as const;
const FROM_EMBEDDED = [route('embedded-app', 'embed-host')] as const;
/**
 * Keyboard reports: from a window, up through a proxied app's relay, or (App
 * Hosts) straight from a nested frame to the verified shell.
 */
const KEYBOARD_UP = [
  route('app', 'shell'), route('app-subframe', 'app'),
  route('app-subframe', 'shell'), route('embedded-app', 'shell'),
] as const;
const KEYBOARD_REPORT = [...KEYBOARD_UP, route('shell', 'shell')] as const;
const NATIVE_TO_APP = [route('native-host', 'shell'), route('shell', 'app')] as const;

/** Every message type and its allowed routes. */
export const AURA_CHANNEL_MESSAGES = {
  // Keys and keymap
  // An embedded App Host's runtime reports OS shortcuts to the verified shell
  // itself, the same as an app window, so its embedder relays nothing (D29).
  'aura.key': [route('app', 'shell'), route('embedded-app', 'shell')],
  'aura.key.claim': [route('shell', 'app'), route('shell', 'embedded-app')],
  // No embed-host route: a parent app must not inject keys (D29). The shell
  // posts directly to the focused frame; a relay only reaches the app's own subframes.
  'aura.key.synthetic': [route('shell', 'app'), route('shell', 'app-subframe'), route('shell', 'embedded-app'), route('shell', 'shell'), route('app', 'app-subframe')],
  'aura.keymap.subscribe': TO_SHELL,
  'aura.keymap.changed': TO_APP_AND_EMBED,
  'aura.action.fire': TO_APP,

  // On-screen keyboard
  'aura.keyboard.hello': KEYBOARD_REPORT,
  'aura.keyboard.field': KEYBOARD_REPORT,
  'aura.keyboard.open': KEYBOARD_UP,
  'aura.keyboard.close': KEYBOARD_UP,
  'aura.keyboard.policy': [route('shell', 'app'), route('shell', 'app-subframe'), route('shell', 'embedded-app'), route('shell', 'shell'), route('app', 'app-subframe')],

  // Navigation and window
  'aura.back': TO_APP,
  'aura.back.ack': TO_SHELL,
  'aura.pointerdown': [route('app', 'shell'), route('embedded-app', 'shell')],
  'aura.window.focus': TO_APP_AND_EMBED,
  'aura.window.label': TO_SHELL,
  'aura.window.rebind': TO_SHELL,
  'aura.shutdown': TO_APP,
  'aura.shutdown.done': TO_SHELL,
  'aura.perf.mark': TO_SHELL,

  // Theme and viewport
  'aura.theme.changed': TO_APP_AND_EMBED,
  'aura.mode.changed': TO_APP_AND_EMBED,
  'aura.viewport.changed': TO_APP_AND_EMBED,

  // Console
  'aura.console': TO_APP,
  'aura.console.relay': TO_SHELL,
  'aura.console.requestBacklog': TO_SHELL,
  'aura.console.backlog': TO_APP,

  // System actions
  'aura.lockscreen.activate': TO_SHELL,
  'aura.system.openLauncher': TO_SHELL,
  'aura.system.closeLauncher': TO_SHELL,
  'aura.system.toggleLauncher': TO_SHELL,
  'aura.system.openProcessManager': TO_SHELL,
  'aura.system.closeProcessManager': TO_SHELL,
  'aura.system.toggleProcessManager': TO_SHELL,
  'aura.system.toggleNavMode': TO_SHELL,
  'aura.system.toggleHome': TO_SHELL,
  'aura.system.lockScreen': TO_SHELL,
  'aura.system.switchWorkspace': TO_SHELL,
  // An http(s) address in a tab of its own, opened by the Shell: no opener, no sandbox
  'aura.system.openExternal': TO_SHELL,

  // Users & Identities: Settings asks, the Shell's own dialog takes the password
  'aura.account.password.request': TO_SHELL,
  'aura.account.password.result': TO_APP,
  'aura.account.policy.request': TO_SHELL,
  'aura.account.policy.result': TO_APP,

  // Approvals (5.10, D49): an app asks, the Shell's own dialog shows the
  // server-built request and the owner decides. Payloads: AuraApproval*,
  // AuraUserConfirm* below.
  'aura.approval.request': TO_SHELL,
  'aura.approval.result': TO_APP,
  'aura.user.confirm.request': TO_SHELL,
  'aura.user.confirm.result': TO_APP,

  // Operating-system information (ASI, ADR 0043): the app asks with a ticket
  // the kernel issued it, the Shell redeems the ticket and asks the native
  // host. Payloads: AuraAsiRequest, AuraAsiResult below.
  'aura.asi.request': TO_SHELL,
  'aura.asi.result': TO_APP,

  // Terminal session share: an embed host asks, the owner decides in the Shell (D25)
  'aura.terminal.share.request': TO_SHELL,
  'aura.terminal.share.result': TO_APP,

  // The desktop's cookie probe frame on an App Host (D44): whether the
  // browser kept a cookie there. Only the router answers that page.
  'aura.hostprobe.cookie': TO_SHELL,

  // Native host
  'aura.host.url-changed': NATIVE_TO_APP,
  'aura.host.needsTopLevel': NATIVE_TO_APP,
  'aura.host.popup': [route('native-host', 'shell')],
  'aura.frame.needsTopLevel': [route('app', 'shell'), route('app-subframe', 'shell')],

  // Native surface
  'aura.surface.query': TO_SHELL,
  'aura.surface.command': TO_SHELL,
  'aura.surface.attach': TO_SHELL,
  'aura.surface.setRect': TO_SHELL,
  'aura.surface.detach': TO_SHELL,
  'aura.surface.capability': TO_APP,
  'aura.surface.state': TO_APP,
  'aura.surface.occluded': TO_APP,

  // Flights
  'aura.flight.hello': TO_SHELL,
  'aura.flight.perch': TO_SHELL,
  'aura.flight.notify': TO_SHELL,
  'aura.flight.unfold': TO_SHELL,
  'aura.flight.show': TO_SHELL,
  'aura.flight.hide': TO_SHELL,
  'aura.flight.mode': TO_SHELL,
  'aura.flight.resize': TO_SHELL,
  'aura.flight.state': TO_APP,
  'aura.flight.closing': TO_APP,
  'aura.flight.action': TO_APP,

  // Terminal embed
  'aura.terminal.ready': FROM_EMBEDDED,
  'aura.terminal.locked': FROM_EMBEDDED,
  'aura.terminal.session-ended': FROM_EMBEDDED,
} as const satisfies Record<string, readonly AuraChannelRoute[]>;

export type AuraChannelType = keyof typeof AURA_CHANNEL_MESSAGES;

export interface AuraChannelMessage<T extends AuraChannelType = AuraChannelType> {
  type: T;
  [field: string]: unknown;
}

export function isAuraChannelType(type: unknown): type is AuraChannelType {
  return typeof type === 'string' && Object.prototype.hasOwnProperty.call(AURA_CHANNEL_MESSAGES, type);
}

/** Whether `type` may travel from `from` to `to`. Unknown types never may. */
export function isAuraChannelRouteAllowed(type: unknown, from: AuraChannelEndpoint, to: AuraChannelEndpoint): boolean {
  if (!isAuraChannelType(type)) return false;
  const routes: readonly AuraChannelRoute[] = AURA_CHANNEL_MESSAGES[type];
  return routes.some((r) => r.from === from && r.to === to);
}

// ── approval dialog payloads ────────────────────────────────────────────────
// Request and result pair by `requestId`, a correlation value the app picks,
// as for `aura.account.*`. The dialog's text never comes from these messages:
// the Shell reads the approval from its own server.

/** The same levels as core's `ApprovalLevel`. */
export type AuraApprovalLevel = 'session' | 'fresh';

/**
 * `aura.approval.request`: show the owner a pending approval the app created
 * with `POST /api/approvals`. Carries only its id.
 */
export interface AuraApprovalRequest {
  type: 'aura.approval.request';
  requestId: string;
  approvalId: string;
}

/**
 * `aura.approval.result`: `ok` when the owner approved. `error` is a closed
 * code such as `denied`, `expired`, `cancelled` or `unavailable`.
 */
export interface AuraApprovalResult {
  type: 'aura.approval.result';
  requestId: string;
  approvalId: string;
  ok: boolean;
  error?: string;
  /** D102: the owner's optional words with a denial (`error: 'denied'`). Grants nothing. */
  feedback?: string;
}

/**
 * `aura.user.confirm.request` (D49, `osClient.user.confirm`): the app asks
 * the owner to confirm the `user.confirm` approval it created with
 * `POST /api/approvals`. The Shell's dialog names the verified app from its
 * own read of that approval; `fresh` also asks for the password, which only
 * the Shell ever sees. `level` is a hint: the approval's own level counts.
 */
export interface AuraUserConfirmRequest {
  type: 'aura.user.confirm.request';
  requestId: string;
  approvalId: string;
  level?: AuraApprovalLevel;
}

/**
 * `aura.user.confirm.result`: only whether the owner confirmed, and then the
 * single-use approval id the app's server presents (consumed once). Never a
 * password or a session. D102: `feedback`, only on a no, is the owner's own
 * optional message typed with Deny.
 */
export interface AuraUserConfirmResult {
  type: 'aura.user.confirm.result';
  requestId: string;
  confirmed: boolean;
  approvalId?: string;
  feedback?: string;
}

// ── ASI payloads (ADR 0043) ─────────────────────────────────────────────────
// Shapes of `value` and `refusal` are the ASI contract's (`@aura/core/asi`);
// this file stays import-free, so they are typed loosely here.

/**
 * `aura.asi.request`: one ASI operation for the app in the sending window.
 * `ticket` is the single-use ticket the kernel issued this app instance for
 * exactly this operation (`POST /_aura/os/api/os/asi/ticket/<operation>`).
 * The Shell fixes the interface to `asi`; it never forwards anything else.
 */
export interface AuraAsiRequest {
  type: 'aura.asi.request';
  requestId: string;
  operation: string;
  params?: Record<string, unknown>;
  ticket: string;
}

/** `aura.asi.result`: the provider's answer, or a refusal with a stable `code`. */
export interface AuraAsiResult {
  type: 'aura.asi.result';
  requestId: string;
  ok: boolean;
  value?: unknown;
  refusal?: { code: string; category: string; message: string };
}

/**
 * What `/_aura/runtime.js` starts from, and the one source of a page's runtime
 * identity (app, instance, activity) and theme for the SDK. Contains no credential.
 */
export interface AuraRuntimeBootstrap {
  channelVersion: typeof AURA_CHANNEL_VERSION;
  appId: string;
  instanceId: string;
  /** Null for a document that isn't an Activity window. */
  activityId: string | null;
  /** The Activity's in-window back stack, oldest first, as `{ path, title }`. Empty without one. */
  activityHistory: Array<{ path: string; title?: string }>;
  label: string;
  slot: number;
  /** The exact origin the channel accepts shell messages from. */
  shellOrigin: string;
  /** This App Host's own origin. */
  appOrigin: string;
  /** Always `/_aura/os/`, same-origin. */
  gatewayBase: string;
  theme: {
    themeId: string;
    themeIdDark: string;
    themeIdLight: string;
    colorMode: 'light' | 'dark' | 'auto';
    resolvedMode: 'light' | 'dark';
    /** The app's manifest `themeStrategy`. */
    strategy: 'inherit' | 'themed' | 'override';
    /** The active theme's design framework. */
    framework: { id: string; version: string };
  };
  keymap: {
    /** Combos the shell intercepts, as in `aura.key.claim`. */
    claims: string[];
    /** Action id to combo, as in `aura.keymap.changed`. */
    bindings: Record<string, string>;
  };
  /** Relay console output to the shell. */
  consoleRelay: boolean;
}
