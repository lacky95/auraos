/**
 * Onboarding content and rendering — pure, no I/O, unit-tested in
 * test/onboarding.test.ts. The runtime halves (setupCard.ts, welcome.ts) feed
 * step states in and send what these functions return as notifications.
 */

import { SETTINGS_APP_ID, TERMINAL_APP_ID } from '../../../server/session-hosts.mjs';

// ─── Setup card ──────────────────────────────────────────────────────────

export type SetupStepId = 'image' | 'sdk' | 'docs';
export type SetupStatus = 'pending' | 'running' | 'done' | 'failed' | 'warn';

export interface SetupStep {
  id: SetupStepId;
  label: string;
  status: SetupStatus;
  /** One line under the label: current build step, error, hint. */
  detail?: string;
  /** 0..1 within this step (the image build reports Step N/M). */
  progress?: number | null;
  /** A failure here doesn't hold up "AuraOS is ready". */
  optional?: boolean;
}

export const SETUP_LABELS: Record<SetupStepId, string> = {
  image:  'App image',
  sdk:    'App registry and SDK',
  docs:   'Aura Docs',
};

const MARK: Record<SetupStatus, string> = {
  pending: '⬜', running: '⏳', done: '✅', failed: '❌', warn: '⚠️',
};

/** Finished for the purpose of "is AuraOS ready". */
export function isSettled(s: SetupStep): boolean {
  return s.status === 'done' || s.status === 'warn' || (s.optional === true && s.status === 'failed');
}

/** Overall 0..1: settled steps count 1, a running step its own fraction. */
export function setupProgress(steps: SetupStep[]): number | null {
  if (!steps.length) return null;
  let sum = 0;
  for (const s of steps) {
    if (isSettled(s)) sum += 1;
    else if (s.status === 'running' && typeof s.progress === 'number') sum += Math.min(Math.max(s.progress, 0), 1);
  }
  return sum / steps.length;
}

/** A required step failed — the card turns into the error view. */
export function failedSteps(steps: SetupStep[]): SetupStep[] {
  return steps.filter((s) => s.status === 'failed' && !s.optional);
}

const oneLine = (s: string, max = 160) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export interface SetupHeadline {
  phase: 'running' | 'failed' | 'ready';
  title: string;
  text: string;
  /**
   * `medium` unless something needs the user: the shell keeps high / urgent
   * pop-ups open and shows them again on every content change after the user
   * closed them — fine for a failure, annoying for a progress bar.
   */
  priority: 'medium' | 'urgent';
}

/** Title, text and priority of the setup card for these steps; `logs`: the host command that shows the shell's log. */
export function setupHeadline(steps: SetupStep[], opts: { firstBoot: boolean; settled: boolean; logs: string }): SetupHeadline {
  const failed = failedSteps(steps);
  if (failed.length) {
    return {
      phase: 'failed',
      title: 'AuraOS setup needs attention',
      text: `${failed.map((s) => s.label).join(', ')} failed. Retry, or see the shell log (\`${opts.logs}\`). Image build log: /api/admin/first-boot?log=1`,
      priority: 'urgent',
    };
  }
  if (opts.settled) {
    const problems = steps.filter((s) => s.optional && (s.status === 'failed' || s.status === 'warn'));
    return {
      phase: 'ready',
      title: 'AuraOS is ready',
      text: problems.length
        ? `Setup is finished. Not everything worked yet — ${problems.map((s) => s.label).join(', ')}; AuraOS tries again on its next start.`
        : 'Setup is finished.',
      priority: 'medium',
    };
  }
  return {
    phase: 'running',
    title: 'Setting up AuraOS',
    text: opts.firstBoot
      ? 'AuraOS is getting ready in the background. You can already look around; apps start as soon as what they need is there.'
      : 'AuraOS is rebuilding the image every app container runs from. Apps start when it is ready.',
    priority: 'medium',
  };
}

export function renderSetupChecklist(steps: SetupStep[]): string {
  return steps.map((s) => {
    const detail = s.detail ? ` — ${oneLine(s.detail)}` : '';
    return `- ${MARK[s.status]} **${s.label}**${detail}`;
  }).join('\n');
}

// ─── Welcome checklist ──────────────────────────────────────────────────

/**
 * The shared admin unlock step is gone with the credential (D50); a recorded
 * `admin` is ignored. D96: no step is about a particular kind of tool or
 * product; a recorded `agent` (the old "install an AI agent") counts as
 * `tools` (welcome.ts), a recorded `login` is ignored.
 */
