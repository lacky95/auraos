# Landing page

The public pages for AuraOS: `index.html` (home) and the framed pages
`docs/`, `roadmap/` and `store/`. Plain static files, no build step.

Open it directly (`xdg-open landing/index.html`) or serve the repo root:

```bash
python3 -m http.server 8080   # → http://localhost:8080/landing/
```

## Notes

- **Styling** uses the OS's own tokens: the scificn HUD silhouette
  (`--clip-corner-md`), the shell status-bar wordmark from
  `packages/shell/src/components/shell/StatusBar.astro`, and the **CYAN**
  palette from `packages/core/src/theme/ThemeManager.ts`. Keep them in sync by
  hand. Apart from the shared bar below, each page imports nothing.
- **Screenshot** is referenced as `../assets/aura-os.png` (the same file the
  README uses) rather than copied, so there is one source of truth. If this
  folder is ever deployed on its own, copy the asset in and change that path
  plus the `og:image` meta.
- **Text** tracks `VISION.md`. Update both together.
- Fonts come from Google Fonts; everything else is inline or in this folder.
- **Favicon:** `assets/favicon.png` (32x32), linked from every page.
- **Footer** (home): the brand, then AuraOS (Docs, Roadmap, Store), Project
  (GitHub, Issues, the store catalogue) and Legal (Apache License 2.0, store
  policy). Only real destinations: no in-page anchors, no legal pages that
  don't exist.
- **Width:** every page fits its viewport down to 220px with no horizontal
  scroll. Terminal lines wrap below 480px instead of scrolling in their box.

## Shared navigation

Every page has the same status bar, from three files:

- `sync-nav.mjs` holds the markup. It writes the bar and the
  `<!-- landing:head -->` block (favicon, `nav.css`, `nav.js`) into each page
  with that page's relative paths and its `aria-current="page"` entry. After a
  change run `node landing/sync-nav.mjs`; `--check` exits 1 if a page is out
  of date. Adding a page: add it to `PAGES` (and `LINKS`), give it both
  markers, run the script.
- `nav.css` is its look, with its own tokens.
- `nav.js` is the phone menu. It loads in `<head>` without `defer`, so the
  menu is collapsed from the first paint.

Above 720px the bar is the shell's 28px status bar: wordmark, then Start,
Store, Docs, Roadmap, Apache 2.0, the Pre-alpha chip and GitHub. At 720px and
below it is 44px tall: the wordmark, the current page and a Menu button. The
menu drops down over the page with every link, GitHub and the license
included. Escape closes it and returns focus to Menu. Tapping outside it
(also into a framed site), choosing a link or widening the window past 720px
close it too. Without JS the links wrap under the wordmark instead.

## Framed pages: Docs (`/docs/`), Roadmap (`/roadmap/`), Store (`/store/`)

- Each one is the shared status bar on top and, below it, a published site in
  a frame that fills the rest of the viewport:
  - `docs/` frames `https://docs.aura.lakner.io` (GitHub Pages).
  - `roadmap/` frames `https://auraos-roadmap.lukas-lakner95.chatgpt.site`.
  - `store/` frames `https://nexus.aura.lakner.io` (GitHub Pages, repo
    `lacky95/auraos-store`).
- A hash deep link opens a path of the framed site, e.g.
  `/docs/#/docs/quick-start/`. Only paths on that site's origin are accepted.
  The store routes by hash itself, so `/store/#/connect` passes the hash on.
- The roadmap and the store draw a status bar of their own. Their frames have
  the class `tucked`, which slides them 29px (that bar's height) up under ours,
  so only one bar shows. If either site drops or resizes its bar, change or
  remove `tucked` on that page.
- The ground is `#04080a`, the framed sites' own background, and the frame
  stays invisible until its first load, so nothing white flashes.
- No framed site sends `X-Frame-Options` or a `frame-ancestors` CSP, so all
  three allow the embedding (checked 2026-12-17).

## Deploy

Copy the whole `landing/` folder (pages, `nav.css`, `nav.js`, `assets/`) to the
web root of `aura.lakner.io`; its `assets/` merges with the web root's, which
already holds `aura-os.png`. `sync-nav.mjs` and this README need not go. The proxy in front of it
sets `default-src 'self'` with no `frame-src`, which blocks the frames. Its
CSP needs:

```
frame-src https://docs.aura.lakner.io https://auraos-roadmap.lukas-lakner95.chatgpt.site https://nexus.aura.lakner.io
```
