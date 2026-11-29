/**
 * Pure helpers about OCI image references and oras error output (Foundation, a
 * leaf: no imports). Moved from nexus/RegistryAuth.ts (Phase 7a-int) so the
 * runtime side (SidecarManager) reads them without importing nexus.
 */

const AUTH_FAILURE = /\b401\b|unauthori[sz]ed|authentication required|denied: requested access|basic credential not found|invalid username\/password/i;
const FORBIDDEN = /\b403\b|\bforbidden\b|denied: requested access/i;

/** Is this oras error output a rejected / missing login (or a refused action)? */
export function isAuthFailure(output: string): boolean {
  return AUTH_FAILURE.test(output) || FORBIDDEN.test(output);
}

/** Why oras was turned away: no / wrong login, or a login without the right. */
export function authFailureReason(output: string, hadLogin: boolean): 'rejected' | 'missing' | 'forbidden' {
  if (!hadLogin) return 'missing';
  return FORBIDDEN.test(output) && !/\b401\b|unauthori[sz]ed|authentication required|basic credential not found|invalid username/i.test(output)
    ? 'forbidden' : 'rejected';
}

/**
 * Registry host and repository path of an image reference, as the docker CLI
 * reads it: the first component is a host when it has a `.` or `:` or is
 * `localhost`, else the image is on Docker Hub. The tag / digest is dropped.
 */
export function parseImageRef(image: string): { host: string; repository: string } {
  const ref = image.replace(/^oci:\/\//, '').replace(/@.*$/, '');
  const slash = ref.indexOf('/');
  const first = slash < 0 ? '' : ref.slice(0, slash);
  const isHost = !!first && (first.includes('.') || first.includes(':') || first === 'localhost');
  const host = isHost ? first : 'docker.io';
  let repository = isHost ? ref.slice(slash + 1) : ref;
  const colon = repository.lastIndexOf(':');
  if (colon > repository.lastIndexOf('/')) repository = repository.slice(0, colon);
  if (!isHost && !repository.includes('/')) repository = `library/${repository}`;
  return { host, repository };
}
