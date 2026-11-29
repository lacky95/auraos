/**
 * The owner's choices in an approval dialog (D112 N, Q1), validated on the
 * server. The dialog is a convenience; these functions are the check: the
 * approve route runs them against the record, never against what the page
 * says was offered.
 */
import {
  EXPIRY_DURATION_MS, EXPIRY_OPTIONS, MIN_CUSTOM_EXPIRY_MS,
  type ApprovalChoice, type ApprovalChoices, type ExpiryChoice, type ExpiryOption,
} from './types.js';

export class ApprovalChoiceError extends Error {
  constructor(readonly code: 'items-required' | 'item-not-requested' | 'invalid-items' | 'invalid-expiry' | 'expiry-in-past', message: string) {
    super(message);
    this.name = 'ApprovalChoiceError';
  }
}

export const isExpiryOption = (x: unknown): x is ExpiryOption =>
  typeof x === 'string' && (EXPIRY_OPTIONS as readonly string[]).includes(x);

/**
 * The time an expiry choice ends at (ms since the epoch), or null for Never.
 * `custom` needs `at` at least MIN_CUSTOM_EXPIRY_MS ahead of `now`. Throws
 * ApprovalChoiceError on anything else.
 */
export function resolveExpiry(choice: unknown, now: number): number | null {
  if (!choice || typeof choice !== 'object') throw new ApprovalChoiceError('invalid-expiry', 'choose an expiry');
  const { option, at } = choice as Partial<ExpiryChoice>;
  if (!isExpiryOption(option)) throw new ApprovalChoiceError('invalid-expiry', `expiry must be one of ${EXPIRY_OPTIONS.join(', ')}`);
  if (option === 'never') return null;
  if (option === 'custom') {
    if (typeof at !== 'number' || !Number.isFinite(at)) throw new ApprovalChoiceError('invalid-expiry', 'a custom expiry needs a date and time');
    if (at < now + MIN_CUSTOM_EXPIRY_MS) throw new ApprovalChoiceError('expiry-in-past', 'a custom expiry must be at least a minute from now');
    return Math.floor(at);
  }
  return now + EXPIRY_DURATION_MS[option];
}

/**
 * The items the owner kept: a non-empty subset of `requested`, sorted and
 * unique. An unrequested item, a duplicate trick or an empty set throws.
 */
export function chosenSubset(requested: readonly string[], chosen: unknown): string[] {
  if (!Array.isArray(chosen) || !chosen.every((c) => typeof c === 'string')) {
    throw new ApprovalChoiceError('invalid-items', 'items must be a list of the requested names');
  }
  const allowed = new Set(requested);
  const out = [...new Set(chosen as string[])].sort();
  if (out.length === 0) throw new ApprovalChoiceError('items-required', 'keep at least one item ticked to approve');
  const extra = out.find((c) => !allowed.has(c));
  if (extra !== undefined) throw new ApprovalChoiceError('item-not-requested', `"${extra}" was not requested; a new request is needed to add it`);
  return out;
}

/**
 * The owner's whole choice for an approval whose display offered `offered`:
 * the kept items (when items were offered) and the expiry (when one was).
 */
/** An expiry the dialog offered (never one it left out), resolved on the server. */
function offeredExpiry(options: readonly string[], choice: unknown, now: number): number | null {
  const option = choice && typeof choice === 'object' ? (choice as Partial<ExpiryChoice>).option : undefined;
  if (typeof option !== 'string' || !options.includes(option)) {
    throw new ApprovalChoiceError('invalid-expiry', `expiry must be one of the offered ${options.join(', ')}`);
  }
  return resolveExpiry(choice, now);
}

export function validateChoice(
  offered: ApprovalChoices, requestedItems: readonly string[], choice: unknown, now: number,
): { items?: string[]; expiresAt?: number | null } {
  const c = (choice && typeof choice === 'object' ? choice : {}) as ApprovalChoice;
  return {
    ...(offered.items ? { items: chosenSubset(requestedItems, c.items) } : {}),
    ...(offered.expiry ? { expiresAt: offeredExpiry(offered.expiry.options, c.expiry, now) } : {}),
  };
}
