/**
 * The build ceilings (leaf: no imports). One source for the kernel's own bounds and for a client
 * that waits on them: `aura nexus app install|update` keeps its synchronous call open as long as
 * the kernel may build (INSTALL_CEILING_MS), never shorter.
 */

/** The aura-base image build (BaseImage): a first install on a fresh system may need it. */
export const BASE_IMAGE_BUILD_TIMEOUT_MS = 30 * 60_000;

/**
 * Absolute ceiling on provisioning, so a wedged install still fails rather
 * than hanging a start forever. Generous on purpose: this bounds a cold
 * dependency install on a slow link, not a health check.
 */
export const PROVISION_TIMEOUT_MS = 15 * 60_000;

/** The longest an install or update may legitimately take in the kernel: a base build plus provisioning. */
export const INSTALL_CEILING_MS = BASE_IMAGE_BUILD_TIMEOUT_MS + PROVISION_TIMEOUT_MS;
