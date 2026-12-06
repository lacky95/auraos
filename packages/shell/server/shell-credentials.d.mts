export function stripCookies(value: string, names: ReadonlySet<string>): string | null;
export function stripSessionCookie(value: string): string | null;
export const AURA_AUTHORIZATION_HEADER: 'x-aura-authorization';
export function stripShellCredentials<T>(headers: T, surface: string): T;
export function duplicateCredentialHeaders(rawHeaders: readonly string[] | null | undefined): boolean;
export function dropServiceWorkerScope(response: Response): Response;
