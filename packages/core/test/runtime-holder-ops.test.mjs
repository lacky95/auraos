// G1-ARI-1 (owner decision 2026-12-09): the Docker operations the D80 Developer -> Normal switch added to the
// updater's release script live in the container runtime (core/src/runtimes/container/holderOps.ts), not in the
// kernel's SelfUpdater. They run in the updater container (the D121 trusted holder) while the kernel is DOWN, so
// they are plain bash + the docker CLI: these tests run them with a fake docker, no kernel, no API, no node.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, tmp } from './release-fixtures.mjs';
import { containerHolderShellOps, holderContainerGone, launchHolderContainer } from '../dist/runtimes/index.js';
import { renderReleaseScript, RELEASE_STEPS } from '../dist/updater/SelfUpdater.js';

/** A fake docker: logs its argv; `ps` lists c1 c2 c3, `inspect` prints the mounts in RUNNING (one line each). */
function fakeDocker(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'docker'), `#!/usr/bin/env bash
echo "$*" >> ${dir}/docker.log
case "$1" in
  ps) if [ -n "\${DENY:-}" ]; then echo "permission denied (avc: denied { connectto })" >&2; exit 1; fi; printf "\${PS:-c1\\nc2\\nc3\\n}" ;;
  inspect) c="\${@: -1}"; grep "^$c " ${dir}/running | cut -d' ' -f2- ;;
  compose) echo "cwd=$PWD" >> ${dir}/docker.log; [ -z "\${DENY:-}" ] || { echo "Error response from daemon: denied" >&2; exit 1; } ;;
esac`);
  chmodSync(join(dir, 'docker'), 0o755);
  return dir;
}

/** Runs one holder op in a bare bash: only the ops, the fake docker and coreutils; no kernel, API or node. */
/** Under the updater scripts' own shell options (`set -uo pipefail`, SelfUpdater): the ops must hold there. */
function op(dir, call, running = '', extra = {}) {
  writeFileSync(join(dir, 'running'), running);
  const env = { PATH: `${dir}:/usr/bin:/bin`, ...extra };
  return execFileSync('bash', ['-c', `set -uo pipefail\n${containerHolderShellOps()}\n${call}`], { env, encoding: 'utf8' });
}

test('rt_containers_binding: names the running containers that bind the path or below it, nothing else', () => {
  const dir = fakeDocker(tmp('aura-holder-'));
  const running = [
    'c1 /aura-p-counter-2 volume:/v:/data:true bind:/srv/ws/apps/com.aura.counter:/workspace/apps/com.aura.counter:false',
    'c2 /aura-p-notes-1 bind:/srv/ws-other/apps:/x:true bind:/srv/wsx:/y:true',
    'c3 /aura-p-shell bind:/srv/ws:/workspace:true',
  ].join('\n') + '\n';
  assert.equal(op(dir, 'rt_containers_binding /srv/ws', running), '/aura-p-counter-2 /aura-p-shell ');
  assert.equal(op(dir, 'rt_containers_binding /srv/none', running), '', 'a sibling with the same prefix is not the checkout');
  const log = readFileSync(join(dir, 'docker.log'), 'utf8');
  assert.match(log, /^ps -q --no-trunc$/m, 'read on the containers themselves');
});

test('rt_containers_binding <path> <id>: exactly that container is left out; a name, a short id or an empty one leaves nothing out', () => {
  const dir = fakeDocker(tmp('aura-holder-'));
  const [own, other] = ['a1'.repeat(32), `${'a1'.repeat(31)}ff`];
  const running = `${own} /aura-updater-J bind:/srv/ws:/srv/ws:true\n${other} /aura-updater-J2 bind:/srv/ws:/srv/ws:true\n`;
  const PS = `${own}\\n${other}\\n`;
  assert.equal(op(dir, `rt_containers_binding /srv/ws ${own}`, running, { PS }), '/aura-updater-J2 ');
  for (const no of ['""', 'aura-updater-J', '/aura-updater-J', own.slice(0, 12), 'c'.repeat(64)]) {
    assert.equal(op(dir, `rt_containers_binding /srv/ws ${no}`, running, { PS }), '/aura-updater-J /aura-updater-J2 ', no);
  }
});

test('rt_container_id: the full id of exactly this name; an id prefix, another name and no container are none', () => {
  const dir = fakeDocker(tmp('aura-holder-'));
  const id = 'a1'.repeat(32);
  const get = (name, answer) => op(dir, `if x=$(rt_container_id ${name}); then echo "[$x]"; else echo none; fi`, `${name} ${answer}\n`).trim();
  assert.equal(get('aura-updater-J', `${id} /aura-updater-J`), `[${id}]`);
  assert.equal(get('a1a1a1a1a1a1', `${id} /aura-updater-J`), 'none', 'docker inspect also resolves an id prefix');
  assert.equal(op(dir, 'if x=$(rt_container_id gone); then echo "[$x]"; else echo none; fi').trim(), 'none');
});

