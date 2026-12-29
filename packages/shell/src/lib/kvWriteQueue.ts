/**
 * Run writes to one KV document one after another, so a read-check-write
 * (the KV route's `ifUpdatedAt`, a shell delete moving windows) can't
 * interleave with another request's. `id` names the document as stored
 * (`<namespace>:<key>`).
 *
 * On globalThis: a rebuilt module (shell-watch) must share the queue with the
 * old one. The pin is the KV route's existing `__auraKvPutQueue`, moved here
 * so the shell's workspaces writers (lib/shellWorkspaces.ts) share it.
 */
const g = globalThis as { __auraKvPutQueue?: Map<string, Promise<unknown>> };
const putQueue = (g.__auraKvPutQueue ??= new Map());

export function serializedKvWrite<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = putQueue.get(id) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  putQueue.set(id, tail);
  void tail.then(() => { if (putQueue.get(id) === tail) putQueue.delete(id); });
  return run;
}
