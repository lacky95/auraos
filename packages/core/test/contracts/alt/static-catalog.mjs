// The static-file alternative of the Interface Registry's read contract
// (R1, D98/D99; plan §5: "the static-file alternative passing it"). A second,
// independent implementation of `InterfaceCatalog {list, resolve, consumers,
// snapshot}` (core/src/interfaces/types.ts), with no writer: it reads one JSON
// document once (the declarations, the custom entries and which instance
// serves what) and reads liveness through the instance lookup port on every
// call. It shares no code with the built-in `InterfaceRegistry` beyond the
// manifest kind helpers and this system's id, so a green suite shows the
// contract is implementable from its description, not only by the class.
//
//   document = { declared: [{ appId, provides[], consumes[], hosts[] }],
//                custom: CustomInterface[],
//                served: [{ instanceId, instance, provides[] }] }

import { readFileSync } from 'node:fs';
import { INTERFACE_PATH_KINDS, normalizeKind } from '../../../dist/types/manifest.js';
import { localSystemId } from '../../../dist/system/systemIdentity.js';

const DEAD = new Set(['error', 'destroying', 'destroyed']);
const up = (i) => i.port !== null && !DEAD.has(i.state);
const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

function urlFor(target, kind, address) {
  if (kind === 'os/kv') return `/api/kv/${address.replace(/^\/+/, '')}`;
  if (kind === 'os/event') return `/api/apps/events?topics=${encodeURIComponent(address)}`;
  return `/api/proxy/${target}${address}`;
}

function rank(v) {
  if (v.scope === 'app') return v.status === 'live' ? 1.5 : 1.75;
  if (v.status === 'live') return v.state === 'resumed' ? 0 : 1;
  return { down: 2, external: 2.5 }[v.status] ?? 3;
}
const byRank = (a, b) => rank(a) - rank(b) || cmp(a.id, b.id) || cmp(a.instanceId ?? '', b.instanceId ?? '');

export class StaticInterfaceCatalog {
  /** @param file the JSON document; @param lookupInstance the instance table (the lifecycle's lookup port) */
  constructor(file, lookupInstance) {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    this.declared = doc.declared ?? [];
    this.custom = doc.custom ?? [];
    // The pool guard, applied when the file is read: a warm-pool or preview instance never claims an address.
    this.served = (doc.served ?? []).filter(({ instance }) => !instance.inPool && !instance.preview);
    this.lookup = lookupInstance;
    let systemId;
    try { systemId = localSystemId(); } catch { /* left out, never an error */ }
    this.system = systemId ? { systemId } : {};
  }

  base(appId, iface) {
    return {
      id: `${appId}/${iface.name}`, ...this.system, appId, name: iface.name, kind: iface.kind, version: iface.version, address: iface.address,
      ...(iface.description ? { description: iface.description } : {}),
      ...(iface.schema ? { schema: iface.schema } : {}),
      ...(iface.permission ? { permission: iface.permission } : {}),
    };
  }

  list(filter = {}) {
    const views = [];
    const upApps = new Set();
    for (const { instanceId, instance: recorded, provides } of this.served) {
      const inst = this.lookup(instanceId) ?? recorded;
      const isUp = up(inst);
      if (isUp) upApps.add(inst.appId);
      for (const iface of provides) {
        views.push({
          ...this.base(inst.appId, iface), source: 'manifest', status: isUp ? 'live' : 'down', instanceId, state: inst.state,
          ...(isUp ? { url: urlFor(instanceId, iface.kind, iface.address) } : {}),
        });
      }
    }
    const app = (appId) => (upApps.has(appId) ? 'live' : 'catalog');
    for (const { appId, provides = [], hosts = [] } of this.declared) {
      for (const iface of provides) {
        if (INTERFACE_PATH_KINDS.has(iface.kind)) {
          views.push({ ...this.base(appId, iface), source: 'manifest', scope: 'app', status: app(appId), url: urlFor(appId, iface.kind, iface.address) });
        } else {
          views.push({ ...this.base(appId, iface), source: 'manifest', status: 'catalog' });
        }
      }
      for (const h of hosts) {
        views.push({
          id: `${appId}/${h.name}`, ...this.system, appId, name: h.name, kind: 'http/host', version: '1', address: h.name,
          ...(h.description ? { description: h.description } : {}),
          source: 'manifest', scope: 'app', status: app(appId),
          url: `/api/apps/${encodeURIComponent(appId)}/hosts/${encodeURIComponent(h.name)}`,
        });
      }
    }
    for (const c of this.custom) views.push({ ...this.base('custom', c), source: 'custom', status: 'external', url: c.address });

    // One view per id: an app alias wins (carrying the best instance), else the best-ranked concrete view.
    const groups = new Map();
    for (const v of views) groups.set(v.id, [...(groups.get(v.id) ?? []), v]);
    const out = [];
    for (const g of groups.values()) {
      const alias = g.find((v) => v.scope === 'app');
      const best = g.filter((v) => v.scope !== 'app').sort(byRank)[0];
      if (!alias) { out.push(best); continue; }
      out.push(best?.instanceId ? { ...alias, instanceId: best.instanceId, ...(best.state ? { state: best.state } : {}) } : alias);
    }
    return out.filter((v) =>
      (!filter.kind || v.kind === normalizeKind(filter.kind))
      && (!filter.appId || v.appId === filter.appId)
      && (!filter.name || v.name === filter.name)
      && (!filter.live || v.status === 'live'));
  }

  resolve(ref) {
    let want = ref;
    if (typeof ref === 'string') {
      const slash = ref.lastIndexOf('/');
      want = slash <= 0 ? { name: ref } : { appId: ref.slice(0, slash), name: ref.slice(slash + 1) };
    }
    const found = this.list({ ...(want.appId ? { appId: want.appId } : {}), name: want.name, ...(want.kind ? { kind: want.kind } : {}) })
      .filter((v) => !want.version || v.version === want.version)
      .sort(byRank);
    return found[0] ?? null;
  }

  consumers(filter = {}) {
    const all = this.list();
    const out = [];
    for (const { appId, consumes = [] } of this.declared) {
      if (filter.appId && appId !== filter.appId) continue;
      for (const need of consumes) {
        const matched = all.filter((v) => v.name === need.name && v.kind === normalizeKind(need.kind)
          && (!need.appId || v.appId === need.appId) && (!need.version || v.version === need.version)).sort(byRank);
        const status = matched.some((v) => v.status === 'live') ? 'live' : matched.length > 0 ? 'installed' : 'unmet';
        out.push({ appId, need, status, matches: matched.map((v) => v.id) });
      }
    }
    return out;
  }

  snapshot() {
    return { interfaces: this.list(), consumers: this.consumers() };
  }
}
