#!/usr/bin/env node
// Writes the shared head block (favicon link, nav.css and nav.js inlined) and
// the status bar into every landing page, each with its own relative paths and
// active page.
//
//   node landing/sync-nav.mjs           rewrite the pages
//   node landing/sync-nav.mjs --check   exit 1 if a page is out of date
//
// Change the bar here, run it, commit the pages. nav.css and nav.js hold its
// look and its menu.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));

// file, prefix back to the landing root, the page's own nav entry
const PAGES = [
  ["index.html", "", "start"],
  ["docs/index.html", "../", "docs"],
  ["roadmap/index.html", "../", "roadmap"],
  ["store/index.html", "../", "store"],
];

const LINKS = [
  ["start", "Start", ""],
  ["store", "Store", "store/"],
  ["docs", "Docs", "docs/"],
  ["roadmap", "Roadmap", "roadmap/"],
];

const REPO = "https://github.com/lacky95/auraos";
const GH_PATH = "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z";

// nav.css and nav.js are inlined, not linked: the deployment copies the
// pages, so a page must work on its own. Only the favicon is a separate file.
const NAV_CSS = readFileSync(join(root, "nav.css"), "utf8").trim();
const NAV_JS = readFileSync(join(root, "nav.js"), "utf8").trim();

// The favicon URL carries a hash of the file. A browser that once got a 404
// for a favicon URL does not ask for it again in that session, not even on a
// hard reload; a new URL is fetched. So a changed icon gets a new URL too.
const FAVICON_V = createHash("sha1").update(readFileSync(join(root, "assets/favicon.png"))).digest("hex").slice(0, 8);

const head = (base) => `<!-- landing:head (sync-nav.mjs: favicon, nav.css and nav.js inlined) -->
<link rel="icon" type="image/png" sizes="32x32" href="${base}assets/favicon.png?v=${FAVICON_V}">
<style>
${NAV_CSS}
</style>
<script>
${NAV_JS}
</script>
<!-- /landing:head -->`;

function bar(base, current) {
  const home = base || "./";
  const here = LINKS.find(([id]) => id === current);
  const items = LINKS.map(([id, label, path]) =>
    `        <li><a class="bar-link" href="${path ? base + path : home}"${id === current ? ' aria-current="page"' : ""}>${label}</a></li>`);
  return `<header class="statusbar" data-nav>
  <div class="in">
    <a class="os-name" href="${home}" aria-label="AuraOS home">AURA<span class="os-ver">OS</span></a>
${current === "start" ? "" : `    <span class="bar-here" aria-hidden="true">${here[1]}</span>\n`}    <nav class="bar-nav" aria-label="AuraOS">
      <button class="menu-btn" type="button" aria-expanded="false" aria-controls="site-menu" data-nav-toggle>
        <svg class="ico-open" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M1 3.5h14M1 8h14M1 12.5h14" stroke="currentColor" stroke-width="1.6"/></svg>
        <svg class="ico-close" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" stroke="currentColor" stroke-width="1.6"/></svg>
        <span>Menu</span>
      </button>
      <ul class="bar-links" id="site-menu" data-nav-menu>
${items.join("\n")}
        <li class="m-only m-first"><a class="bar-link" href="${REPO}" target="_blank" rel="noopener">GitHub &#8599;</a></li>
        <li class="m-only"><a class="bar-link" href="${REPO}/blob/main/LICENSE" target="_blank" rel="noopener">Apache 2.0 license &#8599;</a></li>
        <li class="d-only"><a class="bar-link" href="${REPO}/blob/main/LICENSE" target="_blank" rel="noopener">Apache 2.0</a></li>
      </ul>
    </nav>
    <div class="bar-end">
      <a class="chip" href="${REPO}" target="_blank" rel="noopener" title="AuraOS on GitHub">Pre-alpha</a>
      <a class="icon-btn" href="${REPO}" target="_blank" rel="noopener" title="AuraOS on GitHub" aria-label="AuraOS on GitHub">
        <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="${GH_PATH}"/></svg>
      </a>
    </div>
  </div>
</header>`;
}

const HEAD = /<!-- landing:head[\s\S]*?<!-- \/landing:head -->/;
const BAR = /<header class="statusbar"[\s\S]*?<\/header>/;

const check = process.argv.includes("--check");
let stale = 0;
for (const [file, base, current] of PAGES) {
  const path = join(root, file);
  const before = readFileSync(path, "utf8");
  if (!HEAD.test(before) || !BAR.test(before)) {
    console.error(`${file}: no landing:head block or status bar to replace`);
    process.exit(2);
  }
  const after = before.replace(HEAD, () => head(base)).replace(BAR, () => bar(base, current));
  if (after === before) continue;
  stale++;
  if (check) console.error(`${file}: out of date, run node landing/sync-nav.mjs`);
  else { writeFileSync(path, after); console.log(`${file}: updated`); }
}
process.exit(check && stale ? 1 : 0);
