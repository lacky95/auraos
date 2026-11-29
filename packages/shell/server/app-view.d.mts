import type { AppAccessError, AppAccessErrorCode, AppAccessErrorContext, AppAccessTargetFacts, AppHostViewClaim, GrantRecord, GrantScope } from '@aura/core';

export const VIEW_PERMISSION: 'apps.view';
export const EMBED_PERMISSION: 'apps.embed';
export type AppAccessLevelPermission = 'apps.view' | 'apps.embed';
export function appProtection(appId: string): string | null;

export interface AppViewDeps {
  access: {
    appAccessTargetRefusal(consumer: string, target: string, facts: AppAccessTargetFacts, ctx?: Omit<AppAccessErrorContext, 'target' | 'consumer' | 'reason'>): AppAccessError | null;
    appAccessCounts(record: { appScope?: string; installationId?: string | null; scope?: GrantScope } | null, consumer: { scope?: string; installationId: string | null }, targetInstallationId: string | null): boolean;
  };
  manifest(appId: string): AppAccessTargetFacts['manifest'];
  scope(appId: string): string | undefined;
  trustedSystemCopy(appId: string): boolean;
  installation(appId: string): Promise<string | null>;
  grant(consumer: string, target: string, permission?: AppAccessLevelPermission): Promise<GrantRecord | null>;
  ownerLive(userId: string): Promise<boolean>;
  labels(appId: string, installationId: string | null): Promise<string[]>;
}

export interface AppView {
  targetFacts(appId: string): AppAccessTargetFacts;
  targetRefusal(consumer: string, target: string, ctx?: Omit<AppAccessErrorContext, 'target' | 'consumer' | 'reason'>): AppAccessError | null;
  declares(consumer: string, permission?: AppAccessLevelPermission): boolean;
  binding(appId: string): Promise<{ scope: string | undefined; installationId: string | null }>;
  accessLive(permission: AppAccessLevelPermission, claim: AppHostViewClaim | undefined, userId: string, target: { appId: string; installationId: string }): Promise<boolean>;
  viewLive(view: AppHostViewClaim | undefined, userId: string, target: { appId: string; installationId: string }): Promise<boolean>;
  consumerLabels(embed: import('@aura/core').AppHostEmbedBinding, target: { appId: string; installationId: string }): Promise<string[]>;
  isOwner(userId: string): Promise<boolean>;
  embedStands(embed: import('@aura/core').AppHostEmbedBinding, target: { appId: string; installationId: string }): Promise<boolean>;
}

export interface GrantFollower {
  follow(by: string, stillLive: () => unknown, end: () => void): () => void;
  size(): number;
}
export function createGrantFollower(on: (fn: (ev: { subjectKind?: string; subjectId?: string; permission?: string }) => void) => () => void): GrantFollower;
export function liveGrantFollower(): Promise<GrantFollower>;

export function createAppView(deps: AppViewDeps): AppView;
export function liveAppView(): Promise<AppView>;
export function viewRefusalBody(code: AppAccessErrorCode, ctx: AppAccessErrorContext): Promise<{ status: number; body: import('@aura/core').AuraErrorBody }>;
export function browserShaped(headers: Record<string, string | string[] | undefined>): boolean;

export function sweepEmbedLabels(consumer: string, deps: {
  view: AppView;
  listEmbedLabels(installationId: string): Promise<Array<{ label: string; binding: import('@aura/core').AppHostEmbedBinding }>>;
  retireEmbedLabel(label: string): Promise<boolean>;
  retryLater?(consumer: string): void;
}): Promise<string[]>;
export function watchEmbedLabels(deps?: {
  bus: { on(ev: 'permissions:changed', fn: (e: any) => void): unknown; off(ev: 'permissions:changed', fn: (e: any) => void): unknown };
  view: AppView;
  registry: () => { listEmbedLabels(id: string): Promise<Array<{ label: string; binding: import('@aura/core').AppHostEmbedBinding }>>; retireEmbedLabel(label: string): Promise<boolean> };
  swept?: (done: Promise<string[]>) => void;
  retryMs?: number;
} | null): Promise<() => void>;
