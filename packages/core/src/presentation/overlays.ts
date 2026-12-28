/**
 * The Shell Overlay API contract (owner, 2026-12-23: Shell Overlay API and UI
 * Anchoring, a complete and reusable platform capability): what an app may ask
 * the shell to draw over the desktop, validated before anything is drawn.
 *
 * An app describes an overlay; the shell draws it. The shell keeps control of
 * position and size, stacking, focus and input, ownership, visibility,
 * dismissal, lifecycle and cleanup, and every security-sensitive layer: an app
 * overlay is attributed to its app, sits on the `appOverlay` layer and is
 * paused under any security, system or lock surface (shell
 * lib/presentation/arbiter.ts). This module is data only: the schema, the
 * types and the limits, shared by the shell's server (lib/overlays/service.ts),
 * which validates every create and update with it, and the docs.
 *
 * Three content modes, one contract for position, anchoring, ownership,
 * permission and lifecycle:
 *   - `native`: structured content the shell renders itself (title, markdown
 *     body, buttons, a step counter). The simplest path, and the recommended one.
 *   - `html`: passive HTML, sanitized by the shell on every create and update
 *     and again where it is drawn (shell lib/presentation/overlays/sanitize.ts),
 *     rendered in a closed shadow root. No script, no event handler, no form.
 *   - `frame`: a page of the app's own App Host in a sandboxed frame, which
 *     talks to the shell only through `aura.overlay.*` messages (AuraChannel).
 *
 * Permission: `shell.overlays`, requested in the manifest AND granted by the
 * owner (core auth GrantStore PRIVILEGED_PERMISSIONS). Anchor ids are a public
 * contract and need no permission of their own. Holding `shell.overlays` gives
 * no flight, DOM, introspection or interaction right. Reserved for later and
 * not implemented: `shell.anchors.read`, `shell.introspection.read`,
 * `shell.interaction`.
 *
 * Presentation contracts sector: outside the kernel boundary (dep-check
 * `kernel-presentation`); no kernel sector imports it at runtime.
 */
import { z } from 'zod';

/** The permission an app needs (owner-granted, like `shell.flight`). */
export const OVERLAYS_PERMISSION = 'shell.overlays';

/**
 * Permission names kept for a later stage of the overlay work (owner,
 * 2026-12-23). Named here and in the docs only: none exists, none is granted,
 * and `shell.overlays` implies none of them.
 */
export const RESERVED_OVERLAY_PERMISSIONS = Object.freeze([
  'shell.anchors.read', 'shell.introspection.read', 'shell.interaction',
] as const);

// ── limits ─────────────────────────────────────────────────────────────────

export const OVERLAY_LIMITS = Object.freeze({
  /** Live overlays of one app instance at a time. */
  perInstance: 8,
  /** Native content: title, body and button labels together, UTF-8 bytes. */
  nativeBytes: 4 * 1024,
  /** HTML content, UTF-8 bytes, before sanitizing. */
  htmlBytes: 32 * 1024,
  /** Frame content: the smallest and largest width and height, CSS px. */
  frameMin: 120,
  frameMax: 640,
  /** Creates, updates and removes of one instance: at most `rateMax` per `rateWindowMs`. */
  rateMax: 30,
  rateWindowMs: 10_000,
  /** `ttlMs` bounds. */
  ttlMinMs: 1_000,
  ttlMaxMs: 60 * 60 * 1000,
  titleChars: 120,
  buttons: 4,
  buttonLabelChars: 40,
  stepTotal: 50,
  /** Offsets and absolute rects, CSS px. */
  offsetMax: 400,
  coordMax: 20_000,
});

// ── vocabulary ─────────────────────────────────────────────────────────────

export const OVERLAY_TYPES = ['highlight', 'spotlight', 'popover', 'arrow', 'banner', 'custom'] as const;
export type OverlayType = typeof OVERLAY_TYPES[number];

export const OVERLAY_PLACEMENTS = [
  'top', 'top-start', 'top-end', 'bottom', 'bottom-start', 'bottom-end', 'left', 'right', 'center',
] as const;
export type OverlayPlacement = typeof OVERLAY_PLACEMENTS[number];

/** Types that point at something (an anchor or an absolute rect): they need a target. */
export const TARGETED_OVERLAY_TYPES: readonly OverlayType[] = ['highlight', 'spotlight', 'arrow'];
/** Types that are content boxes: they need content. */
export const CONTENT_OVERLAY_TYPES: readonly OverlayType[] = ['popover', 'banner', 'custom'];

/**
 * A public shell anchor id (`shell.*`). The shell checks it against its
 * registered public list (shell lib/presentation/anchors.ts SHELL_ANCHOR_IDS,
 * the SDK's SHELL_ANCHORS); here only the form, so core holds no UI names.
 */
export const OVERLAY_ANCHOR_RE = /^shell\.[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){0,3}$/;
const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const GROUP_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

const coord = z.number().finite().min(-OVERLAY_LIMITS.coordMax).max(OVERLAY_LIMITS.coordMax);
const size = z.number().finite().min(0).max(OVERLAY_LIMITS.coordMax);
const off = z.number().finite().min(-OVERLAY_LIMITS.offsetMax).max(OVERLAY_LIMITS.offsetMax);

