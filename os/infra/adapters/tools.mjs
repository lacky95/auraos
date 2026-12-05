// The per-tool infrastructure definition data (os/infra/tools.json, owner D9): where a base tool keeps its own
// files in a home. The adapters name a user's file only through it (D96 P3: no tool's home path in code).
import { readFileSync } from 'node:fs';

const raw = JSON.parse(readFileSync(new URL('../tools.json', import.meta.url), 'utf8'));
const HOME_REL = /^~\/(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/;

/** The validated tool table: `{ <tool>: { userConfig?, cache?, login? } }`, home paths as `~/…`. */
export const TOOLS = Object.freeze(Object.fromEntries(Object.entries(raw.tools ?? {}).map(([name, t]) => {
  for (const k of Object.keys(t)) if (!['userConfig', 'cache', 'login'].includes(k)) throw new Error(`os/infra/tools.json: ${name}: unknown field ${k}`);
  for (const k of ['userConfig', 'cache']) if (t[k] !== undefined && !(typeof t[k] === 'string' && HOME_REL.test(t[k]))) throw new Error(`os/infra/tools.json: ${name}.${k}: a ~/ home path`);
  return [name, Object.freeze({ ...t })];
})));

/** A tool's field (`userConfig`, `cache`) as `~/…`; throws when the data lacks it (never a guessed path). */
export function toolHomePath(tool, field = 'userConfig') {
  const p = TOOLS[tool]?.[field];
  if (!p) throw new Error(`os/infra/tools.json: no ${field} for ${tool}`);
  return p;
}
