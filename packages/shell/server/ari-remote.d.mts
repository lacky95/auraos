import type { Server } from 'node:http';

export const ARI_REMOTE_PATH: RegExp;
export const ARI_REMOTE_SUBPROTOCOL: string;
export interface AriRemoteDeps {
  hub(): Promise<{ accept(conn: unknown, opts: { claimOperatorCode(code: string, subject: string): Promise<boolean> }): void }>;
  claimOperatorCode(code: string, subject: string): Promise<boolean>;
  report(observation: unknown): void;
}
export const liveAriRemoteDeps: AriRemoteDeps;
export function attachAriRemote(httpServer: Server, deps?: AriRemoteDeps): unknown;
