// Docker socket holders and the SELinux label exceptions E1-E3 (owner approval 2026-12-07: temporary alpha
// compatibility, no new socket holders, no expansion to workloads, no blanket gate relaxation).
// Retirement criteria: /docs/alpha/security-model "Temporary SELinux label exceptions (E1-E3)"; ADR
// ~/aura-work/beta/RUNTIME-HOST-SECURITY-EXTENSIBILITY.md section 8.
//   a) label=disable only at the approved, pinned holder sites; the allowlist rows are exactly these;
//   b) the Docker socket holders and references are a closed list: a new one fails;
//   c) every label=disable row and site carries the marker and the reference;
//   d) the runtime, app manager and app builder have no SELinux label option;
//   G2) an allowlist row covers only the privilege kinds it names;
//   G1) a new Docker call site in the kernel fails dep-check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const { main } = await import(join(ROOT, 'tools/security-check.mjs'));
const MARKER = 'TEMPORARY ALPHA COMPATIBILITY (owner-approved E1/E2/E3, 2026-12-07)';
const DOC_REF = '/docs/alpha/security-model';
const ADR_REF = 'RUNTIME-HOST-SECURITY-EXTENSIBILITY.md section 8';

async function gate(root, extra = []) {
  const lines = [];
  const code = await main([`--root=${root}`, '--only=patterns', '--json', ...extra], (s) => { lines.push(s); return true; });
  return { code, r: JSON.parse(lines[0]) };
}

// The approved label=disable sites, closed: [file, a unique piece of the source line, holder].
const LABEL_SITES = [
  ['docker-compose.yml', '- label=disable', 'E1 shell'],
  ['docker-compose.release.yml', '- label=disable', 'E1 shell'],
  ['docker-compose.no-proot.yml', '- label=disable', 'E1 shell'],
  ['install.sh', '--name "aura-$SCOPE-release-builder"', 'E2 install.sh release builder'],
  ['install.sh', '--name "aura-$SCOPE-release-ctl"', 'E3 install.sh release-ctl'],
  ['install.sh', 'retry with docker run --rm --security-opt label=disable', 'E3 printed retry'],
  ['install.sh', 'Host recovery (no shell needed): docker run --rm --security-opt label=disable', 'E3 printed recovery'],
  ['os/release-entry.sh', 'docker run --rm --security-opt label=disable -v <data volume>', 'E3 recovery hint'],
  ['packages/core/src/updater/SelfUpdater.ts', 'export const SOCKET_HOLDER_ARGS', 'E2 updater/release builder (F6)'],
  ['packages/core/src/updater/SelfUpdater.ts', 'docker run --rm --security-opt label=disable -v "$VOL:/data"', 'E3 updater Developer -> Normal release-ctl (F9)'],
];

// The allowlist rows for label-disable, closed: [file glob, match].
const LABEL_ROWS = [
  ['docker-compose*.yml', '- label=disable'],
  ['install.sh', '--security-opt label=disable --name "aura-$SCOPE-release-builder"'],
  ['install.sh', '--security-opt label=disable --name "aura-$SCOPE-release-ctl"'],
  ['install.sh', 'release stays built and current: retry with docker run --rm --security-opt label=disable -v $VOL:/data -v $SOCK:/var/run/docker.sock'],
  ['install.sh', 'Host recovery (no shell needed): docker run --rm --security-opt label=disable -v $VOL:/data -v $SOCK:/var/run/docker.sock'],
  ['os/release-entry.sh', 'docker run --rm --security-opt label=disable -v <data volume>:/data -v /var/run/docker.sock:/var/run/docker.sock'],
  ['packages/core/src/updater/SelfUpdater.ts', "export const SOCKET_HOLDER_ARGS: readonly string[] = ['--security-opt', 'label=disable', '-v', '/var/run/docker.sock:/var/run/docker.sock'];"],
  ['packages/core/src/updater/SelfUpdater.ts', 'docker run --rm --security-opt label=disable -v "$VOL:/data" -v /var/run/docker.sock:/var/run/docker.sock \\'],
];

