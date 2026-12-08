// The commands named in the docs' prose (DOCS-1 W4): every `aura …` in an inline code span or at the start of a
// code-block line is checked against the CLI's command tree (scripts/cli-tree.json, via reference-cli.mjs), and
// every shell API route in an inline code span against the route files (packages/shell/src/pages/api). Used by
// test/prose-refs.test.mjs; `node scripts/prose-refs.mjs` prints what does not resolve.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pages, ROOT } from './public-hygiene.mjs';
import { REPO } from './source-scan.mjs';
import { checkPseudoTargets, cliTree, commandIndex, resolveCommand } from './reference-cli.mjs';

/** `aura …` command lines a page names: [{ line, words, text }]. */
export function commandMentions(text) {
  const out = [];
  const lines = text.split('\n');
  let fence = false;
  for (const [n, raw] of lines.entries()) {
    if (/^\s*```/.test(raw)) { fence = !fence; continue; }
    const candidates = [];
    if (fence) {
      // A command at the start of a line, after a prompt, or after `&&` / `;` / `|` / `$(`.
      for (const m of raw.matchAll(/(?:^\s*(?:\$\s+)?|&&\s*|;\s*|\|\s*|\$\(\s*)aura((?: [^\s#;&|)]+)*)/g)) candidates.push(m[1]);
    } else {
      for (const m of raw.matchAll(/`aura( [^`]*)`/g)) candidates.push(m[1]);
    }
    for (const c of candidates) {
      const words = c.trim().split(/\s+/).filter(Boolean);
      if (words.length) out.push({ line: n + 1, words, text: `aura ${words.join(' ')}` });
    }
  }
  return out;
}

/** The shell's API routes as patterns, from the route files. */
export function shellRoutes() {
  const base = join(REPO, 'packages/shell/src/pages');
  const out = [];
  const walk = (dir) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) { walk(p); continue; }
      if (!/\.(ts|js|astro)$/.test(f)) continue;
      const route = `/${relative(base, p).replace(/\.(ts|js|astro)$/, '').replace(/\/index$/, '').replace(/^index$/, '')}`;
      out.push(route.split('/').filter(Boolean));
    }
  };
  walk(join(base, 'api'));
  return out;
}

/**
 * Whether a route a page names matches a route file. `<id>`, `:id`, `{id}` stand for a parameter; a trailing
 * `*`, `…` or `...` (or a trailing `/`) for "anything under", so only the prefix has to exist.
 */
export function routeExists(path, routes = shellRoutes()) {
  let p = path.replace(/[?#[].*$/, '');
  const prefix = /(?:\/\*|…|\.\.\.|\/)$/.test(p);
  p = p.replace(/(?:\/\*|…|\.\.\.)$/, '');
  const segs = p.split('/').filter(Boolean);
  const isParam = (s) => /^(<[^>]*>|:[\w-]+|\{[^}]*\})$/.test(s);
  // A route file segment: literal, `[id]`, `[...path]`, or a literal around a parameter (`[name].svg`).
  const segMatch = (rs, s) => {
    if (rs === s) return true;
    if (/^\[[^\].]+\]$/.test(rs)) return true;
    const m = /^\[[^\]]+\](.+)$/.exec(rs);
    return Boolean(m && s.endsWith(m[1]));
  };
  return routes.some((r) => {
    for (let i = 0; i < segs.length; i++) {
      const rs = r[i];
      if (rs === undefined) return false;
      if (/^\[\.\.\.[^\]]+\]$/.test(rs)) return true;
      if (isParam(segs[i])) { if (!/^\[/.test(rs)) return false; continue; }
      if (!segMatch(rs, segs[i])) return false;
    }
    return prefix ? r.length >= segs.length : r.length === segs.length || /^\[\.\.\./.test(r[segs.length] ?? '');
  });
}

/** Shell routes a page names in inline code: `/api/…` (not app-side paths: lifecycle hooks, the proxy's target). */
export function routeMentions(text) {
  const out = [];
  for (const [n, raw] of text.split('\n').entries()) {
    for (const m of raw.matchAll(/`(?:GET |POST |PUT |PATCH |DELETE )?(\/api\/[A-Za-z0-9_\-./<>:{}[\]…*]+)[^`]*`/g)) {
      const p = m[1];
      if (/^\/api\/(lifecycle|proxy\/[^/]+\/)/.test(p)) continue;   // the app's own routes
      out.push({ line: n + 1, path: p });
    }
  }
  return out;
}

export function check() {
  checkPseudoTargets();
  const tree = cliTree();
  const index = commandIndex(tree);
  const routes = shellRoutes();
  const commands = [];
  const apis = [];
  for (const p of pages()) {
    const rel = relative(ROOT, p);
    const text = readFileSync(p, 'utf8');
    for (const m of commandMentions(text)) {
      const why = resolveCommand(m.words, tree, index);
      if (why) commands.push(`${rel}:${m.line}: ${m.text} (${why})`);
    }
    for (const m of routeMentions(text)) if (!routeExists(m.path, routes)) apis.push(`${rel}:${m.line}: ${m.path}`);
  }
  return { commands, routes: apis };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const r = check();
  for (const l of r.commands) console.log(`command ${l}`);
  for (const l of r.routes) console.log(`route   ${l}`);
  console.log(`${r.commands.length} commands, ${r.routes.length} routes do not resolve`);
}
