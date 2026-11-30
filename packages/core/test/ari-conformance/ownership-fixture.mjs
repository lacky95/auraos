// D121 ownership fixtures (PLAN §4.1): a fake Docker daemon holding owned, foreign,
// unlabelled-Aura-shaped and unrelated resources of every kind, served through a recording
// docker CLI (the resolver's real engine parses it), so every run proves the resolver only
// lists and inspects. Shared by ari-conformance.test.mjs and runtime-ownership.test.mjs.

export const OWN = '11111111-2222-4333-8444-555555555555';
export const OTHER = '99999999-8888-4777-8666-555555555555';
export const SELF = 'a'.repeat(64);

const own = (kind, logical, extra = {}) => ({ 'aura.system-id': OWN, 'aura.managed-by': 'auraos', 'aura.kind': kind, 'aura.logical': logical, 'aura.contract': '1', ...extra });
const other = (kind, logical, extra = {}) => ({ ...own(kind, logical, extra), 'aura.system-id': OTHER });

/** The daemon: containers, networks, volumes, images as `docker inspect` would print them. */
export function daemon({ duplicate = false, legacyOnly = false } = {}) {
  const c = (id, name, labels, status = 'running', extra = {}) => ({ Id: id, Name: `/${name}`, Config: { Labels: labels }, State: { Status: status },
    Mounts: extra.mounts ?? [], NetworkSettings: { Networks: Object.fromEntries((extra.networks ?? []).map((n) => [n, {}])) } });
  const containers = legacyOnly ? [
    c(SELF, 'aura-shell', { 'com.docker.compose.project': 'aura' }, 'running', { mounts: [{ Type: 'volume', Name: 'aura_aura-app-data', Destination: '/data' }], networks: ['aura-net', 'aura-term-default'] }),
    c('b'.repeat(64), 'aura-io.x.app-1', { 'aura.owner': 'default' }),
    c('c'.repeat(64), 'aura-io.x.app-1--db', { 'aura.parent': 'io.x.app-1', 'aura.managed': 'os' }),
    c('d'.repeat(64), 'aura-io.gone.app-9', {}, 'exited'),
  ] : [
    c(SELF, 'aura-1a2b3c4d-shell', own('shell', 'shell'), 'running', { mounts: [{ Type: 'volume', Name: 'aura-1a2b3c4d-app-data', Destination: '/data' }] }),
    c('1'.repeat(64), 'aura-io.x.app-1', own('instance', 'io.x.app-1', { 'aura.owner': 'default', 'aura.app': 'io.x' })),
    c('2'.repeat(64), 'aura-io.x.app-1--db', own('sidecar', 'io.x.app-1--db', { 'aura.parent': 'io.x.app-1' })),
    c('3'.repeat(64), 'aura-io.x.app-2', own('instance', 'io.x.app-2'), 'exited'),
    c('4'.repeat(64), 'aura-io.x.app-2--db', own('sidecar', 'io.x.app-2--db', { 'aura.parent': 'io.x.app-2' }), 'exited'),
    c('5'.repeat(64), 'aura-io.x.app-3', own('instance', 'io.x.app-3'), 'exited'),
    // B: another installation on the same daemon, the same app ids.
    c('6'.repeat(64), 'aura-9f9f9f9f-shell', other('shell', 'shell')),
    c('7'.repeat(64), 'aura-9f9f9f9f-io.x.app-2', other('instance', 'io.x.app-2'), 'exited'),
    // Legacy: unlabelled, Aura-shaped; and a half-labelled one of this systemId.
    c('8'.repeat(64), 'aura-io.legacy.app-1', { 'aura.owner': 'default' }, 'exited'),
    c('9'.repeat(64), 'aura-io.half.app-1', { 'aura.system-id': OWN }, 'exited'),
    // Unrelated.
    c('e'.repeat(64), 'postgres', { 'com.example': 'x' }),
    ...(duplicate ? [c('f'.repeat(64), 'aura-1a2b3c4d-shell-copy', own('shell', 'shell'))] : []),
  ];
  const n = (id, name, labels, members = []) => ({ Id: id, Name: name, Labels: labels, Containers: Object.fromEntries(members.map((m) => [m, {}])) });
  const networks = legacyOnly ? [n('n1', 'aura-net', {}, [SELF]), n('n2', 'aura-term-default', { 'aura.term.user': 'default' }, [SELF])] : [
    n('n1', 'aura-1a2b3c4d-net', own('network', 'net'), [SELF]),
    n('n2', 'aura-1a2b3c4d-term-default', own('network', 'term/default', { 'aura.owner': 'default' })),
    n('n3', 'aura-1a2b3c4d-inst-io.x.app-2', own('network', 'inst/io.x.app-2')),
    n('n4', 'aura-1a2b3c4d-inst-io.x.app-1', own('network', 'inst/io.x.app-1'), ['1'.repeat(64)]),
    n('n5', 'aura-9f9f9f9f-net', other('network', 'net')),
    n('n6', 'bridge', {}),
  ];
  const v = (name, labels) => ({ Name: name, Labels: labels });
  const volumes = legacyOnly ? [v('aura_aura-app-data', { 'com.docker.compose.project': 'aura' })] : [
    v('aura-1a2b3c4d-app-data', own('volume', 'app-data')),
    v('aura-9f9f9f9f-app-data', other('volume', 'app-data')),
    v('aura_aura-app-data', { 'com.docker.compose.project': 'aura' }),
    v('pgdata', {}),
  ];
  const images = legacyOnly ? [] : [
    { Id: 'sha256:i1', RepoTags: ['aura-1a2b3c4d-shell:r1'], Config: { Labels: own('image', 'shell') } },
    { Id: 'sha256:i2', RepoTags: ['aura-9f9f9f9f-shell:r1'], Config: { Labels: other('image', 'shell') } },
  ];
  return { containers, networks, volumes, images };
}

/** A docker CLI over the daemon that records every argv (a mutating verb would throw). */
export function recordingDocker(d) {
  const calls = [];
  const ids = (list, key = 'Id') => list.map((x) => x[key]).join('\n');
  const pick = (list, wanted, key = 'Id') => JSON.stringify(wanted.map((w) => list.find((x) => x[key] === w)).filter(Boolean));
  const cli = (args) => {
    calls.push(args);
    const [a, b, ...rest] = args;
    if (a === 'ps') return ids(d.containers);
    if (a === 'inspect') return pick(d.containers, args.slice(3));
    if (a === 'network' && b === 'ls') return ids(d.networks);
    if (a === 'network' && b === 'inspect') return pick(d.networks, rest);
    if (a === 'volume' && b === 'ls') return ids(d.volumes, 'Name');
    if (a === 'volume' && b === 'inspect') return pick(d.volumes, rest, 'Name');
    if (a === 'image' && b === 'ls') return ids(d.images.filter((i) => i.Config.Labels['aura.system-id']));
    if (a === 'image' && b === 'inspect') return pick(d.images, rest);
    throw new Error(`unexpected docker call: ${args.join(' ')}`);
  };
  return { cli, calls };
}
