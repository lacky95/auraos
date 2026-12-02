/**
 * User-registered (custom) interfaces: external endpoints the OS lists next
 * to app interfaces. The KV key `os/interfaces` is the only copy and this
 * module owns it; the registry's custom layer is a projection of it, hydrated
 * by `bootSystem()` (D98 R2, Phase 6 K) and refreshed after every write.
 *
 * R1 (D98/D99): the store is the one writer of that layer. `bootSystem()`
 * builds it over the registry's writer (`createCustomInterfaceStore`) and
 * hands it to the facade; the shell writes through `saveCustomInterfaces` on
 * the facade, never the registry itself.
 */
import { defaultKv } from '@aura/kv-store';
import { CustomInterfaceSchema, type CustomInterface } from '../types/manifest.js';
import type { InterfaceRegistryWriter } from './types.js';
import { safeParse3 } from '../types/zodCompat.js';

export const CUSTOM_INTERFACES_KEY = { ns: 'os', key: 'interfaces' } as const;

export async function loadCustomInterfaces(): Promise<CustomInterface[]> {
  const kv = defaultKv();
  try {
    const raw = await kv.getValue<unknown[]>(CUSTOM_INTERFACES_KEY.ns, CUSTOM_INTERFACES_KEY.key);
    // Re-validate on read: a hand-edited or stale entry is skipped, never fatal.
    return (raw ?? []).flatMap((e) => {
      const p = safeParse3(CustomInterfaceSchema, e);
      return p.success ? [p.data] : [];
    });
  } finally {
    await kv.close().catch(() => undefined);
  }
}

export async function saveCustomInterfaces(entries: CustomInterface[]): Promise<void> {
  const kv = defaultKv();
  try {
    await kv.set(CUSTOM_INTERFACES_KEY.ns, CUSTOM_INTERFACES_KEY.key, entries);
  } finally {
    await kv.close().catch(() => undefined);
  }
}

/** The custom-interface store: the KV record and the registry's custom layer, written together. */
export interface CustomInterfaceStore {
  /** Boot (D98 R2): the registry's custom layer from the record. */
  hydrate(): Promise<void>;
  /** Persist the whole list, then refresh the custom layer from it. */
  save(entries: CustomInterface[]): Promise<void>;
}

export function createCustomInterfaceStore(writer: Pick<InterfaceRegistryWriter, 'setCustom'>): CustomInterfaceStore {
  return {
    async hydrate() { writer.setCustom(await loadCustomInterfaces()); },
    async save(entries) {
      await saveCustomInterfaces(entries);
      writer.setCustom(entries);
    },
  };
}
