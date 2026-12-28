/**
 * Motion preference for script-driven movement. CSS covers its own
 * animations with `prefers-reduced-motion`; a `scrollTo({ behavior })` call
 * doesn't see that, so scripts ask here.
 */
const query = typeof window !== 'undefined' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

export function reducedMotion(): boolean {
  return query?.matches ?? false;
}

/** 'smooth', or 'auto' when the user asked for less motion. */
export function scrollMotion(): ScrollBehavior {
  return reducedMotion() ? 'auto' : 'smooth';
}