export const OverlayPlacementSchema = z.enum(OVERLAY_PLACEMENTS);

/** A gap along the placement's axis (a number), or an x/y shift, CSS px. */
export const OverlayOffsetSchema = z.union([off, z.object({ x: off.optional(), y: off.optional() }).strict()]);

export const OverlayPositionSchema = z.union([
  z.object({
    anchor: z.string().regex(OVERLAY_ANCHOR_RE, 'not a shell anchor id (shell.*)'),
    placement: OverlayPlacementSchema.default('bottom'),
    offset: OverlayOffsetSchema.optional(),
    /** Where to go while the anchor is not visible: a viewport placement, or hidden (the default). */
    fallback: z.union([OverlayPlacementSchema, z.literal('hidden')]).optional(),
  }).strict(),
  z.object({
    /** A rect in viewport CSS px. */
    absolute: z.object({ x: coord, y: coord, w: size, h: size }).strict(),
    placement: OverlayPlacementSchema.optional(),
    offset: OverlayOffsetSchema.optional(),
  }).strict(),
  z.object({ viewport: OverlayPlacementSchema, offset: OverlayOffsetSchema.optional() }).strict(),
]);
export type OverlayPosition = z.infer<typeof OverlayPositionSchema>;

export const OverlayButtonSchema = z.object({
  id: z.string().regex(ID_RE),
  label: z.string().trim().min(1).max(OVERLAY_LIMITS.buttonLabelChars),
  primary: z.boolean().optional(),
}).strict();

export const OverlayNativeContentSchema = z.object({
  mode: z.literal('native'),
  title: z.string().trim().min(1).max(OVERLAY_LIMITS.titleChars).optional(),
  /** Markdown, the notification subset (shell lib/notifications/markdown.ts): no raw HTML. */
  body: z.string().max(OVERLAY_LIMITS.nativeBytes).default(''),
  buttons: z.array(OverlayButtonSchema).max(OVERLAY_LIMITS.buttons).default([]),
  step: z.object({
    index: z.number().int().min(1).max(OVERLAY_LIMITS.stepTotal),
    total: z.number().int().min(1).max(OVERLAY_LIMITS.stepTotal),
  }).strict().refine((s) => s.index <= s.total, 'step.index is above step.total').optional(),
}).strict();

export const OverlayHtmlContentSchema = z.object({
  mode: z.literal('html'),
  /** Passive HTML; the shell sanitizes it with a strict allowlist before storing and again before drawing. */
  html: z.string().max(OVERLAY_LIMITS.htmlBytes),
}).strict();

