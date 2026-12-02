# Manual smoke checklist

For the owner, after `tools/smoke/run.mjs` passes. These steps change state on purpose, so run the automated test **before** them. Otherwise its state guard compares against a system that is still changing.

These steps need only what AuraOS ships. Optional apps and tools (agents, integrations) have their own checks in their own apps.

- [ ] **Terminal:** open a Terminal window, run a command, reload the page, and confirm the same session and output return.
- [ ] **CLI:** in the Terminal, run `aura status` and `aura get apps`, and confirm both answer.
- [ ] **MCP:** with any MCP client you use, connect the Terminal's MCP server (its address is in Settings → Interfaces) and call one read-only tool, such as listing sessions.
- [ ] **Activity:** open an app window, use it, close it, and confirm the app still behaves normally.
- [ ] **Flight:** start a Flight from an app that offers one, confirm it appears, and dismiss it.
- [ ] **Embedded Terminal:** open an app that embeds a Terminal session (if you have one) and confirm it works. **Opening it creates a Terminal session.** Close that session afterward if you don't need it.
- [ ] **Nexus:** open Nexus, confirm the catalog loads and installed apps are listed. Don't install or update anything on the live system unless you intend to.

## Separate CLI check

`packages/aura-cli/test/smoke.sh` is a broader check of the CLI's read commands. It is **not** part of `tools/smoke/run.mjs` and **bypasses its allowlist and state guard**, because it calls the shell directly. Run it by hand, only when you intend to, and preferably on the test instance:

```sh
cd packages/aura-cli && sh test/smoke.sh
```