function allowlistRows() {
  const rows = [];
  let cur = null;
  for (const line of readFileSync(join(ROOT, 'tools/security-allowlist.yaml'), 'utf8').split('\n')) {
    const m = line.match(/^(- |  )([a-z]+): (.*)$/);
    if (!m) continue;
    if (m[1] === '- ') rows.push(cur = {});
    let v = m[3].trim();
    if (v.startsWith('"')) v = JSON.parse(v); else if (v.startsWith('\'')) v = v.slice(1, -1).replace(/''/g, '\'');
    cur[m[2]] = v;
  }
  return rows;
}

test('a) label=disable exists only at the approved socket-holder sites, each allowlisted by its own label-disable row', async () => {
  const { code, r } = await gate(ROOT);
  assert.equal(code, 0, JSON.stringify(r.findings));
  const hits = [...r.allowlisted, ...r.findings].filter((f) => f.check === 'patterns/container-privilege' && f.privilege === 'label-disable');
  const seen = hits.map((f) => {
    const site = LABEL_SITES.find(([file, piece]) => (file === f.file) && f.source.includes(piece));
    assert.ok(site, `label=disable outside the approved holders: ${f.file}:${f.line} ${f.source}`);
    return site[2] + ' ' + f.file;
  });
  assert.equal(seen.length, LABEL_SITES.length, `exactly the approved sites: ${seen.join(', ')}`);
  assert.equal(new Set(seen).size, LABEL_SITES.length, 'each approved site once');
  // The rows that may cover label-disable are exactly the pinned ones; no glob wider than its holder's file.
  const rows = allowlistRows().filter((e) => e.check === 'patterns/container-privilege' && (e.privilege ?? '').split(',').map((k) => k.trim()).includes('label-disable'));
  assert.deepEqual(rows.map((e) => [e.file, e.match]).sort(), [...LABEL_ROWS].sort());
  for (const e of rows) assert.equal(e.privilege, 'label-disable', `${e.file}: a label row names only label-disable`);
});