export const OverlayFrameContentSchema = z.object({
  mode: z.literal('frame'),
  /** A path on the app's own App Host (`/tour/step1`), never an address; no query or fragment. */
  path: z.string().min(1).max(512)
    .refine((p) => p.startsWith('/') && !p.startsWith('//') && !/[?#\\\u0000-\u001f\u007f]/.test(p) && !/^\/_aura(\/|$)/.test(p),
      'a path on the app\'s own App Host, starting with one /'),
  width: z.number().int().min(OVERLAY_LIMITS.frameMin).max(OVERLAY_LIMITS.frameMax),
  height: z.number().int().min(OVERLAY_LIMITS.frameMin).max(OVERLAY_LIMITS.frameMax),
}).strict();

export const OverlayContentSchema = z.discriminatedUnion('mode', [
  OverlayNativeContentSchema, OverlayHtmlContentSchema, OverlayFrameContentSchema,
]);
export type OverlayContent = z.infer<typeof OverlayContentSchema>;

function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

/** The UTF-8 size of the text a content carries (what the byte limits count). */
export function overlayContentBytes(c: OverlayContent): number {
  if (c.mode === 'native') return utf8Bytes(c.title ?? '') + utf8Bytes(c.body) + c.buttons.reduce((n, b) => n + utf8Bytes(b.label), 0);
  if (c.mode === 'html') return utf8Bytes(c.html);
  return 0;
}

/**
 * Whether a title claims to be AuraOS or the system (owner, 2026-12-23: app
 * overlays never impersonate trusted system dialogs). Compared after Unicode
 * compatibility folding with zero-width and joiner characters removed, so
 * "Aura​OS" and fullwidth letters count too.
 */
export function overlayTitleImpersonates(title: string): boolean {
  const t = title.normalize('NFKC').replace(/[​-‏⁠-⁤﻿­]/g, '').toLowerCase();
  return /aura[\s._-]*os/.test(t) || /(^|[^a-z0-9])system([^a-z0-9]|$)/.test(t)
    || /(^|[^a-z0-9])(security|owner approval|approval required)([^a-z0-9]|$)/.test(t);
}

export const OverlaySpecSchema = z.object({
  type: z.enum(OVERLAY_TYPES),
  position: OverlayPositionSchema,
  content: OverlayContentSchema.optional(),
  /** Also closes with Esc (default). The attribution chip's close control is always there: the user can always dismiss. */
  dismissible: z.boolean().default(true),
  /** Spotlight only: clicks outside the hole do not reach the desktop. Default false. */
  blockOutside: z.boolean().default(false),
  /** Removed by the shell after this long. */
  ttlMs: z.number().int().min(OVERLAY_LIMITS.ttlMinMs).max(OVERLAY_LIMITS.ttlMaxMs).optional(),
  /** A name for related overlays (the steps of one tour): remove them together. */
  group: z.string().regex(GROUP_RE).optional(),
}).strict().superRefine((s, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  const pos = s.position as Record<string, unknown>;
  if (TARGETED_OVERLAY_TYPES.includes(s.type) && !('anchor' in pos) && !('absolute' in pos)) {
    issue(['position'], `a ${s.type} points at something: give an anchor or an absolute rect`);
  }
  if (CONTENT_OVERLAY_TYPES.includes(s.type) && !s.content) issue(['content'], `a ${s.type} needs content`);
  if (s.type === 'banner') {
    const v = pos['viewport'];
    if (typeof v !== 'string' || !(v.startsWith('top') || v.startsWith('bottom'))) {
      issue(['position'], 'a banner sits at the top or bottom of the screen: { viewport: "top" | "bottom" }');
    }
  }
  if (s.blockOutside && s.type !== 'spotlight') issue(['blockOutside'], 'only a spotlight blocks outside');
  if (s.content?.mode === 'native') {
    if (s.content.title && overlayTitleImpersonates(s.content.title)) {
      issue(['content', 'title'], 'an app overlay may not claim to be AuraOS, the system or a security dialog');
    }
    if (overlayContentBytes(s.content) > OVERLAY_LIMITS.nativeBytes) {
      issue(['content'], `native text is larger than ${OVERLAY_LIMITS.nativeBytes} bytes`);
    }
  }
  if (s.content?.mode === 'html' && overlayContentBytes(s.content) > OVERLAY_LIMITS.htmlBytes) {
    issue(['content', 'html'], `html is larger than ${OVERLAY_LIMITS.htmlBytes} bytes`);
  }
});
export type OverlaySpec = z.infer<typeof OverlaySpecSchema>;
export type OverlaySpecInput = z.input<typeof OverlaySpecSchema>;

/** What PATCH may change. `type` stays; the result is validated as a whole spec again. */
export const OverlayPatchSchema = z.object({
  position: OverlayPositionSchema.optional(),
  content: OverlayContentSchema.nullable().optional(),
  dismissible: z.boolean().optional(),
  blockOutside: z.boolean().optional(),
  ttlMs: z.number().int().min(OVERLAY_LIMITS.ttlMinMs).max(OVERLAY_LIMITS.ttlMaxMs).nullable().optional(),
  group: z.string().regex(GROUP_RE).nullable().optional(),
}).strict();
export type OverlayPatch = z.infer<typeof OverlayPatchSchema>;

// ── records and events ─────────────────────────────────────────────────────

/** Why an overlay is gone. */
export const OVERLAY_REMOVE_REASONS = [
  'removed', 'dismissed', 'force-hidden', 'expired', 'instance-stopped', 'app-removed', 'app-disabled', 'permission-revoked',
] as const;
export type OverlayRemoveReason = typeof OVERLAY_REMOVE_REASONS[number];

/**
 * What the user (or the overlay's own frame) did. `button`: a native
 * button; `action`: an `aura.overlay.action` from the overlay's frame, with
 * a small JSON `data`; `anchor-unavailable` / `anchor-available`: the anchor
 * went out of sight or came back (the overlay fell back or hid meanwhile).
 */
export const OverlayInteractionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('button'), id: z.string().regex(ID_RE) }).strict(),
  z.object({ kind: z.literal('action'), id: z.string().regex(ID_RE), data: z.unknown().optional() }).strict(),
  z.object({ kind: z.literal('anchor-unavailable') }).strict(),
  z.object({ kind: z.literal('anchor-available') }).strict(),
]);
export type OverlayInteractionInput = z.infer<typeof OverlayInteractionSchema>;
export type OverlayInteraction = OverlayInteractionInput & { at: number };

/** Largest `data` of an action, as JSON. */
export const OVERLAY_ACTION_DATA_BYTES = 2048;

/** An overlay as the shell keeps and reports it. Owner = the instance that created it, from its verified identity. */
export interface OverlayRecord {
  id: string;
  appId: string;
  instanceId: string;
  /** The user the instance acts for, when known: only that user's desktop draws it. */
  userId?: string;
  spec: OverlaySpec;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  lastInteraction?: OverlayInteraction;
}

/** `overlay:changed` on the bus (content-free). */
export interface OverlayChangedEvent {
  id: string;
  appId: string;
  instanceId: string;
  change: 'created' | 'updated' | 'removed';
  reason?: OverlayRemoveReason;
}

/** `overlay:interacted` on the bus. Carries the interaction, which the owning app reads anyway. */
export interface OverlayInteractedEvent {
  id: string;
  appId: string;
  instanceId: string;
  interaction: OverlayInteraction;
}
