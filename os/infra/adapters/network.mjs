// D94-DNS-1: the config's name resolution (network.dns, network.hosts) as the
// typed, runtime-neutral view every consumer reads (`network.json`, config.mjs
// networkView). Only the WHAT: the runtime and builder adapters turn it into
// `--dns`/`--add-host`/compose keys. Nothing configured: nothing rendered.
import { networkConfigured, networkView } from '../config.mjs';

export const name = 'network';

export function render(cfg) {
  const v = networkView(cfg);
  return networkConfigured(v) ? { files: { 'network.json': `${JSON.stringify(v, null, 2)}\n` } } : {};
}
