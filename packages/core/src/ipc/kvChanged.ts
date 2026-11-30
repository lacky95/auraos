/**
 * `kv:changed`: a KV value changed (the `/api/kv` proxy, the lock screen, the desktop session, the kernel's
 * own OS-namespace writes). One emitter for every writer, so the event has one owner (core/ipc; D97 A2,
 * Phase 8 8.B); the writers decide when, this emits.
 */
import { OsEventBus, type OsEvents } from './OsEventBus.js';

export function emitKvChanged(change: OsEvents['kv:changed']): void {
  OsEventBus.emit('kv:changed', change);
}