export type WelcomeStepId = 'tools' | 'theme' | 'firstApp' | 'docs';
export type WelcomeTarget = 'terminal' | 'settings' | 'docs';

export interface WelcomeStep {
  id: WelcomeStepId;
  title: string;
  /** Markdown: what to do, with the command where there is one. */
  how: string;
  target: WelcomeTarget;
}

/** Steps recorded under an older id that count as a current one (D96: `agent` → `tools`). */
const RECORDED_AS: Readonly<Record<string, WelcomeStepId>> = { agent: 'tools' };

/** The current steps a done-record from an older release stands for. */
export function stepsFromOlderRecord(recorded: Readonly<Record<string, unknown>>): Set<WelcomeStepId> {
  const out = new Set<WelcomeStepId>();
  for (const [old, now] of Object.entries(RECORDED_AS)) if (recorded[old]) out.add(now);
  return out;
}

export const WELCOME_STEPS: WelcomeStep[] = [
  {
    id: 'tools', target: 'terminal', title: 'Install the tools you use',
    how: 'In the Terminal: `aura get caps` lists the tools you can install, `aura cap install <tool>` installs one. Logins and settings in your home follow you into every app.',
  },
  {
    id: 'theme', target: 'settings', title: 'Pick a theme',
    how: 'Settings → Theme.',
  },
  {
    id: 'firstApp', target: 'terminal', title: 'Build your first app',
    how: 'In the Terminal: `aura dev new`.',
  },
  {
    id: 'docs', target: 'docs', title: 'Read the docs',
    how: 'Aura Docs explains apps, sidecars, mounts and the `aura` CLI.',
  },
];

export const TARGET_APP: Record<WelcomeTarget, string> = {
  terminal: TERMINAL_APP_ID,
  settings: SETTINGS_APP_ID,
  docs:     'com.aura.docs',
};

const TARGET_LABEL: Record<WelcomeTarget, string> = {
  terminal: 'Open Terminal',
  settings: 'Open Settings',
  docs:     'Open Docs',
};

export const HIDE_BUTTON_ID = 'hide';
/** Button id for a target: `open-terminal`, `open-settings`, `open-docs`. */
export const openButtonId = (t: WelcomeTarget) => `open-${t}`;

/** The app a button id opens, or null (Hide, unknown ids). */
export function appForButton(componentId: string | undefined): string | null {
  if (!componentId?.startsWith('open-')) return null;
  const t = componentId.slice(5) as WelcomeTarget;
  return TARGET_APP[t] ?? null;
}

export interface WelcomeView {
  title: string;
  text: string;
  allDone: boolean;
  components: Array<
    | { kind: 'markdown'; id: string; text: string }
    | { kind: 'button'; id: string; label: string; variant: 'primary' | 'secondary' | 'tertiary' }
  >;
}

/**
 * The welcome card for a set of done steps. `available` limits the buttons to
 * apps that are installed and enabled (a step whose app is missing still shows
 * its how-to, just without a button).
 */
export function renderWelcome(done: ReadonlySet<WelcomeStepId>, available: ReadonlySet<WelcomeTarget>): WelcomeView {
  const open = WELCOME_STEPS.filter((s) => !done.has(s.id));
  const count = WELCOME_STEPS.length - open.length;
  if (!open.length) {
    return {
      title: "You're all set",
      text: 'Every getting-started step is done. Have fun with AuraOS!',
      allDone: true,
      components: [],
    };
  }
  const list = WELCOME_STEPS.map((s) => (done.has(s.id)
    ? `- [x] ~~${s.title}~~`
    : `- [ ] **${s.title}** — ${s.how}`)).join('\n');
  // One button per distinct target still needed, in checklist order.
  const targets: WelcomeTarget[] = [];
  for (const s of open) if (available.has(s.target) && !targets.includes(s.target)) targets.push(s.target);
  return {
    title: 'Welcome to AuraOS',
    text: `Getting started: ${count} of ${WELCOME_STEPS.length} done. Steps tick off by themselves.`,
    allDone: false,
    components: [
      { kind: 'markdown', id: 'steps', text: list },
      ...targets.map((t, i) => ({
        kind: 'button' as const, id: openButtonId(t), label: TARGET_LABEL[t],
        variant: (i === 0 ? 'primary' : 'secondary') as 'primary' | 'secondary',
      })),
      { kind: 'button', id: HIDE_BUTTON_ID, label: 'Hide checklist', variant: 'tertiary' },
    ],
  };
}
