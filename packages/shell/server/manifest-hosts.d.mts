export interface ManifestHostApp {
  manifest: { id: string; name?: string; hosts?: ReadonlyArray<{ name: string; service?: string; port?: number }> };
  instances?: ReadonlyArray<unknown>;
}
export interface ManifestHostReading<A extends ManifestHostApp = ManifestHostApp> {
  app: A;
  host: NonNullable<A['manifest']['hosts']>[number];
  slot: number;
}
export function manifestHostReadings<A extends ManifestHostApp>(apps: readonly A[] | null | undefined, label: string): ManifestHostReading<A>[];
export function resolveManifestHost<A extends ManifestHostApp>(apps: readonly A[] | null | undefined, label: string): ManifestHostReading<A> | null;
export function manifestHostLabel(name: string, slot: number): string | null;
/** The session roles that may sign in to a manifest host: the owner only for the alpha. */
export const MANIFEST_HOST_SIGN_IN_ROLES: readonly string[];
export function manifestHostSignInAllowed(role: unknown): boolean;
export function manifestHostSlot(
  registry: Pick<import('@aura/core').AppHostRegistry, 'listForApp'>,
  appId: string,
  slotNo: number,
  isLive: (instanceId: string) => boolean,
): Promise<{ record: import('@aura/core').AppHostRecord; slot: import('@aura/core').AppHostSlotAssignment } | null>;