test('rt_compose_up_no_build: the compose project starts from its own directory, no build, the given files', () => {
  const dir = fakeDocker(tmp('aura-holder-'));
  const ws = tmp('aura-holder-ws-');
  op(dir, `rt_compose_up_no_build ${ws} aura aura-os -f ${ws}/docker-compose.yml -f ${ws}/x.yml`);
  const log = readFileSync(join(dir, 'docker.log'), 'utf8');
  assert.equal(log, `compose -p aura -f ${ws}/docker-compose.yml -f ${ws}/x.yml --project-directory ${ws} up -d --no-build aura-os\ncwd=${ws}\n`);
});

test('the ops need no kernel: no API call, no node, no aura CLI; only the docker CLI', () => {
  const s = containerHolderShellOps();
  assert.doesNotMatch(s, /\bcurl\b|\bnode\b|\baura\s|OS_API_BASE|AURA_INSTANCE_TOKEN/);
  execFileSync('bash', ['-n', '-c', s]);
});

test('G1-ARI-1: the release script names the runtime ops; the D80 Docker listing and compose are not in the kernel source', () => {
  const s = renderReleaseScript({
    jobFile: '/j.json', logFile: '/j.log', jobId: 'J', mode: 'to-normal', from: 'developer', to: '', restoreSnapshot: null,
    fromImage: 'x', toImage: 'y', confirmInsecure: '', workDir: '/srv/ws',
  });
  assert.ok(s.includes(containerHolderShellOps()), 'the runtime module\'s ops are embedded verbatim');
  assert.match(s, /left=\$\(rt_containers_binding "\$WS" "\$\(rt_container_id "\$OWN_CT"\)"[ )]/);
  assert.match(s, /compose_developer\(\) \{ rt_compose_up_no_build "\$WS" "\$PROJECT" aura-os "\$\{COMPOSE_ARGS\[@\]\}"; \}/);
  const src = readFileSync(join(ROOT, 'packages/core/src/updater/SelfUpdater.ts'), 'utf8');
  assert.doesNotMatch(src, /docker ps -q|\{\{\.Id\}\} \{\{\.Name\}\}/, 'the container listing lives in the container runtime');
  assert.doesNotMatch(src, /docker compose -p "\$PROJECT"[^\n]*--no-build/, 'the Developer layout start lives in the container runtime');
  assert.ok(RELEASE_STEPS.some((x) => x.key === 'mounts'));
});

test('fault: a refused listing (socket/SELinux denial) exits 1, never an empty "nothing binds it"', () => {
  const dir = fakeDocker(tmp('aura-holder-'));
  const out = execFileSync('bash', ['-c', `set -uo pipefail\n${containerHolderShellOps()}\nif left=$(rt_containers_binding /srv/ws 2>/dev/null); then echo "ok:$left"; else echo refused; fi`], { env: { PATH: `${dir}:/usr/bin:/bin`, DENY: '1' }, encoding: 'utf8' });
  assert.equal(out.trim(), 'refused');
});

test('fault: a container gone between listing and inspect binds nothing (no false refusal)', () => {
  const dir = fakeDocker(tmp('aura-holder-'));
  assert.equal(op(dir, 'rt_containers_binding /srv/ws', 'c2 /aura-p-a bind:/srv/ws:/w:true\n'), '/aura-p-a ', 'c1 and c3 vanished: their inspect fails, c2 still counts');
});

test('fault: a refused compose start is the engine\'s non-zero exit (the caller reports a failed start)', () => {
  const dir = fakeDocker(tmp('aura-holder-'));
  const ws = tmp('aura-holder-ws-');
  const out = execFileSync('bash', ['-c', `set -uo pipefail\n${containerHolderShellOps()}\nrt_compose_up_no_build ${ws} aura aura-os 2>/dev/null; echo "rc=$?"`], { env: { PATH: `${dir}:/usr/bin:/bin`, DENY: '1' }, encoding: 'utf8' });
  assert.equal(out.trim(), 'rc=1');
});

test('under pipefail: nothing bound and a vanished last container are success with an empty list, not a refusal', () => {
  const dir = fakeDocker(tmp('aura-holder-'));
  const out = execFileSync('bash', ['-c', `set -uo pipefail\n${containerHolderShellOps()}\nif left=$(rt_containers_binding /srv/ws); then echo "ok:[$left]"; else echo refused; fi`], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: 'utf8' });
  writeFileSync(join(dir, 'running'), 'c1 /a bind:/elsewhere:/w:true\n');
  const out2 = execFileSync('bash', ['-c', `set -uo pipefail\n${containerHolderShellOps()}\nif left=$(rt_containers_binding /srv/ws); then echo "ok:[$left]"; else echo refused; fi`], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: 'utf8' });
  assert.equal(out.trim(), 'ok:[]', 'no container answers its inspect (all vanished)');
  assert.equal(out2.trim(), 'ok:[]', 'c3, the last one, vanished; nothing binds the path');
});

