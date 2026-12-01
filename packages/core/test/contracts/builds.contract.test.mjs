// The builds contract suite (Phase 8 D4) against the built-in service
// (`createBuildService`) and the D106 `builder` port (`runtimeBuilder`), over
// a fake builder, fake instance and catalog ports and temp app dirs: no
// AppManager, no Docker, no Valkey.
// The cases call `test()` in this file (no delegating entry in tools/test-expectations.json).
// Run via: node tools/run-tests.mjs --only=core

import { after, test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildsContractCases } from './builds/suite.mjs';
import { createBuildService, runtimeBuilder } from '../../dist/builds/index.js';
import { OsEventBus } from '../../dist/ipc/OsEventBus.js';

const ROOT = mkdtempSync(join(tmpdir(), 'aura-builds-contract-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;

function fakes() {
  const root = join(ROOT, `c${++n}`);
  mkdirSync(root);
  const f = {
    root, apps: new Map(), instances: new Map(), tools: new Map(), sidecarRefreshes: [], gc: [], builds: [], builderLimits: [],
    adoption: { pending: false }, hold: null, refuse: null, result: { ok: true, output: '' },
  };
  const run = (op) => async (req) => {
    f.builds.push({ op, ...req });
    if (f.hold) await f.hold;
    return f.result;
  };
  const group = { build: run('build'), provision: run('provision') };
  f.app = (id, files = {}, extra = {}) => {
    const appDir = join(root, 'apps', id);
    mkdirSync(appDir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      if (content === null) mkdirSync(join(appDir, name), { recursive: true });
      else writeFileSync(join(appDir, name), content);
    }
    const m = { id, name: id, entrypoint: 'server.mjs', tools: [], scopeId: 'user', appDir, ...extra };
    f.apps.set(id, m);
    return m;
  };
  f.ports = {
    builder: (limits) => {
      f.builderLimits.push(limits);
      if (f.refuse) throw f.refuse;
      return group;
    },
    catalog: {
      getManifest: (id) => f.apps.get(id),
      getManifests: () => [...f.apps.values()],
      effectiveManifest: (id) => f.apps.get(id),
    },
    lifecycle: {
      getInstance: (id) => [...f.instances.values()].flat().find((i) => i.instanceId === id),
      getInstancesByApp: (appId) => f.instances.get(appId) ?? [],
      getAllInstances: () => [...f.instances.values()].flat(),
      instanceHome: () => null,
      toolsOf: (id) => {
        const t = f.tools.get(id);
        if (t instanceof Error) throw t;
        return t;
      },
      refreshSidecarTools: (id) => { f.sidecarRefreshes.push(id); },
      adoptionPending: () => f.adoption.pending,
      collectGarbage: async (cause) => { f.gc.push(cause); },
    },
    paths: { toolchainDir: join(root, 'toolchain'), baseRootfs: join(root, 'rootfs'), dataDir: join(root, 'data') },
  };
  return f;
}

function events() {
  const list = [];
  const fn = (ev) => list.push(ev);
  OsEventBus.on('app:build', fn);
  return { list, stop: () => OsEventBus.off('app:build', fn) };
}

// The cases call `test()` here (not in suite.mjs), so the runner attributes them to this file.
const { cases, finish } = buildsContractCases((ports) => createBuildService(ports), fakes, { runtimeBuilder, events });
for (const c of cases) test(c.title, c.opts, c.fn);
finish();