test('a) no app, sidecar, sandbox, Terminal, PRoot or app-builder container gets label=disable', () => {
  const files = execFileSync('git', ['-C', ROOT, 'ls-files', 'packages/core/src', 'packages/shell/src', 'packages/shell/server', 'packages/aura-cli/src', 'apps', 'builders', 'os', 'docker-compose*.yml', 'install.sh'], { encoding: 'utf8' }).split('\n').filter(Boolean)
    .filter((f) => !/(^|\/)(test|tests|fixtures)\//.test(f) && /\.(?:[cm]?[jt]sx?|sh|ya?ml|json|c|Dockerfile)$|Dockerfile$/.test(f));
  const allowed = new Set(LABEL_SITES.map(([f]) => f));
  for (const f of files) {
    let text;
    try { text = readFileSync(join(ROOT, f), 'utf8'); } catch { continue; }
    if (!/\blabel[:=]disable\b/.test(text)) continue;
    const code = text.split('\n').filter((l) => !/^\s*(#|\/\/|\*|\/\*)/.test(l)).filter((l) => !l.includes(MARKER)).join('\n');
    if (/\blabel[:=]disable\b/.test(code)) assert.ok(allowed.has(f), `${f}: label=disable outside the approved holders`);
  }
  // In compose, only the aura-os service (the socket holder) carries it (developer-env.test.mjs pins one per file).
  for (const f of ['docker-compose.yml', 'docker-compose.release.yml', 'docker-compose.no-proot.yml']) {
    const body = readFileSync(join(ROOT, f), 'utf8').replace(/#.*/g, '');
    const services = body.split(/\n {2}(?=[a-z][\w-]*:\n)/).slice(1);
    for (const s of services) if (/label=disable/.test(s)) assert.match(s, /^aura-os:/, `${f}: only aura-os`);
  }
});

test('c) every label-disable allowlist row and every label=disable site carries the marker and the references', async () => {
  for (const e of allowlistRows().filter((x) => (x.privilege ?? '').includes('label-disable'))) {
    for (const s of [MARKER, DOC_REF, ADR_REF]) assert.ok(e.reason.includes(s), `${e.file} ${e.match}: reason lacks ${s}`);
    assert.match(e.reason, /\bE[123]\b/, 'names its exception');
  }
  const { r } = await gate(ROOT);
  for (const f of r.allowlisted.filter((x) => x.privilege === 'label-disable')) {
    const lines = readFileSync(join(ROOT, f.file), 'utf8').split('\n');
    const window = lines.slice(Math.max(0, f.line - 25), f.line).join('\n');
    assert.ok(window.includes(MARKER), `${f.file}:${f.line}: no marker in the 24 lines above`);
    assert.ok(window.includes(DOC_REF) && window.includes(ADR_REF), `${f.file}:${f.line}: marker without its references`);
  }
});

// The Docker socket: every non-comment reference in the kernel, shell, CLI, os/ and install files, closed.
// A new holder or bind (or a new use of the socket path) fails here until it is reviewed and added.
const SOCKET_REFS = {
  'docker-compose.release.yml': 2, // E1: the shell's bind (source:target)
  'docker-compose.yml': 2, // E1: the shell's bind (source:target)
  'install.sh': 5, // E2/E3: builder and release-ctl binds, retry/recovery hints
  'os/release-entry.sh': 2, // E3 recovery hint (text)
  'os/session-enter/session-enter.c': 3, // the approved `aura master` session's socket (D55/D116, F5)
  'packages/aura-cli/src/lib/master-exec.ts': 1, // `aura master` on the host: presence check
  'packages/core/src/app-manager/DockerApi.ts': 3, // the kernel's engine client (shell = holder, G3 override)
  'packages/core/src/runtimes/index.ts': 1, // re-export of the path constant
  'packages/core/src/runtimes/container/sessionBroker.ts': 3, // the session broker's bind (provider-owned since C15)
  'packages/core/src/runtimes/spawn/socketArgs.ts': 2, // the path constant; no spawn argument
  'packages/core/src/sessions/ExecutionContexts.ts': 3, // the master session's socket path (D116)
  'packages/core/src/sessions/SessionBroker.ts': 2, // the master session socket (the broker's bind moved to runtimes/container, C15)
  'packages/core/src/updater/SelfUpdater.ts': 6, // E2/E3: SOCKET_HOLDER_ARGS, ctl(), presence check
};
const SOCKET_RE = /docker\.sock\b|\bDOCKER_SOCKET_PATH\b|\bAURA_DOCKER_SOCKET\b/g;

test('b) the Docker socket holders and references are a closed list', () => {
  const files = execFileSync('git', ['-C', ROOT, 'ls-files', 'packages', 'apps', 'builders', 'os', 'docker-compose*.yml', 'install.sh', 'Dockerfile*'], { encoding: 'utf8' }).split('\n').filter(Boolean)
    .filter((f) => !/(^|\/)(test|tests|__tests__|fixtures|e2e|node_modules)\//.test(f) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f) && /\.(?:[cm]?[jt]sx?|astro|sh|ya?ml|c|py|go|rs)$|Dockerfile/.test(f));
  const found = {};
  for (const f of files) {
    let text;
    try { text = readFileSync(join(ROOT, f), 'utf8'); } catch { continue; }
    const code = text.split('\n').filter((l) => !/^\s*(#|\/\/|\*|\/\*)/.test(l)).join('\n');
    const n = (code.match(SOCKET_RE) ?? []).length;
    if (n) found[f] = n;
  }
  assert.deepEqual(found, SOCKET_REFS, 'a new Docker socket holder, bind or reference: review it against the owner guardrail (no new socket holders) first');
});

test('d) the runtime, app manager and app builder have no SELinux label option', () => {
  const files = execFileSync('git', ['-C', ROOT, 'ls-files', 'packages/core/src/runtimes', 'packages/core/src/app-manager', 'packages/core/src/builds', 'builders'], { encoding: 'utf8' }).split('\n').filter((f) => /\.(?:[cm]?[jt]sx?|sh)$/.test(f));
  assert.ok(files.length > 20);
  for (const f of files) {
    const t = readFileSync(join(ROOT, f), 'utf8');
    assert.doesNotMatch(t, /\blabel[:=](?:disable|type|level|user|role|filetype|nested)\b/, f);
    assert.doesNotMatch(t, /security-opt['"`]?\s*,\s*['"`]label|SecurityOpt[^\n]*label/i, f);
  }
});

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'aura-socket-holders-'));
  for (const [rel, body] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body); }
  return root;
}

test('G2: an allowlist row covers only the privilege kinds it names; an unnamed extra privilege on its line fails', async () => {
  const line = 'docker run --rm --security-opt label=disable -v /var/run/docker.sock:/var/run/docker.sock img\n';
  const row = (privilege) => `- check: patterns/container-privilege\n  file: run.sh\n  match: docker run --rm\n${privilege === null ? '' : `  privilege: ${privilege}\n`}  reason: A fixture row for the per-privilege allowlist test.\n`;
  const files = (privilege) => ({
    'run.sh': line,
    'tools/security-expected.json': JSON.stringify({ containerPrivilegeScope: ['*.sh'] }),
    'tools/security-allowlist.yaml': row(privilege),
  });
  for (const [privilege, want, kinds] of [['docker-socket', 1, ['label-disable']], ['label-disable', 1, ['docker-socket']], ['docker-socket,label-disable', 0, []]]) {
    const root = fixture(files(privilege));
    try {
      const { code, r } = await gate(root);
      assert.equal(code, want, privilege);
      assert.deepEqual(r.findings.map((f) => f.privilege), kinds, privilege);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
  // A container-privilege row without `privilege`, or with an unknown kind, is a tool error: it never covers everything.
  for (const bad of [null, 'everything']) {
    const root = fixture(files(bad));
    try { assert.equal((await gate(root)).code, 2, String(bad)); } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('C15: the SelfUpdater exception is a capped KERNEL_DOCKER_ALLOW entry; an engine import outside the provider fails', () => {
  const sites = (n) => "import { execFileSync } from 'node:child_process';\n" + Array.from({ length: n }, (_, i) => `export const a${i} = () => execFileSync('docker', ['ps']);\n`).join('');
  const root = fixture({
    'packages/core/package.json': '{"name":"@aura/core","exports":{".":"./dist/index.js"}}',
    'packages/core/src/updater/SelfUpdater.ts': sites(3),
    'packages/core/src/app-manager/DockerApi.ts': 'export interface EngineClient { ping(): void }\nexport class DockerApi {}\n',
    'packages/core/src/sessions/x.ts': "import type { EngineClient } from '../app-manager/DockerApi.js';\nexport type E = EngineClient;\n",
    'packages/core/src/runtimes/container/z.ts': "import type { EngineClient } from '../../app-manager/DockerApi.js';\nexport type E = EngineClient;\n",
  });
  try {
    const run = () => {
      const r = spawnSync(process.execPath, [join(ROOT, 'tools/dep-check.mjs'), `--root=${root}`, '--json'], { encoding: 'utf8' });
      return { status: r.status, keys: JSON.parse(r.stdout).new.map((v) => v.key).filter((k) => k.startsWith('kernel-docker-call-site:')).sort() };
    };
    const first = run();
    // The SelfUpdater sites are allowlisted (not debt); 3 sites under the 42 cap report the stale cap; the type-only engine import from sessions is new.
    assert.ok(first.keys.includes('kernel-docker-call-site: core/src/sessions/x.ts -> engine-import #1'), first.keys.join('\n'));
    assert.ok(!first.keys.some((k) => / -> docker-cli #/.test(k)), first.keys.join('\n'));
    const allow = /file: 'core\/src\/updater\/SelfUpdater\.ts',\s*maxSites: (\d+),/.exec(readFileSync(join(ROOT, 'tools/dep-check.mjs'), 'utf8'));
    assert.ok(allow, 'the SelfUpdater KERNEL_DOCKER_ALLOW entry exists, with its cap');
    assert.match(readFileSync(join(ROOT, 'tools/dep-check.mjs'), 'utf8'), /expires: 'early Beta[^']*'[\s\S]*?beta: 'BETA: SelfUpdater Docker exception[^]*?bootstrap-independent executor/, 'the entry names its expiry and its Beta item');
    writeFileSync(join(root, 'packages/core/src/updater/SelfUpdater.ts'), sites(Number(allow[1]) + 1));
    const over = run();
    assert.equal(over.status, 1, 'over the cap fails');
    assert.ok(over.keys.some((k) => k.startsWith('kernel-docker-call-site: core/src/updater/SelfUpdater.ts -> docker-cli #')), over.keys.join('\n'));
    // Below the cap the stale cap itself fails: the exception only shrinks.
    writeFileSync(join(root, 'packages/core/src/updater/SelfUpdater.ts'), sites(Number(allow[1]) - 1));
    const under = run();
    assert.equal(under.status, 1, 'a stale (too high) cap fails');
    assert.ok(under.keys.includes(`kernel-docker-call-site: core/src/updater/SelfUpdater.ts -> KERNEL_DOCKER_ALLOW cap ${allow[1]} stale`), under.keys.join('\n'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('C15: the kernel sides of the base image and the session broker run no engine command (handed in by the container runtime)', () => {
  for (const f of ['packages/core/src/builds/BaseImage.ts', 'packages/core/src/sessions/SessionBroker.ts']) {
    const code = readFileSync(join(ROOT, f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.doesNotMatch(code, /(['"`])docker\1\s*,/, `${f}: no docker CLI call`);
    assert.doesNotMatch(code, /\bdocker\s+(run|start|inspect|image|buildx)\b/, `${f}: no docker command text`);
  }
});

test('G1: a new Docker call site in the kernel fails dep-check; the container runtime is exempt; a baselined one passes', () => {
  const root = fixture({
    'packages/core/package.json': '{"name":"@aura/core","exports":{".":"./dist/index.js"}}',
    'packages/core/src/updater/x.ts': "import { execFileSync } from 'node:child_process';\nexport const a = () => execFileSync('docker', ['ps']);\nexport const s = '/var/run/docker.sock';\n",
    'packages/core/src/runtimes/container/y.ts': "import { execFileSync } from 'node:child_process';\nexport const b = () => execFileSync('docker', ['ps']);\n",
  });
  try {
    const run = () => {
      const r = spawnSync(process.execPath, [join(ROOT, 'tools/dep-check.mjs'), `--root=${root}`, '--json'], { encoding: 'utf8' });
      return { status: r.status, keys: JSON.parse(r.stdout).new.map((v) => v.key).filter((k) => k.startsWith('kernel-docker-call-site:')).sort() };
    };
    const first = run();
    assert.equal(first.status, 1);
    assert.deepEqual(first.keys, ['kernel-docker-call-site: core/src/updater/x.ts -> docker-cli #1', 'kernel-docker-call-site: core/src/updater/x.ts -> docker-socket #1']);
    mkdirSync(join(root, 'tools'), { recursive: true });
    writeFileSync(join(root, 'tools/dep-baseline.json'), JSON.stringify({ entries: Object.fromEntries(first.keys.map((k) => [k, 'fixture: frozen at the freeze'])) }));
    assert.equal(run().status, 0, 'the frozen sites pass');
    writeFileSync(join(root, 'packages/core/src/updater/x.ts'), readFileSync(join(root, 'packages/core/src/updater/x.ts'), 'utf8') + "export const c = () => execFileSync('docker', ['run', 'x']);\n");
    const second = run();
    assert.equal(second.status, 1, 'a second call site in the same file is new');
    assert.deepEqual(second.keys, ['kernel-docker-call-site: core/src/updater/x.ts -> docker-cli #2']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