// G1-ARI-1 (C1-sel, owner decision 1B + clarification 2026-12-09 ~14:30Z): the kernel's launch of a holder container
// (updater, release builder; D94-DNS-1 added the watched builder launch) is the container runtime's, not SelfUpdater's.
/** A fake docker for the launch: `RC` its exit code, `MSG` its stderr; logs its argv. */
function fakeLauncher(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'docker'), `#!/usr/bin/env bash
echo "$*" >> ${dir}/argv.log
echo "out:$1"
[ -z "\${MSG:-}" ] || echo "$MSG" >&2
exit "\${RC:-0}"`);
  chmodSync(join(dir, 'docker'), 0o755);
  return dir;
}

/** Launches watched with PATH = only `pathDir` + coreutils; resolves with every onExit call (must be exactly one). */
function launchWatched(pathDir, env = {}, bare = false) {
  const saved = { PATH: process.env.PATH, RC: process.env.RC, MSG: process.env.MSG };
  const logFile = join(tmp('aura-holder-launch-'), 'nested', 'builder.log');
  const calls = [];
  return new Promise((resolve) => {
    // The launcher's child is unref'd (it must outlive the kernel): hold the event loop open until onExit reports,
    // else the runner sees a pending promise with an empty loop and cancels the test.
    const hold = setInterval(() => {}, 1000);
    Object.assign(process.env, { PATH: bare ? pathDir : `${pathDir}:/usr/bin:/bin`, RC: '', MSG: '' }, env);
    try {
      launchHolderContainer(['run', '--rm', '--name', 'aura-x-release-builder', 'img', 'node', 'b.mjs'], {
        logFile, onExit: (code) => { calls.push(code); setTimeout(() => { clearInterval(hold); resolve({ calls, logFile }); }, 50); },
      });
    } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  });
}

test('launchHolderContainer: watched, the exact run args reach docker, output goes to the log, onExit gets 0 once', async () => {
  const dir = fakeLauncher(tmp('aura-holder-l-'));
  const { calls, logFile } = await launchWatched(dir);
  assert.deepEqual(calls, [0]);
  assert.equal(readFileSync(join(dir, 'argv.log'), 'utf8'), 'run --rm --name aura-x-release-builder img node b.mjs\n');
  assert.match(readFileSync(logFile, 'utf8'), /^out:run$/m);
});

test('fault: the docker CLI missing is reported (null), once, never a silent success', async () => {
  const empty = tmp('aura-holder-nodocker-');
  mkdirSync(empty, { recursive: true });
  const { calls } = await launchWatched(empty, {}, true);
  assert.deepEqual(calls, [null]);
});

test('fault: 127 (cannot run) and an engine refusal (125) reach onExit with the engine\'s message in the log', async () => {
  const dir = fakeLauncher(tmp('aura-holder-l-'));
  assert.deepEqual((await launchWatched(dir, { RC: '127' })).calls, [127]);
  const r = await launchWatched(dir, { RC: '125', MSG: 'docker: Error response from daemon: Conflict. The container name is already in use.' });
  assert.deepEqual(r.calls, [125]);
  assert.match(readFileSync(r.logFile, 'utf8'), /Error response from daemon/);
});

test('fault: an SELinux denial on the socket is a non-zero exit with the denial in the log (fails closed)', async () => {
  const dir = fakeLauncher(tmp('aura-holder-l-'));
  const r = await launchWatched(dir, { RC: '1', MSG: 'permission denied while trying to connect to the Docker daemon socket (avc: denied { write } for container_t)' });
  assert.deepEqual(r.calls, [1]);
  assert.match(readFileSync(r.logFile, 'utf8'), /avc: denied/);
});

test('G1-ARI-1: SelfUpdater launches holders only through the container runtime (no spawn of docker in the kernel)', () => {
  const src = readFileSync(join(ROOT, 'packages/core/src/updater/SelfUpdater.ts'), 'utf8');
  assert.doesNotMatch(src, /spawn\(\s*['"`]docker/);
  assert.match(src, /launchHolderContainer\(args, watch\)/);
});

test('holderContainerGone: only the engine\'s complete answer without the name; an error or a longer name is not "gone"', async () => {
  const dir = tmp('aura-holder-gone-');
  const PATH = process.env.PATH;
  const docker = (body) => { writeFileSync(join(dir, 'docker'), `#!/bin/sh\n${body}\n`); chmodSync(join(dir, 'docker'), 0o755); };
  process.env.PATH = `${dir}:${PATH}`;
  try {
    docker('printf "aura-updater-1x\\nother\\n"');
    assert.equal(await holderContainerGone('aura-updater-1'), true);
    assert.equal(await holderContainerGone('aura-updater-1x'), false);
    docker('exit 1');
    assert.equal(await holderContainerGone('aura-updater-1'), false);
  } finally { process.env.PATH = PATH; }
});
